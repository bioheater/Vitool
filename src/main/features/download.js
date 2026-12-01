// Bereich Download: liest Videoinfos aus und lädt Videos oder Abschnitte mit yt-dlp.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { BrowserWindow, session } = require('electron');
const { UserError, toGermanMessage } = require('../core/error-messages');
const { run, CanceledError } = require('../core/process-runner');
const { concatFiles } = require('../core/ffmpeg');
const { moveFile } = require('../core/files');
const { t, currentLanguage } = require('../core/i18n');
const { createPageFinder } = require('./page-finder');

const FILE_MARKER = 'VITOOLFILE|';
const PROGRESS_MARKER = 'VITOOLPROGRESS|';
const LANGUAGE_MARKER = 'VITOOLLANG|';
const HISTORY_LIMIT = 200;
const SECTION_REQUEST_BYTES = 5_000_000;
const SUBTITLE_LIMIT = 5;
// Viele Server drosseln jede einzelne Verbindung. Streams aus Stücken laden mit vier gleichzeitig deutlich schneller.
const FRAGMENTS_AT_ONCE = 4;
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

// yt-dlp kennt die Seite nicht. Dann kann Vitool das Video noch beim Abspielen auf der Seite finden.
function pageUnknown(error) {
  return /unsupported url/i.test(String(error?.message ?? error)) || error?.noVideo === true;
}

// Links aus eingefügtem Text oder einer Textdatei. Satzzeichen am Ende gehören nicht dazu.
function extractUrls(text) {
  const urls = (String(text ?? '').match(URL_PATTERN) ?? []).map((url) => url.replace(/[).,;:!?\]]+$/, ''));
  return [...new Set(urls)];
}

