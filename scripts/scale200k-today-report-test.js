'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, '--native'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
const repository = path.resolve(__dirname, '..'), root = require('./test-evidence-path').validationPath('today-report-v2');
fs.mkdirSync(root, { recursive: true }); const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-today-report-ledger-'));
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1'; process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = native ? '0' : '1'; process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
const config = path.join(root, 'release.json'); fs.writeFileSync(config, JSON.stringify({ dataContract: require('../src/shared/update-data-contract').contractForMode('v2') }));
process.env.BUSINESS_MANAGER_RELEASE_CONFIG = config;
const app = { isPackaged: false, getVersion: () => '0.0.0-report-test', getAppPath: () => repository, getPath: name => name === 'userData' ? dataRoot : root };
const previousLoad = Module._load; Module._load = function(name, ...args) { return name === 'electron' ? { app } : previousLoad.call(this, name, ...args); };
const store = require('../src/store/desktop-store'), { DatabaseSync } = require('node:sqlite');
const { createTodayReportWriter, moneyCell, BUSINESS, FINANCE } = require('../src/today-report-workbook');
const sourceFiles = ['src/store.js','src/main.js','src/store/today-report.js','src/store/finance-ledger.js','src/today-report-workbook.js','src/store/desktop-store.js','src/store/worker-adapter.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, file))).digest('hex')]));
const evidence = { kind: 'real-worker-v2-today-report-regression', engine: native ? 'native' : 'builtin', root, dataRoot, startedAt: new Date().toISOString(), beforeHashes: hashes(), checks: [] };
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const context = { system: true, actorKey: 'today-report-test', sessionGeneration: 'today-report-test', assertCurrent() {} };
const call = (method, ...args) => store.withStoreRequestContext(context, () => store[method](...args));
const act = (name, payload) => call('mutateActionInDatabase', name, { ...payload, ...actor });
const finance = (name, payload) => call('mutateFinanceInDatabase', 'desktop-finance-' + name, { ...payload, ...actor });
const sql = query => { const db = new DatabaseSync(path.join(dataRoot, 'business-manager.sqlite'), { readOnly: true }); try { return db.prepare(query).all().map(row => ({ ...row })); } finally { db.close(); } };
const check = name => evidence.checks.push({ name, passed: true });

(async () => {
  try {
    store.configureDesktopStore({ onRuntimeState() {} }); await store.startStoreWorkers();
    const initial = await call('queryRuntimeState'), currencyConfig = initial.configs.find(row => row.code === 'currency_code');
    const setup = async currency => {
      try { await act('desktop-system-record-save', { ...currencyConfig, entity: 'configs', value: currency }); }
      catch (error) {
        if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
        const closed = await store.closeStoreWorkers(); assert.equal(closed.closed,true); assert.equal(closed.acknowledged.length,3);
        require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(path.join(dataRoot,'business-manager.sqlite'),currency);
        await store.startStoreWorkers();
      }
      const draft = await call('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', { mode: 'disabled', ...actor });
      await call('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', { versionId: draft.versionId, confirmed: true, ...actor });
    };
    await setup('USD');
    const category = await act('desktop-goods-category-save', { name: 'Report regression' });
    await act('desktop-sales-rep-save', { name: 'Report A', baseSalary: '0', commissionRate: 0 });
    await act('desktop-customer-save', { name: 'Same customer', salesRep: 'Report A' });
    const fixtures = [];
    for (const [currency, amount, minor, size] of [['USD','12.34',1234,'8'],['NGN','100',10000,'10']]) {
      if (currency !== 'USD') await setup(currency);
      const goods = await act('desktop-goods-save', { categoryId: category.id, name: currency + ' original', size, color: 'NATURE', originalPrice: amount, stock: 20 });
      const order = (await call('mutateDesktopOrderCreateInDatabase', { customer: 'Same customer', items: [{ goodsId: goods.id, quantity: 1 }], ...actor })).order;
      assert.equal(order.orderAmount, minor);
      await call('mutateOrderPaymentInDatabase', { orderNo: order.orderNo, cashAmount: amount, collection: true, ...actor });
      await finance('account-save', { name: currency + ' report account', accountType: 'bank', bankName: 'Example Bank', accountNumber: '1234567890', currency, openingDate: '2026-09-01', openingBalance: '0' });
      const account = sql('SELECT id,currency FROM finance_account').find(row => row.currency === currency);
      const categoryId = (await call('queryDatabaseList', { module: 'financeCategories', filters: { direction: 'income', manualOnly: true }, pageSize: 100 })).rows[0].id;
      const day = sql('SELECT accounting_date FROM sales_order WHERE id=' + order.id)[0].accounting_date.slice(0, 10);
      await finance('transaction-post', { accountId: account.id, currency, amount, transactionType: 'income', categoryId, occurredAt: day, note: 'Report regression evidence' });
      fixtures.push({ currency, amount, minor, goodsId: goods.id, orderId: order.id, orderNo: order.orderNo, accountId: account.id });
    }
    const date = sql('SELECT accounting_date FROM sales_order ORDER BY id LIMIT 1')[0].accounting_date.slice(0, 10);
    const data = await call('queryTodayReportData', { date, scopeSalesReps: null });
    assert.equal(data.amountFormatVersion, 2); assert.equal(data.amountEncoding, 'decimal'); assert.equal(data.overview, null);
    assert.equal(data.overviewByCurrency.find(row => row.currencyCode === 'USD').salesAmount, '12.34');
    assert.equal(data.overviewByCurrency.find(row => row.currencyCode === 'NGN').salesAmount, '100.00');
    assert.equal(data.customers.length, 2, 'Same customer has separate currency rows');
    assert.equal(data.orders.find(row => row.currencyCode === 'USD').paidAmount, '12.34');
    check('typed-major-decimals-and-no-cross-currency-sum');
    for (const currencyCode of ['USD','NGN']) {
      const selected = await call('queryDatabaseList', { module: 'orderManage', filters: { currencyCode }, summaryOnly: true, page: 1, pageSize: 30 });
      assert.equal(selected.total, 1); assert.equal(selected.rows.length, 1); assert.equal(selected.rows[0].currencyCode, currencyCode);
      assert.equal(selected.summary.byCurrency.length, 1); assert.equal(selected.summary.byCurrency[0].currencyCode, currencyCode);
    }
    check('desktop-currency-filter-applies-before-page-and-summary');
    const batches = [];
    const metadata = await call('queryTodayReportData', { date, scopeSalesReps: ['Report A'], batchSize: 1, onReportBatch: async batch => batches.push(batch) });
    assert(metadata.streamed); assert.equal(metadata.orders, undefined); assert.equal(metadata.products, undefined);
    assert(batches.length > 6 && batches.every(batch => batch.rows.length <= 1));
    for (const section of Object.keys(BUSINESS)) assert.deepEqual(batches.filter(batch => batch.section === section).flatMap(batch => batch.rows), data[section]);
    check('real-worker-batches-match-collected-small-report');
    for (const scopeSalesReps of [[], ['Report B']]) {
      const denied = await call('queryTodayReportData', { date, scopeSalesReps });
      assert.equal(denied.orders.length, 0); assert.equal(denied.customers.length, 0); assert.equal(denied.products.length, 0);
    }
    await assert.rejects(call('queryTodayReportData', { date, scopeSalesReps: 'Report A' }), { code: 'REPORT_SCOPE_INVALID' });
    check('sales-scope-empty-other-and-invalid');
    let observed = 0;
    await assert.rejects(call('queryTodayReportData', { date, onReportBatch: async () => { observed++; throw Error('Independent callback cancellation'); } }), /Independent callback cancellation/);
    assert.equal(observed, 1);
    assert.equal((await call('queryTodayReportData', { date })).orders.length, 2, 'A cancelled report releases its read transaction and temporary tables');
    check('cancelled-stream-releases-reader');
    const usd = fixtures.find(row => row.currency === 'USD');
    const limitedRole = await act('desktop-role-save', { name: 'Report limited', code: 'report_limited', scope: '全部', dataScopeSalesReps: [],
      dataScopeFinanceAccounts: [usd.accountId], permissions: ['reportStats','financeExport'] });
    const workbookFile = path.join(root, 'today-v2-combined.xlsx'), writer = createTodayReportWriter(workbookFile, { date, finance: true });
    try {
      await call('queryTodayReportData', { date, onReportBatch: batch => writer.appendBusinessBatch(batch) });
      const financial = await call('queryFinanceReportData', { filters: { dateFrom: date, dateTo: date }, financeRoleId: limitedRole.id,
        allowedAccountIds: [usd.accountId], fullAccount: false, onLedgerBatch: (rows, meta) => writer.appendFinanceBatch(rows, meta) });
      assert.deepEqual(financial.accounts.map(row => row.currency), ['USD']);
      await writer.finishFinance(financial); await writer.finalize();
    } catch (error) { writer.abort(); throw error; }
    const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx'), workbook = XLSX.readFile(workbookFile, { cellNF: true, cellText: true });
    assert.deepEqual(workbook.SheetNames, [...Object.values(BUSINESS), ...Object.values(FINANCE)].map(sheet => sheet.name));
    const rows = name => XLSX.utils.sheet_to_json(workbook.Sheets[name], { range: 3, raw: true });
    const sales = require('./fixtures/report-workbook.cjs').readReportDashboard(XLSX, workbook.Sheets['今日汇总']).filter(row => row['指标'] === '今日销售额');
    assert.equal(sales.find(row => row['币种'] === 'USD')['数值'], 12.34);
    assert.equal(sales.find(row => row['币种'] === 'NGN')['数值'], 100);
    const income = rows('收入明细'); assert.equal(income.length, 1); assert.equal(income[0]['金额'], 12.34);
    const usdCell = Object.values(workbook.Sheets['收入明细']).find(cell => cell && cell.v === 12.34);
    assert.equal(usdCell.w, '12.34'); assert.equal(usdCell.t, 'n');
    assert.equal(rows('账户余额')[0]['账号'], '****7890');
    assert.equal(moneyCell('90071992547409.91', 'USD').value, '90071992547409.91', 'Amounts beyond Excel numeric precision remain exact text');
    assert.equal(moneyCell('1000', 'XOF').numFmt, '#,##0;[Red]-#,##0');
    evidence.workbook = { file: workbookFile, sheets: workbook.SheetNames, overview: sales, income, usdCell };
    check('streaming-xlsx-exact-money-currency-and-account-masking');
    const ngn = fixtures.find(row => row.currency === 'NGN');
    const zero = (await call('mutateDesktopOrderCreateInDatabase', { customer: 'Same customer', items: [{ goodsId: ngn.goodsId, quantity: 1 }], ...actor })).order;
    await call('mutateOrderPaymentInDatabase', { orderNo: zero.orderNo, cashAmount: '0', collection: true, ...actor });
    const afterZero = await call('queryTodayReportData', { date });
    const ngnOverview = afterZero.overviewByCurrency.find(row => row.currencyCode === 'NGN');
    assert.equal(ngnOverview.orderCount, 2); assert.equal(ngnOverview.cashReceived, '100.00');
    assert.equal(afterZero.orderPaymentRows.find(row => row.orderNo === zero.orderNo).todayReceivedAmount, '0.00');
    check('recorded-zero-collection-remains-effective-with-zero-receipt');
    const originalName = sql('SELECT item_name FROM sales_order_item WHERE order_id=' + ngn.orderId)[0].item_name;
    assert(afterZero.products.some(row => row.goodsId === ngn.goodsId && row.itemName === originalName));
    check('persisted-product-name-preserved-in-report');
    const originalLine = sql('SELECT line_id,size,color FROM sales_order_item WHERE order_id=' + ngn.orderId)[0];
    await act('desktop-return-save', { sourceOrderNo: ngn.orderNo, customer: 'Same customer',
      items: [{ goodsId: ngn.goodsId, sourceOrderLineId: originalLine.line_id, quantity: 1, unitPrice: '100', size: originalLine.size, color: originalLine.color }] });
    const returned = await call('queryTodayReportData', { date });
    assert.equal(returned.returnItems.length, 1); assert.equal(returned.returnItems[0].currencyCode, 'NGN'); assert.equal(returned.returnItems[0].amount, '100.00');
    assert.deepEqual(['grossReturnAmount','receivableReduction','returnAccountCreditAmount','offlineRefundAmount','commissionBenefitRetained','commissionBalanceRestored']
      .map(field => returned.returnItems[0][field]), ['100.00','0.00','100.00','0.00','0.00','0.00'],
      'return lines must expose a distinct and reconcilable settlement breakdown');
    assert.equal(returned.overviewByCurrency.find(row => row.currencyCode === 'NGN').returnAmount, '100.00');
    const noEvents = await call('queryTodayReportData', { date: '2099-01-01' });
    assert.equal(noEvents.returnItems.length, 0); assert.equal(noEvents.orders.length, 0); assert.equal(noEvents.overview.salesAmount, '0.00');
    check('dated-return-details-and-empty-report-zero-metrics');
    const lastSupportedDay = require('../src/shared/business-time').calendarDate('9999-12-31');
    const maximumDateOrder = (await call('mutateDesktopOrderCreateInDatabase', { customer: 'Same customer', date: lastSupportedDay + ' 09:00:00',
      items: [{ goodsId: ngn.goodsId, quantity: 1 }], ...actor })).order;
    await call('mutateOrderPaymentInDatabase', { orderNo: maximumDateOrder.orderNo, cashAmount: '100', collection: true,
      time: lastSupportedDay + ' 23:59:59', ...actor });
    // Payment writes deliberately use the trusted current clock. Prepare a
    // legal persisted historical timestamp for this read-boundary test only.
    const boundaryFixture = new DatabaseSync(path.join(dataRoot, 'business-manager.sqlite'));
    try {
      const accountingTime = lastSupportedDay + ' 23:59:59';
      require('../src/shared/business-time').businessInstant(accountingTime, 'UTC');
      boundaryFixture.exec('BEGIN IMMEDIATE');
      boundaryFixture.prepare("UPDATE sales_order SET accounting_date=?,payload_json=json_set(payload_json,'$.accountingDate',?,'$.collectionProcessedAt',?) WHERE id=?")
        .run(accountingTime, accountingTime, accountingTime, maximumDateOrder.id);
      boundaryFixture.prepare("UPDATE order_payment SET pay_time=?,payload_json=json_set(payload_json,'$.time',?) WHERE order_id=?")
        .run(accountingTime, accountingTime, maximumDateOrder.id);
      boundaryFixture.exec('COMMIT');
    } finally { boundaryFixture.close(); }
    const maximumDateReport = await call('queryTodayReportData', { date: lastSupportedDay });
    evidence.maximumDate = { date: lastSupportedDay, fixtureSetup: 'legal relational historical timestamp; production payment clock unchanged',
      order: sql('SELECT order_date,accounting_date,payable_amount FROM sales_order WHERE id=' + maximumDateOrder.id)[0],
      payments: sql('SELECT pay_time,cash_amount FROM order_payment WHERE order_id=' + maximumDateOrder.id), reported: maximumDateReport.overviewByCurrency };
    assert.equal(maximumDateReport.orders.length, 1, 'The last valid calendar day must include its business rows');
    assert.equal(maximumDateReport.overview.salesAmount, '100.00'); assert.equal(maximumDateReport.overview.cashReceived, '100.00');
    assert.equal((await call('queryTodayReportData', { date: '9999-12-30' })).orders.length, 0);
    check('maximum-supported-calendar-date-includes-orders-and-final-second-payment');
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally {
    try { await store.closeStoreWorkers({ timeoutMs: 15000 }); }
    catch(error) { evidence.passed=false; evidence.closeError={message:error.message}; throw error; }
    finally { Module._load = previousLoad; evidence.afterHashes = hashes(); evidence.changedSources = sourceFiles.filter(file => evidence.beforeHashes[file] !== evidence.afterHashes[file]);
      evidence.completedAt = new Date().toISOString(); fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
      console.log('TODAY_REPORT_V2_EVIDENCE ' + path.join(root, 'result.json')); }
  }
  console.log('SCALE200K_TODAY_REPORT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
