'use strict';
// Independent real-worker probes: active commission previews, reader scope
// isolation, and SQL authority changes. Main IPC authorization is a separate gate.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const { DatabaseSync } = require('node:sqlite');
const { createStoreWorkerPool } = require('../src/store/worker-pool');
const { authorityFingerprint, scopeFingerprint } = require('../src/store/worker-control');
const { businessDate } = require('../src/shared/customer-commission');
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-read-authority-review-'));
const dataRoot = path.join(root, 'data');
const file = path.join(dataRoot, 'business-manager.sqlite');
const outputDirectory = path.join(root, 'evidence');
fs.mkdirSync(outputDirectory, { recursive: true });
const evidencePath = path.join(outputDirectory, `worker-read-authority-${native ? 'native' : 'builtin'}-${Date.now().toString(36)}.json`);
const sourceFiles = ['src/store/worker-adapter.js', 'src/store/worker-pool.js', 'src/store/worker-runtime.js', 'src/store/worker-control.js',
  'src/store/rpc-protocol.js', 'src/store/runtime-environment.js', 'src/store/sqlite-driver.js', 'src/store/maintenance-sqlite.js',
  'src/store/customer-commission.js', 'src/store/customer-funds-sources.js', 'src/store/return-funds.js', 'src/store.js', 'src/main.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, name))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), kind: 'independent-worker-read-and-authority', root, beforeHashes: hashes(), observations: [] };
let pool;
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const base = { context: { system: true }, actorKey: 'independent-read-authority-setup', expectedRevision: null };
function call(method, args = [], options = {}) {
  evidence.lastRequest = { method, args, workerId: options.workerId };
  return pool.call(method, args, { ...base, ...options });
}
const mutate = (action, payload) => call('mutateActionInDatabase', [action, { ...payload, ...actor }]);
const commission = (action, payload) => call('mutateCustomerCommissionInDatabase', [action, { ...payload, ...actor }]);
function sql(sqlText, parameters = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sqlText).all(...parameters).map(row => ({ ...row })); } finally { db.close(); }
}
function snapshot() {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({ name }) => {
      const rows = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all();
      const encoded = rows.map(row => JSON.stringify(row)).sort().join('\n');
      return [name, { count: rows.length, hash: crypto.createHash('sha256').update(encoded).digest('hex') }];
    }));
  } finally { db.close(); }
}
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
async function checkPreviews(fixture, stage) {
  const before = snapshot(), results = [];
  for (const workerId of ['reader:0', 'reader:1']) {
    const collection = await call('queryDatabaseList', [{ module: 'commissionCollectionPreview', businessNo: fixture.order.orderNo }], { workerId });
    assert.equal(collection.enabled, true, 'The active commission calculation must actually execute');
    const simulation = await call('queryDatabaseList', [{ module: 'commissionRuleSimulation', versionId: fixture.versionId, baseAmount: '250.00' }], { workerId });
    assert.equal(simulation.calculation.amount, 1250, 'An independent five percent calculation must produce 12.50 USD');
    await call('queryDatabaseList', [{ module: 'customerFunds', actorUserId: 1, filters: { customerId: fixture.customer.id } }], { workerId });
    let returned;
    if (stage !== 'unpaid') {
      returned = await call('queryDatabaseList', [{ module: 'commissionReturnPreview', businessNo: fixture.order.orderNo,
        items: [{ goodsId: fixture.goods.id, sourceOrderLineId: fixture.order.items[0].lineId, quantity: stage === 'partial' ? 9 : 1 }] }], { workerId });
      assert.equal(returned.enabled, true, 'The active return commission calculation must actually execute');
      if (stage === 'zero') assert.equal(returned.commissionAmount, 0);
      if (stage === 'partial') assert(returned.commissionAmount > 0, 'Paid commission must be part of the return preview');
    }
    results.push({ workerId, collection, simulationAmount: simulation.calculation.amount, returned });
  }
  assert.deepEqual(snapshot(), before, 'Every persistent SQLite table must stay unchanged during reader previews');
  evidence.observations.push({ stage: `active-${fixture.fulfillment}-${stage}-read-only`, results, tableSnapshot: before }); save();
}
(async () => {
  try {
    pool = createStoreWorkerPool({ adapterModule: path.join(repository, 'src/store/worker-adapter.js'),
      environment: { dataRoot, dataContract: require('../src/shared/update-data-contract').contractForMode('v2'), appPath: repository, isPackaged: false, version: 'independent-read-authority' },
      startupTimeoutMs: 60000, requestTimeoutMs: 15000 });
    await pool.start();
    evidence.driver = require('../src/store/sqlite-driver').nativeDriverStatus();
    if (native) assert.equal(evidence.driver.driver, 'better-sqlite3');
    const initial = await call('queryRuntimeState');
    await mutate('desktop-system-record-save', { ...initial.configs.find(row => row.code === 'currency_code'), entity: 'configs', value: 'USD' });
    const setup = await commission('desktop-commission-preset-apply', { mode: 'disabled' });
    await commission('desktop-commission-setup-confirm', { versionId: setup.versionId, confirmed: true });
    const category = await mutate('desktop-goods-category-save', { name: 'Read authority category' });
    const goods = await mutate('desktop-goods-save', { categoryId: category.id, name: 'Read authority item', size: '8', color: 'NATURE', originalPrice: '100.00', stock: 100 });
    const fixtures = [];
    for (const [index, fulfillment] of ['monthly', 'instant_deduction'].entries()) {
      const rep = 'Read Rep ' + index;
      await mutate('desktop-sales-rep-save', { name: rep, commissionRate: 0.1, baseSalary: '0.00' });
      const customer = await mutate('desktop-customer-save', { name: 'Read Buyer ' + index, salesRep: rep });
      const rule = await commission('desktop-commission-rule-save', { name: 'Read active ' + fulfillment, type: 'order_tier', currencyCode: 'USD',
        basis: 'actual_payment', tierAlgorithm: 'volume', fulfillmentType: fulfillment, tiers: [{ minAmount: '0.00', maxAmount: null, ratePercent: 5 }] });
      const effectiveFrom = businessDate(new Date(), 'Africa/Lagos');
      await commission('desktop-commission-rule-activate', { versionId: rule.versionId, effectiveFrom, reason: 'Independent reader coverage' });
      await commission('desktop-commission-assignment-save', { versionId: rule.versionId, scopeType: 'customer', customerId: customer.id, effectiveFrom, reason: 'Independent reader coverage' });
      const order = (await call('mutateDesktopOrderCreateInDatabase', [{ customer: customer.name, salesRep: rep, items: [{ goodsId: goods.id, quantity: 10 }], ...actor }])).order;
      const fixture = { customer, order, goods, fulfillment, versionId: rule.versionId, rep }; fixtures.push(fixture);
      await checkPreviews(fixture, 'unpaid');
      await call('mutateOrderPaymentInDatabase', [{ orderNo: order.orderNo, cashAmount: '0.00', collection: true, ...actor }]);
      await checkPreviews(fixture, 'zero');
      await call('mutateOrderPaymentInDatabase', [{ orderNo: order.orderNo, cashAmount: '200.00', collection: true, ...actor }]);
      await checkPreviews(fixture, 'partial');
    }
    const runtime = await call('queryRuntimeState');
    const user = runtime.users.find(row => row.id === 1), role = runtime.roles.find(row => row.id === user.roleId);
    const authority = { type: 'desktop', userId: user.id, fingerprint: authorityFingerprint(user, role, runtime.settings.systemAdminRoleId) };
    const authorized = { context: { authority, sessionGeneration: 'independent-authority-session' }, actorKey: 'desktop:' + user.id, expectedRevision: null };
    const beforeScopes = snapshot(), scopeResults = [];
    for (const workerId of ['reader:0', 'reader:1']) {
      for (const fixture of fixtures) {
        const selection = { module: 'salesRepStats', filters: { period: 'all', currencyCode: 'USD', __scopeSalesReps: [fixture.rep] } };
        const unpaged = await call('queryDatabaseStats', [selection], { ...authorized, workerId });
        const paged = await call('queryDatabaseStats', [{ ...selection, page: 1, pageSize: 1 }], { ...authorized, workerId });
        assert.equal(unpaged.total, 1); assert.equal(paged.rows.length, 1);
        assert.equal(paged.rows[0].name, fixture.rep);
        assert.equal(paged.rows[0].paidAmount, 20000);
        scopeResults.push({ workerId, rep: fixture.rep, rows: paged.rows });
      }
      const none = await call('queryDatabaseStats', [{ module: 'salesRepStats', filters: { period: 'all', currencyCode: 'USD', __scopeSalesReps: [] }, page: 1, pageSize: 10 }], { ...authorized, workerId });
      assert.equal(none.total, 0);
    }
    assert.deepEqual(snapshot(), beforeScopes);
    evidence.observations.push({ stage: 'both-readers-trusted-scope-cache-isolation', results: scopeResults }); save();
    const target = fixtures[0], payment = { orderNo: target.order.orderNo, cashAmount: '1.00', collection: true, ...actor };
    const admittedScope = await call('queryMutationScopeState', ['order-payment', payment], authorized);
    const oldOrder = sql('SELECT id,sales_rep,sales_rep_key,payload_json FROM sales_order WHERE id=?', [target.order.id])[0];
    const changedOrder = { ...JSON.parse(oldOrder.payload_json), salesRep: fixtures[1].rep };
    const edit = new DatabaseSync(file);
    try { edit.prepare('UPDATE sales_order SET sales_rep=?,sales_rep_key=?,payload_json=? WHERE id=?').run(fixtures[1].rep, fixtures[1].rep.toLowerCase(), JSON.stringify(changedOrder), oldOrder.id); } finally { edit.close(); }
    const beforeScopeRejection = snapshot();
    await assert.rejects(call('mutateOrderPaymentInDatabase', [payment], { ...authorized, context: { ...authorized.context,
      scopeAssertion: { action: 'order-payment', fingerprint: scopeFingerprint(admittedScope) } } }), error => error.code === 'DATA_SCOPE_CHANGED' && error.outcome === 'not-committed');
    assert.deepEqual(snapshot(), beforeScopeRejection);
    evidence.observations.push({ stage: 'writer-rechecks-admitted-source-scope', tableSnapshot: beforeScopeRejection }); save();
    const changedUser = { ...user, password: crypto.createHash('sha256').update('independent rotated credential').digest('hex') };
    const revoke = new DatabaseSync(file);
    try { revoke.prepare('UPDATE app_user SET payload_json=? WHERE id=?').run(JSON.stringify(changedUser), user.id); } finally { revoke.close(); }
    const beforeRevocation = snapshot();
    for (const workerId of ['reader:0', 'reader:1']) {
      await assert.rejects(call('queryDatabaseStats', [{ module: 'salesRepStats', page: 1, pageSize: 10 }], { ...authorized, workerId }),
        error => error.code === 'SESSION_EXPIRED' && error.outcome === 'not-committed');
    }
    await assert.rejects(call('mutateOrderPaymentInDatabase', [payment], authorized), error => error.code === 'SESSION_EXPIRED' && error.outcome === 'not-committed');
    assert.deepEqual(snapshot(), beforeRevocation);
    evidence.observations.push({ stage: 'both-readers-and-writer-authoritative-credential-revocation', tableSnapshot: beforeRevocation });
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { await pool?.close({ timeoutMs: 15000 }).catch(error => { evidence.closeError = { code: error.code, message: error.message }; }); evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root); }
  console.log('WORKER_READ_AUTHORITY_INDEPENDENT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
