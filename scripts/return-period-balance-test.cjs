'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = childProcess.spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 240000
  });
  if (result.error) console.error(result.error.stack);
  process.exit(result.status ?? 1);
}

const { reconcileDeferredReturnTargets, reconcileMonthlyReturnTargets } = require('../src/store/monthly-return');
const { checksum } = require('../src/store/business-backup');
const reviewRequired = { code: 'HISTORICAL_COMMISSION_REVIEW_REQUIRED' };

function runPeriodCompatibilityCases() {
  const september = '2026-09', october = '2026-10', november = '2026-11';
  function reconcile(previous, prior, periodTargets) {
    const next = { periodTargets };
    const result = reconcileDeferredReturnTargets({ targets: [{ lineId: 'line', previous, next }],
      savedByLine: new Map([['line', { period_targets_json: JSON.stringify(prior) }]]), sourcePeriod: september, isRecoveryPeriod: period => period !== november });
    return { ...result, next };
  }
  const baseOnly = { eligibleBase: 1000 };
  for (const targets of [{}, { [september]: {}, [october]: {} }]) assert.throws(() => reconcile(baseOnly, {}, targets), reviewRequired);
  assert.throws(() => reconcile({ ...baseOnly, deferredRecovery: 10 }, {}, { [september]: {} }), reviewRequired);
  assert.deepEqual(reconcile(baseOnly, {}, { [october]: {} }).sourcePeriodDeltas, [{ period: october, baseDelta: -1000, earnedDelta: 0 }]);

  const deferred = { [september]: { deferred: 180 }, [october]: { deferred: 20 }, [november]: { deferred: 70 } };
  const replay = amount => reconcile({ deferredRecovery: amount, deferred: 270 }, deferred, structuredClone(deferred));
  assert.deepEqual(Object.values(replay(200).next.periodTargets).map(row => row.deferredRecovery), [180, 20, 0]);
  assert.throws(() => replay(199), reviewRequired);
  assert.throws(() => replay(201), reviewRequired);
  const single = reconcile({ deferred: 100, deferredRecovery: 50 }, { [september]: { deferred: 100 } }, { [september]: {} });
  assert.equal(single.deferredRecoveryDelta, -50);
  assert.equal(Object.hasOwn(single.next.periodTargets[september], 'deferredRecovery'), false);
  assert.throws(() => reconcile({ deferred: 300, deferredRecovery: 100 }, { ...deferred, [october]: { deferred: 200, deferredRecovery: 150 } }, {}), reviewRequired);

  const monthly = (previous, noPositivePayment) => reconcileMonthlyReturnTargets({ targets: [{ lineId: 'line', previous: { quantity: 1, ...previous }, next: { quantity: 0 } }],
    rule: {}, allocations: [], savedByLine: new Map(), noPositivePayment });
  assert.deepEqual(monthly({}, true).sourcePeriodDeltas, []);
  assert.throws(() => monthly({}, false), reviewRequired);
  assert.throws(() => monthly(baseOnly, true), reviewRequired);
}

