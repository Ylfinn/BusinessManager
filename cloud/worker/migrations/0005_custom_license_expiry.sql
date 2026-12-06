PRAGMA foreign_keys = ON;

ALTER TABLE license_plan ADD COLUMN fixed_expires_at TEXT;
ALTER TABLE license_key ADD COLUMN fixed_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_license_key_fixed_expiry
  ON license_key(status, fixed_expires_at)
  WHERE fixed_expires_at IS NOT NULL;
