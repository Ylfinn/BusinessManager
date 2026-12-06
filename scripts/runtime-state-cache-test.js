'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
const helperPath = path.join(__dirname, '../src/runtime-state-cache.js');
const runtimeStateCache = fs.existsSync(helperPath) ? require(helperPath) : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-runtime-cache-'));
const report = { mainSha256: crypto.createHash('sha256').update(source).digest('hex'), checks: [] };
const limit = 4 * 1024 * 1024;
const emptyState = () => ({ __runtimeOnly: true, settings: { ledgerGeneration: 'ledger-a' }, __counts: { orders: 200000 },
  orders: [], goods: [], returns: [], customers: [], salesReps: [], auditLog: [] });
const context = { currentState: emptyState(), BOOTSTRAP_STATE_ARRAYS: ['users','roles','configs','devices','salesReps','goodsCategories','dictionaries','auditLog'],
  runtimeStateCache, runtimeMutationDeltaStates: new WeakMap(), activeMutationAuditLogBeforeIds: null,
  createMutationDelta: require('../src/mutation-delta').createMutationDelta, console };
vm.createContext(context);
for (const name of ['stateRowIdentity','rememberRuntimeMutationRows','boundStateRows','mergeStateRows','applyDatabaseMutationState','mutationDelta']) {
  const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'));
  if (found) vm.runInContext(found[0], context);
}
const runtimeStart = source.indexOf('  onRuntimeState(next) {', source.indexOf('desktopStore.configureDesktopStore'));
const runtimeEnd = source.indexOf('  onUndeliveredCommit()', runtimeStart);
assert(runtimeStart > 0 && runtimeEnd > runtimeStart);
vm.runInContext('this.runtimeRefresh = ({' + source.slice(runtimeStart, runtimeEnd) + '}).onRuntimeState;', context);
const longText = 'x'.repeat(7 * 1024 * 1024);
const order = id => ({ id, orderNo: 'CACHE-' + id, date: '2026-01-01 09:00:00', accountingDate: '2026-02-01 10:00:00', financialDate: '2026-02-01 10:00:00',
  customer: 'Cache customer', customerId: 10, salesRep: 'Cache rep', currencyCode: 'USD', commissionCurrencyCode: 'USD', amountFormatVersion: 2,
  quantity: 1, orderAmount: 1234, payableAmount: 1234, paidAmount: 0, arrearsAmount: 1234, status: '待付款',
  collectionProcessed: true, financialActive: true, pricingVersion: 2, pricingRevision: 9,
  customerReturnBalance: 456, customerCommissionBalance: 789, paymentMethod: '支付'.repeat(200), deleteReason: '原因'.repeat(200),
  items: [{ goodsId: 10, itemName: 'Historical name', quantity: 1, unitPrice: 1234, amount: 1234 }],
  paymentRecords: [{ time: '2026-02-01 10:00:00', amount: 0, recordedAction: true, method: 'Cash' }], remark: longText + id });
