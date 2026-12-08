# Cube Core – Multi-Mandanten-Setup

Eine Cube-Instanz für drei unabhängige Teams (`team_a`, `team_b`, `team_c`). Jedes Team hat ein eigenes Datenmodell, eigene DB-Zugangsdaten, eigene Query-Queues und eigene Pre-Aggregation-Tabellen. Die Trennung ist logisch (ein Prozess), die Datenbank sichert sie zusätzlich über getrennte Rechte ab.

## Inhalt

| Datei | Zweck |
|---|---|
| `docker-compose.yml` | Cube API, Refresh-Worker, Cube Store (Router + Worker), Demo-Postgres |
| `cube.js` | Mandantenlogik: App-ID, Orchestrator, Modellquelle, DB-Verbindung, Gruppen, SQL-API (JWT-Prüfung) |
| `model/<team>/cubes/*.yml` | Datenmodell je Team inkl. Pre-Aggregation und `access_policy` |
| `postgres/` | Demo-Daten, Schema und Lese-User je Team |
| `users.csv` | Benutzer: Mandant, Gruppen, aktiv |
| `user-admin/` | Weboberfläche zur Pflege von `users.csv` (Port 9999) |
| `scripts/make_token.py` | Test-Token erzeugen (nur Entwicklung) |
| `scripts/smoke-test.sh` | Prüft Zugriff und Trennung |

## Start

```bash
cp .env.example .env        # Werte setzen, Zufallswerte mit: openssl rand -hex 32
docker compose up -d
docker compose logs -f cube_api
```

Beim ersten Start legt Postgres die Demo-Daten und die Rollen an. Neu aufsetzen: `docker compose down -v`.

## Testen

```bash
# sub (3. Argument) muss in users.csv stehen
TOKEN=$(python3 scripts/make_token.py team_a analyst anna@example.com)

# Modell des Teams
curl -H "Authorization: $TOKEN" http://localhost:4100/cubejs-api/v1/meta

# Abfrage
curl -G -H "Authorization: $TOKEN" http://localhost:4100/cubejs-api/v1/load \
  --data-urlencode 'query={"measures":["orders.count"],"dimensions":["orders.country"]}'

# Alle Prüfungen auf einmal (inkl. fremde Teams und unbekannter Mandant)
./scripts/smoke-test.sh
```

Benutzer und Rollen verwaltet `users.csv`, für **REST-API und SQL-API** gleichermaßen. Bei REST ist das JWT der Bearer-Token, bei SQL das Passwort (Benutzername = `sub`):

```csv
user,tenant,groups,active
anna@example.com,team_a,analyst,true
admin@example.com,team_a,admin,true
```

`tenant` und `groups` kommen aus der CSV, nicht aus dem Token. Das Token beweist nur die Identität (Signatur, `exp`, `sub`). Wer ein Token mit `groups: ["admin"]` baut, bleibt Analyst, wenn die CSV es so sagt. `active=false` sperrt sofort, Änderungen an der CSV gelten ohne Neustart (die Datei ist read-only gemountet).

```bash
# analyst
export PGPASSWORD=$(python3 scripts/make_token.py team_a analyst anna@example.com)
psql -h localhost -p 15100 -U anna@example.com -d cube -c "SELECT COUNT(*) FROM orders"

# admin
export PGPASSWORD=$(python3 scripts/make_token.py team_a admin admin@example.com)
psql -h localhost -p 15100 -U admin@example.com -d cube -c "SELECT SUM(total_amount) FROM orders"
```

Das Token läuft nach einer Stunde ab, danach neu erzeugen. In Produktion stellt der Identity Provider das JWT aus.

### Superset: „Impersonate logged in user“

Superset kann sich mit dem Namen des angemeldeten Superset-Benutzers an Cube verbinden. Cube nimmt dann Mandant und Gruppen dieses Benutzers aus `users.csv`:

1. In `.env` ein Passwort setzen (`SQL_IMPERSONATION_PASSWORD`, z. B. `openssl rand -hex 32`), dann `docker compose up -d cube_api cube_refresh_worker`.
2. In Superset die Datenbank als **Postgres** anlegen: `postgresql://cube_service:<SQL_IMPERSONATION_PASSWORD>@<host>:15100/cube` (der Name im URI wird ersetzt).
3. Unter *Advanced → Security* **Impersonate logged in user** aktivieren.
4. In `users.csv` einen Eintrag pro Superset-Benutzer anlegen. **Der Benutzername muss exakt dem Superset-Benutzernamen entsprechen.** Fehlt er oder ist `active=false`, wird die Abfrage abgelehnt.

Sicherheit: Wer `SQL_IMPERSONATION_PASSWORD` kennt, kann sich als jeder Benutzer aus `users.csv` anmelden (auch als Admin). Passwort nur in Superset hinterlegen, Port 15100 nicht öffentlich öffnen. JWT-Passwörter pro Benutzer und die REST-API funktionieren unverändert.