async function exercise(store, read, currency, format) {
  const actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const commission = (name, payload) => store.mutateCustomerCommissionInDatabase('desktop-commission-' + name, { ...payload, ...actor });
  const unit = format === 'v1' || currency === 'XOF' ? 1 : 100;
  const OriginalDate = Date;
  let clock = OriginalDate.parse('2026-09-15T12:00:00Z');
  global.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  };
  try {
    const category = await action('desktop-goods-category-save', { name: 'Period returns' });
    await action('desktop-sales-rep-save', { name: 'Period rep', baseSalary: '0', commissionRate: 0 });
    await action('desktop-customer-save', { name: 'Period buyer', salesRep: 'Period rep', returnBalance: '0', commissionBalance: '0' });
    const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Period item', size: '8', color: 'NATURE', originalPrice: '1000', stock: 100, customerCommissionRate: 0.1 });
    const setRule = async (type, fulfillmentType, effectiveFrom, basis = 'actual_payment') => {
      const draft = effectiveFrom ? null : await commission('setup-revise', {});
      const rule = await commission('rule-save', { versionId: draft?.versionId, name: 'Period ' + type + fulfillmentType, currencyCode: currency,
        type, basis, fulfillmentType, ...(type === 'monthly_tier' ? { tierAlgorithm: 'volume', tiers: [{ minAmount: '0', maxAmount: null, ratePercent: 10 }] } : {}) });
      if (!effectiveFrom) return commission('setup-confirm', { versionId: rule.versionId, confirmed: true });
      await commission('rule-activate', { versionId: rule.versionId, effectiveFrom, reason: 'Effective test rule' });
      await commission('assignment-save', { versionId: rule.versionId, scopeType: 'customer', customerId: read('customer').find(row => row.name === 'Period buyer').id, effectiveFrom, reason: 'Effective test rule' });
      clock = OriginalDate.parse(effectiveFrom + 'T12:00:00Z');
    };
    const order = async quantity => (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Period buyer', items: [{ goodsId: goods.id, quantity }], ...actor })).order;
    const pay = (record, cashAmount, commissionDeduction = '0') => store.mutateOrderPaymentInDatabase({ orderNo: record.orderNo, parts: { cashAmount, commissionDeduction }, collection: true, ...actor });
    const refund = (record, quantity, previous = {}) => action('desktop-return-save', { customer: 'Period buyer', sourceOrderNo: record.orderNo, ...previous,
      items: [{ goodsId: goods.id, sourceOrderLineId: record.items[0].lineId, quantity, unitPrice: '1000', size: '8', color: 'NATURE' }] });
    const undo = record => action('desktop-return-delete', { id: record.id, returnNo: record.returnNo });
    const rowsFor = (table, record) => read(table).filter(row => row.order_id === record.id);
    const ledger = record => rowsFor('customer_commission_ledger', record);
    const ledgerTotals = record => {
      const rows = ledger(record);
      return Object.fromEntries(['base_amount', 'earned_amount', 'deduction_amount', 'wallet_amount', 'deferred_amount', 'recovery_amount', 'balance_delta', 'recovery_delta']
        .map(field => [field, rows.reduce((total, row) => total + row[field], 0)]));
    };
    const stateFor = record => rowsFor('commission_return_state', record)[0];
    const periodsFor = record => JSON.parse(stateFor(record).period_targets_json);
    const verifyBackup = async () => {
      const { snapshot } = await store.queryBusinessBackupSnapshot();
      assert((await store.queryBusinessBackupInfo(snapshot)).modules.commission.complete);
      return snapshot;
    };
    async function restoreHistoricalPeriods(record, periods) {
      const { snapshot } = await store.queryBusinessBackupSnapshot();
      const commissionModule = snapshot.modules.commission;
      const states = commissionModule.tables.commission_return_state.filter(row => row.order_id === record.id);
      assert.equal(states.length, 1);
      states[0].period_targets_json = JSON.stringify(periods);
      commissionModule.checksum = checksum(commissionModule.tables);
      const { checksum: oldChecksum, ...content } = snapshot;
      snapshot.checksum = checksum(content);
      assert((await store.queryBusinessBackupInfo(snapshot)).modules.commission.complete);
      await store.importStateAndAiSnapshot(snapshot.data, null, null, snapshot);
      assert.deepEqual(periodsFor(record), periods);
    }
    const withoutRecovery = periods => Object.fromEntries(Object.entries(periods).map(([period, { deferredRecovery, ...amounts }]) => [period, amounts]));

    await setRule('product_rate', 'monthly');
    const crossMonth = await order(2);
    await pay(crossMonth, '1000');
    clock = OriginalDate.parse('2026-10-05T12:00:00Z');
    await commission('period-generate', { period: '2026-09' });
    await commission('period-review', { period: '2026-09', reason: 'Verified original payment' });
    const payable = read('customer_commission_payable').find(row => row.period === '2026-09');
    await commission('payable-settle', { payableId: payable.id, settlementType: 'offline_paid', paymentChannel: 'external', externalPaymentReference: 'PERIOD-TEST-1', reason: 'Actually paid' });
    await commission('period-close', { period: '2026-09', reason: 'Closed original month' });
    await pay(crossMonth, '1000');
    const originalPayments = rowsFor('order_payment', crossMonth);
    const returned = (await refund(crossMonth, 2)).row;
    const entries = rowsFor('customer_commission_ledger', crossMonth).filter(row => row.source_type === 'return_order');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].earned_amount, -200 * unit);
    assert.equal(entries[0].deferred_amount, -100 * unit, 'Current unpaid monthly entitlement must be removed');
    assert.equal(entries[0].recovery_delta, 100 * unit, 'Only the previous paid month becomes recovery');
    assert.deepEqual(rowsFor('order_payment', crossMonth), originalPayments);
    await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
    const octoberPeriods = periodsFor(crossMonth);
    assert.deepEqual(['2026-09', '2026-10'].map(period => octoberPeriods[period].deferredRecovery), [100 * unit, 0]);
    await restoreHistoricalPeriods(crossMonth, withoutRecovery(octoberPeriods));
    clock = OriginalDate.parse('2026-11-01T12:00:00Z');
    const beforeRejection = await verifyBackup();
    const resave = row => refund(crossMonth, 2, { id: row.id, returnNo: row.returnNo });
    await assert.rejects(() => resave(returned), reviewRequired);
    await assert.rejects(() => undo(returned), reviewRequired);
    const afterRejection = await verifyBackup();
    for (const [name, module] of Object.entries(beforeRejection.modules)) assert.equal(afterRejection.modules[name].checksum, module.checksum, name + ' changed on rejection');
    await restoreHistoricalPeriods(crossMonth, octoberPeriods);
    await undo(returned);
    assert.equal(rowsFor('customer_commission_ledger', crossMonth).reduce((total, row) => total + row.recovery_delta, 0), 0);

    const recoveryBalance = () => read('customer_commission_account').find(row => row.customer_id === crossMonth.customerId && row.currency_code === currency).recovery_balance;
    const beforeLate = ledgerTotals(crossMonth), openingRecovery = recoveryBalance();
    const late = (await refund(crossMonth, 2)).row;
    const lateState = stateFor(crossMonth);
    assert.equal(lateState.deferred_recovery_amount, 200 * unit);
    assert.equal(ledger(crossMonth).at(-1).recovery_delta, 200 * unit);
    assert.equal(ledger(crossMonth).at(-1).deferred_amount, 0);
    assert.equal(recoveryBalance(), openingRecovery + 200 * unit);
    const lateEntries = ledger(crossMonth);
    const oldPeriods = withoutRecovery(periodsFor(crossMonth));
    assert.deepEqual(['2026-09', '2026-10'].map(period => oldPeriods[period].deferred), [100 * unit, 100 * unit]);
    await restoreHistoricalPeriods(crossMonth, oldPeriods);
    await resave(late);
    assert.deepEqual(['2026-09', '2026-10'].map(period => periodsFor(crossMonth)[period].deferredRecovery), [100 * unit, 100 * unit]);
    assert.deepEqual(ledger(crossMonth), lateEntries, 'Restoring the missing breakdown must not post a second recovery');
    await verifyBackup();
    await restoreHistoricalPeriods(crossMonth, oldPeriods);
    await undo(late);
    assert.equal(stateFor(crossMonth).deferred_recovery_amount, 0);
    assert.deepEqual(ledgerTotals(crossMonth), beforeLate);
    assert.deepEqual(ledger(crossMonth).slice(0, -1), lateEntries);
    assert.equal(recoveryBalance(), openingRecovery);
    assert.deepEqual(rowsFor('order_payment', crossMonth), originalPayments);
    assert.deepEqual(JSON.parse(ledger(crossMonth).at(-1).payload_json).sourcePeriodDeltas.map(row => [row.period, row.baseDelta, row.earnedDelta]).sort(),
      [['2026-09', -1000 * unit, -100 * unit], ['2026-10', -1000 * unit, -100 * unit]]);
    await verifyBackup();

    await setRule('product_rate', 'wallet', '2026-11-01');
    const earning = await order(10);
    await pay(earning, '10000');
    const mixed = await order(10);
    await pay(mixed, '9000', '1000');
    const balance = () => read('customer_commission_account').find(row => row.currency_code === currency).available_balance;
    const ledgerBalance = () => read('customer_commission_ledger').filter(row => row.currency_code === currency).reduce((total, row) => total + row.balance_delta, 0);
    assert.equal(balance(), 900 * unit);
    assert.equal(ledgerBalance(), 900 * unit);
    const mixedReturn = (await refund(mixed, 10)).row;
    assert.equal(mixedReturn.commissionBalanceRestored, 1000 * unit);
    assert.equal(balance(), 1000 * unit);
    assert.equal(ledgerBalance(), 1000 * unit, 'Restored payment tender must be present in commission balance movements');
    await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
    await undo(mixedReturn);
    assert.equal(balance(), 900 * unit);
    assert.equal(ledgerBalance(), 900 * unit);

    await setRule('product_rate', 'wallet', '2026-11-15', 'full_order_first_positive_payment');
    const firstReceipt = await order(4);
    await pay(firstReceipt, '1000');
    const firstPayments = rowsFor('order_payment', firstReceipt);
    const firstReceiptBalance = balance();
    const firstReceiptLedger = ledgerTotals(firstReceipt);
    assert.equal(firstReceiptLedger.base_amount, 4000 * unit);
    assert.equal(firstReceiptLedger.wallet_amount, 400 * unit);
    const legacyReturn = (await refund(firstReceipt, 1)).row;
    assert.equal(balance(), firstReceiptBalance - 100 * unit);
    assert.equal(ledgerTotals(firstReceipt).base_amount, 3000 * unit);
    assert.equal(stateFor(firstReceipt).deferred_amount, 0);
    await restoreHistoricalPeriods(firstReceipt, {});
    await undo(legacyReturn);
    assert.equal(ledger(firstReceipt).at(-1).base_amount, 1000 * unit);
    assert.equal(balance(), firstReceiptBalance, 'Deleting an aggregate-only wallet return restores the original customer balance');
    assert.equal(ledgerBalance(), balance(), 'Wallet account must remain conserved against customer commission ledger movements');
    assert.deepEqual(ledgerTotals(firstReceipt), firstReceiptLedger, 'Undoing the legacy return restores all original ledger totals');
    assert.deepEqual(rowsFor('order_payment', firstReceipt), firstPayments);
    assert.equal(Object.hasOwn(periodsFor(firstReceipt)['2026-11'], 'deferredRecovery'), false);
    await verifyBackup();

    await setRule('monthly_tier', 'monthly', '2026-12-01');
    const unpaid = await order(5);
    const first = (await refund(unpaid, 1)).row;
    const second = (await refund(unpaid, 1)).row;
    const edited = (await refund(unpaid, 2, { id: second.id, returnNo: second.returnNo })).row;
    assert.equal(read('sales_order').find(row => row.id === unpaid.id).arrears_amount, 2000 * unit);
    await undo(edited);
    await undo(first);
    assert.equal(read('sales_order').find(row => row.id === unpaid.id).arrears_amount, 5000 * unit);
    assert.equal(rowsFor('order_payment', unpaid).length, 0);
    assert.equal(rowsFor('customer_commission_ledger', unpaid).length, 0);
    await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  } finally {
    global.Date = OriginalDate;
  }
}

