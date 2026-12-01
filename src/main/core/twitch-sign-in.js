// Freiwillige Anmeldung bei Twitch. Ohne sie bekommt yt-dlp bei vielen Live-Streams nur Werbung zu sehen,
// mit ihr gelten Abos und Turbo des Kontos auch in Vitool. Sie läuft in einem eigenen Fenster mit eigenem
// Speicher. An yt-dlp geht nur das Anmeldecookie, als Datei, die gleich nach dem Lauf wieder gelöscht wird.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { BrowserWindow, session } = require('electron');
const { t } = require('./i18n');
const { cookieLine, plainUserAgent } = require('./sign-in');

const PARTITION = 'persist:vitool-twitch';
const LOGIN_URL = 'https://www.twitch.tv/login';
const TOKEN_COOKIE = 'auth-token';
// Die öffentliche Kennung der Twitch-Webseite. Für sie stellt Twitch das Anmeldecookie aus.
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

function isTwitch(url) {
  try {
    return /(^|\.)twitch\.tv$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

// Aus dem Browser kopiert, steht oft noch der Name davor oder es sind Anführungszeichen dabei.
function cleanToken(text) {
  return String(text ?? '').trim().replace(/^auth-token\s*[=:]\s*/i, '').replace(/^OAuth\s+/i, '').replace(/^["']|["';]$/g, '').trim();
}

function createTwitchSignIn({ send, store }) {
  const twitchSession = session.fromPartition(PARTITION);
  let win = null;

  twitchSession.setUserAgent(plainUserAgent(twitchSession.getUserAgent()));
  twitchSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  twitchSession.on('will-download', (event) => event.preventDefault());

  async function token() {
    const cookies = await twitchSession.cookies.get({ name: TOKEN_COOKIE });
    return cookies.find((cookie) => /(^|\.)twitch\.tv$/i.test(cookie.domain.replace(/^\./, '')) && cookie.value) ?? null;
  }

  async function isSignedIn() {
    return Boolean(await token());
  }

  // Der Kontoname: nach der Anmeldung im Fenster aus dem Cookie "login", beim Einfügen von Twitch selbst.
  async function accountName() {
    const [login] = await twitchSession.cookies.get({ name: 'login' });
    return login?.value || store?.get('twitchUser') || null;
  }

  async function status() {
    const signedIn = await isSignedIn();
    return { signedIn, open: Boolean(win), user: signedIn ? await accountName() : null };
  }

  // Für alle, deren Anmeldung im Fenster nicht klappt, etwa mit Passkey: den Schlüssel aus dem eigenen Browser
  // übernehmen. Twitch prüft ihn, bevor Vitool ihn speichert.
  async function useToken(text) {
    const value = cleanToken(text);
    if (!/^[a-z0-9]{20,40}$/i.test(value)) {
      return { ok: false, error: t('Das sieht nicht wie der Wert von „auth-token“ aus. Er besteht aus etwa 30 Buchstaben und Ziffern.') };
    }
    let data;
    try {
      const response = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { Authorization: `OAuth ${value}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        return { ok: false, error: t('Twitch kennt diesen Wert nicht. Kopiere ihn bitte noch einmal, während du im Browser bei Twitch angemeldet bist.') };
      }
      data = await response.json();
    } catch {
      return { ok: false, error: t('Twitch ist gerade nicht erreichbar. Prüfe bitte deine Internetverbindung.') };
    }
    // Nur ein Schlüssel der Twitch-Webseite gilt auch für die Streams. Andere Programme haben eigene.
    if (data.client_id !== WEB_CLIENT_ID) {
      return { ok: false, error: t('Dieser Wert stammt nicht von der Twitch-Webseite. Nimm bitte „auth-token“ aus den Cookies von twitch.tv.') };
    }
    const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 365 * 24 * 3600;
    store?.set('twitchUser', data.login ?? null);
    await twitchSession.cookies.set({
      url: 'https://www.twitch.tv',
      domain: '.twitch.tv',
      path: '/',
      name: TOKEN_COOKIE,
      value,
      secure: true,
      expirationDate: Math.floor(Date.now() / 1000) + seconds,
    });
    await report();
    return { ok: true, user: data.login ?? null };
  }

  async function report() {
    send('twitch:status', await status());
  }

  // Twitch wechselt nach der Anmeldung nur innerhalb der Seite. Verlässlich ist das neue Cookie.
  twitchSession.cookies.on('changed', (_event, cookie, _cause, removed) => {
    if (cookie.name !== TOKEN_COOKIE) return;
    report();
    if (!removed && win) setTimeout(() => win?.close(), 1500);
  });

  function open(owner) {
    if (win) {
      win.focus();
      return;
    }
    win = new BrowserWindow({
      width: 520,
      height: 760,
      title: t('Vitool: Bei Twitch anmelden'),
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        preload: path.join(__dirname, '..', 'twitch-sign-in-preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.setMenuBarVisibility(false);
    win.on('page-title-updated', (event) => event.preventDefault());
    // Neue Fenster öffnen sich nicht, die Anmeldung bleibt in diesem einen.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:/i.test(url)) win.loadURL(url);
      return { action: 'deny' };
    });
    win.on('closed', () => {
      win = null;
      report();
    });
    owner?.once('closed', () => win?.close());
    win.loadURL(LOGIN_URL);
    report();
  }

  // Macht die Anmeldung auch bei Twitch ungültig und löscht sie dann aus Vitool.
  async function signOut() {
    win?.close();
    const current = await token();
    if (current) {
      const body = new URLSearchParams({ client_id: WEB_CLIENT_ID, token: current.value });
      await fetch('https://id.twitch.tv/oauth2/revoke', { method: 'POST', body, signal: AbortSignal.timeout(8000) }).catch(() => {});
    }
    await twitchSession.clearStorageData();
    await twitchSession.clearCache();
    store?.set('twitchUser', null);
    await report();
  }

  // Schreibt nur das Anmeldecookie in eine kurzlebige Datei. yt-dlp braucht es für gql.twitch.tv.
  async function writeCookieFile() {
    const current = await token();
    if (!current) return null;
    const file = path.join(os.tmpdir(), `vitool-twitch-${randomUUID()}.txt`);
    const line = cookieLine({ ...current, domain: '.twitch.tv', hostOnly: false, httpOnly: false, path: '/' });
    await fs.writeFile(file, ['# Netscape HTTP Cookie File', line, ''].join('\n'), { encoding: 'utf8', mode: 0o600 });
    return file;
  }

  return { open, signOut, status, report, isSignedIn, writeCookieFile, isTwitch, useToken };
}

module.exports = { createTwitchSignIn, isTwitch };
