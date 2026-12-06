'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), https = require('node:https'), crypto = require('node:crypto');
const native = process.argv.includes('--native');
const builtin = process.argv.includes('--builtin');
if (builtin) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
let server, compatibilityServer, evidence, root;
(async () => {
  try {
    const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native: native || builtin });
    root = fixture.root; const store = fixture.store;
    const sourceHash = () => Object.fromEntries(['src/store.js','src/mobile-server.js','src/mobile/mobile.js'].map(file => [file,
      crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
    evidence = { startedAt: new Date().toISOString(), root, kind: 'author-real-sql-mobile-summary-and-delete-race', beforeHashes: sourceHash(), checks: [] };
    evidence.driver = require('../src/store/sqlite-driver').nativeDriverStatus().driver;
    assert.equal(evidence.driver, builtin ? 'node:sqlite' : native ? 'better-sqlite3' : 'sqljs');
    const actor = { actor: 'admin', actorId: 1 };
    const act = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
    const category = await act('desktop-goods-category-save', { name: 'Summary goods' });
    const longGoodsName = 'Exact ' + '商品'.repeat(30);
    const goods = await act('desktop-goods-save', { categoryId: category.id, name: longGoodsName, size: '8', color: 'NATURE', originalPrice: '12.34', stock: 100 });
    await act('desktop-sales-rep-save', { name: 'Summary Rep', baseSalary: '0', commissionRate: 0 });
    const customer = await act('desktop-customer-save', { name: 'Summary buyer', salesRep: 'Summary Rep' });
    await act('desktop-customer-save', { name: 'Other buyer', salesRep: 'Summary Rep' });
    const create = name => store.mutateDesktopOrderCreateInDatabase({ customer: name, items: [{ goodsId: goods.id, quantity: 2 }], ...actor });
    const unpaid = await create('Summary buyer'), zero = await create('Summary buyer'), paid = await create('Summary buyer');
    await create('Other buyer');
    await store.mutateOrderPaymentInDatabase({ orderNo: zero.orderNo, cashAmount: '0', collection: true, ...actor });
    await store.mutateOrderPaymentInDatabase({ orderNo: paid.orderNo, cashAmount: '1', collection: true, ...actor });
    // An isolated payload-only diagnostic field is deliberately large. The
    // relational list projection must not read/ship it; detail keeps it intact.
    const db = new (require('node:sqlite').DatabaseSync)(fixture.file);
    const payload = JSON.parse(db.prepare('SELECT payload_json FROM sales_order WHERE order_no=?').get(unpaid.orderNo).payload_json);
    payload.remark = 'x'.repeat(2 * 1024 ** 2);
    db.prepare('UPDATE sales_order SET payload_json=? WHERE order_no=?').run(JSON.stringify(payload), unpaid.orderNo); db.close();
    let data = await store.loadState();
    await store.persistStartupSecurityInDatabase(data.users, data.users, false);
    data = await store.loadState();
    server = require('../src/mobile-server').createMobileServer({ getState: () => data, securityRoot: path.join(root, 'mobile-security'),
      installationId: 'mobile-summary-test', listenHost: '127.0.0.1', listenPort: 0,
      queryDatabaseList: store.queryDatabaseList, queryDatabaseDetail: store.queryDatabaseDetail,
      mutateState: async (action, _callback, context) => {
        assert.equal(action, 'mobile-order-delete');
        const result = await store.mutateMobileOrderDeleteInDatabase(context.actor, context.orderNo, context.identity);
        data = await store.loadState(); return result;
      } });
    let status = await server.start(), identity = server.identity(), token = '';
    const request = (url, method = 'GET', body) => new Promise((resolve, reject) => {
      const req = https.request({ hostname: '127.0.0.1', port: status.port, path: url, method, rejectUnauthorized: false,
        headers: { 'Content-Type': 'application/json', 'x-mobile-money-format': '2', 'x-mobile-receiver-id': identity.receiverId,
          'x-mobile-ledger-id': identity.ledgerIdentity, ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { const text = Buffer.concat(chunks); resolve({ status: res.statusCode, bytes: text.length, body: JSON.parse(text) }); });
      }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
    });
    const login = await request('/mobile/auth/login', 'POST', { ...identity, clientVersion: 4, loginType: 'customer', account: 'Summary buyer', password: '123456' });
    assert.equal(login.status, 200, JSON.stringify(login.body)); token = login.body.token;
    const summary = await request('/mobile/orders?summaryOnly=1&page=1&pageSize=30');
    assert.equal(summary.status, 200, JSON.stringify(summary.body)); assert.equal(summary.body.total, 3);
    assert(summary.bytes < 15000, 'List size must be independent of the 2 MiB per-order payload');
    const row = summary.body.orders.find(row => row.orderNo === unpaid.orderNo);
    assert.equal(row.payableAmount, '24.68'); assert.equal(row.currencyCode, 'USD'); assert.equal(row.customerId, customer.id);
    assert.equal(row.detailsDeferred, true); assert.equal(row.deletePermissionDeferred, true); assert.equal(row.canDelete, false);
    assert.equal(row.itemPreviews.length, 1); assert(row.itemPreviews[0].itemName.includes(longGoodsName));
    assert(row.itemPreviews[0].itemName.length > 48); assert.equal(row.itemPreviews[0].size, '8'); assert.equal(row.itemPreviews[0].color, 'NATURE');
    assert(!Object.hasOwn(row, 'items') && !Object.hasOwn(row, 'paymentRecords') && !Object.hasOwn(row, 'remark'));
    for (const orderNo of [zero.orderNo, paid.orderNo]) assert.equal(summary.body.orders.find(row => row.orderNo === orderNo).deletePermissionDeferred, false);
    const old = await request('/mobile/orders?page=1&pageSize=30');
    assert.equal(old.status, 200); assert.equal(old.body.orders.find(row => row.orderNo === unpaid.orderNo).remark.length, 2 * 1024 ** 2);
    const detail = await request('/mobile/orders/' + unpaid.orderNo);
    assert.equal(detail.body.order.items.length, 1); assert.equal(detail.body.order.remark.length, 2 * 1024 ** 2); assert.equal(detail.body.order.canDelete, true);
    evidence.checks.push({ id: 'bounded-list-old-client-and-complete-detail', listBytes: summary.bytes, legacyBytes: old.bytes, total: summary.body.total, passed: true });
    await store.mutateOrderPaymentInDatabase({ orderNo: unpaid.orderNo, cashAmount: '0', collection: true, ...actor });
    data = await store.loadState();
    const changed = await request('/mobile/orders/' + unpaid.orderNo);
    assert.equal(changed.body.order.canDelete, false); assert(changed.body.order.deleteBlockReason);
    const rejected = await request('/mobile/orders/' + unpaid.orderNo, 'DELETE');
    assert(rejected.status >= 400 && rejected.status < 500, JSON.stringify(rejected.body));
    assert.equal(fixture.readTable('sales_order').find(row => row.order_no === unpaid.orderNo).deleted_at, '');
    evidence.checks.push({ id: 'collection-after-summary-blocks-detail-and-final-delete', status: rejected.status, reason: changed.body.order.deleteBlockReason, passed: true });
    const representativeLogin = await request('/mobile/auth/login', 'POST', { ...identity, clientVersion: 4, loginType: 'salesRep', account: 'Summary Rep', password: '123456' });
    assert.equal(representativeLogin.status, 200, JSON.stringify(representativeLogin.body));
    token = representativeLogin.body.token;
    const databaseCustomers = await request('/mobile/customers?page=1&pageSize=1');
    assert.equal(databaseCustomers.status, 200);
    assert.equal(databaseCustomers.body.summary.arrearsAmount, '73.04');
    assert.equal(databaseCustomers.body.customers.length, 1);
    compatibilityServer = require('../src/mobile-server').createMobileServer({ getState: () => data,
      securityRoot: path.join(root, 'compatibility-mobile-security'), installationId: 'mobile-compatibility-summary', listenHost: '127.0.0.1', listenPort: 0 });
    status = await compatibilityServer.start(); identity = compatibilityServer.identity(); token = '';
    const compatibilityLogin = await request('/mobile/auth/login', 'POST', { ...identity, clientVersion: 4, loginType: 'salesRep', account: 'Summary Rep', password: '123456' });
    assert.equal(compatibilityLogin.status, 200, JSON.stringify(compatibilityLogin.body)); token = compatibilityLogin.body.token;
    const compatibilityCustomers = await request('/mobile/customers');
    assert.equal(compatibilityCustomers.status, 200, JSON.stringify(compatibilityCustomers.body));
    assert.equal(compatibilityCustomers.body.summary.arrearsAmount, databaseCustomers.body.summary.arrearsAmount);
    assert.equal(compatibilityCustomers.body.summary.owingCustomers, databaseCustomers.body.summary.owingCustomers);
    evidence.checks.push({ id: 'T01-memory-preview-agrees-with-real-sqlite-summary', expected: '73.04', real: databaseCustomers.body.summary,
      compatibility: compatibilityCustomers.body.summary, passed: true });
    evidence.passed = true; evidence.afterHashes = sourceHash();
    console.log('MOBILE_ORDER_SUMMARY_TEST_PASS');
  } catch (error) { if (evidence) { evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; } throw error; }
  finally { await compatibilityServer?.stop(); await server?.stop(); if (evidence) { evidence.completedAt = new Date().toISOString(); fs.writeFileSync(path.join(root, 'mobile-summary-evidence.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(root, 'mobile-summary-evidence.json')); } }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
