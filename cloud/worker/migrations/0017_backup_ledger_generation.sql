-- Rebuild date uniqueness without changing dates or backup bytes.

-- Copy children before dropping parents; restore triggers only after data copy.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE _generation_migration_guard (version_columns INTEGER NOT NULL CHECK(version_columns = 0));
INSERT INTO _generation_migration_guard SELECT COUNT(*) FROM (
  SELECT name FROM pragma_table_info('backup_upload') WHERE name='ledger_generation'
  UNION ALL SELECT name FROM pragma_table_info('cloud_backup') WHERE name='ledger_generation'
);
DROP TABLE _generation_migration_guard;

CREATE TABLE _generation_copy_backup_upload AS SELECT * FROM backup_upload;

CREATE TABLE _generation_copy_cloud_backup AS SELECT * FROM cloud_backup;

CREATE TABLE _generation_copy_backup_upload_chunk AS SELECT * FROM backup_upload_chunk;

CREATE TABLE _generation_copy_restore_token AS SELECT * FROM restore_token;

CREATE TABLE _generation_copy_backup_manifest_operation AS SELECT * FROM backup_manifest_operation;

DROP TABLE backup_manifest_operation;

DROP TABLE restore_token;

DROP TABLE backup_upload_chunk;

DROP TABLE cloud_backup;

DROP TABLE backup_upload;

CREATE TABLE backup_upload (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  ledger_generation TEXT NOT NULL DEFAULT '',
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
  expires_at TEXT NOT NULL, cleanup_requested_at TEXT, chunk_tracking_version INTEGER NOT NULL DEFAULT 1, reserved_chunk_bytes INTEGER NOT NULL DEFAULT 0, extra_reserved_bytes INTEGER NOT NULL DEFAULT 0, inflight_writes INTEGER NOT NULL DEFAULT 0, completion_claim TEXT, completion_claim_until TEXT,
  UNIQUE(account_id, device_id, ledger_generation, local_date)
);

INSERT INTO backup_upload ("id","account_id","device_id","local_date","app_version","schema_version","original_bytes","expected_bytes","chunk_count","uploaded_bytes","uploaded_chunks","wrapped_key","key_version","object_prefix","status","created_at","expires_at","cleanup_requested_at","chunk_tracking_version","reserved_chunk_bytes","extra_reserved_bytes","inflight_writes","completion_claim","completion_claim_until") SELECT "id","account_id","device_id","local_date","app_version","schema_version","original_bytes","expected_bytes","chunk_count","uploaded_bytes","uploaded_chunks","wrapped_key","key_version","object_prefix","status","created_at","expires_at","cleanup_requested_at","chunk_tracking_version","reserved_chunk_bytes","extra_reserved_bytes","inflight_writes","completion_claim","completion_claim_until" FROM _generation_copy_backup_upload;

CREATE TABLE cloud_backup (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  ledger_generation TEXT NOT NULL DEFAULT '',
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
  deleted_at TEXT, cleanup_requested_at TEXT, manifest_object_key TEXT, last_rewrap_operation_id TEXT,
  UNIQUE(account_id, device_id, ledger_generation, local_date)
);

INSERT INTO cloud_backup ("id","account_id","device_id","local_date","app_version","schema_version","original_bytes","stored_bytes","chunk_count","wrapped_key","key_version","manifest_json","object_prefix","health_status","retained_class","created_at","deleted_at","cleanup_requested_at","manifest_object_key","last_rewrap_operation_id") SELECT "id","account_id","device_id","local_date","app_version","schema_version","original_bytes","stored_bytes","chunk_count","wrapped_key","key_version","manifest_json","object_prefix","health_status","retained_class","created_at","deleted_at","cleanup_requested_at","manifest_object_key","last_rewrap_operation_id" FROM _generation_copy_cloud_backup;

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

INSERT INTO backup_upload_chunk ("upload_id","chunk_index","byte_size","digest","status","claim_id","claim_until","created_at") SELECT "upload_id","chunk_index","byte_size","digest","status","claim_id","claim_until","created_at" FROM _generation_copy_backup_upload_chunk;

CREATE TABLE restore_token (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  backup_id TEXT NOT NULL REFERENCES cloud_backup(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('customer-restore', 'seller-package')),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
, claimed_at TEXT, claim_expires_at TEXT, completed_at TEXT, protocol_version INTEGER NOT NULL DEFAULT 1);

INSERT INTO restore_token ("id","account_id","backup_id","token_hash","purpose","expires_at","used_at","created_at","claimed_at","claim_expires_at","completed_at","protocol_version") SELECT "id","account_id","backup_id","token_hash","purpose","expires_at","used_at","created_at","claimed_at","claim_expires_at","completed_at","protocol_version" FROM _generation_copy_restore_token;

CREATE TABLE backup_manifest_operation (
  id TEXT PRIMARY KEY,
  backup_id TEXT NOT NULL REFERENCES cloud_backup(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cleanup')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO backup_manifest_operation ("id","backup_id","object_key","status","expires_at","created_at") SELECT "id","backup_id","object_key","status","expires_at","created_at" FROM _generation_copy_backup_manifest_operation;

CREATE INDEX idx_backup_account_device ON cloud_backup(account_id, device_id, created_at DESC);

CREATE INDEX idx_backup_manifest_operation_expiry ON backup_manifest_operation(status, expires_at);

CREATE INDEX idx_backup_upload_expiry ON backup_upload(status, expires_at);

CREATE INDEX idx_restore_token_claim
  ON restore_token(token_hash, completed_at, claim_expires_at);

CREATE INDEX idx_restore_token_expiry ON restore_token(expires_at, used_at);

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

CREATE TRIGGER trg_backup_upload_release_delete AFTER DELETE ON backup_upload
WHEN OLD.status <> 'complete'
BEGIN
  UPDATE account_backup_usage SET reserved_bytes=MAX(0,reserved_bytes-OLD.expected_bytes-OLD.extra_reserved_bytes),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=OLD.account_id;
END;

CREATE TRIGGER trg_backup_upload_release_status AFTER UPDATE OF status ON backup_upload
WHEN OLD.status <> 'complete' AND NEW.status = 'complete'
BEGIN
  UPDATE account_backup_usage SET reserved_bytes=MAX(0,reserved_bytes-OLD.expected_bytes-OLD.extra_reserved_bytes),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=OLD.account_id;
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

CREATE TRIGGER trg_backup_upload_reserve_reactivate
AFTER UPDATE OF status ON backup_upload
WHEN OLD.status <> 'uploading' AND NEW.status = 'uploading'
BEGIN
  UPDATE account_backup_usage
  SET reserved_bytes = reserved_bytes + NEW.expected_bytes,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE account_id = NEW.account_id;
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

CREATE TRIGGER trg_cloud_backup_release_delete AFTER DELETE ON cloud_backup
WHEN OLD.deleted_at IS NULL
BEGIN
  UPDATE account_backup_usage SET committed_bytes=MAX(0,committed_bytes-OLD.stored_bytes),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=OLD.account_id;
END;

CREATE TRIGGER trg_cloud_backup_release_update AFTER UPDATE OF deleted_at ON cloud_backup
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE account_backup_usage SET committed_bytes=MAX(0,committed_bytes-OLD.stored_bytes),updated_at=NEW.deleted_at
    WHERE account_id=OLD.account_id;
END;

DROP TABLE _generation_copy_backup_manifest_operation;

DROP TABLE _generation_copy_restore_token;

DROP TABLE _generation_copy_backup_upload_chunk;

DROP TABLE _generation_copy_cloud_backup;

DROP TABLE _generation_copy_backup_upload;
