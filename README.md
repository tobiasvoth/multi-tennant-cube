# Cube Core – Multi-Mandanten-Setup

Eine Cube-Instanz für drei unabhängige Teams (`team_a`, `team_b`, `team_c`). Jedes Team hat ein eigenes Datenmodell, eigene DB-Zugangsdaten, eigene Query-Queues und eigene Pre-Aggregation-Tabellen. Die Trennung ist logisch (ein Prozess), die Datenbank sichert sie zusätzlich über getrennte Rechte ab.

## Inhalt

| Datei | Zweck |
|---|---|
| `docker-compose.yml` | Cube API, Refresh-Worker, Cube Store (Router + Worker), Demo-Postgres |
| `cube.js` | Mandantenlogik: App-ID, Orchestrator, Modellquelle, DB-Verbindung, Gruppen, SQL-API |
| `model/<team>/cubes/*.yml` | Datenmodell je Team inkl. Pre-Aggregation und `access_policy` |
| `postgres/` | Demo-Daten, Schema und Lese-User je Team |
| `scripts/make-token.js` | Test-Token erzeugen (nur Entwicklung) |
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
TOKEN=$(node scripts/make-token.js team_a analyst anna@example.com)

# Modell des Teams
curl -H "Authorization: $TOKEN" http://localhost:4100/cubejs-api/v1/meta

# Abfrage
curl -G -H "Authorization: $TOKEN" http://localhost:4100/cubejs-api/v1/load \
  --data-urlencode 'query={"measures":["orders.count"],"dimensions":["orders.country"]}'

# Alle Prüfungen auf einmal (inkl. fremde Teams und unbekannter Mandant)
./scripts/smoke-test.sh
```

SQL-API (Benutzername = Mandant, Passwort aus `.env`):

```bash
PGPASSWORD=<TEAM_A_SQL_PASSWORD> psql -h localhost -p 15100 -U team_a -c "SELECT COUNT(*) FROM orders"
```

## So funktioniert die Trennung

1. Das Token enthält `tenant` (und `groups`, `sub`). Cube prüft die Signatur und legt den Inhalt als `securityContext` ab.
2. `cube.js` leitet daraus pro Anfrage ab: App-ID, Orchestrator-ID, Modellordner, DB-Zugangsdaten, Pre-Aggregation-Schema.
3. Unbekannte oder fehlende Mandanten werfen einen Fehler. Es gibt keinen Standardmandanten.
4. `access_policy` in den Modellen steuert pro Gruppe, welche Members und Zeilen sichtbar sind.
5. Jedes Team hat einen eigenen DB-User mit Leserecht nur auf das eigene Schema. Selbst ein Fehler im Modell oder in `cube.js` kann so keine fremden Daten lesen.

## Neues Team hinzufügen

1. In `cube.js` unter `TENANTS` eintragen und die Umgebungsvariablen (`TEAM_X_DB_USER`, `TEAM_X_DB_PASSWORD`, `TEAM_X_SQL_PASSWORD`) in `docker-compose.yml` und `.env` ergänzen.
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
