ALTER TABLE dashboard_tenant ADD COLUMN ledger_generation TEXT NOT NULL DEFAULT '';
ALTER TABLE dashboard_tenant ADD COLUMN ledger_generation_ready INTEGER NOT NULL DEFAULT 1 CHECK(ledger_generation_ready IN (0,1));
ALTER TABLE dashboard_live_probe ADD COLUMN ledger_generation TEXT NOT NULL DEFAULT '';
