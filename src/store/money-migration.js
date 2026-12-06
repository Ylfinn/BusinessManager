const crypto = require("node:crypto");
const { checksum } = require("./business-backup");
const { moneyContext, decimalToMinor } = require("../shared/money");
const registry = require("../shared/money-fields.json");
const { MONEY_V2_TARGET, isRawCalculationField } = require("../shared/money-contract");
const { exactInteger, decimalRatio, scaleRatio, serializeRatio, parseRatio } = require("../shared/exact-ratio");
const legacyCompatibility = require('./money-migration-legacy');

const DERIVED = new Set(["daily_financial_summary", "customer_period_summary", "sales_rep_period_summary", "goods_period_summary", "customer_arrears_summary"]);
const JSON_FIELDS = new Set(Object.values(registry.json).flat());
const ENTITLEMENT_JSON_FIELDS=new Set(['rawEntitlement','rawDeferred','postedDeferred','postedEntitlement','roundingDifference','moneyStep']);
const ENTITLEMENT_POLICY_PATH=/^(?:customer_commission_(?:payable|settlement):\d+\.payload|customer_commission_ledger:\d+\.payload\.legacySettlement)\.legacyMonthlyPolicy$/;
const MONEY_JSON_COLUMNS = ["commission_rule_snapshot_json", "commission_snapshot_json", "commission_calculation_json", "snapshot_json"];
const TABLE_MONEY_JSON_COLUMNS = Object.freeze({ commission_return_state: ["period_targets_json", "payment_targets_json"] });
const COLLECTION_TABLES = { orders: "sales_order", returns: "return_order", goods: "goods", customers: "customer", salesReps: "sales_representative",
  goodsPriceHistory: "goods_price_history", financialAdjustments: "financial_adjustment", sampleRecords: "sample_record", inventoryMoves: "inventory_move" };
const SNAPSHOT_REFERENCE_FIELDS = new Set(["currency", "currencyCode", "commissionCurrencyCode", "goodsId", "customerId", "salesRepId", "lineId", "orderLineId",
  "sourceOrderLineId", "quantity", "commissionRuleVersionId", "ruleVersionId", "sourceOrderNo", "orderNo", "returnNo", "sampleNo"]);
const SQL_TO_JSON = Object.freeze({
  order_amount: "orderAmount", payable_amount: "payableAmount", paid_amount: "paidAmount", arrears_amount: "arrearsAmount",
  unit_price: "unitPrice", amount: "amount", cash_amount: "cashAmount", return_deduction: "returnDeduction", commission_deduction: "commissionDeduction",
  base_salary: "baseSalary", price: "price", before_price: "beforePrice", after_price: "afterPrice"
});

function migrationError(code, message) { return Object.assign(new Error(message), { code, status: 409 }); }
function payload(row) {
  if (!row?.payload_json) return {};
  try { return JSON.parse(row.payload_json); } catch { throw migrationError("MONEY_SNAPSHOT_INVALID", "金额快照不是有效 JSON。"); }
}
function moneyCode(value) {
  if (!value) return "";
  return moneyContext(value).currencyCode;
}
function legacyReturnRegistration(table, record, currency) {
  if (table !== 'return_order' || !record.sourceOrderNo || Object.hasOwn(record,'receivableReduction')) return {};
  const digest = require('./history-return-settlement').legacyRegistrationDigest(record,currency);
  return digest ? { legacyRegistrationDigest:digest } : {};
}
function recordId(row, index) { return String(row.id ?? row.order_no ?? row.return_no ?? row.sample_no ?? row.order_id ?? index); }
function sourceTables(snapshot) {
  const tables = {};
  for (const module of Object.values(snapshot.modules)) for (const [table, records] of Object.entries(module.tables)) {
    if (Object.hasOwn(tables, table)) throw migrationError("MONEY_MIGRATION_DUPLICATE_TABLE", "备份模块重复声明关系表，不能选择其中一份转换。");
    tables[table] = records;
  }
  return tables;
}

function exactDecimal(value) {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!match) return JSON.stringify(value);
  const integer = BigInt(match[2]).toString(), fraction = (match[3] || "").replace(/0+$/, "");
  return (match[1] === "-" && (integer !== "0" || fraction) ? "-" : "") + integer + (fraction ? "." + fraction : "");
}

function moneyLeaves(value, path = "", result = new Map()) {
  if (!value || typeof value !== "object") return result;
  for (const [field, entry] of Object.entries(value)) {
    const location = `${path}.${field}`;
    if ((JSON_FIELDS.has(field) || SNAPSHOT_REFERENCE_FIELDS.has(field)) && (typeof entry === "number" || typeof entry === "string")) result.set(location, exactDecimal(entry));
    else if (entry && typeof entry === "object") moneyLeaves(entry, location, result);
  }
  return result;
}

function verifyPresentedMoney(tables, data, issues, { normalizeRow=(_table,row)=>row, normalizeDataRecord=(_collection,row)=>row } = {}) {
  const validation = require('./backup-validation-store'), disk = Boolean(tables[validation.CONTEXT]);
  for (const [collection, table] of Object.entries(COLLECTION_TABLES)) {
    const records = tables[table] || [];
    if (!Array.isArray(data[collection]) && !(disk && data[collection] && typeof data[collection][Symbol.iterator] === 'function')) {
      if (records.length || Object.hasOwn(data, collection)) issues.push({ code: "MONEY_PRESENTATION_COLLECTION_MISSING", table });
      continue;
    }
    const lookup = legacyCompatibility.createPresentationLookup(tables, table, payload);
    const presentedIds = validation.accumulatorSet(tables);
    for (const originalRecord of data[collection]) {
      const record=normalizeDataRecord(collection,originalRecord);
      const id = String(record.id ?? record.adjustmentNo ?? ""), found = lookup(record), row=found?normalizeRow(table,found):null, identity = row ? recordId(row, 0) : id;
      if (!row || presentedIds.has(identity)) {
        issues.push({ code: "MONEY_PRESENTATION_IDENTITY_CONFLICT", table, id });
        continue;
      }
      presentedIds.add(identity);
      const saved = payload(row), expected = moneyLeaves(saved), actual = moneyLeaves(record);
      for (const field of registry.sql[table] || []) {
        const jsonField = SQL_TO_JSON[field] || field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
        // V1 producers omitted these optional return fields, and the new
        // receivable-reduction columns default to zero on pre-existing rows.
        // Only a documented zero omitted from both snapshots is compatible;
        // nonzero SQL values and one-sided snapshot fields remain conflicts.
        const legacyZeroFields = table === 'sales_order' ? ['return_receivable_reduction']
          : table === 'return_order' ? ['receivable_reduction','commission_reversal','commission_recovery'] : [];
        const legacyOmittedZero = legacyZeroFields.includes(field)
          && row[field] != null && exactDecimal(row[field]) === exactDecimal(0)
          && !Object.hasOwn(saved,jsonField) && !Object.hasOwn(record,jsonField);
        if (row[field] !== undefined && row[field] !== null && !legacyOmittedZero) expected.set(`.${jsonField}`, exactDecimal(row[field]));
      }
      for (const location of new Set([...expected.keys(), ...actual.keys()])) {
        if (expected.get(location) !== actual.get(location)) issues.push({ code: "MONEY_PRESENTATION_SNAPSHOT_CONFLICT", table, id, location, expectedValue:expected.get(location), actualValue:actual.get(location) });
      }
      const displayedCurrency = record.currencyCode || record.commissionCurrencyCode;
      const savedCurrency = row.currency_code || row.currency || row.commission_currency_code || saved.currencyCode || saved.commissionCurrencyCode;
      if (displayedCurrency && savedCurrency && displayedCurrency !== savedCurrency) issues.push({ code: "MONEY_CURRENCY_PRESENTATION_CONFLICT", table, id });
    }
    if (records.length !== data[collection].length) issues.push({ code: "MONEY_PRESENTATION_COUNTS_CONFLICT", table });
  }
}

