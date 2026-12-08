/**
 * cube.js – Multi-Mandanten-Konfiguration für Cube Core
 *
 * Idee: Der Mandant (tenant) kommt aus dem signierten Token (securityContext).
 * Aus ihm leiten alle Funktionen dieselbe Kennung ab. So bekommt jeder Mandant
 *   - ein eigenes Datenmodell        (contextToAppId + repositoryFactory)
 *   - eigene Verbindungen und Queues (contextToOrchestratorId + driverFactory)
 *   - eigene Pre-Aggregation-Tabellen (preAggregationsSchema)
 *   - eigene DB-Zugangsdaten         (driverFactory)
 *
 * Wichtig: Fehlt der Mandant oder ist er unbekannt, wirft tenantOf() einen Fehler.
 * Es gibt bewusst keinen Standard-Mandanten (fail closed).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { FileRepository } = require('@cubejs-backend/server-core');

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Umgebungsvariable ${name} fehlt`);
  return value;
};

const DB = {
  host: process.env.DB_HOST || 'postgres',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'analytics',
};

/**
 * Mandantenverzeichnis. Neuen Mandanten hinzufügen:
 *   1. hier eintragen und Umgebungsvariablen in docker-compose.yml/.env ergänzen
 *   2. Ordner model/<mandant>/ anlegen
 *   3. eigenen DB-User mit Leserechten nur auf die eigenen Daten anlegen
 */
const tenantConfig = (id, prefix) => ({
  // Relativ zum Arbeitsverzeichnis /cube/conf (so steht es auch in der Cube-Doku)
  modelDir: `model/${id}`,
  db: {
    type: 'postgres',
    host: process.env[`${prefix}_DB_HOST`] || DB.host,
    port: Number(process.env[`${prefix}_DB_PORT`] || DB.port),
    database: process.env[`${prefix}_DB_NAME`] || DB.database,
    user: required(`${prefix}_DB_USER`),
    password: required(`${prefix}_DB_PASSWORD`),
  },
});

const TENANTS = Object.freeze({
  team_a: tenantConfig('team_a', 'TEAM_A'),
  team_b: tenantConfig('team_b', 'TEAM_B'),
  team_c: tenantConfig('team_c', 'TEAM_C'),
});

const tenantOf = (ctx) => {
  const tenant = ctx?.securityContext?.tenant;
  if (typeof tenant !== 'string' || !Object.hasOwn(TENANTS, tenant)) {
    throw new Error('Unbekannter oder fehlender Mandant im Token');
  }
  return tenant;
};

const appIdOf = (ctx) => `CUBE_APP_${tenantOf(ctx)}`;

// --- Benutzerverwaltung per CSV (REST-API und SQL-API) -----------------------------
// Datei users.csv (Spalten: user,tenant,groups,active). Mandant und Gruppen (= Scope) kommen
// aus der CSV, nicht aus dem Token: Das Token beweist nur die Identität (Signatur, exp, sub).
const USERS_FILE = process.env.USERS_FILE || path.join(__dirname, 'users.csv');
let usersCache = { mtimeMs: 0, users: new Map() };

const loadUsers = () => {
  const { mtimeMs } = fs.statSync(USERS_FILE);
  if (mtimeMs === usersCache.mtimeMs) return usersCache.users; // Änderungen ohne Neustart
  const users = new Map();
  const lines = fs.readFileSync(USERS_FILE, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [user, tenant, groups = '', active = 'true'] = line.split(',').map((v) => v.trim());
    if (user === 'user' && tenant === 'tenant') continue; // Kopfzeile
    if (!user || !tenant || active.toLowerCase() !== 'true') continue;
    users.set(user, { tenant, groups: groups.split('|').filter(Boolean) });
  }
  usersCache = { mtimeMs, users };
  return users;
};

// HS256-JWT prüfen: Algorithmus fest, Signatur zeitkonstant, exp Pflicht, nbf wenn vorhanden.
const verifyJwt = (token, secret) => {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) throw new Error('kein JWT');
  const [h, p, sig] = parts;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  if (header.alg !== 'HS256') throw new Error('Algorithmus nicht erlaubt');
  const expected = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new Error('Signatur ungültig');
  }
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= now) throw new Error('Token abgelaufen oder ohne exp');
  if (typeof claims.nbf === 'number' && claims.nbf > now) throw new Error('Token noch nicht gültig');
  return claims;
};

