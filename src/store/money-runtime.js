const { moneyFormatVersion } = require("./money-format");
const { withMoneyScope } = require("../shared/money-scope");
const { moneyContext, decimalToMinor, parseMoneyAmount } = require("../shared/money");
const { goodsSizeIdentityValue } = require("../shared/goods-size");

const decoded = new WeakSet();
const INPUT_AMOUNTS = new Set(["price", "originalPrice", "basePrice", "listPrice", "unitPrice", "amount", "baseSalary",
  "orderAmount", "payableAmount", "paidAmount", "arrearsAmount", "cashAmount", "actualAmount", "actualPaidAmount",
  "returnDeduction", "commissionDeduction", "prepaymentDeduction", "returnBalance", "commissionBalance", "commissionRecoveryBalance",
  "openingBalance", "actualBalance", "targetAmount", "feeAmount", "minAmount", "maxAmount", "bonusAmount", "thresholdAmount", "threshold",
  "manualUnitPrice", "currentUnitPrice", "deductionAmount", "grossAmount", "receivedAmount", "remaining",
  "baseAmount","previousBase","nextBase","currentAmount","remainingReceivable","confirmedTotal","confirmedUnitPrice","recoveryOffset"]);
const READ_ONLY_INPUT = new Set(["paymentRecords", "commissionRuleSnapshot", "commissionRuleContext", "commissionReturnContext",
  "commissionCalculation", "allocations", "before", "after", "auditLog", "salaryHistory"]);

function failure(code, message) { throw Object.assign(new Error(message), { code, status: 409 }); }
function storedCurrency(row) {
  let payload;
  try { payload = row?.payload_json ? JSON.parse(row.payload_json) : {}; }
  catch { failure("MONEY_CURRENCY_CONFLICT", "单据金额快照损坏，不能推测币种。"); }
  const codes = [row?.money_currency_code, row?.commission_currency_code, row?.currency,
    payload?.currencyCode, payload?.commissionCurrencyCode].filter(Boolean).map(code => moneyContext(code).currencyCode);
  if (new Set(codes).size !== 1) failure("MONEY_CURRENCY_CONFLICT", "原单或账户的币种证据缺失或冲突。");
  return codes[0];
}

function isFixedGoodsPriceAdjustment(action, payload = {}) {
  return action === "desktop-goods-batch-update" && String(payload.field || "").trim() === "price"
    && String(payload.adjustment?.priceMode || "").trim() === "amount";
}

