// Startet die Oberfläche: Seitenleiste, Seitenwechsel, Warteschlange und Start-Prüfung.
import downloadPage from './pages/download.js';
import cutPage from './pages/cut.js';
import convertPage from './pages/convert.js';
import toolsPage from './pages/tools.js';
import mkvPage from './pages/mkv.js';
import audioPage from './pages/audio.js';
import aiPage from './pages/ai.js';
import transcribePage from './pages/transcribe.js';
import summaryPage from './pages/summary.js';
import settingsPage from './pages/settings.js';
import { mountQueuePanel } from './components/queue-panel.js';
import { checkTools } from './components/tools-dialog.js';
import { installVideoKeys } from './components/video-controls.js';
import { setupVolume } from './utils/volume.js';
import { el, icon } from './utils/dom.js';
import { t } from './utils/i18n.js';
import { setupSidebar } from './components/sidebar.js';
import { attachNavTip } from './components/nav-tip.js';
import { ICONS } from './utils/icons.js';
import { setNavigator, setCurrentPage } from './utils/navigation.js';
import { applyTheme, applyGlass } from './utils/themes.js';
import { setupUpdateNotice } from './components/update-notice.js';
import { showWhatsNew } from './components/whats-new-dialog.js';

applyTheme(window.vitool.i18n.theme);
// Die Sprache der Seite bestimmt auch die Schriftform, etwa bei Zeichen, die Chinesisch und Japanisch teilen.
document.documentElement.lang = window.vitool.i18n.language;
// Die Entwicklerversion zeigt wie in der Taskleiste ein oranges DEV-Schild am Logo.
if (window.vitool.i18n.dev) document.documentElement.dataset.dev = '';
if (window.vitool.i18n.glass) applyGlass(true);

// Neue Bereiche: Seite anlegen und hier eintragen.
const pages = [downloadPage, cutPage, convertPage, toolsPage, mkvPage, audioPage, aiPage, transcribePage, summaryPage, settingsPage];

const nav = document.getElementById('nav');
const navBottom = document.getElementById('nav-bottom');
const pageRoot = document.getElementById('page');
const navButtons = new Map();
const pageRoots = new Map();

function showPage(id, data) {
  setCurrentPage(id);
  pages.forEach((page) => {
    const active = page.id === id;
    navButtons.get(page.id).classList.toggle('active', active);
    navButtons.get(page.id).setAttribute('aria-current', active ? 'page' : 'false');
    pageRoots.get(page.id).hidden = !active;
    if (active) page.onShow?.(data);
    else page.onHide?.();
  });
}

pages.forEach((page) => {
  const button = document.createElement('button');
  button.className = 'nav-item';
  // Eingeklappt bleibt nur das Symbol, der Name erscheint dann beim Darüberfahren.
  button.title = page.label;
  button.append(icon(ICONS[page.id]), el('span', { class: 'nav-label' }, page.label));
  // Läuft eine Live-Aufnahme, pulsiert am Download-Symbol ein roter Punkt, auch wenn man woanders arbeitet.
  if (page.id === 'download') button.append(el('span', { class: 'live-dot nav-live', 'aria-hidden': 'true' }));
  // Beim Darüberfahren erklärt ein kurzer Satz, wofür der Bereich da ist.
  if (page.hint) attachNavTip(button, page.label, page.hint);
  button.addEventListener('click', () => showPage(page.id));
  // Einstellungen stehen ganz unten in der Leiste.
  (page.bottom ? navBottom : nav).append(button);
  navButtons.set(page.id, button);

  const root = document.createElement('div');
  root.hidden = true;
  pageRoot.append(root);
  pageRoots.set(page.id, root);
  page.mount(root);
});

window.vitool.on('app:openInCut', (filePath) => showPage('cut', { filePath }));

function markRecording(jobs) {
  const button = navButtons.get('download');
  const recording = jobs.some((job) => job.live && job.status === 'running');
  button?.classList.toggle('recording', recording);
  button?.setAttribute('title', recording ? `${downloadPage.label} · ${t('Live-Aufnahme läuft')}` : downloadPage.label);
}
window.vitool.on('queue:update', markRecording);
window.vitool.invoke('queue:list').then(markRecording);

// Wartet ein Update, zeigt die Seitenleiste das an. Gesucht wird im Hauptprozess kurz nach dem Start.
setupUpdateNotice({ settingsButton: navButtons.get('settings'), openSettings: () => showPage('settings') });
setNavigator((id, data) => showPage(id, data));

// Eine Datei, die neben einer Ablagefläche landet, soll nichts auslösen.
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());

setupSidebar({
  shell: document.querySelector('.shell'),
  bottom: navBottom,
  resizer: document.getElementById('sidebar-resizer'),
});
installVideoKeys();
setupVolume();
mountQueuePanel(document.getElementById('queue'));
showPage('download');
checkTools(document.getElementById('tools-dialog'));
// Nach einem Update einmal zeigen, was neu ist. Weggeklickt gilt die Version als gesehen.
window.vitool.invoke('app:whatsNew').then((notes) => {
  showWhatsNew(document.getElementById('whats-new'), notes, { onClose: () => window.vitool.invoke('app:whatsNewSeen') });
});
