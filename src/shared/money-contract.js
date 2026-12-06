const registry = require("./money-fields.json");
const { moneyContext, checkedMinor, minorToDecimal } = require("./money");
const MONEY_V2_LEGACY_TARGET = Object.freeze({ databaseSchemaVersion: 18, backupSchemaVersion: 9, snapshotVersion: 3,
  amountFormatVersion: 2, minimumMoneyReaderVersion: 2 });
const MONEY_V2_TARGET = Object.freeze({ databaseSchemaVersion: 19, backupSchemaVersion: 10, snapshotVersion: 4,
  amountFormatVersion: 2, minimumMoneyReaderVersion: 2 });

// Each table has an explicit currency owner. Adding a monetary table requires
// updating this map; a matching field name is never sufficient evidence.
const TABLE_OWNERS = Object.freeze({
  sales_representative: "salary-version", sales_rep_salary_history: "salary-version",
  customer: "compatibility-account", customer_return_account: "self",
  customer_commission_settlement: "settlement", commission_rule_tier: "rule-version",
  commission_rule_version: "self", commission_rule_component: "rule-version",
  customer_commission_ledger: "self", customer_commission_account: "self",
  customer_commission_payable: "self", customer_commission_payable_item: "payable",
  customer_commission_adjustment: "self", goods: "price-version",
  sales_order: "self", sales_order_item: "order", order_payment: "order",
  order_payment_item_allocation: "payment", order_payment_tender: "payment",
  return_order: "source-order", return_order_item: "return",
  financial_adjustment: "source-document", daily_financial_summary: "self",
  customer_period_summary: "self", sales_rep_period_summary: "self",
  goods_period_summary: "self", customer_arrears_summary: "self",
  sample_record_item: "sample", inventory_move_item: "inventory-document",
  goods_price_history: "price-version", finance_account: "self",
  finance_transaction: "finance-account", finance_transaction_allocation: "finance-account",
  finance_reconciliation: "finance-account", finance_period_account_snapshot: "finance-account",
  commission_return_state: "source-order", commission_allocation_correction: "source-order"
});

const RAW_CALCULATION_FIELDS = Object.freeze({
  order_payment_item_allocation: Object.freeze(["commission_amount"]),
  customer_period_summary: Object.freeze(["payment_commission", "return_commission"]),
  sales_rep_period_summary: Object.freeze(["payment_commission", "return_commission"])
});
function isRawCalculationField(table, field) {
  return RAW_CALCULATION_FIELDS[table]?.includes(field) === true;
}
function contractError(message) {
  return Object.assign(new Error(message), { code: "MONEY_CONTRACT_INVALID", status: 409 });
}
function sqlMoneyContract(table) {
  if (!Object.hasOwn(TABLE_OWNERS, table) || !Object.hasOwn(registry.sql, table)) {
    throw contractError(`金额字段表 ${table} 尚未声明币种和存储契约。`);
  }
  return Object.freeze(registry.sql[table].map(field => Object.freeze({
    field, currencyOwner: TABLE_OWNERS[table],
    representation: isRawCalculationField(table, field) ? "exact-ratio" : "minor-integer",
    inputPurpose: table.startsWith("finance_") ? "cash" : "business",
    // Importing a posted amount never reapplies today's business rounding.
    migrationPurpose: "storage"
  })));
}

function encodeSqlMoneyRow(table, row, context) {
  if (context?.amountFormatVersion !== 2 || context?.amountEncoding !== "minor-integer") {
    throw contractError("输出金额缺少可信的最小单位格式上下文。");
  }
  const currency = moneyContext(context.currencyCode).currencyCode;
  for (const field of ["currency", "currency_code", "money_currency_code", "currencyCode", "commission_currency_code"]) {
    if (row[field] === undefined || row[field] === null || row[field] === "") continue;
    let declared;
    try { declared = moneyContext(row[field]).currencyCode; }
    catch { throw contractError(`${table}.${field} 的币种证据无效。`); }
    if (declared !== currency) throw contractError(`${table}.${field} 与可信金额币种冲突，不能重新解释原金额。`);
  }
  for (const field of ["amount_format_version", "amountFormatVersion"]) {
    if (row[field] !== undefined && row[field] !== 2) throw contractError(`${table}.${field} 与可信金额格式冲突。`);
  }
  const result = { ...row };
  for (const { field, representation } of sqlMoneyContract(table)) {
    if (row[field] === undefined || row[field] === null) continue;
    if (representation === "exact-ratio") {
      const { parseRatio, serializeRatio } = require("./exact-ratio");
      let value;
      try { value = typeof row[field] === "number" && Number.isSafeInteger(row[field])
        ? { encoding: "exact-ratio", numerator: String(row[field]), denominator: "1" }
        : typeof row[field] === "string" ? JSON.parse(row[field]) : row[field]; }
      catch { throw contractError(`${table}.${field} 原始计算值不是有效 JSON。`); }
      result[field] = serializeRatio(parseRatio(value));
      continue;
    }
    result[field] = minorToDecimal(checkedMinor(row[field], `${table}.${field}`), currency);
  }
  return { ...result, currencyCode: currency, amountFormatVersion: 2, amountEncoding: "decimal" };
}

function describeMoneyContracts() {
  return Object.entries(registry.sql).flatMap(([table]) => sqlMoneyContract(table).map(field => ({ table, ...field })));
}

// Validate the catalog when loaded, not after an unknown field was written.
describeMoneyContracts();

module.exports = { MONEY_V2_TARGET, MONEY_V2_LEGACY_TARGET, TABLE_OWNERS, RAW_CALCULATION_FIELDS, isRawCalculationField, sqlMoneyContract,
  encodeSqlMoneyRow, describeMoneyContracts };