const bytes = value => Buffer.byteLength(JSON.stringify(value));
function bounded(label, rows, maxRows = 256) {
  const size = bytes(rows); report.checks.push({ name: label, bytes: size, rowCount: rows.length });
  assert(size <= limit, label + ' retained ' + size + ' bytes exceeds ' + limit);
  assert(rows.length <= maxRows);
  if (runtimeStateCache) assert(runtimeStateCache.estimateBytes(rows) <= limit);
}
try {
  const incoming = Array.from({ length: 5 }, (_, i) => order(i + 1));
  const originalHash = crypto.createHash('sha256').update(JSON.stringify(incoming)).digest('hex');
  for (const row of incoming) context.mergeStateRows('orders', [row]);
  bounded('five legal 7 MiB orders merged', context.currentState.orders);
  assert.equal(context.currentState.orders.length, 5);
  for (const row of context.currentState.orders) {
    assert(row.detailsDeferred); assert(!Object.hasOwn(row, 'items')); assert(!Object.hasOwn(row, 'paymentRecords')); assert(!Object.hasOwn(row, 'remark'));
    assert.equal(row.financialActive, true); assert.equal(row.accountingDate, '2026-02-01 10:00:00');
    assert.equal(row.customerReturnBalance, 456); assert.equal(row.customerCommissionBalance, 789); assert.equal(row.pricingRevision, 9);
    assert(row.paymentMethodTruncated && row.deleteReasonTruncated); assert(row.paymentMethod.length <= 241 && row.deleteReason.length <= 241);
  }
  assert.equal(crypto.createHash('sha256').update(JSON.stringify(incoming)).digest('hex'), originalHash, 'Only the runtime mirror may be reduced');
  const result = { orderNo: 'CACHE-6', order: order(6), customers: [], auditRows: [] };
  context.applyDatabaseMutationState('order-payment', result);
  bounded('mutation current mirror', context.currentState.orders);
  const delta = context.mutationDelta('order-payment', result);
  assert.equal(delta.orders.upsert[0].remark.length, longText.length + 1, 'The immediate mutation delta retains the complete submitted row');
  assert.equal(delta.orders.upsert[0].items[0].itemName, 'Historical name');
  assert.equal(context.runtimeMutationDeltaStates.has(result), false, 'The per-result delta source is released after use');
  assert.equal(result.order.remark.length, longText.length + 1);
  const replace = { orderNo: 'CACHE-5', __statePatch: { arrays: { orders: incoming } } };
  context.applyDatabaseMutationState('desktop-order-save', replace);
  bounded('statePatch arrays', context.currentState.orders);
  assert.equal(context.mutationDelta('desktop-order-save', replace).orders.upsert[0].remark.length, longText.length + 1);
  context.currentState.orders = incoming;
  context.runtimeRefresh(emptyState()); bounded('runtime refresh carries bounded rows', context.currentState.orders);
  assert.equal(context.currentState.__counts.orders, 200000, 'Cache row count must not replace authoritative database counts');
  context.runtimeRefresh({ ...emptyState(), settings: { ledgerGeneration: 'ledger-b' } });
  assert.equal(context.currentState.orders.length, 0, 'Ledger replacement drops old rows');
  context.currentState = emptyState();
  const goods = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, name: 'Goods ' + i, remark: '保留字节'.repeat(5000) }));
  const batch = { ids: goods.map(row => row.id), __statePatch: { upsert: { goods } } };
  context.applyDatabaseMutationState('desktop-goods-batch-add', batch);
  bounded('byte and count eviction for non-order rows', context.currentState.goods);
  assert.equal(context.mutationDelta('desktop-goods-batch-add', batch).goods.prepend.length, 300, 'A batch delta cannot lose committed rows evicted from the mirror');
  const updated = { ...goods[0], name: 'Most recently updated' };
  context.mergeStateRows('goods', [updated]);
  assert(context.currentState.goods.some(row => row.id === updated.id && row.name === updated.name), 'An update at the old array position is still preferred');
  bounded('updated row preference', context.currentState.goods);
  const unpaid = runtimeStateCache.orderSummary({ ...order(8), financialActive: false, financialEffective: false, collectionProcessed: false, paymentRecords: [] });
  assert.equal(unpaid.financialActive, false);
  const legacyZero = runtimeStateCache.orderSummary({ ...order(9), financialActive: undefined, accountingDate: undefined, financialDate: undefined });
  assert.equal(legacyZero.financialActive, true); assert.equal(legacyZero.accountingDate, '2026-02-01 10:00:00');
  context.currentState.__runtimeOnly = false; context.currentState.orders = [];
  context.mergeStateRows('orders', [order(10)]);
  assert.equal(context.currentState.orders[0].remark.length, longText.length + 2, 'Full compatibility state is not a runtime cache');
  report.passed = true; console.log('RUNTIME_STATE_CACHE_PASS');
} catch (error) { report.passed = false; report.error = error.stack; console.error(error.stack); process.exitCode = 1; }
finally { fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2)); console.log('Evidence: ' + root); }
