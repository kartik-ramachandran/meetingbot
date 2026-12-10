// PostgreSQL, for the hosted service.
//
// DATABASE_URL (or the usual PG* variables) says where. On Azure Database for
// PostgreSQL, set PGPASSWORD_ENTRA=true to sign in with the app's managed
// identity instead of a password: the "password" is then an Entra token,
// fetched and refreshed here.
//
// The schema is created on start, under an advisory lock so several copies
// starting at once do not trip over each other.

import pg from 'pg'
import { isOn } from './config.js'

const env = process.env
let pool = null

async function entraPassword() {
  const { DefaultAzureCredential } = await import('@azure/identity')
  const credential = new DefaultAzureCredential({ managedIdentityClientId: env.AZURE_CLIENT_ID })
  let cached = null
  return async () => {
    if (!cached || cached.expiresOnTimestamp - Date.now() < 5 * 60_000) {
      cached = await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')
    }
    return cached.token
  }
}

export async function connect() {
  if (pool) return pool
  const options = {
    ...(env.DATABASE_URL ? { connectionString: env.DATABASE_URL } : {}),
    max: Number(env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  }
  if (isOn(env.PGPASSWORD_ENTRA)) options.password = await entraPassword()
  // Azure requires TLS; a local Postgres in Docker usually has none.
  if (isOn(env.PGSSL) || /sslmode=require/.test(env.DATABASE_URL || '')) options.ssl = { rejectUnauthorized: !isOn(env.PGSSL_INSECURE) }
  pool = new pg.Pool(options)
  pool.on('error', e => console.error(`[db]    idle client error: ${e.message}`))
  await migrate()
  return pool
}

export async function query(text, params) {
  return (await connect()).query(text, params)
}

/** Run fn with a session-level advisory lock held, or skip it if another copy holds it. */
export async function withLock(key, fn) {
  const client = await (await connect()).connect()
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [key])
    if (!rows[0].ok) return false
    try { await fn() } finally { await client.query('SELECT pg_advisory_unlock($1)', [key]) }
    return true
  } finally {
    client.release()
  }
}

export async function close() {
  await pool?.end()
  pool = null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meetings (
  id            text PRIMARY KEY,
  tenant_id     text,
  owner_id      text,
  status        text NOT NULL,
  join_at       timestamptz,
  heartbeat_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  data          jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS meetings_owner ON meetings (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS meetings_due ON meetings (join_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS meetings_active ON meetings (status) WHERE status IN ('starting','joining','recording','summarising');

CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,          -- tenant id + ':' + object id
  tenant_id     text NOT NULL,
  email         text,
  name          text,
  roles         jsonb NOT NULL DEFAULT '[]',
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash       text PRIMARY KEY,          -- sha-256 of the cookie; the cookie itself is never stored
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS user_tokens (
  user_id       text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  refresh_token text NOT NULL,             -- encrypted with DATA_KEY
  scopes        text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  id            text PRIMARY KEY,
  data          jsonb NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
`

async function migrate() {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock(424242)')
    await client.query(SCHEMA)
  } finally {
    await client.query('SELECT pg_advisory_unlock(424242)').catch(() => {})
    client.release()
  }
}
