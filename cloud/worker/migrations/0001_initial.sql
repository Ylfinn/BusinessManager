PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS account (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  auth_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  unlicensed_expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_challenge (
  id TEXT PRIMARY KEY,
  username_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'login', 'recover')),
  auth_salt TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_session (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  access_hash TEXT NOT NULL UNIQUE,
  refresh_hash TEXT NOT NULL UNIQUE,
  access_expires_at TEXT NOT NULL,
  refresh_expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS license_key (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  duration_unit TEXT NOT NULL CHECK (duration_unit IN ('day', 'month', 'year', 'permanent')),
  duration_value INTEGER NOT NULL DEFAULT 1 CHECK (duration_value > 0),
  max_devices INTEGER NOT NULL DEFAULT 1 CHECK (max_devices > 0),
  cloud_quota_bytes INTEGER NOT NULL DEFAULT 524288000 CHECK (cloud_quota_bytes > 0),
  features_json TEXT NOT NULL DEFAULT '[]',
  update_channel TEXT NOT NULL DEFAULT 'stable' CHECK (update_channel IN ('internal', 'stable')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'redeemed')),
  redeemed_at TEXT,
  redeemed_by_account_id TEXT REFERENCES account(id),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'seller'
);

CREATE TABLE IF NOT EXISTS account_license (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  perpetual INTEGER NOT NULL DEFAULT 0 CHECK (perpetual IN (0, 1)),
  expires_at TEXT,
  max_devices INTEGER NOT NULL DEFAULT 1 CHECK (max_devices > 0),
  cloud_quota_bytes INTEGER NOT NULL DEFAULT 524288000 CHECK (cloud_quota_bytes > 0),
  features_json TEXT NOT NULL DEFAULT '[]',
  update_channel TEXT NOT NULL DEFAULT 'stable' CHECK (update_channel IN ('internal', 'stable')),
  last_duration_unit TEXT NOT NULL DEFAULT 'day',
  last_duration_value INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS license_redemption (
  key_id TEXT PRIMARY KEY REFERENCES license_key(id),
  account_id TEXT NOT NULL REFERENCES account(id),
  redeemed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  install_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'win32',
  arch TEXT NOT NULL DEFAULT 'x64',
  app_version TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated', 'revoked')),
  activated_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  deactivated_at TEXT,
  transfer_available_at TEXT,
  UNIQUE(account_id, install_id)
);

CREATE TABLE IF NOT EXISTS backup_upload (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  app_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  original_bytes INTEGER NOT NULL,
  expected_bytes INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
  uploaded_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded_chunks INTEGER NOT NULL DEFAULT 0,
  wrapped_key TEXT NOT NULL,
  key_version TEXT NOT NULL,
  object_prefix TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'complete', 'aborted')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE(account_id, device_id, local_date)
);

CREATE TABLE IF NOT EXISTS cloud_backup (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  app_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  original_bytes INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  wrapped_key TEXT NOT NULL,
  key_version TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  object_prefix TEXT NOT NULL UNIQUE,
  health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'invalid', 'deleted')),
  retained_class TEXT NOT NULL DEFAULT 'daily' CHECK (retained_class IN ('daily', 'weekly', 'monthly', 'latest')),
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE(account_id, device_id, local_date)
);

CREATE TABLE IF NOT EXISTS restore_token (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  backup_id TEXT NOT NULL REFERENCES cloud_backup(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('customer-restore', 'seller-package')),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS release (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('internal', 'stable')),
  platform TEXT NOT NULL DEFAULT 'win32',
  arch TEXT NOT NULL DEFAULT 'x64',
  notes TEXT NOT NULL DEFAULT '',
  minimum_supported_version TEXT NOT NULL DEFAULT '',
  mandatory INTEGER NOT NULL DEFAULT 0 CHECK (mandatory IN (0, 1)),
  manifest_key TEXT NOT NULL,
  installer_key TEXT NOT NULL,
  sha512 TEXT NOT NULL,
  signature TEXT NOT NULL,
  file_size INTEGER NOT NULL DEFAULT 0,
  published_at TEXT NOT NULL,
  UNIQUE(version, channel, platform, arch)
);

CREATE TABLE IF NOT EXISTS seller_audit (
  id TEXT PRIMARY KEY,
  seller_email TEXT NOT NULL,
  action TEXT NOT NULL,
  account_id TEXT,
  backup_id TEXT,
  reason TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limit (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_account_status ON account(status, unlicensed_expires_at);
CREATE INDEX IF NOT EXISTS idx_session_account ON cloud_session(account_id, refresh_expires_at);
CREATE INDEX IF NOT EXISTS idx_license_key_status ON license_key(status, created_at);
CREATE INDEX IF NOT EXISTS idx_device_account_status ON device(account_id, status, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_backup_account_device ON cloud_backup(account_id, device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_upload_expiry ON backup_upload(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_restore_token_expiry ON restore_token(expires_at, used_at);
CREATE INDEX IF NOT EXISTS idx_release_lookup ON release(channel, platform, arch, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_seller_audit_time ON seller_audit(created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_license_key_single_redemption
BEFORE UPDATE OF redeemed_at ON license_key
WHEN OLD.redeemed_at IS NOT NULL AND NEW.redeemed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'LICENSE_KEY_ALREADY_REDEEMED');
END;

CREATE TRIGGER IF NOT EXISTS trg_device_active_limit
BEFORE INSERT ON device
WHEN NEW.status = 'active'
  AND (SELECT COUNT(*) FROM device WHERE account_id = NEW.account_id AND status = 'active')
      >= COALESCE((SELECT max_devices FROM account_license WHERE account_id = NEW.account_id AND status = 'active'), 0)
BEGIN
  SELECT RAISE(ABORT, 'DEVICE_LIMIT_REACHED');
END;
