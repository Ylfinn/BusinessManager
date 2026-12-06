-- Server-generated operation identities bind successful mutations to their
-- authorization decision and audit; old nonce producers remain compatible.
ALTER TABLE device_nonce ADD COLUMN operation_id TEXT NOT NULL DEFAULT '';
ALTER TABLE license_key ADD COLUMN last_status_operation_id TEXT;
