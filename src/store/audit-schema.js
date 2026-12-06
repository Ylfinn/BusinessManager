// Durable operation identities are independent of mutable/deletable business rows.
const AUDIT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS mobile_order_submission (
    actor_type TEXT NOT NULL CHECK (actor_type IN ('customer','salesRep','user')),
    actor_id INTEGER NOT NULL CHECK (actor_id > 0),
    submission_id TEXT NOT NULL,
    protocol_version INTEGER NOT NULL DEFAULT 2,
    content_hash TEXT NOT NULL,
    order_id INTEGER,
    order_no TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (actor_type, actor_id, submission_id)
  );
  CREATE INDEX IF NOT EXISTS idx_mobile_submission_order ON mobile_order_submission(order_id);
  CREATE TABLE IF NOT EXISTS historical_repair (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('preview','applied','rejected')),
    source_revision INTEGER NOT NULL,
    source_amount_format_version INTEGER NOT NULL DEFAULT 0 CHECK(source_amount_format_version IN (0,1,2)),
    evidence_hash TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    proposal_json TEXT NOT NULL,
    result_json TEXT,
    created_at TEXT NOT NULL,
    applied_at TEXT,
    actor TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_historical_repair_status ON historical_repair(status,created_at);
  CREATE TABLE IF NOT EXISTS commission_return_state (
    order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE RESTRICT,
    order_line_id TEXT NOT NULL,
    algorithm_version INTEGER NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0,
    earned_amount INTEGER NOT NULL DEFAULT 0,
    instant_amount INTEGER NOT NULL DEFAULT 0,
    wallet_amount INTEGER NOT NULL DEFAULT 0,
    deferred_amount INTEGER NOT NULL DEFAULT 0,
    deferred_recovery_amount INTEGER NOT NULL DEFAULT 0,
    component_amount INTEGER NOT NULL DEFAULT 0,
    period_targets_json TEXT NOT NULL DEFAULT '{}',
    payment_targets_json TEXT NOT NULL DEFAULT '{}',
    recovery_applied INTEGER NOT NULL DEFAULT 0,
    base_amount INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (order_id, order_line_id)
  );
  CREATE TABLE IF NOT EXISTS commission_allocation_correction (
    payment_event_key TEXT NOT NULL,
    order_line_id TEXT NOT NULL,
    order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE RESTRICT,
    repair_id TEXT NOT NULL REFERENCES historical_repair(id) ON DELETE RESTRICT,
    earned_amount INTEGER NOT NULL,
    instant_amount INTEGER NOT NULL,
    wallet_amount INTEGER NOT NULL,
    deferred_amount INTEGER NOT NULL,
    recovery_amount INTEGER NOT NULL,
    PRIMARY KEY (payment_event_key,order_line_id)
  );
`;
module.exports = { AUDIT_SCHEMA_SQL };
