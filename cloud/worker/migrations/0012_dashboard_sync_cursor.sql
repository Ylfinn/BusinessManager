PRAGMA foreign_keys = ON;

ALTER TABLE dashboard_tenant ADD COLUMN synced_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dashboard_tenant ADD COLUMN sync_lock TEXT NOT NULL DEFAULT '';
ALTER TABLE dashboard_tenant ADD COLUMN last_heartbeat_proof_at TEXT NOT NULL DEFAULT '';

UPDATE dashboard_tenant
SET synced_revision = COALESCE((
  SELECT MAX(snapshot.revision)
  FROM dashboard_snapshot snapshot
  WHERE snapshot.account_id = dashboard_tenant.account_id
), 0);

UPDATE dashboard_tenant
SET desktop_public_key = COALESCE((
  SELECT device.public_key_jwk FROM device
  WHERE device.account_id = dashboard_tenant.account_id
    AND device.status = 'active' AND device.public_key_jwk <> '{}'
  ORDER BY device.activated_at ASC LIMIT 1
), '')
WHERE desktop_public_key = ''
  AND (SELECT COUNT(*) FROM device
    WHERE device.account_id = dashboard_tenant.account_id
      AND device.status = 'active' AND device.public_key_jwk <> '{}') = 1;

CREATE TABLE IF NOT EXISTS dashboard_sync_event (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  event_type TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, idempotency_key),
  UNIQUE (account_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_dashboard_sync_event_time
  ON dashboard_sync_event(account_id, created_at DESC);
