PRAGMA foreign_keys = ON;

ALTER TABLE account ADD COLUMN auth_kdf TEXT NOT NULL DEFAULT 'scrypt-v1'
  CHECK (auth_kdf IN ('scrypt-v1', 'pbkdf2-v1'));
ALTER TABLE account ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0
  CHECK (must_change_password IN (0, 1));
ALTER TABLE account ADD COLUMN credential_reset_expires_at TEXT;