function verifyEmbeddedMoney(tables, issues, { inheritCurrency = false, inheritLegacyRule = false, normalizeRow=(_table,row)=>row } = {}) {
  const validation = require('./backup-validation-store');
  const inheritedPayloads = inheritLegacyRule ? validation.accumulatorMap(tables) : null;
  const relations = [
    ["sales_order", "items", "sales_order_item", "order_id"],
    ["return_order", "items", "return_order_item", "return_id"],
    ["sample_record", "items", "sample_record_item", "sample_id"],
    ["inventory_move", "items", "inventory_move_item", "move_id"]
  ];
  for (const [parentTable, collection, childTable, foreignKey] of relations) {
    const byParent = validation.groupRows(tables,childTable,foreignKey);
    for (const originalParent of tables[parentTable] || []) {
      const parent=normalizeRow(parentTable,originalParent);
      const saved = payload(parent), embedded = saved[collection] || [];
      const children = byParent.get(String(parent.id)) || [];
      if (!Array.isArray(embedded) || children.length !== embedded.length) {
        issues.push({ code: "MONEY_EMBEDDED_COUNTS_CONFLICT", table: childTable, id: String(parent.id) });
        continue;
      }
      // A valid embedded document bounds this local sort. A corrupt parent
      // cannot force every child in a huge group into memory before rejection.
      const rows = [...children].sort((a, b) => Number(a.line_index || 0) - Number(b.line_index || 0));
      rows.forEach((originalRow, position) => {
        const row=normalizeRow(childTable,originalRow,position);
        const item = embedded[position], originalPayload = payload(row);
        const childPayload = inheritLegacyRule
          ? legacyCompatibility.inheritItemRule(childTable, row, originalPayload, item, parent, exactDecimal) : originalPayload;
        if (childPayload !== originalPayload) inheritedPayloads.set(`${childTable}:${recordId(row, position)}`, childPayload);
        // V2 scoped writes stamp child payload currency while the order's item
        // can inherit its parent currency. Keep the original V1 comparison as
        // the default; only the V2 verifier requests this established fallback.
        const currency = saved.currencyCode || saved.commissionCurrencyCode || parent.money_currency_code || parent.commission_currency_code;
        const expected = moneyLeaves(inheritCurrency ? {...childPayload,currencyCode:childPayload.currencyCode || currency} : childPayload);
        const actual = moneyLeaves(inheritCurrency ? {...item,currencyCode:item?.currencyCode || currency} : item);
        for (const [column, field] of [["goods_id", "goodsId"], ["quantity", "quantity"], ["line_id", "lineId"], ["source_order_line_id", "sourceOrderLineId"],
          ...(registry.sql[childTable] || []).map(column => [column, SQL_TO_JSON[column] || column.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())])]) {
          // Missing optional, zero-valued calculation fields in old snapshots
          // are schema defaults; principal, quantity and identity remain required.
          if (row[column] !== undefined && row[column] !== null && (Number(row[column]) !== 0 || Object.hasOwn(item, field))) expected.set(`.${field}`, exactDecimal(row[column]));
        }
        for (const location of new Set([...expected.keys(), ...actual.keys()])) {
          if (expected.get(location) !== actual.get(location)) issues.push({ code: "MONEY_EMBEDDED_SNAPSHOT_CONFLICT", table: childTable, id: recordId(row, position), location, expectedValue:expected.get(location), actualValue:actual.get(location) });
        }
      });
    }
  }
  return inheritedPayloads;
}

