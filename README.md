# Jokes & Tonic – Ticketseite

Ticketverkauf für **Jokes & Tonic – Paderborn unfiltered** (KamPBar, einmal im Monat donnerstags). Die Termine pflegt die Veranstalterin selbst im Admin.

**Stand:** Bezahlt wird über **Stripe Checkout**. Lokal läuft stattdessen eine Testzahlung. Der Weg zum Livegang auf jokesandtonic.de steht in [`DEPLOY.md`](DEPLOY.md).

## Was die Seite kann

| Bereich | Adresse | Funktion |
|---|---|---|
| Startseite | `/` | Kommende Termine aus der Datenbank (ohne Entwürfe), Ticketarten, Restplätze, ausverkauft-Anzeige, Bestellung |
| Testzahlung | `/pay/mock/…` | nur lokal: simuliert eine erfolgreiche oder abgebrochene Zahlung |
| Bestellung | `/bestellung/<id>` | Tickets mit QR-Codes und PDF (Link steht auch in der Mail) |
| Einlass | `/scan` | Handy-Kamera scannt QR, zeigt **Gültig / Schon benutzt / Storniert / Falscher Tag / Ungültig**, Abendkasse-Zähler (+/–), „Einlass schließen“ mit Abschlussübersicht |
| Admin | `/admin` | Gutschein-Pakete (Codes erstellen, CSV, deaktivieren); Termine anlegen, ändern, verschieben (mit Mail an alle Käufer:innen), absagen (mit Stripe-Erstattung und Mail), löschen; Protokoll aller Änderungen; Übersicht und Abschluss pro Termin, Bestellungen mit Suche, PDF, Testmail, Mail erneut senden, Erstatten, Gästeliste/Freitickets, CSV-Export |
| Rechtliches | `/impressum`, `/agb`, `/datenschutz` | Impressum, AGB und Datenschutzerklärung |

Weitere Details:

- **60 Plätze pro Abend.** Online, Gästeliste und Abendkasse (Zähler im Scanner) zählen zusammen. Überverkauf ist ausgeschlossen.
- **Reservierung:** Während der Zahlung sind die Plätze rund 30 Minuten reserviert (Minimum von Stripe). Bei Abbruch werden sie sofort frei.
- **Preise (für alle Termine gleich):** Early Bird 16,99 € (Kontingent pro Termin, Vorgabe 15), Ermäßigt 19,99 € (Kontingent pro Termin, Vorgabe 15, Studierendenausweis), Normal 23,00 €, Rudelticket 80,00 € für 4 Personen. Abendkasse 25,00 € (nur Info). Alles in `src/config.js`.
- **Rudelticket:** belegt 4 Plätze im Kontingent von 60, erzeugt 4 QR-Codes (einer pro Person), nur buchbar, solange 4 Plätze frei sind, nicht mit Rabattcode kombinierbar. Belege zeigen „1 × Rudelticket (4 Personen)“ mit USt.
- **Ermäßigt:** Der Scanner zeigt beim Einlass „Studierendenausweis prüfen!“.
- **Umsatzsteuer:** Belege und Ticket-Mail zeigen „inkl. 7 % USt.“ mit Betrag (`vatRate` in `src/config.js`).
- **Newsletter-Rabatt:** Nach dem Double-Opt-in bekommt jede E-Mail-Adresse einen persönlichen Code (20 %, einmal einlösbar, für max. 2 Normal- oder Ermäßigt-Tickets pro Bestellung, nicht mit Early Bird oder Rudelticket). Der Checkout zeigt, auf welche Tickets der Rabatt angerechnet wurde. Regeln in `newsletterDiscount` in `src/config.js`, Codefeld im Checkout.
- **Gutscheine:** Im Admin unter „Gutscheine“ entstehen Pakete mit 10, 25, 50 oder 100 Codes (Prozent pro Ticket oder fester Betrag pro Bestellung, Zeitraum, Ticketarten, Termine). Jeder Code gilt einmal, eingelöst ist er erst mit der bestätigten Zahlung. Bei Abbruch, Erstattung oder Storno wird er wieder frei. 100 % ergibt eine Freikarte: Die Bestellung läuft ohne Stripe durch und belegt normal Plätze.
- **Tickets** sind nicht personalisiert, jeder QR-Code gilt genau einmal. Ein Fehlscan lässt sich im Scanner rückgängig machen.
- **Mail:** Über Brevo (Transaktions-Mails), Absender „Jokes & Tonic“, Antworten an `REPLY_TO` (trojanski@jokesandtonic.de). Mit QR-Codes, PDF-Tickets, AGB als PDF und Kalendereintrag. Ohne `BREVO_API_KEY` landen alle Mails (Tickets, Bestätigung, Rabattcode) als `.eml` in `data/outbox/`.

## Lokal starten

Voraussetzung: Node.js ab 22.13.

```bash
npm install
```

```bash
npm run dev
```

Dann <http://localhost:3000> öffnen. Dev-Zugänge: Admin-Passwort `admin-dev`, Scanner-PIN `1234`.

Tests (Kauf, Kontingent, Early Bird, Ablauf von Reservierungen, Scanner, Admin):

```bash
npm test
```

## Einstellungen

- **Termine** (Datum, Uhrzeiten, Ort, Kapazität, Kontingente, Status, Notiz): im Admin unter „Termine verwalten“. `config.events` füllt nur eine leere Datenbank beim ersten Start.
- **Preise, Ticketarten, Vorgaben für neue Termine, Umsatzsteuer, Rabatt-Regeln:** in [`src/config.js`](src/config.js).
- **Instagram-Link, Newsletter-Modus:** in [`public/site-config.js`](public/site-config.js).
- **Geheimnisse (Passwörter, Mail, Zahlungs-Keys):** in `.env`, Vorlage ist [`.env.example`](.env.example).

## Online stellen

Siehe [`DEPLOY.md`](DEPLOY.md): Render, Stripe, DNS, Brevo, Testkauf und Umstellung auf Live.

## Noch offen

- AV-Verträge mit Render und Brevo: prüfen, ob die Konten auf Helene laufen.
- Rechtstexte prüfen lassen.

## Aufbau

```
server.js           Express-Server, alle Routen
src/config.js       Event, Vorgaben, Preise, Veranstalterin
src/events.js       Terminverwaltung (anlegen, verschieben, absagen, Protokoll)
src/db.js           SQLite-Datenbank (node:sqlite, keine Zusatzsoftware)
src/store.js        Bestellungen, Kontingent, Rabattcodes, Einlass
src/vouchers.js     Gutschein-Pakete im Admin
src/cleanup.js      Tägliche Bereinigung (Löschfristen)
src/mailer.js       Mails über Brevo: Tickets, Double-Opt-in, Rabattcode
src/payments.js     Zahlungsanbieter (stripe, lokal mock)
src/stripe.js       Stripe Checkout, Webhook, Erstattung
src/pdf.js          PDF-Tickets
src/startup.js      Prüfung der Einstellungen vor dem Start in Produktion
src/backup.js       tägliches Backup der Datenbank
public/             Seiten, Styles, Bilder, Schriften (alles lokal, kein Google Fonts)
test/               automatische Tests
_fotos-original/    Original-Fotos (nicht auf den Server laden)
```
