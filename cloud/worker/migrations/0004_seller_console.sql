PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS license_plan (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  duration_unit TEXT NOT NULL CHECK (duration_unit IN ('day', 'month', 'year', 'permanent')),
  duration_value INTEGER NOT NULL DEFAULT 1 CHECK (duration_value > 0),
  max_devices INTEGER NOT NULL DEFAULT 1 CHECK (max_devices BETWEEN 1 AND 100),
  cloud_quota_bytes INTEGER NOT NULL DEFAULT 524288000 CHECK (cloud_quota_bytes BETWEEN 10485760 AND 107374182400),
  features_json TEXT NOT NULL DEFAULT '[]',
  update_channel TEXT NOT NULL DEFAULT 'stable' CHECK (update_channel IN ('internal', 'stable')),
  status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS license_batch (
  id TEXT PRIMARY KEY,
  client_request_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  plan_id TEXT REFERENCES license_plan(id),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  snapshot_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

ALTER TABLE license_key ADD COLUMN batch_id TEXT REFERENCES license_batch(id);
ALTER TABLE license_key ADD COLUMN key_hint TEXT;
ALTER TABLE license_key ADD COLUMN disabled_at TEXT;
ALTER TABLE license_key ADD COLUMN disabled_by TEXT;
ALTER TABLE license_key ADD COLUMN disable_reason TEXT;

ALTER TABLE seller_audit ADD COLUMN target_type TEXT;
ALTER TABLE seller_audit ADD COLUMN target_id TEXT;

CREATE INDEX IF NOT EXISTS idx_license_plan_status ON license_plan(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_license_batch_created ON license_batch(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_license_key_batch_status ON license_key(batch_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_seller_audit_target ON seller_audit(target_type, target_id, created_at DESC);
