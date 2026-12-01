// Warteschlange für alle Bereiche. Ein Modul übergibt nur Titel und run(job)-Funktion.
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { CanceledError } = require('./process-runner');
const { toGermanMessage } = require('./error-messages');
const { t } = require('./i18n');
const { isDraft } = require('./drafts');

const MAX_PARALLEL = 2;
const UPDATE_INTERVAL_MS = 150;

class JobQueue extends EventEmitter {
  constructor() {
    super();
    this.jobs = [];
    this.updateTimer = null;
  }

  list() {
    // draft: Das Ergebnis ist ein Zwischenstand und noch nirgends gespeichert.
    return this.jobs.map(({ run: _run, controller: _controller, stopController: _stop, ...job }) => ({ ...job, draft: isDraft(job.resultPath) }));
  }

  add({ title, kind, run }) {
    const job = {
      id: randomUUID(),
      title,
      kind,
      status: 'queued',
      progress: null,
      detail: t('Wartet …'),
      error: null,
      fix: null,
      resultPath: null,
      run,
      controller: null,
      // Eine Aufnahme kann man beenden, das Bisherige bleibt dann erhalten. Abbrechen verwirft es.
      stoppable: false,
      stopController: null,
    };
    this.jobs.push(job);
    this.notify(true);
    this.startNext();
    return job.id;
  }

  cancel(id) {
    const job = this.jobs.find((entry) => entry.id === id);
    if (!job) return;
    if (job.status === 'queued') {
      this.finish(job, 'canceled', t('Abgebrochen'));
    } else if (job.status === 'running') {
      job.detail = t('Wird abgebrochen …');
      job.controller.abort();
      this.notify(true);
    }
  }

  stop(id) {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job?.status !== 'running' || !job.stoppable || job.stopController.signal.aborted) return;
    job.detail = t('Beendet die Aufnahme …');
    job.stoppable = false;
    job.stopController.abort();
    this.notify(true);
  }

  clearFinished() {
    this.jobs = this.jobs.filter((job) => job.status === 'queued' || job.status === 'running');
    this.notify(true);
  }

  startNext() {
    const running = this.jobs.filter((job) => job.status === 'running').length;
    const next = this.jobs.find((job) => job.status === 'queued');
    if (next && running < MAX_PARALLEL) {
      this.execute(next);
      this.startNext();
    }
  }

  async execute(job) {
    job.status = 'running';
    job.detail = t('Startet …');
    job.controller = new AbortController();
    job.stopController = new AbortController();
    this.notify(true);

    const handle = {
      signal: job.controller.signal,
      stopSignal: job.stopController.signal,
      update: ({ progress, detail, title, stoppable, live }) => {
        if (title) job.title = title;
        if (stoppable !== undefined) job.stoppable = stoppable;
        // Live: Die Aufgabe nimmt einen laufenden Stream auf. Die Oberfläche zeigt das mit einem roten Punkt.
        if (live !== undefined) job.live = live;
        if (progress !== undefined) job.progress = progress;
        if (detail !== undefined) job.detail = detail;
        this.notify();
      },
    };

    try {
      job.resultPath = (await job.run(handle)) ?? null;
      job.progress = 100;
      this.finish(job, 'done', t('Fertig'));
    } catch (error) {
      if (error instanceof CanceledError) {
        this.finish(job, 'canceled', t('Abgebrochen'));
      } else {
        job.error = toGermanMessage(error);
        // Ein Knopf zum Beheben, etwa "yt-dlp aktualisieren" oder "Anmelden".
        job.fix = error?.fix ?? null;
        this.finish(job, 'failed', t('Fehlgeschlagen'));
      }
    }
    this.startNext();
  }

  finish(job, status, detail) {
    job.status = status;
    job.stoppable = false;
    job.detail = detail;
    this.notify(true);
  }

  notify(immediately = false) {
    if (immediately) {
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
      this.emit('change', this.list());
    } else if (!this.updateTimer) {
      this.updateTimer = setTimeout(() => {
        this.updateTimer = null;
        this.emit('change', this.list());
      }, UPDATE_INTERVAL_MS);
    }
  }
}

module.exports = { JobQueue };
