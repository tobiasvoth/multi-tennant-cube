-- Demo-Daten und Rechte: ein Schema und ein Lese-User pro Team.
-- Die Passwörter kommen als psql-Variablen aus 01-init.sh.

-- Niemand außer dem Admin darf im public-Schema etwas tun
REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- Rollen
CREATE ROLE cube_team_a LOGIN PASSWORD :'pw_a';
CREATE ROLE cube_team_b LOGIN PASSWORD :'pw_b';
CREATE ROLE cube_team_c LOGIN PASSWORD :'pw_c';

-- Team A: Bestellungen
CREATE SCHEMA team_a;
CREATE TABLE team_a.orders AS
SELECT
  i AS id,
  now() - random() * interval '90 days' AS created_at,
  (ARRAY['new', 'paid', 'shipped', 'cancelled'])[1 + floor(random() * 4)::int] AS status,
  (ARRAY['DE', 'AT', 'CH', 'NL'])[1 + floor(random() * 4)::int] AS country,
  round((random() * 500)::numeric, 2) AS amount
FROM generate_series(1, 5000) AS i;

-- Team B: Support-Tickets
CREATE SCHEMA team_b;
CREATE TABLE team_b.tickets AS
SELECT
  i AS id,
  now() - random() * interval '90 days' AS created_at,
  (ARRAY['low', 'normal', 'high', 'internal'])[1 + floor(random() * 4)::int] AS priority,
  (ARRAY['open', 'pending', 'closed'])[1 + floor(random() * 3)::int] AS status,
  round((random() * 72)::numeric, 1) AS resolution_hours
FROM generate_series(1, 3000) AS i;

-- Team C: Sensor-Messwerte
CREATE SCHEMA team_c;
CREATE TABLE team_c.sensor_readings AS
SELECT
  i AS id,
  now() - random() * interval '30 days' AS measured_at,
  'device_' || (1 + floor(random() * 5)::int) AS device,
  round((15 + random() * 20)::numeric, 2) AS value
FROM generate_series(1, 8000) AS i;

-- Rechte: jeder User sieht nur sein eigenes Schema, und dort nur lesend
GRANT USAGE ON SCHEMA team_a TO cube_team_a;
GRANT SELECT ON ALL TABLES IN SCHEMA team_a TO cube_team_a;
ALTER DEFAULT PRIVILEGES IN SCHEMA team_a GRANT SELECT ON TABLES TO cube_team_a;

GRANT USAGE ON SCHEMA team_b TO cube_team_b;
GRANT SELECT ON ALL TABLES IN SCHEMA team_b TO cube_team_b;
ALTER DEFAULT PRIVILEGES IN SCHEMA team_b GRANT SELECT ON TABLES TO cube_team_b;

GRANT USAGE ON SCHEMA team_c TO cube_team_c;
GRANT SELECT ON ALL TABLES IN SCHEMA team_c TO cube_team_c;
ALTER DEFAULT PRIVILEGES IN SCHEMA team_c GRANT SELECT ON TABLES TO cube_team_c;
