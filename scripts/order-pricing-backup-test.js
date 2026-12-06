'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),
    [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', native });
  const { store } = f;
  const actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const backupTools = require('../src/store/business-backup');
  const quoted = name => '"' + name.replaceAll('"', '""') + '"';
  const persistedState = () => {
    const db = new f.SQL.Database(fs.readFileSync(f.file));
    try {
      const names = f.rows(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(row => row.name);
      return Object.fromEntries(names.map(name => {
        const primaryKey = f.rows(db, 'PRAGMA table_info(' + quoted(name) + ')')
          .filter(column => Number(column.pk) > 0).sort((left, right) => Number(left.pk) - Number(right.pk));
        const order = primaryKey.length ? primaryKey.map(column => quoted(column.name)).join(',') : 'rowid';
        return [name, f.rows(db, 'SELECT * FROM ' + quoted(name) + ' ORDER BY ' + order)];
      }));
    } finally { db.close(); }
  };
  const history = orderId => f.readTable('order_pricing_history').filter(row => row.order_id === orderId);
  const generation = () => f.readTable('app_meta').find(row => row.key === 'ledger_generation').value;
  const recheck = async () => {
    const backup = await store.queryBusinessBackupSnapshot();
    assert.equal(backup.schemaVersion, 10);
    assert.equal(backup.snapshot.version, 4);
    await store.queryBusinessBackupInfo(backup.snapshot);
    return backup;
  };
  const seal = snapshot => {
    for (const module of Object.values(snapshot.modules)) {
      module.counts = Object.fromEntries(Object.entries(module.tables).map(([name, rows]) => [name, rows.length]));
      module.checksum = backupTools.checksum(module.tables);
    }
    delete snapshot.checksum;
    snapshot.checksum = backupTools.checksum(snapshot);
    return snapshot;
  };
  const rejectWithoutChanges = async (snapshot, label) => {
    const original = persistedState();
    const integrityError = error => /^(?:ORDER_PRICING_|BACKUP_INTEGRITY_)/.test(error.code || '');
    await assert.rejects(store.queryBusinessBackupInfo(snapshot), integrityError, label + ': preview must reject');
    assert.deepEqual(persistedState(), original, label + ': preview changed destination tables');
    await assert.rejects(store.importStateAndAiSnapshot(null, null, null, snapshot), integrityError, label + ': import must reject');
    assert.deepEqual(persistedState(), original, label + ': rejected import changed destination tables');
  };

  const category = await action('desktop-goods-category-save', { name: 'Pricing backup evidence' });
  await action('desktop-sales-rep-save', { name: 'Rep', baseSalary: '0', commissionRate: 0 });
  const customer = await action('desktop-customer-save', { name: 'Buyer', salesRep: 'Rep', returnBalance: '0', commissionBalance: '0' });
  const a = await action('desktop-goods-save', { categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '30000', stock: 100, customerCommissionRate: 0 });
  const b = await action('desktop-goods-save', { categoryId: category.id, size: '10', color: 'NATURE', originalPrice: '20000', stock: 100, customerCommissionRate: 0 });
  const role = await action('desktop-role-save', { name: 'Pricing note clerk', code: 'pricing_note_clerk', scope: '全部', permissions: ['orderMoney', 'createOrder'] });
  const clerk = await action('desktop-user-save', { username: 'pricing_clerk', nickname: 'Clerk', password: 'Pricing-clerk-123', roleId: role.id, status: '启用' });
  const original = (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: 'Buyer',
    items: [{ goodsId: a.id, quantity: 2 }, { goodsId: b.id, quantity: 2 }] })).order;
  let operationNumber = 0;
  const changePrice = async (order, pricing, reason) => {
    const proposal = (await store.queryDatabaseDetail({ ...actor, module: 'orderPricingPreview', businessNo: order.orderNo, pricing })).row;
    return (await store.mutateOrderPricingInDatabase({ ...actor, orderNo: order.orderNo, pricing, reason,
      operationId: 'backup-price-operation-' + (++operationNumber), previewFingerprint: proposal.previewFingerprint,
      expectedDatabaseRevision: proposal.databaseRevision })).order;
  };
  const first = await changePrice(original, { lines: [{ goodsId: a.id, kind: 'unit-price', value: '25000' }], order: { kind: 'amount', value: '9000' } }, 'First agreed price');
  assert.equal(first.orderAmount, 8100000);
  await recheck();
  const second = await changePrice(first, { lines: [{ goodsId: a.id, kind: 'unit-price', value: '25000' }], order: { kind: 'amount', value: '8000' } }, 'Second agreed price');
  assert.equal(second.orderAmount, 8200000);
  await recheck();
  const cancelled = await changePrice(second, { reset: true }, 'Cancel the agreed discount');
  assert.equal(cancelled.orderAmount, 10000000);
  assert.equal(cancelled.pricingRevision, 3);
  await recheck();

  const confirmedHistory = history(original.id);
  await store.mutateDesktopOrderSaveInDatabase({ actor: 'pricing_clerk', actorId: clerk.id, id: cancelled.id,
    orderNo: cancelled.orderNo, customer: 'Buyer', salesRep: 'Rep', remark: 'A later ordinary note',
    items: cancelled.items.map(item => ({ goodsId: item.goodsId, lineId: item.lineId, size: item.size, color: item.color, quantity: item.quantity })) });
  await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: cancelled.orderNo, cashAmount: '30000', collection: true });
  // The existing customer dependency rule permits a case-only name update.
  // A different referenced-customer identity is intentionally not renameable.
  await action('desktop-customer-save', { id: customer.id, name: 'BUYER', salesRep: 'Rep', returnBalance: '0', commissionBalance: '0' });
  assert.deepEqual(history(original.id), confirmedHistory, 'Notes, payments and current customer names must not rewrite confirmed pricing history');
  const posted = f.readTable('sales_order').find(row => row.id === original.id);
  assert.equal(posted.order_amount, 10000000);
  assert.equal(posted.paid_amount, 3000000);
  assert.equal(f.readTable('customer').find(row => row.id === customer.id).name, 'BUYER');
  assert.equal(JSON.parse(posted.payload_json).customer, 'Buyer', 'The original business snapshot retains the customer spelling used when it was created');
  await recheck();

  // Keep a second order unpaid so a genuine later price revision can be added
  // after restore. History may legitimately span more than one generation.
  const request = { ...actor, customer: 'BUYER', items: [{ goodsId: b.id, quantity: 1 }],
    pricing: { order: { kind: 'amount', value: '1000' } } };
  const proposal = (await store.queryDatabaseDetail({ ...request, module: 'orderPricingPreview' })).row;
  const other = (await store.mutateDesktopOrderCreateInDatabase({ ...request, reason: 'Price when creating a new order',
    operationId: 'backup-priced-create-operation', previewFingerprint: proposal.previewFingerprint,
    expectedDatabaseRevision: proposal.databaseRevision })).order;
  assert.equal(other.orderAmount, 1900000);
  const complete = await recheck();

  const missingFirst = structuredClone(complete.snapshot);
  const missingTables = missingFirst.modules.business.tables;
  const removed = missingTables.order_pricing_history.find(row => row.order_id === original.id && row.pricing_revision === 1);
  assert(removed);
  missingTables.order_pricing_history = missingTables.order_pricing_history.filter(row => row.id !== removed.id);
  missingTables.order_pricing_operation = missingTables.order_pricing_operation.filter(row => row.operation_id !== removed.operation_id);
  await rejectWithoutChanges(seal(missingFirst), 'A checksummed backup missing the first confirmed revision');

  const wrongFinalPrice = structuredClone(complete.snapshot);
  const wrongTables = wrongFinalPrice.modules.business.tables;
  const head = wrongTables.order_pricing_history.find(row => row.order_id === original.id && row.pricing_revision === 3);
  const previous = wrongTables.order_pricing_history.find(row => row.order_id === original.id && row.pricing_revision === 2);
  const mismatched = JSON.parse(previous.after_json);
  mismatched.pricingRevision = 3;
  // This is a complete, internally conserved 82,000 price snapshot, but the
  // actual order's final confirmed cancellation restored its price to 100,000.
  head.after_json = JSON.stringify(mismatched);
  assert.equal(JSON.parse(head.after_json).orderAmount, 8200000);
  await rejectWithoutChanges(seal(wrongFinalPrice), 'A full history whose final price differs from the restored order');

  const beforeGeneration = generation();
  const preservedHistory = f.readTable('order_pricing_history');
  const preservedPayments = f.readTable('order_payment');
  await store.importStateAndAiSnapshot(null, null, null, complete.snapshot);
  assert.notEqual(generation(), beforeGeneration);
  assert.deepEqual(f.readTable('order_pricing_history'), preservedHistory);
  assert.deepEqual(f.readTable('order_payment'), preservedPayments);
  await recheck();
  const next = await changePrice(other, { order: { kind: 'amount', value: '2000' } }, 'A later agreement after a complete restore');
  assert.equal(next.orderAmount, 1800000);
  const mixedHistory = history(other.id);
  assert.equal(mixedHistory.length, 2);
  assert.notEqual(mixedHistory[0].source_generation, mixedHistory[1].source_generation);
  const mixedBackup = await recheck();
  await store.importStateAndAiSnapshot(null, null, null, mixedBackup.snapshot);
  assert.deepEqual(history(other.id), mixedHistory);
  await recheck();
  console.log('ORDER_PRICING_BACKUP_PASS', native ? 'native' : 'sqljs', f.root);
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
