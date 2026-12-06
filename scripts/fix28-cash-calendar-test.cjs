'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 120000
  });
  if (child.error) console.error(child.error);
  process.exit(child.status ?? 1);
}
const legacy = process.argv.includes('--v1');
const currency = process.argv.find(value => value.startsWith('--currency='))?.split('=')[1] || 'NGN';
process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = process.argv.includes('--builtin') ? '1' : '0';
const RealDate = Date;
let clock = '2026-10-31T22:59:59.000Z';
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [clock])); }
  static now() { return RealDate.parse(clock); }
};
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const checks = [], files = [];
let fixture, failure;

async function prepare() {
  if (!legacy) return require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency, native: native || process.argv.includes('--builtin') });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix28-cash-v1-'));
  Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_NEW_LEDGER_V2: '0',
    BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: native || process.argv.includes('--builtin') ? '0' : '1' });
  const originalLoad = Module._load;
  Module._load = function(name, ...args) { return name === 'electron' ? { app: { getPath: () => root } } : originalLoad.call(this, name, ...args); };
  const store = require('../src/store');
  await store.loadState();
  await store.mutateActionInDatabase('desktop-onboarding-start', { mode: 'new', ...actor });
  const initial = await store.loadState();
  await store.mutateActionInDatabase('desktop-system-record-save', { ...initial.configs.find(row => row.code === 'currency_code'), entity: 'configs', value: currency, ...actor });
  const preset = await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply', { mode: 'disabled', ...actor });
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', { versionId: preset.versionId, confirmed: true, ...actor });
  const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
  return { root, store, readTable(table) {
    const db = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
    try { const query = db.exec('SELECT * FROM ' + table)[0]; return query ? query.values.map(values => Object.fromEntries(query.columns.map((key, index) => [key, values[index]]))) : []; }
    finally { db.close(); }
  } };
}

async function main() {
  try {
    fixture = await prepare();
    const { store, readTable } = fixture;
    const input = amount => legacy ? amount : String(amount);
    const scale = !legacy && currency !== 'XOF' ? 100 : 1;
    const action = (name, payload) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
    const finance = (name, payload) => store.mutateFinanceInDatabase('desktop-finance-' + name, { ...payload, ...actor });
    await action('sales-rep-save', { name: 'Cash rep', baseSalary: input(0), commissionRate: 0 });
    await action('customer-save', { name: 'Cash buyer', salesRep: 'Cash rep' });
    const category = await action('goods-category-save', { name: 'Cash product' });
    const goods = await action('goods-save', { categoryId: category.id, name: 'Original product', size: '8', color: 'NATURE', originalPrice: input(1000), stock: 10 });
    await finance('account-save', { name: 'Cash account', accountType: 'cash', currency, openingDate: '2026-10-01', openingBalance: input(0) });
    await finance('link-toggle', { enabled: 1 });
    const accountId = readTable('finance_account')[0].id;
    const order = (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: 'Cash buyer', items: [{ goodsId: goods.id, quantity: 1 }] })).order;
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, collection: true, cashAmount: input(1000),
      paymentTenders: [{ method: '现金', amount: input(1000), financeAccountId: accountId }] });
    const originalBank = readTable('finance_transaction');
    const originalPayment = readTable('order_payment')[0];
    assert.equal(originalPayment.cash_amount, 1000 * scale);
    assert.match(originalPayment.pay_time, /^2026-10-31/);
    async function measure(label, date, expected) {
      if (legacy) {
        const data = await store.queryTodayReportData({ date });
        assert.equal(data.overview.cashReceived, expected);
        assert.equal(data.orderPaymentRows.reduce((sum, row) => sum + row.todayCashAmount, 0), expected);
        assert.equal(data.products.reduce((sum, row) => sum + row.receivedAmount, 0), expected);
        checks.push({ label, date, expected, actual: data.overview.cashReceived });
        return;
      }
      const file = path.join(fixture.root, label + '.xlsx');
      const writer = require('../src/today-report-workbook').createTodayReportWriter(file, { date, companyName: 'Cash calendar fixture', business: true, finance: true });
      try {
        const bundle = await store.queryTodayReportBundle({ date, finance: { filters: { startDate: date, endDate: date } },
          onReportBatch: batch => writer.appendBusinessBatch(batch), onLedgerBatch: (rows, metadata) => writer.appendFinanceBatch(rows, metadata) });
        await writer.finishFinance(bundle.finance);
        await writer.finalize();
      } catch (error) { await writer.abort(); throw error; }
      const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx');
      const workbook = XLSX.readFile(file);
      const dashboard = require('./fixtures/report-workbook.cjs').readReportDashboard(XLSX, workbook.Sheets['今日汇总']);
      const summary = dashboard.find(row => row['指标'] === '今日现金实收' && row['币种'] === currency);
      const rows = name => XLSX.utils.sheet_to_json(workbook.Sheets[name], { range: 3, raw: true });
      const businessCash = rows('订单与收款').reduce((sum, row) => sum + Number(row['今日现金实收'] || 0), 0);
      const bankCash = rows('收入明细').reduce((sum, row) => sum + Number(row['金额'] || 0), 0);
      assert.equal(Number(summary?.['数值'] || 0), expected);
      assert.equal(businessCash, expected);
      assert.equal(bankCash, expected);
      checks.push({ label, date, expected, businessCash, bankCash });
      files.push(file);
    }
    await measure('original', '2026-10-31', 1000);
    await store.mutateDesktopOrderDeleteInDatabase({ ...actor, id: order.id, orderNo: order.orderNo, reason: 'Operating correction without cash refund' });
    await measure('deleted-original-date', '2026-10-31', 1000);
    clock = '2026-10-31T23:00:01.000Z';
    await store.mutateDesktopOrderRestoreInDatabase({ ...actor, id: order.id, orderNo: order.orderNo, reason: 'Restored without receiving new cash' });
    await measure('restored-current-date', '2026-11-01', 0);
    await measure('restored-original-date', '2026-10-31', 1000);
    assert.deepEqual(readTable('finance_transaction'), originalBank);
    assert.deepEqual(readTable('order_payment').find(row => row.id === originalPayment.id), originalPayment);
    assert.equal(readTable('goods').find(row => row.id === goods.id).stock, 9);
    assert(readTable('audit_log').length > 0);
  } catch (error) { failure = error; }
  finally {
    global.Date = RealDate;
    try { await fixture?.store.closeStoreWorkerConnections(); } catch (error) { failure ||= error; }
    if (fixture) fs.writeFileSync(path.join(fixture.root, 'cash-calendar.json'), JSON.stringify({ passed: !failure, legacy, currency, checks, files, error: failure?.stack }, null, 2));
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ root: fixture.root, legacy, currency, checks, files }));
  console.log('FIX28_CASH_CALENDAR_PASS');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
