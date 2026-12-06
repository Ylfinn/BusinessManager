-- Keep the exact signed executable data contract with immutable releases.
ALTER TABLE release ADD COLUMN data_contract_json TEXT;
ALTER TABLE release ADD COLUMN legacy_signature TEXT;
