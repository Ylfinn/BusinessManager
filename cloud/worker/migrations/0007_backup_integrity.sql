PRAGMA foreign_keys = ON;

CREATE TABLE account_backup_usage (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  committed_bytes INTEGER NOT NULL DEFAULT 0 CHECK (committed_bytes >= 0),
  reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  updated_at TEXT NOT NULL
);

INSERT INTO account_backup_usage (account_id, committed_bytes, reserved_bytes, updated_at)
SELECT a.id,
  COALESCE((
    SELECT SUM(b.stored_bytes)
    FROM cloud_backup b
    WHERE b.account_id = a.id AND b.deleted_at IS NULL
  ), 0),
  COALESCE((
    SELECT SUM(u.expected_bytes)
    FROM backup_upload u
    WHERE u.account_id = a.id AND u.status = 'uploading'
  ), 0),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM account a;

ALTER TABLE cloud_backup ADD COLUMN cleanup_requested_at TEXT;
ALTER TABLE restore_token ADD COLUMN claimed_at TEXT;
ALTER TABLE restore_token ADD COLUMN claim_expires_at TEXT;
ALTER TABLE restore_token ADD COLUMN completed_at TEXT;
ALTER TABLE restore_token ADD COLUMN protocol_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE account ADD COLUMN auth_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE cloud_session ADD COLUMN rotation_id TEXT;

CREATE TABLE backup_object_cleanup (
  id TEXT PRIMARY KEY,
  object_prefix TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('backup', 'upload')),
  source_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX idx_backup_cleanup_retry
  ON backup_object_cleanup(completed_at, next_attempt_at, attempts);
CREATE INDEX idx_restore_token_claim
  ON restore_token(token_hash, completed_at, claim_expires_at);

CREATE TRIGGER trg_account_backup_usage_insert
AFTER INSERT ON account
BEGIN
  INSERT OR IGNORE INTO account_backup_usage
    (account_id, committed_bytes, reserved_bytes, updated_at)
  VALUES (NEW.id, 0, 0, NEW.created_at);
END;

CREATE TRIGGER trg_backup_upload_quota_insert
BEFORE INSERT ON backup_upload
WHEN NEW.status = 'uploading'
BEGIN
  INSERT OR IGNORE INTO account_backup_usage
    (account_id, committed_bytes, reserved_bytes, updated_at)
  VALUES (NEW.account_id, 0, 0, NEW.created_at);
  SELECT CASE WHEN
    COALESCE((SELECT committed_bytes + reserved_bytes FROM account_backup_usage WHERE account_id = NEW.account_id), 0)
      + NEW.expected_bytes
      > COALESCE((SELECT cloud_quota_bytes FROM account_license WHERE account_id = NEW.account_id AND status = 'active'), 0)
    THEN RAISE(ABORT, 'CLOUD_QUOTA_EXCEEDED') END;
END;

CREATE TRIGGER trg_backup_upload_reserve_insert
AFTER INSERT ON backup_upload
WHEN NEW.status = 'uploading'
BEGIN
  UPDATE account_backup_usage
  SET reserved_bytes = reserved_bytes + NEW.expected_bytes,
      updated_at = NEW.created_at
  WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER trg_backup_upload_quota_reactivate
BEFORE UPDATE OF status ON backup_upload
WHEN OLD.status <> 'uploading' AND NEW.status = 'uploading'
BEGIN
  SELECT CASE WHEN
    COALESCE((SELECT committed_bytes + reserved_bytes FROM account_backup_usage WHERE account_id = NEW.account_id), 0)
      + NEW.expected_bytes
      > COALESCE((SELECT cloud_quota_bytes FROM account_license WHERE account_id = NEW.account_id AND status = 'active'), 0)
    THEN RAISE(ABORT, 'CLOUD_QUOTA_EXCEEDED') END;
END;

CREATE TRIGGER trg_backup_upload_reserve_reactivate
AFTER UPDATE OF status ON backup_upload
WHEN OLD.status <> 'uploading' AND NEW.status = 'uploading'
BEGIN
  UPDATE account_backup_usage
  SET reserved_bytes = reserved_bytes + NEW.expected_bytes,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER trg_backup_upload_release_status
AFTER UPDATE OF status ON backup_upload
WHEN OLD.status = 'uploading' AND NEW.status <> 'uploading'
BEGIN
  UPDATE account_backup_usage
  SET reserved_bytes = MAX(0, reserved_bytes - OLD.expected_bytes),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER trg_backup_upload_quota_resize
