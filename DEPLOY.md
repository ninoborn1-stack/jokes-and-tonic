# Go-Live: Ticketseite auf jokesandtonic.de

Die Seite ist ein Node-Server mit einer SQLite-Datei als Datenbank. Sie läuft bei **Render** (Vorgaben in [`render.yaml`](render.yaml)), bezahlt wird über **Stripe Checkout**. Schlüssel stehen nur im Render-Dashboard, nie im Repo.

## 1. Render anlegen

1. Auf render.com anmelden und GitHub verbinden (Zugriff auf `jokes-and-tonic`).
2. **New → Blueprint**, Repo wählen. Vor dem Bestätigen den angezeigten Preis prüfen (bezahlter Plan plus 1 GB Disk).
3. Render fragt `ADMIN_PASSWORD` und `SCAN_PIN` ab. Eigene, sichere Werte eintragen.
4. Nach dem Deploy `https://<service>.onrender.com/healthz` öffnen. Dort steht `{"ok":true}`. Der Online-Verkauf ist noch geschlossen, weil die Stripe-Schlüssel fehlen.

## 2. Stripe verbinden (Testmodus)

1. Im Stripe-Dashboard **im Testmodus** einen Webhook anlegen:
   - Adresse: `https://<service>.onrender.com/api/webhooks/stripe`
   - Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`
2. Bei Render unter **Environment** eintragen:
   - `STRIPE_SECRET_KEY`: der Testschlüssel
   - `STRIPE_WEBHOOK_SECRET`: das Signing Secret dieses Webhooks (`whsec_…`)
3. Speichern und neu deployen. Auf der Startseite steht jetzt der Testmodus-Hinweis, und Bestellen ist möglich.

## 3. Domain (DNS bei Strato)

| Typ | Name | Wert |
|---|---|---|
| A | Hauptdomain (leer) | `216.24.57.1` |
| AAAA | Hauptdomain (leer) | **entfernen**, Render nutzt kein IPv6 |
| CNAME | `www` | `<service>.onrender.com` |

MX-Einträge bleiben, wie sie sind. Danach bei Render unter **Settings → Custom Domains** auf **Verify** klicken. Render holt das Zertifikat selbst und leitet `www` auf die Hauptdomain weiter.

Erst wenn `https://jokesandtonic.de/healthz` antwortet:

1. Bei Render `BASE_URL` = `https://jokesandtonic.de` eintragen.
2. Die Adresse des Stripe-Webhooks auf `https://jokesandtonic.de/api/webhooks/stripe` ändern.

## 4. Brevo (Ticket-Mails)

In Brevo unter **Absender, Domains** die Domain `jokesandtonic.de` hinzufügen. Brevo zeigt die Werte an:

| Typ | Name | Wert |
|---|---|---|
| TXT | Hauptdomain (leer) | Brevo-Code |
| CNAME | `brevo1._domainkey` | aus Brevo |
| CNAME | `brevo2._domainkey` | aus Brevo |
| TXT | `_dmarc` | vorhandenen Eintrag um den `rua`-Teil aus Brevo ergänzen, keinen zweiten anlegen |

- **SPF:** Brevo braucht auf geteilten IPs keinen SPF-Eintrag. Nur wenn auch über Strato-Postfächer gesendet wird, gehört genau einer dazu: `v=spf1 redirect=_spf.strato.com`.
- **Reihenfolge:** Für die Domain gilt DMARC `p=reject`. Erst wenn Brevo die Domain als authentifiziert anzeigt, `BREVO_API_KEY`, `BREVO_LIST_ID` und `BREVO_DOI_TEMPLATE_ID` bei Render eintragen. Sonst werden die Mails abgewiesen.
- **Prüfen:** `/admin` → **Testmail** an die eigene Adresse. Bei einem Fehler steht dort die Meldung von Brevo. Meldet Brevo eine unbekannte IP-Adresse, in Brevo unter **Sicherheit → Autorisierte IPs** die Adressen von Render freigeben.
- **Vorlage der Bestätigungsmail:** muss aktiv sein und in ihren Einstellungen das Tag `optin` haben. Der Button-Link ist `{{ params.DOIurl }}`, damit er danach zur Seite mit dem Rabattcode führt.
- **Newsletter prüfen:** `/admin` → **Brevo-Diagnose** zeigt Liste, Vorlage und die letzten Fehler von Brevo. In der Render-Shell löst `npm run newsletter-test -- name@example.com` eine Anmeldung aus und zeigt die Antwort von Brevo.
- **Rabattcode:** Der Bestätigungslink öffnet `/newsletter/bestaetigt/<Token>`. Diese Seite erzeugt den Code und verschickt ihn per Mail, ein Brevo-Webhook ist nicht nötig. Lehnt Brevo das Double-Opt-in ab oder ist die Adresse schon angemeldet, verschickt der Server die Bestätigungsmail selbst.
- **Antwortadresse:** `REPLY_TO` (Standard `trojanski@jokesandtonic.de`) gilt für alle Mails vom Server und steht als Kontakt in den Mails. Für einen Wechsel, z. B. auf `kontakt@jokesandtonic.de`, nur die Variable bei Render ändern. Kampagnen und die Double-Opt-in-Vorlage stellst du in Brevo selbst um. Die Kontaktadresse in Impressum, AGB, Datenschutz und FAQ steht im Text der Seiten.
- **QR-Codes in der Mail** lädt das Mailprogramm von `BASE_URL`, weil Brevo keine per CID eingebetteten Bilder unterstützt. Deshalb muss `BASE_URL` erreichbar sein. Zusätzlich stecken sie im Ticket-PDF. Anhänge der Ticket-Mail: Tickets, AGB und Kalendereintrag.
- **Fehlgeschlagene Ticket-Mails** versucht der Server mit wachsendem Abstand bis zu zehnmal. Im Admin steht solange „Mail fehlt“.
- Ohne Brevo werden keine Mails verschickt, Tickets gibt es dann nur auf der Bestellseite. **Vor dem Live-Verkauf muss Brevo laufen.**

