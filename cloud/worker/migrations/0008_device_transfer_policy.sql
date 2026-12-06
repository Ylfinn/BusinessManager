PRAGMA foreign_keys = ON;

CREATE TABLE device_transfer_event (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  occurred_at TEXT NOT NULL,
  sequence_in_window INTEGER NOT NULL CHECK (sequence_in_window > 0),
  cooldown_seconds INTEGER NOT NULL CHECK (cooldown_seconds >= 0),
  available_at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('customer', 'seller', 'migration')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_device_transfer_event_account_time
  ON device_transfer_event(account_id, occurred_at DESC);

CREATE INDEX idx_device_transfer_event_available
  ON device_transfer_event(account_id, available_at DESC);

-- Preserve recent legacy deactivations as migration events so the first new
-- binding cannot bypass an already-used rolling window. Legacy 24-hour
-- cooldowns are only shortened, never extended.
-- The rolling boundary is the canonical SQLite expression datetime('now', '-24 hours').
WITH recent AS (
  SELECT d.id AS device_id, d.account_id, d.deactivated_at,
    ROW_NUMBER() OVER (PARTITION BY d.account_id ORDER BY d.deactivated_at, d.id) AS sequence_in_window
  FROM device d
  WHERE d.status = 'deactivated'
    AND d.deactivated_at IS NOT NULL
    AND julianday(d.deactivated_at) > julianday('now', '-24 hours')
), mapped AS (
  SELECT device_id, account_id, deactivated_at, sequence_in_window,
    CASE
      WHEN sequence_in_window <= 1 THEN 0
      WHEN sequence_in_window = 2 THEN 300
      WHEN sequence_in_window = 3 THEN 600
      WHEN sequence_in_window = 4 THEN 1200
      WHEN sequence_in_window = 5 THEN 1800
      ELSE 3600
    END AS cooldown_seconds
  FROM recent
)
INSERT OR IGNORE INTO device_transfer_event
  (id, account_id, device_id, occurred_at, sequence_in_window, cooldown_seconds, available_at, actor_type, created_at)
SELECT 'legacy-' || device_id, account_id, device_id, deactivated_at, sequence_in_window, cooldown_seconds,
  strftime('%Y-%m-%dT%H:%M:%fZ', deactivated_at, '+' || cooldown_seconds || ' seconds'), 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM mapped;

UPDATE device
SET transfer_available_at = (
  SELECT CASE
    WHEN device.transfer_available_at IS NULL THEN e.available_at
    WHEN e.available_at < device.transfer_available_at THEN e.available_at
    ELSE device.transfer_available_at
  END
  FROM device_transfer_event e
  WHERE e.device_id = device.id
  ORDER BY e.occurred_at DESC
  LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM device_transfer_event e WHERE e.device_id = device.id);
