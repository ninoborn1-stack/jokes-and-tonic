# Jokes & Tonic – Ticketseite

Ticketverkauf für **Jokes & Tonic – Paderborn unfiltered** (KamPBar, einmal im Monat donnerstags, Termine 2027: 07.01., 11.02., 04.03., 01.04., 13.05., 03.06.).

**Stand:** Die Seite funktioniert komplett, aber nur mit **Testzahlung**. Es wird noch kein echtes Geld eingezogen. Stripe und PayPal kommen zum Schluss dazu.

## Was die Seite kann

| Bereich | Adresse | Funktion |
|---|---|---|
| Startseite | `/` | Termine (nächste 6), Ticketarten, Restplätze, ausverkauft-Anzeige, Bestellung |
| Testzahlung | `/pay/mock/…` | simuliert eine erfolgreiche oder abgebrochene Zahlung |
| Bestellung | `/bestellung/<id>` | Tickets mit QR-Codes (Link steht auch in der Mail) |
| Einlass | `/scan` | Handy-Kamera scannt QR, zeigt **Gültig / Schon benutzt / Falscher Tag / Ungültig**, Abendkasse-Zähler (+/–) |
| Admin | `/admin` | Übersicht pro Termin, Bestellungen, Mail erneut senden, Gästeliste/Freitickets, CSV-Export |
| Rechtliches | `/impressum`, `/agb`, `/datenschutz` | Entwürfe, offene Punkte gelb markiert |

Weitere Details:

- **60 Plätze pro Abend.** Online, Gästeliste und Abendkasse (Zähler im Scanner) zählen zusammen. Überverkauf ist ausgeschlossen.
- **Reservierung:** Während der Zahlung sind die Plätze 15 Minuten reserviert, danach werden sie wieder frei.
- **Preise pro Termin:** Early Bird 16,99 € (die ersten 15), Ermäßigt 19,99 € (max. 15, Studierendenausweis), Normal 23,00 €, Rudelticket 80,00 € für 4 Personen. Abendkasse 25,00 € (nur Info). Alles in `src/config.js`.
- **Rudelticket:** belegt 4 Plätze im Kontingent von 60, erzeugt 4 QR-Codes (einer pro Person), nur buchbar, solange 4 Plätze frei sind, nicht mit Rabattcode kombinierbar. Belege zeigen „1 × Rudelticket (4 Personen)“ mit USt.
- **Ermäßigt:** Der Scanner zeigt beim Einlass „Studierendenausweis prüfen!“.
- **Umsatzsteuer:** Belege und Ticket-Mail zeigen „inkl. 7 % USt.“ mit Betrag (`vatRate` in `src/config.js`).
- **Newsletter-Rabatt:** Nach dem Double-Opt-in bekommt jede E-Mail-Adresse einen persönlichen Code (20 %, einmal einlösbar, für max. 2 Normal- oder Ermäßigt-Tickets pro Bestellung, nicht mit Early Bird oder Rudelticket). Der Checkout zeigt, auf welche Tickets der Rabatt angerechnet wurde. Regeln in `newsletterDiscount` in `src/config.js`, Codefeld im Checkout.
- **Tickets** sind nicht personalisiert, jeder QR-Code gilt genau einmal. Ein Fehlscan lässt sich im Scanner rückgängig machen.
- **Mail:** Über Brevo (Transaktions-Mails), Absender „Jokes & Tonic“, Antworten an Helenes Gmail. Pro Ticket ein QR-Code als PNG-Anhang. Ohne `BREVO_API_KEY` landen alle Mails (Tickets, Bestätigung, Rabattcode) als `.eml` in `data/outbox/`.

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

- **Preise, Ticketarten, Termine, Ausfälle, Umsatzsteuer, Rabatt-Regeln:** in [`src/config.js`](src/config.js).
- **SPOTIFIND-/Instagram-Link, Newsletter-Modus:** in [`public/site-config.js`](public/site-config.js).
- **Geheimnisse (Passwörter, Mail, später Zahlungs-Keys):** in `.env`, Vorlage ist [`.env.example`](.env.example).

## Vorschau auf GitHub Pages

Bei jedem Push auf `main` baut [`.github/workflows/pages.yml`](.github/workflows/pages.yml) eine statische Vorschau der Startseite (`node scripts/build-pages.js` → `dist/`) und veröffentlicht sie auf GitHub Pages.

GitHub Pages kann keinen Server ausführen. Deshalb gilt für die Vorschau:

- Termine und Restplätze sind **Beispieldaten** aus `demo-events.json`.
- Bestellen ist **deaktiviert**, es erscheint nur ein Hinweis.
- Scanner, Admin und Ticket-Mails gibt es nur mit dem echten Server.

## Online stellen

Siehe [`DEPLOY.md`](DEPLOY.md): Anforderungen, Schritt-für-Schritt für Render (`render.yaml` liegt bei) und was ein eigener Hoster können muss. Domain und Basis-URL kommen nur aus `.env` (`BASE_URL`). Backup: `npm run backup`.

## Noch offen

**Von Helene**

1. Hosting/Domain klären (eigener Hoster oder Render).
2. Brevo-Konto anlegen (API-Key, Newsletter-Liste, Double-Opt-in-Vorlage), Absenderadresse bestätigen.
3. PayPal- und Stripe-Zugänge. Die Schnittstelle steht schon in `src/payments.js`.

**Technik**

- Hosting-Anbieter festlegen und in der Datenschutzerklärung eintragen.
- Stripe Checkout und PayPal Orders API einbauen, inklusive Webhook. Danach `mock` abschalten.
- Brevo: AV-Vertrag abschließen, Öffnungs- und Klick-Tracking ausschalten, Zustellung testen.
- Rechtstexte prüfen lassen.

## Aufbau

```
server.js           Express-Server, alle Routen
src/config.js       Event, Termine, Preise, Veranstalterin
src/db.js           SQLite-Datenbank (node:sqlite, keine Zusatzsoftware)
src/store.js        Bestellungen, Kontingent, Einlass
src/mailer.js       Mails über Brevo: Tickets, Double-Opt-in, Rabattcode
src/payments.js     Zahlungsanbieter (mock, später stripe/paypal)
public/             Seiten, Styles, Bilder, Schriften (alles lokal, kein Google Fonts)
test/               automatische Tests
_fotos-original/    Original-Fotos (nicht auf den Server laden)
```
