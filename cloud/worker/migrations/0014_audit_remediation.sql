CREATE TABLE dashboard_live_probe (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  checked_at TEXT,
  source TEXT NOT NULL DEFAULT 'unknown',
  local_revision INTEGER NOT NULL DEFAULT 0,
  data_at TEXT,
  reference_date TEXT,
  business_time_zone TEXT NOT NULL DEFAULT 'UTC',
  claim_id TEXT,
  claim_until TEXT,
  tunnel_host TEXT NOT NULL DEFAULT ''
);

ALTER TABLE backup_upload ADD COLUMN cleanup_requested_at TEXT;
ALTER TABLE backup_upload ADD COLUMN chunk_tracking_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE backup_upload ADD COLUMN reserved_chunk_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_upload ADD COLUMN extra_reserved_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_upload ADD COLUMN inflight_writes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_upload ADD COLUMN completion_claim TEXT;
ALTER TABLE backup_upload ADD COLUMN completion_claim_until TEXT;
ALTER TABLE backup_object_cleanup ADD COLUMN retained_bytes INTEGER NOT NULL DEFAULT 0;

CREATE TABLE backup_upload_chunk (
  upload_id TEXT NOT NULL REFERENCES backup_upload(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','writing','complete')),
  claim_id TEXT,
  claim_until TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (upload_id,chunk_index)
);

CREATE TRIGGER trg_backup_chunk_reserve_guard BEFORE INSERT ON backup_upload_chunk
WHEN NEW.status <> 'complete'
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM backup_upload WHERE id=NEW.upload_id
    AND status='uploading' AND cleanup_requested_at IS NULL AND completion_claim IS NULL)
    THEN RAISE(ABORT,'BACKUP_UPLOAD_EXPIRED') END;
  SELECT CASE WHEN (SELECT reserved_chunk_bytes + NEW.byte_size > expected_bytes
    FROM backup_upload WHERE id=NEW.upload_id AND chunk_tracking_version=2)
    THEN RAISE(ABORT,'BACKUP_SIZE_LIMIT_EXCEEDED') END;
END;
CREATE TRIGGER trg_backup_chunk_reserve_insert AFTER INSERT ON backup_upload_chunk
BEGIN
  UPDATE backup_upload SET reserved_chunk_bytes=reserved_chunk_bytes+NEW.byte_size WHERE id=NEW.upload_id;
END;
CREATE TRIGGER trg_backup_upload_extra_reservation AFTER UPDATE OF extra_reserved_bytes ON backup_upload
BEGIN
  UPDATE account_backup_usage SET reserved_bytes=reserved_bytes+NEW.extra_reserved_bytes-OLD.extra_reserved_bytes
    WHERE account_id=NEW.account_id;
END;

DROP TRIGGER trg_backup_upload_release_status;
CREATE TRIGGER trg_backup_upload_release_status AFTER UPDATE OF status ON backup_upload
WHEN OLD.status <> 'complete' AND NEW.status = 'complete'
BEGIN
  UPDATE account_backup_usage SET reserved_bytes=MAX(0,reserved_bytes-OLD.expected_bytes-OLD.extra_reserved_bytes),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=OLD.account_id;
END;
DROP TRIGGER trg_backup_upload_release_delete;
CREATE TRIGGER trg_backup_upload_release_delete AFTER DELETE ON backup_upload
WHEN OLD.status <> 'complete'
BEGIN
  UPDATE account_backup_usage SET reserved_bytes=MAX(0,reserved_bytes-OLD.expected_bytes-OLD.extra_reserved_bytes),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=OLD.account_id;
END;
DROP TRIGGER trg_cloud_backup_release_update;
CREATE TRIGGER trg_cloud_backup_release_update AFTER UPDATE OF deleted_at ON cloud_backup
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE account_backup_usage SET committed_bytes=MAX(0,committed_bytes-OLD.stored_bytes),updated_at=NEW.deleted_at
    WHERE account_id=OLD.account_id;
END;
DROP TRIGGER trg_cloud_backup_release_delete;
CREATE TRIGGER trg_cloud_backup_release_delete AFTER DELETE ON cloud_backup
WHEN OLD.deleted_at IS NULL
BEGIN
  UPDATE account_backup_usage SET committed_bytes=MAX(0,committed_bytes-OLD.stored_bytes),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=OLD.account_id;
END;

-- Pending physical deletions continue to occupy quota after the upgrade.
UPDATE backup_upload SET extra_reserved_bytes=MAX(0,uploaded_bytes-expected_bytes) WHERE status<>'complete';
UPDATE account_backup_usage SET
  committed_bytes=COALESCE((SELECT SUM(stored_bytes) FROM cloud_backup WHERE account_id=account_backup_usage.account_id AND deleted_at IS NULL),0),
  reserved_bytes=COALESCE((SELECT SUM(expected_bytes+extra_reserved_bytes) FROM backup_upload WHERE account_id=account_backup_usage.account_id AND status <> 'complete'),0),
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
