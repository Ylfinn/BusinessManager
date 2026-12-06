-- Additive contract state only. Existing money, mirrors and generations retain
-- their original meaning until a signed calibration commits pricing version 2.
ALTER TABLE dashboard_tenant ADD COLUMN order_pricing_version INTEGER NOT NULL DEFAULT 1 CHECK(order_pricing_version IN (1,2));
ALTER TABLE dashboard_sales_projection_state ADD COLUMN order_pricing_version INTEGER NOT NULL DEFAULT 1 CHECK(order_pricing_version IN (1,2));
