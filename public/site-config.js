// Einstellungen für die Startseite, die sich ohne Code-Änderung austauschen lassen.
window.JT_CONFIG = {
  spotifindUrl: 'https://spotifind.de/jokes-tonic-paderborn',
  instagramUrl: 'https://www.instagram.com/helenevontroja_',

  newsletter: {
    // 'server' = Anmeldung über den eigenen Server → Brevo mit Double-Opt-in und Rabattcode.
    //            Solange kein BREVO_API_KEY in .env steht, läuft der Server selbst im Demo-Modus
    //            (Mails landen in data/outbox).
    // 'demo'   = nichts wird verschickt, nur Erfolgsmeldung. Die Vorschau auf GitHub Pages nutzt das automatisch.
    provider: 'server',
  },
};