function verifyEmbeddedPayments(tables, issues, { normalizeRow=(_table,row)=>row } = {}) {
  const validation=require('./backup-validation-store');
  const identityFields={
    order_payment:{pay_time:'time',customer_id:'customerId',customer_commission_rate:'customerCommissionRate',sales_commission_rate:'salesCommissionRate',
      customer_commission_rate_locked_at:'customerCommissionRateLockedAt',sales_commission_rate_locked_at:'salesCommissionRateLockedAt',
      commission_rule_version_id:'commissionRuleVersionId',commission_event_key:'commissionEventKey',commission_period:'commissionPeriod',method:'method',source:'source',recorded_action:'recordedAction'},
    order_payment_item_allocation:{order_line_id:'orderLineId',goods_id:'goodsId',customer_commission_rate:'customerCommissionRate',commission_rule_version_id:'commissionRuleVersionId',commission_rate_scale:'commissionRateScale'},
    order_payment_tender:{line_index:'lineIndex',method:'method',currency:'currency',finance_account_id:'financeAccountId',finance_transaction_id:'financeTransactionId'}
  };
  const orderLines=tables[validation.CONTEXT]?null:new Map((tables.sales_order_item || []).filter(row=>row.line_id).map(row=>[`${row.order_id}:${row.line_id}`,row]));
  // Old payments may predate stable payment IDs. Match the complete monetary
  // evidence plus event identity as a multiset, never by amount alone.
  const semanticRecord = (value,currency,kind='') => {
    if(Array.isArray(value))return value.map(entry=>semanticRecord(entry,currency,kind));
    if(!value || typeof value!=='object')return value;
    const code=value.currencyCode || value.currency || currency;
    const result={};
    for(const [key,entry] of Object.entries(value)) {
      // The format checker validates these separately. Conversion may add them
      // to the relational payload without repeating them in every nested copy.
      if(['amountFormatVersion','moneyMigrationSourceVersion'].includes(key))continue;
      result[key]=JSON_FIELDS.has(key) && (typeof entry==='number' || typeof entry==='string')?exactDecimal(entry):semanticRecord(entry,code);
    }
    if(code)result.currencyCode=code;
    if(kind==='order_payment') {result.allocations ||= [];result.paymentTenders ||= [];}
    return result;
  };
  const fingerprint = (record,currency,kind) => checksum(semanticRecord(record,currency,kind));
  for(const [parentTable,field,childTable,foreignKey] of [
    ['sales_order','paymentRecords','order_payment','order_id'],
    ['order_payment','allocations','order_payment_item_allocation','payment_id'],
    ['order_payment','paymentTenders','order_payment_tender','payment_id']
  ]) {
    if(!Object.hasOwn(tables,childTable))continue;
    const byParent=validation.groupRows(tables,childTable,foreignKey);
    for(const originalParent of tables[parentTable] || []) {
      const parent=normalizeRow(parentTable,originalParent);
      const saved=payload(parent),currency=saved.currencyCode || saved.commissionCurrencyCode || parent.money_currency_code || parent.commission_currency_code;
      const embedded=saved[field] || [],children=byParent.get(String(parent.id)) || [];
      if(!Array.isArray(embedded) || embedded.length!==children.length) {
        issues.push({code:'MONEY_PAYMENT_COUNTS_CONFLICT',table:childTable,id:String(parent.id)});continue;
      }
      const expected=new Map();
      // The embedded array bounds this group. Finish its SQLite iterator
      // before normalization performs indexed reads of this same FK group;
      // re-entering one native statement can otherwise restart its iterator.
      const childRows=[...children];
      for(const originalChild of childRows) {
        const child=normalizeRow(childTable,originalChild);
        const savedChild=payload(child);
        const fields={...Object.fromEntries((registry.sql[childTable] || []).map(column=>[column,SQL_TO_JSON[column] || column.replace(/_([a-z])/g,(_,letter)=>letter.toUpperCase())])),...identityFields[childTable]};
        for(const [column,property] of Object.entries(fields)) {
          if(child[column]==null || savedChild[property]===undefined)continue;
          const expectedValue=typeof savedChild[property]==='boolean'?Number(savedChild[property]):savedChild[property];
          if(typeof expectedValue==='object')continue; // Exact calculation representations are checked by their typed converter.
          if(exactDecimal(child[column])!==exactDecimal(expectedValue))issues.push({code:'MONEY_PAYMENT_SQL_CONFLICT',table:childTable,id:recordId(child,0),field:column,expectedValue:child[column],actualValue:expectedValue});
        }
        if(parentTable==='order_payment' && (child.order_id!==parent.order_id || child.order_no!==parent.order_no))issues.push({code:'MONEY_PAYMENT_OWNER_CONFLICT',table:childTable,id:recordId(child,0)});
        if(childTable==='order_payment_item_allocation' && child.order_line_id) {
          const line=orderLines?orderLines.get(`${parent.order_id}:${child.order_line_id}`):validation.lookupRow(tables,'sales_order_item',['order_id','line_id'],[parent.order_id,child.order_line_id]);
          if(!line || line.goods_id!==child.goods_id)issues.push({code:'MONEY_PAYMENT_LINE_CONFLICT',table:childTable,id:recordId(child,0)});
        }
        if(child.commission_calculation_json && savedChild.commissionCalculation && checksum(JSON.parse(child.commission_calculation_json))!==checksum(savedChild.commissionCalculation)) {
          issues.push({code:'MONEY_PAYMENT_CALCULATION_CONFLICT',table:childTable,id:recordId(child,0)});
        }
        const key=fingerprint(savedChild,currency,childTable);expected.set(key,(expected.get(key)||0)+1);
      }
      for(const record of embedded) {
        const key=fingerprint(record,currency,childTable),count=expected.get(key)||0;
        if(!count)issues.push({code:'MONEY_PAYMENT_SNAPSHOT_CONFLICT',table:childTable,id:String(parent.id)});
        else expected.set(key,count-1);
      }
    }
  }
}

