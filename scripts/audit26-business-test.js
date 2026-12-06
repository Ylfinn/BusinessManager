const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const native = process.argv.includes('--native'), mode = process.argv.find(arg => arg.startsWith('--case='))?.slice(7);
if (native && !process.versions.electron) {
  const result = spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
const output = process.env.BUSINESS_MANAGER_AUDIT26_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-audit26-business-'));
async function run() {
  if (!mode) {
    for (const value of ['fx','zero','calendar','empty']) {
      const result = spawnSync(process.execPath, [__filename, `--case=${value}`, ...(native ? ['--native'] : [])],
        { env: { ...process.env, BUSINESS_MANAGER_AUDIT26_EVIDENCE: output }, windowsHide: true, stdio: 'inherit' });
      assert.equal(result.status, 0, `${value} failed`);
    }
    console.log(`AUDIT26_BUSINESS_PASS ${native ? 'native' : 'sqljs'} ${output}`); return;
  }
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: mode === 'fx' ? 'USD' : 'NGN', native });
  const store = f.store, actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
  const evidence = { engine: native ? 'native' : 'sqljs', mode, database: f.file, checks: [] };
  const snapshot = tables => Object.fromEntries(tables.map(table => [table, f.readTable(table)]));
  const noWriteTables = ['business_no_counter','dashboard_revision','audit_log','finance_transaction','order_payment','customer_commission_ledger'];
  if (mode === 'fx') {
    const finance = (action, payload) => store.mutateFinanceInDatabase(action, { ...payload, ...actor });
    for (const [name, currency, openingBalance] of [['USD cash','USD','100'],['XOF cash','XOF','0'],['CNY cash','CNY','0']]) {
      await finance('desktop-finance-account-save', { name, currency, openingBalance, accountType: 'cash', openingDate: '2026-01-01' });
    }
    const accounts = f.readTable('finance_account'), id = currency => accounts.find(row => row.currency === currency).id;
    const transfer = { fromAccountId: id('USD'), toAccountId: id('XOF'), amount: '12.34', exchangeRate: '600', targetAmount: '7404', note: 'Independent formula: 1234 / 100 * 600 = 7404' };
    await finance('desktop-finance-transfer-post', transfer);
    let before = snapshot(noWriteTables);
    await assert.rejects(finance('desktop-finance-transfer-post', { ...transfer, targetAmount: '740400' }));
    assert.deepEqual(snapshot(noWriteTables), before, 'wrong currency factor must roll back every write');
    const half = { ...transfer, toAccountId: id('CNY'), amount: '1.00', exchangeRate: '0.145', targetAmount: '0.15' };
    await finance('desktop-finance-transfer-post', half);
    before = snapshot(noWriteTables);
    await assert.rejects(finance('desktop-finance-transfer-post', { ...half, targetAmount: '0.14' }));
    assert.deepEqual(snapshot(noWriteTables), before, 'wrong exact half cannot occupy a number or audit row');
    const rows = f.readTable('finance_transaction');
    assert.deepEqual(rows.map(row => [row.currency, row.amount, row.transaction_type]),
      [['USD',1234,'transfer_out'],['XOF',7404,'transfer_in'],['USD',100,'transfer_out'],['CNY',15,'transfer_in']]);
    assert.deepEqual(rows.map(row => JSON.parse(row.payload_json).exchangeRateExact), ['600','600','0.145','0.145']);
    evidence.transactions = rows;
    evidence.checks.push('currency factors, exact half, exact rate persisted, rejection atomicity');
  } else if (mode === 'zero') {
    const act = (action, payload) => store.mutateActionInDatabase(action, { ...payload, ...actor });
    const category = await act('desktop-goods-category-save', { name: 'Zero-value event' });
    await act('desktop-sales-rep-save', { name: 'Rep', baseSalary: '0', commissionRate: 0 });
    await act('desktop-customer-save', { name: 'Buyer', salesRep: 'Rep', returnBalance: '0', commissionBalance: '0' });
    const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Free goods', size: '8', color: 'NATURE', originalPrice: '0', stock: 10 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Buyer', items: [{ goodsId: goods.id, quantity: 2 }], ...actor })).order;
    const totals = () => ({ orders: f.readTable('money_financial_event').reduce((sum, row) => sum + row.order_count, 0),
      quantity: f.readTable('money_goods_event').reduce((sum, row) => sum + row.quantity, 0) });
    assert.deepEqual(totals(), { orders: 0, quantity: 0 }, 'unpaid submission is outside finances');
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '0', collection: true, ...actor });
    assert.deepEqual(totals(), { orders: 1, quantity: 2 });
    const request = { id: order.id, orderNo: order.orderNo, reason: 'Incorrect free order', ...actor };
    await store.mutateDesktopOrderDeleteInDatabase(request);
    assert.deepEqual(totals(), { orders: 0, quantity: 0 });
    await store.mutateDesktopOrderRestoreInDatabase(request);
    assert.deepEqual(totals(), { orders: 1, quantity: 2 });
    const before = snapshot(noWriteTables);
    await assert.rejects(store.mutateDesktopOrderRestoreInDatabase(request));
    assert.deepEqual(snapshot(noWriteTables), before);
    assert.deepEqual(totals(), { orders: 1, quantity: 2 });
    assert.equal(f.readTable('goods').find(row => row.id === goods.id).stock, 8);
    assert(f.readTable('customer_commission_ledger').every(row => Number(row.earned_amount) === 0));
    evidence.financialEvents = f.readTable('money_financial_event'); evidence.goodsEvents = f.readTable('money_goods_event');
    evidence.checks.push('unpaid excluded; zero collection counts; delete/restore once; stock/commission');
  } else if (mode === 'calendar') {
    const save = await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save', { name: 'Calendar', currencyCode: 'NGN',
      type: 'monthly_tier', basis: 'actual_payment', fulfillmentType: 'monthly', tierAlgorithm: 'volume', tiers: [{ minAmount: '0', maxAmount: null, ratePercent: 10 }], ...actor });
    const before = snapshot([...noWriteTables, 'commission_rule_version','commission_rule_assignment']);
    for (const effectiveFrom of ['2027-13-01','2027-02-30','2027-00-01','not-a-date']) {
      await assert.rejects(store.mutateCustomerCommissionInDatabase('desktop-commission-rule-activate', { versionId: save.versionId, effectiveFrom, reason: 'Calendar evidence', ...actor }), { code: 'COMMISSION_EFFECTIVE_DATE_INVALID' });
      assert.deepEqual(snapshot([...noWriteTables, 'commission_rule_version','commission_rule_assignment']), before);
    }
    assert.equal(require('../src/shared/business-time').calendarDate('2028-02-29'), '2028-02-29');
    assert.throws(() => require('../src/shared/business-time').calendarDate('2027-02-29'));
    evidence.checks.push('invalid month/day/input rejected atomically; leap year accepted');
  } else if (mode === 'empty') {
    for (const module of ['dailySales','salesRanking','commissionStats','salesRepStats']) {
      const result = await store.queryDatabaseStats({ module, filters: { period: '2099-01', search: 'NoMatchingCustomer' }, page: 1, pageSize: 30 });
      const wire = require('../src/shared/money-wire').envelope(result, 'NGN');
      assert.equal(result.total, 0); evidence.checks.push({ module, summary: wire.data?.summary || wire.summary });
    }
  } else throw Error('Unknown test case');
  fs.writeFileSync(path.join(output, `${mode}-${evidence.engine}.json`), JSON.stringify(evidence, null, 2));
  console.log(`${mode} ${evidence.engine} passed`);
}
run().catch(error => { console.error(error.stack); process.exitCode = 1; });
