# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-br.md) · [Français](README.fr.md) · **Deutsch** · [Русский](README.ru.md) · [한국어](README.ko.md)

Dies ist eine Übersetzung; maßgeblich ist das [englische README](../../README.md).

OpenCI führt GitHub Actions-Jobs auf Einmal-Runnern aus. Du änderst eine Zeile in einem Workflow, und der Job läuft genau so, wie er geschrieben ist:

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

Das Ergebnis erscheint als normaler GitHub Actions-Check. Eine kostenlose, begrenzte Beta läuft auf [openci.network](https://openci.network).

Projektleitung: [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## Die gehostete Beta nutzen

1. Melde dich auf [openci.network/app](https://openci.network/app/) mit GitHub an.
2. Installiere die GitHub-App OpenCI Runners in deiner Organisation und wähle "Only select repositories". Für Repositorys eines persönlichen Kontos installierst du die eigene App, die dir die Konsole anbietet; dafür musst du Admin des Repositorys sein.
3. Ändere `runs-on` auf `openci-2vcpu` (etwa 4 GB Speicher) oder `openci-4vcpu` (etwa 8 GB) und pushe.

Unterstützt werden nur Linux-Jobs auf x64. Ein Job darf bis zu 180 Minuten laufen. Solange keine Maschine frei ist, wartet er in der Warteschlange, und jedes Repository nutzt jeweils nur eine Maschine gleichzeitig.

**Private Repositorys und Secrets.** Jobs laufen auf Maschinen, die von Dritten betrieben werden können. Der Betreiber einer Maschine kann den Quellcode des Jobs, seine Secrets und sein `GITHUB_TOKEN` sehen. Eine neue Installation nimmt Jobs eines privaten Repositorys erst an, wenn ein aktueller Admin des Repositorys das in der Konsole erlaubt. Lass Release- und Deploy-Jobs auf Maschinen laufen, denen du vertraust.

## Wir suchen Sponsoren für Rechenleistung

Die gehostete Beta ist kostenlos, und wie viele Jobs sie ausführen kann, hängt von der Zahl der Maschinen ab. Wir suchen Menschen und Unternehmen, die Open-Source-CI Rechenleistung zur Verfügung stellen können.

- **Was wir brauchen:** CPU- oder GPU-Maschinen oder Cloud-Guthaben.
- **Was du bekommst:** dein Logo in diesem README und auf [openci.network](https://openci.network).
- **So erreichst du uns:** [Eröffne ein Issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship) und beschreibe, was du anbieten kannst. Issues sind öffentlich, lass also private Kontaktdaten und Rechnungsangaben weg.

## So funktioniert es

1. Sobald ein Job mit einem Label `openci-*` in die Warteschlange kommt, schickt GitHub einen `workflow_job`-Webhook an den Steuerserver.
2. Der Server bestellt eine Maschine und registriert einen Just-in-time-Runner, der genau einen Job übernimmt.
3. GitHubs eigene Runner-Software führt den Job aus. Wenn der Job endet, wird die Maschine gestoppt.

Der Steuerserver führt niemals Code von Kunden aus.

| Pfad | Was es ist |
| --- | --- |
| `server/` | Steuerserver: Anmeldung, Webhooks, Warteschlange, Maschinenbestellungen, Credit-Konto. Ein einziger Bun-Prozess mit SQLite |
| `site/`, `dist/` | Seitenvorlagen und Texte in 9 Sprachen sowie die daraus erzeugte statische Website |
| `runner/`, `dispatch/` | Sandbox-Runner des früheren Modus, in dem OpenCI Tests selbst auswählte und ausführte. Für Kunden ist dieser Modus beendet |
| `proxy/` | Optionaler Egress-Proxy, der nur Paket-Registries zulässt. Die gehostete Beta nutzt ihn nicht |
| `vps/` | Agent-, Gast- und Image-Skripte, um Jobs in Wegwerf-VMs auf deinen eigenen KVM-Hosts auszuführen |
| `specs/` | Modelle der Nebenläufigkeitsregeln |
| `deploy/` | Beispiel für eine systemd-Unit und eine nginx-Konfiguration |

Viele Code-Kommentare sind auf Koreanisch.

## Selbst betreiben

Du kannst den Steuerserver und die Konsole selbst betreiben. **Um Jobs auszuführen, brauchst du außerdem Maschinen.** Dafür gibt es zwei Wege:

- **Eigene KVM-Hosts.** `vps/` enthält einen Agent, der pro Job eine Wegwerf-VM startet. Siehe [`vps/README.md`](../../vps/README.md). Der Server nutzt diese Hosts nur für Konten mit dem Plan `paid` und braucht trotzdem die Einstellungen aus Schritt 3, um Jobs anzunehmen.
- **Ein Dienst, der Maschinen vermietet.** Der Server spricht mit einer HTTP-API, beschrieben in `server/sponsor.ts`. Binde einen Dienst an, der diese API anbietet, oder ersetze die Datei durch deine eigene.

Ohne Maschinen startet der Server und man kann sich anmelden, aber kein Job bekommt eine Maschine.

### 1. Den Steuerserver starten

Du brauchst [Bun](https://bun.sh) 1.4 oder neuer und einen https-Hostnamen, den GitHub erreichen kann.

Lege eine GitHub-App für die Anmeldung an:

- Callback URL: `https://ci.example.com/auth/callback`
- Webhook URL: `https://ci.example.com/webhooks/github`, mit einem Secret
- Repository-Berechtigungen: Checks (Schreiben), Contents (Lesen), Pull requests (Lesen), Metadata (Lesen)
- Konto-Berechtigungen: Email addresses (Lesen)
- Event: Pull request

Trage die Einstellungen in `/etc/openci/openci.env` ein. Jedes Secret lässt sich auch als Datei mit dem Suffix `_FILE` angeben:

```sh
OPENCI_ORIGIN=https://ci.example.com
OPENCI_PUBLIC_REPOS=1
OPENCI_DB=/var/lib/openci/state.sqlite
OPENCI_STOP_FILE=/var/lib/openci/STOP
OPENCI_WORKER_TOKEN_FILE=/etc/openci/worker-token       # openssl rand -hex 32
GITHUB_APP_ID=
GITHUB_APP_SLUG=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET_FILE=/etc/openci/client-secret
GITHUB_PRIVATE_KEY_FILE=/etc/openci/github-app.pem
GITHUB_WEBHOOK_SECRET_FILE=/etc/openci/webhook-secret
```

Starte `bun server/main.ts` mit diesen Variablen. Der Server lauscht auf `127.0.0.1:8787` und gibt die Namen fehlender Einstellungen aus. `curl http://127.0.0.1:8787/healthz` antwortet mit `{"ok":true}`.

`deploy/openci.service` und `deploy/nginx.conf` sind Beispiele für einen Linux-Server. nginx liefert `dist/` aus und leitet `/auth/`, `/api/`, `/webhooks/` und `/healthz` an den Server weiter. Die Seiten in `dist/` nennen openci.network; passe `site/` an und baue sie für deinen eigenen Host neu.

### 2. `runs-on`-Jobs annehmen

Lege eine zweite GitHub-App für Organisationen an:

- Webhook URL: `https://ci.example.com/webhooks/runners`, mit einem anderen Secret
- Organisations-Berechtigung: Self-hosted runners (Schreiben)
- Repository-Berechtigungen: Actions (Lesen), Metadata (Lesen)
- Event: Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

Persönliche Konten brauchen eine dritte App mit Repository Administration (Schreiben), Actions (Lesen) und Metadata (Lesen), eingerichtet über `OPENCI_PERSONAL_RUNNERS_*`. GitHub verlangt Administration, um einen Runner für ein persönliches Repository zu registrieren; bewahre diesen Schlüssel deshalb besonders sicher auf.

### 3. Maschinen bestellen

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # Origin des Maschinendienstes
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # tägliches Ausgabenlimit in Millionstel US-Dollar
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

Mit `OPENCI_BUY=1` verlangt der Server weiterhin die `OPENCI_DISPATCH_*`-Einstellungen des früheren Modus, obwohl `runs-on`-Jobs sie nicht nutzen. Wird die Datei unter `OPENCI_STOP_FILE` angelegt, stoppt das neue Bestellungen und bricht laufende Jobs ab.

Dieser vollständige Weg wurde bisher nur auf openci.network genutzt. Rechne damit, dass du den Code lesen musst, wenn du ihn anderswo einrichtest.

## Entwicklung

```sh
cd runner && bun install && cd ..   # Typdefinitionen; Laufzeitabhängigkeiten gibt es keine
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # einige Tests brauchen Linux mit bubblewrap
(cd site && bun test)
bun site/build.ts      # baut dist/ neu, nachdem site/ oder ein Skript oder Stil in dist/ geändert wurde
bun dispatch/build.ts  # baut dispatch/public/openci/batch.js neu, nachdem runner/ geändert wurde
```

Die Schriften in `dist/` haben eigene Lizenzen, zu finden in `dist/*-license.txt`.

## Lizenz

[MIT](../../LICENSE). Die Schriften behalten, wie oben erwähnt, ihre eigenen Lizenzen.
