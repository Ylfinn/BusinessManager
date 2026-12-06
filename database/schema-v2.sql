-- Generated Money V2 schema 19 blueprint. Use the protected migration workflow, never run against a live ledger.
PRAGMA foreign_keys=ON;

CREATE TABLE admin_recovery (
  user_id INTEGER PRIMARY KEY,
  security_question TEXT NOT NULL,
  security_answer_hash TEXT NOT NULL,
  recovery_code_hash TEXT NOT NULL,
  recovery_code_issued_at TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_recovered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ai_conversation (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE ai_document_job (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  file_type TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE ai_generated_file (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  period TEXT,
  metadata_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE ai_health_check (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  model_id TEXT,
  check_type TEXT NOT NULL,
  status TEXT NOT NULL,
  latency_ms INTEGER,
  result_json TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

CREATE TABLE ai_message (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content_json TEXT NOT NULL,
  provider_id TEXT,
  model_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES ai_conversation(id) ON DELETE CASCADE
);

CREATE TABLE ai_model (
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  unique_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  health_status TEXT NOT NULL DEFAULT 'untested',
  latency_ms INTEGER,
  last_checked_at TEXT,
  config_json TEXT NOT NULL,
  PRIMARY KEY (provider_id, model_id),
  FOREIGN KEY (provider_id) REFERENCES ai_provider_profile(id) ON DELETE CASCADE
);

CREATE TABLE ai_provider_profile (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  base_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  api_key_configured INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ai_reminder (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  target_json TEXT NOT NULL,
  period TEXT,
  detected_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE ai_task_route (
  task TEXT PRIMARY KEY,
  primary_model_id TEXT,
  fallback_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ai_tool_execution (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  message_id TEXT,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL,
  input_json TEXT NOT NULL,
  output_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE app_onboarding (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'pending',
  start_mode TEXT,
  current_step TEXT,
  teaching_skipped INTEGER NOT NULL DEFAULT 0,
  started_by INTEGER,
  completed_by INTEGER,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE app_onboarding_step (
  version INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (version, step_id)
);

CREATE TABLE app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE app_user (
  id INTEGER PRIMARY KEY,
  username TEXT,
  nickname TEXT,
  phone TEXT,
  role_id INTEGER,
  role TEXT,
  status TEXT,
  payload_json TEXT NOT NULL,
  FOREIGN KEY (role_id) REFERENCES role(id) ON DELETE SET NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  created_at TEXT,
  actor TEXT,
  action TEXT,
  entity_type TEXT,
  entity_id INTEGER,
  entity_no TEXT,
  summary TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE business_no_counter (
  counter_key TEXT PRIMARY KEY,
  prefix TEXT,
  business_date TEXT,
  max_no INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE cloud_dashboard_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  revision INTEGER NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT,
  sent_at TEXT,
  last_error TEXT
);

CREATE TABLE commission_allocation_correction (
    payment_event_key TEXT NOT NULL,
    order_line_id TEXT NOT NULL,
    order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE RESTRICT,
    repair_id TEXT NOT NULL REFERENCES historical_repair(id) ON DELETE RESTRICT,
    earned_amount INTEGER NOT NULL,
    instant_amount INTEGER NOT NULL,
    wallet_amount INTEGER NOT NULL,
    deferred_amount INTEGER NOT NULL,
    recovery_amount INTEGER NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
    PRIMARY KEY (payment_event_key,order_line_id)
  );

CREATE TABLE commission_return_state (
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
    updated_at TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
    PRIMARY KEY (order_id, order_line_id)
  );

CREATE TABLE commission_rule (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  is_system INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE commission_rule_assignment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('company', 'group', 'customer')),
  group_id INTEGER,
  customer_id INTEGER,
  customer_name_snapshot TEXT,
  rule_version_id INTEGER NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  reason TEXT,
  actor TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT,
  FOREIGN KEY (group_id) REFERENCES customer_commission_group(id) ON DELETE RESTRICT,
  FOREIGN KEY (rule_version_id) REFERENCES commission_rule_version(id) ON DELETE RESTRICT
);

CREATE TABLE commission_rule_component (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_version_id INTEGER NOT NULL,
  line_index INTEGER NOT NULL,
  component_type TEXT NOT NULL CHECK (component_type IN ('percentage', 'per_order', 'per_unit', 'bonus', 'minimum', 'cap')),
  rate_scale INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  threshold_amount INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE (rule_version_id, line_index),
  FOREIGN KEY (rule_version_id) REFERENCES commission_rule_version(id) ON DELETE CASCADE
);

CREATE TABLE commission_rule_goods_scope (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_version_id INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('goods', 'category')),
  target_id INTEGER NOT NULL,
  included INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (rule_version_id, target_type, target_id),
  FOREIGN KEY (rule_version_id) REFERENCES commission_rule_version(id) ON DELETE CASCADE
);

CREATE TABLE commission_rule_tier (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_version_id INTEGER NOT NULL,
  line_index INTEGER NOT NULL,
  min_amount INTEGER NOT NULL,
  max_amount INTEGER,
  rate_scale INTEGER NOT NULL DEFAULT 0,
  bonus_amount INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE (rule_version_id, line_index),
  FOREIGN KEY (rule_version_id) REFERENCES commission_rule_version(id) ON DELETE CASCADE
);

CREATE TABLE commission_rule_version (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL,
  version_no INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'active', 'retired')),
  rule_type TEXT NOT NULL CHECK (rule_type IN ('disabled', 'product_rate', 'order_tier', 'monthly_tier', 'custom')),
  basis_type TEXT NOT NULL CHECK (basis_type IN ('actual_payment', 'full_order_first_positive_payment')),
  tier_algorithm TEXT NOT NULL CHECK (tier_algorithm IN ('volume', 'progressive')),
  fulfillment_type TEXT NOT NULL CHECK (fulfillment_type IN ('monthly', 'instant_deduction', 'wallet', 'mixed')),
  deduction_rate_scale INTEGER NOT NULL DEFAULT 0,
  currency_code TEXT NOT NULL,
  money_step INTEGER NOT NULL,
  business_time_zone TEXT NOT NULL,
  customer_visible INTEGER NOT NULL DEFAULT 1,
  progress_visible INTEGER NOT NULL DEFAULT 0,
  effective_from TEXT,
  effective_to TEXT,
  activated_at TEXT,
  activated_by TEXT,
  change_reason TEXT,
  snapshot_json TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE (rule_id, version_no),
  FOREIGN KEY (rule_id) REFERENCES commission_rule(id) ON DELETE RESTRICT
);

CREATE TABLE customer (
  id INTEGER PRIMARY KEY,
  name TEXT,
  name_key TEXT,
  phone TEXT,
  address TEXT,
  sales_rep TEXT,
  sales_rep_key TEXT,
  return_balance INTEGER NOT NULL DEFAULT 0,
  commission_balance INTEGER NOT NULL DEFAULT 0,
  mobile_enabled INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE customer_arrears_summary (
  customer_key TEXT PRIMARY KEY,
  customer TEXT,
  sales_rep TEXT,
  arrears INTEGER NOT NULL DEFAULT 0,
  oldest_date TEXT,
  order_count INTEGER NOT NULL DEFAULT 0,
  arrears_order_count INTEGER NOT NULL DEFAULT 0
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE customer_commission_account (
  customer_id INTEGER NOT NULL,
  currency_code TEXT NOT NULL,
  available_balance INTEGER NOT NULL DEFAULT 0,
  recovery_balance INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (customer_id, currency_code),
  FOREIGN KEY (customer_id) REFERENCES customer(id) ON DELETE CASCADE
);

CREATE TABLE customer_commission_adjustment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adjustment_no TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL,
  customer_name_snapshot TEXT NOT NULL,
  period TEXT NOT NULL,
  currency_code TEXT NOT NULL,
  amount INTEGER NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('increase', 'decrease', 'recovery', 'correction', 'customer_merge')),
  source_type TEXT,
  source_id TEXT,
  rule_version_id INTEGER,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ledger_id INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (rule_version_id) REFERENCES commission_rule_version(id) ON DELETE RESTRICT,
  FOREIGN KEY (ledger_id) REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT
);

CREATE TABLE customer_commission_group (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  description TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE customer_commission_group_member (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL,
  customer_name_snapshot TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  reason TEXT,
  actor TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (customer_id, effective_from),
  FOREIGN KEY (group_id) REFERENCES customer_commission_group(id) ON DELETE RESTRICT
);

CREATE TABLE customer_commission_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL,
  customer_name_snapshot TEXT NOT NULL,
  period TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  order_id INTEGER,
  order_no TEXT,
  order_line_id TEXT,
  payment_id INTEGER,
  return_id INTEGER,
  return_no TEXT,
  rule_version_id INTEGER,
  currency_code TEXT NOT NULL,
  base_amount INTEGER NOT NULL DEFAULT 0,
  earned_amount INTEGER NOT NULL DEFAULT 0,
  deduction_amount INTEGER NOT NULL DEFAULT 0,
  wallet_amount INTEGER NOT NULL DEFAULT 0,
  offline_amount INTEGER NOT NULL DEFAULT 0,
  deferred_amount INTEGER NOT NULL DEFAULT 0,
  recovery_amount INTEGER NOT NULL DEFAULT 0,
  balance_delta INTEGER NOT NULL DEFAULT 0,
  recovery_delta INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'posted',
  source_type TEXT,
  source_id TEXT,
  adjustment_reason TEXT,
  actor TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (rule_version_id) REFERENCES commission_rule_version(id) ON DELETE RESTRICT
);

CREATE TABLE customer_commission_merge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_key TEXT NOT NULL UNIQUE,
  source_customer_id INTEGER NOT NULL,
  target_customer_id INTEGER NOT NULL,
  source_name_snapshot TEXT NOT NULL,
  target_name_snapshot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed')),
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  CHECK (source_customer_id <> target_customer_id),
  FOREIGN KEY (source_customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY (target_customer_id) REFERENCES customer(id) ON DELETE RESTRICT
);

CREATE TABLE customer_commission_payable (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payable_no TEXT NOT NULL UNIQUE,
  period_id INTEGER NOT NULL,
  period TEXT NOT NULL,
  customer_id INTEGER NOT NULL,
  customer_name_snapshot TEXT NOT NULL,
  currency_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'reviewed', 'paid', 'credited', 'void')),
  base_amount INTEGER NOT NULL DEFAULT 0,
  gross_earned INTEGER NOT NULL DEFAULT 0,
  instant_deduction INTEGER NOT NULL DEFAULT 0,
  wallet_credited INTEGER NOT NULL DEFAULT 0,
  offline_paid INTEGER NOT NULL DEFAULT 0,
  recovery_amount INTEGER NOT NULL DEFAULT 0,
  adjustment_amount INTEGER NOT NULL DEFAULT 0,
  net_payable INTEGER NOT NULL DEFAULT 0,
  settlement_type TEXT,
  reviewed_at TEXT,
  reviewed_by TEXT,
  settled_at TEXT,
  settled_by TEXT,
  settlement_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE (period_id, customer_id, currency_code),
  FOREIGN KEY (period_id) REFERENCES customer_commission_period(id) ON DELETE RESTRICT
);

CREATE TABLE customer_commission_payable_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payable_id INTEGER NOT NULL,
  ledger_id INTEGER NOT NULL,
  line_index INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE (payable_id, ledger_id),
  FOREIGN KEY (payable_id) REFERENCES customer_commission_payable(id) ON DELETE CASCADE,
  FOREIGN KEY (ledger_id) REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT
);

CREATE TABLE customer_commission_period (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period TEXT NOT NULL UNIQUE,
  business_time_zone TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'generated', 'reviewed', 'closed')),
  generated_at TEXT,
  generated_by TEXT,
  reviewed_at TEXT,
  reviewed_by TEXT,
  closed_at TEXT,
  closed_by TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE customer_commission_settlement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER,
  customer_name TEXT,
  period TEXT,
  settled_at TEXT,
  amount INTEGER NOT NULL DEFAULT 0,
  -- Legacy settlement snapshots retain their original customer identity.
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE customer_fund_correction (
  id TEXT PRIMARY KEY REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('receipt','refund')),
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  receipt_id TEXT UNIQUE REFERENCES customer_receipt(id) ON DELETE RESTRICT,
  refund_id TEXT UNIQUE REFERENCES customer_refund(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  recovery_offset_minor INTEGER NOT NULL DEFAULT 0 CHECK(recovery_offset_minor>=0 AND recovery_offset_minor%100=0),
  finance_transaction_id INTEGER NOT NULL UNIQUE REFERENCES finance_transaction(id) ON DELETE RESTRICT,
  commission_ledger_id INTEGER UNIQUE REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,occurred_at TEXT NOT NULL,
  CHECK((kind='receipt' AND receipt_id IS NOT NULL AND refund_id IS NULL AND recovery_offset_minor=0)
    OR (kind='refund' AND refund_id IS NOT NULL AND receipt_id IS NULL))
);

CREATE TABLE customer_fund_merge_transfer (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_id INTEGER NOT NULL REFERENCES customer_commission_merge(id) ON DELETE RESTRICT,
  source_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  target_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL,return_amount_minor INTEGER NOT NULL CHECK(return_amount_minor>=0),
  prepayment_amount_minor INTEGER NOT NULL CHECK(prepayment_amount_minor>=0),occurred_at TEXT NOT NULL,
  UNIQUE(merge_id,currency_code)
);

CREATE TABLE customer_fund_movement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  movement_kind TEXT NOT NULL CHECK(movement_kind IN ('create','use','reserve','release','refund','reverse')),
  available_delta INTEGER NOT NULL,
  reserved_delta INTEGER NOT NULL DEFAULT 0,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reverses_id INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  FOREIGN KEY(source_id) REFERENCES customer_fund_source(id) ON DELETE RESTRICT,
  FOREIGN KEY(reverses_id) REFERENCES customer_fund_movement(id) ON DELETE RESTRICT
);

CREATE TABLE customer_fund_opening (
  id TEXT PRIMARY KEY REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL UNIQUE REFERENCES customer_fund_source(id) ON DELETE RESTRICT,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  refundable INTEGER NOT NULL CHECK(refundable IN (0,1)),
  occurred_at TEXT NOT NULL,created_at TEXT NOT NULL,evidence TEXT NOT NULL,
  evidence_fingerprint TEXT NOT NULL,backup_hash TEXT NOT NULL,proposal_json TEXT NOT NULL
);

CREATE TABLE customer_fund_operation (
  id TEXT PRIMARY KEY,
  ledger_generation TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  customer_id INTEGER NOT NULL,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','posted')),
  created_at TEXT NOT NULL,
  result_json TEXT,
  UNIQUE(ledger_generation, actor_id, request_key),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT
);

CREATE TABLE customer_fund_order_application (
  id INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  payment_id INTEGER NOT NULL REFERENCES order_payment(id) ON DELETE RESTRICT,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0), UNIQUE(operation_id,payment_id)
);

CREATE TABLE customer_fund_recovery_offset (
  id TEXT PRIMARY KEY REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  refund_id TEXT UNIQUE REFERENCES customer_refund(id) ON DELETE RESTRICT,
  commission_ledger_id INTEGER NOT NULL UNIQUE REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,created_at TEXT NOT NULL
);

CREATE TABLE customer_fund_reservation (
  id TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  operation_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  status TEXT NOT NULL CHECK(status IN ('reserved','released','consumed')),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT
);

CREATE TABLE customer_fund_source (
  id TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  original_customer_id INTEGER NOT NULL,
  currency_code TEXT NOT NULL CHECK(currency_code='NGN'),
  amount_format_version INTEGER NOT NULL DEFAULT 2 CHECK(amount_format_version=2),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  operation_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  available_minor INTEGER NOT NULL CHECK(available_minor>=0 AND available_minor%100=0),
  reserved_minor INTEGER NOT NULL DEFAULT 0 CHECK(reserved_minor>=0 AND reserved_minor%100=0),
  refundable INTEGER NOT NULL CHECK(refundable IN (0,1)),
  occurred_at TEXT NOT NULL,
  origin_type TEXT NOT NULL,
  origin_id TEXT NOT NULL,
  UNIQUE(source_kind,origin_type,origin_id),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(original_customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT
);

CREATE TABLE customer_period_summary (
  period TEXT NOT NULL,
  customer_key TEXT NOT NULL,
  customer TEXT,
  sales_rep TEXT,
  order_count INTEGER NOT NULL DEFAULT 0,
  goods_qty REAL NOT NULL DEFAULT 0,
  order_amount INTEGER NOT NULL DEFAULT 0,
  payable_amount INTEGER NOT NULL DEFAULT 0,
  arrears INTEGER NOT NULL DEFAULT 0,
  returns_amount INTEGER NOT NULL DEFAULT 0,
  returns_qty REAL NOT NULL DEFAULT 0,
  return_count INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER NOT NULL DEFAULT 0,
  commission_deduction INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0,
  past_payment INTEGER NOT NULL DEFAULT 0,
  payment_commission REAL NOT NULL DEFAULT 0,
  return_commission REAL NOT NULL DEFAULT 0, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (period, customer_key)
);

CREATE TABLE customer_receipt (
  id TEXT PRIMARY KEY, receipt_no TEXT NOT NULL UNIQUE, operation_id TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL CHECK(currency_code='NGN'), amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  finance_transaction_id INTEGER NOT NULL REFERENCES finance_transaction(id) ON DELETE RESTRICT,
  occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, voucher TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT
);

CREATE TABLE customer_refund (
  id TEXT PRIMARY KEY, refund_no TEXT NOT NULL UNIQUE, customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL CHECK(currency_code='NGN'), source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  recovery_offset_minor INTEGER NOT NULL DEFAULT 0 CHECK(recovery_offset_minor>=0 AND recovery_offset_minor%100=0),
  status TEXT NOT NULL CHECK(status IN ('draft','reserved','paid','cancelled')),
  reason TEXT NOT NULL, unsettled_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, paid_at TEXT,
  finance_transaction_id INTEGER REFERENCES finance_transaction(id) ON DELETE RESTRICT,
  voucher TEXT NOT NULL DEFAULT ''
);

CREATE TABLE customer_return_account (
  customer_id INTEGER NOT NULL,
  currency_code TEXT NOT NULL,
  available_balance INTEGER NOT NULL DEFAULT 0 CHECK(available_balance >= 0),
  amount_format_version INTEGER NOT NULL DEFAULT 1 CHECK(amount_format_version IN (1,2)),
  updated_at TEXT NOT NULL, money_currency_code TEXT,
  PRIMARY KEY(customer_id,currency_code),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(customer_id) REFERENCES customer_return_account_state(customer_id) ON DELETE RESTRICT
);

CREATE TABLE customer_return_account_state (
  customer_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('ready','review')),
  legacy_balance INTEGER NOT NULL,
  evidence_hash TEXT NOT NULL,
  issues_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT
);

CREATE TABLE daily_financial_summary (
  summary_date TEXT PRIMARY KEY,
  order_count INTEGER NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 0,
  order_amount INTEGER NOT NULL DEFAULT 0,
  payable_amount INTEGER NOT NULL DEFAULT 0,
  arrears_amount INTEGER NOT NULL DEFAULT 0,
  cash_amount INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER NOT NULL DEFAULT 0,
  past_payment INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0,
  commission_deduction INTEGER NOT NULL DEFAULT 0,
  returns_amount INTEGER NOT NULL DEFAULT 0,
  returns_qty REAL NOT NULL DEFAULT 0
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE dashboard_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE device (
  id INTEGER PRIMARY KEY,
  device_id TEXT,
  name TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE dictionary (
  id INTEGER PRIMARY KEY,
  name TEXT,
  code TEXT,
  priority REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL
);

CREATE TABLE dictionary_item (
  id INTEGER,
  dictionary_id INTEGER,
  name TEXT,
  code TEXT,
  priority REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (dictionary_id, id),
  FOREIGN KEY (dictionary_id) REFERENCES dictionary(id) ON DELETE CASCADE
);

CREATE TABLE finance_account (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('bank', 'cash')),
  bank_name TEXT,
  account_number TEXT,
  account_last4 TEXT,
  currency TEXT NOT NULL,
  opening_date TEXT NOT NULL,
  opening_balance INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE finance_account_scope (
  role_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (role_id, account_id),
  FOREIGN KEY (role_id) REFERENCES role(id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES finance_account(id) ON DELETE CASCADE
);

CREATE TABLE finance_category (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'general' CHECK (direction IN ('income', 'expense', 'general')),
  is_system INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE finance_period_account_snapshot (
  period_close_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  currency TEXT NOT NULL,
  account_name_snapshot TEXT NOT NULL,
  account_type_snapshot TEXT NOT NULL,
  bank_name_snapshot TEXT,
  account_last4_snapshot TEXT,
  opening_date_snapshot TEXT NOT NULL,
  carried_opening_balance INTEGER NOT NULL,
  opening_adjustment INTEGER NOT NULL,
  adjusted_opening_balance INTEGER NOT NULL,
  income_amount INTEGER NOT NULL,
  expense_amount INTEGER NOT NULL,
  transfer_in_amount INTEGER NOT NULL,
  transfer_out_amount INTEGER NOT NULL,
  reconciliation_adjustment INTEGER NOT NULL,
  reversal_adjustment INTEGER NOT NULL,
  closing_balance INTEGER NOT NULL,
  actual_balance INTEGER NOT NULL,
  reconciliation_id INTEGER,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (period_close_id, account_id),
  FOREIGN KEY (period_close_id) REFERENCES finance_period_close(id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES finance_account(id),
  FOREIGN KEY (reconciliation_id) REFERENCES finance_reconciliation(id)
);

CREATE TABLE finance_period_close (
  id INTEGER PRIMARY KEY,
  period_type TEXT NOT NULL CHECK (period_type IN ('month', 'year')),
  period_key TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('closed', 'reopened')),
  closed_at TEXT NOT NULL,
  closed_by_id INTEGER,
  closed_by TEXT,
  reopened_at TEXT,
  reopened_by_id INTEGER,
  reopened_by TEXT,
  reopen_reason TEXT,
  payload_json TEXT NOT NULL,
  UNIQUE (period_type, period_key, version)
);

CREATE TABLE finance_reconciliation (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL,
  currency TEXT NOT NULL,
  reconciliation_date TEXT NOT NULL,
  system_balance INTEGER NOT NULL,
  actual_balance INTEGER NOT NULL,
  difference INTEGER NOT NULL,
  reason TEXT NOT NULL,
  adjustment_transaction_id INTEGER,
  actor_id INTEGER,
  actor TEXT,
  account_name_snapshot TEXT NOT NULL,
  account_type_snapshot TEXT NOT NULL,
  bank_name_snapshot TEXT,
  account_last4_snapshot TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (account_id) REFERENCES finance_account(id),
  FOREIGN KEY (adjustment_transaction_id) REFERENCES finance_transaction(id)
);

CREATE TABLE finance_transaction (
  id INTEGER PRIMARY KEY,
  transaction_no TEXT NOT NULL UNIQUE,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('income', 'expense', 'transfer_in', 'transfer_out', 'reconciliation', 'reversal')),
  account_id INTEGER NOT NULL,
  currency TEXT NOT NULL,
  amount INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  occurred_date TEXT NOT NULL,
  occurred_at_original TEXT,
  date_source TEXT NOT NULL DEFAULT 'validated',
  entered_at TEXT NOT NULL,
  actor_id INTEGER,
  actor TEXT,
  category_id INTEGER,
  counterparty TEXT,
  purpose TEXT,
  note TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'manual',
  source_id TEXT,
  reversal_of_id INTEGER,
  transfer_group TEXT,
  exchange_rate REAL,
  account_name_snapshot TEXT NOT NULL,
  account_type_snapshot TEXT NOT NULL,
  bank_name_snapshot TEXT,
  account_last4_snapshot TEXT,
  category_name_snapshot TEXT,
  category_direction_snapshot TEXT,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (account_id) REFERENCES finance_account(id),
  FOREIGN KEY (category_id) REFERENCES finance_category(id),
  FOREIGN KEY (reversal_of_id) REFERENCES finance_transaction(id)
);

CREATE TABLE finance_transaction_allocation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  transaction_id INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  created_at TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE (source_type, source_id, transaction_id),
  FOREIGN KEY (transaction_id) REFERENCES finance_transaction(id) ON DELETE CASCADE
);

CREATE TABLE financial_adjustment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adjustment_no TEXT NOT NULL UNIQUE,
  adjustment_date TEXT NOT NULL,
  order_id INTEGER,
  order_no TEXT,
  customer TEXT,
  sales_rep TEXT,
  order_amount INTEGER NOT NULL DEFAULT 0,
  payable_amount INTEGER NOT NULL DEFAULT 0,
  cash_amount INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0,
  commission_deduction INTEGER NOT NULL DEFAULT 0,
  customer_commission INTEGER NOT NULL DEFAULT 0,
  sales_commission INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  actor TEXT,
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2, prepayment_deduction INTEGER NOT NULL DEFAULT 0);

CREATE TABLE goods (
  id INTEGER PRIMARY KEY,
  category_id INTEGER,
  name TEXT,
  size TEXT,
  color TEXT,
  price INTEGER NOT NULL DEFAULT 0,
  discount REAL NOT NULL DEFAULT 1,
  stock REAL NOT NULL DEFAULT 0,
  warn REAL NOT NULL DEFAULT 0,
  promoted INTEGER NOT NULL DEFAULT 0,
  promoted_priority REAL NOT NULL DEFAULT 0,
  status TEXT,
  sort_order REAL NOT NULL DEFAULT 0,
  customer_commission_rate REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (category_id) REFERENCES goods_category(id) ON DELETE SET NULL
);

CREATE TABLE goods_category (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER,
  name TEXT,
  code TEXT,
  priority REAL NOT NULL DEFAULT 0,
  hide INTEGER NOT NULL DEFAULT 0,
  discount REAL NOT NULL DEFAULT 1,
  stock_warn REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL
);

CREATE TABLE goods_currency_price (
  goods_id INTEGER NOT NULL REFERENCES goods(id) ON DELETE CASCADE,currency_code TEXT NOT NULL,
  original_price INTEGER NOT NULL,price INTEGER NOT NULL,discount TEXT NOT NULL,confirmed_at TEXT NOT NULL,
  PRIMARY KEY(goods_id,currency_code));

CREATE TABLE goods_period_summary (
  period TEXT NOT NULL,
  goods_id INTEGER NOT NULL,
  item_name TEXT,
  size TEXT,
  color TEXT,
  quantity REAL NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (period, goods_id, item_name, size, color)
);

CREATE TABLE goods_price_history (
  id INTEGER PRIMARY KEY,
  changed_at TEXT,
  goods_id INTEGER,
  goods_name TEXT,
  size TEXT,
  color TEXT,
  before_price INTEGER NOT NULL DEFAULT 0,
  after_price INTEGER NOT NULL DEFAULT 0,
  actor TEXT,
  source_type TEXT,
  source_no TEXT,
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE historical_repair (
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

CREATE TABLE inventory_move (
  id INTEGER PRIMARY KEY,
  order_no TEXT UNIQUE,
  move_date TEXT,
  move_type TEXT,
  status TEXT,
  owner TEXT,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE inventory_move_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  move_id INTEGER,
  order_no TEXT,
  line_index INTEGER NOT NULL,
  goods_id INTEGER,
  item_name TEXT,
  size TEXT,
  color TEXT,
  unit_price INTEGER NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (move_id) REFERENCES inventory_move(id) ON DELETE CASCADE,
  FOREIGN KEY (goods_id) REFERENCES goods(id) ON DELETE SET NULL
);

CREATE TABLE local_mutation_receipt (
  request_id TEXT PRIMARY KEY,
  ledger_generation TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  method TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  mutation_revision INTEGER NOT NULL,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE mobile_order_submission (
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

CREATE TABLE money_commission_change(sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER,currency_code TEXT,period TEXT,entitlement_period TEXT,status TEXT,event_type TEXT,
  event_count INTEGER NOT NULL,base_amount TEXT NOT NULL,earned_amount TEXT NOT NULL,deduction_amount TEXT NOT NULL,wallet_amount TEXT NOT NULL,offline_amount TEXT NOT NULL,deferred_amount TEXT NOT NULL,recovery_amount TEXT NOT NULL,balance_delta TEXT NOT NULL,recovery_delta TEXT NOT NULL);

CREATE TABLE money_commission_rollup(group_key TEXT PRIMARY KEY,
    customer_id INTEGER,currency_code TEXT,period TEXT,entitlement_period TEXT,status TEXT,event_type TEXT,
    event_count INTEGER NOT NULL,base_amount TEXT NOT NULL DEFAULT '0',earned_amount TEXT NOT NULL DEFAULT '0',deduction_amount TEXT NOT NULL DEFAULT '0',wallet_amount TEXT NOT NULL DEFAULT '0',offline_amount TEXT NOT NULL DEFAULT '0',deferred_amount TEXT NOT NULL DEFAULT '0',recovery_amount TEXT NOT NULL DEFAULT '0',balance_delta TEXT NOT NULL DEFAULT '0',recovery_delta TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_financial_customer_month_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,customer_id INTEGER,customer_key TEXT,customer TEXT,sales_rep_key TEXT,sales_rep TEXT,sales_policy TEXT,event_type TEXT,sales_rate TEXT,
    event_count INTEGER NOT NULL,order_count TEXT NOT NULL DEFAULT '0',quantity TEXT NOT NULL DEFAULT '0',order_amount TEXT NOT NULL DEFAULT '0',payable_amount TEXT NOT NULL DEFAULT '0',arrears TEXT NOT NULL DEFAULT '0',cash_amount TEXT NOT NULL DEFAULT '0',prepayment_deduction TEXT NOT NULL DEFAULT '0',return_deduction TEXT NOT NULL DEFAULT '0',commission_deduction TEXT NOT NULL DEFAULT '0',settlement_amount TEXT NOT NULL DEFAULT '0',past_payment TEXT NOT NULL DEFAULT '0',returns_amount TEXT NOT NULL DEFAULT '0',returns_quantity TEXT NOT NULL DEFAULT '0',return_count TEXT NOT NULL DEFAULT '0',receivable_reduction TEXT NOT NULL DEFAULT '0',arrival_amount TEXT NOT NULL DEFAULT '0',refund_amount TEXT NOT NULL DEFAULT '0',customer_commission TEXT NOT NULL DEFAULT '0',sales_commission TEXT NOT NULL DEFAULT '0',sales_performance TEXT NOT NULL DEFAULT '0',active_order_amount TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_financial_day_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,sales_rep_key TEXT,sales_rep TEXT,sales_policy TEXT,event_type TEXT,sales_rate TEXT,
    event_count INTEGER NOT NULL,order_count TEXT NOT NULL DEFAULT '0',quantity TEXT NOT NULL DEFAULT '0',order_amount TEXT NOT NULL DEFAULT '0',payable_amount TEXT NOT NULL DEFAULT '0',arrears TEXT NOT NULL DEFAULT '0',cash_amount TEXT NOT NULL DEFAULT '0',prepayment_deduction TEXT NOT NULL DEFAULT '0',return_deduction TEXT NOT NULL DEFAULT '0',commission_deduction TEXT NOT NULL DEFAULT '0',settlement_amount TEXT NOT NULL DEFAULT '0',past_payment TEXT NOT NULL DEFAULT '0',returns_amount TEXT NOT NULL DEFAULT '0',returns_quantity TEXT NOT NULL DEFAULT '0',return_count TEXT NOT NULL DEFAULT '0',receivable_reduction TEXT NOT NULL DEFAULT '0',arrival_amount TEXT NOT NULL DEFAULT '0',refund_amount TEXT NOT NULL DEFAULT '0',customer_commission TEXT NOT NULL DEFAULT '0',sales_commission TEXT NOT NULL DEFAULT '0',sales_performance TEXT NOT NULL DEFAULT '0',active_order_amount TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_financial_event (
  event_key TEXT PRIMARY KEY, event_type TEXT NOT NULL, event_date TEXT NOT NULL,
  currency_code TEXT NOT NULL, customer_id INTEGER, customer_key TEXT NOT NULL, customer TEXT NOT NULL,
  sales_rep_key TEXT NOT NULL, sales_rep TEXT NOT NULL,
  order_count INTEGER NOT NULL DEFAULT 0, quantity INTEGER NOT NULL DEFAULT 0,
  order_amount INTEGER NOT NULL DEFAULT 0, payable_amount INTEGER NOT NULL DEFAULT 0, arrears INTEGER NOT NULL DEFAULT 0,
  cash_amount INTEGER NOT NULL DEFAULT 0, prepayment_deduction INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0, commission_deduction INTEGER NOT NULL DEFAULT 0,
  settlement_amount INTEGER NOT NULL DEFAULT 0, past_payment INTEGER NOT NULL DEFAULT 0,
  returns_amount INTEGER NOT NULL DEFAULT 0, returns_quantity INTEGER NOT NULL DEFAULT 0, return_count INTEGER NOT NULL DEFAULT 0,
  receivable_reduction INTEGER NOT NULL DEFAULT 0, arrival_amount INTEGER NOT NULL DEFAULT 0, refund_amount INTEGER NOT NULL DEFAULT 0,
  customer_commission TEXT NOT NULL DEFAULT '0', sales_commission TEXT NOT NULL DEFAULT '0', sales_performance INTEGER NOT NULL DEFAULT 0,
  sales_policy TEXT NOT NULL DEFAULT 'currency-minor', sales_rate TEXT NOT NULL DEFAULT '',
  active_order_amount INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE money_financial_rep_month_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,sales_rep_key TEXT,sales_rep TEXT,sales_policy TEXT,event_type TEXT,sales_rate TEXT,
    event_count INTEGER NOT NULL,order_count TEXT NOT NULL DEFAULT '0',quantity TEXT NOT NULL DEFAULT '0',order_amount TEXT NOT NULL DEFAULT '0',payable_amount TEXT NOT NULL DEFAULT '0',arrears TEXT NOT NULL DEFAULT '0',cash_amount TEXT NOT NULL DEFAULT '0',prepayment_deduction TEXT NOT NULL DEFAULT '0',return_deduction TEXT NOT NULL DEFAULT '0',commission_deduction TEXT NOT NULL DEFAULT '0',settlement_amount TEXT NOT NULL DEFAULT '0',past_payment TEXT NOT NULL DEFAULT '0',returns_amount TEXT NOT NULL DEFAULT '0',returns_quantity TEXT NOT NULL DEFAULT '0',return_count TEXT NOT NULL DEFAULT '0',receivable_reduction TEXT NOT NULL DEFAULT '0',arrival_amount TEXT NOT NULL DEFAULT '0',refund_amount TEXT NOT NULL DEFAULT '0',customer_commission TEXT NOT NULL DEFAULT '0',sales_commission TEXT NOT NULL DEFAULT '0',sales_performance TEXT NOT NULL DEFAULT '0',active_order_amount TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_financial_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,customer_id INTEGER,customer_key TEXT,customer TEXT,sales_rep_key TEXT,sales_rep TEXT,sales_policy TEXT,event_type TEXT,sales_rate TEXT,
    event_count INTEGER NOT NULL,order_count TEXT NOT NULL DEFAULT '0',quantity TEXT NOT NULL DEFAULT '0',order_amount TEXT NOT NULL DEFAULT '0',payable_amount TEXT NOT NULL DEFAULT '0',arrears TEXT NOT NULL DEFAULT '0',cash_amount TEXT NOT NULL DEFAULT '0',prepayment_deduction TEXT NOT NULL DEFAULT '0',return_deduction TEXT NOT NULL DEFAULT '0',commission_deduction TEXT NOT NULL DEFAULT '0',settlement_amount TEXT NOT NULL DEFAULT '0',past_payment TEXT NOT NULL DEFAULT '0',returns_amount TEXT NOT NULL DEFAULT '0',returns_quantity TEXT NOT NULL DEFAULT '0',return_count TEXT NOT NULL DEFAULT '0',receivable_reduction TEXT NOT NULL DEFAULT '0',arrival_amount TEXT NOT NULL DEFAULT '0',refund_amount TEXT NOT NULL DEFAULT '0',customer_commission TEXT NOT NULL DEFAULT '0',sales_commission TEXT NOT NULL DEFAULT '0',sales_performance TEXT NOT NULL DEFAULT '0',active_order_amount TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_fund_balance(customer_id INTEGER NOT NULL,currency_code TEXT NOT NULL,source_kind TEXT NOT NULL,
  source_count INTEGER NOT NULL,available_minor TEXT NOT NULL,reserved_minor TEXT NOT NULL,PRIMARY KEY(customer_id,currency_code,source_kind)) WITHOUT ROWID;

CREATE TABLE money_goods_day_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,sales_rep_key TEXT,goods_id INTEGER,item_name TEXT,size TEXT,color TEXT,
    event_count INTEGER NOT NULL,quantity TEXT NOT NULL DEFAULT '0',amount TEXT NOT NULL DEFAULT '0',active_quantity TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_goods_event (
  event_key TEXT PRIMARY KEY, event_date TEXT NOT NULL, currency_code TEXT NOT NULL, customer_id INTEGER,
  customer_key TEXT NOT NULL, sales_rep_key TEXT NOT NULL, goods_id INTEGER NOT NULL,
  item_name TEXT NOT NULL, size TEXT NOT NULL, color TEXT NOT NULL, quantity INTEGER NOT NULL, amount INTEGER NOT NULL,
  source_order_id INTEGER, source_adjustment_id INTEGER, active_quantity INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE money_goods_month_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,sales_rep_key TEXT,goods_id INTEGER,item_name TEXT,size TEXT,color TEXT,
    event_count INTEGER NOT NULL,quantity TEXT NOT NULL DEFAULT '0',amount TEXT NOT NULL DEFAULT '0',active_quantity TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_goods_rollup(group_key TEXT PRIMARY KEY,
    event_date TEXT,currency_code TEXT,customer_id INTEGER,customer_key TEXT,sales_rep_key TEXT,goods_id INTEGER,item_name TEXT,size TEXT,color TEXT,
    event_count INTEGER NOT NULL,quantity TEXT NOT NULL DEFAULT '0',amount TEXT NOT NULL DEFAULT '0',active_quantity TEXT NOT NULL DEFAULT '0');

CREATE TABLE money_migration_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  task_id TEXT NOT NULL UNIQUE,
  stage TEXT NOT NULL CHECK(stage IN ('candidate-review','health-pending','active')),
  source_database_hash TEXT,
  source_origin TEXT NOT NULL DEFAULT 'migration' CHECK(source_origin IN ('migration','new-ledger')),
  source_snapshot_hash TEXT NOT NULL,
  ledger_generation TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>=0),
  confirmation_hash TEXT NOT NULL,
  activation_nonce TEXT NOT NULL,
  activated_at TEXT,
  CHECK((stage='active')=(activated_at IS NOT NULL))
);

CREATE TABLE money_projection_control(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL,built_version INTEGER NOT NULL DEFAULT 0,refreshing INTEGER NOT NULL DEFAULT 0);

CREATE TABLE money_projection_dirty(kind TEXT NOT NULL,source_id TEXT NOT NULL,PRIMARY KEY(kind,source_id)) WITHOUT ROWID;

CREATE TABLE money_return_event(event_key TEXT PRIMARY KEY,customer_id INTEGER,currency_code TEXT,
  entry_id INTEGER NOT NULL,ledger_time TEXT,ledger_no TEXT,ledger_type TEXT NOT NULL,
  amount INTEGER NOT NULL,balance_delta INTEGER NOT NULL,sort_order INTEGER NOT NULL);

CREATE TABLE money_return_rollup(group_key TEXT PRIMARY KEY,
    customer_id INTEGER,currency_code TEXT,
    event_count INTEGER NOT NULL,balance_delta TEXT NOT NULL DEFAULT '0');

CREATE TABLE order_payment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER,
  order_no TEXT,
  customer TEXT,
  customer_id INTEGER,
  customer_key TEXT,
  sales_rep TEXT,
  sales_rep_key TEXT,
  pay_time TEXT,
  amount INTEGER NOT NULL DEFAULT 0,
  cash_amount INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0,
  commission_deduction INTEGER NOT NULL DEFAULT 0,
  commission_balance_deduction INTEGER NOT NULL DEFAULT 0,
  commission_auto_deduction INTEGER NOT NULL DEFAULT 0,
  remaining INTEGER NOT NULL DEFAULT 0,
  customer_commission_rate REAL NOT NULL DEFAULT 0,
  customer_commission_rate_locked_at TEXT,
  sales_commission_rate REAL NOT NULL DEFAULT 0,
  sales_commission_rate_locked_at TEXT,
  commission_rule_version_id INTEGER,
  commission_event_key TEXT,
  commission_period TEXT,
  commission_earned INTEGER NOT NULL DEFAULT 0,
  commission_wallet_credit INTEGER NOT NULL DEFAULT 0,
  commission_deferred INTEGER NOT NULL DEFAULT 0,
  commission_recovery_applied INTEGER NOT NULL DEFAULT 0,
  method TEXT,
  source TEXT,
  recorded_action INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2, prepayment_deduction INTEGER NOT NULL DEFAULT 0, return_source_deduction INTEGER NOT NULL DEFAULT 0, return_untracked_deduction INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (order_id) REFERENCES sales_order(id) ON DELETE CASCADE
);

CREATE TABLE order_payment_item_allocation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL,
  order_id INTEGER,
  order_no TEXT,
  order_line_id TEXT,
  goods_id INTEGER,
  item_name TEXT,
  payment_amount INTEGER NOT NULL DEFAULT 0,
  commission_base INTEGER NOT NULL DEFAULT 0,
  customer_commission_rate REAL NOT NULL DEFAULT 0,
  commission_amount REAL NOT NULL DEFAULT 0,
  commission_rule_version_id INTEGER,
  commission_rate_scale INTEGER NOT NULL DEFAULT 0,
  commission_earned INTEGER NOT NULL DEFAULT 0,
  commission_deduction INTEGER NOT NULL DEFAULT 0,
  commission_wallet_credit INTEGER NOT NULL DEFAULT 0,
  commission_deferred INTEGER NOT NULL DEFAULT 0,
  commission_recovery_applied INTEGER NOT NULL DEFAULT 0,
  commission_calculation_json TEXT,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (payment_id) REFERENCES order_payment(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES sales_order(id) ON DELETE CASCADE,
  FOREIGN KEY (goods_id) REFERENCES goods(id) ON DELETE SET NULL
);

CREATE TABLE order_payment_tender (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL,
  order_id INTEGER,
  order_no TEXT,
  line_index INTEGER NOT NULL,
  method TEXT NOT NULL,
  amount INTEGER NOT NULL DEFAULT 0,
  currency TEXT,
  finance_account_id INTEGER,
  finance_account_name_snapshot TEXT,
  finance_account_type_snapshot TEXT,
  finance_transaction_id INTEGER,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (payment_id) REFERENCES order_payment(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES sales_order(id) ON DELETE CASCADE,
  FOREIGN KEY (finance_account_id) REFERENCES finance_account(id) ON DELETE SET NULL,
  FOREIGN KEY (finance_transaction_id) REFERENCES finance_transaction(id) ON DELETE SET NULL
);

CREATE TABLE order_pricing_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE CASCADE,
  order_no TEXT NOT NULL,
  pricing_revision INTEGER NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES order_pricing_operation(operation_id) ON DELETE CASCADE,
  actor_id INTEGER NOT NULL,
  actor_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_revision INTEGER NOT NULL,
  source_generation TEXT NOT NULL,
  request_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(order_id,pricing_revision)
);

CREATE TABLE order_pricing_operation (
  operation_id TEXT PRIMARY KEY,
  ledger_generation TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  request_fingerprint TEXT NOT NULL,
  order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE CASCADE,
  order_no TEXT NOT NULL,
  pricing_revision INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE order_void (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  order_no TEXT NOT NULL UNIQUE,
  voided_at TEXT NOT NULL,
  voided_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  -- Retired void events remain an independent historical record.
  payload_json TEXT NOT NULL
);

CREATE TABLE return_order (
  id INTEGER PRIMARY KEY,
  return_no TEXT UNIQUE,
  return_date TEXT,
  source_order_no TEXT,
  customer TEXT,
  customer_id INTEGER,
  customer_key TEXT,
  sales_rep TEXT,
  sales_rep_key TEXT,
  quantity REAL NOT NULL DEFAULT 0,
  deduction_amount INTEGER NOT NULL DEFAULT 0,
  receivable_reduction INTEGER NOT NULL DEFAULT 0,
  customer_commission_rate REAL NOT NULL DEFAULT 0,
  customer_commission_rate_locked_at TEXT,
  sales_commission_rate REAL NOT NULL DEFAULT 0,
  sales_commission_rate_locked_at TEXT,
  commission_rule_version_id INTEGER,
  commission_event_key TEXT,
  commission_period TEXT,
  commission_reversal INTEGER NOT NULL DEFAULT 0,
  commission_recovery INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE return_order_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER,
  return_no TEXT,
  line_index INTEGER NOT NULL,
  source_order_line_id TEXT,
  goods_id INTEGER,
  item_name TEXT,
  size TEXT,
  color TEXT,
  unit_price INTEGER NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  customer_commission_rate REAL NOT NULL DEFAULT 0,
  commission_rule_version_id INTEGER,
  commission_rate_scale INTEGER NOT NULL DEFAULT 0,
  original_commission_earned INTEGER NOT NULL DEFAULT 0,
  commission_reversal INTEGER NOT NULL DEFAULT 0,
  commission_snapshot_json TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (return_id) REFERENCES return_order(id) ON DELETE CASCADE,
  FOREIGN KEY (goods_id) REFERENCES goods(id) ON DELETE SET NULL
);

CREATE TABLE role (
  id INTEGER PRIMARY KEY,
  name TEXT,
  code TEXT,
  scope TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE role_permission (
  role_id INTEGER,
  permission_code TEXT,
  PRIMARY KEY (role_id, permission_code),
  FOREIGN KEY (role_id) REFERENCES role(id) ON DELETE CASCADE
);

CREATE TABLE sales_order (
  id INTEGER PRIMARY KEY,
  order_no TEXT UNIQUE,
  order_date TEXT,
  accounting_date TEXT,
  financial_effective INTEGER NOT NULL DEFAULT 0,
  customer TEXT,
  customer_id INTEGER,
  sales_rep TEXT,
  quantity REAL NOT NULL DEFAULT 0,
  order_amount INTEGER NOT NULL DEFAULT 0,
  payable_amount INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER NOT NULL DEFAULT 0,
  arrears_amount INTEGER NOT NULL DEFAULT 0,
  return_receivable_reduction INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  collection_processed INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  client_order_id TEXT,
  customer_key TEXT,
  sales_rep_key TEXT,
  voided_at TEXT,
  voided_by TEXT,
  void_reason TEXT,
  commission_rule_version_id INTEGER,
  commission_group_id INTEGER,
  commission_currency_code TEXT,
  commission_basis_type TEXT,
  commission_rule_type TEXT,
  commission_rule_snapshot_json TEXT,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  deleted_by TEXT,
  delete_reason TEXT,
  restored_at TEXT,
  restored_by TEXT,
  payload_json TEXT NOT NULL
, pricing_version INTEGER NOT NULL DEFAULT 1, pricing_revision INTEGER NOT NULL DEFAULT 0, original_amount INTEGER, line_price_amount INTEGER, item_discount_amount INTEGER NOT NULL DEFAULT 0, order_discount_amount INTEGER NOT NULL DEFAULT 0, pricing_instructions_json TEXT, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE sales_order_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER,
  order_no TEXT,
  line_index INTEGER NOT NULL,
  line_id TEXT,
  order_date TEXT,
  accounting_date TEXT,
  financial_effective INTEGER NOT NULL DEFAULT 0,
  customer TEXT,
  customer_id INTEGER,
  customer_key TEXT,
  sales_rep TEXT,
  sales_rep_key TEXT,
  status TEXT,
  goods_id INTEGER,
  item_name TEXT,
  size TEXT,
  color TEXT,
  unit_price INTEGER NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  customer_commission_rate REAL NOT NULL DEFAULT 0,
  commission_rule_version_id INTEGER,
  commission_eligible INTEGER NOT NULL DEFAULT 1,
  commission_rate_scale INTEGER NOT NULL DEFAULT 0,
  commission_snapshot_json TEXT,
  payload_json TEXT NOT NULL, pricing_version INTEGER NOT NULL DEFAULT 1, pricing_key TEXT, base_unit_price INTEGER, original_amount INTEGER, line_price_amount INTEGER, item_discount_amount INTEGER NOT NULL DEFAULT 0, order_discount_allocated INTEGER NOT NULL DEFAULT 0, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (order_id) REFERENCES sales_order(id) ON DELETE CASCADE,
  FOREIGN KEY (goods_id) REFERENCES goods(id) ON DELETE SET NULL
);

CREATE TABLE sales_rep_period_summary (
  period TEXT NOT NULL,
  sales_rep_key TEXT NOT NULL,
  sales_rep TEXT,
  customer_count INTEGER NOT NULL DEFAULT 0,
  order_count INTEGER NOT NULL DEFAULT 0,
  return_count INTEGER NOT NULL DEFAULT 0,
  order_amount INTEGER NOT NULL DEFAULT 0,
  payable_amount INTEGER NOT NULL DEFAULT 0,
  arrears INTEGER NOT NULL DEFAULT 0,
  returns_amount INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER NOT NULL DEFAULT 0,
  commission_deduction INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0,
  past_payment INTEGER NOT NULL DEFAULT 0,
  payment_commission REAL NOT NULL DEFAULT 0,
  return_commission REAL NOT NULL DEFAULT 0,
      return_commission_base INTEGER NOT NULL DEFAULT 0,
  payment_rates TEXT NOT NULL DEFAULT '',
  return_rates TEXT NOT NULL DEFAULT '', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (period, sales_rep_key)
);

CREATE TABLE "sales_rep_salary_history" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sales_rep_id INTEGER NOT NULL,
  effective_period TEXT NOT NULL,
  base_salary INTEGER NOT NULL DEFAULT 0,
  changed_at TEXT NOT NULL,
  changed_by TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}', money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  UNIQUE(sales_rep_id,effective_period,money_currency_code),
  FOREIGN KEY (sales_rep_id) REFERENCES sales_representative(id) ON DELETE CASCADE
);

CREATE TABLE sales_representative (
  id INTEGER PRIMARY KEY,
  name TEXT,
  name_key TEXT,
  phone TEXT,
  commission_rate REAL NOT NULL DEFAULT 0,
  base_salary INTEGER NOT NULL DEFAULT 0,
  mobile_enabled INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL
, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2);

CREATE TABLE sample_record (
  id INTEGER PRIMARY KEY,
  sample_no TEXT UNIQUE,
  sample_date TEXT,
  customer TEXT,
  customer_id INTEGER,
  sales_rep TEXT,
  owner TEXT,
  quantity REAL NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE sample_record_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sample_id INTEGER,
  sample_no TEXT,
  line_index INTEGER NOT NULL,
  goods_id INTEGER,
  item_name TEXT,
  size TEXT,
  color TEXT,
  unit_price INTEGER NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL, money_currency_code TEXT, amount_format_version INTEGER NOT NULL DEFAULT 2,
  FOREIGN KEY (sample_id) REFERENCES sample_record(id) ON DELETE CASCADE,
  FOREIGN KEY (goods_id) REFERENCES goods(id) ON DELETE SET NULL
);

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE stock_history (
  id INTEGER PRIMARY KEY,
  changed_at TEXT,
  goods_id INTEGER,
  goods_name TEXT,
  size TEXT,
  color TEXT,
  before_stock REAL NOT NULL DEFAULT 0,
  change_qty REAL NOT NULL DEFAULT 0,
  after_stock REAL NOT NULL DEFAULT 0,
  source_type TEXT,
  source_no TEXT,
  customer TEXT,
  actor TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE system_config (
  id INTEGER PRIMARY KEY,
  code TEXT,
  name TEXT,
  value TEXT,
  type TEXT,
  is_system INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL
);

CREATE INDEX idx_adjustment_order_id ON financial_adjustment(order_id,id);

CREATE INDEX idx_admin_recovery_locked_until ON admin_recovery(locked_until);

CREATE INDEX idx_ai_arrears_v1 ON sales_order(
  customer_key,money_currency_code,commission_currency_code,accounting_date,arrears_amount,id,sales_rep_key
) WHERE financial_effective=1 AND (deleted_at IS NULL OR deleted_at='') AND arrears_amount>0 AND length(accounting_date)>=10;

CREATE INDEX idx_ai_conversation_updated ON ai_conversation(created_by, pinned, updated_at DESC);

CREATE INDEX idx_ai_document_created ON ai_document_job(created_by, created_at DESC);

CREATE INDEX idx_ai_health_provider ON ai_health_check(provider_id, checked_at DESC);

CREATE INDEX idx_ai_message_conversation ON ai_message(conversation_id, created_at);

CREATE INDEX idx_ai_model_health ON ai_model(health_status, provider_id);

CREATE INDEX idx_ai_reminder_status ON ai_reminder(status, severity, last_seen_at DESC);

CREATE INDEX idx_app_user_role_id ON app_user(role_id);

CREATE INDEX idx_app_user_username ON app_user(username);

CREATE UNIQUE INDEX idx_app_user_username_nocase ON app_user(username COLLATE NOCASE) WHERE username IS NOT NULL AND trim(username) <> '';

CREATE INDEX idx_audit_access_v1_action ON audit_log(action,created_at DESC,id DESC,actor,entity_type,entity_id,entity_no,summary,CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json,'$.targetName'),'') ELSE '' END);

CREATE INDEX idx_audit_access_v1_time ON audit_log(created_at DESC,id DESC,actor,action,entity_type,entity_id,entity_no,summary,CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json,'$.targetName'),'') ELSE '' END);

CREATE INDEX idx_audit_action_created ON audit_log(action, created_at);

CREATE INDEX idx_audit_created ON audit_log(created_at);

CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);

CREATE INDEX idx_bootstrap_v1_audit_action ON audit_log(action);

CREATE INDEX idx_bootstrap_v1_commission_period ON customer_commission_ledger(period) WHERE status IN ('posted','settled') AND period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]';

CREATE INDEX idx_bootstrap_v1_inventory_day ON inventory_move(substr(move_date,1,10)) WHERE move_date IS NOT NULL AND move_date<>'' AND (deleted_at IS NULL OR deleted_at='') AND substr(move_date,1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';

CREATE INDEX idx_bootstrap_v1_order_year ON sales_order(CAST(substr(accounting_date,1,4) AS INTEGER)) WHERE financial_effective=1 AND accounting_date IS NOT NULL AND accounting_date<>'' AND (deleted_at IS NULL OR deleted_at='');

CREATE INDEX idx_bootstrap_v1_orders_day ON sales_order(substr(accounting_date,1,10)) WHERE financial_effective=1 AND accounting_date IS NOT NULL AND accounting_date<>'' AND (deleted_at IS NULL OR deleted_at='') AND substr(accounting_date,1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';

CREATE INDEX idx_bootstrap_v1_price_source ON goods_price_history(source_type);

CREATE INDEX idx_bootstrap_v1_returns_day ON return_order(substr(return_date,1,10)) WHERE return_date IS NOT NULL AND return_date<>'' AND (deleted_at IS NULL OR deleted_at='') AND substr(return_date,1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';

CREATE INDEX idx_bootstrap_v1_samples_day ON sample_record(substr(sample_date,1,10)) WHERE sample_date IS NOT NULL AND sample_date<>'' AND (deleted_at IS NULL OR deleted_at='') AND substr(sample_date,1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';

CREATE INDEX idx_bootstrap_v1_stock_source ON stock_history(source_type);

CREATE INDEX idx_business_no_prefix_date ON business_no_counter(prefix, business_date);

CREATE INDEX idx_cloud_dashboard_outbox_pending
  ON cloud_dashboard_outbox(sent_at, next_attempt_at, revision);

CREATE INDEX idx_commission_account_currency_balance ON customer_commission_account(currency_code, available_balance, recovery_balance, customer_id);

CREATE INDEX idx_commission_adjustment_customer_period ON customer_commission_adjustment(customer_id, period, created_at);

CREATE UNIQUE INDEX idx_commission_assignment_company_from ON commission_rule_assignment(money_currency_code,effective_from) WHERE scope_type='company' AND (effective_to IS NULL OR effective_to<>effective_from);

CREATE UNIQUE INDEX idx_commission_assignment_customer_from ON commission_rule_assignment(customer_id,money_currency_code,effective_from) WHERE scope_type='customer' AND (effective_to IS NULL OR effective_to<>effective_from);

CREATE UNIQUE INDEX idx_commission_assignment_group_from ON commission_rule_assignment(group_id,money_currency_code,effective_from) WHERE scope_type='group' AND (effective_to IS NULL OR effective_to<>effective_from);

CREATE INDEX idx_commission_assignment_resolve ON commission_rule_assignment(scope_type, customer_id, group_id, effective_from, effective_to);

CREATE INDEX idx_commission_component_version_line ON commission_rule_component(rule_version_id, line_index);

CREATE INDEX idx_commission_group_member_customer_period ON customer_commission_group_member(customer_id, effective_from, effective_to);

CREATE INDEX idx_commission_ledger_customer_period ON customer_commission_ledger(customer_id, period, occurred_at, id);

CREATE INDEX idx_commission_ledger_order ON customer_commission_ledger(order_no, order_line_id, occurred_at);

CREATE INDEX idx_commission_ledger_status_period ON customer_commission_ledger(status, period, customer_id);

CREATE INDEX idx_commission_merge_source_target ON customer_commission_merge(source_customer_id, target_customer_id, occurred_at);

CREATE INDEX idx_commission_payable_customer_status ON customer_commission_payable(customer_id, status, period);

CREATE INDEX idx_commission_payable_period_status ON customer_commission_payable(period, status, customer_id);

CREATE INDEX idx_commission_preview_v1_base ON customer_commission_ledger(customer_id,period,currency_code,rule_version_id,status,event_type,base_amount);

CREATE INDEX idx_commission_preview_v1_order_parent ON customer_commission_ledger(order_id,id,event_type,period);

CREATE INDEX idx_commission_preview_v1_recovery ON customer_commission_ledger(customer_id,currency_code,status,recovery_delta);

CREATE INDEX idx_commission_rule_version_currency ON commission_rule_version(currency_code, status);

CREATE INDEX idx_commission_rule_version_rule_status ON commission_rule_version(rule_id, status, effective_from);

CREATE INDEX idx_commission_tier_version_line ON commission_rule_tier(rule_version_id, line_index);

CREATE INDEX idx_correction_original_customer ON customer_fund_correction(original_customer_id);

CREATE INDEX idx_customer_commission_settlement_period_customer ON customer_commission_settlement(period, customer_name);

CREATE INDEX idx_customer_fund_fifo ON customer_fund_source(customer_id,currency_code,source_kind,occurred_at,id) WHERE available_minor>0;

CREATE INDEX idx_customer_fund_movement_reverse ON customer_fund_movement(reverses_id);

CREATE INDEX idx_customer_fund_movement_source ON customer_fund_movement(source_id,id);

CREATE INDEX idx_customer_fund_movement_target ON customer_fund_movement(target_type,target_id,movement_kind);

CREATE INDEX idx_customer_name ON customer(name);

CREATE INDEX idx_customer_name_key ON customer(name_key);

CREATE INDEX idx_customer_period_sales_rep ON customer_period_summary(period, sales_rep, customer_key);

CREATE INDEX idx_customer_receipt_customer ON customer_receipt(customer_id,recorded_at,id);

CREATE INDEX idx_customer_refund_customer ON customer_refund(customer_id,status,created_at,id);

CREATE INDEX idx_customer_sales_rep ON customer(sales_rep);

CREATE INDEX idx_customer_sales_rep_key ON customer(sales_rep_key, name_key);

CREATE UNIQUE INDEX idx_finance_account_name_currency ON finance_account(name COLLATE NOCASE, currency COLLATE NOCASE);

CREATE INDEX idx_finance_account_status ON finance_account(status, currency);

CREATE UNIQUE INDEX idx_finance_category_name_direction ON finance_category(name COLLATE NOCASE, direction);

CREATE INDEX idx_finance_category_status ON finance_category(status, direction);

CREATE UNIQUE INDEX idx_finance_period_active ON finance_period_close(period_type, period_key) WHERE status = 'closed';

CREATE INDEX idx_finance_period_history ON finance_period_close(period_type, period_key, version DESC);

CREATE INDEX idx_finance_period_snapshot_account ON finance_period_account_snapshot(account_id, period_close_id);

CREATE INDEX idx_finance_reconciliation_account_date ON finance_reconciliation(account_id, currency, reconciliation_date, id);

CREATE INDEX idx_finance_transaction_account_business_date ON finance_transaction(account_id, currency, occurred_date, occurred_at, id);

CREATE INDEX idx_finance_transaction_account_date ON finance_transaction(account_id, currency, occurred_at, id);

CREATE INDEX idx_finance_transaction_source ON finance_transaction(source_type, source_id);

CREATE INDEX idx_finance_transaction_transfer ON finance_transaction(transfer_group);

CREATE INDEX idx_finance_transaction_type_date ON finance_transaction(transaction_type, occurred_at, id);

CREATE INDEX idx_financial_adjustment_date ON financial_adjustment(adjustment_date);

CREATE INDEX idx_financial_adjustment_order ON financial_adjustment(order_no);

CREATE INDEX idx_fund_application_payment ON customer_fund_order_application(payment_id);

CREATE INDEX idx_fund_source_customer_balance ON customer_fund_source(customer_id,source_kind,currency_code,available_minor,reserved_minor);

CREATE INDEX idx_goods_catalog_lookup ON goods(category_id, status, color, sort_order);

CREATE INDEX idx_goods_category ON goods(category_id);

CREATE INDEX idx_goods_category_parent ON goods_category(parent_id);

CREATE INDEX idx_goods_color_size ON goods(color, size);

CREATE INDEX idx_goods_period_lookup ON goods_period_summary(period, item_name, size, color);

CREATE INDEX idx_goods_sku ON goods(name, size, color);

CREATE INDEX idx_goods_stock_warn ON goods(stock, warn, status) WHERE status = 'active' OR status IS NULL;

CREATE INDEX idx_historical_repair_status ON historical_repair(status,created_at);

CREATE INDEX idx_inventory_date ON inventory_move(move_date);

CREATE INDEX idx_inventory_deleted_at ON inventory_move(deleted_at);

CREATE INDEX idx_inventory_no ON inventory_move(order_no);

CREATE INDEX idx_inventory_status ON inventory_move(status);

CREATE INDEX idx_local_mutation_receipt_generation
  ON local_mutation_receipt(ledger_generation, mutation_revision);

CREATE INDEX idx_mobile_customer_recent_v1 ON sales_order(
  customer_id,money_currency_code,accounting_date DESC,id DESC,order_no,order_date,
  customer,sales_rep,customer_key,sales_rep_key,quantity,order_amount,payable_amount,paid_amount,arrears_amount,status
) WHERE financial_effective=1 AND (deleted_at IS NULL OR deleted_at='');

CREATE INDEX idx_mobile_submission_order ON mobile_order_submission(order_id);

CREATE INDEX idx_money_commission_rollup_customer ON money_commission_rollup(customer_id,currency_code,entitlement_period,status);

CREATE INDEX idx_money_commission_rollup_empty ON money_commission_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_commission_rollup_period ON money_commission_rollup(period,status,customer_id,currency_code);

CREATE INDEX idx_money_event_currency_date ON money_financial_event(currency_code,event_date);

CREATE INDEX idx_money_event_customer_date ON money_financial_event(customer_key,currency_code,event_date);

CREATE INDEX idx_money_event_customer_header ON money_financial_event(currency_code,customer_id,customer_key,event_date,customer,sales_rep,arrears);

CREATE INDEX idx_money_event_customer_id_currency_date ON money_financial_event(customer_id,currency_code,event_date);

CREATE INDEX idx_money_event_date ON money_financial_event(event_date);

CREATE INDEX idx_money_event_rep_date ON money_financial_event(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_event_rep_header ON money_financial_event(currency_code,sales_rep_key,event_date,sales_rep);

CREATE INDEX idx_money_financial_arrears_ref ON money_financial_rollup(currency_code,customer_id,customer_key,event_date,sales_rep_key) WHERE arrears>0;

CREATE INDEX idx_money_financial_customer_month_customer ON money_financial_customer_month_rollup(customer_id,currency_code,event_date);

CREATE INDEX idx_money_financial_customer_month_key ON money_financial_customer_month_rollup(customer_key,currency_code,event_date);

CREATE INDEX idx_money_financial_customer_month_rollup_date ON money_financial_customer_month_rollup(currency_code,event_date);

CREATE INDEX idx_money_financial_customer_month_rollup_empty ON money_financial_customer_month_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_financial_customer_month_rollup_rep ON money_financial_customer_month_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_financial_day_rollup_date ON money_financial_day_rollup(currency_code,event_date);

CREATE INDEX idx_money_financial_day_rollup_empty ON money_financial_day_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_financial_day_rollup_rep ON money_financial_day_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_financial_order_customers ON money_financial_rollup(event_type,currency_code,event_date,sales_rep_key,customer_id);

CREATE INDEX idx_money_financial_rep_customers ON money_financial_rollup(event_type,currency_code,sales_rep_key,customer_id,event_date);

CREATE INDEX idx_money_financial_rep_month_rollup_date ON money_financial_rep_month_rollup(currency_code,event_date);

CREATE INDEX idx_money_financial_rep_month_rollup_empty ON money_financial_rep_month_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_financial_rep_month_rollup_rep ON money_financial_rep_month_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_financial_rollup_currency_date ON money_financial_rollup(currency_code,event_date);

CREATE INDEX idx_money_financial_rollup_customer ON money_financial_rollup(customer_id,currency_code,event_date);

CREATE INDEX idx_money_financial_rollup_customer_key ON money_financial_rollup(customer_key,currency_code,event_date);

CREATE INDEX idx_money_financial_rollup_date ON money_financial_rollup(event_date,currency_code);

CREATE INDEX idx_money_financial_rollup_empty ON money_financial_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_financial_rollup_rep ON money_financial_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_goods_currency_date ON money_goods_event(currency_code,event_date,goods_id);

CREATE INDEX idx_money_goods_date ON money_goods_event(event_date);

CREATE INDEX idx_money_goods_day_rollup_date ON money_goods_day_rollup(currency_code,event_date);

CREATE INDEX idx_money_goods_day_rollup_empty ON money_goods_day_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_goods_day_rollup_rep ON money_goods_day_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_goods_month_rollup_date ON money_goods_month_rollup(currency_code,event_date);

CREATE INDEX idx_money_goods_month_rollup_empty ON money_goods_month_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_goods_month_rollup_rep ON money_goods_month_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_goods_rollup_currency_date ON money_goods_rollup(currency_code,event_date);

CREATE INDEX idx_money_goods_rollup_customer ON money_goods_rollup(customer_key,currency_code,event_date);

CREATE INDEX idx_money_goods_rollup_empty ON money_goods_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_money_goods_rollup_goods ON money_goods_rollup(goods_id,currency_code,event_date);

CREATE INDEX idx_money_goods_rollup_rep ON money_goods_rollup(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_goods_scope_date ON money_goods_event(sales_rep_key,currency_code,event_date);

CREATE INDEX idx_money_goods_source_adjustment ON money_goods_event(source_adjustment_id);

CREATE INDEX idx_money_goods_source_order ON money_goods_event(source_order_id);

CREATE INDEX idx_money_return_event_page ON money_return_event(customer_id,currency_code,ledger_time DESC,ledger_no DESC,sort_order DESC,entry_id DESC);

CREATE INDEX idx_money_return_rollup_customer ON money_return_rollup(customer_id,currency_code);

CREATE INDEX idx_money_return_rollup_empty ON money_return_rollup(event_count) WHERE event_count=0;

CREATE INDEX idx_order_access_v1_arrears ON sales_order(accounting_date,id) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=1 AND arrears_amount>0;

CREATE INDEX idx_order_access_v1_customer ON sales_order(customer_key,order_date,id) WHERE deleted_at IS NULL OR deleted_at='';

CREATE INDEX idx_order_access_v1_customer_financial ON sales_order(customer_key,financial_effective,accounting_date,id) WHERE deleted_at IS NULL OR deleted_at='';

CREATE INDEX idx_order_access_v1_pending ON sales_order(order_date,id) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0;

CREATE INDEX idx_order_access_v1_rep ON sales_order(sales_rep_key,order_date,id) WHERE deleted_at IS NULL OR deleted_at='';

CREATE INDEX idx_order_access_v1_rep_financial ON sales_order(sales_rep_key,financial_effective,accounting_date,id) WHERE deleted_at IS NULL OR deleted_at='';

CREATE INDEX idx_order_access_v1_trash ON sales_order(deleted_at,id) WHERE deleted_at IS NOT NULL AND deleted_at<>'';

CREATE INDEX idx_order_access_v2_allocation_parent ON order_payment_item_allocation(order_id);

CREATE INDEX idx_order_access_v2_item_search ON sales_order_item(order_no,item_name,size,color,quantity,unit_price,amount);

CREATE INDEX idx_order_access_v2_payment_parent ON order_payment(order_id);

CREATE INDEX idx_order_access_v3_pending_search ON sales_order(order_date,id,accounting_date,customer,sales_rep,order_no,status,quantity,order_amount,payable_amount,paid_amount,arrears_amount,customer_key,sales_rep_key,collection_processed,financial_effective,deleted_at) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0;

CREATE INDEX idx_order_accounting_date ON sales_order(accounting_date);

CREATE INDEX idx_order_arrears_cover ON sales_order(financial_effective, arrears_amount, accounting_date, id, quantity, order_amount, payable_amount, paid_amount) WHERE deleted_at IS NULL OR deleted_at = '';

CREATE UNIQUE INDEX idx_order_client_order_id ON sales_order(client_order_id) WHERE client_order_id IS NOT NULL AND client_order_id <> '';

CREATE INDEX idx_order_customer ON sales_order(customer);

CREATE INDEX idx_order_customer_date_range
ON sales_order(customer_key, accounting_date, deleted_at)
WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_order_customer_financial_date ON sales_order(customer, financial_effective, accounting_date);

CREATE INDEX idx_order_customer_id_financial_date ON sales_order(customer_id, financial_effective, accounting_date);

CREATE INDEX idx_order_customer_key_financial_date ON sales_order(customer_key, financial_effective, accounting_date);

CREATE INDEX idx_order_date ON sales_order(order_date);

CREATE INDEX idx_order_deleted_at ON sales_order(deleted_at);

CREATE INDEX idx_order_financial_arrears ON sales_order(financial_effective, arrears_amount, accounting_date);

CREATE INDEX idx_order_financial_cover ON sales_order(financial_effective, accounting_date, id, quantity, order_amount, payable_amount, paid_amount, arrears_amount) WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_order_financial_date ON sales_order(financial_effective, accounting_date);

CREATE INDEX idx_order_financial_effective ON sales_order(financial_effective);

CREATE INDEX idx_order_item_customer_id_page ON sales_order_item(customer_id, financial_effective, accounting_date);

CREATE INDEX idx_order_item_customer_page ON sales_order_item(customer_key, financial_effective, accounting_date);

CREATE INDEX idx_order_item_financial_page ON sales_order_item(financial_effective, accounting_date, order_id, line_index, id);

CREATE INDEX idx_order_item_goods ON sales_order_item(goods_id);

CREATE UNIQUE INDEX idx_order_item_line_id ON sales_order_item(line_id) WHERE line_id IS NOT NULL AND line_id <> '';

CREATE INDEX idx_order_item_order_id ON sales_order_item(order_id, line_index, id);

CREATE INDEX idx_order_item_order_no ON sales_order_item(order_no);

CREATE INDEX idx_order_item_sku ON sales_order_item(item_name, size, color);

CREATE INDEX idx_order_item_stats_cover ON sales_order_item(financial_effective, accounting_date, goods_id, item_name, size, color, quantity, amount);

CREATE INDEX idx_order_mobile_page ON sales_order(order_date DESC, id DESC) WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_order_no ON sales_order(order_no);

CREATE INDEX idx_order_pending_collection ON sales_order(financial_effective, collection_processed, arrears_amount, order_date);

CREATE INDEX idx_order_pricing_history_order ON order_pricing_history(order_id,pricing_revision);

CREATE INDEX idx_order_pricing_operation_order ON order_pricing_operation(order_id,created_at);

CREATE INDEX idx_order_sales_rep ON sales_order(sales_rep);

CREATE INDEX idx_order_sales_rep_financial_date ON sales_order(sales_rep, financial_effective, accounting_date);

CREATE INDEX idx_order_sales_rep_key_financial_date ON sales_order(sales_rep_key, financial_effective, accounting_date);

CREATE INDEX idx_order_status ON sales_order(status);

CREATE INDEX idx_order_suggest_customer ON sales_order(customer COLLATE NOCASE);

CREATE INDEX idx_order_suggest_order_no ON sales_order(order_no COLLATE NOCASE);

CREATE INDEX idx_order_summary_v1_active ON sales_order(financial_effective,accounting_date,id,COALESCE(NULLIF(money_currency_code,''),json_extract(payload_json,'$.currencyCode'),commission_currency_code),quantity,order_amount,payable_amount,paid_amount,
  arrears_amount,return_receivable_reduction,order_date,collection_processed,
  customer_key,sales_rep_key,customer,sales_rep,order_no,status) WHERE deleted_at IS NULL OR deleted_at='';

CREATE INDEX idx_order_summary_v1_trash ON sales_order(deleted_at,id,financial_effective,accounting_date,COALESCE(NULLIF(money_currency_code,''),json_extract(payload_json,'$.currencyCode'),commission_currency_code),quantity,order_amount,payable_amount,paid_amount,
  arrears_amount,return_receivable_reduction,order_date,collection_processed,
  customer_key,sales_rep_key,customer,sales_rep,order_no,status) WHERE deleted_at IS NOT NULL AND deleted_at<>'';

CREATE INDEX idx_order_summary_v3_pending ON sales_order(order_date,id,accounting_date,COALESCE(NULLIF(money_currency_code,''),json_extract(payload_json,'$.currencyCode'),commission_currency_code),quantity,order_amount,payable_amount,paid_amount,
  arrears_amount,return_receivable_reduction,order_date,collection_processed,
  customer_key,sales_rep_key,customer,sales_rep,order_no,status) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0;

CREATE INDEX idx_payment_allocation_order ON order_payment_item_allocation(order_no, order_line_id);

CREATE INDEX idx_payment_allocation_payment ON order_payment_item_allocation(payment_id);

CREATE INDEX idx_payment_commission_event ON order_payment(commission_event_key);

CREATE INDEX idx_payment_customer ON order_payment(customer);

CREATE INDEX idx_payment_customer_id_time ON order_payment(customer_id, pay_time);

CREATE INDEX idx_payment_customer_key_time ON order_payment(customer_key, pay_time);

CREATE INDEX idx_payment_customer_time ON order_payment(customer_key, pay_time DESC) WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_payment_customer_time_active ON order_payment(customer, pay_time, deleted_at);

CREATE INDEX idx_payment_deleted_at ON order_payment(deleted_at);

CREATE INDEX idx_payment_flow_cover ON order_payment(pay_time, order_no, id, customer, sales_rep, amount, cash_amount, return_deduction, commission_deduction, remaining, method, source) WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_payment_order ON order_payment(order_no);

CREATE INDEX idx_payment_order_id_time ON order_payment(order_id,pay_time,id);

CREATE INDEX idx_payment_order_time_active ON order_payment(order_no, pay_time, deleted_at);

CREATE INDEX idx_payment_sales_rep ON order_payment(sales_rep);

CREATE INDEX idx_payment_sales_rep_key_time ON order_payment(sales_rep_key, pay_time);

CREATE INDEX idx_payment_sales_rep_time_active ON order_payment(sales_rep, pay_time, deleted_at);

CREATE INDEX idx_payment_tender_account ON order_payment_tender(finance_account_id);

CREATE INDEX idx_payment_tender_order ON order_payment_tender(order_no, payment_id);

CREATE INDEX idx_payment_tender_payment ON order_payment_tender(payment_id, line_index);

CREATE INDEX idx_payment_time ON order_payment(pay_time);

CREATE INDEX idx_payment_time_active_cover ON order_payment(pay_time, order_no, cash_amount, return_deduction, commission_deduction, customer_commission_rate, sales_commission_rate) WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_price_history_actor ON goods_price_history(actor);

CREATE INDEX idx_price_history_changed ON goods_price_history(changed_at);

CREATE INDEX idx_price_history_source_no ON goods_price_history(source_no);

CREATE INDEX idx_price_history_source_type ON goods_price_history(source_type);

CREATE INDEX idx_query_key_v1_customer_name_key ON customer(id) WHERE COALESCE(name_key, '') <> LOWER(TRIM(COALESCE(name, '')));

CREATE INDEX idx_query_key_v1_customer_sales_rep_key ON customer(id) WHERE COALESCE(sales_rep_key, '') <> LOWER(TRIM(COALESCE(sales_rep, '')));

CREATE INDEX idx_query_key_v1_order_payment_customer_key ON order_payment(id) WHERE COALESCE(customer_key, '') <> LOWER(TRIM(COALESCE(customer, '')));

CREATE INDEX idx_query_key_v1_order_payment_sales_rep_key ON order_payment(id) WHERE COALESCE(sales_rep_key, '') <> LOWER(TRIM(COALESCE(sales_rep, '')));

CREATE INDEX idx_query_key_v1_return_order_customer_key ON return_order(id) WHERE COALESCE(customer_key, '') <> LOWER(TRIM(COALESCE(customer, '')));

CREATE INDEX idx_query_key_v1_return_order_sales_rep_key ON return_order(id) WHERE COALESCE(sales_rep_key, '') <> LOWER(TRIM(COALESCE(sales_rep, '')));

CREATE INDEX idx_query_key_v1_sales_order_customer_key ON sales_order(id) WHERE COALESCE(customer_key, '') <> LOWER(TRIM(COALESCE(customer, '')));

CREATE INDEX idx_query_key_v1_sales_order_item_customer_key ON sales_order_item(id) WHERE COALESCE(customer_key, '') <> LOWER(TRIM(COALESCE(customer, '')));

CREATE INDEX idx_query_key_v1_sales_order_item_sales_rep_key ON sales_order_item(id) WHERE COALESCE(sales_rep_key, '') <> LOWER(TRIM(COALESCE(sales_rep, '')));

CREATE INDEX idx_query_key_v1_sales_order_sales_rep_key ON sales_order(id) WHERE COALESCE(sales_rep_key, '') <> LOWER(TRIM(COALESCE(sales_rep, '')));

CREATE INDEX idx_query_key_v1_sales_representative_name_key ON sales_representative(id) WHERE COALESCE(name_key, '') <> LOWER(TRIM(COALESCE(name, '')));

CREATE INDEX idx_receipt_finance_transaction ON customer_receipt(finance_transaction_id);

CREATE INDEX idx_receipt_original_customer ON customer_receipt(original_customer_id);

CREATE INDEX idx_refund_finance_transaction ON customer_refund(finance_transaction_id);

CREATE INDEX idx_refund_original_customer ON customer_refund(original_customer_id);

CREATE INDEX idx_return_customer ON return_order(customer);

CREATE INDEX idx_return_customer_date ON return_order(customer, return_date);

CREATE INDEX idx_return_customer_id_date ON return_order(customer_id, return_date);

CREATE INDEX idx_return_customer_key_date ON return_order(customer_key, return_date);

CREATE INDEX idx_return_date ON return_order(return_date);

CREATE INDEX idx_return_deleted_at ON return_order(deleted_at);

CREATE INDEX idx_return_item_quantity_track
ON return_order_item(source_order_line_id, quantity, deleted_at)
WHERE deleted_at IS NULL OR deleted_at = '';

CREATE INDEX idx_return_item_return_id ON return_order_item(return_id);

CREATE INDEX idx_return_item_return_no ON return_order_item(return_no);

CREATE INDEX idx_return_item_source_line ON return_order_item(source_order_line_id);

CREATE INDEX idx_return_no ON return_order(return_no);

CREATE INDEX idx_return_sales_rep ON return_order(sales_rep);

CREATE INDEX idx_return_sales_rep_key_date ON return_order(sales_rep_key, return_date);

CREATE INDEX idx_return_source_active ON return_order(source_order_no, deleted_at);

CREATE INDEX idx_return_source_order ON return_order_item(source_order_line_id, goods_id);

CREATE INDEX idx_return_source_order_no ON return_order(source_order_no);

CREATE UNIQUE INDEX idx_role_code_nocase ON role(code COLLATE NOCASE) WHERE code IS NOT NULL AND trim(code) <> '';

CREATE UNIQUE INDEX idx_role_name_nocase ON role(name COLLATE NOCASE) WHERE name IS NOT NULL AND trim(name) <> '';

CREATE INDEX idx_sales_rep_name ON sales_representative(name);

CREATE INDEX idx_sales_rep_name_key ON sales_representative(name_key);

CREATE INDEX idx_sales_rep_period_name ON sales_rep_period_summary(period, sales_rep);

CREATE INDEX idx_sales_rep_salary_period ON sales_rep_salary_history(sales_rep_id,money_currency_code,effective_period);

CREATE INDEX idx_sample_customer_id_date ON sample_record(customer_id, sample_date);

CREATE INDEX idx_sample_date ON sample_record(sample_date);

CREATE INDEX idx_sample_deleted_at ON sample_record(deleted_at);

CREATE INDEX idx_sample_no ON sample_record(sample_no);

CREATE INDEX idx_stock_history_actor ON stock_history(actor);

CREATE INDEX idx_stock_history_changed ON stock_history(changed_at);

CREATE INDEX idx_stock_history_source_no ON stock_history(source_no);

CREATE INDEX idx_stock_history_source_type ON stock_history(source_type);

CREATE TRIGGER money_projection_customer_commission_ledger_delete AFTER DELETE ON customer_commission_ledger BEGIN INSERT INTO money_commission_change(customer_id,currency_code,period,entitlement_period,status,event_type,event_count,base_amount,earned_amount,deduction_amount,wallet_amount,offline_amount,deferred_amount,recovery_amount,balance_delta,recovery_delta) VALUES(OLD.customer_id,OLD.currency_code,OLD.period,CASE WHEN OLD.source_type='historical_repair' AND OLD.event_type='settlement' THEN COALESCE(json_extract(OLD.payload_json,'$.sourcePeriod'),OLD.period) ELSE OLD.period END,OLD.status,OLD.event_type,-1,-1*OLD.base_amount,-1*OLD.earned_amount,-1*OLD.deduction_amount,-1*OLD.wallet_amount,-1*OLD.offline_amount,-1*OLD.deferred_amount,-1*OLD.recovery_amount,-1*OLD.balance_delta,-1*OLD.recovery_delta); END;

CREATE TRIGGER money_projection_customer_commission_ledger_delete_return AFTER DELETE ON customer_commission_ledger BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('commission-return',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_commission_ledger_insert AFTER INSERT ON customer_commission_ledger BEGIN INSERT INTO money_commission_change(customer_id,currency_code,period,entitlement_period,status,event_type,event_count,base_amount,earned_amount,deduction_amount,wallet_amount,offline_amount,deferred_amount,recovery_amount,balance_delta,recovery_delta) VALUES(NEW.customer_id,NEW.currency_code,NEW.period,CASE WHEN NEW.source_type='historical_repair' AND NEW.event_type='settlement' THEN COALESCE(json_extract(NEW.payload_json,'$.sourcePeriod'),NEW.period) ELSE NEW.period END,NEW.status,NEW.event_type,1,1*NEW.base_amount,1*NEW.earned_amount,1*NEW.deduction_amount,1*NEW.wallet_amount,1*NEW.offline_amount,1*NEW.deferred_amount,1*NEW.recovery_amount,1*NEW.balance_delta,1*NEW.recovery_delta); END;

CREATE TRIGGER money_projection_customer_commission_ledger_insert_return AFTER INSERT ON customer_commission_ledger BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('commission-return',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_commission_ledger_update AFTER UPDATE ON customer_commission_ledger BEGIN INSERT INTO money_commission_change(customer_id,currency_code,period,entitlement_period,status,event_type,event_count,base_amount,earned_amount,deduction_amount,wallet_amount,offline_amount,deferred_amount,recovery_amount,balance_delta,recovery_delta) VALUES(OLD.customer_id,OLD.currency_code,OLD.period,CASE WHEN OLD.source_type='historical_repair' AND OLD.event_type='settlement' THEN COALESCE(json_extract(OLD.payload_json,'$.sourcePeriod'),OLD.period) ELSE OLD.period END,OLD.status,OLD.event_type,-1,-1*OLD.base_amount,-1*OLD.earned_amount,-1*OLD.deduction_amount,-1*OLD.wallet_amount,-1*OLD.offline_amount,-1*OLD.deferred_amount,-1*OLD.recovery_amount,-1*OLD.balance_delta,-1*OLD.recovery_delta);INSERT INTO money_commission_change(customer_id,currency_code,period,entitlement_period,status,event_type,event_count,base_amount,earned_amount,deduction_amount,wallet_amount,offline_amount,deferred_amount,recovery_amount,balance_delta,recovery_delta) VALUES(NEW.customer_id,NEW.currency_code,NEW.period,CASE WHEN NEW.source_type='historical_repair' AND NEW.event_type='settlement' THEN COALESCE(json_extract(NEW.payload_json,'$.sourcePeriod'),NEW.period) ELSE NEW.period END,NEW.status,NEW.event_type,1,1*NEW.base_amount,1*NEW.earned_amount,1*NEW.deduction_amount,1*NEW.wallet_amount,1*NEW.offline_amount,1*NEW.deferred_amount,1*NEW.recovery_amount,1*NEW.balance_delta,1*NEW.recovery_delta); END;

CREATE TRIGGER money_projection_customer_commission_ledger_update_return AFTER UPDATE ON customer_commission_ledger BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('commission-return',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('commission-return',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_correction_delete AFTER DELETE ON customer_fund_correction BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-correction',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_correction_insert AFTER INSERT ON customer_fund_correction BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-correction',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_correction_update AFTER UPDATE ON customer_fund_correction BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-correction',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-correction',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_merge_transfer_delete_return AFTER DELETE ON customer_fund_merge_transfer BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-merge',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_merge_transfer_insert_return AFTER INSERT ON customer_fund_merge_transfer BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-merge',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_merge_transfer_update_return AFTER UPDATE ON customer_fund_merge_transfer BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-merge',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-merge',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_order_application_delete AFTER DELETE ON customer_fund_order_application BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',OLD.payment_id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_order_application_insert AFTER INSERT ON customer_fund_order_application BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',NEW.payment_id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_order_application_update AFTER UPDATE ON customer_fund_order_application BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',OLD.payment_id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',NEW.payment_id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_recovery_offset_delete_return AFTER DELETE ON customer_fund_recovery_offset BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-offset',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_recovery_offset_insert_return AFTER INSERT ON customer_fund_recovery_offset BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-offset',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_recovery_offset_update_return AFTER UPDATE ON customer_fund_recovery_offset BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-offset',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('fund-offset',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_fund_source_delete_balance AFTER DELETE ON customer_fund_source WHEN (SELECT built_version=7 FROM money_projection_control WHERE id=1) BEGIN INSERT INTO money_fund_balance(customer_id,currency_code,source_kind,source_count,available_minor,reserved_minor)
        VALUES(OLD.customer_id,OLD.currency_code,OLD.source_kind,-1,-1*OLD.available_minor,-1*OLD.reserved_minor)
        ON CONFLICT(customer_id,currency_code,source_kind) DO UPDATE SET source_count=source_count+excluded.source_count,
          available_minor=money_raw_add(available_minor,excluded.available_minor),reserved_minor=money_raw_add(reserved_minor,excluded.reserved_minor);DELETE FROM money_fund_balance WHERE customer_id=OLD.customer_id AND currency_code=OLD.currency_code AND source_kind=OLD.source_kind AND source_count=0; END;

CREATE TRIGGER money_projection_customer_fund_source_insert_balance AFTER INSERT ON customer_fund_source WHEN (SELECT built_version=7 FROM money_projection_control WHERE id=1) BEGIN INSERT INTO money_fund_balance(customer_id,currency_code,source_kind,source_count,available_minor,reserved_minor)
        VALUES(NEW.customer_id,NEW.currency_code,NEW.source_kind,1,1*NEW.available_minor,1*NEW.reserved_minor)
        ON CONFLICT(customer_id,currency_code,source_kind) DO UPDATE SET source_count=source_count+excluded.source_count,
          available_minor=money_raw_add(available_minor,excluded.available_minor),reserved_minor=money_raw_add(reserved_minor,excluded.reserved_minor);DELETE FROM money_fund_balance WHERE customer_id=NEW.customer_id AND currency_code=NEW.currency_code AND source_kind=NEW.source_kind AND source_count=0; END;

CREATE TRIGGER money_projection_customer_fund_source_update_balance AFTER UPDATE ON customer_fund_source WHEN (SELECT built_version=7 FROM money_projection_control WHERE id=1) BEGIN INSERT INTO money_fund_balance(customer_id,currency_code,source_kind,source_count,available_minor,reserved_minor)
        VALUES(OLD.customer_id,OLD.currency_code,OLD.source_kind,-1,-1*OLD.available_minor,-1*OLD.reserved_minor)
        ON CONFLICT(customer_id,currency_code,source_kind) DO UPDATE SET source_count=source_count+excluded.source_count,
          available_minor=money_raw_add(available_minor,excluded.available_minor),reserved_minor=money_raw_add(reserved_minor,excluded.reserved_minor);INSERT INTO money_fund_balance(customer_id,currency_code,source_kind,source_count,available_minor,reserved_minor)
        VALUES(NEW.customer_id,NEW.currency_code,NEW.source_kind,1,1*NEW.available_minor,1*NEW.reserved_minor)
        ON CONFLICT(customer_id,currency_code,source_kind) DO UPDATE SET source_count=source_count+excluded.source_count,
          available_minor=money_raw_add(available_minor,excluded.available_minor),reserved_minor=money_raw_add(reserved_minor,excluded.reserved_minor);DELETE FROM money_fund_balance WHERE customer_id=OLD.customer_id AND currency_code=OLD.currency_code AND source_kind=OLD.source_kind AND source_count=0;DELETE FROM money_fund_balance WHERE customer_id=NEW.customer_id AND currency_code=NEW.currency_code AND source_kind=NEW.source_kind AND source_count=0; END;

CREATE TRIGGER money_projection_customer_receipt_delete AFTER DELETE ON customer_receipt BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('receipt',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_receipt_insert AFTER INSERT ON customer_receipt BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('receipt',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_receipt_update AFTER UPDATE ON customer_receipt BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('receipt',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('receipt',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_refund_delete AFTER DELETE ON customer_refund BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('refund',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_refund_insert AFTER INSERT ON customer_refund BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('refund',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_refund_update AFTER UPDATE ON customer_refund BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('refund',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('refund',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_customer_update_identity AFTER UPDATE ON customer WHEN OLD.id IS NOT NEW.id OR OLD.name IS NOT NEW.name OR OLD.name_key IS NOT NEW.name_key OR OLD.sales_rep IS NOT NEW.sales_rep BEGIN INSERT INTO money_projection_dirty(kind,source_id) SELECT 'receipt',r.id FROM customer_receipt r WHERE r.original_customer_id IN (OLD.id,NEW.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'refund',r.id FROM customer_refund r WHERE r.original_customer_id IN (OLD.id,NEW.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'fund-correction',r.id FROM customer_fund_correction r WHERE r.original_customer_id IN (OLD.id,NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_finance_transaction_delete AFTER DELETE ON finance_transaction BEGIN INSERT INTO money_projection_dirty(kind,source_id) SELECT 'receipt',r.id FROM customer_receipt r WHERE r.finance_transaction_id=OLD.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'refund',r.id FROM customer_refund r WHERE r.finance_transaction_id=OLD.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'fund-correction',r.id FROM customer_fund_correction r WHERE r.finance_transaction_id=OLD.id ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_finance_transaction_insert AFTER INSERT ON finance_transaction BEGIN INSERT INTO money_projection_dirty(kind,source_id) SELECT 'receipt',r.id FROM customer_receipt r WHERE r.finance_transaction_id=NEW.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'refund',r.id FROM customer_refund r WHERE r.finance_transaction_id=NEW.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'fund-correction',r.id FROM customer_fund_correction r WHERE r.finance_transaction_id=NEW.id ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_finance_transaction_update AFTER UPDATE ON finance_transaction BEGIN INSERT INTO money_projection_dirty(kind,source_id) SELECT 'receipt',r.id FROM customer_receipt r WHERE r.finance_transaction_id=OLD.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'refund',r.id FROM customer_refund r WHERE r.finance_transaction_id=OLD.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'fund-correction',r.id FROM customer_fund_correction r WHERE r.finance_transaction_id=OLD.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'receipt',r.id FROM customer_receipt r WHERE r.finance_transaction_id=NEW.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'refund',r.id FROM customer_refund r WHERE r.finance_transaction_id=NEW.id ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'fund-correction',r.id FROM customer_fund_correction r WHERE r.finance_transaction_id=NEW.id ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_financial_adjustment_delete AFTER DELETE ON financial_adjustment BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('adjustment',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_financial_adjustment_insert AFTER INSERT ON financial_adjustment BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('adjustment',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_financial_adjustment_update AFTER UPDATE ON financial_adjustment BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('adjustment',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('adjustment',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_money_financial_event_delete_external AFTER DELETE ON money_financial_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_financial_event_insert_external AFTER INSERT ON money_financial_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_financial_event_update_external AFTER UPDATE ON money_financial_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_goods_event_delete_external AFTER DELETE ON money_goods_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_goods_event_insert_external AFTER INSERT ON money_goods_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_goods_event_update_external AFTER UPDATE ON money_goods_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_return_event_delete_external AFTER DELETE ON money_return_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_return_event_insert_external AFTER INSERT ON money_return_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_money_return_event_update_external AFTER UPDATE ON money_return_event WHEN (SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1) BEGIN UPDATE money_projection_control SET built_version=0 WHERE id=1; END;

CREATE TRIGGER money_projection_order_payment_delete AFTER DELETE ON order_payment BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_order_payment_insert AFTER INSERT ON order_payment BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_order_payment_update AFTER UPDATE ON order_payment BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('payment',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_return_order_delete AFTER DELETE ON return_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('return',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_return_order_insert AFTER INSERT ON return_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('return',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_return_order_update AFTER UPDATE ON return_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('return',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('return',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_delete AFTER DELETE ON sales_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_delete_dependencies AFTER DELETE ON sales_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_dependencies',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'return',r.id FROM return_order r WHERE r.source_order_no=OLD.order_no ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'adjustment',a.id FROM financial_adjustment a WHERE a.order_no=OLD.order_no ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_insert AFTER INSERT ON sales_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_insert_dependencies AFTER INSERT ON sales_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_dependencies',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'return',r.id FROM return_order r WHERE r.source_order_no=NEW.order_no ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'adjustment',a.id FROM financial_adjustment a WHERE a.order_no=NEW.order_no ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_item_delete AFTER DELETE ON sales_order_item BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_goods',OLD.order_id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_item_insert AFTER INSERT ON sales_order_item BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_goods',NEW.order_id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_item_update AFTER UPDATE ON sales_order_item BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_goods',OLD.order_id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_goods',NEW.order_id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_update AFTER UPDATE ON sales_order BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('order',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_update_active_goods AFTER UPDATE ON sales_order WHEN OLD.deleted_at IS NOT NEW.deleted_at BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_goods',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_goods',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING; END;

CREATE TRIGGER money_projection_sales_order_update_dependencies AFTER UPDATE ON sales_order WHEN OLD.order_no IS NOT NEW.order_no OR OLD.accounting_date IS NOT NEW.accounting_date OR OLD.financial_effective IS NOT NEW.financial_effective OR OLD.customer_id IS NOT NEW.customer_id OR OLD.customer_key IS NOT NEW.customer_key OR OLD.sales_rep_key IS NOT NEW.sales_rep_key OR OLD.quantity IS NOT NEW.quantity OR COALESCE(NULLIF(OLD.money_currency_code,''),NULLIF(json_extract(OLD.payload_json,'$.currencyCode'),''),json_extract(OLD.payload_json,'$.commissionCurrencyCode')) IS NOT COALESCE(NULLIF(NEW.money_currency_code,''),NULLIF(json_extract(NEW.payload_json,'$.currencyCode'),''),json_extract(NEW.payload_json,'$.commissionCurrencyCode')) OR json_extract(OLD.payload_json,'$.moneyMigrationSourceVersion') IS NOT json_extract(NEW.payload_json,'$.moneyMigrationSourceVersion') BEGIN INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_dependencies',OLD.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'return',r.id FROM return_order r WHERE r.source_order_no=OLD.order_no ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'adjustment',a.id FROM financial_adjustment a WHERE a.order_no=OLD.order_no ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) VALUES('order_dependencies',NEW.id) ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'return',r.id FROM return_order r WHERE r.source_order_no=NEW.order_no ON CONFLICT(kind,source_id) DO NOTHING;INSERT INTO money_projection_dirty(kind,source_id) SELECT 'adjustment',a.id FROM financial_adjustment a WHERE a.order_no=NEW.order_no ON CONFLICT(kind,source_id) DO NOTHING; END;