## 5. Testkauf

Karte `4242 4242 4242 4242`, beliebiges Datum in der Zukunft, beliebige Prüfziffer.

- [ ] **Normaler Kauf:** Bestellseite zeigt „Zahlung wird bestätigt“ und dann die QR-Codes.
- [ ] **Rabattcode:** 20 % auf höchstens 2 Tickets, der Betrag bei Stripe stimmt mit der Seite überein. Solange Brevo fehlt, den Code in der Render-Shell erzeugen (Befehl unten).
- [ ] **Rudelticket:** 80 €, 4 QR-Codes.
- [ ] **Abbruch:** Bei Stripe auf „Zurück“, die Plätze sind sofort wieder frei.
- [ ] **Scan:** `/scan` öffnen, QR-Code scannen: erst „Gültig“, beim zweiten Mal „Schon benutzt“. Die Shows sind 2027, deshalb im Scanner den passenden Termin wählen.
- [ ] **Erstattung:** `/admin` → Termin anklicken → „Erstatten“. Der Scanner zeigt danach „Storniert“, die Plätze sind frei.
- [ ] **Einlass schließen:** Im Scanner „Einlass schließen“, Abschluss ansehen, dann im Admin „Termin wieder öffnen“.

```bash
node -e "const s=require('./src/store');console.log(s.confirmSignup(s.createSignup('test'+Date.now()+'@example.com').token).code.code)"
```

## 6. Auf Live umstellen

Die Umstellung läuft nur über Variablen bei Render, am Code ändert sich nichts:

| Variable | Wert |
|---|---|
| `BASE_URL` | `https://jokesandtonic.de` |
| `STRIPE_SECRET_KEY` | Live-Schlüssel (`rk_live_…` oder `sk_live_…`) |
| `STRIPE_WEBHOOK_SECRET` | Signing Secret des Live-Webhooks |
| `BREVO_API_KEY`, `BREVO_LIST_ID`, `BREVO_DOI_TEMPLATE_ID` | aus Brevo |

1. Im Stripe-Dashboard in den **Live-Modus** wechseln und den Webhook aus Schritt 2 noch einmal anlegen, mit `https://jokesandtonic.de/api/webhooks/stripe` und denselben Events.
2. Bei Render `STRIPE_SECRET_KEY` und `STRIPE_WEBHOOK_SECRET` **zusammen** durch die Live-Werte ersetzen. Sicherer als `sk_live_…` ist ein eingeschränkter Schlüssel (`rk_live_…`) mit Schreibrecht für Checkout Sessions und Refunds.
3. Der Testmodus-Hinweis verschwindet. Der Verkauf startet bei null, denn Testkäufe liegen in einer eigenen Datenbank (`tickets-test.db`). Test-Tickets, Newsletter-Anmeldungen und Rabattcodes aus der Testphase gelten nicht mehr.
4. Ein Ermäßigt-Ticket mit echter Karte kaufen, Mail und Scan prüfen, dann im Admin erstatten. Stripe behält die Gebühr des Kaufs in der Regel ein.

## 7. Testdaten löschen

Nach der Umstellung auf Live in der Render-Shell:

```bash
npm run delete-testdata
```

Der Befehl zeigt die Dateien an und löscht sie erst, wenn du „ja“ eingibst: zuerst die Test-Datenbank mit ihren Backups, dann gespeicherte Mails aus der Zeit vor Brevo. Die Live-Datenbank `tickets.db` und ihre Backups bleiben unberührt. Solange ein Stripe-Testschlüssel aktiv ist, bricht er ab. Snapshots der Disk löscht Render selbst nach sieben Tagen.

## Betrieb

- **Deploy:** Jeder Push auf `main` geht automatisch live.
- **Backup:** Der Server sichert die Datenbank täglich nach `DATA_DIR/backups` und löscht Backups nach 30 Tagen. Render macht zusätzlich täglich einen Snapshot der Disk. Von Hand: `npm run backup` in der Render-Shell.
- **Umstellung für Gutscheine:** Beim ersten Start mit dieser Version baut der Server die Tabelle der Rabattcodes einmal um und übernimmt alle Newsletter-Codes. Vorher legt er in `DATA_DIR/backups` ein Backup mit der Endung `-vor-gutscheinen.db` an. Klappt das Backup nicht, startet der Server nicht und ändert nichts.
- **Löschfristen:** stehen in [`src/cleanup.js`](src/cleanup.js) und in der Datenschutzerklärung. Der Server bereinigt einmal am Tag nach dem Backup, das Ergebnis steht unten im Admin. Wer sich per Nachricht vom Newsletter abmeldet, muss in Brevo aus der Liste entfernt werden, dann läuft die Frist.
- **Nur eine Instanz:** Mehrere Instanzen auf derselben SQLite-Datei sind nicht vorgesehen.
- **Schutz:** In Produktion startet der Server nicht, wenn `PAYMENT_PROVIDERS` leer ist oder etwas anderes als `stripe` enthält, oder wenn `ADMIN_PASSWORD`, `SCAN_PIN` oder `SESSION_SECRET` fehlt.
- **Weitere Zahlungsarten** (z. B. Klarna): `stripe.paymentMethods` in `src/config.js`, vorher im Stripe-Dashboard aktivieren.
- **Anderer Hoster:** Node ab 22.13, dauerhafter Ordner für `DATA_DIR`, HTTPS und die Variablen aus [`.env.example`](.env.example).
