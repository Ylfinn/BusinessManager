ALTER TABLE device ADD COLUMN public_key_jwk TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS device_nonce (
  nonce TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_nonce_expiry ON device_nonce(expires_at);
