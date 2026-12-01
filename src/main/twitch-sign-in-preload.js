// Nur für das Twitch-Anmeldefenster: Passkeys ("Hauptschlüssel") gehen hier nicht. Sie liegen meist im
// Passwortmanager des eigenen Browsers, und Windows fragt sonst nach einem USB-Sicherheitsschlüssel.
// Ohne die Schnittstelle bietet Twitch die Anmeldung mit Passwort an.
const { contextBridge, webFrame } = require('electron');

function withoutPasskeys() {
  const refuse = () => Promise.reject(new DOMException('Passkeys are not available here.', 'NotAllowedError'));
  try {
    Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true, writable: true });
  } catch {
    // Lässt sich die Angabe nicht ändern, bleibt sie, wie sie ist.
  }
  for (const name of ['get', 'create']) {
    try {
      Object.defineProperty(CredentialsContainer.prototype, name, { value: refuse, configurable: true, writable: true });
    } catch {
      // Wie oben.
    }
  }
}

if (contextBridge.executeInMainWorld) {
  contextBridge.executeInMainWorld({ func: withoutPasskeys });
} else {
  webFrame.executeJavaScript(`(${withoutPasskeys})()`);
}
