# Go-Live: Ticketseite online stellen

Die Seite ist ein kleiner Node-Server mit einer SQLite-Datei als Datenbank. Domain, Basis-URL und alle Zugänge kommen **nur aus Umgebungsvariablen** (`.env` bzw. Dashboard des Hosters). Im Code ist nichts davon fest eingetragen. Die Vorlage ist [`.env.example`](.env.example).

## Anforderungen

| | |
|---|---|
| **Node.js** | ab 22.13 (wegen `node:sqlite`), am besten 22 LTS oder neuer |
| **Dauerhafter Speicher** | ein Ordner, der Neustarts und Deploys überlebt, für `tickets.db`, Backups und Mail-Ausgang (`DATA_DIR`). 1 GB reicht für Jahre. |
| **Eine Instanz** | genau **ein** laufender Prozess. Mehrere Instanzen auf derselben SQLite-Datei sind nicht vorgesehen. |
| **HTTPS** | Pflicht. Ohne HTTPS darf der Handy-Browser die Kamera für den Scanner nicht nutzen, und Zahlungsanbieter verlangen es für Webhooks. |
| **Ausgehende Verbindungen** | zu `api.brevo.com`, `api.stripe.com` und `api-m.paypal.com` (bzw. `api-m.sandbox.paypal.com`) |
| **Eingehende Webhooks** | `POST` auf `BASE_URL/api/webhooks/stripe` und `BASE_URL/api/webhooks/paypal`, ohne Login oder Passwortschutz davor |
| **Backup** | täglich `npm run backup`, Kopie zusätzlich außerhalb des Servers ablegen |

### Umgebungsvariablen

| Variable | Pflicht | Inhalt |
|---|---|---|
| `NODE_ENV` | ja | `production` |
| `BASE_URL` | ja | öffentliche Adresse, z. B. `https://tickets.example.de` (ohne `/` am Ende) |
| `PORT` | nein | setzt der Hoster meist selbst, Standard 3000 |
| `DATA_DIR` | ja | Pfad auf dem dauerhaften Speicher, z. B. `/var/data` |
| `ADMIN_PASSWORD` | ja | Passwort für `/admin` |
| `SCAN_PIN` | ja | PIN für `/scan` am Einlass |
| `SESSION_SECRET` | ja | langer Zufallswert |
| `PAYMENT_PROVIDERS` | ja | `mock` zum Testen, zum Start `stripe,paypal` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | für Stripe | aus dem Stripe-Dashboard |
| `PAYPAL_MODE`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID` | für PayPal | aus dem PayPal-Developer-Dashboard |
| `BREVO_API_KEY`, `BREVO_LIST_ID`, `BREVO_DOI_TEMPLATE_ID`, `MAIL_FROM_EMAIL` | für Mails | aus Brevo |

Ohne `BASE_URL`, `ADMIN_PASSWORD`, `SCAN_PIN` oder `SESSION_SECRET` startet der Server in Produktion absichtlich nicht.

## Standard-Option: Render

Render ist am einfachsten, weil die Datei [`render.yaml`](render.yaml) alles vorgibt: Node 22, Disk unter `/var/data`, Health-Check `/healthz`, Region Frankfurt. Dauerhafter Speicher gibt es bei Render nur mit bezahltem Plan (Starter plus Disk, Preise vor dem Anlegen auf render.com prüfen).

1. Konto auf render.com anlegen und mit GitHub verbinden (Zugriff auf `jokes-and-tonic`).
2. **New → Blueprint**, Repo `jokes-and-tonic` wählen. Render liest `render.yaml`.
3. Render fragt die geheimen Werte ab:
   - Pflicht: `BASE_URL` (erst mal die Render-Adresse `https://jokes-and-tonic.onrender.com`), `ADMIN_PASSWORD`, `SCAN_PIN`.
   - Zahlungs- und Brevo-Werte können zunächst leer bleiben, dann läuft alles im Testmodus.
