-- V1 monetary columns keep their historical units. V2 uses separate integer
-- storage and explicit currency/format metadata; no existing amounts change.
ALTER TABLE dashboard_sales_projection_state ADD COLUMN amount_format_version INTEGER NOT NULL DEFAULT 1 CHECK(amount_format_version IN (1,2));
ALTER TABLE dashboard_sales_period ADD COLUMN amount_format_version INTEGER NOT NULL DEFAULT 1 CHECK(amount_format_version IN (1,2));
ALTER TABLE dashboard_sales_period ADD COLUMN currency_code TEXT NOT NULL DEFAULT '';
ALTER TABLE dashboard_sales_item_period ADD COLUMN currency_code TEXT NOT NULL DEFAULT '';
ALTER TABLE dashboard_sales_item_period ADD COLUMN sales_amount_minor INTEGER;
CREATE INDEX idx_dashboard_sales_currency_period ON dashboard_sales_period(account_id,amount_format_version,currency_code,kind,period);
