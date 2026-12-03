#!/usr/bin/env node
/**
 * Erzeugt ein Test-Token (HS256) für die REST-API. Nur für Entwicklung.
 * In Produktion stellt der Identity Provider die Tokens aus.
 *
 * Aufruf:
 *   node scripts/make-token.js <tenant> [gruppen] [sub]
 *   node scripts/make-token.js team_a analyst anna@example.com
 *   node scripts/make-token.js team_b admin,analyst
 *
 * Der Schlüssel kommt aus CUBEJS_API_SECRET (Umgebung oder .env im Projektordner).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const readSecret = () => {
  if (process.env.CUBEJS_API_SECRET) return process.env.CUBEJS_API_SECRET;
  const envFile = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const match = line.match(/^\s*CUBEJS_API_SECRET\s*=\s*(.*)\s*$/);
      if (match && match[1]) return match[1].replace(/^["']|["']$/g, '');
    }
  }
  return null;
};

const [tenant, groups = 'analyst', sub = `test-user@${tenant}`] = process.argv.slice(2);
if (!tenant) {
  console.error('Aufruf: node scripts/make-token.js <tenant> [gruppen] [sub]');
  process.exit(1);
}
const secret = readSecret();
if (!secret) {
  console.error('CUBEJS_API_SECRET nicht gefunden (Umgebung oder .env).');
  process.exit(1);
}

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const header = { alg: 'HS256', typ: 'JWT' };
const payload = {
  sub,
  tenant,
  groups: groups.split(',').filter(Boolean),
  iat: now,
  exp: now + 3600, // kurze Laufzeit: 1 Stunde
};

const unsigned = `${b64url(header)}.${b64url(payload)}`;
const signature = crypto.createHmac('sha256', secret).update(unsigned).digest('base64url');
process.stdout.write(`${unsigned}.${signature}\n`);
