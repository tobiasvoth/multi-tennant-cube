#!/usr/bin/env bash
# Prüft nach dem Start: jedes Team sieht nur seine Daten, fremde Cubes sind nicht erreichbar.
# Aufruf: ./scripts/smoke-test.sh   (Stack läuft, .env vorhanden, python3 installiert)
set -u
cd "$(dirname "$0")/.."

API="${CUBE_API_URL:-http://localhost:4100/cubejs-api/v1}"
FAILED=0

token() { python3 scripts/make_token.py "$1" "${2:-analyst}"; }

# query <token> <json>  ->  HTTP-Status und Body
query() {
  curl -s -o /tmp/cube_body.json -w "%{http_code}" -G "$API/load" \
    -H "Authorization: $1" --data-urlencode "query=$2"
}

check() { # check <beschreibung> <erwarteter Status-Typ ok|fail> <token> <query>
  local status
  status=$(query "$3" "$4")
  if [ "$2" = "ok" ] && [ "$status" = "200" ] && ! grep -q '"error"' /tmp/cube_body.json; then
    echo "OK    $1"
  elif [ "$2" = "fail" ] && { [ "$status" != "200" ] || grep -q '"error"' /tmp/cube_body.json; }; then
    echo "OK    $1 (abgelehnt, HTTP $status)"
  else
    echo "FAIL  $1 (HTTP $status)"; head -c 300 /tmp/cube_body.json; echo
    FAILED=1
  fi
}

# Benutzer aus users.csv (Mandant und Gruppen kommen von dort, nicht aus dem Token)
A=$(token team_a analyst anna@example.com)
B=$(token team_b analyst ben@example.com)
C=$(token team_c analyst cora@example.com)
ADMIN=$(token team_a admin admin@example.com)

check "team_a liest orders.count"                 ok   "$A" '{"measures":["orders.count"]}'
check "team_b liest tickets.count"                ok   "$B" '{"measures":["tickets.count"]}'
check "team_c liest sensor_readings.count"        ok   "$C" '{"measures":["sensor_readings.count"]}'
check "team_a liest tickets (fremdes Team)"       fail "$A" '{"measures":["tickets.count"]}'
check "team_b liest orders (fremdes Team)"        fail "$B" '{"measures":["orders.count"]}'
check "team_c liest orders (fremdes Team)"        fail "$C" '{"measures":["orders.count"]}'
check "team_a analyst darf total_amount nicht"    fail "$A" '{"measures":["orders.total_amount"]}'
check "team_a admin darf total_amount"            ok   "$ADMIN" '{"measures":["orders.total_amount"]}'
check "Token-Gruppe admin hilft Analyst nicht"    fail "$(token team_a admin anna@example.com)" '{"measures":["orders.total_amount"]}'
check "Mandant im Token != CSV wird abgelehnt"    fail "$(token team_b analyst anna@example.com)" '{"measures":["tickets.count"]}'
check "unbekannter Mandant wird abgelehnt"        fail "$(token team_x analyst anna@example.com)" '{"measures":["orders.count"]}'
check "Benutzer nicht in CSV wird abgelehnt"      fail "$(token team_a analyst unbekannt@example.com)" '{"measures":["orders.count"]}'

if [ "$FAILED" -eq 0 ]; then echo "Alle Prüfungen bestanden."; else echo "Mindestens eine Prüfung ist fehlgeschlagen."; exit 1; fi
