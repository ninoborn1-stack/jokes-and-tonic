# Jokes & Tonic – Ticketseite

Ticketverkauf für **Jokes & Tonic – Paderborn unfiltered** (KamPBar, jeden ersten Donnerstag, Start 07.01.2027).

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
- **Early Bird:** Maximal 15 pro Abend, danach automatisch vergriffen.
- **Ermäßigt:** Ebenfalls maximal 15 pro Abend. Der Scanner zeigt beim Einlass „Nachweis prüfen!“.
- **Tickets** sind nicht personalisiert, jeder QR-Code gilt genau einmal. Ein Fehlscan lässt sich im Scanner rückgängig machen.
- **Mail:** Pro Ticket ein QR-Code, eingebettet und als PNG-Anhang. Ohne Mail-Zugang landen die Mails als `.eml` in `data/outbox/`.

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

- **Preise, Ticketarten, Termine, Ausfälle, Umsatzsteuer:** in [`src/config.js`](src/config.js).
- **Geheimnisse (Passwörter, Mail, später Zahlungs-Keys):** in `.env`, Vorlage ist [`.env.example`](.env.example).

## Vorschau auf GitHub Pages

Bei jedem Push auf `main` baut [`.github/workflows/pages.yml`](.github/workflows/pages.yml) eine statische Vorschau der Startseite (`node scripts/build-pages.js` → `dist/`) und veröffentlicht sie auf GitHub Pages.

GitHub Pages kann keinen Server ausführen. Deshalb gilt für die Vorschau:

- Termine und Restplätze sind **Beispieldaten** aus `demo-events.json`.
- Bestellen ist **deaktiviert**, es erscheint nur ein Hinweis.
- Scanner, Admin und Ticket-Mails gibt es nur mit dem echten Server.

## Online stellen (Subdomain)

Es braucht einen Node-Hoster mit **dauerhaftem Speicher** für die Datenbank (`data/tickets.db`), z. B. Render, Railway, Fly.io oder einen kleinen VPS mit HTTPS.

1. `.env` anlegen: `NODE_ENV=production`, `BASE_URL`, eigenes `ADMIN_PASSWORD`, `SCAN_PIN`, `SESSION_SECRET`, Gmail-App-Passwort.
2. `npm install --omit=dev`, dann `npm start`.
3. Subdomain per CNAME auf den Hoster zeigen lassen.

**HTTPS ist Pflicht**, sonst darf der Handy-Browser die Kamera für den Scanner nicht nutzen.

## Noch offen

**Von Helene zu entscheiden**

1. **Umsatzsteuer:** Kleinunternehmerin ja/nein → `kleinunternehmer` in `src/config.js` setzen, Impressum und AGB anpassen.
2. **Preisstaffel:** Eingebaut ist der Vorschlag Early Bird 16,99 € (15 Stück), Normal 19,99 €, Ermäßigt 16,99 € (15 Stück), Abendkasse 21,99 €.
3. **Nachweis für Ermäßigung:** Welche Nachweise gelten, und was passiert ohne Nachweis? Das steht in den AGB unter Punkt 5.
4. **AGB-Punkte:** Mindestalter? Foto- und Videoaufnahmen erlaubt?
5. **PayPal- und Stripe-Zugänge.** Die Schnittstelle steht schon in `src/payments.js`.
6. **Weitere Fotos.** Die Logos (Jokes & Tonic, KamPBar, PB) sind eingebaut, Originale in `_logos-original/`.

**Technik**

- Hosting-Anbieter festlegen und in der Datenschutzerklärung eintragen.
- Stripe Checkout und PayPal Orders API einbauen, inklusive Webhook. Danach `mock` abschalten.
- Gmail-App-Passwort einrichten.
- Rechtstexte prüfen lassen.

## Aufbau

```
server.js           Express-Server, alle Routen
src/config.js       Event, Termine, Preise, Veranstalterin
src/db.js           SQLite-Datenbank (node:sqlite, keine Zusatzsoftware)
src/store.js        Bestellungen, Kontingent, Einlass
src/mailer.js       Ticket-Mail mit QR-Codes
src/payments.js     Zahlungsanbieter (mock, später stripe/paypal)
public/             Seiten, Styles, Bilder, Schriften (alles lokal, kein Google Fonts)
test/               automatische Tests
_fotos-original/    Original-Fotos (nicht auf den Server laden)
```
