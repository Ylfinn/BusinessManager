const { sqlMoneyContract, MONEY_V2_TARGET } = require("../shared/money-contract");
const registry = require("../shared/money-fields.json");
const { CUSTOMER_FUNDS_SOURCE_SCHEMA_SQL } = require("./customer-funds-sources");
const { CUSTOMER_FUNDS_DOCUMENT_SCHEMA_SQL } = require("./customer-funds");

// Called only while building a reviewed migration candidate, never by a hot
// read/query path. The final activation workflow owns backup and replacement.
function prepareMoneyV2Schema(db, rows, {schemaVersion = MONEY_V2_TARGET.databaseSchemaVersion} = {}) {
  if(![18,19].includes(schemaVersion)) throw new Error('不支持的金额 V2 结构版本。');
  if(schemaVersion>=19) require('./order-pricing').prepareOrderPricingSchema(db, rows);
  require("./history-money").ensureHistoryMoneySchema(db, rows);
  for (const table of Object.keys(registry.sql)) {
    sqlMoneyContract(table);
    const columns = new Set(rows(db, `PRAGMA table_info(${table})`).map(row => row.name));
    if (!columns.size) throw new Error(`金额迁移缺少关系表 ${table}。`);
    if (!columns.has("money_currency_code")) db.run(`ALTER TABLE ${table} ADD COLUMN money_currency_code TEXT`);
    if (!columns.has("amount_format_version")) db.run(`ALTER TABLE ${table} ADD COLUMN amount_format_version INTEGER NOT NULL DEFAULT 2`);
  }
  for (const [table, field] of [["order_payment", "prepayment_deduction"], ["financial_adjustment", "prepayment_deduction"],
    ["order_payment", "return_source_deduction"], ["order_payment", "return_untracked_deduction"],
    ["sales_order", "return_receivable_reduction"], ["return_order", "receivable_reduction"]]) {
    if (!rows(db, `PRAGMA table_info(${table})`).some(row => row.name === field)) db.run(`ALTER TABLE ${table} ADD COLUMN ${field} INTEGER NOT NULL DEFAULT 0`);
  }
  db.run(require('./order-summary-access').INDEX_SQL);
  db.run(require('./mobile-customer-access').INDEX_SQL);
  db.run(require('./ai-query-access').INDEX_SQL);
  db.run(CUSTOMER_FUNDS_SOURCE_SCHEMA_SQL);
  db.run(require('./money-maintenance').SCHEMA_SQL);
  db.run(CUSTOMER_FUNDS_DOCUMENT_SCHEMA_SQL);
  db.run(require('./customer-funds-merge').SCHEMA_SQL);
  if(!rows(db,'PRAGMA table_info(customer_refund)').some(row=>row.name==='recovery_offset_minor')) {
    db.run('ALTER TABLE customer_refund ADD COLUMN recovery_offset_minor INTEGER NOT NULL DEFAULT 0');
  }
  if(!rows(db,'PRAGMA table_info(customer_fund_opening)').some(row=>row.name==='proposal_json')) {
    db.run("ALTER TABLE customer_fund_opening ADD COLUMN proposal_json TEXT NOT NULL DEFAULT '{}'");
  }
  if(!rows(db,'PRAGMA table_info(commission_return_state)').some(row=>row.name==='payment_targets_json')) {
    db.run("ALTER TABLE commission_return_state ADD COLUMN payment_targets_json TEXT NOT NULL DEFAULT '{}'");
  }
  require("./money-projection").ensureMoneyProjectionSchema(db,rows);
  db.run(require("./currency-profiles").CURRENCY_PROFILE_SCHEMA_SQL);
  const salaryUnique=rows(db,'PRAGMA index_list(sales_rep_salary_history)').filter(row=>row.unique)
    .map(index=>rows(db,`PRAGMA index_info("${String(index.name).replaceAll('"','""')}")`).sort((a,b)=>a.seqno-b.seqno).map(row=>row.name).join(','));
  if(!salaryUnique.includes('sales_rep_id,effective_period,money_currency_code')) {
    const sequence=rows(db,"SELECT seq FROM sqlite_sequence WHERE name='sales_rep_salary_history'")[0]?.seq || 0;
    const original=rows(db,"SELECT sql FROM sqlite_master WHERE type='table' AND name='sales_rep_salary_history'")[0].sql;
    const changed=original.replace(/UNIQUE\s*\(\s*sales_rep_id\s*,\s*effective_period\s*\)/i,'UNIQUE(sales_rep_id,effective_period,money_currency_code)');
    if(changed===original) throw new Error('底薪历史唯一约束与预期不一致，不能猜测迁移。');
    db.run(changed.replace(/sales_rep_salary_history/,'salary_history_v2_candidate'));
    const columns=rows(db,'PRAGMA table_info(sales_rep_salary_history)').map(row=>'"'+row.name.replaceAll('"','""')+'"').join(',');
    db.run(`INSERT INTO salary_history_v2_candidate(${columns}) SELECT ${columns} FROM sales_rep_salary_history`);
    db.run('DROP TABLE sales_rep_salary_history');
    db.run('ALTER TABLE salary_history_v2_candidate RENAME TO sales_rep_salary_history');
    // Deleted IDs are still occupied. Rebuilding a table must not reset its
    // AUTOINCREMENT high-water mark to the largest surviving row.
    db.run("UPDATE sqlite_sequence SET seq=MAX(seq,$seq) WHERE name='sales_rep_salary_history'",{$seq:sequence});
    if (!rows(db,"SELECT 1 FROM sqlite_sequence WHERE name='sales_rep_salary_history'").length) {
      db.run("INSERT INTO sqlite_sequence(name,seq) VALUES('sales_rep_salary_history',$seq)",{$seq:sequence});
    }
    db.run('CREATE INDEX idx_sales_rep_salary_period ON sales_rep_salary_history(sales_rep_id,money_currency_code,effective_period)');
  }
  if (!rows(db,"PRAGMA table_info(commission_rule_assignment)").some(row=>row.name==='money_currency_code')) {
    db.run("ALTER TABLE commission_rule_assignment ADD COLUMN money_currency_code TEXT");
  }
  db.run("UPDATE commission_rule_assignment SET money_currency_code=(SELECT currency_code FROM commission_rule_version v WHERE v.id=rule_version_id)");
  db.run(`DROP INDEX IF EXISTS idx_commission_assignment_company_from;
    DROP INDEX IF EXISTS idx_commission_assignment_customer_from;
    DROP INDEX IF EXISTS idx_commission_assignment_group_from;
    CREATE UNIQUE INDEX idx_commission_assignment_company_from ON commission_rule_assignment(money_currency_code,effective_from) WHERE scope_type='company' AND (effective_to IS NULL OR effective_to<>effective_from);
    CREATE UNIQUE INDEX idx_commission_assignment_customer_from ON commission_rule_assignment(customer_id,money_currency_code,effective_from) WHERE scope_type='customer' AND (effective_to IS NULL OR effective_to<>effective_from);
    CREATE UNIQUE INDEX idx_commission_assignment_group_from ON commission_rule_assignment(group_id,money_currency_code,effective_from) WHERE scope_type='group' AND (effective_to IS NULL OR effective_to<>effective_from);`);
  return schemaVersion;
}

function completeMoneyV2DerivedMetadata(db,rows) {
  db.run("UPDATE commission_rule_assignment SET money_currency_code=(SELECT currency_code FROM commission_rule_version v WHERE v.id=rule_version_id)");
  if(rows) for(const row of rows(db,'SELECT payload_json FROM goods')) require('./currency-profiles').saveGoodsCurrencyPrice(db,JSON.parse(row.payload_json));
}
module.exports = { prepareMoneyV2Schema, completeMoneyV2DerivedMetadata };
