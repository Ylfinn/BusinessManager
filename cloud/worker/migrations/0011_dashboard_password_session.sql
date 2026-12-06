PRAGMA foreign_keys = ON;

ALTER TABLE cloud_session ADD COLUMN family_id TEXT NOT NULL DEFAULT '';

UPDATE cloud_session SET family_id = id WHERE family_id = '';

CREATE INDEX IF NOT EXISTS idx_cloud_session_family
  ON cloud_session(account_id, family_id, revoked_at);

CREATE TABLE IF NOT EXISTS dashboard_password_session (
  session_id TEXT PRIMARY KEY REFERENCES cloud_session(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  verified_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dashboard_password_session_account
  ON dashboard_password_session(account_id, verified_at DESC);

ALTER TABLE dashboard_mfa_factor ADD COLUMN pending_expires_at TEXT;
ALTER TABLE dashboard_mfa_factor ADD COLUMN setup_id TEXT;
ALTER TABLE dashboard_access_audit ADD COLUMN session_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dashboard_access_session_action
  ON dashboard_access_audit(account_id, session_id, action)
  WHERE session_id IS NOT NULL;
