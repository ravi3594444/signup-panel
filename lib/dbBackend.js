import { config } from './config.js';

/**
 * Optional remote database persistence so the panel data survives Space
 * rebuilds / restarts (Hugging Face free Spaces have ephemeral /data).
 *
 * Two zero-schema backends are supported (the whole panel DB is stored as one
 * JSON document in `panel_store` with id = 'main'):
 *
 *  1. Postgres (Supabase, Neon, or any Postgres) via `pg`:
 *       DATABASE_URL=postgresql://user:password@host:port/database?sslmode=require
 *       (aliases: SUPABASE_DB_URL, NEON_DATABASE_URL, POSTGRES_URL)
 *     The `panel_store` table is created automatically:
 *       CREATE TABLE IF NOT EXISTS panel_store (
 *         id text PRIMARY KEY,
 *         data jsonb NOT NULL,
 *         updated_at timestamptz NOT NULL DEFAULT now()
 *       );
 *
 *  2. Supabase REST (PostgREST) with URL + service role key:
 *       SUPABASE_URL=https://<project-ref>.supabase.co
 *       SUPABASE_SERVICE_ROLE_KEY=...
 *     Create the table once in the SQL editor:
 *       create table if not exists panel_store (
 *         id text primary key,
 *         data jsonb not null,
 *         updated_at timestamptz not null default now()
 *       );
 *       alter table panel_store enable row level security;
 *       -- no policies needed: the service role key bypasses RLS.
 *
 * Without any of these env vars the panel keeps using the local JSON file.
 */

let mode = 'file'; // 'file' | 'postgres' | 'supabase'
let pool = null;
let ready = false;
let lastError = '';
let lastSavedAt = null;
let saveCount = 0;
let lastDurationMs = 0;

export function dbBackendInfo() {
  return {
    backend: mode,
    configured: mode !== 'file',
    table: config.dbTable,
    last_error: lastError,
    last_saved_at: lastSavedAt,
    save_count: saveCount,
    last_duration_ms: lastDurationMs,
  };
}

function table() {
  return config.dbTable;
}

/** Parse a Postgres URI into explicit pg options (explicit ssl avoids sslmode=require forcing verify-full). */
export function parsePostgresUrl(url) {
  try {
    const u = new URL(url);
    const sslMode = String(u.searchParams.get('sslmode') || '').toLowerCase();
    return {
      host: u.hostname,
      port: Number(u.port || 5432),
      user: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      database: decodeURIComponent(u.pathname.replace(/^\//, '') || 'postgres'),
      ssl: sslMode === 'disable' ? false : { rejectUnauthorized: false },
    };
  } catch {
    return { connectionString: url, ssl: { rejectUnauthorized: false } };
  }
}

export async function loadRemoteDB() {
  const url = config.databaseUrl;
  if (url) {
    mode = 'postgres';
    try {
      const pgMod = await import('pg');
      const { Pool } = pgMod.default || pgMod;
      pool = new Pool({
        ...parsePostgresUrl(url),
        max: 3,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 15000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
        statement_timeout: 15000,
        query_timeout: 15000,
      });
      pool.on('error', (err) => {
        lastError = String(err?.message || err).slice(0, 200);
        console.error('[db] postgres pool error:', lastError);
      });
      await pool.query(`CREATE TABLE IF NOT EXISTS ${table()} (id text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
      const r = await pool.query(`SELECT data FROM ${table()} WHERE id = 'main'`);
      ready = true;
      if (r.rows[0]?.data) return r.rows[0].data;
      return null;
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 200);
      console.error('[db] postgres init failed — falling back to local file:', lastError);
      try { await pool?.end(); } catch {}
      pool = null;
      ready = false;
      mode = 'file';
      return null;
    }
  }
  if (config.supabaseUrl && config.supabaseKey) {
    mode = 'supabase';
    try {
      const r = await fetch(`${config.supabaseUrl}/rest/v1/${table()}?id=eq.main&select=data`, {
        headers: { apikey: config.supabaseKey, authorization: `Bearer ${config.supabaseKey}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 140)}`);
      const arr = await r.json();
      ready = true;
      if (Array.isArray(arr) && arr[0]?.data) return arr[0].data;
      return null;
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 200);
      console.error('[db] supabase REST init failed — falling back to local file:', lastError);
      mode = 'file';
      ready = false;
      return null;
    }
  }
  return null;
}

export async function saveRemoteDB(snapshotOrJson) {
  if (!ready) return false;
  const started = Date.now();
  try {
    const jsonText = typeof snapshotOrJson === 'string' ? snapshotOrJson : JSON.stringify(snapshotOrJson);
    if (mode === 'postgres' && pool) {
      await pool.query(
        `INSERT INTO ${table()} (id, data, updated_at) VALUES ('main', $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [jsonText],
      );
      lastSavedAt = new Date().toISOString();
      lastDurationMs = Date.now() - started;
      saveCount++;
      lastError = '';
      return true;
    }
    if (mode === 'supabase') {
      const payload = `{"id":"main","data":${jsonText},"updated_at":${JSON.stringify(new Date().toISOString())}}`;
      const r = await fetch(`${config.supabaseUrl}/rest/v1/${table()}`, {
        method: 'POST',
        headers: {
          apikey: config.supabaseKey,
          authorization: `Bearer ${config.supabaseKey}`,
          'content-type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: payload,
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 140)}`);
      lastSavedAt = new Date().toISOString();
      lastDurationMs = Date.now() - started;
      saveCount++;
      lastError = '';
      return true;
    }
  } catch (err) {
    lastError = String(err?.message || err).slice(0, 200);
    console.error('[db] remote save failed:', lastError);
  }
  return false;
}

export function closeRemoteDB() {
  try { pool?.end().catch(() => {}); } catch {}
  pool = null;
  ready = false;
}

export function remoteReady() {
  return ready;
}
