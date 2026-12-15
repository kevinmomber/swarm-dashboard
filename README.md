# Swarm Dashboard

Web-Oberfläche zur Verwaltung eines **Docker Swarm** — Übersicht, Nodes (inkl. **GPUs**), Services, Stacks
(inkl. GitOps und Templates), Container, Images (inkl. Builder), Ressourcen (Netzwerke, Volumes, Secrets,
Configs), Security-Scans, Reverse Proxy, Monitoring, Backup und Live-Logs/Konsole im Browser.

**Highlights:** echte Live-Auslastung aller Nodes über Node-Agents · **GPU-Anzeige und -Anforderung für KI-Workloads** ·
Updates des Dashboards per Klick aus dem GitHub-Release · **Single Sign-on (OIDC, ForestDir)** · **API-Tokens für
KI-Agenten** mit Rollen, Laufzeit, Audit und maschinenlesbarem API-Katalog · sieben Themes inkl. Glas-Design.

**Stack:** React 18 + Vite (Frontend) · Node.js 22 (ESM) + Express + dockerode (Backend) ·
WebSocket (Logs, Konsole, Ereignisse) · `node:sqlite` (Metrik-/Scan-Verläufe).
**Ein Image, zwei Rollen:** das **Dashboard** (auf einem Manager) und ein globaler
**Node-Agent** (je Node) laufen aus demselben Image `swarm-dashboard`.

---

## Inhalt

