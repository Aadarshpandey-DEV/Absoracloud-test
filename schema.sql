-- ================================================================
--  ☁️ AbsoraCloud V3 — Unified D1 SQLite Schema
-- ================================================================

-- Users table
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT DEFAULT NULL,
  password_hash TEXT NOT NULL,
  plan TEXT DEFAULT 'free',
  role TEXT DEFAULT 'user',
  locked_until DATETIME DEFAULT NULL,
  failed_login_count INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Projects are the ownership boundary for services and API keys.
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  slug TEXT,
  description TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_user_id, slug)
);

-- API keys are stored only as SHA-256 hashes; raw keys are shown once on creation.
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL,
  project_id INTEGER DEFAULT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  last_used_at DATETIME DEFAULT NULL,
  expires_at DATETIME DEFAULT NULL,
  revoked_at DATETIME DEFAULT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Account activity history. Details must never contain credentials or tokens.
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT DEFAULT NULL,
  details TEXT DEFAULT '{}',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Instances (VPS, DevBox, WebHost, Serverless)
CREATE TABLE IF NOT EXISTS instances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  service TEXT NOT NULL, -- 'vps', 'devbox', 'webhost', 'serverless'
  session_key TEXT UNIQUE NOT NULL,
  status TEXT DEFAULT 'pending', -- 'pending', 'active', 'stopped', 'failed', 'expired', 'dismissed'
  config TEXT DEFAULT '{}',
  public_url TEXT DEFAULT NULL,
  runner_id TEXT DEFAULT NULL,
  project_id INTEGER DEFAULT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME DEFAULT NULL,
  stopped_at DATETIME DEFAULT NULL
);

-- Runners (Kaggle kernels & compute daemons)
CREATE TABLE IF NOT EXISTS runners (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  service TEXT NOT NULL,
  capacity INTEGER DEFAULT 1,
  active_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'ready',
  last_heartbeat DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Cloud Storage Files
CREATE TABLE IF NOT EXISTS cloud_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  stored_name TEXT DEFAULT '',
  original_name TEXT DEFAULT '',
  mime_type TEXT DEFAULT 'application/octet-stream',
  file_size INTEGER DEFAULT 0,
  size_bytes INTEGER DEFAULT 0,
  public_url TEXT DEFAULT NULL,
  cdn_url TEXT DEFAULT NULL,
  provider TEXT DEFAULT 'local', -- 'local', 'cloudinary', 'imagekit'
  storage_type TEXT DEFAULT 'vps',
  project_id INTEGER DEFAULT NULL,
  share_token TEXT DEFAULT NULL,
  zone TEXT DEFAULT 'edge-us-east', -- inferred
  status TEXT DEFAULT 'active',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Bans (Platform abuse protection)
CREATE TABLE IF NOT EXISTS bans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  service TEXT DEFAULT 'all',
  reason TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Community Support Tickets
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT DEFAULT 'open',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Ticket Replies
CREATE TABLE IF NOT EXISTS ticket_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  is_staff INTEGER DEFAULT 0,
  message TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Realtime Events Log
CREATE TABLE IF NOT EXISTS realtime_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  channel TEXT NOT NULL,
  event_name TEXT NOT NULL,
  payload TEXT DEFAULT '{}',
  provider TEXT DEFAULT 'pool',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Session & Runner Audit Logs (D1 fallback for RunLogger)
CREATE TABLE IF NOT EXISTS session_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  service TEXT NOT NULL,
  session_key TEXT UNIQUE NOT NULL,
  log_content TEXT DEFAULT '',
  size_bytes INTEGER DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
