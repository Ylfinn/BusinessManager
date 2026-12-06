'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
const repository = path.resolve(__dirname, '..'), reviewRoot = require('./test-evidence-path').validationPath('reviews');
const existing = process.argv.find(arg => arg.startsWith('--fixture='))?.slice('--fixture='.length);
const large = process.argv.includes('--large-snapshot');
const root = existing ? path.dirname(path.resolve(existing)) : path.join(reviewRoot, 'mobile-customer-' + Date.now().toString(36));
assert(path.relative(reviewRoot, root) && !path.relative(reviewRoot, root).startsWith('..'), 'Only this test review directory is allowed');
fs.mkdirSync(root, { recursive: true }); const dataRoot = path.join(root, 'data'); fs.mkdirSync(dataRoot, { recursive: true });
let fixture = existing ? JSON.parse(fs.readFileSync(existing, 'utf8')) : null;
if (fixture) { assert.equal(fixture.kind, 'real-mobile-customer-bounded-history'); assert.equal(fixture.dataRoot, dataRoot); }
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1'; process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = native ? '0' : '1';
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0'; process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
const config = path.join(root, 'release.json'); fs.writeFileSync(config, JSON.stringify({ dataContract: require('../src/shared/update-data-contract').contractForMode('v2') }));
process.env.BUSINESS_MANAGER_RELEASE_CONFIG = config;
const app = { isPackaged: false, getVersion: () => '0.0.0-mobile-customer-test', getAppPath: () => repository, getPath: name => name === 'userData' ? dataRoot : root };
const oldLoad = Module._load;
Module._load = function(name, parent, ...rest) {
  if (name === 'electron') return { app };
  const loaded = oldLoad.call(this, name, parent, ...rest);
  if (name === './worker-pool' && parent?.filename === path.join(repository, 'src/store/desktop-store.js')) return { ...loaded,
    createStoreWorkerPool(options) {
      const pool = loaded.createStoreWorkerPool(options), request = pool.request.bind(pool);
      // Large saved remarks exercise an existing supported input field. Only
      // their fixture preparation gets a longer deadline, never the read check.
      pool.request = (method, args, settings = {}) => request(method, args, { ...settings,
        ...(method.startsWith('mutate') ? { timeoutMs: 60000 } : {}) });
      return pool;
    } };
  return loaded;
};
const store = require('../src/store/desktop-store'), { DatabaseSync } = require('node:sqlite');
const files = ['src/store.js','src/store/mobile-customers.js','src/store/mobile-customer-access.js','src/store/order-list-summary.js','src/store/money-v2-schema.js','src/store/money-projection-support.js','src/mobile/mobile.js'];
const hashes = () => Object.fromEntries(files.map(file => [file, fs.existsSync(path.join(repository, file)) ? crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, file))).digest('hex') : null]));
const evidenceFile = path.join(root, 'result-' + Date.now().toString(36) + '.json');
const evidence = { kind: 'real-worker-mobile-customer-history-regression', engine: native ? 'native' : 'builtin', qualification: 'small-fixture-functional-not-performance-gate', root,
  largeSnapshot: large || Boolean(fixture?.largeSnapshot), startedAt: new Date().toISOString(), beforeHashes: hashes(), checks: [] };
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const context = { system: true, actorKey: 'mobile-customer-test', sessionGeneration: 'mobile-customer-test', assertCurrent() {} };
const call = (method, ...args) => store.withStoreRequestContext(context, () => store[method](...args));
const act = (name, payload) => call('mutateActionInDatabase', name, { ...payload, ...actor });
const sql = (query, params = []) => { const db = new DatabaseSync(path.join(dataRoot, 'business-manager.sqlite'), { readOnly: true }); try { return db.prepare(query).all(...params).map(row => ({ ...row })); } finally { db.close(); } };
const save = () => fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + '\n');
function inspectAccessPlans(query) {
  const file = path.join(repository, 'src/store.js'), probe = new Module(file, module);
  probe.filename = file; probe.paths = Module._nodeModulePaths(path.dirname(file));
  // Reuse exact private production predicates without modifying the file or
  // making their helper compilation count as source-review coverage.
  probe._compile(fs.readFileSync(file, 'utf8') + '\nmodule.exports.__mobileHelpers={number,clampPage,clampPageSize,appendMobileCustomerActorFilter,appendMobileOrderActorFilter,mobileActorCanViewCustomerSummary,commissionCustomerCanonicalCteDefinitions};', file);
  const raw = new (require('../src/store/maintenance-sqlite').MaintenanceSqlite)(path.join(dataRoot, 'business-manager.sqlite'), { readonly: true, fileMustExist: true });
  require('../src/store/money-sql').registerMoneySql(raw, 'native');
  const plans = [], paramsFor = values => Object.fromEntries(Object.entries(values || {}).map(([key,value]) => [key.replace(/^[$:@]/,''),value]));
  const explain = (sql, values) => {
    const select = /^CREATE TEMP TABLE \w+ AS ([\s\S]+)$/i.exec(sql)?.[1] || (/^\s*SELECT/i.test(sql) ? sql : null);
    if (select && /(?:money_financial_\w+ e|FROM sales_order e)/.test(select)) plans.push({ sql: select,
      plan: raw.prepare('EXPLAIN QUERY PLAN ' + select).all(paramsFor(values)).map(row => ({ ...row })),
      bytecode: raw.prepare('EXPLAIN ' + select).all(paramsFor(values)).map(row => ({ ...row })) });
  };
  const db = { run(sql, values = {}) { explain(sql, values); return raw.prepare(sql).run(paramsFor(values)); },
    exec(sql, values = {}) { explain(sql, values); const statement = raw.prepare(sql), rows = statement.all(paramsFor(values)), columns = statement.columns().map(column => column.name);
      return [{ columns, values: rows.map(row => columns.map(column => row[column])) }]; } };
  const rows = (target, sql, values = {}) => { const result = target.exec(sql, values)[0]; return result.values.map(values => Object.fromEntries(result.columns.map((column,index) => [column,values[index]]))); };
  const scalar = (target, sql, values = {}, fallback) => Object.values(rows(target, sql, values)[0] || {})[0] ?? fallback;
  try {
    raw.exec('BEGIN');
    require('../src/store/mobile-customers').queryMobileCustomers(db, query, { ...probe.exports.__mobileHelpers, rows, scalar, currencyCode: 'USD' });
    const recent = plans.find(row => row.sql.includes('FROM sales_order e'));
    const financial = plans.find(row => row.sql.includes('money_financial_customer_month_rollup e'));
    evidence.accessPlans = plans;
    assert(recent && !recent.sql.includes('payload_json'));
    assert(recent.plan.some(row => /SEARCH e USING (?:COVERING )?INDEX idx_mobile_customer_recent_v1/.test(row.detail)));
    // SQLite can omit the COVERING label for this partial index even while all
    // Column opcodes use only its cursor. Verify the actual VDBE reads instead.
    const orderRoot = raw.prepare("SELECT rootpage FROM sqlite_master WHERE name='sales_order'").get().rootpage;
    const tableCursors = new Set(recent.bytecode.filter(row => row.opcode === 'OpenRead' && row.p2 === orderRoot && row.p3 === 0).map(row => row.p1));
    assert(!recent.bytecode.some(row => ['Column','RowData','SeekRowid'].includes(row.opcode) && tableCursors.has(row.p1)), 'Recent cards must never read the wide sales_order table cursor');
    assert(!recent.plan.some(row => /TEMP B-TREE FOR ORDER BY/.test(row.detail)), 'The ordinary single-owner lookup must stop at five index rows');
    assert(financial?.plan.some(row => /SEARCH e USING INDEX idx_money_financial_customer_month_customer \(customer_id=\? AND currency_code=\?\)/.test(row.detail)));
    return plans;
  } finally { try { raw.exec('ROLLBACK'); } finally { raw.close(); } }
}
(async () => {
  try {
    store.configureDesktopStore({ onRuntimeState() {} }); await store.startStoreWorkers();
    if (!fixture) {
      const initial = await call('queryRuntimeState'), configRow = initial.configs.find(row => row.code === 'currency_code');
      await act('desktop-system-record-save', { ...configRow, entity: 'configs', value: 'USD' });
      const draft = await call('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', { mode: 'disabled', ...actor });
      await call('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', { versionId: draft.versionId, confirmed: true, ...actor });
      const category = await act('desktop-goods-category-save', { name: 'Mobile customer test' });
      await act('desktop-sales-rep-save', { name: 'Mobile Rep', baseSalary: '0', commissionRate: 0 });
      const customer = await act('desktop-customer-save', { name: 'Mobile Customer', salesRep: 'Mobile Rep' });
      const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Mobile item', size: '8', color: 'NATURE', originalPrice: '10.00', stock: 100 });
      fixture = { kind: 'real-mobile-customer-bounded-history', root, dataRoot, largeSnapshot: large, customerId: customer.id,
        customerName: 'Mobile Customer', goodsId: goods.id, remarkBytes: large ? 7 * 1024 * 1024 : 256, orderNos: [] };
      for (let index = 0; index < 5; index++) {
        const created = await call('mutateDesktopOrderCreateInDatabase', { customer: fixture.customerName,
          items: [{ goodsId: goods.id, quantity: 1 }], remark: String(index).repeat(fixture.remarkBytes), ...actor });
        const orderNo = created.order.orderNo; fixture.orderNos.push(orderNo);
        for (let payment = 0; payment < 2; payment++) await call('mutateOrderPaymentInDatabase', { orderNo, cashAmount: '1.00', collection: true, ...actor });
        console.log('MOBILE_CUSTOMER_FIXTURE_ORDER ' + (index + 1));
      }
      fs.writeFileSync(path.join(root, 'fixture.json'), JSON.stringify(fixture, null, 2) + '\n');
    }
    evidence.fixture = path.join(root, 'fixture.json');
    evidence.sourceTotals = sql('SELECT COUNT(*) AS orders,SUM(arrears_amount) AS arrears,SUM(length(payload_json)) AS snapshotBytes FROM sales_order')[0];
    evidence.paymentCount = sql('SELECT COUNT(*) AS count FROM order_payment')[0].count;
    assert.equal(evidence.sourceTotals.orders, 5); assert.equal(evidence.paymentCount, 10); assert.equal(evidence.sourceTotals.arrears, 4000);
    if (fixture.largeSnapshot) assert(evidence.sourceTotals.snapshotBytes > 32 * 1024 * 1024, 'The real recent-order snapshots must cross the actual default worker boundary');
    save();
    if (process.argv.includes('--desktop')) {
      evidence.query = { module: 'orderManage', page: 1, pageSize: 30 };
      if (process.argv.includes('--summary')) evidence.query.summaryOnly = true;
      const started = performance.now(), desktop = await call('queryDatabaseList', evidence.query);
      evidence.elapsedMs = performance.now() - started; evidence.resultBytes = Buffer.byteLength(JSON.stringify(desktop));
      assert.equal(desktop.rows.length, 5); assert.equal(desktop.total, 5);
      if (evidence.query.summaryOnly) {
        for (const row of desktop.rows) {
          assert.equal(row.detailsDeferred, true); assert.equal(row.financialActive, true); assert.equal(row.currencyCode, 'USD');
          for (const key of ['items','paymentRecords','remark']) assert(!Object.hasOwn(row, key));
          assert.equal(row.paidAmount, 200); assert.equal(row.arrearsAmount, 800);
        }
        assert(evidence.resultBytes < 64 * 1024);
        for (const name of ['orderMoney','arrearsOrder','orderTrash']) {
          const page = await call('queryDatabaseList', { module: name, page: 1, pageSize: 30, summaryOnly: true });
          assert.equal(page.total, name === 'arrearsOrder' ? 5 : 0);
        }
        const detail = await call('queryDatabaseDetail', { module: 'orders', businessNo: fixture.orderNos[4] });
        assert.equal(detail.row.remark.length, fixture.remarkBytes); assert.equal(detail.row.paymentRecords.length, 2);
        evidence.checks.push({ name: 'desktop-four-list-summary-and-full-detail-preserved', passed: true });
      }
      evidence.rowKeys = desktop.rows.map(row => Object.keys(row)); evidence.passed = true;
      console.log('DESKTOP_CUSTOMER_HISTORY_QUERY_RETURNED ' + evidence.resultBytes); return;
    }
    const query = { module: 'mobileCustomers', actor: { type: 'customer', id: fixture.customerId, name: fixture.customerName },
      filters: { customerId: fixture.customerId, currencyCode: 'USD' }, page: 1, pageSize: 1 };
    const start = performance.now();
    const result = await call('queryDatabaseList', query);
    evidence.elapsedMs = performance.now() - start; evidence.resultBytes = Buffer.byteLength(JSON.stringify(result));
    assert.equal(result.rows.length, 1); const customer = result.rows[0];
    assert.equal(customer.arrearsAmount, 4000); assert.equal(customer.orderCount, 5); assert.equal(result.summary.arrearsAmount, 4000);
    assert.equal(customer.recentOrders.length, 5); assert(customer.lastOrderNo && customer.lastOrderDate);
    for (const order of customer.recentOrders) {
      assert.equal(order.detailsDeferred, true); assert.equal(order.currencyCode, 'USD'); assert.equal(order.orderAmount, 1000);
      assert.equal(order.paidAmount, 200); assert.equal(order.arrearsAmount, 800);
      for (const field of ['items','paymentRecords','remark']) assert(!Object.hasOwn(order, field), 'A recent-order card must not carry full ' + field);
    }
    assert(evidence.resultBytes < 64 * 1024);
    evidence.checks.push({ name: 'single-customer-summary-bounded-below-worker-limit', passed: true });
    const detail = await call('queryDatabaseDetail', { module: 'orders', businessNo: fixture.orderNos[4] });
    assert.equal(detail.row.items.length, 1); assert.equal(detail.row.paymentRecords.length, 2); assert.equal(detail.row.remark.length, fixture.remarkBytes);
    evidence.checks.push({ name: 'existing-full-order-detail-retains-items-and-payment-history', passed: true });
    const denied = await call('queryDatabaseList', { ...query, actor: { type: 'user', salesRepScope: ['Other Rep'], capabilities: { canViewCustomers: true } } });
    assert.equal(denied.rows.length, 0); assert.equal(denied.summary.arrearsAmount, 0);
    const otherCurrency = await call('queryDatabaseList', { ...query, filters: { customerId: fixture.customerId, currencyCode: 'NGN' } });
    assert.equal(otherCurrency.rows[0].arrearsAmount, 0); assert.equal(otherCurrency.rows[0].recentOrders.length, 0);
    evidence.checks.push({ name: 'sales-scope-and-selected-currency-retained', passed: true });
    evidence.accessPlans = inspectAccessPlans(query);
    evidence.checks.push({ name: 'actual-query-plans-use-owner-currency-seeks-and-covered-recent-headers', passed: true });
    const mobileSource = fs.readFileSync(path.join(repository, 'src/mobile/mobile.js'), 'utf8');
    const lookupSource = mobileSource.slice(mobileSource.indexOf('  function orderByNo('), mobileSource.indexOf('  async function confirmSubmitOrder('));
    const recent = customer.recentOrders[0], lookup = new Function('state','text',lookupSource + ';return orderByNo;')(
      { orders: [], orderDetail: null, selectedCustomerRecord: { recentOrders: [recent] } }, value => String(value ?? '').trim());
    assert.equal(lookup(recent.orderNo), recent, 'Recent-card actions resolve an order outside the current global order page');
    assert.equal(lookup('missing'), null);
    evidence.checks.push({ name: 'recent-order-action-lookup-preserved', passed: true });
    evidence.summary = { ...customer, recentOrders: customer.recentOrders.map(row => ({ ...row })) };
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; save(); throw error; }
  finally {
    try { await store.closeStoreWorkers({ timeoutMs: 15000 }); }
    catch(error) { evidence.passed=false; evidence.closeError=error.message; throw error; }
    finally { Module._load = oldLoad; evidence.afterHashes = hashes(); evidence.completedAt = new Date().toISOString(); save(); console.log('MOBILE_CUSTOMER_EVIDENCE ' + evidenceFile); }
  }
  console.log('SCALE200K_MOBILE_CUSTOMER_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