async function runCase(format, currency) {
  let fixture;
  let root;
  let store;
  const create = require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture;
  const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
  const read = table => {
    const database = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
    try {
      const statement = database.prepare('SELECT * FROM ' + table);
      try { const rows = []; while (statement.step()) rows.push(statement.getAsObject()); return rows; }
      finally { statement.free(); }
    } finally { database.close(); }
  };
  try {
    fixture = await create({ currency, native, ...(format === 'v1' ? { beforeMigration: async current => {
      store = current; root = process.env.BUSINESS_MANAGER_USER_DATA;
      await exercise(store, read, currency, format);
      const buyer = read('customer').find(row => row.name === 'Period buyer');
      return { currencyResolutions: { ['customer:' + buyer.id]: currency } };
    } } : {}) });
    store = fixture.store; root = fixture.root;
    if (format === 'v2') await exercise(store, read, currency, format);
    console.log('RETURN_PERIOD_BALANCE_PASS ' + format + ' ' + currency);
  } finally {
    if (store?.closeStoreWorkerConnections) await store.closeStoreWorkerConnections();
    if (root) {
      const resolved = fs.realpathSync(root);
      assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
      assert(path.basename(resolved).startsWith('business-manager-money-v2-runtime-'));
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
}

async function main() {
  runPeriodCompatibilityCases();
  if (process.argv[2] === '--case') return runCase(process.argv[3], process.argv[4]);
  let failures = 0;
  for (const format of ['v1', 'v2']) for (const currency of ['NGN', 'USD', 'XOF']) {
    const result = childProcess.spawnSync(process.execPath, [__filename, '--case', format, currency, ...(native ? ['--native'] : [])], {
      windowsHide: true, env: process.env, stdio: 'inherit', timeout: 60000
    });
    if (result.error) console.error(result.error.stack);
    if (result.status !== 0) failures++;
  }
  if (failures) throw new Error(failures + ' period/balance cases failed');
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
