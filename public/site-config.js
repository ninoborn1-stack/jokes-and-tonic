// Einstellungen für die Startseite, die sich ohne Code-Änderung austauschen lassen.
window.JT_CONFIG = {
  // ⚠ Platzhalter: Link zu Helenes Profil in der App SPOTIFIND eintragen, z. B. 'https://…'
  spotifindUrl: '',
  instagramUrl: 'https://www.instagram.com/helenevontroja_',

  newsletter: {
    // 'demo'     = nichts wird verschickt, nur Erfolgsmeldung (Vorschau)
    // 'brevo'    = Brevo-Formular: in Brevo ein Anmeldeformular mit Double-Opt-in anlegen,
    //              die Action-URL aus dem Einbettungs-Code hier eintragen (…sibforms.com/serve/…)
    // 'endpoint' = eigener Server-Endpunkt, bekommt POST { email } als JSON
    provider: 'demo',
    brevoFormUrl: '',
    endpointUrl: '',
  },
};
