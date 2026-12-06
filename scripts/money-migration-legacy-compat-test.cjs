'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env:{ ...process.env, ELECTRON_RUN_AS_NODE:'1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0' }, windowsHide:true, stdio:'inherit' });
  process.exit(result.status ?? 1);
}
const engine = require('../src/store/money-migration'), { checksum } = require('../src/store/business-backup');
const native = require('../src/store/backup-native'), validation = require('../src/store/backup-validation-store');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-migration-legacy-compat-'));
const orderMoney = ['customerCommissionRecovery','customerCommissionRecoveryOutstanding','customerCommissionRecoveryApplied',
  'customerCommissionRecoveryRecredited','salesCommissionRecovery','salesCommissionRecoveryOutstanding','salesCommissionRecoveryApplied','deletedPreviousArrearsAmount'];
let checks = 0, ordinal = 0;
function sign(value) {
  for (const module of Object.values(value.snapshot.modules)) {
    module.counts = Object.fromEntries(Object.entries(module.tables).map(([table, rows]) => [table, rows.length]));
    module.checksum = checksum(module.tables);
  }
  const { checksum:_previous, ...contents } = value.snapshot;
  value.snapshot.checksum = checksum(contents); return value;
}
function fixture(currency = 'USD') {
  const item = { lineId:'fixture-line', goodsId:1, quantity:2, unitPrice:6, amount:12,
    commissionRuleVersionId:7, commissionSnapshot:{ ruleVersionId:7, rateScale:1000000 } };
  const order = { id:1, orderNo:'FIXTURE-ORDER', currencyCode:currency, orderAmount:12, payableAmount:12, paidAmount:0, arrearsAmount:12, items:[item] };
  orderMoney.forEach((field, index) => { order[field] = index % 2 ? 3 : -2; });
  const child = { lineId:item.lineId, goodsId:1, quantity:2, unitPrice:6, amount:12 };
  const adjustment = { adjustmentNo:'FIXTURE-ADJUSTMENT', currencyCode:currency, orderAmount:12, payableAmount:12,
    cashAmount:0, returnDeduction:0, commissionDeduction:0, customerCommission:1, salesCommission:2 };
  const customer = { id:2, currencyCode:currency, returnBalance:0, commissionBalance:0, returnsAmount:3 };
  const tables = {
    system_config:[{ id:1, code:'currency_code', value:currency }],
    sales_order:[{ id:1, order_no:order.orderNo, commission_currency_code:currency, commission_rule_version_id:7,
      order_amount:12, payable_amount:12, paid_amount:0, arrears_amount:12, payload_json:JSON.stringify(order) }],
    sales_order_item:[{ id:3, order_id:1, line_index:0, line_id:item.lineId, goods_id:1, quantity:2, unit_price:6, amount:12,
      commission_rule_version_id:7, commission_snapshot_json:JSON.stringify(item.commissionSnapshot), payload_json:JSON.stringify(child) }],
    financial_adjustment:[{ id:17, adjustment_no:adjustment.adjustmentNo, order_id:1, order_no:order.orderNo,
      order_amount:12, payable_amount:12, cash_amount:0, return_deduction:0, commission_deduction:0, customer_commission:1, sales_commission:2,
      payload_json:JSON.stringify(adjustment) }],
    customer:[{ id:2, return_balance:0, commission_balance:0, payload_json:JSON.stringify(customer) }],
    customer_commission_ledger:[{ id:4, event_key:null, customer_id:2, currency_code:currency, base_amount:4, earned_amount:-2,
      payload_json:JSON.stringify({ migrated:true, preservedEarnedAmount:-2, preservedReversalAmount:3, preservedBaseAmount:4 }) }]
  };
  return sign({ schemaVersion:7, snapshot:{ version:1, data:{ configs:[{ code:'currency_code', value:currency }], orders:[structuredClone(order)],
    financialAdjustments:[structuredClone(adjustment)], customers:[structuredClone(customer)] }, modules:{ business:{ version:1, tables } }, meta:{} } });
}
const tablesOf = value => value.snapshot.modules.business.tables;
function updateOrder(value, change) {
  const row = tablesOf(value).sales_order[0], saved = JSON.parse(row.payload_json);
  change(saved); row.payload_json = JSON.stringify(saved); value.snapshot.data.orders[0] = structuredClone(saved);
}
function updateChild(value, change) {
  const row = tablesOf(value).sales_order_item[0], saved = JSON.parse(row.payload_json);
  change(saved); row.payload_json = JSON.stringify(saved);
}
function nativeOutcome(value) {
  const file = path.join(root, 'source-' + (++ordinal) + '.sqlite'), db = native.openNativeDatabase(file), original = tablesOf(value);
  let state;
  try {
    for (const [table, rows] of Object.entries(original)) {
      const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
      if (!columns.length) continue;
      db.run('CREATE TABLE ' + native.quoted(table) + '(' + columns.map(column => native.quoted(column) + ' '
        + (rows.some(row => row[column] != null) && rows.every(row => row[column] == null || typeof row[column] === 'number') ? 'REAL' : 'TEXT')
        + (column === 'id' ? ' PRIMARY KEY' : '')).join(',') + ')');
      const insert = db.native.prepare('INSERT INTO ' + native.quoted(table) + '(' + columns.map(native.quoted).join(',') + ') VALUES(' + columns.map(() => '?').join(',') + ')');
      for (const row of rows) insert.run(...columns.map(column => row[column] ?? null));
    }
    state = validation.createValidationTables(db, { tableNames:Object.keys(original), workDirectory:root });
    const context = engine.createMoneyMigrationContext(value.snapshot, state.tables);
    context.verifyReturnCurrencies();
    const converted = {}, data = {}, metadata = engine.migrationMetadata();
    for (const table of Object.keys(metadata.sqlFields)) {
      if (metadata.derivedTables.includes(table)) continue;
      let index = 0; converted[table] = [];
      for (const row of state.tables[table] || []) converted[table].push(context.convertTableRow(table, row, index++));
    }
    for (const collection of Object.keys(metadata.collections)) data[collection] = (value.snapshot.data[collection] || []).map(record => context.convertDataRecord(collection, record));
    context.finalizeReview();
    return { issues:[...context.issues], totals:{ ...context.totals }, converted, data };
  } finally { state?.close(); db.close(); }
}
function compare(value, expectedCode = null) {
  sign(value);
  const before = JSON.stringify(value), result = engine.planMoneyMigration(value), disk = nativeOutcome(value);
  assert.equal(JSON.stringify(value), before, 'Planning and compatibility normalization must never change the original evidence.');
  assert.deepEqual(disk.issues, result.issues, 'Disk and array readers must report the same conflicts.');
  assert.deepEqual(disk.totals, result.totals);
  if (expectedCode) {
    assert.equal(result.canConvert, false); assert.equal(result.proposedBackup, null);
    assert(result.issues.some(issue => issue.code === expectedCode), expectedCode + ': ' + JSON.stringify(result.issues));
  } else {
    assert.equal(result.canConvert, true, JSON.stringify(result.issues));
    const converted = tablesOf(result.proposedBackup);
    for (const table of Object.keys(tablesOf(value))) if (disk.converted[table]) assert.deepEqual(disk.converted[table], converted[table], table);
    for (const [collection, records] of Object.entries(disk.data)) assert.deepEqual(records, result.proposedBackup.snapshot.data[collection] || [], collection);
  }
  checks++; return result;
}
try {
  for (const [currency, factor] of [['USD',100],['XOF',1]]) {
    const value = fixture(currency), result = compare(value), converted = tablesOf(result.proposedBackup);
    const child = JSON.parse(converted.sales_order_item[0].payload_json);
    assert.equal(child.commissionRuleVersionId, 7); assert.equal(child.commissionSnapshot.ruleVersionId, 7);
    assert.equal(converted.sales_order_item[0].commission_rule_version_id, 7);
    const adjustment = result.proposedBackup.snapshot.data.financialAdjustments[0];
    assert.equal(adjustment.orderAmount, 12 * factor, 'A missing display ID must not leave adjustment money unscaled.');
    assert.equal(adjustment.customerCommission, factor); assert.equal(adjustment.id, undefined);
    assert.equal(JSON.parse(converted.financial_adjustment[0].payload_json).orderAmount, adjustment.orderAmount);
    const order = result.proposedBackup.snapshot.data.orders[0], savedOrder = JSON.parse(converted.sales_order[0].payload_json);
    for (const field of orderMoney) { assert.equal(order[field], value.snapshot.data.orders[0][field] * factor); assert.equal(savedOrder[field], order[field]); }
    assert.equal(result.proposedBackup.snapshot.data.customers[0].returnsAmount, 3 * factor);
    assert.equal(JSON.parse(converted.customer[0].payload_json).returnsAmount, 3 * factor);
    const ledger = JSON.parse(converted.customer_commission_ledger[0].payload_json);
    assert.deepEqual([ledger.preservedEarnedAmount,ledger.preservedReversalAmount,ledger.preservedBaseAmount], [-2,3,4].map(amount => amount * factor));
    const issues = []; engine.verifyEmbeddedMoney(converted, issues, { inheritCurrency:true }); assert.deepEqual(issues, []);
  }
  const retiredProduct = fixture(); tablesOf(retiredProduct).sales_order_item[0].goods_id = null;
  const retiredResult = compare(retiredProduct);
  assert.equal(tablesOf(retiredResult.proposedBackup).sales_order_item[0].goods_id, null, 'Metadata inheritance must not reconstruct a retired catalog relation.');
  for (const change of [
    value => { value.snapshot.data.financialAdjustments[0].id = 999; },
    value => { value.snapshot.data.financialAdjustments[0].adjustmentNo = 'UNKNOWN'; },
    value => { delete value.snapshot.data.financialAdjustments[0].adjustmentNo; },
    value => { const row = tablesOf(value).financial_adjustment[0]; tablesOf(value).financial_adjustment.push({ ...row, id:18 }); },
    value => { const row = tablesOf(value).financial_adjustment[0]; row.payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), adjustmentNo:'CONFLICT' }); },
    value => { const row = tablesOf(value).financial_adjustment[0]; row.payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), id:999 }); }
  ]) { const value = fixture(); change(value); compare(value, 'MONEY_PRESENTATION_IDENTITY_CONFLICT'); }
  const adjustmentAmount = fixture(); adjustmentAmount.snapshot.data.financialAdjustments[0].customerCommission = 2;
  compare(adjustmentAmount, 'MONEY_PRESENTATION_SNAPSHOT_CONFLICT');
  for (const change of [
    value => { tablesOf(value).sales_order_item[0].commission_rule_version_id = 8; },
    value => { tablesOf(value).sales_order_item[0].commission_snapshot_json = JSON.stringify({ ruleVersionId:8 }); },
    value => { delete tablesOf(value).sales_order_item[0].commission_snapshot_json; },
    value => updateChild(value, saved => { saved.commissionRuleVersionId = 8; }),
    value => updateChild(value, saved => { saved.commissionRuleVersionId = null; }),
    value => updateChild(value, saved => { saved.commissionSnapshot = { ruleVersionId:8 }; }),
    value => updateOrder(value, order => { order.items[0].quantity = 3; }),
    value => updateOrder(value, order => { order.items[0].amount = 13; })
  ]) { const value = fixture(); change(value); compare(value, 'MONEY_EMBEDDED_SNAPSHOT_CONFLICT'); }
  const unknown = fixture(); updateOrder(unknown, order => { order.undocumentedBonus = 2; });
  compare(unknown, 'MONEY_FIELD_REVIEW_REQUIRED');
  const payment = fixture(), record = { id:9, commissionEarned:2, commissionDeferred:2, amount:12, cashAmount:12, allocations:[], paymentTenders:[] };
  updateOrder(payment, order => { order.paymentRecords = [record]; });
  tablesOf(payment).order_payment = [{ id:9, order_id:1, order_no:'FIXTURE-ORDER', commission_event_key:null, amount:12, cash_amount:12,
    commission_earned:3, commission_deferred:3, payload_json:JSON.stringify(record) }];
  const conflict = compare(payment, 'MONEY_PAYMENT_SQL_CONFLICT');
  assert(conflict.issues.some(issue => issue.code === 'MONEY_SQL_SNAPSHOT_CONFLICT'), 'Real nonzero SQL/JSON commission disagreements must stay blocked.');
  assert(conflict.issues.some(issue => issue.code === 'MONEY_PAYMENT_LEDGER_MISSING_REVIEW_REQUIRED'), 'Both readers must also finish the real missing-ledger preflight.');
  console.log('MONEY_MIGRATION_LEGACY_COMPAT_PASS (' + checks + ' array/native comparisons; exact scaling, bounded identity/metadata inheritance and conflict rejection)');
} finally {
  assert.equal(path.dirname(root), os.tmpdir());
  fs.rmSync(root, { recursive:true, force:true });
}
