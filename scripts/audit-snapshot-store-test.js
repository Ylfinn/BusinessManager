'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native: process.argv.includes('--native') });
  const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
  const action = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, ...actor });
  const category = await action('desktop-goods-category-save', { name: 'Audit retention' });
  await action('desktop-sales-rep-save', { name: 'Audit Rep', commissionRate: 0.07, baseSalary: '0' });
  await action('desktop-customer-save', { name: 'Audit Buyer', salesRep: 'Audit Rep' });
  const goods = await action('desktop-goods-save', { name: 'Original historical name', categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '100', stock: 100 });
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ customer: 'Audit Buyer', items: [{ goodsId: goods.id, quantity: 2 }], ...actor })).order;
  await f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '10', collection: true, ...actor });
  const second = await f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '10', collection: true, ...actor });
  const expected = second.auditRows.find(row => row.action === '订单收款');
  assert(expected && expected.before && expected.after);
  const persisted = f.readTable('audit_log').find(row => row.id === expected.id);
  const raw = JSON.parse(persisted.payload_json);
  assert(!Object.hasOwn(raw, 'before') && !Object.hasOwn(raw, 'after'), 'The real writer must persist each exact historical snapshot only once');
  assert.equal(raw.beforeJson, expected.beforeJson);
  assert.equal(raw.afterJson, expected.afterJson);
  const legacyData = { auditLog: [structuredClone(raw)], configs: [{ code: 'currency_code', value: 'USD' }] };
  require('../src/shared/mobile-order').applyMobileDefaults(legacyData);
  assert.deepEqual(legacyData.auditLog[0], expected, 'Existing legacy normalization must understand the persisted record');
  const paid = f.readTable('order_payment').filter(row => row.order_id === order.id);
  assert.equal(paid.length, 2);
  assert.equal(paid.reduce((sum, row) => sum + row.cash_amount, 0), 2000, 'Two USD 10 collections must total 2,000 cents');
  const list = await f.store.queryDatabaseList({ module: 'auditLog', page: 1, pageSize: 20, filters: { action: '订单收款' } });
  assert.deepEqual(list.rows.find(row => row.id === expected.id), expected, 'The public audit query retains parsed and JSON snapshots');

  // A pre-existing large, plain-JSON audit must not enter runtime/bootstrap or
  // the next unrelated action. This is a historical input, not a new format.
  const large = { ...expected, id: Math.max(...f.readTable('audit_log').map(row => row.id)) + 1,
    before: { note: '历史依据'.repeat(200000) }, after: { note: '原始证据'.repeat(200000) } };
  large.beforeJson = JSON.stringify(large.before); large.afterJson = JSON.stringify(large.after);
  const native = require('../src/store/backup-native');
  const db = native.openNativeDatabase(f.file);
  try {
    db.run('INSERT INTO audit_log(id,created_at,actor,action,entity_type,entity_id,entity_no,summary,payload_json) VALUES($id,$time,$actor,$action,$type,$entity,$no,$summary,$json)', {
      $id: large.id, $time: large.createdAt, $actor: large.actor, $action: large.action, $type: large.entityType,
      $entity: large.entityId, $no: large.entityNo, $summary: large.summary, $json: JSON.stringify(large)
    });
  } finally { db.close(); }
  const runtime = await f.store.queryRuntimeState();
  assert.equal(runtime.auditLog[0].id, large.id);
  assert(Buffer.byteLength(JSON.stringify(runtime.auditLog)) < 2048, 'Runtime state must use a bounded audit high-water mark');
  const summary = await f.store.queryDatabaseList({ module: 'auditLog', summaryOnly: true, page: 1, pageSize: 2, filters: { action: '订单收款' } });
  assert.equal(summary.total, 3);
  assert.equal(summary.rows.length, 2);
  assert(summary.rows.every(row => row.summaryOnly && !Object.hasOwn(row, 'beforeJson') && !Object.hasOwn(row, 'before')));
  assert(Buffer.byteLength(JSON.stringify(summary)) < 4096, 'Audit pages must remain small independently of snapshot size');
  const lastPage = await f.store.queryDatabaseList({ module: 'auditLog', summaryOnly: true, page: 2, pageSize: 2, filters: { action: '订单收款' } });
  assert.equal(lastPage.total, 3);
  assert.equal(lastPage.rows.length, 1, 'The earlier history stays reachable through ordinary paging');
  const detail = await f.store.queryDatabaseDetail({ module: 'auditLog', rowId: large.id, auditSnapshotJsonOnly: true });
  assert.equal(detail.row.beforeJson, large.beforeJson);
  assert.equal(detail.row.afterJson, large.afterJson);
  assert(!Object.hasOwn(detail.row, 'before'));
  assert.equal((await f.store.queryDatabaseDetail({ module: 'auditLog', rowId: large.id, filters: { __scopeSalesReps: ['Audit Rep'] } })).row, null, 'Detail scope must be as narrow as the audit list');
  const reader = native.openNativeDatabase(f.file, { readonly: true });
  try {
    const expression = require('../src/store/audit-access-paths').TARGET_NAME_SQL;
    const plan = native.sqlRows(reader, 'EXPLAIN SELECT id,created_at,actor,action,entity_type,entity_id,entity_no,summary,' + expression + ' AS targetName FROM audit_log INDEXED BY idx_audit_access_v1_time ORDER BY created_at DESC,id DESC LIMIT 2');
    const tablePage = Number(native.scalar(reader, "SELECT rootpage FROM sqlite_master WHERE type='table' AND name='audit_log'"));
    const tableCursors = plan.filter(op => op.opcode === 'OpenRead' && Number(op.p2) === tablePage).map(op => op.p1);
    assert(!plan.some(op => op.opcode === 'Column' && tableCursors.includes(op.p1)), 'The list query must read its covering index, not audit snapshot pages');
  } finally { reader.close(); }
  await action('desktop-customer-save', { name: 'Unrelated action after large audit', salesRep: 'Audit Rep' });
  assert.equal(f.readTable('audit_log').find(row => row.id === large.id).payload_json, JSON.stringify(large), 'An unrelated action must not rewrite an older audit');

  const snapshot = await f.store.queryBusinessBackupSnapshot();
  const file = await f.store.queryBusinessBackupFile();
  let prepared;
  try {
    const index = await require('../src/store/business-backup').openSnapshotFile(file.path, { workDirectory: file.workDirectory });
    try {
      assert.equal(index.checksum('/snapshot/data/auditLog'), require('../src/store/business-backup').checksum(snapshot.snapshot.data.auditLog));
    } finally { index.close({ remove: true }); }
    prepared = await f.store.prepareBusinessBackupFile({ path: file.path });
    assert(prepared.reportData);
    const result = await f.store.importBusinessBackupFile(prepared, { audit: { ...actor, action: '审计完整恢复测试', entityType: 'backup', createdAt: new Date().toISOString(), summary: 'isolated historical audit restore' } });
    assert(result.restored);
    const restored = await f.store.queryDatabaseList({ module: 'auditLog', page: 1, pageSize: 20, filters: { action: '订单收款' } });
    assert.deepEqual(restored.rows.find(row => row.id === expected.id), expected);
    assert.deepEqual(restored.rows.find(row => row.id === large.id), large);
    assert.equal((await f.store.databaseHealthCheck()).ok, true);
    console.log('AUDIT_SNAPSHOT_STORE_PASS', JSON.stringify({ root: f.root, engine: process.argv.includes('--native') ? 'native' : 'compatibility', storedBytes: Buffer.byteLength(persisted.payload_json), originalBytes: Buffer.byteLength(JSON.stringify(expected)), backupBytes: fs.statSync(file.path).size }));
  } finally {
    if (prepared) f.store.disposeBusinessBackupWork(prepared);
    f.store.disposeBusinessBackupWork(file);
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
