PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS dashboard_sales_projection_state (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  generation TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  reference_date TEXT NOT NULL DEFAULT '',
  daily_from TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL DEFAULT '',
  manifest_hash TEXT NOT NULL DEFAULT '',
  commit_lock TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS dashboard_sales_period (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('day', 'month')),
  period TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK(row_count >= 0),
  scope_hash TEXT NOT NULL,
  PRIMARY KEY(account_id, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_dashboard_sales_period_range ON dashboard_sales_period(account_id, kind, period);

CREATE TABLE IF NOT EXISTS dashboard_sales_item_period (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  sku_key TEXT NOT NULL,
  name TEXT NOT NULL,
  size TEXT NOT NULL,
  color TEXT NOT NULL,
  sales_qty REAL NOT NULL,
  sales_amount REAL NOT NULL,
  PRIMARY KEY(account_id, scope_key, sku_key),
  FOREIGN KEY(account_id, scope_key) REFERENCES dashboard_sales_period(account_id, scope_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dashboard_sales_upload (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  upload_id TEXT NOT NULL,
  base_generation TEXT NOT NULL,
  revision INTEGER NOT NULL,
  manifest_hash TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  changed_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(account_id, upload_id)
);
CREATE TABLE IF NOT EXISTS dashboard_sales_upload_chunk (
  account_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK(chunk_index >= 0),
  chunk_hash TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  rows_json TEXT NOT NULL,
  PRIMARY KEY(account_id, upload_id, scope_key, chunk_index),
  FOREIGN KEY(account_id, upload_id) REFERENCES dashboard_sales_upload(account_id, upload_id) ON DELETE CASCADE
);