function verifyLegacyReturnCurrencies(tables, currencyFor, issues) {
  const validation = require('./backup-validation-store'), disk = Boolean(tables[validation.CONTEXT]);
  const customers = tables.customer || [], byId = disk ? validation.rowIndex(tables,'customer','id',{stringKey:true}) : new Map(customers.map(row => [String(row.id), row]));
  const byName = validation.accumulatorMap(tables);
  for (const customer of customers) {
    const name = String(customer.name_key || customer.name || '').trim().toLowerCase();
    if (disk) { const previous=byName.get(name); byName.set(name,{length:(previous?.length || 0)+1,firstId:previous?.firstId ?? String(customer.id)}); }
    else { const matches = byName.get(name) || []; matches.push(customer); byName.set(name, matches); }
  }
  const owner = (id, name) => id != null ? byId.get(String(id)) : (() => {
    const matches = byName.get(String(name || '').trim().toLowerCase()) || [];
    return matches.length === 1 ? disk ? byId.get(matches.firstId) : matches[0] : null;
  })();
  const balances = validation.accumulatorMap(tables), orders = disk ? validation.rowIndex(tables,'sales_order','id',{stringKey:true}) : new Map((tables.sales_order || []).map(row => [String(row.id), row]));
  const add = (customer, value, currency) => {
    if (!customer || !currency || value == null) return;
    let integer;
    try { integer = exactInteger(value, { legacyNumber: true }); } catch { return; } // Typed conversion separately rejects invalid money.
    if (integer === 0n) return;
    const amounts = balances.get(String(customer.id)) || new Map();
    amounts.set(currency, (amounts.get(currency) || 0n) + integer); balances.set(String(customer.id), amounts);
  };
  for (const row of tables.return_order || []) if (!row.deleted_at) {
    add(owner(row.customer_id, row.customer_key || row.customer), row.deduction_amount, currencyFor('return_order', row));
  }
  for (const row of tables.order_payment || []) {
    const order = orders.get(String(row.order_id)); if (!order) continue;
    let value; try { value = -exactInteger(row.return_deduction ?? 0, { legacyNumber: true }); } catch { continue; }
    if (value !== 0n) add(owner(order.customer_id, order.customer_key || order.customer), value.toString(), currencyFor('sales_order', order));
  }
  for (const row of tables.customer_commission_ledger || []) if (['posted', 'settled'].includes(row.status)) {
    add(byId.get(String(row.customer_id)), payload(row).returnCreditAdjustment, currencyFor('customer_commission_ledger', row));
  }
  const states = disk ? validation.rowIndex(tables,'customer_return_account_state','customer_id',{stringKey:true}) : new Map((tables.customer_return_account_state || []).map(row => [String(row.customer_id), row]));
  const accounts = validation.accumulatorMap(tables);
  for (const row of tables.customer_return_account || []) {
    const codes = accounts.get(String(row.customer_id)) || new Set(); codes.add(row.currency_code); accounts.set(String(row.customer_id), codes);
  }
  for (const [index, customer] of customers.entries()) {
    const id = String(customer.id), currency = currencyFor('customer', customer, index);
    const foreign = [...(balances.get(id) || [])].filter(([code, value]) => code !== currency && value !== 0n).map(([code]) => code);
    if (!currency || !foreign.length) continue;
    if (states.get(id)?.status === 'ready' && foreign.every(code => accounts.get(id)?.has(code))) continue;
    // An unresolved V1 mirror can include major-unit amounts from other
    // currencies. Once scaled, subtracting their minor units invents an opening.
    // Resolve the V1 account first; never infer an exchange or a new principal.
    issues.push({ code: 'MONEY_RETURN_ACCOUNT_REVIEW_REQUIRED', table: 'customer', id, fields: ['return_balance'],
      currencyCode: currency, referencedCurrencies: foreign,
      message: '旧退货余额含其他币种且尚未完成分账户核对。请先在原金额格式的历史核对工作台确认分币种退货账户，再新建迁移任务；不能用不同币种的最小单位推算期初。' });
  }
}

function verifyLegacyFormat(value) {
    if(!value || typeof value!=='object')return;
    for(const [key,entry] of Object.entries(value)) {
      if(['amountFormatVersion','amount_format_version','minimumMoneyReaderVersion'].includes(key) && entry!==1) {
        throw migrationError('MONEY_MIGRATION_SOURCE_VERSION','原备份含冲突或已转换的金额格式标记，禁止重复换算。');
      }
      if(['amountEncoding','amount_encoding'].includes(key) && entry==='minor-integer')throw migrationError('MONEY_MIGRATION_SOURCE_VERSION','原备份已声明最小单位金额，不能再次转换。');
      if(typeof entry==='string' && /(?:payload|snapshot|settings|calculation)_json$/.test(key)) {
        let parsed;try{parsed=JSON.parse(entry);}catch{continue;}verifyLegacyFormat(parsed);
      } else if(entry && typeof entry==='object')verifyLegacyFormat(entry);
    }
}
function verifySource(backup) {
  const legacyContainer = backup?.schemaVersion === 7 && backup?.snapshot?.version === 1;
  const accountContainer = backup?.schemaVersion === 8 && backup?.snapshot?.version === 2 && backup.snapshot.amountFormatVersion === 1;
  if (!legacyContainer && !accountContainer) throw migrationError("MONEY_MIGRATION_SOURCE_VERSION", "该预检只接受金额格式 1 的完整备份，不能重复换算已转换的金额。");
  const snapshot = backup.snapshot;
  const { checksum: expected, ...content } = snapshot;
  if (checksum(content) !== expected) throw migrationError("MONEY_MIGRATION_CHECKSUM", "原备份整体校验失败，禁止转换。");
  verifyLegacyFormat(backup);
  for (const [name, module] of Object.entries(snapshot.modules)) {
    if (checksum(module.tables) !== module.checksum) throw migrationError("MONEY_MIGRATION_CHECKSUM", `${name} 模块校验失败，禁止转换。`);
    for (const [table, rows] of Object.entries(module.tables)) if (rows.length !== module.counts?.[table]) throw migrationError("MONEY_MIGRATION_COUNTS", `${table} 记录数不一致。`);
  }
  return snapshot;
}

