const { sql: moneyFields } = require("../shared/money-fields.json");
const { isRawCalculationField } = require("../shared/money-contract");

// These are unposted proportional results, not posted money. Preserve the
// historical REAL value through a backup round trip without re-rounding it.
const INTEGER_QUANTITIES = new Set(["quantity", "stock", "warn", "stock_warn", "before_stock", "change_qty", "after_stock", "goods_qty", "returns_qty"]);

function validateBackupNumericRow(table, record, columns) {
  if (table === "historical_repair" && record.source_amount_format_version !== undefined && ![0,1].includes(record.source_amount_format_version)) throw new Error("historical_repair 的来源金额格式与旧备份冲突。");
  const amounts = new Set(moneyFields[table] || []);
  for (const column of columns) {
    const key = column.name, value = record[key];
    if (value === undefined) continue; // An older schema may rely on a default.
    const type = String(column.type || "").toUpperCase();
    const raw = isRawCalculationField(table, key);
    const integer = !raw && (/INT/.test(type) || amounts.has(key) || INTEGER_QUANTITIES.has(key)
      || (table === "customer_return_account_state" && key === "legacy_balance"));
    const numeric = integer || raw || /REAL|FLOAT|DOUBLE|NUMERIC/.test(type);
    if (value === null) {
      if (numeric && column.notnull) throw new Error(`${table}.${key} 不能为空。`);
      continue;
    }
    if (numeric && (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER
      || (integer && !Number.isSafeInteger(value)))) throw new Error(`${table}.${key} 的数值类型、精度或范围无效。`);
  }
}

module.exports = { validateBackupNumericRow };