BEFORE UPDATE OF expected_bytes ON backup_upload
WHEN OLD.status = 'uploading' AND NEW.status = 'uploading' AND NEW.expected_bytes > OLD.expected_bytes
BEGIN
  SELECT CASE WHEN
    COALESCE((SELECT committed_bytes + reserved_bytes FROM account_backup_usage WHERE account_id = NEW.account_id), 0)
      + NEW.expected_bytes - OLD.expected_bytes
      > COALESCE((SELECT cloud_quota_bytes FROM account_license WHERE account_id = NEW.account_id AND status = 'active'), 0)
    THEN RAISE(ABORT, 'CLOUD_QUOTA_EXCEEDED') END;
END;

CREATE TRIGGER trg_backup_upload_reserve_resize
AFTER UPDATE OF expected_bytes ON backup_upload
WHEN OLD.status = 'uploading' AND NEW.status = 'uploading' AND NEW.expected_bytes <> OLD.expected_bytes
BEGIN
  UPDATE account_backup_usage
  SET reserved_bytes = MAX(0, reserved_bytes + NEW.expected_bytes - OLD.expected_bytes),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER trg_backup_upload_release_delete
AFTER DELETE ON backup_upload
WHEN OLD.status = 'uploading'
BEGIN
  UPDATE account_backup_usage
  SET reserved_bytes = MAX(0, reserved_bytes - OLD.expected_bytes),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER trg_cloud_backup_commit_insert
AFTER INSERT ON cloud_backup
WHEN NEW.deleted_at IS NULL AND NEW.cleanup_requested_at IS NULL
BEGIN
  INSERT OR IGNORE INTO account_backup_usage
    (account_id, committed_bytes, reserved_bytes, updated_at)
  VALUES (NEW.account_id, 0, 0, NEW.created_at);
  UPDATE account_backup_usage
  SET committed_bytes = committed_bytes + NEW.stored_bytes,
      updated_at = NEW.created_at
  WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER trg_cloud_backup_release_update
AFTER UPDATE OF cleanup_requested_at, deleted_at ON cloud_backup
WHEN OLD.cleanup_requested_at IS NULL AND OLD.deleted_at IS NULL
  AND (NEW.cleanup_requested_at IS NOT NULL OR NEW.deleted_at IS NOT NULL)
BEGIN
  UPDATE account_backup_usage
  SET committed_bytes = MAX(0, committed_bytes - OLD.stored_bytes),
      updated_at = COALESCE(NEW.cleanup_requested_at, NEW.deleted_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER trg_cloud_backup_release_delete
AFTER DELETE ON cloud_backup
WHEN OLD.cleanup_requested_at IS NULL AND OLD.deleted_at IS NULL
BEGIN
  UPDATE account_backup_usage
  SET committed_bytes = MAX(0, committed_bytes - OLD.stored_bytes),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER trg_license_quota_insert
BEFORE INSERT ON account_license
WHEN NEW.cloud_quota_bytes < COALESCE((
  SELECT committed_bytes + reserved_bytes FROM account_backup_usage WHERE account_id = NEW.account_id
), 0)
BEGIN
  SELECT RAISE(ABORT, 'CLOUD_QUOTA_PLAN_TOO_SMALL');
END;

CREATE TRIGGER trg_license_quota_decrease
BEFORE UPDATE OF cloud_quota_bytes ON account_license
WHEN NEW.cloud_quota_bytes < OLD.cloud_quota_bytes
  AND NEW.cloud_quota_bytes < COALESCE((
    SELECT committed_bytes + reserved_bytes FROM account_backup_usage WHERE account_id = NEW.account_id
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'CLOUD_QUOTA_PLAN_TOO_SMALL');
END;

CREATE TRIGGER trg_license_redemption_requires_consumed_key
BEFORE INSERT ON license_redemption
WHEN NOT EXISTS (
  SELECT 1 FROM license_key k
  WHERE k.id = NEW.key_id
    AND k.status = 'redeemed'
    AND k.redeemed_at IS NOT NULL
    AND k.redeemed_by_account_id = NEW.account_id
)
BEGIN
  SELECT RAISE(ABORT, 'LICENSE_KEY_UNAVAILABLE');
END;

CREATE TRIGGER trg_device_revoked_no_reactivation
BEFORE UPDATE OF status ON device
WHEN OLD.status = 'revoked' AND NEW.status = 'active'
BEGIN
  SELECT RAISE(ABORT, 'DEVICE_REVOKED');
END;
