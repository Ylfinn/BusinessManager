'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), { spawnSync } = require('node:child_process');
const cache = require('../src/runtime-state-cache');
const size = 7 * 1024 * 1024;
async function collect() { for (let pass = 0; pass < 5; pass++) { global.gc(); await new Promise(resolve => setImmediate(resolve)); } }
function input(field) {
  const row = { id: 1, orderNo: 'RETENTION-1', date: '2026-01-01', currencyCode: 'USD', paidAmount: 0, collectionProcessed: false, items: [], paymentRecords: [] };
  row[field] = Buffer.alloc(size, 82).toString('utf8');
  return row;
}
async function child(mode) {
  assert.equal(typeof global.gc, 'function');
  await collect(); const before = process.memoryUsage().heapUsed;
  if (mode === 'control') globalThis.retained = input('deleteReason').deleteReason.slice(0, 240);
  else globalThis.retained = cache.boundRows('orders', [input(mode)]);
  await collect(); const after = process.memoryUsage().heapUsed;
  const retained = globalThis.retained;
  console.log(JSON.stringify({ mode, node: process.versions.node, v8: process.versions.v8, before, after, retainedHeapBytes: after - before,
    visibleBytes: Buffer.byteLength(JSON.stringify(retained)), detailsDeferred: typeof retained === 'object' ? retained[0]?.detailsDeferred : undefined }));
}
async function legal() {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
  const store = fixture.store, action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0'; process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
  const category = await action('desktop-goods-category-save', { name: 'Long reason validation' });
  await action('desktop-sales-rep-save', { name: 'Reason rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Reason buyer', salesRep: 'Reason rep', returnBalance: '0', commissionBalance: '0' });
  const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Reason goods', size: '8', color: 'NATURE', originalPrice: '1', stock: 2 });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Reason buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin' })).order;
  const payload = { orderNo: order.orderNo, reason: Buffer.alloc(size, 82).toString('utf8'), actor: 'admin' };
  require('../src/store/rpc-protocol').validateData(payload, { maxBytes: 32 * 1024 * 1024 });
  const result = await store.mutateDesktopOrderDeleteInDatabase(payload);
  assert.equal(result.order.deleteReason.length, size);
  const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(fixture.file, { readOnly: true });
  let length; try { length = db.prepare('SELECT length(delete_reason) AS size FROM sales_order WHERE order_no=?').get(order.orderNo).size; } finally { db.close(); }
  assert.equal(length, size);
  const evidence = { legalDeletion: true, orderNo: order.orderNo, storedReasonLength: length, fixture: fixture.root, database: fixture.file };
  fs.writeFileSync(path.join(fixture.root, 'long-reason-legality.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
async function parent() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-runtime-retention-'));
  const results = [];
  for (const [name, executable, extraEnv] of [['node', process.execPath, {}], ['electron-node', require('../vendor/test-runner/node_modules/electron'), { ELECTRON_RUN_AS_NODE: '1' }]]) {
    for (const mode of ['control','deleteReason','paymentMethod']) {
      const result = spawnSync(executable, ['--expose-gc', __filename, '--child', mode], { windowsHide: true, encoding: 'utf8', timeout: 30000, env: { ...process.env, ...extraEnv } });
      assert.equal(result.status, 0, (result.stderr || result.stdout).slice(0, 1000));
      const value = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)); results.push({ runtime: name, ...value });
    }
  }
  const report = { results, limit: cache.MAX_BYTES, passed: results.filter(value => value.mode !== 'control').every(value => value.retainedHeapBytes <= cache.MAX_BYTES) };
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2)); console.log('Evidence: ' + root);
  assert(report.passed, 'Short previews retained their large parent strings beyond the cache budget');
  console.log('RUNTIME_STATE_CACHE_RETENTION_PASS');
}
(process.argv.includes('--child') ? child(process.argv.at(-1)) : process.argv.includes('--legal') ? legal() : parent())
  .catch(error => { console.error(error.stack); process.exitCode = 1; });