function databaseMoneyContext(db, scalar, rows, action, payload = {}) {
  const version = moneyFormatVersion(db, scalar);
  if (version === 1) return { amountFormatVersion: 1 };
  let owner;
  const orderNo = payload.orderNo || payload.sourceOrderNo;
  if (orderNo && action!=='desktop-order-create' && /order|payment|return/.test(action)) {
    owner = rows(db, "SELECT * FROM sales_order WHERE order_no=$no", { $no: String(orderNo) })[0];
    if (!owner) failure("MONEY_DOCUMENT_MISSING", "原订单不存在，不能确定交易币种。");
  } else if (/return/.test(action) && payload.id) {
    owner = rows(db, "SELECT * FROM return_order WHERE id=$id", { $id: payload.id })[0];
  } else if (/order/.test(action) && payload.id) {
    owner = rows(db, "SELECT * FROM sales_order WHERE id=$id", { $id: payload.id })[0];
  } else if(action.startsWith('desktop-sample-') && (payload.id || payload.sampleNo)) {
    owner=payload.id ? rows(db,'SELECT * FROM sample_record WHERE id=$id',{$id:payload.id})[0]
      : rows(db,'SELECT * FROM sample_record WHERE sample_no=$no',{$no:String(payload.sampleNo).trim()})[0];
  } else if(action.startsWith('desktop-inventory-') && payload.id) {
    owner=rows(db,'SELECT * FROM inventory_move WHERE id=$id',{$id:payload.id})[0];
  } else if (action === 'desktop-goods-save' && payload.id && !payload.confirmCurrencyConfiguration) {
    owner = rows(db,'SELECT * FROM goods WHERE id=$id',{$id:payload.id})[0];
  } else if (action === 'desktop-sales-rep-save' && payload.id && !payload.confirmCurrencyConfiguration) {
    owner = rows(db,'SELECT * FROM sales_representative WHERE id=$id',{$id:payload.id})[0];
  }
  const accountId = payload.accountId || payload.financeAccountId || payload.fromAccountId
    || (action === "desktop-finance-account-save" ? payload.id : null);
  if (!owner && accountId && action.includes("finance")) {
    owner = rows(db, "SELECT * FROM finance_account WHERE id=$id", { $id: accountId })[0];
    if (!owner) failure("MONEY_ACCOUNT_MISSING", "资金账户不存在，不能确定交易币种。");
  }
  const company = scalar(db, "SELECT value FROM system_config WHERE code='currency_code' LIMIT 1", {}, "");
  let ruleCurrency;
  if(['desktop-commission-rule-save','desktop-commission-rule-simulate'].includes(action)) {
    ruleCurrency=payload.rule?.currencyCode || payload.currencyCode;
    if(!ruleCurrency && payload.versionId) ruleCurrency=rows(db,'SELECT currency_code FROM commission_rule_version WHERE id=$id',{$id:payload.versionId})[0]?.currency_code;
  }
  // A manual commission adjustment owns the explicitly selected currency.
  // This action has no source order/account whose currency could supply it.
  // Keep this override action-scoped so request fields cannot relabel history.
  if(action==='desktop-commission-adjustment-save') ruleCurrency=payload.currencyCode || company;
  // Fixed catalog adjustments own one selected currency; target SKU currencies
  // are checked by the batch action before any catalog price is changed.
  if (isFixedGoodsPriceAdjustment(action, payload)) ruleCurrency = payload.currencyCode || company;
  const currencyCode = action.includes("customer-funds") ? "NGN" : owner ? storedCurrency(owner) : moneyContext(ruleCurrency || (action === "desktop-finance-account-save" && payload.currency ? payload.currency : company)).currencyCode;
  return Object.freeze({ amountFormatVersion: 2, currencyCode, purpose: action.includes("finance") ? "cash" : "business",
    businessTimeZone: scalar(db, "SELECT value FROM app_meta WHERE key='commission_business_time_zone'", {}, "Africa/Lagos") });
}

function decodeMoneyActionPayload(action, payload, context, fieldCurrency) {
  if (context.amountFormatVersion !== 2 || decoded.has(payload)) return payload;
  if (payload.amountFormatVersion !== undefined && payload.amountFormatVersion !== 2) failure("MONEY_PROTOCOL_VERSION", "金额协议已升级，请刷新页面后再提交。");
  const convert = (record, path = "payload") => {
    if (Array.isArray(record)) return record.map((entry, index) => convert(entry, `${path}[${index}]`));
    if (!record || typeof record !== "object") return record;
    const result = {};
    for (const [key, value] of Object.entries(record)) {
      if (READ_ONLY_INPUT.has(key)) { result[key] = value; continue; }
      const priceAdjustment = key === "value" && path === "payload.adjustment" && isFixedGoodsPriceAdjustment(action, payload);
      if ((INPUT_AMOUNTS.has(key) || priceAdjustment) && value !== undefined && value !== null && value !== "") {
        const currency = priceAdjustment ? moneyContext(payload.currencyCode || context.currencyCode).currencyCode
          : fieldCurrency?.(key, record, path) || context.currencyCode;
        const cash = context.purpose === "cash" || /paymentTenders|paymentSplits|financeAllocations/.test(path);
        result[key] = cash ? parseMoneyAmount(value, currency, "cash", { allowNegative: true })
          : decimalToMinor(value, currency, { posting: false });
      } else result[key] = convert(value, `${path}.${key}`);
    }
    return result;
  };
  const result = convert(payload);
  decoded.add(result);
  return result;
}