4. **Apply.** Nach dem ersten Deploy `https://…onrender.com/healthz` öffnen: Dort muss `{"ok":true}` stehen.
5. **Eigene Domain:**
   - Settings → Custom Domains → z. B. `tickets.example.de` eintragen.
   - Beim Domain-Anbieter einen CNAME auf die angezeigte Render-Adresse setzen.
   - Render holt das HTTPS-Zertifikat automatisch.
   - Danach `BASE_URL` auf die eigene Domain ändern.
6. **Backup:** Render sichert die Disk täglich als Snapshot. Zusätzlich:
   - Cron Job in Render oder Shell im Dashboard: `npm run backup`.
   - Die Datei regelmäßig herunterladen (Admin → CSV-Export reicht als Notfall-Liste der Tickets).
7. **Jeder Push auf `main` deployt automatisch.** Die GitHub-Pages-Vorschau läuft unabhängig davon weiter.

**Alternative Railway:**
- Ablauf: New Project → Deploy from GitHub.
- Unter Variables dieselben Werte eintragen.
- Volume mit Mount-Pfad `/var/data` anlegen und `DATA_DIR=/var/data` setzen.
- Start-Befehl `npm start`, Health-Check `/healthz`.
- Domain unter Settings → Networking → Custom Domain (CNAME).

## Eigener Hoster vorhanden: was er können muss

Falls Helene oder die KamPBar schon Webspace oder einen Server hat: Ein **reiner PHP-/HTML-Webspace reicht nicht**. Er muss Folgendes können:

- [ ] **Node.js ab 22.13** als dauerhaft laufender Prozess. Zum Beispiel:
  - VPS mit SSH-Zugang;
  - „Node.js-App“ in Plesk/cPanel;
  - Managed Node-Hosting.
- [ ] **Dauerhafter, beschreibbarer Ordner** für `DATA_DIR`, der bei Updates nicht gelöscht wird.
- [ ] **Prozess bleibt an**, auch nach Absturz oder Neustart: systemd, pm2 oder das Panel des Hosters.
- [ ] **HTTPS** mit eigenem Zertifikat oder Let's Encrypt. Ein Reverse Proxy (nginx, Apache, Caddy) leitet auf den Node-Port weiter und reicht `X-Forwarded-For`/`-Proto` durch.
- [ ] **Subdomain** (z. B. `tickets.…`), die auf diesen Server zeigt. Die Hauptseite der Domain bleibt unberührt.
- [ ] **Umgebungsvariablen** setzen oder eine `.env`-Datei im Projektordner ablegen. Der Server lädt sie selbst.
- [ ] **Ausgehende HTTPS-Verbindungen** zu Brevo, Stripe und PayPal sind erlaubt. Manche Billig-Hoster sperren sie.
- [ ] **Eingehende Webhooks** werden nicht durch Passwortschutz, Captcha oder Firewall blockiert.
- [ ] **Cron** für das tägliche Backup.

Typische Einrichtung auf einem VPS (Ubuntu):

```bash
git clone https://github.com/ninoborn1-stack/jokes-and-tonic.git /opt/jokes-and-tonic
cd /opt/jokes-and-tonic && npm ci --omit=dev
cp .env.example .env   # ausfüllen, DATA_DIR=/var/data
sudo mkdir -p /var/data && sudo chown "$USER" /var/data
```

Danach:
1. `npm start` als systemd-Dienst einrichten.
2. nginx/Caddy mit HTTPS auf `localhost:3000` zeigen lassen.
3. Cron-Eintrag `0 4 * * * cd /opt/jokes-and-tonic && npm run -s backup` anlegen.

## Nach dem Umzug auf eine andere Domain

Nur `BASE_URL` ändern, dann:
- bei Stripe und PayPal die Webhook-Adressen anpassen,
- bei Brevo den Absender bzw. die Domain prüfen.

Bereits verschickte Ticket-Mails enthalten noch die alte Adresse. Die QR-Codes bleiben gültig, weil sie nicht von der Domain abhängen.
