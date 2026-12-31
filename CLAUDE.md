# Regeln für die Arbeit an diesem Projekt

Ticketseite von Jokes & Tonic mit **echtem Verkauf**. Aufbau: [`README.md`](README.md), Betrieb: [`DEPLOY.md`](DEPLOY.md).

## Änderungen

- **Nie direkt auf `main` committen oder pushen.** Jede Änderung bekommt einen eigenen Branch und einen Pull Request.
- **Nie selbst mergen**, auch kein Auto-Merge. Das macht der Inhaber des Repos.
- **Ein Push auf `main` geht sofort live** auf Render. Ein Merge zählt als Push.
- Vor jedem Pull Request muss `npm test` grün sein. Tests nicht überspringen oder abschwächen, damit sie grün werden.
- Jede Testdatei lädt als Erstes `require('./clock')` (feste Testuhr). Tests dürfen nie vom echten Datum abhängen.

## Geheimnisse

- Keine Geheimnisse ins Repo, in Logs oder in den Chat: Schlüssel von Stripe und Brevo, `ADMIN_PASSWORD`, `SCAN_PIN`, `SESSION_SECRET`.
- Live-Werte stehen nur in Render → Environment. `.env` bleibt lokal, in `.env.example` stehen nur Platzhalter.

## Zahlungen und Daten

- Lokal und in der Umgebung von Claude nur den Stripe-Testmodus oder die Testzahlung (`mock`) verwenden, nie Live-Schlüssel.
- Die Live-Datenbank `tickets.db` auf Render nie anfassen.
- Die Datenbankstruktur nur per Migration ohne Datenverlust ändern. Vorher ein Backup machen (`npm run backup`). Die Migration mit einer Datenbank im alten Stand testen.

## Antworten

- Auf Deutsch und einfach erklärt.
- Am Ende immer: **was geändert** wurde, **wie getestet** wurde und **was der Nutzer prüfen soll**.
