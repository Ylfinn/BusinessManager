const assert = require('node:assert/strict'), path = require('node:path');
const native = require('../src/store/backup-native'), validation = require('../src/store/backup-validation-store');
const { validatePricingSnapshot } = require('../src/store/order-pricing');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN' });
  const actor = { actor: 'admin', actorId: 1 }, action = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, ...actor });
  const category = await action('desktop-goods-category-save', { name: 'Pricing stream' });
  await action('desktop-sales-rep-save', { name: 'Rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Buyer', salesRep: 'Rep', returnBalance: '0', commissionBalance: '0' });
  const goods = await action('desktop-goods-save', { categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '1000', stock: 20 });
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: 'Buyer', items: [{ goodsId: goods.id, quantity: 2 }] })).order;
  for (const [sequence, amount] of [[1,'100'],[2,'200']]) {
    const pricing = { order: { kind:'amount', value:amount } };
    const preview = (await f.store.queryDatabaseDetail({ ...actor, module:'orderPricingPreview', businessNo:order.orderNo, pricing })).row;
    await f.store.mutateOrderPricingInDatabase({ ...actor, orderNo:order.orderNo, pricing, reason:'isolated price evidence',
      operationId:'stream-priced-operation-'+sequence, previewFingerprint:preview.previewFingerprint, expectedDatabaseRevision:preview.databaseRevision });
  }
  const originalBackup = await f.store.queryBusinessBackupSnapshot();
  const file = path.join(f.root, 'pricing-validation.sqlite'); await native.copyDatabaseConsistent(f.file, file);
  const db = native.openNativeDatabase(file), names = ['sales_order','sales_order_item','order_pricing_operation','order_pricing_history','return_order','return_order_item'];
  const arrays = () => Object.fromEntries(names.map(name => [name, native.sqlRows(db, 'SELECT * FROM '+name+' ORDER BY rowid')]));
  const outcome = (tables, version = 4) => { try { validatePricingSnapshot({ version }, tables); return { ok:true }; } catch (error) { return { ok:false, code:error.code, message:error.message }; } };
  const compare = (valid, version = 4) => {
    const before = outcome(arrays(), version), context = validation.createValidationTables(db, { tableNames:names, workDirectory:f.root });
    try { assert.deepEqual(outcome(context.tables, version), before); assert.equal(before.ok, valid); } finally { context.close(); }
  };
  try {
    compare(true); compare(false, 3);
    for (const mutation of [
      "DELETE FROM order_pricing_history WHERE pricing_revision=1",
      "UPDATE order_pricing_history SET source_generation='wrong-generation' WHERE pricing_revision=1",
      "UPDATE order_pricing_history SET order_no='wrong-owner' WHERE pricing_revision=1",
      "UPDATE order_pricing_history SET after_json=json_set(after_json,'$.pricingVersion',1) WHERE pricing_revision=1",
      "UPDATE sales_order SET pricing_version=1,payload_json=json_set(payload_json,'$.pricingVersion',1)"
    ]) {
      db.run('SAVEPOINT rejected_change'); db.run(mutation); compare(false); db.run('ROLLBACK TO rejected_change; RELEASE rejected_change');
    }
    db.run("SAVEPOINT downgraded_backup; UPDATE sales_order SET pricing_version=1,payload_json=json_set(payload_json,'$.pricingVersion',1)");
    const backup = require('../src/store/business-backup'), streaming = require('../src/store/backup-stream');
    const data = { ...originalBackup.snapshot.data, orders:streaming.arraySource(() => db.iterate('SELECT payload_json FROM sales_order ORDER BY id'), row => JSON.parse(row.payload_json)) };
    const captured = await backup.captureSnapshotFile({ db, outputPath:path.join(f.root,'downgraded-pricing-backup.json'), dataSource:data, aiAsOf:originalBackup.snapshot.aiAsOf });
    const index = await backup.openSnapshotFile(captured.path, { workDirectory:f.root });
    try { await assert.rejects(backup.verifySnapshotFile(index, db, { workDirectory:f.root }), /不能降级/); }
    finally { index.close({ remove:true }); db.run('ROLLBACK TO downgraded_backup; RELEASE downgraded_backup'); }
  } finally { db.close(); }
  console.log('BACKUP_PRICING_VALIDATION_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode=1; });