function goodsImportCurrencyMap(db, rows, payload, context) {
  const currencies = new WeakMap(), categories = new Map(), seen = new Set();
  for (const record of Array.isArray(payload.records) ? payload.records : []) {
    if (!record || typeof record !== "object" || Array.isArray(record)) failure("GOODS_IMPORT_ROW_INVALID", "商品导入记录格式无效。");
    const rawCategoryId = Number(record.categoryId), categoryId = Number.isFinite(rawCategoryId) ? rawCategoryId : 0;
    const size = goodsSizeIdentityValue(record.size), color = String(record.color ?? "").trim().toLowerCase();
    const key = [categoryId, size, color].join("__");
    if (seen.has(key)) failure("GOODS_IMPORT_DUPLICATE_SKU", "导入文件中存在重复商品 SKU。");
    seen.add(key);
    // Use the same normalized SKU identity as the import action. Request ids
    // and currency hints never choose an existing catalog owner.
    if (!categories.has(categoryId)) categories.set(categoryId, rows(db, "SELECT * FROM goods WHERE category_id=$categoryId", { $categoryId: categoryId }));
    const matches = categories.get(categoryId).filter(goods => goodsSizeIdentityValue(goods.size) === size
      && String(goods.color ?? "").trim().toLowerCase() === color);
    if (matches.length > 1) failure("GOODS_IMPORT_SKU_AMBIGUOUS", "系统中已有重复商品 SKU，请先清理后再导入。");
    const previousCurrency = matches.length ? storedCurrency(matches[0]) : context.currencyCode;
    const currency = record.confirmCurrencyConfiguration ? context.currencyCode : previousCurrency;
    const declarations = [record.currencyCode, record.commissionCurrencyCode, record.money_currency_code, record.currency_code,
      typeof record.currency === "string" ? record.currency : record.currency?.code].filter(value => value !== undefined && value !== null && value !== "");
    if (declarations.some(code => moneyContext(code).currencyCode !== currency)) failure("MONEY_CURRENCY_CONFLICT", "商品导入金额币种与可信商品或已确认公司币种不一致。");
    currencies.set(record, currency);
  }
  return currencies;
}

function withDatabaseMoneyScope(sqlite, scalar, rows, action, payload, callback) {
  let context,prepared;
  try {context=databaseMoneyContext(sqlite.db, scalar, rows, action, payload);}
  catch(error){try{sqlite.db.close();}catch{}throw error;}
  if (context.amountFormatVersion === 1) return callback(payload, context);
  try {prepared=withMoneyScope(context, () => {
    const importCurrencies = action === "desktop-goods-import" ? goodsImportCurrencyMap(sqlite.db, rows, payload, context) : null;
    return decodeMoneyActionPayload(action, payload, context, (field,record,path) => {
      if (importCurrencies && /^payload\.records\[\d+\]$/.test(path)) return importCurrencies.get(record);
      if(action==='mobile-order' && ['confirmedTotal','confirmedUnitPrice'].includes(field)) return moneyContext(payload.confirmedCurrency).currencyCode;
      const accountId = action==='desktop-finance-period-close-month' && field==='actualBalance' ? record.accountId
        : field === "targetAmount" ? payload.toAccountId : field === "feeAmount" ? payload.feeAccountId : null;
      if (!accountId) return null;
      const account = rows(sqlite.db, "SELECT * FROM finance_account WHERE id=$id", { $id: accountId })[0];
      if (!account) failure("MONEY_ACCOUNT_MISSING", "对应的资金账户不存在。");
      return storedCurrency(account);
    });
  });}
  catch(error){try{sqlite.db.close();}catch{}throw error;}
  return withMoneyScope(context,()=>callback(prepared,context));
}

module.exports = { databaseMoneyContext, decodeMoneyActionPayload, withDatabaseMoneyScope, storedCurrency };