## Benutzerverwaltung (Weboberfläche)

`http://localhost:9999` (nur lokal, per SSH-Tunnel von außen). Benutzer anlegen, Mandant und Gruppen ändern, sperren/entsperren, löschen und **Token ausstellen** (Button „Token“ pro Benutzer, Laufzeit 1 Stunde bis 30 Tage, landet in der Zwischenablage). Die Änderung steht sofort in `users.csv`, Cube liest sie bei der nächsten Anmeldung.

- **Anmeldung:** Standard `ADMIN_AUTH=off`, nur für Tests. Mit `ADMIN_AUTH=on` gilt Basic Auth (`ADMIN_USER` / `ADMIN_PASSWORD`, mind. 12 Zeichen).
- **Ohne Anmeldung** kann jeder, der die Seite erreicht, Token für jeden Benutzer ausstellen, auch für Admins. Der Port ist deshalb nur auf `127.0.0.1` veröffentlicht, und ein Host-Check (`USER_ADMIN_ALLOWED_HOSTS`) schützt vor Zugriff aus fremden Webseiten. Nicht nach außen öffnen.
- Die Token signiert die Oberfläche mit `CUBEJS_API_SECRET` (dasselbe Secret wie Cube). Gesperrte Benutzer bekommen kein Token.
- Mandanten stammen aus den Ordnern unter `model/`, Gruppen sind frei wählbar (Vorschläge: `admin`, `analyst`).
- `users.csv` ändert sich im Betrieb. Bei `git pull` auf dem Server keine Änderungen überschreiben, und danach `docker compose up -d --force-recreate cube_api user_admin`, weil Git die Datei ersetzt und der Bind-Mount sonst noch die alte Datei zeigt.
- Kommentare in der CSV außerhalb des Kopfes gehen beim Speichern verloren.

## So funktioniert die Trennung

1. Das Token enthält `sub` und `tenant`. Cube prüft Signatur und `exp`, `users.csv` bestimmt Mandant und Gruppen (Token-Gruppen werden ignoriert).
   Das Ergebnis liegt als `securityContext` vor.
2. `cube.js` leitet daraus pro Anfrage ab: App-ID, Orchestrator-ID, Modellordner, DB-Zugangsdaten, Pre-Aggregation-Schema.
3. Unbekannte oder fehlende Mandanten werfen einen Fehler. Es gibt keinen Standardmandanten.
4. `access_policy` in den Modellen steuert pro Gruppe, welche Members und Zeilen sichtbar sind.
5. Jedes Team hat einen eigenen DB-User mit Leserecht nur auf das eigene Schema. Selbst ein Fehler im Modell oder in `cube.js` kann so keine fremden Daten lesen.

## Neues Team hinzufügen

1. In `cube.js` unter `TENANTS` eintragen und die Umgebungsvariablen (`TEAM_X_DB_USER`, `TEAM_X_DB_PASSWORD`) in `docker-compose.yml` und `.env` ergänzen.
2. Ordner `model/team_x/cubes/` mit den Modellen anlegen.
3. DB-User mit Leserecht nur auf die eigenen Daten anlegen.

## Hinweise für Produktion

- **Token:** `CUBEJS_API_SECRET` ist nur für Entwicklung gedacht. Mit einem Identity Provider (JWKS) setzt du stattdessen `CUBEJS_JWK_URL`, `CUBEJS_JWT_AUDIENCE`, `CUBEJS_JWT_ISSUER` und ggf. `CUBEJS_JWT_CLAIMS_NAMESPACE` sowie `CUBEJS_JWT_ALGS=RS256`. Der Claim `tenant` und `groups` muss vom IdP kommen. Tokens kurz halten.
- **TLS:** Die API hinter einen Reverse Proxy mit HTTPS stellen. Cube Store nie nach außen veröffentlichen.
- **Secrets:** Zugangsdaten aus einem Secret Manager einspielen, nicht in `.env` im Repository.
- **Modelle aus Buckets:** Statt der Bind-Mounts kann `repositoryFactory` die YAML-Dateien aus einem Bucket laden (Rückgabe als Dateiobjekte mit `fileName` und `content`). Pro Team ein Bucket mit eigener Berechtigung.
- **Datenbank:** `postgres` durch die echte Quelle ersetzen und `driverFactory` anpassen (z. B. BigQuery mit einem Service Account je Team). Dann sind auch die DB-Jobs pro Team auswertbar.
- **Versionen:** `CUBE_VERSION` und `CUBESTORE_IMAGE` fest auf eine geprüfte Version stellen und gezielt aktualisieren.
- **Cube Store:** Für mehr Last weitere Worker ergänzen und Cube Store mit S3/GCS statt lokalem Volume betreiben.
- **Nutzungsauswertung:** `queryRewrite` schreibt je Abfrage eine JSON-Zeile (`cube_query`) mit Mandant und Person in das Container-Log. Für Kosten pro Team die DB-Jobs der Team-Accounts auswerten.
