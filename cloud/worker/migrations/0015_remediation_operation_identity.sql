-- Bind conditional mutations and their audit rows to the same successful attempt.
ALTER TABLE license_plan ADD COLUMN last_operation_id TEXT;
ALTER TABLE account_license ADD COLUMN last_operation_id TEXT;
ALTER TABLE cloud_backup ADD COLUMN manifest_object_key TEXT;
ALTER TABLE cloud_backup ADD COLUMN last_rewrap_operation_id TEXT;

CREATE TABLE backup_manifest_operation (
  id TEXT PRIMARY KEY,
  backup_id TEXT NOT NULL REFERENCES cloud_backup(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cleanup')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_backup_manifest_operation_expiry ON backup_manifest_operation(status, expires_at);
