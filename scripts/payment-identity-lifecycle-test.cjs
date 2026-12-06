'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const Module = require('node:module'), crypto = require('node:crypto');
const repository = path.resolve(process.env.BUSINESS_MANAGER_REPOSITORY || path.join(__dirname, '..'));
if (process.argv.includes('--native') && !process.versions.electron) {
  const outcome = require('node:child_process').spawnSync(require(repository + '/vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    cwd: repository, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(outcome.status ?? 1);
}
const helper = require(repository + '/scripts/store-source-fixture.cjs');
const selected = name => process.argv.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3);
const sourcePath = path.resolve(selected('source') || path.join(repository, 'src/store.js'));
const candidate = sourcePath !== path.join(repository, 'src/store.js');
assert(!candidate || process.argv.includes('--candidate'), 'External source controls require explicit candidate qualification');
const sourceBytes = fs.readFileSync(sourcePath), sourceSha256 = helper.hash(sourceBytes);
const snapshot = helper.captureStability(['src/store.js', 'src/store/worker-adapter.js', 'src/store/runtime-environment.js', 'src/store/worker-control.js', 'src/store/rpc-protocol.js', 'src/shared/mobile-order.js'], [__filename]);
let fixture, store, api;
const record = { name: 'payment-identity-lifecycle', engine: process.argv.includes('--native') ? 'better-sqlite3' : 'node:sqlite',
  candidate, sourcePath, sourceSha256, harnessSha256: helper.hash(fs.readFileSync(__filename)), startedAt: new Date().toISOString(), checks: [], observations: [],
  qualification: 'Small real disk-SQLite and actual outer worker-operation function with a test-only Main-thread environment. No GUI, actual worker-thread scheduling, representative scale, eight-hour, installation or release acceptance.' };
const started = performance.now();
function check(name, fn) {
  try { fn(); record.checks.push({ name, passed: true }); }
  catch (error) { record.checks.push({ name, passed: false, message: error.message }); }
}
function compile() {
  const original = path.join(repository, 'src/store.js'), compiled = new Module(original, module);
  compiled.filename = original; compiled.paths = Module._nodeModulePaths(path.dirname(original));
  compiled._compile(sourceBytes.toString('utf8') + '\nmodule.exports.__identityLifecycle = {openSqliteDatabase,sqlRows,deleteOrderAggregate,scratch:()=>persistentWorkerSqlite?.db.__paymentIdentities};\n', original);
  return compiled.exports;
}
const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
const hashRows = rows => crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const tables = ['sales_order', 'sales_order_item', 'order_payment', 'order_payment_tender', 'order_payment_item_allocation',
  'goods', 'stock_history', 'audit_log', 'business_no_counter', 'customer_commission_ledger', 'customer_return_account'];
async function book() {
  const sqlite = await api.openSqliteDatabase(false);
  try { return Object.fromEntries(tables.map(table => [table, hashRows(api.sqlRows(sqlite.db, 'SELECT * FROM ' + table + ' ORDER BY rowid'))])); }
  finally { sqlite.db.close(); }
}
let identity;
async function operation(method, args, customInvoke) {
  const request = { method, args, actorKey: 'system', context: { system: true }, expected: identity,
    assertCurrent() {}, operation: { id: crypto.randomUUID(), fingerprint: crypto.createHash('sha256').update(JSON.stringify([method, args])).digest('hex') } };
  const outcome = await store.executeStoreWorkerOperation(request, customInvoke || (() => store[method](...args)));
  identity = outcome.identity;
  return outcome.result;
}
function observe(label) {
  const cache = api.scratch();
  const row = { label, orders: cache?.size || 0, identityKeys: 0, unusedIds: 0 };
  for (const identities of cache?.values() || []) {
    row.identityKeys += identities.size;
    for (const ids of identities.values()) row.unusedIds += ids.length;
  }
  record.observations.push(row); return row;
}
(async () => {
  let bodyError;
  const originalLoad = Module._load;
  try {
    fixture = await require(repository + '/scripts/fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
    record.directory = fixture.root;
    const initial = fixture.store;
    const action = (name, payload) => initial.mutateActionInDatabase(name, { ...payload, ...actor });
    const category = await action('desktop-goods-category-save', { name: 'Identity Lifecycle' });
    await action('desktop-sales-rep-save', { name: 'Identity Rep', baseSalary: '0', commissionRate: 0 });
    await action('desktop-customer-save', { name: 'Identity Buyer', salesRep: 'Identity Rep' });
    const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Identity Item', size: '8', color: 'NATURE', originalPrice: '100', stock: 1000 });
    const orders = [];
    for (let i = 0; i < 8; i++) {
      const order = (await initial.mutateDesktopOrderCreateInDatabase({ customer: 'Identity Buyer', items: [{ goodsId: goods.id, quantity: 2 }], ...actor })).order;
      await initial.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, collection: true, cashAmount: '10', ...actor });
      await initial.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, collection: true, cashAmount: '10', ...actor });
      orders.push(order);
    }
    const empty = (await initial.mutateDesktopOrderCreateInDatabase({ customer: 'Identity Buyer', items: [{ goodsId: goods.id, quantity: 1 }], ...actor })).order;
    process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0';
    process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = process.argv.includes('--native') ? '0' : '1';
    require(repository + '/src/store/runtime-environment.js').initializeStoreEnvironment({ role: 'writer', dataRoot: fixture.root,
      appDataRoot: fixture.root, appPath: repository, version: '0.1.58', dataContract: require(repository + '/src/shared/update-data-contract.js').contractForMode('v2'),
      persistentConnections: true, allowMainThreadForTest: true });
    store = compile(); api = store.__identityLifecycle;
    identity = await store.initializeStoreWorkerControl();
    const connection = await api.openSqliteDatabase(false);
    const native = connection.db.native;
    check('The test uses a real persistent disk SQLite connection', () => assert(native && typeof native.close === 'function'));
    const oldPayments = api.sqlRows(connection.db, 'SELECT * FROM order_payment ORDER BY id');
    const oldChildren = Object.fromEntries(['sales_order_item', 'order_payment_tender', 'order_payment_item_allocation']
      .map(table => [table, api.sqlRows(connection.db, 'SELECT * FROM ' + table + ' ORDER BY id')]));
    check('Payment preservation prerequisites are nonempty', () => assert.equal(oldPayments.length, 16));
    for (const order of orders.slice(0, 7)) {
      await operation('mutateDesktopOrderSaveInDatabase', [{ id: order.id, orderNo: order.orderNo, customer: 'Identity Buyer',
        orderDate: order.orderDate, remark: 'identity-lifecycle-edit', ...actor }]);
      const row = observe('edited-' + order.id);
      check('Completed order ' + order.id + ' releases transaction-local identity keys', () => assert.equal(row.orders, 0));
    }
    check('Historical payment rows and IDs remain byte-for-byte unchanged', () => assert.deepEqual(api.sqlRows(connection.db, 'SELECT * FROM order_payment ORDER BY id'), oldPayments));
    check('Financial note edits preserve item, tender and allocation identities', () => {
      for (const [table, rows] of Object.entries(oldChildren)) assert.deepEqual(api.sqlRows(connection.db, 'SELECT * FROM ' + table + ' ORDER BY id'), rows);
    });
    const reused = await api.openSqliteDatabase(false);
    check('The same native connection is reused after successful operations', () => assert.equal(reused.db.native, native));
    const target = orders[7], before = await book(), beforeIdentity = { ...identity };
    await assert.rejects(operation('mutateDesktopOrderSaveInDatabase', [{ id: target.id, orderNo: target.orderNo, customer: 'Identity Buyer',
      remark: 'must-roll-back', ...actor }], async () => {
      await store.mutateDesktopOrderSaveInDatabase({ id: target.id, orderNo: target.orderNo, customer: 'Identity Buyer',
        remark: 'must-roll-back', ...actor });
      assert.equal(Boolean(api.scratch()?.has(target.orderNo)), false, 'Financial note edits do not rebuild payment or item rows');
      throw new Error('CONTROL_AFTER_ORDER_SYNC');
    }), error => error.message === 'CONTROL_AFTER_ORDER_SYNC' && error.outcome === 'not-committed');
    check('Rollback releases the identity scratch map', () => assert.equal(observe('rolled-back').orders, 0));
    const after = await book(); record.rollbackTables = { before, after };
    check('Eleven complete relational tables survive rollback exactly', () => assert.deepEqual(after, before));
    const persistedIdentity = await store.queryRuntimeIdentity();
    check('Rollback keeps the persisted ledger revision unchanged', () => assert.deepEqual(persistedIdentity, beforeIdentity));
    const minorToDecimal = require(repository + '/src/shared/money').minorToDecimal;
    const editUnpaid = quantity => ({ ...actor, id: empty.id, orderNo: empty.orderNo, customer: 'Identity Buyer',
      remark: 'unpaid-aggregate-lifecycle', items: empty.items.map(item => ({ ...item, quantity,
        unitPrice: minorToDecimal(item.unitPrice, 'USD'), amount: minorToDecimal(item.unitPrice * quantity, 'USD') })) });
    const unpaidBefore = await book(), unpaidIdentity = { ...identity };
    await assert.rejects(operation('mutateDesktopOrderSaveInDatabase', [editUnpaid(2)], async () => {
      await store.mutateDesktopOrderSaveInDatabase(editUnpaid(2));
      assert(api.scratch()?.has(empty.orderNo), 'Actual item edits retain identity scratch until the outer action ends');
      throw new Error('CONTROL_AFTER_UNPAID_ORDER_SYNC');
    }), error => error.message === 'CONTROL_AFTER_UNPAID_ORDER_SYNC' && error.outcome === 'not-committed');
    check('Actual item-edit rollback releases identity scratch and preserves all tables', () => assert.equal(observe('unpaid-rolled-back').orders, 0));
    assert.deepEqual(await book(), unpaidBefore);
    assert.deepEqual(await store.queryRuntimeIdentity(), unpaidIdentity);
    await operation('mutateDesktopOrderSaveInDatabase', [editUnpaid(2)], async () => {
      const result = await store.mutateDesktopOrderSaveInDatabase(editUnpaid(2));
      assert(api.scratch()?.has(empty.orderNo), 'Successful item edits retain identity scratch through the outer action');
      return result;
    });
    check('Actual item-edit completion releases identity scratch', () => assert.equal(observe('unpaid-completed').orders, 0));
    await operation('mutateActionInDatabase', ['desktop-order-delete', { orderNo: empty.orderNo, ...actor }], () => {
      api.deleteOrderAggregate(connection.db, empty.orderNo);
      assert(api.scratch()?.has(empty.orderNo), 'Pure aggregate deletion must create its ordinary identity scratch entry');
      return { helperDeleted: empty.orderNo };
    });
    check('Deletion with no subsequent sync also releases identity scratch', () => assert.equal(observe('pure-deletion').orders, 0));
    check('Foreign-key integrity remains valid', () => assert.deepEqual(api.sqlRows(connection.db, 'PRAGMA foreign_key_check'), []));
    check('The persistent native connection remains open throughout', () => {
      assert.equal(connection.db.native, native); assert.equal(native.inTransaction, false);
      assert.equal(Number(api.sqlRows(connection.db, 'SELECT COUNT(*) AS n FROM sales_order')[0].n), 8);
    });
    record.assertionsCompleted = true;
    const failures = record.checks.filter(row => !row.passed);
    if (failures.length) throw new Error(failures.length + ' lifecycle assertions failed: ' + failures.map(row => row.name).join('; '));
  } catch (error) { bodyError = error; }
  finally {
    record.directory ||= helper.fixtureDirectory('identity-lifecycle-failed');
    record.elapsedMs = performance.now() - started;
    await helper.finalize(record, bodyError, async () => { await store?.closeStoreWorkerConnections(); Module._load = originalLoad; }, snapshot);
  }
})().catch(error => helper.failEarly(error, 'payment-identity-lifecycle'));