[Schnellstart](#schnellstart-fertiges-image-aus-github) ·
[Features](#features) ·
[Bereiche im Detail](#bereiche-im-detail) ·
[GPUs](#gpus) ·
[Updates](#über-version--updates) ·
[SSO](#single-sign-on-forestdir--openid-connect) ·
[KI-Zugriff](#api-tokens-für-ki-agenten-und-automatisierung) ·
[Image bauen & veröffentlichen](#image-bauen--veröffentlichen) ·
[Konfiguration](#konfiguration) ·
[API](#api) ·
[Sicherheit](#sicherheitshinweis) ·
[Lizenz](#lizenz)

---

## Schnellstart: fertiges Image aus GitHub

Jedes Release wird zusätzlich als **fertiges Image** im GitHub-Release **`latest`** abgelegt
(Assets `swarm-dashboard-latest.tar` und `docker-stack.yml`). Ein Klonen und Bauen ist nicht nötig.

**Voraussetzungen:** ein Docker-Swarm mit mindestens einem Manager und Zugriff auf den Manager
(`docker`-CLI oder Docker-Context). Die Release-Dateien sind öffentlich und ohne Anmeldung ladbar.

### Variante A — Image aus dem GitHub-Release laden

```bash
# 1) Release-Dateien herunterladen (Image-Tarball + Stack-Datei)
BASE=https://github.com/kevinmomber/swarm-dashboard/releases/download/latest
curl -LO $BASE/swarm-dashboard-latest.tar
curl -LO $BASE/docker-stack.yml

# 2) Image auf JEDEM Swarm-Node laden (Manager und Worker). Der Node-Agent läuft als
#    globaler Service auf allen Nodes und braucht das Image lokal.
docker --context <manager> load -i swarm-dashboard-latest.tar
docker --context <worker>  load -i swarm-dashboard-latest.tar     # je weiterem Node

# 3) Stack auf dem Manager deployen
docker --context <manager> stack deploy --resolve-image=never -c docker-stack.yml swarmdash
```

*(Direkt auf dem Manager entfällt `--context …`. Ohne Context lädt `docker load -i …` auf dem
lokalen Host.)* `--resolve-image=never` ist bei lokal geladenen Images nötig, weil der Deploy
sonst versucht, das Image in einer Registry nachzuschlagen.

Der Port lässt sich per Variable ändern (Standard `3000`):

```bash
SWARMDASH_PORT=8080 docker stack deploy --resolve-image=never -c docker-stack.yml swarmdash
# PowerShell:  $env:SWARMDASH_PORT = '8080'; docker stack deploy ...
```

### Variante B — Image aus einer eigenen Registry ziehen

Das Image aus Variante A (Schritt 1–2) lässt sich auf einem Rechner mit Zugriff auf Ihre Registry laden,
neu taggen (`docker tag swarm-dashboard:latest <registry>/swarm-dashboard:latest`) und pushen. Danach:

```bash
docker login <registry> -u <benutzer>
SWARMDASH_IMAGE=<registry>/swarm-dashboard:latest \
  docker stack deploy --with-registry-auth -c docker-stack.yml swarmdash
```

Die Variable `SWARMDASH_IMAGE` gilt für Dashboard **und** Agent und wird automatisch auch als
`HELPER_IMAGE` gesetzt (Hilfs-Container für Volume-Kopien). Verwendet die Registry eine **interne CA**, muss
deren Zertifikat auf **jedem Node** im Docker-Daemon vertraut werden
(`/etc/docker/certs.d/<registry>/ca.crt`), sonst scheitert der Pull mit
`x509: certificate signed by unknown authority`.

### Erster Start

1. `http://<manager>:3000` öffnen (bzw. den gesetzten `SWARMDASH_PORT`).
2. Unter **Nodes** sollten alle Nodes mit dem Badge **agent** erscheinen (echte CPU/RAM/Disk).
3. **Einstellungen → Authentifizierung:** einen Admin-Benutzer anlegen, **danach** aktivieren —
   die Anmeldung ist standardmäßig **aus** (siehe [Sicherheitshinweis](#sicherheitshinweis)).
4. Optional: Reverse Proxy, Monitoring, Backup-Zeitpläne einrichten.

> **Stack-Name:** Das Self-Update erkennt den eigenen Service automatisch (über die Labels des eigenen
> Containers); `SELF_SERVICE` ist nur ein Fallback, falls das nicht möglich ist.

### Aktualisieren

**Bequem in der Oberfläche:** *Einstellungen → Über & Version → Updates* → *Auf Updates prüfen* → *Auf <Version> aktualisieren*.
Das Dashboard lädt das Release-Paket von GitHub, prüft SHA-256 und Image-Tag, lädt das Image auf alle Nodes und stellt
Agent- und Dashboard-Service rollierend um. Vor dem Start erscheint eine eigene Sicherheitsabfrage (kein Browser-Dialog); während des Ablaufs zeigen
Schrittleiste, Fortschrittsbalken (Prozent, übertragene MB, Nodes) und Protokoll den Stand live. Ein *Probelauf* prüft nur das Paket,
*Letzte Aktualisierung zurücknehmen* stellt die vorherige Version wieder her. Details siehe [Über, Version & Updates](#über-version--updates).

**Manuell:** Neues Release laden (Schritt 1–2) und beide Services mit **der Versionsnummer** aktualisieren
(sie steht im Release-Titel und unter *Einstellungen → Über & Version*):

```bash
docker service update --force --image swarm-dashboard:<version> swarmdash_agent
docker service update --force --image swarm-dashboard:<version> swarmdash_dashboard
```

Beide müssen auf dieselbe Version — neue Agent-Funktionen (z. B. Netzwerke, Container-Statistik)
brauchen einen aktualisierten Agent auf allen Nodes.

### Entfernen

```bash
docker stack rm swarmdash
docker volume rm swarmdash_swarmdash_data      # Daten (Einstellungen, Benutzer, Verläufe) — erst nach Backup!
```

---

## Features

| Bereich | Funktionen |
|---------|------------|
| **Übersicht** | Cluster-Info, Node-/Service-/Task-/Stack-Zähler, Engine-Details |
| **Nodes** | Rolle/Status, Verfügbarkeit (activate/drain), echte CPU-/RAM-/Disk-Auslastung **aller** Nodes über die Agents, **GPUs** (Modell, Auslastung, VRAM, Temperatur, Leistung, Swarm-Zuweisung), 48-h-Verlauf, Node entfernen |
| **Services** | Suche, Listen-/Stack-/Tag-Ansicht, Update-Prüfung, Skalieren, Image-Update, **Bearbeiten & Redeploy** (inkl. **GPU-Anforderung**), **Migration (vMotion)**, Rollback, Logs, Web-Konsole, Export, Tagging; **Platzierung & Ressourcen** (Live-CPU/RAM, GPU-VRAM, Volumes, Netzwerke, Configs, Secrets) |
| **Stacks** | Reiter *Laufende Stacks* und *Templates* (Beschreibung und Bilder je Template); Deployen aus Compose-YAML, bearbeiten, speichern ohne Deploy, Import/Export, Detailansicht, **GPU-Prüfung** der Compose-Datei; **GitOps** (Auto-Deploy aus Git) |
| **Topologie** | Diagramm der Beziehungen zwischen Stacks, Services und Netzwerken |
| **Aktivität** | Live-Ereignisstrom der Docker-Engine |
| **Tasks** | Zustand pro Task inkl. Node und Fehlern |
| **Container** | Eigenständige und gestoppte Task-Container clusterweit, Lifecycle, Bearbeiten & Redeploy, Dateibrowser |
| **Images** | Alle Images je Node, Löschen/Prune/Pull, Download/Upload, **integrierter Builder** (BuildKit, Push in Registry) |
| **Ressourcen** | **Netzwerke anlegen/bearbeiten/löschen** (overlay, macvlan, ipvlan, IPv6), Volumes (Dateibrowser, Duplizieren, Export/Import, Migration), Bind-Mount-Analyse, Secrets (inkl. Rotation), Configs |
| **Security** | Trivy-CVE-Scan aller Images mit Score, Best-Practice-Prüfung (Docker-/Host-Härtung) mit Verlauf und Zeitplan, interne **PKI** |
| **Einstellungen** | Erscheinungsbild (7 Themes) · Über & Version/Updates (GitHub) · Authentifizierung (Rollen, **SSO**, **API-Tokens**) · Monitoring · Registries & Git · GitOps · Docker-Endpoints · Reverse Proxy (Traefik/nginx) · Tailscale/DockTail · Backup · Secret-Tresor · Audit-Log |
| **KI & Automatisierung** | **API-Tokens** (Rolle, Laufzeit, Widerruf, Audit als `token:<Name>`) · Access-Tokens des Identity Providers als Bearer · `GET /api/catalog` als maschinenlesbare API-Beschreibung · GPU-Anzeige und -Anforderung für KI-Services |
| **Global** | Befehlspalette **Strg/Cmd + K** (Seiten, Services, Tasks, Volumes, Images, Nodes) · Themes: System, Dark, Light, Glass (Liquid-Glass-Stil), Glass Dark, Midnight, Nord |

---

## Bereiche im Detail

### Nodes — Auslastung

Pro Node CPU-, RAM- und Disk-Auslastung. Zwei Quellen:

1. **Node-Agent (empfohlen, echte Live-Werte für *alle* Nodes):** Der Stack deployt einen globalen
   Service `swarmdash-agent` (Entrypoint `node server/src/agent.js`). Jeder Agent liest die
   Host-Werte (`/proc/meminfo`, `/proc/loadavg`, `statfs` über einen read-only Host-Mount) und meldet
   sie mit Node-ID. Das Dashboard findet die Agents per Docker-DNS (`dnsrr`-Alias `swarmdash-agent`).
   Solche Zeilen tragen ein **agent**-Badge.
2. **Fallback (ohne Agent):** reservierte CPU/RAM aus den Task-Reservierungen plus eine Live-Probe
   für den verbundenen Node über einen kurzlebigen Container.

Ein Hintergrund-Sampler schreibt **einmal pro Minute** CPU/RAM/Disk je Node nach `metrics.db`
(48 Stunden Verlauf, Diagramme in der Node-Ansicht).

**Der Agent** braucht den read-only Host-Mount (`/:/host:ro`) und den **lokalen Docker-Socket**. Damit
erledigt er alles, was Swarm nicht über den Manager vermittelt: Konsole (`exec`), Export (`commit`),
node-lokale Listen (Container, Images, Volumes), Volume-Größen und -Kopien, Container-Statistik,
Netzwerk-Hilfsnetze (macvlan/ipvlan), Trivy-Scans und Host-Prüfungen. Der Socket gewährt
Root-äquivalenten Zugriff auf dem Node.

### Services

**Aktionen** (Menü je Zeile): Logs · Web-Konsole · Platzierung · Skalieren · Bearbeiten & Redeploy ·
Migration (vMotion) · Update · Rollback · Export · Tag · Entfernen. Status-Badges: *gesund*,
*degradiert*, *down*, *gestoppt*, *Update läuft/pausiert*. „Nach Updates suchen" vergleicht den
Registry-Digest mit dem im Service gepinnten Digest.

- **Platzierung & Ressourcen** (Klick auf den Servicenamen): je Task Node, Rolle, Slot, **Live-CPU und
  -RAM** (Aktualisierung alle 5 s), darunter **Volumes** mit Größe, **Netzwerke** mit Typ, Subnetz und der
  tatsächlichen Adresse je Task (bei macvlan/ipvlan IPv4, IPv6 und MAC), **Configs** (Name + Pfad im
  Container) und **Secrets** (nur der Name — Inhalte werden nie gelesen).
- **Bearbeiten & Redeploy:** Image, Repliken, Neustart-Bedingung, **Node-Bindung**, Ports, Umgebungsvariablen,
  Argumente, Mounts, **Netzwerke**, CPU-/RAM-Limits und -Reservierungen sowie die **GPU-Anforderung** (siehe
  [GPUs](#gpus)). Reiter *Layer*, *Prozesse* und
  *Dateien* zeigen Image-Layer, Prozesse und das Dateisystem des laufenden Containers. Speichern löst ein
  rollendes Update aus.
- **Host-Netzwerk:** Schalter „Host-Netzwerk verwenden". Docker erlaubt `host` nur als **einziges**
  Netzwerk: Overlays und veröffentlichte Ports entfallen, der Service ist nicht über Service-DNS oder den
  Proxy erreichbar. Für Dienste, die LAN-Präsenz **und** Overlay brauchen (z. B. Matter), stattdessen ein
  **macvlan-Netzwerk** zusätzlich zum Overlay verwenden (siehe Ressourcen → Netzwerke).
- **Migration (vMotion):** kopiert die Named Volumes des Service auf einen anderen Node und bindet den
  Service per `node.hostname`-Constraint dorthin. Die Quell-Volumes bleiben unverändert (Rollback möglich);
  Bind-Mounts werden gemeldet, aber nicht kopiert.
- **Web-Konsole:** interaktive Shell (`docker exec`, xterm.js über `WS /ws/exec`), nur für Operatoren und Administratoren.
  Liegt der Container auf
  einem anderen Node, vermittelt der dortige Agent die Sitzung.
- **Export:** vollständiges Image des laufenden Containers als `docker load`-fähiges Tarball.
- **Tagging:** Backup / Reverse-Proxy / Gruppe / eigenes Label. **Views:** Liste, nach Stack, nach Custom-Tag
  (`swarmdash.tag`).

### Stacks & GitOps

- **Stacks:** Reiter **Laufende Stacks** (Details, Bearbeiten, „Als Template“, Entfernen) und **Templates** (zentrale
  Vorlagen). Ein Klick auf den Template-Namen öffnet **Beschreibung** (Freitext) und **Bilder** (PNG, JPEG, GIF, WebP,
  je max. 5 MB, bis 20 je Template, mit Bildunterschrift). Editor mit YAML-Highlighting — *Deployen*, *Speichern & Deployen*,
  *Speichern ohne Deploy* (Definitionen in `DATA_DIR/stacks.json`; Template-Bilder in `DATA_DIR/stack-media/`), Export als `.yml`,
  Import, Diff, Detailansicht (Services, Nodes, „nicht deployed“). Der Abschnitt **GPU** im Editor prüft die Compose-Datei live.
- **GitOps (Einstellungen):** Ein Eintrag verbindet ein Git-Repo (aus *Registries & Git*), einen Compose-Pfad
  und einen Ziel-Stack. Ein Scheduler (oder „Jetzt synchronisieren") klont flach und führt
  `docker stack deploy` aus, **sobald sich die Compose-Datei seit dem letzten erfolgreichen Deploy geändert hat**.

### Container & Images

- **Container:** eigenständige Container (ohne Swarm-Service) und gestoppte Service-Task-Container zum
  Aufräumen, je Node gefiltert; Start/Stop/Restart/Entfernen; **Bearbeiten & Redeploy** (Neuanlage mit
  geänderter Konfiguration) sowie Reiter für Prozesse, **Dateibrowser** und Image-Layer. Aggregation über die
  Node-Agents.
- **Images:** je Node mit „in Verwendung"-Flag; Löschen, **Prune**, **Pull**, **Download** (`docker save`),
  **Upload** (`docker load`, auch mehrere Dateien).
- **Builder:** baut Images aus einem Dockerfile direkt auf dem Daemon des Managers (BuildKit) mit Live-Log,
  optionalem **Push** in eine konfigurierte Registry, gespeicherten Dockerfiles, kurzer Build-Historie und
  Build-Cache-Prune. *Hinweis:* das Ergebnis liegt nur auf dem Manager — für den Swarm in eine Registry pushen.

### Ressourcen

- **Netzwerke:** Anlegen, Bearbeiten und Löschen von **overlay**, **macvlan** und **ipvlan** (L2) mit
  attachable/internal/Verschlüsselung und **IPv6**. Vorlage **„Matter / IPv6 im LAN"** (macvlan + IPv6 +
  attachable). Bei macvlan/ipvlan legt das Dashboard pro Node ein *config-only*-Netzwerk an (Parent-Interface,
  eigener Adressbereich) und das swarm-weite Netzwerk per `ConfigFrom` darüber — Remote-Nodes über den Agent.
  Interfaces je Node werden erkannt; LAN-Subnetz, Gateway und IPv6-Präfix werden vorbelegt.
  *Bearbeiten* ersetzt ein **ungenutztes** Netzwerk (Docker kann Netzwerke nicht ändern) mit Vorab-Prüfung und
  Rollback bei Fehlern; *Löschen* entfernt auch die config-only-Hälften auf allen Nodes. Netzwerke, die ein
  Service verwendet, sind gesperrt, Stack-Netzwerke gehören dem Stack.
  *Grenzen von macvlan:* die Node erreicht ihre eigenen macvlan-Container nicht direkt; in VMs muss der Hypervisor
  zusätzliche MAC-Adressen erlauben; WLAN-Interfaces unterstützen macvlan in der Regel nicht.
- **Volumes:** Filter (Node, Nutzung, Suche), Detail mit Nutzung, **Dateibrowser**, **Export/Import** (Tarball),
  **Duplizieren** (auch node-übergreifend), **Umbenennen**, Anlegen, **Löschen** (Pflicht-Haken, nur ungenutzt;
  Mehrfachauswahl).
- **Bind-Mounts:** read-only Analyse aller Bind-Mounts (Services und Container) mit Einstufung
  *migrierbar* / *bedingt* / *nicht empfohlen* und **Migration in ein Named Volume** (mit Speicherplatz-Vorprüfung).
- **Secrets:** anlegen/löschen und **auch im Einsatz bearbeiten (Rotation)**: neuer Wert als neues Secret, nutzende Services werden umgestellt und rollierend neu gestartet, danach wird das alte Secret entfernt (Name beibehalten oder als neue Version); Anzeige „Verwendet von“. Swarm gibt Werte nie zurück. **Configs:** anlegen/importieren, exportieren, löschen.

### Security

- **CVE-Scan:** Trivy prüft alle Images (Hilfs-Container mit Cache-Volume), Ergebnis je Image und als
  **Scorecard**; Filter nach Status.
- **Best-Practice-Prüfung:** read-only Härtungs-Check des Managers und der Nodes (z. B. `daemon.json`,
  `docker.sock`-Rechte, auditd-Regeln, seccomp/AppArmor, Log-Rotation; Host-Prüfungen laufen über die Agents),
  mit **Verlauf** der Scores, optionalem **Zeitplan** und **Alert-Integration** in das Monitoring.
- **PKI:** interne CA, Zertifikate ausstellen/herunterladen (auch PKCS#12), widerrufen, CRL. Wird für
  **mTLS** am Reverse Proxy genutzt.

### Reverse Proxy

Wählbar: **Traefik** oder **nginx**, mit externem DNS-Namen **oder einer IP** (Entrypoint, Cert-Resolver,
Overlay-Netzwerk, TLS). Ein Service nimmt teil, sobald er `swarmdash.proxy=true` trägt.

| Label | Wirkung |
|-------|---------|
| `swarmdash.proxy.host` | `app.example.com` (Host), `/pfad` oder `host/pfad` (Host + Pfad) |
| `swarmdash.proxy.port` | Container-Port |
| `swarmdash.proxy.entrypoints` | `web`, `websecure` oder `both` (HTTP leitet dann auf HTTPS um) |
| `swarmdash.proxy.mtls` | `off` · `optional` · `require` (Client-Zertifikat aus der internen PKI) |
| `swarmdash.proxy.tailnet` | `true` → zusätzlich über Tailscale erreichbar |

- **Routing:** nur Pfad wird an den externen Host (auch eine IP) gebunden: `Host(<ip>) && PathPrefix(/pfad)`
  mit StripPrefix. **TLS:** ACME-Cert-Resolver oder Zertifikate der internen PKI.
- Das **Frontend läuft auch unter einem Pfad-Präfix**: Assets sind relativ, das Backend setzt `<base href>` aus
  dem Header `X-Forwarded-Prefix`; `/api` und `/ws` richten sich danach.
- **Traefik:** die `traefik.*`-Labels werden per Klick am Service gesetzt. **nginx:** fertige Server-/Location-Config
  zum Download.
- **Tailscale / DockTail:** verwalteter Stack (`tailscaled` + DockTail) neben Traefik; nur Services mit dem
  Tailnet-Label werden über das Tailnet veröffentlicht. Auth-Keys liegen serverseitig und werden als Swarm-Secrets
  injiziert.

### Docker-Endpoints

Zusätzliche Docker-Hosts oder weitere Swarm-Manager registrieren (**tcp** mit TLS-Client-Zertifikaten oder
**ssh**), mit Verbindungstest und Inventar (Container, Images, Volumes, Netzwerke, Fähigkeiten). Zugangsdaten
und Zertifikate bleiben serverseitig und werden nie zurückgegeben. Nur für Administratoren.

### Secret-Tresor

Swarm-Secrets sind schreibgeschützt: ihr Wert lässt sich nach dem Anlegen nicht mehr auslesen. Der Tresor
speichert Werte beim Anlegen **verschlüsselt** (AES-256-GCM, Schlüssel per scrypt aus einer Passphrase) —
getrennt von den Backups. Die Passphrase wird **nie gespeichert**; ohne sie sind Tresor und Export wertlos.
Export/Import als verschlüsselte Datei und Neuanlage der Secrets nach einem Ausfall.

### Monitoring & Alerting

Überwacht Nodes (CPU/RAM/Disk gegen Schwellen, Node-Status), Docker-Endpoints und per Label
`swarmdash.monitor=<tag>` ausgewählte Services (Repliken-Sollzustand) im konfigurierbaren Intervall.
Alarme werden **transitionsbasiert** (nur bei Zustandswechsel) gesendet: **Webhook**, **Matrix**, **MQTT**,
**E-Mail (SMTP)**. Optional periodische **MQTT-Statusmeldungen**
(`<prefix>/node/<host>/status`, `<prefix>/service/<name>/status`, `<prefix>/endpoint/<name>/status`,
`<prefix>/alerts`). Geheimnisse (MQTT-/SMTP-Passwort, Matrix-Token) bleiben serverseitig und werden nie
über die API zurückgegeben. Der Best-Practice-Scan speist seine Alarme in dieselbe Pipeline.

### Backup & Restore

- **Mehrere Zeitpläne** — je Job eigener Cron-Ausdruck, eigene Aufbewahrung, eigener **Backup-Tag**.
- **Ziel** — gemeinsam für alle Jobs: **lokaler Host-Pfad** oder **SMB/CIFS-Share** (Host, Share, Unterordner,
  Benutzer, Passwort, Version; erfordert Kernel-CIFS-Unterstützung). Das Passwort wird nie zurückgegeben.
- **Auswahl per Label:** gesichert werden die **Named Volumes** (und Bind-Mounts) von Services mit
  `swarmdash.backup=<tag>`; `swarmdash.backup.volumes=a,b` beschränkt auf bestimmte Volumes.

  ```bash
  docker service update --label-add swarmdash.backup=true <service>        # Standard-Job
  docker service update --label-add swarmdash.backup=db <service>          # Job mit Tag "db"
  docker service update --label-add swarmdash.backup.volumes=db_data,uploads <service>
  ```

- **Node-bewusst:** jedes Volume wird auf dem Node gelesen, auf dem der Task des Service läuft (nicht auf dem
  Manager). Ein kurzlebiger Helfer-Container (`HELPER_IMAGE`, standardmäßig das Dashboard-Image) hängt Quelle
  (read-only) und Ziel ein und schreibt ein `tar.gz` (`<volume>-YYYYMMDD-HHmmss.tar.gz`); danach greift die
  Aufbewahrungsregel. Läufe erscheinen in der **Backup-Historie**.
- **Restore:** listet die Archive je Volume und spielt eins zurück (optional Volume vorher leeren) — auch auf
  einen anderen Node. Bind-Mount-Restore auf einen Remote-Node wird nicht unterstützt (nur Named Volumes).

### Authentifizierung, Rollen & Audit

Optionale lokale Benutzerverwaltung (**standardmäßig aus**). Passwörter werden mit **scrypt** gehasht,
Sitzungen über signierte **HMAC-Token** (12 h) geführt. Ist die Anmeldung aktiv, sind alle API-Aufrufe und
WebSockets geschützt. **Erst einen Benutzer anlegen, dann aktivieren.**

| Rolle | Rechte |
|-------|--------|
| `admin` | alles |
| `operator` | ändern erlaubt, **außer** PKI, Docker-Endpoints, Einstellungen und Reverse Proxy |
| `viewer` | nur lesen |

Das **Audit-Log** (Einstellungen) protokolliert alle ändernden API-Aufrufe (Benutzer, Zeit, Pfad, Status, Dauer, IP)
sowie **erfolgreiche und fehlgeschlagene Anmeldungen** (Passwörter nie). Filter nach Log-Pfad und Freitext; Ringpuffer
mit den letzten 1000 Einträgen.

### Single Sign-on (ForestDir / OpenID Connect)

Zusätzlich zur lokalen Anmeldung bietet *Einstellungen → Authentifizierung → Single Sign-on* die Anmeldung per **OpenID Connect**,
vorgesehen für den Identity Provider von **ForestDir** (Keycloak), geeignet für jeden OIDC-Anbieter. Ablauf: Authorization Code
mit **PKCE**, vertraulicher Client; das ID-Token wird auf Signatur (JWKS, RS/PS/ES), Aussteller, Zielgruppe, Ablauf und Nonce
geprüft, `alg=none` wird abgelehnt. Das Dashboard stellt danach dieselbe Sitzung aus wie bei der lokalen Anmeldung. Das
Client-Geheimnis wird nie angezeigt (`sso.json`, Rechte 0600), der Zustand liegt in einem kurzlebigen, signierten Cookie.

1. In ForestDir (*Single Sign-on → Anwendungen*) einen OIDC-Client anlegen: vertraulich, Authorization Code mit PKCE, Redirect-URI
   wie im Dashboard angezeigt (`https://<dashboard>/api/auth/oidc/callback`, hinter einem Proxy mit Pfadpräfix samt Präfix).
2. Aussteller (`https://<idp>/realms/opendir`), Client-ID und Geheimnis eintragen; bei interner CA deren Zertifikat (PEM) einfügen;
   *Verbindung prüfen*, dann aktivieren.
3. **Rollen aus Gruppen:** Standard `admin=swarmdash-admins;operator=swarmdash-operators;viewer=swarmdash-viewers` (änderbar, höchste
   Rolle gilt, Gruppenpfade wie `/team/gruppe` werden auf den Namen gekürzt). Konten ohne passende Gruppe werden abgelehnt.
   Benutzer brauchen in ForestDir `sso-Activated=TRUE`.
4. Die Abmeldung beendet auch die Sitzung beim Identity Provider. Lokale Konten bleiben als Notzugang erhalten.
5. **Tokens des Identity Providers als Bearer** (optional, für Maschinenkonten und KI-Agenten): Mit dem Schalter akzeptiert die API
   `Authorization: Bearer <Access-Token>` des Identity Providers, etwa aus dem Client-Credentials-Ablauf eines eigenen Clients.
   Geprüft werden Signatur, Aussteller, Ablauf und Zielgruppe (`aud`, Standard die Client-ID des Dashboards, in Keycloak per
   Audience-Mapper am Agent-Client); ID-Tokens werden abgelehnt. Die Rolle kommt aus dem Gruppen-Claim, das Dienstkonto des
   Agent-Clients muss also in einer der Dashboard-Gruppen sein. Der Benutzer heißt `idp:<Name>` (Audit-Log); Zugangsdaten
   (Benutzer, Tokens, SSO) lassen sich damit nicht verwalten.

Anmeldungen und Fehlversuche stehen im Audit-Log (Benutzername, Rolle bzw. Grund).

### API-Tokens für KI-Agenten und Automatisierung

Unter *Einstellungen → Authentifizierung → API-Tokens* erzeugen Administratoren Tokens (`sdt_…`) für KI-Agenten, Skripte und Werkzeuge:

- **Rolle** (`viewer` nur lesen, `operator`, `admin`) und **Laufzeit** (7 Tage bis unbegrenzt) je Token; jederzeit widerrufbar.
- Das Token wird **einmalig** angezeigt, gespeichert wird nur der SHA-256-Hash (`api-tokens.json`, Rechte 0600).
- Aufruf: `Authorization: Bearer sdt_…` an die normale API, auch für WebSockets (`?token=`). Eine Shell im Container (`/ws/exec`) bleibt
  Operatoren und Administratoren vorbehalten, auch für Viewer-Tokens.
- **Audit:** Aktionen erscheinen als `token:<Name>`; Erstellen und Widerrufen werden protokolliert; Liste zeigt letzte Nutzung (Zeit, IP) und Aufrufe.
- Tokens können **keine Zugangsdaten verwalten** (Benutzer, Tokens, SSO, Authentifizierung ein/aus), auch nicht mit Rolle `admin`.
- `GET /api/catalog` liefert die API als maschinenlesbare Liste (Methode, Pfad, Mindestrolle) und eignet sich als Werkzeugbeschreibung für KI-Agenten
  (`?q=services` filtert). Beispiel: `curl -H "Authorization: Bearer sdt_…" https://<dashboard>/api/catalog`.

Empfehlung für KI-Agenten: `viewer` für Auswertungen, `operator` nur bei Bedarf, kurze Laufzeit. Tokens wirken nur bei aktiver Authentifizierung.
### GPUs

Der Agent erkennt auf jedem Node GPUs von NVIDIA, AMD und Intel (PCI-Klasse „Anzeige/3D“, ohne Geräterechte) und zeigt sie
unter **Nodes → GPUs**: Modell, Treiber/CUDA, Auslastung, VRAM, Temperatur und Leistung. Dazu kommen die **Swarm-Sicht**
(Generic Resources des Nodes: „NVIDIA-GPU 1/2 zugewiesen“, welche Services sie belegen), die **Prozesse mit GPU-Speicher**
(mit Zuordnung zu Container und Service), eine GPU-Spalte in der Node-Tabelle, GPU-Kurven im Verlauf und Prometheus-Metriken
(`swarmdash_node_gpu_util_percent`, `…_mem_percent`, `…_temperature_celsius`, `…_power_watts`). Hinweise erscheinen, wenn
ein Node für GPU-Services nicht vorbereitet ist (NVIDIA-Runtime fehlt, `default-runtime`, `node-generic-resources`).

- **AMD:** Werte kommen direkt aus dem amdgpu-sysfs, ohne weitere Einrichtung.
- **NVIDIA:** Live-Werte liefert das `nvidia-smi` des Hosts (Treiber und `nvidia-container-toolkit` vorausgesetzt). Der Agent ist
  unprivilegiert und startet dafür höchstens alle 30 s einen kurzlebigen, **privilegierten Helfer-Container** im Host-Namespace
  (`nsenter`), nur wenn eine NVIDIA-GPU erkannt wurde. Mit `GPU_NVIDIA_SMI=off` bleibt es bei den statischen Angaben.
- **Intel:** Modell und Treiber, keine Live-Werte.
- Damit Swarm-Services GPUs anfordern können, braucht der Node in `/etc/docker/daemon.json` die NVIDIA-Runtime als
  `default-runtime` und `node-generic-resources` (z. B. `"NVIDIA-GPU=GPU-<uuid>"`). Das Dashboard zeigt den Stand an,
  richtet es aber nicht auf dem Host ein.
**GPU-Anforderung für Services:** Im Service-Editor (*Services → Bearbeiten & Redeploy*) gibt es das Feld **GPU-Anforderung**
(Ressource aus den Nodes des Clusters + Anzahl je Task). Es setzt die Swarm-Reservierung (`generic_resources`); der Scheduler
platziert den Service nur auf einem Node mit freier GPU. Das Dashboard prüft vorher, ob die Ressource im Cluster existiert und
ein einzelner Node so viele GPUs hat (ein Task läuft immer auf genau einem Node). In der Service-Liste zeigt ein Badge die
Anforderung und den belegten GPU-Speicher, *Platzierung & Ressourcen* den VRAM je Task. Im **Stack-/Template-Editor** prüft der
Abschnitt *GPU* die Compose-Datei (Anforderungen, nicht vorhandene Ressourcen, `NVIDIA_VISIBLE_DEVICES` ohne Reservierung) und
kopiert einen fertigen `generic_resources`-Block:

```yaml
    deploy:
      resources:
        reservations:
          generic_resources:
            - discrete_resource_spec:
                kind: 'NVIDIA-GPU'
                value: 1
```
### Über, Version & Updates

Zeigt Version, Ersteller, Image, Service, Node und Docker-Version. Der Abschnitt **Updates** aktualisiert das Dashboard
aus dem GitHub-Release `latest` (Image-Tar):

1. **Quelle:** GitHub-Repository (Standard `kevinmomber/swarm-dashboard`, änderbar). Für private Repositories oder ein
   höheres Abfragelimit ist eine **GitHub-Anmeldung** möglich: Token (fine-grained, „Contents“: nur Lesen) oder
   Anmeldung im Browser (Device-Flow, nur mit hinterlegter OAuth-App-Client-ID, `UPDATE_GITHUB_CLIENT_ID`).
   Das Token liegt nur serverseitig (`update.json`, Rechte 0600) und wird nie ausgegeben.
2. **Auf Updates prüfen:** vergleicht die installierte Version mit dem Release und zeigt die Versionshinweise.
3. **Aktualisieren:** lädt das Paket, prüft die von GitHub gemeldete **SHA-256-Prüfsumme** und das enthaltene Image-Tag,
   lädt das Image auf **alle bereiten Nodes** und stellt Agent- und Dashboard-Service rollierend (start-first) auf die
   neue Version. Fehlt das Image auf einem Node, wird nichts umgestellt. Fortschritt und Protokoll sind live sichtbar;
   das Ergebnis übernimmt nach dem Neustart die neue Instanz.
4. **Probelauf:** lädt und prüft das Paket, spielt aber nichts ein.
5. **Zurücknehmen:** stellt die vorherige Version wieder her (deren Image-Tag muss noch auf den Nodes vorhanden sein).

Nur für Administratoren. Nutzt der Service ein Registry-Image (z. B. `registry.example.com/swarm-dashboard:latest`),
gibt es stattdessen *Image aus Registry neu laden* (Tag erneut ziehen, rollierender Neustart). Die Services werden dabei
auf den expliziten Versions-Tag (`swarm-dashboard:<version>`) gestellt.
---

## Image bauen & veröffentlichen

```bash
docker build --provenance=false --sbom=false -t swarm-dashboard:<version> -t swarm-dashboard:latest .
```

Der `Dockerfile` baut in drei Stufen (Client, Server-Abhängigkeiten, gehärtete Laufzeit auf `node:22-alpine`,
mit aktuellen OS-Paketen und ohne npm/corepack im Endimage) und führt einen **echten `npm install`** aus —
damit greifen die `overrides` in `server/package.json` (u. a. `qs`, `uuid`, `proxy-addr`, `@grpc/grpc-js`,
`ip-address`). Die npm-Registry ist über `--build-arg NPM_REGISTRY=<url>` wählbar (Standard:
`https://registry.npmjs.org/`), z. B. für einen Mirror, wenn die öffentliche Registry nicht erreichbar ist.
Für aktuelle OS-Pakete gelegentlich mit `--no-cache` bauen.

> `Dockerfile.offline` ist ein **Legacy-Notbehelf** (Basis `swarm-dashboard:1.7.0`, überlagert nur Server-Code
> und Client). Seine eingefrorenen `node_modules` führten zu veralteten Abhängigkeiten — für Releases nicht verwenden.

**Image-Sicherheit:** Releases werden mit Trivy gescannt. Bewusst akzeptierte Befunde stehen mit Begründung und
Wiedervorlage in `.trivyignore`.

### Fertiges Image veröffentlichen (`latest`)

Nach Build, Test und `git push`:

```powershell
.\scripts\publish-image.ps1             # Version aus server/package.json
```

Das Skript legt das Image als Release **`latest`** auf GitHub ab (`swarm-dashboard-latest.tar` zum Laden mit
`docker load -i …` und `docker-stack.yml`). Optional kopiert es das Image zusätzlich in eine Container-Registry
Ihrer Wahl (`-RegistryHost`, `-RegistryRepo`, `-RegistryUser`, `-RegistryContext` bzw. die Umgebungsvariablen
`PUBLISH_REGISTRY_*`, Details im Skriptkopf); `-SkipRegistry` und `-SkipGitHub` lassen ein Ziel aus. Die
GitHub-Container-Registry (`ghcr.io`) ist nicht eingerichtet, da dafür der Token-Scope `write:packages` fehlt.

---

## Konfiguration

### Umgebungsvariablen

| Variable | Zweck | Standard |
|----------|-------|----------|
| `PORT` | HTTP-Port des Servers | `3000` |
| `DATA_DIR` | Ablage aller Daten (siehe unten) | `server/../data` (Stack: `/data`) |
| `AGENT_SERVICE` | DNS-Name/Alias des Node-Agenten (Dashboard) | `swarmdash-agent` |
| `AGENT_PORT` | Port des Node-Agenten | `9787` |
| `GPU_NVIDIA_SMI` | `off` schaltet die NVIDIA-Live-Werte ab (kein privilegierter Helfer-Container) | an |
| `HOST_ROOT` | Read-only Host-Mount im Agent-Container | `/host` |
| `NODE_ID` · `NODE_HOSTNAME` | Node-Identität des Agents (per Swarm-Template gesetzt) | – · Hostname |
| `DOCKER_HOST` | `tcp://host:2375\|2376`, `unix://…`, `npipe://…` | lokaler Socket/Pipe |
| `DOCKER_TLS_VERIFY` · `DOCKER_CERT_PATH` | TLS (Port 2376); Ordner mit `ca.pem`, `cert.pem`, `key.pem` | – |
| `DOCKER_SOCK` | Socket-Pfad (Agent, Trivy-Helfer) | `/var/run/docker.sock` |
| `HELPER_IMAGE` | Image für Hilfs-Container (Volume-Kopie/-Größe/-Export) | `swarm-dashboard:latest` |
| `TRIVY_IMAGE` · `TRIVY_CACHE_VOLUME` | Scanner-Image und Cache-Volume | `aquasec/trivy:latest` · `trivy-cache` |
| `SELF_SERVICE` | Fallback-Name des eigenen Services (normalerweise automatisch erkannt) | `swarmdash_dashboard` |
| `UPDATE_REPO` | Standard-Repository für Updates | `kevinmomber/swarm-dashboard` |
| `UPDATE_GITHUB_CLIENT_ID` | OAuth-App-Client-ID für die Browser-Anmeldung (optional) | – |
| `DASHBOARD_CREATOR` | Anzeige „Ersteller" in Über & Version | Autor aus `package.json` |

**Variablen der Stack-Datei** (von `docker stack deploy` ersetzt): `SWARMDASH_IMAGE` (Image für Dashboard
und Agent, Standard `swarm-dashboard:latest`) und `SWARMDASH_PORT` (Standard `3000`).

### Service-Labels

`swarmdash.proxy`, `.proxy.host`, `.proxy.port`, `.proxy.entrypoints`, `.proxy.mtls`, `.proxy.tailnet` ·
`swarmdash.backup`, `.backup.volumes` · `swarmdash.monitor` · `swarmdash.tag`.

### Datenverzeichnis (`DATA_DIR`)

`settings.json` (Einstellungen, Backup-Jobs, Registries, Verläufe) · `auth.json` (Benutzer, Hashes, Token-Secret) ·
`sso.json` (SSO-Konfiguration inkl. Client-Geheimnis, 0600) · `api-tokens.json` (Token-Hashes, 0600) ·
`update.json` / `update-job.json` (Update-Quelle, GitHub-Zugang, Verlauf) ·
`stacks.json` · `stack-media/` (Template-Bilder) · `endpoints.json` · `audit.json` · `secret-vault.json` · `metrics.db` ·
`bestpractices.db` · `pki/` (CA, Zertifikate, Schlüssel). Das Verzeichnis enthält **Geheimnisse** — als Volume persistieren, schützen und sichern.

---

## API

Alle Pfade unter `/api`; bei aktivierter Anmeldung mit `Authorization: Bearer <token>` (Sitzungs-Token, API-Token `sdt_…` oder
Access-Token des Identity Providers). `GET /api/catalog` listet alle Endpunkte mit Mindestrolle.

| Bereich | Endpunkte |
|---------|-----------|
| Cluster | `GET /info` · `GET /tasks?service=` |
| Nodes | `GET /nodes` · `GET /nodes/:id` · `GET /nodes/metrics` · `GET /nodes/history` · `POST /nodes/:id/availability` · `POST /nodes/:id/role` · `DELETE /nodes/:id` |
| Services | `GET /services` · `GET /services/topology` · `GET /services/:id` · `POST …/:id/scale` · `…/update` · `…/rollback` · `…/migrate` · `…/edit` · `…/labels` · `GET …/:id/config` · `…/runtime` · `…/placement` · `…/export` · `POST /services/check-updates` · `DELETE …/:id` |
| Stacks | `GET /stacks` · `GET …/:name/compose` · `…/detail` · `POST /stacks/deploy` · `POST …/:name/diff` · `DELETE …/:name` · `GET/PUT /stacks/saved` · `DELETE …/saved/:name` · `GET …/saved/:name/export` |
| Container | `GET /containers` · `…/config` · `…/top` · `…/fs/list` · `…/fs/read` · `…/image-history` · `POST …/action` · `…/recreate` · `…/fs/op` |
| Images | `GET /images` · `…/usage` · `…/export` · `POST …/action` · `…/import` · `…/import-multi` · `…/prune` · `…/pull` |
| Netzwerke | `GET /networks` · `GET …/nodes` · `GET …/:id/usage` · `GET …/:id/spec` · `POST /networks` · `PUT …/:id` · `DELETE …/:id` |
| Volumes | `GET /volumes` · `…/usage` · `…/export` · `…/fs/list` · `…/fs/read` · `POST …/create` · `…/action` · `…/bulk-action` · `…/duplicate` · `…/rename` · `…/import` · `…/fs/op` |
| Bind-Mounts | `GET /binds` · `POST /migrate/preflight` · `POST /migrate` |
| Secrets / Configs | `GET/POST /secrets` · `DELETE …/:id` · `GET/POST /configs` · `GET …/:id` · `…/:id/export` · `DELETE …/:id` |
| Einstellungen | `GET/PUT /settings` |
| Backup | `GET /backup/services` · `POST /backup/run` · `GET /backup/history` · `GET /backup/archives` · `POST /backup/restore` · `POST /backup/test-target` |
| Reverse Proxy | `GET /proxy/status` · `…/services` · `…/compose` · `…/nginx-config` · `POST …/deploy` · `…/apply/:id` · `…/mtls/:id` · `…/tailnet/:id` · `…/reconcile-pki` · `DELETE …/apply/:id` · `…/stack` |
| Tailscale | `GET /tailscale/status` · `…/compose` · `POST …/deploy` · `DELETE …/stack` |
| PKI | `GET/POST/DELETE /pki/ca` · `GET/POST /pki/certs` · `GET …/certs/:id[/download]` · `POST …/certs/:id/p12` · `…/revoke` · `DELETE …/certs/:id` · `GET /pki/crl[/status]` |
| Security | `GET /security` · `POST /security/scan` (SSE) · `GET …/result` · `POST …/clear` · `GET/POST /security/best-practices[/run\|/schedule\|/history]` |
| Builder | `GET /builder` · `POST …/build` · `…/dockerfiles` · `…/prune-cache` · `DELETE …/dockerfiles/:id` |
| Endpoints | `GET/POST /endpoints` · `PUT/DELETE …/:id` · `POST …/test` · `GET …/inventory` · `GET …/:id/{containers,images,volumes,networks,capabilities}` |
| Secret-Tresor | `GET /secret-vault/status` · `POST …/init` · `…/unlock` · `…/entry` · `…/passphrase` · `…/import` · `…/recreate` · `GET …/export` · `DELETE …/entry/:name` |
| Git / GitOps / Registries | `GET/POST /git` · `POST …/:id/fetch` · `GET/POST /git/ops` · `PUT …/ops/:id` · `POST …/ops/:id/sync` · `GET/POST /registries` · `POST …/:id/test` |
| Auth | `GET /auth/status` · `POST …/login` · `GET …/me` · `GET/POST …/users` · `POST …/enable` · `…/password` · SSO: `GET …/oidc/login` · `…/oidc/callback` · `POST …/oidc/ticket` · `GET/PUT …/oidc/admin` · `POST …/oidc/admin/test` · Tokens: `GET/POST …/tokens` · `DELETE …/tokens/:id` |
| API-Katalog | `GET /catalog` (alle Endpunkte mit Mindestrolle, `?q=` filtert) |
| System | `GET /system/version` · `POST …/check-update` · `…/update` (Registry) · `GET …/update/status` · `…/update/progress` · `PUT …/update/repo` · `POST …/update/check` · `…/update/apply` · `…/update/rollback` · `POST …/update/github/token` · `…/github/device/start` · `…/github/device/poll` · `DELETE …/update/github` |
| Monitoring | `GET /monitoring/status` · `POST …/test` |
| Audit | `GET /audit` · `DELETE /audit` |
| WebSocket | `WS /ws/logs?service=ID&tail=N` · `WS /ws/exec?service=ID&shell=/bin/sh` · `WS /ws/events` |
| Node-Agent (Port 9787, intern) | `GET /health` · `/metrics` · `/host-audit` · `/containers` · `/images` · `/volumes` · `/volume-usage` · `/volume-size` · `/container-stats` · `POST /net-op` · `POST /volume-action` · `POST /trivy-scan` · Export/Exec u. a. |

---

## Sicherheitshinweis

Dieses Werkzeug gewährt vollen Zugriff auf den Docker-Socket des Managers und — über die Agents — auf den
Socket jedes Nodes (= **Root-Äquivalent** auf den Hosts). **Nach dem Deployment ist keine Authentifizierung aktiv**:
sie ist optional und muss nach dem ersten Start konfiguriert werden (*Einstellungen → Authentifizierung*).
Bis dahin kann jeder, der den Port erreicht, den Cluster verwalten.

Für alle veröffentlichten Services — **einschließlich des Swarm Dashboards selbst** — wird ein Reverse Proxy mit
Authentifizierung (z. B. Traefik + Basic-Auth, OAuth oder mTLS) **dringend empfohlen**.

- Betreiben Sie das Dashboard nur in einem vertrauenswürdigen, nicht öffentlich erreichbaren Netz oder hinter
  einem Reverse Proxy mit Authentifizierung.
- Aktivieren Sie die **Authentifizierung** und verwenden Sie `operator`/`viewer` für alltägliche Zugriffe. Für Mitarbeitende
  empfiehlt sich **Single Sign-on**, für Agenten und Skripte **API-Tokens** mit Rolle `viewer` und kurzer Laufzeit.
- Tokens (API-Tokens und Tokens des Identity Providers) können keine Zugangsdaten verwalten; die Shell im Container
  (`/ws/exec`) steht Viewern und Viewer-Tokens nicht zur Verfügung.
- Das Datenverzeichnis enthält Benutzer-Hashes, das SSO-Client-Geheimnis, CA-Schlüssel und den verschlüsselten Secret-Tresor — nicht teilen.
- Wer nur Metriken möchte, kann den Docker-Socket-Mount des Agents im Stack entfernen (dann entfallen Konsole,
  Export und node-lokale Funktionen).

---

## Lizenz

MIT — siehe [LICENSE](LICENSE).