function secondsToTime(value) {
  const total = Math.max(0, value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = (total % 60).toFixed(3).padStart(6, '0');
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${seconds}`;
}

// Laufzeit einer Aufnahme, etwa "4:07" oder "1:02:13".
function clockTime(value) {
  const total = Math.floor(Math.max(0, value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

function commonArgs(tools) {
  const args = ['--no-playlist', '--encoding', 'utf-8'];
  if (tools.path('deno')) args.push('--js-runtimes', `deno:${tools.path('deno')}`);
  return args;
}

// Herkunft, Browserkennung und Cookies, die eine gefundene Seite für ihren Stream verlangt.
function headerArgs(headers) {
  return Object.entries(headers ?? {}).flatMap(([name, value]) => ['--add-header', `${name}:${value}`]);
}

// Bevorzugt eine direkte MP4-Datei. Viele Seiten liefern aber nur Streams aus Einzelstücken (HLS).
function pickPreview(formats) {
  const withPicture = formats
    .filter((format) => format.vcodec !== 'none' && format.acodec !== 'none')
    .sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
  const smallest = (list) => list.find((format) => (format.height ?? 0) >= 360) ?? list.at(-1);

  const file = smallest(withPicture.filter((format) => format.ext === 'mp4' && /^https?$/.test(format.protocol ?? '')));
  if (file) return { url: file.url, kind: 'file', headers: file.http_headers, availableAt: file.available_at };

  const stream = smallest(withPicture.filter((format) => (format.protocol ?? '').startsWith('m3u8')));
  return stream ? { url: stream.url, kind: 'hls', headers: stream.http_headers, availableAt: stream.available_at } : null;
}

// Tonsprachen, wenn ein Video mehrere hat, bei YouTube etwa Synchronfassungen. Das Original steht vorn.
// yt-dlp nennt es in der Formatbeschreibung, etwa "English original (default), medium".
function audioLanguages(formats) {
  const found = new Map();
  for (const format of formats) {
    if (!format.language || !format.acodec || format.acodec === 'none') continue;
    const note = format.format_note ?? '';
    const entry = found.get(format.language) ?? { code: format.language, name: null, original: false, auto: false };
    if (/\boriginal\b/i.test(note)) entry.original = true;
    if (/dubbed-auto|auto-dubbed/i.test(note)) entry.auto = true;
    entry.name ??= note.split(',')[0].replace(/\boriginal\b|\(default\)|- dubbed(-auto)?/gi, '').trim() || null;
    found.set(format.language, entry);
  }
  if (found.size < 2) return [];
  return [...found.values()].sort((a, b) => Number(b.original) - Number(a.original));
}

// Sprachkürzel wie "de", "pt-BR" oder "zh-Hans". Alles andere wird ignoriert.
const LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;
const MAX_AUDIO_TRACKS = 8;
// MP4 und MKV erwarten dreistellige Kürzel (ISO 639-2). Sie stehen auch so im MKV-Bereich.
const ISO_639_2 = {
  ar: 'ara', bn: 'ben', cs: 'cze', da: 'dan', de: 'ger', el: 'gre', en: 'eng', es: 'spa', fa: 'per', fi: 'fin',
  fil: 'fil', fr: 'fre', gu: 'guj', he: 'heb', hi: 'hin', hu: 'hun', id: 'ind', it: 'ita', ja: 'jpn', kn: 'kan',
  ko: 'kor', ml: 'mal', mr: 'mar', ms: 'may', nb: 'nob', nl: 'dut', no: 'nor', pa: 'pan', pl: 'pol', pt: 'por',
  ro: 'rum', ru: 'rus', sv: 'swe', ta: 'tam', te: 'tel', th: 'tha', tl: 'tgl', tr: 'tur', uk: 'ukr', ur: 'urd',
  uz: 'uzb', vi: 'vie', zh: 'chi',
};

// Gewählte Tonspuren in ihrer Reihenfolge, die erste wird die Standardspur. Ungültiges fällt weg.
function audioTracksOf(options) {
  const seen = new Set();
  return (Array.isArray(options.audioTracks) ? options.audioTracks : [])
    .filter((track) => LANGUAGE_CODE.test(track?.code ?? '') && !seen.has(track.code) && seen.add(track.code))
    .slice(0, MAX_AUDIO_TRACKS)
    .map((track) => ({ code: track.code, original: Boolean(track.original), name: String(track.name ?? '').slice(0, 60) }));
}

// Was yt-dlp laden soll: mehrere Spuren in eine MKV, eine einzelne Spur in einer anderen Sprache,
// oder nichts Besonderes. Bei Nur-Audio passt immer nur eine Spur in die MP3.
function audioPlan(options) {
  const tracks = audioTracksOf(options);
  if (options.mode !== 'audio' && tracks.length > 1) return { tracks, multi: true, suffix: tracks.map((track) => track.code).join('+') };
  const [first] = tracks;
  if (first && !first.original) return { tracks: [first], multi: false, suffix: first.code };
  return { tracks: [], multi: false, suffix: null };
}

function normalizeInfo(raw, url) {
  const info = raw.entries ? raw.entries.find(Boolean) : raw;
  // Reiner Playlist-Link oder ein Video, das zu einer Playlist gehört (YouTube: "list=" im Link).
  const playlist = raw._type === 'playlist' ? 'only' : /[?&]list=/.test(url) ? 'member' : null;
  if (!info) {
    if (playlist) return { url, title: raw.title ?? t('Playlist'), playlist: 'only', heights: [] };
    const error = new UserError(t('Unter diesem Link wurde kein Video gefunden.'));
    error.noVideo = true;
    throw error;
  }

  const formats = info.formats ?? [];
  const heights = [...new Set(
    formats.filter((format) => format.vcodec !== 'none' && format.height).map((format) => format.height),
  )].sort((a, b) => b - a);

  const preview = pickPreview(formats);

  return {
    url: info.webpage_url ?? url,
    title: info.title ?? t('Video'),
    uploader: info.uploader ?? info.channel ?? null,
    duration: info.is_live ? null : info.duration ?? null,
    thumbnail: info.thumbnail ?? null,
    isLive: Boolean(info.is_live),
    heights,
    audioLanguages: audioLanguages(formats),
    subtitleTracks: subtitleTracks(info),
    chapterCount: Array.isArray(info.chapters) ? info.chapters.length : 0,
    // SponsorBlock kennt nur YouTube-Videos.
    sponsorBlock: info.extractor_key === 'Youtube' && !info.is_live,
    previewUrl: preview?.url ?? null,
    previewKind: preview?.kind ?? null,
    previewHeaders: preview?.headers ?? null,
    // YouTube gibt neue Adressen erst nach ein paar Sekunden frei, vorher antwortet es mit 403.
    previewAvailableAt: preview?.availableAt ?? null,
    playlist,
  };
}

// Untertitel zum Mitladen: alle von Hand erstellten, dazu die automatisch erkannten in der Originalsprache.
// Automatische Übersetzungen von YouTube bleiben draußen, davon gibt es über hundert.
function subtitleTracks(info) {
  const manual = Object.keys(info.subtitles ?? {}).filter((code) => code !== 'live_chat');
  const tracks = manual.map((code) => ({ code, auto: false }));
  const auto = Object.keys(info.automatic_captions ?? {});
  const original = auto.find((code) => code.endsWith('-orig'));
  const language = (info.language ?? '').split('-')[0];
  const autoCode = original ?? (language && auto.includes(language) ? language : null);
  if (autoCode && !manual.some((code) => code.split('-')[0] === autoCode.split('-')[0])) tracks.push({ code: autoCode, auto: true });
  return tracks;
}

function subtitleFormat(text) {
  if (/^﻿?\s*WEBVTT/.test(text)) return 'vtt';
  return /^﻿?\s*\[Script Info\]/i.test(text) ? 'ass' : 'srt';
}

// Untertitel, die Vitool auf einer Seite gefunden hat. "page" ist die Stelle in der Liste, damit beim Download
// genau diese Datei geladen wird. Ohne Sprache und Namen hilft der Dateiname beim Unterscheiden.
function pageSubtitleTracks(subtitles) {
  return (subtitles ?? []).map((item, index) => {
    let name = null;
    try {
      name = decodeURIComponent(new URL(item.url).pathname.split('/').filter(Boolean).pop() ?? '') || null;
    } catch {
      // Unlesbare Adresse: dann bleibt es bei der Sprache.
    }
    // Playerjs und andere kennzeichnen maschinell erstellte Untertitel etwa als "[jp_auto]".
    const auto = /(^|[^a-z])auto([^a-z]|$)/i.test(item.label ?? '');
    return { code: item.language || 'und', label: auto ? null : item.label || null, name, page: index, auto };
  });
}

const UNAVAILABLE_TITLES = ['[Private video]', '[Deleted video]', '[Unavailable video]'];

// Manche Seiten liefern in der schnellen Liste keine Titel. Dann hilft der lesbare Teil des Links.
function titleFromUrl(url) {
  try {
    const slug = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '');
    if (!/[a-z]{3}/i.test(slug) || /^[\w-]{11}$/.test(slug) && !slug.includes('_')) return null;
    const words = slug.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_-]+/g, ' ').trim();
    return words ? words[0].toUpperCase() + words.slice(1) : null;
  } catch {
    return null;
  }
}

// Listet die Videos einer Playlist, ohne jedes einzeln abzufragen. Das geht auch bei langen Listen schnell.
function normalizePlaylist(raw, url) {
  const entries = (raw.entries ?? []).filter(Boolean).map((entry, index) => {
    const entryUrl = entry.url ?? entry.webpage_url ?? null;
    return {
      index: index + 1,
      url: entryUrl,
      title: entry.title || titleFromUrl(entryUrl) || t('Video {number}', { number: index + 1 }),
      duration: entry.duration ?? null,
      thumbnail: entry.thumbnails?.at(-1)?.url ?? entry.thumbnail ?? null,
      available: Boolean(entryUrl) && !UNAVAILABLE_TITLES.includes(entry.title),
    };
  });
  if (entries.length === 0) throw new UserError(t('In dieser Playlist wurden keine Videos gefunden.'));
  return {
    url: raw.webpage_url ?? url,
    title: raw.title ?? t('Playlist'),
    uploader: raw.uploader ?? raw.channel ?? null,
    entries,
  };
}

// Ohne lesbaren Namen zeigt die Liste Seite und Ende des Links, etwa "example.org › 2387".
function shortUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    const last = decodeURIComponent(pathname.split('/').filter(Boolean).pop() ?? '');
    return last ? `${hostname.replace(/^www\./, '')} › ${last}` : hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

// Eine Liste einzelner Seiten sieht aus wie eine Playlist. Kam der Name vom Link, bleibt er beim Download erhalten.
function linkList(entries, title, url = null) {
  return {
    url,
    title,
    uploader: null,
    source: 'links',
    entries: entries.map((entry, index) => ({
      index: index + 1,
      url: entry.url,
      title: entry.title || titleFromUrl(entry.url) || shortUrl(entry.url) || t('Video {number}', { number: index + 1 }),
      namedByLink: Boolean(entry.title),
      duration: null,
      thumbnail: entry.thumbnail ?? null,
      available: true,
    })),
  };
}

function safeFolderName(name) {
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/[. ]+$/, '').trim().slice(0, 120) || 'Playlist';
}

// yt-dlp übernimmt die Sprache nicht in die Datei. Ohne sie stünde im MKV-Bereich überall "Unbestimmt".
// Die Spuren kommen in der gewählten Reihenfolge, die erste ist die Standardspur. Nur umverpackt, nicht neu kodiert.
async function labelAudioTracks(tools, file, tracks, signal) {
  const { stdout } = await run(tools.path('ffprobe'), [
    '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file,
  ]).catch(() => ({ stdout: '' }));
  const count = stdout.split(/\r?\n/).filter(Boolean).length;
  if (count !== tracks.length) return;
  const names = new Intl.DisplayNames([currentLanguage()], { type: 'language' });
  const args = ['-i', file, '-map', '0', '-c', 'copy'];
  tracks.forEach((track, index) => {
    let label = track.name;
    try {
      label = names.of(track.code) ?? label;
    } catch {
      // Unbekanntes Kürzel: dann bleibt der Name von YouTube.
    }
    if (label) label = label[0].toUpperCase() + label.slice(1);
    if (track.original) label = `${label} (${t('Original')})`;
    args.push(`-metadata:s:a:${index}`, `language=${ISO_639_2[track.code.split('-')[0].toLowerCase()] ?? 'und'}`);
    if (label) args.push(`-metadata:s:a:${index}`, `title=${label}`);
    args.push(`-disposition:a:${index}`, index === 0 ? 'default' : '0');
  });
  const temp = file.replace(/(\.[^.]+)$/, '.sprachen$1');
  await run(tools.path('ffmpeg'), ['-hide_banner', '-nostdin', '-y', ...args, ...(file.endsWith('.mp4') ? ['-movflags', '+faststart'] : []), temp], { signal });
  await fs.rename(temp, file);
}

// Was SponsorBlock überspringt: bezahlte Werbung, Eigenwerbung und Aufrufe zum Abonnieren.
const SPONSOR_CATEGORIES = 'sponsor,selfpromo,interaction';
const SUBTITLE_CODE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/;

// Zusätze beim Download. Bei Abschnitten passen Untertitel, Kapitel und SponsorBlock nicht zur Zeit,
// dort bleiben sie weg.
function extraArgs(options, hasSections) {
  if (hasSections) return [];
  const args = [];
  if (options.sponsorBlock) args.push('--sponsorblock-remove', SPONSOR_CATEGORIES);
  if (options.chapters) args.push('--embed-chapters');
  const subtitle = options.subtitle;
  // Untertitel von der Seite selbst bettet Vitool nach dem Download ein. Die übrigen kennt yt-dlp,
  // bei einem Stream von einer Seite etwa die Untertitelspuren in seiner Playlist.
  if (options.mode !== 'audio' && subtitle && !Number.isInteger(subtitle.page) && SUBTITLE_CODE.test(subtitle.code ?? '')) {
    args.push(subtitle.auto ? '--write-auto-subs' : '--write-subs', '--sub-langs', subtitle.code, '--embed-subs');
  }
  return args;
}

function buildArgs(options, tools, tempDir) {
  const { url, mode, height, sections, exact, headers } = options;
  const hasSections = sections.length > 0;
  // Ein auf der Seite gefundener Stream heißt meist nur "master", der Titel kommt dann von der Seite.
  const baseTitle = options.pageUrl && options.title ? safeFolderName(options.title).replace(/%/g, '%%') : '%(title).120B';
  // Eine andere Tonsprache steht im Dateinamen. So überschreiben sich zwei Fassungen nicht gegenseitig.
  const plan = audioPlan(options);
  const title = plan.suffix ? `${baseTitle} [${plan.suffix}]` : baseTitle;
  const name = hasSections
    ? `${title} [%(section_start).1f-%(section_end).1f].%(ext)s`
    : `${title}.%(ext)s`;
  // Fehlt die Sprache doch einmal, lädt yt-dlp die übliche Tonspur statt abzubrechen.
  // Beim Bild steht dann "bv" statt "bv*": Sonst nimmt yt-dlp bei kleiner Auflösung eine
  // fertige Datei mit Bild und Originalton und lässt die gewählte Tonspur weg.
  const pick = plan.tracks.length === 1 ? `[language=${plan.tracks[0].code}]` : null;
  const several = plan.multi ? plan.tracks.map((track) => `ba[language=${track.code}]`).join('+') : null;

  const args = [
    ...commonArgs(tools),
    ...headerArgs(headers),
    '--ffmpeg-location', path.dirname(tools.path('ffmpegDownload') ?? tools.path('ffmpeg')),
    '--no-mtime',
    '--newline',
    '--progress',
    '--no-quiet',
    '--progress-template', `download:${PROGRESS_MARKER}%(progress._percent|)s|%(progress._speed_str|)s|%(progress._eta_str|)s`,
    '--print', `after_move:${FILE_MARKER}%(filepath)s`,
    // Welche Sprachen tatsächlich geladen wurden, etwa "de+en". Fehlt eine, weicht yt-dlp aus.
    '--print', `after_move:${LANGUAGE_MARKER}%(language|)s`,
    '-P', tempDir,
    '-o', name,
  ];

  if (mode === 'audio') {
    args.push('-f', pick ? `ba${pick}/b${pick}/ba/b` : 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
  } else {
    // Die Auflösung muss zuerst stehen, sonst gewinnt H.264 auch bei niedriger Qualität.
    let format = 'bv*+ba/b';
    // Ausweichen ohne "*": Mit mehreren Tonspuren würde yt-dlp sonst den Ton einer fertigen Datei zusätzlich anhängen.
    if (several) format = `bv+${several}/bv+ba/b`;
    else if (pick) format = `bv+ba${pick}/b${pick}/bv*+ba/b`;
    args.push('-f', format, '-S', `${height ? `res:${height}` : 'res'},vcodec:h264,acodec:aac`);
    // Mehrere Tonspuren passen zuverlässig nur in eine MKV.
    if (several) args.push('--audio-multistreams', '--merge-output-format', 'mkv');
    else args.push('--merge-output-format', 'mp4');
  }

  sections.forEach(({ start, end }) => {
    args.push('--download-sections', `*${secondsToTime(start)}-${secondsToTime(end)}`);
  });
  if (!hasSections) args.push('--concurrent-fragments', String(FRAGMENTS_AT_ONCE));
  // Eine Live-Aufnahme landet als MPEG-TS. Das bleibt auch lesbar, wenn man die Aufnahme mittendrin beendet.
  if (options.live) args.push('--hls-use-mpegts');
  // YouTube drosselt lange Anfragen stark, in kleinen Stücken lädt FFmpeg mit voller Geschwindigkeit.
  if (hasSections) args.push('--downloader-args', `ffmpeg_i:-request_size ${SECTION_REQUEST_BYTES}`);
  if (hasSections && exact) args.push('--force-keyframes-at-cuts');
  args.push(...extraArgs(options, hasSections));

  args.push('--', url);
  return args;
}

function validate(options) {
  if (!/^https?:\/\//i.test(options.url ?? '')) throw new UserError(t('Bitte gib einen gültigen Link ein.'));
  if (!options.folder) throw new UserError(t('Bitte wähle einen Zielordner.'));

  const seen = new Set();
  for (const { start, end } of options.sections) {
    if (!(end > start) || start < 0) throw new UserError(t('Bei einem Abschnitt liegt das Ende vor dem Start.'));
    if (options.duration && end > options.duration + 1) {
      throw new UserError(t('Ein Abschnitt geht über das Ende des Videos hinaus.'));
    }
    const key = `${start}-${end}`;
    if (seen.has(key)) throw new UserError(t('Zwei Abschnitte sind identisch. Entferne bitte einen davon.'));
    seen.add(key);
  }
}

function mergedName(files) {
  const { name, ext } = path.parse(files[0]);
  return `${name.replace(/ \[[\d.]+-[\d.]+\]$/, '')} (${t('zusammengefügt')})${ext}`;
}

// Manche Seiten liefern Vorschau und Bild nur mit passender Herkunftsangabe aus.
function installPreviewHeaders() {
  const urls = ['http://*/*', 'https://*/*'];
  const streamTypes = ['xhr', 'fetch', 'media'];
  let current = null;

  const applies = ({ resourceType, url }) => current
    && (streamTypes.includes(resourceType) || (resourceType === 'image' && url === current.thumbnail));

  session.defaultSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    if (applies(details)) {
      headers.Referer = current.referer;
      if (current.userAgent) headers['User-Agent'] = current.userAgent;
    }
    callback({ requestHeaders: headers });
  });

  // Der Stream-Player lädt die Stücke per Skript, dafür muss die Antwort das erlauben.
  session.defaultSession.webRequest.onHeadersReceived({ urls }, (details, callback) => {
    if (!current || !['xhr', 'fetch'].includes(details.resourceType)) {
      callback({});
      return;
    }
    const headers = Object.fromEntries(Object.entries(details.responseHeaders)
      .filter(([name]) => !name.toLowerCase().startsWith('access-control-allow-')));
    callback({ responseHeaders: { ...headers, 'Access-Control-Allow-Origin': ['*'] } });
  });

  return (info) => {
    current = {
      referer: info.previewHeaders?.Referer ?? info.url,
      userAgent: info.previewHeaders?.['User-Agent'] ?? null,
      thumbnail: info.thumbnail,
    };
  };
}

function register({ ipcMain, queue, store, tools, send, ytdlp }) {
  const setPreviewSource = installPreviewHeaders();
  const finder = createPageFinder({ send });
  const getHistory = () => store.get('history');
  let probeController = null;

  // Kennt yt-dlp eine Seite aus einer Liste nicht, sucht Vitool das Video unsichtbar auf der Seite.
  async function findOnPage(options, job) {
    job.update({ detail: t('Sucht das Video auf der Seite …'), progress: null });
    const { source } = await finder.probe(options.url, { signal: job.signal });
    if (!source) {
      const error = new UserError(t('Vitool hat auf dieser Seite kein Video gefunden. Öffne die Seite und starte es selbst.'));
      error.fix = { kind: 'page', url: options.url };
      throw error;
    }
    const title = options.namedByLink ? options.title : source.title || options.title;
    job.update({ title });
    return { ...options, url: source.url, headers: source.headers, pageUrl: options.url, title, subtitles: source.subtitles };
  }

  // Untertitel, die der Player geladen hat, landen als SRT neben dem Video. Klappt die Umwandlung nicht, bleibt es VTT.
  // ASS bleibt ASS, sonst ginge die Gestaltung verloren.
  async function saveSubtitles(list, videoPath, tempDir, signal) {
    const saved = [];
    const { name } = path.parse(videoPath);
    for (const [index, item] of list.slice(0, SUBTITLE_LIMIT).entries()) {
      try {
        const response = await fetch(item.url, { headers: item.headers ?? {}, signal });
        if (!response.ok) continue;
        const text = await response.text();
        const base = path.join(tempDir, `${name}${index ? `.${index + 1}` : ''}`);
        let file = `${base}.${subtitleFormat(text)}`;
        await fs.writeFile(file, text);
        if (file.endsWith('.vtt')) {
          try {
            await run(tools.path('ffmpeg'), ['-y', '-loglevel', 'error', '-i', file, `${base}.srt`], { signal });
            file = `${base}.srt`;
          } catch (error) {
            if (signal?.aborted) throw error;
          }
        }
        saved.push(await moveFile(file, path.dirname(videoPath)));
      } catch (error) {
        if (signal?.aborted) throw new CanceledError();
      }
    }
    return saved;
  }

  // Bettet einen auf der Seite gefundenen Untertitel ins Video ein. In MP4 verliert ASS seine Gestaltung,
  // deshalb liegt er dann zusätzlich als Datei daneben. Klappt das Einbetten nicht, bleibt nur die Datei.
  async function embedPageSubtitle(item, videoPath, tempDir, signal) {
    let text;
    try {
      const response = await fetch(item.url, { headers: item.headers ?? {}, signal });
      if (!response.ok) return [];
      text = await response.text();
    } catch {
      if (signal?.aborted) throw new CanceledError();
      return [];
    }
    const format = subtitleFormat(text);
    const subtitleFile = path.join(tempDir, `untertitel.${format}`);
    await fs.writeFile(subtitleFile, text);
    const { name, ext } = path.parse(videoPath);
    const container = ext.toLowerCase();
    let codec = format === 'ass' ? 'ass' : 'srt';
    if (['.mp4', '.m4v', '.mov'].includes(container)) codec = 'mov_text';
    else if (container === '.webm') codec = 'webvtt';
    const language = ISO_639_2[String(item.language ?? '').split('-')[0].toLowerCase()] ?? 'und';
    const output = path.join(path.dirname(videoPath), `${name}.untertitel${ext}`);
    const beside = () => moveFile(subtitleFile, path.dirname(videoPath), `${name}.${format}`);
    try {
      await run(tools.path('ffmpeg'), [
        '-hide_banner', '-nostdin', '-y', '-i', videoPath, '-i', subtitleFile,
        '-map', '0:v?', '-map', '0:a?', '-map', '1:0', '-c', 'copy', '-c:s', codec,
        '-metadata:s:s:0', `language=${language}`, ...(item.label ? ['-metadata:s:s:0', `title=${item.label}`] : []),
        '-disposition:s:0', 'default', ...(codec === 'mov_text' ? ['-movflags', '+faststart'] : []), output,
      ], { signal });
      await fs.rename(output, videoPath);
      return format === 'ass' && codec !== 'ass' ? [await beside()] : [];
    } catch {
      await fs.rm(output, { force: true }).catch(() => {});
      if (signal?.aborted) throw new CanceledError();
      return [await beside()];
    }
  }

  // Beendet man eine Live-Aufnahme, liegt nur die halbe Datei von yt-dlp im Arbeitsordner.
  // FFmpeg schreibt sie ohne neues Kodieren in eine fertige MP4. Klappt das nicht, bleibt sie als TS-Datei.
  async function keepRecording(tempDir, signal) {
    const entries = await fs.readdir(tempDir, { withFileTypes: true });
    const sizes = await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
      const file = path.join(tempDir, entry.name);
      return { file, size: (await fs.stat(file)).size };
    }));
    const part = sizes.filter((item) => item.size > 0).sort((a, b) => b.size - a.size)[0];
    if (!part) throw new UserError(t('Bis jetzt wurde noch nichts aufgenommen.'));
    const base = path.basename(part.file).replace(/\.part(-Frag\d+)?$/i, '').replace(/\.(ytdl|temp)$/i, '')
      .replace(/\.[a-z0-9]{2,4}$/i, '').replace(/\.f[\w-]+$/i, '');
    const output = path.join(tempDir, `${base}.mp4`);
    const source = path.join(tempDir, `aufnahme-${randomUUID()}.ts`);
    await fs.rename(part.file, source);
    try {
      await run(tools.path('ffmpeg'), [
        '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt', '-i', source,
        '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', output,
      ], { signal });
      await fs.rm(source, { force: true });
      return output;
    } catch (error) {
      if (signal?.aborted) throw new CanceledError();
      await fs.rm(output, { force: true }).catch(() => {});
      const kept = path.join(tempDir, `${base}.ts`);
      await fs.rename(source, kept);
      return kept;
    }
  }

  function addHistory(entry) {
    store.set('history', [entry, ...getHistory()].slice(0, HISTORY_LIMIT));
    send('download:historyChanged', getHistory());
  }

  async function runDownload(options, job) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vitool-'));
    const sectionCount = options.sections.length;
    const files = [];
    const loadedLanguages = [];
    let finishedSections = 0;
    // Wie viele Teile yt-dlp lädt (Video und Ton getrennt oder zusammen) und beim wievielten es ist.
    let streamCount = 1;
    let stream = -1;
    let shown = 0;
    // Ein neuer Versuch beginnt bei null, sonst stimmen Dateiliste und Fortschritt nicht.
    const reset = () => {
      files.length = 0;
      loadedLanguages.length = 0;
      finishedSections = 0;
      streamCount = 1;
      stream = -1;
      shown = 0;
    };

    // Bei Abschnitten meldet yt-dlp nur das Ende eines Teils, die Zwischenstände kommen von FFmpeg.
    const onSectionProgress = (finishedPart) => {
      const current = Math.min(finishedSections + 1, sectionCount);
      job.update({
        progress: ((finishedSections + finishedPart) / sectionCount) * 100,
        detail: sectionCount > 1 ? t('Abschnitt {number} von {total}', { number: current, total: sectionCount }) : t('Lädt Abschnitt'),
      });
    };

    const onFfmpegTime = (line) => {
      const match = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
      if (!match) return;
      const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      const section = options.sections[Math.min(finishedSections, sectionCount - 1)];
      onSectionProgress(Math.min(seconds / (section.end - section.start), 1));
    };

    // Kommen Video und Ton getrennt, laufen die Prozente zweimal bis 100. Bei Streams aus vielen Stücken
    // schätzt yt-dlp die Größe laufend neu, die Prozente fallen dann kurz zurück. Der Balken bleibt trotzdem stehen.
    const onStreamProgress = (value, speed, eta) => {
      const remaining = eta && eta !== 'Unknown' ? t('noch {time}', { time: eta }) : '';
      shown = Math.max(shown, ((Math.max(stream, 0) + value / 100) / streamCount) * 100);
      job.update({
        progress: shown,
        detail: [t('Lädt'), speed.trim().replace('Unknown B/s', ''), remaining].filter(Boolean).join(' · '),
      });
    };

    const onLine = (line) => {
      const formats = /Downloading \d+ format\(s\): (\S+)/.exec(line);
      if (formats) streamCount = formats[1].split('+').length;
      if (line.startsWith('[download] Destination:')) stream = Math.min(stream + 1, streamCount - 1);
      if (line.startsWith(LANGUAGE_MARKER)) {
        loadedLanguages.push(line.slice(LANGUAGE_MARKER.length).trim());
      } else if (line.startsWith(FILE_MARKER)) {
        files.push(line.slice(FILE_MARKER.length).trim());
      } else if (line.startsWith(PROGRESS_MARKER)) {
        const [percent, speed, eta] = line.slice(PROGRESS_MARKER.length).split('|');
        const value = Number.parseFloat(percent);
        if (!Number.isFinite(value)) return;
        if (!sectionCount) onStreamProgress(value, speed, eta);
        else if (value >= 100) {
          finishedSections += 1;
          onSectionProgress(0);
        }
      } else if (sectionCount) {
        onFfmpegTime(line);
      }
    };

    // Eine Live-Aufnahme läuft bis zum Ende des Streams. Beendet man sie vorher, stoppt yt-dlp über das eigene Signal.
    const live = Boolean(options.live) && !sectionCount;
    const recordSignal = live && job.stopSignal ? AbortSignal.any([job.signal, job.stopSignal]) : job.signal;
    const stopped = () => live && Boolean(job.stopSignal?.aborted) && !job.signal.aborted;
    let clock = null;
    if (live) {
      const started = Date.now();
      const tick = () => {
        if (job.stopSignal?.aborted) return;
        job.update({ detail: t('Nimmt auf · {time}', { time: clockTime((Date.now() - started) / 1000) }), progress: null });
      };
      job.update({ stoppable: true, live: true });
      clock = setInterval(tick, 1000);
    }

    const download = (current) => ytdlp.run(buildArgs(current, tools, tempDir), {
      onLine,
      signal: recordSignal,
      // Streams von einer gefundenen Seite bringen ihre eigenen Cookies mit.
      signIn: !current.pageUrl,
      onStatus: (detail, retrying) => {
        if (retrying) reset();
        job.update({ detail, progress: null });
      },
    });

    let current = options;
    try {
      job.update({ detail: options.sections.length ? t('Lädt Abschnitte …') : t('Lädt …') });
      try {
        await download(current);
      } catch (error) {
        if (stopped()) {
          clearInterval(clock);
          job.update({ stoppable: false, detail: t('Speichert die Aufnahme …'), progress: null });
          files.length = 0;
          files.push(await keepRecording(tempDir, job.signal));
        } else {
          if (current.pageUrl || !pageUnknown(error) || job.signal.aborted) throw error;
          current = await findOnPage(options, job);
          reset();
          job.update({ detail: t('Lädt …') });
          await download(current);
        }
      }
      clearInterval(clock);
      job.update({ stoppable: false });
      if (files.length === 0) throw new Error(t('Keine Datei erhalten'));
      const plan = audioPlan(current);
      const expected = plan.tracks.map((track) => track.code).join('+');
      // Beschriftet wird nur, wenn yt-dlp genau die gewählten Sprachen geladen hat.
      if (current.mode !== 'audio' && plan.tracks.length && loadedLanguages.length && loadedLanguages.every((value) => value === expected)) {
        job.update({ detail: t('Benennt Tonspuren …'), progress: null });
        for (const file of files) await labelAudioTracks(tools, file, plan.tracks, job.signal);
      }

      let results = files;
      if (options.merge && files.length > 1) {
        job.update({ detail: t('Fügt Abschnitte zusammen …'), progress: null });
        const output = path.join(tempDir, mergedName(files));
        results = [await concatFiles(tools.path('ffmpeg'), files, output, job.signal)];
      }

      const saved = [];
      for (const file of results) saved.push(await moveFile(file, options.folder));
      // Zu einem Abschnitt passen die Zeiten der Untertitel nicht, sie gelten für das ganze Video.
      const withSubtitles = current.mode !== 'audio' && !current.sections.length;
      const chosen = Number.isInteger(current.subtitle?.page) ? current.subtitles?.[current.subtitle.page] : null;
      if (withSubtitles && chosen) {
        job.update({ detail: t('Lädt Untertitel …'), progress: null });
        saved.push(...await embedPageSubtitle(chosen, saved[0], tempDir, job.signal));
      } else if (withSubtitles && current.subtitle === undefined && current.subtitles?.length) {
        // Aus einer Liste geladen, ohne Auswahl: Alle gefundenen Untertitel landen neben dem Video.
        job.update({ detail: t('Lädt Untertitel …'), progress: null });
        saved.push(...await saveSubtitles(current.subtitles, saved[0], tempDir, job.signal));
      }

      addHistory({
        id: randomUUID(),
        title: current.title,
        thumbnail: options.thumbnail ?? null,
        url: current.pageUrl ?? options.url,
        mode: options.mode,
        files: saved,
        date: new Date().toISOString(),
      });
      if (options.openInCut) send('app:openInCut', saved[0]);
      return saved[0];
    } finally {
      clearInterval(clock);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function readInfo(url, source = null) {
    if (!/^https?:\/\//i.test(url ?? '')) throw new UserError(t('Bitte gib einen gültigen Link ein.'));
    const args = [...commonArgs(tools), ...headerArgs(source?.headers), '-J', '--no-warnings', '--playlist-items', '1', '--', url];
    const { stdout } = await ytdlp.run(args, { signIn: !source });
    const info = normalizeInfo(JSON.parse(stdout), url);
    if (source) {
      // Der Stream heißt meist nur "master" oder "index", die Seite hat den lesbaren Titel.
      Object.assign(info, {
        title: source.title || info.title,
        headers: source.headers,
        pageUrl: source.pageUrl,
        subtitles: source.subtitles ?? [],
        subtitleTracks: [...(info.subtitleTracks ?? []), ...pageSubtitleTracks(source.subtitles)],
        playlist: null,
      });
    }
    setPreviewSource(info);
    return info;
  }

  ipcMain.handle('download:info', async (_event, url) => {
    try {
      return { ok: true, info: await readInfo(url) };
    } catch (error) {
      return { ok: false, error: toGermanMessage(error), canSearchPage: pageUnknown(error), fix: error?.fix ?? null };
    }
  });

  // Erst unsichtbar suchen. Findet Vitool kein Video, aber viele gleichartige Links, ist es wohl eine Übersicht.
  ipcMain.handle('download:probe', async (_event, url) => {
    probeController?.abort();
    const controller = new AbortController();
    probeController = controller;
    try {
      if (!/^https?:\/\//i.test(url ?? '')) throw new UserError(t('Bitte gib einen gültigen Link ein.'));
      const result = await finder.probe(url, { signal: controller.signal, links: true });
      const info = result.source ? await readInfo(result.source.url, result.source) : null;
      // Auf einer Seite mit Video sind gleichartige Links meist nur das Menü, nicht weitere Folgen.
      const links = !info && result.links.length ? linkList(result.links, result.title || t('Linkliste'), url) : null;
      return { ok: true, info, links };
    } catch (error) {
      if (error instanceof CanceledError) return { ok: false, canceled: true };
      return { ok: false, error: toGermanMessage(error) };
    } finally {
      if (probeController === controller) probeController = null;
    }
  });

  ipcMain.handle('download:cancelProbe', () => probeController?.abort());

  // Mehrere eingefügte Links oder der Inhalt einer Textdatei.
  ipcMain.handle('download:links', (_event, text) => {
    const urls = extractUrls(text);
    if (urls.length === 0) return { ok: false, error: t('In diesem Text wurde kein Link gefunden.') };
    return { ok: true, playlist: linkList(urls.map((url) => ({ url })), t('Linkliste')) };
  });

  ipcMain.handle('download:findOnPage', (event, url) => {
    if (!/^https?:\/\//i.test(url ?? '')) return { ok: false, error: t('Bitte gib einen gültigen Link ein.') };
    finder.open(url, BrowserWindow.fromWebContents(event.sender));
    return { ok: true };
  });

  ipcMain.handle('download:fromPage', async (_event, id) => {
    try {
      const source = await finder.take(id);
      if (!source) throw new UserError(t('Dieses Video ist nicht mehr in der Liste. Spiele es bitte noch einmal ab.'));
      const info = await readInfo(source.url, source);
      finder.close();
      return { ok: true, info };
    } catch (error) {
      return { ok: false, error: toGermanMessage(error) };
    }
  });

  ipcMain.handle('download:closeFinder', () => finder.close());

  ipcMain.handle('download:start', (_event, options) => {
    try {
      validate(options);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    queue.add({
      title: options.title,
      kind: 'download',
      run: (job) => runDownload(options, job),
    });
    return { ok: true };
  });

  ipcMain.handle('download:playlist', async (_event, url) => {
    try {
      if (!/^https?:\/\//i.test(url ?? '')) throw new UserError(t('Bitte gib einen gültigen Link ein.'));
      const base = commonArgs(tools).filter((arg) => arg !== '--no-playlist');
      const args = [...base, '-J', '--flat-playlist', '--yes-playlist', '--no-warnings', '--', url];
      const { stdout } = await ytdlp.run(args);
      return { ok: true, playlist: normalizePlaylist(JSON.parse(stdout), url) };
    } catch (error) {
      return { ok: false, error: toGermanMessage(error), fix: error?.fix ?? null };
    }
  });

  // Jedes Video wird ein eigener Auftrag und erscheint einzeln im Verlauf.
  ipcMain.handle('download:playlistStart', async (_event, options) => {
    try {
      if (!options.folder) throw new UserError(t('Bitte wähle einen Zielordner.'));
      if (!options.entries?.length) throw new UserError(t('Bitte wähle mindestens ein Video aus.'));
      const folder = options.subfolder ? path.join(options.folder, safeFolderName(options.playlistTitle)) : options.folder;
      await fs.mkdir(folder, { recursive: true });
      const settings = store.get('settings') ?? {};
      options.entries.forEach((entry) => {
        const single = {
          url: entry.url,
          title: entry.title,
          namedByLink: Boolean(entry.namedByLink),
          thumbnail: entry.thumbnail,
          duration: entry.duration,
          mode: options.mode,
          height: options.height,
          sections: [],
          exact: false,
          merge: false,
          folder,
          openInCut: false,
          // Kapitel und SponsorBlock wie beim einzelnen Video, nach den gemerkten Häkchen.
          chapters: settings.downloadChapters !== false,
          sponsorBlock: Boolean(settings.sponsorBlock) && /^https?:\/\/([^/]+\.)?(youtube\.com|youtu\.be)\//i.test(entry.url ?? ''),
        };
        validate(single);
        queue.add({ title: entry.title, kind: 'download', run: (job) => runDownload(single, job) });
      });
      return { ok: true, count: options.entries.length, folder };
    } catch (error) {
      return { ok: false, error: toGermanMessage(error) };
    }
  });

  ipcMain.handle('download:history', () => getHistory());
  ipcMain.handle('download:clearHistory', () => {
    store.set('history', []);
    return [];
  });
}

module.exports = { register, buildArgs, normalizeInfo, commonArgs, extractUrls, linkList };
