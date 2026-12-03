#!/bin/bash
# Läuft nur beim allerersten Start (leeres Datenbankvolumen).
# Neu aufsetzen: docker compose down -v
set -euo pipefail

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v pw_a="$TEAM_A_DB_PASSWORD" \
  -v pw_b="$TEAM_B_DB_PASSWORD" \
  -v pw_c="$TEAM_C_DB_PASSWORD" \
  -f /seed/seed.sql