// This produces a reviewed migration artifact, never writes a live database.
// A successful conversion is not runtime activation authority: only the
// maintenance coordinator may replace and enable a verified candidate.
function createMoneyMigrationContext(snapshot, tables, options = {}, runtime = {}) {
  const validation = require('./backup-validation-store'), disk = Boolean(tables[validation.CONTEXT]);
  const issues = runtime.issues || [], currencies = runtime.currencies || new Map(), indices = new Map();
  const totals = {};
  const reconciler=options.rebuildCompatibilitySnapshots===true?require('./money-migration-reconcile').createReconciledSource(snapshot,tables,{enabled:true,assertCurrent:runtime.assertCurrent}):null;
  const normalization=reconciler?{normalizeRow:reconciler.normalizeRow,normalizeDataRecord:reconciler.normalizeDataRecord}:{};
  runtime.onProgress?.({phase:'checking-money-presentation'});
  verifyPresentedMoney(tables, snapshot.data, issues,normalization);
  runtime.onProgress?.({phase:'checking-money-item-snapshots'});
  const inheritedItemPayloads = verifyEmbeddedMoney(tables, issues, { inheritLegacyRule:true,...normalization });
  runtime.onProgress?.({phase:'checking-money-payment-snapshots'});
  verifyEmbeddedPayments(tables, issues,normalization);
  runtime.onProgress?.({phase:'checking-money-currency-evidence'});
  const readCurrency = (value) => {
    try { return moneyCode(value); }
    catch (error) { issues.push({ code: "MONEY_CURRENCY_UNSUPPORTED", message: error.message }); return ""; }
  };
  const company = readCurrency((tables.system_config || []).find((row) => row.code === "currency_code")?.value
    || (snapshot.data.configs || []).find((row) => row.code === "currency_code")?.value);
  const key = (table, id) => `${table}:${id}`;
  const index = (table) => {
    if (!indices.has(table)) indices.set(table, disk ? validation.rowIndex(tables,table,'id',{stringKey:true}) : new Map((tables[table] || []).map((row, i) => [recordId(row, i), row])));
    return indices.get(table);
  };
  const presentationLookups = new Map();
  const presentedRow = (table, record) => {
    if (!presentationLookups.has(table)) presentationLookups.set(table, legacyCompatibility.createPresentationLookup(tables, table, payload));
    return presentationLookups.get(table)(record);
  };
  const resolved = options.currencyResolutions || {};
  const evidenceCurrencies = new Set();
  for (const [table, records] of Object.entries(tables)) for (const row of records) {
    if (!registry.sql[table]) continue;
    const saved = payload(row);
    const value = row.currency_code || row.currency || row.commission_currency_code || saved.currencyCode || saved.commissionCurrencyCode;
    if (value) evidenceCurrencies.add(readCurrency(value));
  }
  const singleCurrency = company && evidenceCurrencies.size <= 1 && (!evidenceCurrencies.size || evidenceCurrencies.has(company));
  const resolving = new Set();
  const currencyFor = (table, row, rowIndex = 0) => {
    const id = recordId(row, rowIndex), identity = key(table, id);
    if (currencies.has(identity)) return currencies.get(identity);
    if (resolving.has(identity)) throw migrationError("MONEY_CURRENCY_CYCLE", "历史币种关联存在循环。");
    resolving.add(identity);
    const saved = payload(row);
    const explicitCurrencies = new Set([row.currency_code, row.currency, row.commission_currency_code, saved.currencyCode, saved.commissionCurrencyCode]
      .filter(Boolean).map(readCurrency).filter(Boolean));
    if (explicitCurrencies.size > 1) issues.push({ code: "MONEY_CURRENCY_CONFLICT", table, id, currencies: [...explicitCurrencies] });
    let currency = [...explicitCurrencies][0] || "";
    const aliasValue=table==='sample_record'?resolved[`sampleRecords:${id}`]:table==='inventory_move'?resolved[`inventoryMoves:${id}`]:'';
    if(resolved[identity]&&aliasValue&&readCurrency(resolved[identity])!==readCurrency(aliasValue))throw migrationError('MONEY_CURRENCY_CONFLICT',`${identity} 的两份币种确认互相冲突，请重新核对。`);
    const manual = readCurrency(resolved[identity] || aliasValue);
    if (currency && manual && currency !== manual) throw migrationError("MONEY_CURRENCY_CONFLICT", `${identity} 的确认币种与原始快照冲突。`);
    currency ||= manual;
    const parent = (parentTable, parentId) => {
      const parentRow = index(parentTable).get(String(parentId));
      return parentRow ? currencyFor(parentTable, parentRow) : "";
    };
    let inherited = "";
    {
      if (["sales_order_item", "order_payment", "order_payment_item_allocation", "order_payment_tender", "commission_return_state", "commission_allocation_correction"].includes(table)) inherited = parent("sales_order", row.order_id);
      else if (["commission_rule_tier", "commission_rule_component"].includes(table)) {
        const version = index("commission_rule_version").get(String(row.rule_version_id)); inherited = readCurrency(version?.currency_code);
      } else if (table === "customer_commission_payable_item") inherited = parent("customer_commission_payable", row.payable_id);
      else if(table==='sample_record_item')inherited=parent('sample_record',row.sample_id);
      else if(table==='inventory_move_item')inherited=parent('inventory_move',row.move_id);
      else if (["finance_transaction_allocation", "finance_reconciliation"].includes(table)) inherited = parent("finance_account", row.account_id);
      else if (table === "return_order_item") inherited = parent("return_order", row.return_id);
      else if (table === "return_order") {
        const order = row.source_order_no && (disk ? validation.lookupRow(tables,'sales_order',['order_no'],[row.source_order_no]) : (tables.sales_order || []).find((item) => item.order_no === row.source_order_no));
        if (order && order.order_no === row.source_order_no) inherited = currencyFor("sales_order", order);
      }
    }
    if (inherited && currency && currency !== inherited) issues.push({ code: "MONEY_CURRENCY_PARENT_CONFLICT", table, id, currency, parentCurrency: inherited });
    currency ||= inherited;
    if (!currency && ["goods", "sales_representative"].includes(table)) currency = company;
    const monetaryValues = (['sample_record','inventory_move'].includes(table)
      ? (saved.items || []).flatMap(item=>[item.unitPrice,item.amount]) : (registry.sql[table] || []).map((field) => row[field])).filter((value) => value !== null && value !== undefined);
    if (!currency && monetaryValues.every((value) => Number(value) === 0)) currency = company;
    if (!currency && options.confirmSingleCurrencyLegacy === true && singleCurrency) currency = company;
    if (!currency) issues.push({ code: "MONEY_CURRENCY_REVIEW_REQUIRED", table, id, proposedCurrency: singleCurrency ? company : "", fields: registry.sql[table] || [] });
    resolving.delete(identity);
    currencies.set(identity, currency);
    return currency;
  };
  const convert = (value, currency, location) => {
    if (value === null || value === undefined || value === "") return value;
    try { return decimalToMinor(String(value), currency, { posting: false }); }
    catch (error) { issues.push({ code: "MONEY_VALUE_REVIEW_REQUIRED", location, message: error.message }); return value; }
  };
  const convertRaw = (value, currency, location) => {
    if (value === null || value === undefined) return value;
    try {
      const original = decimalRatio(value, { legacyNumber: true, exponent: true });
      return serializeRatio(scaleRatio(original, BigInt(moneyContext(currency).factor)));
    } catch (error) {
      issues.push({ code: "MONEY_RATIONAL_REVIEW_REQUIRED", location, message: error.message });
      return value;
    }
  };
  const convertJson = (value, currency, location, owner = null) => {
    if (Array.isArray(value)) return value.map((entry, index) => convertJson(entry, currency, `${location}[${index}]`, owner));
    if (!value || typeof value !== "object") return value;
    const localCurrency = readCurrency(value.currencyCode || value.commissionCurrencyCode) || currency;
    if (/\.salesCommissionSettlement\.raw$/.test(location) && value.encoding === 'exact-ratio') {
      try { return serializeRatio(scaleRatio(parseRatio(value), BigInt(moneyContext(localCurrency).factor))); }
      catch (error) { issues.push({ code: 'MONEY_RATIONAL_REVIEW_REQUIRED', location, message: error.message }); return value; }
    }
    const result = {};
    const payable=owner?.table==='customer_commission_payable'&&location===`customer_commission_payable:${owner.id}.payload`
      ? index('customer_commission_payable').get(String(owner.id)):null;
    const knownPayableBasis=payable&&value.source==='commission-period-generate'&&value.period===payable.period
      && typeof value.basisFingerprint==='string'&&/^[a-f0-9]{64}$/i.test(value.basisFingerprint);
    const policy=ENTITLEMENT_POLICY_PATH.test(location);
    const policyBucket=/\.buckets\[\d+\]$/.test(location)&&ENTITLEMENT_POLICY_PATH.test(location.replace(/\.buckets\[\d+\]$/,''));
    const settlementPayload=owner?.table==='customer_commission_settlement'&&location===`customer_commission_settlement:${owner.id}.payload`;
    const settlementCopy=/^customer_commission_ledger:\d+\.payload\.legacySettlement$/.test(location);
    if((settlementPayload||settlementCopy)&&localCurrency!==currency)
      issues.push({code:'MONEY_CURRENCY_SNAPSHOT_CONFLICT',location,message:'原佣金结算副本币种与关系账本不同，不能自动转换。'});
    if(policy&&(value.version!==1||value.storageFormatVersion!==1||!value.currencyCode||localCurrency!==currency))issues.push({code:'MONEY_ENTITLEMENT_POLICY_REVIEW_REQUIRED',table:owner?.table,location,
      message:'旧佣金取整依据的版本或币种不一致，不能自动转换。'});
    if((payable||settlementPayload||settlementCopy)&&Object.hasOwn(value,'rawEntitlement')&&value.entitlementStorageFormatVersion!==1)
      issues.push({code:'MONEY_ENTITLEMENT_SOURCE_FORMAT_CONFLICT',table:owner?.table,location,
        message:'旧佣金原始权益缺少明确金额单位，不能自动转换。'});
    for (const [field, entry] of Object.entries(value)) {
      if (field==='basisFingerprint'&&knownPayableBasis) {
        result.sourceBasisFingerprint=entry;result.basisFingerprint='';
        result.basisReviewRequired=!['paid','credited','void'].includes(payable.status);continue;
      }
      if (field === "basisFingerprint") issues.push({ code: "MONEY_DERIVED_SNAPSHOT_REBUILD_REQUIRED", location: `${location}.${field}` });
      if((settlementPayload||settlementCopy)&&field==='amountFormatVersion'){
        if(entry!==1)issues.push({code:'MONEY_ENTITLEMENT_SOURCE_FORMAT_CONFLICT',location:`${location}.${field}`,
          message:'原佣金结算副本金额单位与来源账本不一致，不能重复换算。'});
        result[field]=2;continue;
      }
      if (((payable||settlementPayload||settlementCopy)&&field==='entitlementStorageFormatVersion')||(policy&&field==='storageFormatVersion')) {
        if(entry!==1)issues.push({code:'MONEY_ENTITLEMENT_SOURCE_FORMAT_CONFLICT',table:owner?.table,location:`${location}.${field}`,
          message:'旧佣金核对依据的金额单位与来源账本不一致，不能重复换算。'});
        result[field]=2;continue;
      }
      if (!JSON_FIELDS.has(field) && typeof entry === "number" && /(?:amount|balance|salary|price|earned|paid|payable|deduction|recovery|offset|credit|cash|bonus|base|deferred)$/i.test(field)
        && !/(?:rate|scale|bps|percent|id|quantity|qty|count)$/i.test(field)) issues.push({ code: "MONEY_FIELD_REVIEW_REQUIRED", location: `${location}.${field}` });
      const sqlField = field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
      if (owner?.table && isRawCalculationField(owner.table, sqlField)) {
        result[field] = convertRaw(entry, localCurrency, `${location}.${field}`);
      } else if (field === "allocations" && Array.isArray(entry) && owner?.table === "order_payment") {
        result[field] = convertJson(entry, localCurrency, `${location}.${field}`, { table: "order_payment_item_allocation" });
      } else if (field === "paymentRecords" && Array.isArray(entry) && owner?.table === "sales_order") {
        result[field] = convertJson(entry, localCurrency, `${location}.${field}`, { table: "order_payment" });
      } else if (field === "salaryHistory" && Array.isArray(entry) && owner?.table === "sales_representative") {
        result[field] = entry.map((salary, position) => {
          const matches = disk ? require('./backup-native').sqlRows(tables[validation.CONTEXT].db,
            'SELECT * FROM sales_rep_salary_history WHERE sales_rep_id=? AND effective_period=? ORDER BY id LIMIT 2',[owner.id,salary.effectivePeriod])
              .filter(row=>String(row.sales_rep_id) === String(owner.id) && row.effective_period === salary.effectivePeriod)
            : (tables.sales_rep_salary_history || []).filter(row => String(row.sales_rep_id) === String(owner.id) && row.effective_period === salary.effectivePeriod);
          if (matches.length !== 1 || Number(matches[0].base_salary) !== Number(salary.baseSalary)) {
            issues.push({ code: "MONEY_SALARY_SNAPSHOT_CONFLICT", location: `${location}.salaryHistory[${position}]` });
            return structuredClone(salary);
          }
          const historyCurrency = currencyFor("sales_rep_salary_history", matches[0]);
          if (!historyCurrency) return structuredClone(salary);
          return { ...convertJson(salary, historyCurrency, `${location}.salaryHistory[${position}]`), currencyCode: historyCurrency, amountFormatVersion: 2 };
        });
      } else if (["rawNumerator", "deltaNumerator", "resultNumerator"].includes(field)) {
        try { result[field] = (exactInteger(entry, { legacyNumber: true }) * BigInt(moneyContext(localCurrency).factor)).toString(); }
        catch { issues.push({ code: "MONEY_RATIONAL_REVIEW_REQUIRED", location: `${location}.${field}` }); result[field] = entry; }
      } else if (["rawDenominator", "deltaDenominator", "resultDenominator"].includes(field)) {
        try { result[field] = exactInteger(entry, { legacyNumber: true, positive: true }).toString(); }
        catch { issues.push({ code: "MONEY_RATIONAL_REVIEW_REQUIRED", location: `${location}.${field}` }); result[field] = entry; }
      } else if (field === "total" && ["deduction", "wallet", "deferred"].every((key) => Object.hasOwn(value, key))) {
        result[field] = convert(entry, localCurrency, `${location}.${field}`);
      } else if (["from", "to"].includes(field) && /\.segments\[/.test(location) && Object.hasOwn(value, "rateScale")) {
        result[field] = convert(entry, localCurrency, `${location}.${field}`);
      } else if (field === "threshold" && ["percentage", "per_order", "per_unit", "bonus", "minimum", "cap"].includes(value.type)) {
        result[field] = convert(entry, localCurrency, `${location}.${field}`);
      } else if (JSON_FIELDS.has(field) && Array.isArray(entry) && entry.every((item) => typeof item === "number" || typeof item === "string")) {
        result[field] = entry.map((item, index) => convert(item, localCurrency, `${location}.${field}[${index}]`));
      } else {
        result[field] = JSON_FIELDS.has(field) && (typeof entry === "number" || typeof entry === "string")
          ? convert(entry, localCurrency, `${location}.${field}`) : convertJson(entry, localCurrency, `${location}.${field}`, owner?.table==='customer_commission_payable'?owner:null);
      }
      if((payable||policy||policyBucket||settlementPayload||settlementCopy)&&ENTITLEMENT_JSON_FIELDS.has(field)&&result[field]!==null&&result[field]!==undefined)
        result[field]=String(result[field]);
    }
    if(knownPayableBasis){
      if(value.sourceBasisFingerprint&&value.sourceBasisFingerprint!==value.basisFingerprint)
        issues.push({code:'MONEY_PAYABLE_BASIS_SOURCE_CONFLICT',table:owner.table,id:owner.id,location,
          message:'旧佣金应付依据已有不同来源摘要，不能覆盖核对记录。'});
      result.sourceBasisFingerprint=value.basisFingerprint;result.basisFingerprint='';
      result.basisReviewRequired=!['paid','credited','void'].includes(payable.status);
    }
    if(settlementPayload||settlementCopy){result.currencyCode=localCurrency;result.amountFormatVersion=2;}
    if (value.payloadVersion === 1 && Array.isArray(value.tiers) && Array.isArray(value.components)
        && ["disabled", "product_rate", "order_tier", "monthly_tier", "custom"].includes(value.type)) {
      result.payloadVersion = 2;
      result.amountFormatVersion = 2;
      result.minorDigits = moneyContext(localCurrency).minorDigits;
      result.roundingPolicy = "legacy-major";
    }
    if (owner?.table === "sales_order") result.moneyMigrationSourceVersion = 1;
    return result;
  };
  const convertTableRow = (table, row, rowIndex = 0, target = structuredClone(row), { collectTotals = true } = {}) => {
    if(reconciler){const normalized=reconciler.normalizeRow(table,row,rowIndex);if(normalized!==row){row=normalized;Object.assign(target,normalized);}}
    const fields = registry.sql[table] || [], id = recordId(row, rowIndex), currency = currencyFor(table, row, rowIndex);
    if (!currency) return target;
      const saved = inheritedItemPayloads.get(`${table}:${id}`) || payload(row);
      for (const field of fields) {
        if (!Object.hasOwn(row, field)) continue;
        const raw = isRawCalculationField(table, field);
        const converted = raw ? convertRaw(row[field], currency, `${table}:${id}.${field}`)
          : convert(row[field], currency, `${table}:${id}.${field}`);
        const value = raw && converted !== null && converted !== undefined ? JSON.stringify(converted) : converted;
        const jsonField = SQL_TO_JSON[field] || field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
        if (jsonField && Object.hasOwn(saved, jsonField)) {
          const jsonValue = raw ? JSON.stringify(convertRaw(saved[jsonField], currency, `${table}:${id}.payload.${jsonField}`))
            : convert(saved[jsonField], currency, `${table}:${id}.payload.${jsonField}`);
          if (value !== jsonValue) issues.push({ code: "MONEY_SQL_SNAPSHOT_CONFLICT", table, id, field, jsonField, expectedValue:row[field],actualValue:saved[jsonField] });
        }
        target[field] = value;
        if (collectTotals && Number.isSafeInteger(value)) {
          const totalKey = `${table}.${field}:${currency}`;
          totals[totalKey] = (BigInt(totals[totalKey] || "0") + BigInt(value)).toString();
        }
      }
      if (row.payload_json) target.payload_json = JSON.stringify({ ...convertJson(saved, currency, `${table}:${id}.payload`, { table, id }),
        ...legacyReturnRegistration(table,saved,currency), currencyCode: currency, amountFormatVersion: 2 });
      if(table==='customer_commission_payable'&&['draft','reviewed'].includes(row.status)) {
        target.payload_json=JSON.stringify({...JSON.parse(target.payload_json||'{}'),basisReviewRequired:true,sourceReviewStatus:row.status});
      }
      if(table==='customer_commission_payable'&&JSON.parse(target.payload_json||'{}').basisReviewRequired&&row.status==='reviewed') {
        target.status='draft';target.reviewed_at=null;target.reviewed_by=null;
      }
      for (const field of [...MONEY_JSON_COLUMNS, ...(TABLE_MONEY_JSON_COLUMNS[table] || [])]) if (row[field]) {
        let parsed;
        try { parsed = JSON.parse(row[field]); } catch { throw migrationError("MONEY_SNAPSHOT_INVALID", `${table}:${id}.${field} 不是有效 JSON。`); }
        const snapshotCurrency = readCurrency(parsed?.currencyCode || parsed?.commissionCurrencyCode);
        if (snapshotCurrency && snapshotCurrency !== currency) issues.push({ code: "MONEY_CURRENCY_SNAPSHOT_CONFLICT", table, id, field });
        target[field] = JSON.stringify(convertJson(parsed, currency, `${table}:${id}.${field}`));
      }
      target.money_currency_code = currency;
      target.amount_format_version = 2;
    return target;
  };
  const convertDataRecord = (collection, record) => {
    if(reconciler)record=reconciler.normalizeDataRecord(collection,record);
    const table = COLLECTION_TABLES[collection];
    if (!['sampleRecords','inventoryMoves'].includes(collection)) {
      const row = presentedRow(table,record), currency = row ? currencyFor(table,row) : '';
      if (!currency) return structuredClone(record);
      return {...convertJson(record,currency,`data.${collection}:${recordId(row,0)}`,{table,id:row.id}),
        ...legacyReturnRegistration(table,payload(row),currency),currencyCode:currency,amountFormatVersion:2};
    }
    const sourceParent=index(table).get(String(record.id));
    const currency=sourceParent?currencyFor(table,sourceParent):readCurrency(record.currencyCode) || (options.confirmSingleCurrencyLegacy && singleCurrency ? company : '');
    if (!currency && (record.items || []).some(item=>Number(item.amount || item.unitPrice))) issues.push({code:'MONEY_CURRENCY_REVIEW_REQUIRED',table:collection,id:String(record.id)});
    if (!currency) return structuredClone(record);
    return Object.assign(structuredClone(record),convertJson(record,currency,`data.${collection}:${record.id}`),{currencyCode:currency,amountFormatVersion:2});
  };
  const convertHistoryRow = (record, target=structuredClone(record)) => {
    if (record.source_amount_format_version !== undefined && ![0,1].includes(record.source_amount_format_version)) issues.push({code:'MONEY_HISTORY_SOURCE_FORMAT_CONFLICT',table:'historical_repair',id:String(record.id)});
    target.source_amount_format_version=1; return target;
  };
  let reviewFinalized=false,reviewFailure;
  const finalizeReview=()=>{
    if(reviewFailure)throw reviewFailure;
    if(reviewFinalized)return;
    try {
      runtime.assertCurrent?.();
      runtime.onProgress?.({phase:'checking-money-payment-ledgers'});
      require('./money-migration-ledger-review').reviewLegacyPaymentLedgers(tables,{currencyFor,issues,assertCurrent:runtime.assertCurrent});
      const summary=reconciler?.summary();
      if(summary?.blockedCount)issues.push({code:'MONEY_RECONCILIATION_REVIEW_REQUIRED',blockedCount:summary.blockedCount,
        message:`另有 ${summary.blockedCount} 处身份、币种或历史费率冲突，不能通过重建兼容快照跳过。请核对原始凭证并处理来源后重新检查。`,
        reconciliationEvidence:summary.evidence.filter(row=>row.kind==='blocked')});
      runtime.assertCurrent?.();
      reviewFinalized=true;
    } catch(error) { reviewFailure=error;throw error; }
  };
  return { issues, currencies, totals, index, currencyFor, readCurrency, convert, convertRaw, convertJson, convertTableRow, convertDataRecord, convertHistoryRow, company, singleCurrency,finalizeReview,
    reconciliationSummary:()=>reconciler?.summary(),
    verifyReturnCurrencies: () => verifyLegacyReturnCurrencies(tables, currencyFor, issues) };
}

function planMoneyMigration(backup, options = {}) {
  // MONEY-V2-INTEGRATION: 此处仅生成预检；runtimeActivationReady=false
  // 不表示当前程序不支持 V2，而是预检结果不能绕过管理员确认、维护锁、
  // 候选完整性验证及启动器提交握手直接启用账本。
  const snapshot = verifySource(backup);
  const tables = sourceTables(snapshot);
  const context = createMoneyMigrationContext(snapshot, tables, options);
  const { issues, currencies, totals, index, currencyFor, readCurrency, convertJson, company, singleCurrency } = context;
  const output = structuredClone(backup), outTables = sourceTables(output.snapshot);
  verifyLegacyReturnCurrencies(tables, currencyFor, issues);
  for (const [table, fields] of Object.entries(registry.sql)) {
    if (DERIVED.has(table)) continue;
    const records = tables[table] || [];
    for (let i = 0; i < records.length; i++) {
      context.convertTableRow(table, records[i], i, outTables[table][i]);
    }
  }
  // Preserve immutable historical JSON/hash bytes. Only the separate source
  // format marker is established by this verified format-1 migration.
  for (const record of outTables.historical_repair || []) {
    context.convertHistoryRow(record,record);
  }
  for (const [collection, table] of Object.entries(COLLECTION_TABLES).filter(([key]) => !["sampleRecords", "inventoryMoves"].includes(key))) {
    output.snapshot.data[collection] = (snapshot.data[collection] || []).map(record=>context.convertDataRecord(collection,record));
  }
  const data = output.snapshot.data;
  for (const collection of ["inventoryMoves", "sampleRecords"]) {
    // These parent snapshots have no currency evidence in legacy schema. Require
    // explicit confirmation when any nested value is nonzero.
    for (const record of data[collection] || []) {
      const converted=context.convertDataRecord(collection,record);
      if (converted.amountFormatVersion === 2) {
        Object.assign(record,converted);
        const parent=(outTables[COLLECTION_TABLES[collection]] || []).find(row=>String(row.id)===String(record.id));
        if(parent)parent.payload_json=JSON.stringify(record);
      }
    }
  }
  output.schemaVersion = MONEY_V2_TARGET.backupSchemaVersion; output.snapshot.version = MONEY_V2_TARGET.snapshotVersion;
  context.finalizeReview();
  output.amountFormatVersion = 2; output.minimumMoneyReaderVersion = 2;
  output.snapshot.amountFormatVersion = 2;
  output.snapshot.migration = { state: "prepared-not-activatable", sourceChecksum: snapshot.checksum,
    targetDatabaseSchemaVersion: MONEY_V2_TARGET.databaseSchemaVersion,
    currencyResolutions: Object.fromEntries(currencies), totals, derivedTablesToRebuild: [...DERIVED] };
  for (const module of Object.values(output.snapshot.modules)) module.checksum = checksum(module.tables);
  const { checksum: _old, ...convertedContent } = output.snapshot;
  output.snapshot.checksum = checksum(convertedContent);
  // Explanatory values are already sealed by the source checksum. Keep the
  // established plan identity stable when only diagnostic presentation grows.
  const fingerprintIssues=issues.map(({expectedValue,actualValue,...issue})=>issue);
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({ source: snapshot.checksum, options, totals, issues:fingerprintIssues })).digest("hex");
  return { canConvert: issues.length === 0, runtimeActivationReady: false, sourceChecksum: snapshot.checksum, fingerprint, issues, totals,
    ...(options.rebuildCompatibilitySnapshots===true?{reconciliation:context.reconciliationSummary()}:{}),
    counts: Object.fromEntries(Object.entries(tables).map(([table, records]) => [table, records.length])), proposedBackup: issues.length ? null : output };
}

module.exports = { planMoneyMigration, createMoneyMigrationContext, verifySource, verifyLegacyFormat, verifyEmbeddedMoney, verifyEmbeddedPayments,
  migrationMetadata:()=>({collections:{...COLLECTION_TABLES},derivedTables:[...DERIVED],sqlFields:registry.sql}) };
