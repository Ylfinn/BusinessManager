ALTER TABLE account ADD COLUMN last_status_operation_id TEXT;

CREATE TABLE dashboard_tunnel_operation (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  desktop_public_key TEXT NOT NULL,
  resource_name TEXT NOT NULL UNIQUE,
  tunnel_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('creating','bound','cleanup')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_tunnel_operation_cleanup ON dashboard_tunnel_operation(status, expires_at);
