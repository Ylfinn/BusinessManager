'use strict';
const assert = require('node:assert/strict');
const { createHistoryRepairService } = require('../src/store/history-repair');

// Exercise the final writer boundary without touching a database. The worker
// integration suite separately proves evidence, revisions and atomic rollback.
const writes = [];
const db = { run(sql, params) { writes.push({ sql, params }); } };
const service = createHistoryRepairService(() => [], (_db, sql, _params, fallback) =>
  sql.includes('amount_format_version') ? 1 : fallback);
const base = {
  type: 'commission-correction', money: false, metadataOnly: true, orderId: 7,
  earnedDelta: 0, instantDelta: 0, walletLedgerDelta: 0, deferredDelta: 0,
  balanceDelta: 0, recoveryDelta: 0, returnCreditAdjustment: 0,
  before: { availableBalance: 11, recoveryBalance: 4, reversedAmount: 0 },
  after: { availableBalance: 11, recoveryBalance: 4, reversedAmount: 0 },
  corrections: [{ paymentEventKey: 'original-payment', lineId: 'original-line', earned: 100,
    instantDeduction: 0, walletCredit: 0, deferred: 100, recoveryApplied: 0 }],
  targets: [{ lineId: 'original-line', quantity: 0, earned: 0, instantDeduction: 0,
    walletCredit: 0, deferred: 0, recoveryApplied: 0, eligibleBase: 0 }]
};
const clone = () => structuredClone(base);
const mutations = [
  proposal => { delete proposal.metadataOnly; },
  proposal => { delete proposal.returnCreditAdjustment; },
  proposal => { proposal.earnedDelta = null; },
  proposal => { proposal.earnedDelta = '0'; },
  proposal => { proposal.earnedDelta = NaN; },
  proposal => { proposal.earnedDelta = Infinity; },
  proposal => { proposal.walletLedgerDelta = 1; },
  proposal => { proposal.walletDelta = 1; },
  proposal => { proposal.returnCreditAdjustment = 1; },
  proposal => { proposal.baseAmount = 1; },
  proposal => { proposal.offlineDelta = 1; },
  proposal => { proposal.after.availableBalance += 1; },
  proposal => { proposal.before.reversedAmount = undefined; proposal.after.reversedAmount = undefined; }
];
for (const mutate of mutations) {
  const proposal = clone(); mutate(proposal);
  assert.throws(() => service.apply(db, { proposal, reason: 'review' }, 'repair', 'fixture'),
    { code: 'HISTORICAL_REPAIR_CONFLICT' });
  assert.equal(writes.length, 0, 'an invalid zero claim must fail before any writer is called');
}
const result = service.apply(db, { proposal: clone(), reason: 'review' }, 'repair', 'fixture');
assert.equal(result.money, false);
assert.equal(result.metadataOnly, true);
assert.equal(result.recordedAllocationCount, 1);
assert.equal(result.recordedTargetCount, 1);
assert.equal(result.ledgerId, undefined);
assert.equal(result.adjustmentNo, undefined);
assert.equal(writes.length, 2);
assert(writes[0].sql.startsWith('INSERT INTO commission_allocation_correction'));
assert(writes[1].sql.startsWith('INSERT INTO commission_return_state'));

// Even an existing 950 calculation cannot turn V1's hundred-naira rounding
// into a new allocation version: the computed channels must preserve ledger
// totals before a metadata-only proposal can exist.
const fs = require('node:fs'), path = require('node:path'), { DatabaseSync } = require('node:sqlite');
const memory = new DatabaseSync(':memory:');
try {
  memory.exec(fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8'));
  const query = (_db, sql, params = {}) => {
    const statement = memory.prepare(sql); statement.setAllowUnknownNamedParameters(true);
    return Object.keys(params).length ? statement.all(params) : statement.all();
  };
  const value = (_db, sql, params = {}, fallback = null) => Object.values(query(_db, sql, params)[0] || {})[0] ?? fallback;
  const adapter = {
    exec(sql, params = {}) { const data = query(this, sql, params); return data.length
      ? [{ columns: Object.keys(data[0]), values: data.map(Object.values) }] : []; },
    run(sql, params = {}) { const statement = memory.prepare(sql); statement.setAllowUnknownNamedParameters(true);
      return Object.keys(params).length ? statement.run(params) : statement.run(); }
  };
  const focus = require('./legacy-commission-backfill-test.cjs').seedFixture(adapter, query, value).records[1];
  const payment = query(adapter, 'SELECT * FROM order_payment WHERE id=$id', { $id: focus.paymentId })[0];
  const orderRow = query(adapter, 'SELECT * FROM sales_order WHERE id=$id', { $id: focus.orderId })[0];
  const record = JSON.parse(payment.payload_json), order = JSON.parse(orderRow.payload_json);
  Object.assign(record, { commissionCalculation: { amount: 950, baseAmount: 19000 }, commissionEarned: 950, commissionDeferred: 950 });
  record.allocations = record.allocations.map(entry => ({ ...entry, commissionEarned: 950, commissionDeferred: 950 }));
  order.paymentRecords = [record];
  adapter.run('UPDATE order_payment SET commission_earned=950,commission_deferred=950,payload_json=$json WHERE id=$id',
    { $id: focus.paymentId, $json: JSON.stringify(record) });
  adapter.run('UPDATE sales_order SET payload_json=$json WHERE id=$id', { $id: focus.orderId, $json: JSON.stringify(order) });
  adapter.run('UPDATE order_payment_item_allocation SET commission_earned=950,commission_deferred=950,payload_json=$json WHERE payment_id=$id',
    { $id: focus.paymentId, $json: JSON.stringify(record.allocations[0]) });
  adapter.run('UPDATE customer_commission_ledger SET payment_id=$payment WHERE id=$id', { $id: focus.ledgerId, $payment: focus.paymentId });
  const ledgerBefore = query(adapter, 'SELECT * FROM customer_commission_ledger WHERE id=$id', { $id: focus.ledgerId })[0];
  const diagnosis = createHistoryRepairService(query, value).diagnose(adapter, 'return-commission:' + focus.orderId);
  assert.equal(diagnosis.proposal, null);
  assert.match(diagnosis.reason, /商品分摊结果与原台账/);
  assert.equal(diagnosis.evidence.paymentLedgerChecks[0].reason, '');
  assert.equal(diagnosis.evidence.pendingLegacyRepairs.length, 0);
  assert.deepEqual(query(adapter, 'SELECT * FROM customer_commission_ledger WHERE id=$id', { $id: focus.ledgerId })[0], ledgerBefore);
  assert.equal(value(adapter, 'SELECT COUNT(*) FROM commission_allocation_correction', {}, 0), 0);
  assert.equal(value(adapter, 'SELECT COUNT(*) FROM commission_return_state', {}, 0), 0);
} finally { memory.close(); }
console.log(JSON.stringify({ name: 'history-repair-metadata-guard', passed: true,
  invalidZeroClaims: mutations.length, metadataWrites: writes.length, v1Existing950CalculationBlocked: true }));
