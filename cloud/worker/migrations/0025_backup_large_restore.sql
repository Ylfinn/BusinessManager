-- Capability-negotiated restore leases. Legacy packages keep NULL identities
-- and their existing completion semantics; business and quota data are unchanged.
ALTER TABLE restore_token ADD COLUMN claim_id TEXT;
ALTER TABLE restore_token ADD COLUMN claim_limit_at TEXT;