// Gemeinsame Anmeldung für REST (Bearer-Token) und SQL (Passwort = Token).
// expectedUser: bei SQL der Benutzername, der zur sub im Token passen muss.
// Der genaue Grund einer Ablehnung steht nur im Server-Log, nie in der Antwort.
const authenticate = (kind, token, expectedUser) => {
  let claims;
  try {
    claims = verifyJwt(token, required('CUBEJS_API_SECRET'));
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('sub fehlt');
    if (expectedUser !== undefined && claims.sub !== expectedUser) {
      throw new Error('sub passt nicht zum Benutzernamen');
    }
    const user = loadUsers().get(claims.sub);
    if (!user) throw new Error('Benutzer nicht in users.csv oder deaktiviert');
    if (claims.tenant !== user.tenant) throw new Error('Mandant im Token passt nicht zur CSV');
    tenantOf({ securityContext: { tenant: user.tenant } }); // unbekannten Mandanten ablehnen
    return { tenant: user.tenant, groups: user.groups, sub: claims.sub };
  } catch (err) {
    console.log(JSON.stringify({ event: 'auth_failed', kind, user: claims?.sub ?? expectedUser, reason: err.message }));
    throw new Error('Anmeldung fehlgeschlagen');
  }
};

// Superset-Impersonation ("Impersonate logged in user"): Superset verbindet sich mit dem
// Superset-Benutzernamen und einem gemeinsamen Dienst-Passwort (SQL_IMPERSONATION_PASSWORD).
// Rechte (Mandant, Gruppen) bestimmt users.csv zum Benutzernamen. Ohne die Variable ist
// dieser Weg aus. Wer das Passwort kennt, kann jeden Benutzer der CSV annehmen: geheim halten.
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const authenticateImpersonated = (userName) => {
  try {
    const user = typeof userName === 'string' ? loadUsers().get(userName) : undefined;
    if (!user) throw new Error('Benutzer nicht in users.csv oder deaktiviert');
    tenantOf({ securityContext: { tenant: user.tenant } }); // unbekannten Mandanten ablehnen
    return { tenant: user.tenant, groups: user.groups, sub: userName };
  } catch (err) {
    console.log(JSON.stringify({ event: 'auth_failed', kind: 'sql_impersonation', user: userName, reason: err.message }));
    throw new Error('Anmeldung fehlgeschlagen');
  }
};

module.exports = {
  // --- Trennung pro Mandant -------------------------------------------------
  contextToAppId: appIdOf,
  contextToOrchestratorId: appIdOf,
  preAggregationsSchema: (ctx) => `pre_aggs_${tenantOf(ctx)}`,
  repositoryFactory: (ctx) => new FileRepository(TENANTS[tenantOf(ctx)].modelDir),
  driverFactory: (ctx) => TENANTS[tenantOf(ctx)].db,

  // Ohne diese Liste ist der securityContext beim geplanten Refresh leer
  // und contextToAppId/contextToOrchestratorId würden fehlschlagen.
  scheduledRefreshContexts: () =>
    Object.keys(TENANTS).map((tenant) => ({
      securityContext: { tenant, groups: ['admin'] },
    })),

  // --- Rollen ---------------------------------------------------------------
  // Gruppen aus dem Token, passend zu den access_policy-Einträgen in den Modellen.
  // Ohne Gruppen gilt "default" – das ist in den Beispielmodellen nicht freigegeben.
  contextToGroups: ({ securityContext }) => securityContext?.groups ?? ['default'],

  // --- Anmeldung --------------------------------------------------------------
  // REST-API: Authorization-Header mit JWT (ersetzt die Standardprüfung von Cube).
  // Signatur/exp/sub werden geprüft, Mandant und Gruppen kommen aus users.csv.
  checkAuth: async (req, auth) => {
    req.securityContext = authenticate('rest', String(auth ?? '').replace(/^Bearer\s+/i, ''));
  },

  // SQL-API: Passwort = JWT, Benutzername = sub. Das Passwort wird unverändert zurückgegeben,
  // damit Cube es gegen die Eingabe vergleicht. In sub steht die Person (Nutzungslog).
  // Zusätzlich: Passwort = SQL_IMPERSONATION_PASSWORD -> der Superset-Benutzername gilt (siehe oben).
  checkSqlAuth: async (req, userName, password) => {
    const shared = process.env.SQL_IMPERSONATION_PASSWORD;
    if (shared && safeEqual(password, shared)) {
      return { password, securityContext: authenticateImpersonated(userName) };
    }
    return { password, securityContext: authenticate('sql', password, userName) };
  },
  // Kein Benutzerwechsel in der SQL-API, sonst könnte man den Mandanten wechseln.
  canSwitchSqlUser: () => false,

  // --- Nutzungslog ------------------------------------------------------------
  // Eine JSON-Zeile pro Abfrage (Mandant, Person, angefragte Members).
  // Auswertbar mit jedem Log-Stack. Die Query wird unverändert zurückgegeben.
  queryRewrite: (query, { securityContext }) => {
    console.log(
      JSON.stringify({
        event: 'cube_query',
        ts: new Date().toISOString(),
        tenant: securityContext?.tenant,
        sub: securityContext?.sub,
        measures: query.measures,
        dimensions: query.dimensions,
      }),
    );
    return query;
  },
};
