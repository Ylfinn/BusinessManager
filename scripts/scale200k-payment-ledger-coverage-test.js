'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { businessDate } = require('../src/shared/customer-commission');
const RealDate = Date;
const controlledClock = process.argv.find(value => value.startsWith('--clock='))?.slice(8);
if (controlledClock) {
  assert(Number.isFinite(RealDate.parse(controlledClock)));
  global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [controlledClock])); }
    static now() { return RealDate.now(); }
  };
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD' });
  const act = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const commission = (name, payload) => f.store.mutateCustomerCommissionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const category = await act('desktop-goods-category-save', { name: 'Ledger coverage' });
  await act('desktop-sales-rep-save', { name: 'Coverage rep', commissionRate: 0, baseSalary: '0' });
  const customer = await act('desktop-customer-save', { name: 'Coverage buyer', salesRep: 'Coverage rep' });
  const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Coverage item', size: '8', color: 'NATURE', originalPrice: '100', stock: 10 });
  const rule = await commission('desktop-commission-rule-save', { name: 'Ten percent deferred', type: 'order_tier', basis: 'actual_payment',
    fulfillmentType: 'monthly', currencyCode: 'USD', tiers: [{ minAmount: '0', maxAmount: null, ratePercent: 10 }] });
  const businessTimeZone = (await f.store.loadState()).settings.commissionBusinessTimeZone;
  assert(businessTimeZone, 'Use the actual fixture company business timezone');
  const today = businessDate(new Date(), businessTimeZone);
  await commission('desktop-commission-rule-publish', { versionId: rule.versionId, effectiveFrom: today, reason: 'Ledger coverage check' });
  await commission('desktop-commission-assignment-save', { versionId: rule.versionId, scopeType: 'company', effectiveFrom: today, replaceSameEffective: true, reason: 'Ledger coverage check' });
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ customer: 'Coverage buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin', actorId: 1 })).order;
  await f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '0', collection: true, actor: 'admin', actorId: 1 });
  await f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '100', collection: true, actor: 'admin', actorId: 1 });
  const payment = f.readTable('order_payment').find(row => row.order_no === order.orderNo && row.commission_deferred > 0);
  assert.equal(payment.commission_deferred, 1000);
  await f.store.mutateDesktopOrderDeleteInDatabase({ orderNo: order.orderNo, reason: 'Coverage lifecycle regression', actor: 'admin', actorId: 1 });
  await f.store.queryBusinessBackupSnapshot();
  await f.store.mutateDesktopOrderRestoreInDatabase({ orderNo: order.orderNo, reason: 'Coverage lifecycle regression', actor: 'admin', actorId: 1 });
  const backup = await f.store.queryBusinessBackupSnapshot();
  await f.store.queryBusinessBackupInfo(backup.snapshot);
  const damaged = structuredClone(backup.snapshot), module = damaged.modules.commission;
  const removed = module.tables.customer_commission_ledger.filter(row => row.payment_id === payment.id && row.source_type === 'order_payment');
  assert.equal(removed.length, 1, 'Fixture must have the genuine original payment ledger row');
  module.tables.customer_commission_ledger = module.tables.customer_commission_ledger.filter(row => !removed.includes(row));
  module.counts.customer_commission_ledger = module.tables.customer_commission_ledger.length;
  const { checksum } = require('../src/store/business-backup');
  module.checksum = checksum(module.tables);
  const { checksum: previous, ...content } = damaged;
  damaged.checksum = checksum(content);
  let validationError, imported = false;
  try { await f.store.queryBusinessBackupInfo(damaged); }
  catch (error) { validationError = { code: error.code, message: error.message }; }
  const voided = structuredClone(backup.snapshot);
  voided.modules.commission.tables.customer_commission_ledger.find(row => row.id === removed[0].id).status = 'void';
  voided.modules.commission.checksum = checksum(voided.modules.commission.tables);
  const { checksum: oldChecksum, ...voidedContent } = voided;
  voided.checksum = checksum(voidedContent);
  let voidError;
  try { await f.store.queryBusinessBackupInfo(voided); } catch (error) { voidError = { code: error.code, message: error.message }; }
  const relabeled = structuredClone(backup.snapshot);
  const relabeledEntry = relabeled.modules.commission.tables.customer_commission_ledger.find(row => row.id === removed[0].id);
  relabeledEntry.event_type = 'legacy_payment_earned';
  relabeledEntry.earned_amount = 0;
  relabeledEntry.deferred_amount = 0;
  relabeled.modules.commission.checksum = checksum(relabeled.modules.commission.tables);
  const { checksum: relabeledOldChecksum, ...relabeledContent } = relabeled;
  relabeled.checksum = checksum(relabeledContent);
  let relabeledError;
  try { await f.store.queryBusinessBackupInfo(relabeled); } catch (error) { relabeledError = { code: error.code, message: error.message }; }
  if (!validationError) {
    await f.store.importStateAndAiSnapshot(null, null, null, damaged, { audit: { action: 'scale200k-coverage-probe', actor: 'admin', entityType: 'backup' } });
    imported = true;
  }
  const report = await f.store.queryDatabaseList({ module: 'commissionCustomerSummary', filters: { customerId: customer.id, currencyCode: 'USD' } });
  const dir = require('./test-evidence-path').validationPath('reviews');
  fs.mkdirSync(dir, { recursive: true });
  const output = path.join(dir, 'payment-ledger-coverage-' + new RealDate().toISOString().replace(/[:.]/g, '-') + '.json');
  const files = ['src/store.js', 'src/store/money-v2-integrity.js', 'src/store/business-backup.js', 'src/store/money-migration.js', 'scripts/scale200k-payment-ledger-coverage-test.js'];
  const evidence = { kind: 'author-regression-after-independent-finding', createdAt: new RealDate().toISOString(), fixture: f.root, businessTimeZone, configuredBusinessDate: today, validationError, voidError, relabeledError, imported,
    zeroCollectionAndDeletedRestoredBackupsAccepted: true,
    removedLedgerId: removed[0].id, paymentDeferredMinor: f.readTable('order_payment').find(row => row.id === payment.id).commission_deferred,
    reportedDeferredMinor: report.rows[0]?.deferredAmount, reportedEarnedMinor: report.rows[0]?.earnedAmount,
    hashes: Object.fromEntries(files.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', name))).digest('hex')])) };
  fs.writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ output, ...evidence, hashes: undefined }, null, 2));
  assert(validationError, 'A posted payment cannot lose its matching commission ledger in a complete backup');
  assert(voidError, 'A posted payment cannot void its commission entitlement independently');
  assert(relabeledError, 'Relabeling a current payment ledger as legacy must not erase its earned/deferred amounts');
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => { global.Date = RealDate; });
