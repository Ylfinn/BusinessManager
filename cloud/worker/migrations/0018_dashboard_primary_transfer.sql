ALTER TABLE dashboard_tenant ADD COLUMN primary_transfer_id TEXT NOT NULL DEFAULT '';
ALTER TABLE dashboard_tenant ADD COLUMN retired_tunnel_id TEXT NOT NULL DEFAULT '';

CREATE TABLE dashboard_retired_tunnel (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  tunnel_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_attempt_at TEXT,
  PRIMARY KEY(account_id,tunnel_id)
);
