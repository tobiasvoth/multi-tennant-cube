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
  // Passwort des SQL-API-Users (Benutzername = Mandant)
  sqlPassword: required(`${prefix}_SQL_PASSWORD`),
  sqlGroups: (process.env[`${prefix}_SQL_GROUPS`] || 'analyst').split(','),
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

  // --- SQL-API ----------------------------------------------------------------
  // Benutzername = Mandant. Das Passwort prüft Cube gegen den zurückgegebenen Wert.
  checkSqlAuth: async (req, userName) => {
    if (!Object.hasOwn(TENANTS, userName)) {
      throw new Error('Unbekannter SQL-Benutzer');
    }
    const tenant = TENANTS[userName];
    return {
      password: tenant.sqlPassword,
      securityContext: { tenant: userName, groups: tenant.sqlGroups, sub: `sql:${userName}` },
    };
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
