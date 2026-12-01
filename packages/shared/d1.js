// ── Cloudflare D1 HTTP Client ──
// All services use this to query the unified D1 database.

const D1_API = (accountId, dbId) =>
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`;

function getCfHeaders(contentType = 'application/json') {
  const email = process.env.CLOUDFLARE_EMAIL;
  const key   = process.env.CLOUDFLARE_GLOBAL_API_KEY;
  const token = process.env.CLOUDFLARE_API_TOKEN;

  const headers = { 'Content-Type': contentType };
  if (email && key) {
    headers['X-Auth-Email'] = email;
    headers['X-Auth-Key']   = key;
  } else if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  } else {
    throw new Error('Missing Cloudflare credentials (CLOUDFLARE_API_TOKEN or CLOUDFLARE_EMAIL + CLOUDFLARE_GLOBAL_API_KEY)');
  }
  return headers;
}

/**
 * Parses SQLite UTC timestamps ("YYYY-MM-DD HH:MM:SS") or ISO-8601 strings
 * into UTC epoch milliseconds without local-timezone drift.
 */
export function parseUtcTimestamp(value) {
  if (!value) return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
    return Date.parse(raw.replace(' ', 'T') + 'Z');
  }
  return Date.parse(raw);
}

async function callD1(sql, params = [], mode = 'query') {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const dbId      = process.env.D1_DB_ID || process.env.D1_DB_1_ID;

  if (!accountId || !dbId) {
    throw new Error('Missing Cloudflare D1 database credentials (CLOUDFLARE_ACCOUNT_ID, D1_DB_ID)');
  }

  const res = await fetch(D1_API(accountId, dbId), {
    method: 'POST',
    headers: getCfHeaders('application/json'),
    body: JSON.stringify({ sql, params }),
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`D1 ${mode} returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  if (!res.ok || !data?.success) {
    console.error(`D1 ${mode} Error:`, data?.errors || text.slice(0, 200));
    throw new Error(data?.errors?.[0]?.message || `D1 ${mode} failed (HTTP ${res.status})`);
  }

  return data.result?.[0] || {};
}

export async function queryD1(sql, params = []) {
  const first = await callD1(sql, params, 'query');
  return Array.isArray(first.results) ? first.results : [];
}

export async function executeD1(sql, params = []) {
  const first = await callD1(sql, params, 'execute');
  return first.meta || {};
}

export async function d1QueryOne(sql, params = []) {
  const rows = await queryD1(sql, params);
  return rows[0] || null;
}

export async function addColumnIfMissing(table, column, type) {
  try {
    const cols = await queryD1(`PRAGMA table_info(${table});`);
    if (!Array.isArray(cols) || cols.length === 0) {
      return;
    }
    if (!cols.some(c => c.name === column)) {
      await executeD1(`ALTER TABLE ${table} ADD COLUMN ${column} ${type};`);
      console.log(`✅ Auto-migration: Added ${column} to ${table}`);
    }
  } catch (err) {
    console.error(`❌ Migration error adding column ${column} to ${table}:`, err.message || err);
    throw err;
  }
}

export async function ensureSchemaMigrations() {
  try {
    // 1. Ensure all core tables exist
    await executeD1(
      "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT DEFAULT NULL, password_hash TEXT NOT NULL, plan TEXT DEFAULT 'free', role TEXT DEFAULT 'user', locked_until DATETIME DEFAULT NULL, failed_login_count INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS instances (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, service TEXT NOT NULL, session_key TEXT UNIQUE NOT NULL, status TEXT DEFAULT 'pending', config TEXT DEFAULT '{}', public_url TEXT DEFAULT NULL, runner_id TEXT DEFAULT NULL, project_id INTEGER DEFAULT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME DEFAULT NULL, stopped_at DATETIME DEFAULT NULL);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS runners (id TEXT PRIMARY KEY, type TEXT, service TEXT, capacity INTEGER DEFAULT 1, active_count INTEGER DEFAULT 0, status TEXT DEFAULT 'ready', last_heartbeat DATETIME DEFAULT CURRENT_TIMESTAMP, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS cloud_files (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, filename TEXT NOT NULL, stored_name TEXT DEFAULT '', original_name TEXT DEFAULT '', mime_type TEXT DEFAULT 'application/octet-stream', file_size INTEGER DEFAULT 0, size_bytes INTEGER DEFAULT 0, public_url TEXT DEFAULT NULL, cdn_url TEXT DEFAULT NULL, provider TEXT DEFAULT 'local', storage_type TEXT DEFAULT 'cdn', project_id INTEGER DEFAULT NULL, share_token TEXT DEFAULT NULL, zone TEXT DEFAULT 'edge-us-east', status TEXT DEFAULT 'active', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS bans (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, service TEXT DEFAULT 'all', reason TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, username TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT DEFAULT 'open', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS ticket_replies (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, author TEXT NOT NULL, is_staff INTEGER DEFAULT 0, message TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS realtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, channel TEXT NOT NULL, event_name TEXT NOT NULL, payload TEXT DEFAULT '{}', provider TEXT DEFAULT 'pool', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS session_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, service TEXT NOT NULL, session_key TEXT UNIQUE NOT NULL, log_content TEXT DEFAULT '', size_bytes INTEGER DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      'CREATE TABLE IF NOT EXISTS admin_credentials (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT NOT NULL, password_hash TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);'
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_user_id INTEGER NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(owner_user_id, slug));"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_user_id INTEGER NOT NULL, project_id INTEGER, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, last_used_at DATETIME DEFAULT NULL, expires_at DATETIME DEFAULT NULL, revoked_at DATETIME DEFAULT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );
    await executeD1(
      "CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT, details TEXT DEFAULT '{}', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);"
    );

    // 2. Add columns if missing on legacy databases
    await addColumnIfMissing('instances', 'runner_id', 'TEXT');
    await addColumnIfMissing('instances', 'project_id', 'INTEGER');
    await addColumnIfMissing('runners', 'last_heartbeat', 'DATETIME');
    await addColumnIfMissing('runners', 'active_count', 'INTEGER DEFAULT 0');

    // Users migrations
    await addColumnIfMissing('users', 'password', 'TEXT');
    await addColumnIfMissing('users', 'failed_login_count', 'INTEGER DEFAULT 0');
    await addColumnIfMissing('users', 'locked_until', 'DATETIME');

    // Cloud files migrations
    await addColumnIfMissing('cloud_files', 'stored_name', 'TEXT');
    await addColumnIfMissing('cloud_files', 'file_size', 'INTEGER DEFAULT 0');
    await addColumnIfMissing('cloud_files', 'public_url', 'TEXT');
    await addColumnIfMissing('cloud_files', 'provider', "TEXT DEFAULT 'local'");
    await addColumnIfMissing('cloud_files', 'storage_type', "TEXT DEFAULT 'cdn'");
    await addColumnIfMissing('cloud_files', 'share_token', 'TEXT');
    await addColumnIfMissing('cloud_files', 'project_id', 'INTEGER');
  } catch (err) {
    console.error('❌ Database schema migration failed:', err.message || err);
    throw err;
  }
}
