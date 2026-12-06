PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS dashboard_tenant (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  tenant_slug TEXT NOT NULL UNIQUE,
  tunnel_id TEXT NOT NULL DEFAULT '',
  tunnel_service_host TEXT NOT NULL DEFAULT '',
  live_token_hash TEXT NOT NULL DEFAULT '',
  live_token_ciphertext TEXT NOT NULL DEFAULT '',
  desktop_public_key TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled')),
  last_heartbeat_at TEXT,
  last_local_revision INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_snapshot (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  module TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 0,
  captured_at TEXT NOT NULL,
  retained_until TEXT,
  PRIMARY KEY (account_id, module)
);

CREATE INDEX IF NOT EXISTS idx_dashboard_snapshot_retention
  ON dashboard_snapshot(account_id, retained_until);

CREATE TABLE IF NOT EXISTS dashboard_access_audit (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  module TEXT,
  source TEXT,
  device_label TEXT,
  ip TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dashboard_access_audit_account_time
  ON dashboard_access_audit(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dashboard_mfa_factor (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_mfa_session (
  session_id TEXT PRIMARY KEY REFERENCES cloud_session(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  verified_at TEXT NOT NULL
);
