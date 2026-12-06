'use strict';
// A small real-store sequence for group scheduling and locked payment/return snapshots.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { businessDate, businessPeriod, nextNaturalMonth } = require('../src/shared/customer-commission');
const files = ['src/store.js', 'src/store/customer-commission.js', 'src/shared/mobile-order.js',
  'src/shared/customer-commission.js', 'src/store/paid-return-commission.js', 'scripts/scale200k-commission-snapshot-test.js'];
const hashes = () => Object.fromEntries(files.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
const before = hashes();
const RealDate = Date;
let clock = process.argv.find(value => value.startsWith('--clock='))?.slice(8) || new RealDate().toISOString();
assert(Number.isFinite(RealDate.parse(clock)), 'The controlled regression clock must be a valid instant');
global.Date = class ReviewDate extends RealDate {
  constructor(...args) { super(...(args.length ? args : [clock])); }
  static now() { return RealDate.now(); }
};

(async () => {
  const dir = require('./test-evidence-path').validationPath('reviews');
  fs.mkdirSync(dir, { recursive: true });
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD' });
  const { store } = f;
  const act = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const mutate = (name, payload) => store.mutateCustomerCommissionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const businessTimeZone = (await store.loadState()).settings.commissionBusinessTimeZone;
  assert(businessTimeZone, 'Use the actual fixture company business timezone');
  const today = businessDate(clock, businessTimeZone), early = nextNaturalMonth(businessPeriod(clock, businessTimeZone)) + '-01';
  const later = nextNaturalMonth(nextNaturalMonth(early.slice(0, 7))) + '-01';
  async function rule(name, percent) {
    const saved = await mutate('desktop-commission-rule-save', { name, type: 'order_tier', currencyCode: 'USD',
      businessTimeZone: 'UTC', basis: 'actual_payment', tierAlgorithm: 'volume', fulfillmentType: 'monthly',
      tiers: [{ minAmount: '0', maxAmount: null, ratePercent: percent }] });
    await mutate('desktop-commission-rule-publish', { versionId: saved.versionId, effectiveFrom: today, reason: 'Snapshot regression' });
    return saved;
  }
  const category = await act('desktop-goods-category-save', { name: 'Schedule snapshot' });
  await act('desktop-sales-rep-save', { name: 'Snapshot rep', commissionRate: 0.03, baseSalary: '0' });
  const customer = await act('desktop-customer-save', { name: 'Snapshot buyer', salesRep: 'Snapshot rep' });
  const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Snapshot item', size: '8', color: 'NATURE', originalPrice: '100', stock: 20 });
  const company = await rule('Company 1%', 1), grouped = await rule('Early group 10%', 10);
  await mutate('desktop-commission-assignment-save', { versionId: company.versionId, scopeType: 'company',
    effectiveFrom: today, replaceSameEffective: true, reason: 'Use the one percent default' });
  const first = await mutate('desktop-commission-group-save', { name: 'Early snapshot group' });
  const second = await mutate('desktop-commission-group-save', { name: 'Later snapshot group' });
  await mutate('desktop-commission-assignment-save', { versionId: grouped.versionId, scopeType: 'group', groupId: first.groupId,
    effectiveFrom: today, reason: 'Use ten percent in this group' });
  for (const schedule of [{ groupId: second.groupId, effectiveFrom: later }, { groupId: first.groupId, effectiveFrom: early }]) {
    await mutate('desktop-commission-group-member-save', { ...schedule, customerId: customer.id, businessTimeZone: 'UTC', reason: 'Out of order future schedule' });
  }
  const create = quantity => store.mutateDesktopOrderCreateInDatabase({ customer: 'Snapshot buyer', items: [{ goodsId: goods.id, quantity }], actor: 'admin', actorId: 1 });
  const pay = orderNo => store.mutateOrderPaymentInDatabase({ orderNo, cashAmount: '100', collection: true, actor: 'admin', actorId: 1 });
  clock = early + 'T12:00:00.000Z';
  const original = (await create(2)).order;
  await pay(original.orderNo);
  const firstPayment = f.readTable('order_payment').find(row => row.order_no === original.orderNo);
  assert.equal(firstPayment.commission_earned, 1000, 'The earlier group earns ten dollars on a hundred-dollar collection');
  const firstPaymentJson = JSON.stringify(firstPayment);
  const orderSnapshot = JSON.parse(f.readTable('sales_order').find(row => row.order_no === original.orderNo).payload_json).commissionRuleSnapshot;
  clock = later + 'T12:00:00.000Z';
  const following = (await create(1)).order;
  await pay(following.orderNo);
  const newPayment = f.readTable('order_payment').find(row => row.order_no === following.orderNo);
  assert.equal(newPayment.commission_earned, 100, 'The later group has no override, so new orders use the one percent company rule');
  await pay(original.orderNo);
  const originalPayments = f.readTable('order_payment').filter(row => row.order_no === original.orderNo);
  assert.equal(originalPayments.length, 2);
  assert(originalPayments.every(row => row.commission_earned === 1000), 'Later collections on the original order retain its locked rule');
  assert.equal(JSON.stringify(originalPayments.find(row => row.id === firstPayment.id)), firstPaymentJson, 'The earlier payment row stays byte-for-byte unchanged');
  assert.deepEqual(JSON.parse(f.readTable('sales_order').find(row => row.order_no === original.orderNo).payload_json).commissionRuleSnapshot, orderSnapshot);
  const returned = await act('desktop-return-save', { sourceOrderNo: original.orderNo, customer: 'Snapshot buyer',
    items: [{ goodsId: goods.id, sourceOrderLineId: original.items[0].lineId, quantity: 1, unitPrice: '100', size: '8', color: 'NATURE' }] });
  const returnRow = f.readTable('return_order').find(row => row.return_no === returned.returnNo);
  assert.equal(returnRow.commission_reversal, 1000, 'The return reverses the locked ten-percent entitlement');
  const after = hashes();
  const output = path.join(dir, 'commission-snapshot-' + new RealDate().toISOString().replace(/[:.]/g, '-') + '.json');
  const result = { passed: true, kind: 'author-regression-after-independent-finding', createdAt: new RealDate().toISOString(),
    engine: 'fixture-default', fixture: f.root, businessTimeZone, configuredBusinessDate: today, early, later, firstPaymentId: firstPayment.id,
    earlierCommissionMinor: firstPayment.commission_earned, laterNewOrderCommissionMinor: newPayment.commission_earned,
    oldOrderSecondCommissionMinor: originalPayments.find(row => row.id !== firstPayment.id).commission_earned,
    returnReversalMinor: returnRow.commission_reversal, firstPaymentUnchanged: true,
    sourceHashesBefore: before, sourceHashesAfter: after, changedDuringRun: files.filter(file => before[file] !== after[file]),
    limitation: 'Real store actions only; main-process session authorization and rendered UI are not asserted by this test.' };
  fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  console.log('SCALE200K_COMMISSION_SNAPSHOT_PASS ' + output);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => { global.Date = RealDate; });
