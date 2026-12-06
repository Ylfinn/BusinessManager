'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), cp = require('node:child_process');
const fixture = require('./store-source-fixture.cjs');
const engine = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9) || 'builtin';
if (engine === 'native' && !process.versions.electron) {
  const child = cp.spawnSync(require(path.join(fixture.repository, 'vendor/test-runner/node_modules/electron')), [__filename, ...process.argv.slice(2)], {
    cwd: fixture.repository, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 45000
  });
  process.exit(child.status ?? 1);
}
const json = JSON.stringify;
const businessTables = ['sales_order', 'order_payment', 'order_payment_item_allocation', 'customer', 'customer_commission_ledger',
  'customer_commission_account', 'customer_commission_payable', 'customer_commission_adjustment', 'customer_return_account',
  'finance_transaction', 'financial_adjustment', 'goods', 'stock_history', 'commission_rule_version', 'commission_rule_assignment', 'business_no_counter'];
const atomicTables = [...businessTables, 'sales_order_item', 'historical_repair', 'audit_log', 'local_mutation_receipt', 'dashboard_revision', 'cloud_dashboard_outbox'];
function seedLinks(db, prefix, count, options = {}) {
  const next = table => Number(db.prepare('SELECT COALESCE(MAX(id),0)+1 AS id FROM ' + table).get().id);
  const goodsId = next('goods'), orderId = next('sales_order'), name = 'Batch evidence product ' + prefix;
  const product = { id: goodsId, name, size: '8', color: 'NATURE', stock: 500, price: 1000 };
  db.prepare('INSERT INTO goods(id,name,size,color,price,stock,payload_json) VALUES(?,?,?,?,?,?,?)').run(goodsId, name, '8', 'NATURE', 1000, 500, json(product));
  const snapshots = Array.from({ length: count }, (_, index) => ({ lineId: prefix + ':' + (index + 1), goodsId, itemName: name, name, size: '8', color: 'NATURE', quantity: 1, unitPrice: 1000, amount: 1000 }));
  db.prepare('INSERT INTO sales_order(id,order_no,customer,order_date,payload_json) VALUES(?,?,?,?,?)').run(orderId, prefix, 'Batch evidence buyer', '2026-01-01 10:00:00', json({ id: orderId, orderNo: prefix, items: snapshots }));
  const ids = [], insert = db.prepare('INSERT INTO sales_order_item(id,order_id,order_no,line_index,line_id,goods_id,item_name,quantity,unit_price,amount,payload_json) VALUES(?,?,?,?,?,NULL,?,?,?,?,?)');
  for (const [index, snapshot] of snapshots.entries()) {
    const id = next('sales_order_item'); ids.push(id);
    const value = options.ambiguousLast && index === count - 1 ? { ...snapshot, color: 'MISSING ORIGINAL COLOR' } : snapshot;
    insert.run(id, orderId, prefix, index + 1, snapshot.lineId, snapshot.itemName, 1, 1000, 1000, json(value));
  }
  return { goodsId, orderId, prefix, ids };
}
(async () => {
  let f = null, failure = null;
  const checks = [], report = { name: 'history-repair-batch-independent', engine, directory: fixture.fixtureDirectory('history-batch-report'), gui: false };
  const stability = fixture.captureStability(['src/store.js', 'src/main.js', 'src/mutation-descriptors.js', 'src/store/history-repair.js'], ['history-repair-batch-independent-test.cjs', 'facade-worker-fixture.cjs', 'observed-worker-adapter.cjs', 'legacy-commission-backfill-test.cjs']);
  try {
    f = await require('./facade-worker-fixture.cjs').createFixture({ engine, money2: false }); report.directory = f.directory; report.sourceSha256 = f.sourceSha256;
    const DatabaseSync = require('node:sqlite').DatabaseSync;
    const raw = callback => { const db = new DatabaseSync(f.file); try { return callback(db); } finally { db.close(); } };
    const current = () => ({ expectedSourceRevision: Number(f.rows('SELECT revision FROM dashboard_revision WHERE id=1')[0]?.revision || 0),
      expectedSourceGeneration: String(f.rows("SELECT value FROM app_meta WHERE key='ledger_generation'")[0]?.value || '') });
    const repair = (action, payload) => f.invoke('mutateHistoryRepairInDatabase', action, { ...f.actor, historyRepairAuthorized: true, ...payload });
    const preview = (search, extra = {}) => repair('desktop-history-repair-batch-preview', { ...current(), filters: { search }, ...extra });
    const confirm = (record, extra = {}) => repair('desktop-history-repair-batch-confirm', { previewId: record.previewId, evidenceHash: record.evidenceHash, expectedSourceGeneration: current().expectedSourceGeneration, ...extra });
    const focus = raw(db => seedLinks(db, 'SO-BATCH-FOCUS', 5, { ambiguousLast: true }));
    const broad = raw(db => seedLinks(db, 'SO-BATCH-PAGED', 103));
    const legacy = raw(db => {
      const adapter = { run(sql, params = {}) { return Object.keys(params).length ? db.prepare(sql).run(params) : db.exec(sql); } };
      const rows = (_db, sql, params = {}) => Object.keys(params).length ? db.prepare(sql).all(params) : db.prepare(sql).all();
      const scalar = (_db, sql, params = {}, fallback = null) => Object.values(rows(_db, sql, params)[0] || {})[0] ?? fallback;
      db.exec('BEGIN');
      try { const value = require('./legacy-commission-backfill-test.cjs').seedFixture(adapter, rows, scalar); db.exec('COMMIT'); return value; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    });
    const linkedLegacy = legacy.records[4];
    raw(db => {
      db.prepare('UPDATE sales_order_item SET goods_id=NULL WHERE order_id=?').run(linkedLegacy.orderId);
      const allocation = db.prepare('SELECT * FROM order_payment_item_allocation WHERE payment_id=?').get(linkedLegacy.paymentId);
      const original = db.prepare('SELECT item_name FROM sales_order_item WHERE order_id=?').get(linkedLegacy.orderId);
      db.prepare('UPDATE order_payment_item_allocation SET goods_id=NULL,payload_json=? WHERE id=?').run(json({ ...JSON.parse(allocation.payload_json), itemName: original.item_name }), allocation.id);
    });
    const reviewer = { id: 9002, username: 'batch-non-admin', roleId: 9002, role: 'Batch reviewer', status: '启用', password: 'fixture-hash' };
    const reviewerRole = { id: 9002, name: 'Batch reviewer', code: 'batch_reviewer', scope: '全部', permissions: ['dataManage'] };
    raw(db => {
      db.prepare('INSERT OR IGNORE INTO dashboard_revision(id,revision,updated_at) VALUES(1,0,?)').run('2026-01-01T00:00:00.000Z');
      db.prepare('INSERT INTO role(id,name,code,scope,payload_json) VALUES(?,?,?,?,?)').run(9002, reviewerRole.name, reviewerRole.code, reviewerRole.scope, json(reviewerRole));
      db.prepare('INSERT INTO app_user(id,username,role_id,role,status,payload_json) VALUES(?,?,?,?,?,?)').run(9002, reviewer.username, 9002, reviewerRole.name, reviewer.status, json(reviewer));
    });
    const before = f.books(businessTables), beforeItems = f.books(['sales_order_item', 'dashboard_revision']);
    let record = await preview(focus.prefix);
    assert.equal(record.items.length, 4); assert.equal(record.skipped.length, 1); assert.equal(record.summary.scannedCount, 5); assert.equal(record.summary.hasMore, false);
    assert(record.items.every(item => item.changes.length && item.changes.every(change => change.before !== change.after)));
    assert(record.skipped[0].reason); assert.deepEqual(f.books(businessTables), before); assert.deepEqual(f.books(['sales_order_item', 'dashboard_revision']), beforeItems);
    assert.equal(f.rows('SELECT status FROM historical_repair WHERE id=?', [record.previewId])[0].status, 'preview');
    checks.push({ name: 'one preview groups unique links across a document and excludes ambiguous evidence without business changes', passed: true });
    const emptyBefore = f.books(['historical_repair', 'dashboard_revision']);
    const empty = await preview('NO-BATCH-CANDIDATE'); assert.equal(empty.items.length, 0); assert.equal(empty.previewId, null); assert.deepEqual(f.books(['historical_repair', 'dashboard_revision']), emptyBefore);
    checks.push({ name: 'empty scans create no unusable parent or child history records', passed: true });
    const rejectBefore = f.books(atomicTables);
    await assert.rejects(preview(focus.prefix, { expectedSourceGeneration: 'another-ledger' }));
    await assert.rejects(preview(focus.prefix, { expectedSourceRevision: current().expectedSourceRevision + 1 }));
    await assert.rejects(confirm(record, { evidenceHash: 'forged' }));
    await assert.rejects(confirm(record, { expectedSourceGeneration: 'another-ledger' }));
    await assert.rejects(repair('desktop-history-repair-batch-preview', { ...current(), filters: { search: focus.prefix }, historyRepairAuthorized: false }), { code: 'FORBIDDEN' });
    const authority = { type: 'desktop', userId: reviewer.id, fingerprint: require('../src/store/worker-control').authorityFingerprint(reviewer, reviewerRole, Number(f.rows("SELECT value FROM app_meta WHERE key='system_admin_role_id'")[0]?.value || 0)) };
    await assert.rejects(f.store.withStoreRequestContext({ authority, actorKey: 'desktop:' + reviewer.id, sessionGeneration: 'non-admin-fixture', assertCurrent() {} }, () => f.store.mutateHistoryRepairInDatabase('desktop-history-repair-batch-preview', { ...current(), filters: { search: focus.prefix }, historyRepairAuthorized: true, actorId: reviewer.id })), { code: 'FORBIDDEN' });
    assert.deepEqual(f.books(atomicTables), rejectBefore);
    checks.push({ name: 'wrong ledger, stale revision, forged evidence and denied authority roll back receipts and every business table', passed: true });
    const first = record.items[0], originalItem = f.rows('SELECT payload_json FROM sales_order_item WHERE id=?', [Number(first.issueKey.split(':')[1])])[0].payload_json;
    raw(db => db.prepare('UPDATE sales_order_item SET payload_json=? WHERE id=?').run(json({ ...JSON.parse(originalItem), color: 'changed after preview' }), Number(first.issueKey.split(':')[1])));
    const evidenceBefore = f.books(atomicTables); await assert.rejects(confirm(record)); assert.deepEqual(f.books(atomicTables), evidenceBefore);
    raw(db => db.prepare('UPDATE sales_order_item SET payload_json=? WHERE id=?').run(originalItem, Number(first.issueKey.split(':')[1])));
    checks.push({ name: 'changed original evidence rejects the complete batch before any member is applied', passed: true });
    const parentRecord = f.rows('SELECT source_revision,source_amount_format_version,proposal_json FROM historical_repair WHERE id=?', [record.previewId])[0];
    raw(db => db.prepare('UPDATE dashboard_revision SET revision=revision+1 WHERE id=1').run());
    const staleBefore = f.books(atomicTables); await assert.rejects(confirm(record)); assert.deepEqual(f.books(atomicTables), staleBefore);
    raw(db => db.prepare('UPDATE dashboard_revision SET revision=? WHERE id=1').run(parentRecord.source_revision));
    raw(db => db.prepare('UPDATE historical_repair SET source_amount_format_version=2 WHERE id=?').run(record.previewId));
    const formatBefore = f.books(atomicTables); await assert.rejects(confirm(record)); assert.deepEqual(f.books(atomicTables), formatBefore);
    raw(db => db.prepare('UPDATE historical_repair SET source_amount_format_version=? WHERE id=?').run(parentRecord.source_amount_format_version, record.previewId));
    raw(db => db.prepare('UPDATE historical_repair SET proposal_json=? WHERE id=?').run(json({ ...JSON.parse(parentRecord.proposal_json), items: [JSON.parse(parentRecord.proposal_json).items[0], JSON.parse(parentRecord.proposal_json).items[0]] }), record.previewId));
    const membershipBefore = f.books(atomicTables); await assert.rejects(confirm(record)); assert.deepEqual(f.books(atomicTables), membershipBefore);
    raw(db => db.prepare('UPDATE historical_repair SET proposal_json=? WHERE id=?').run(parentRecord.proposal_json, record.previewId));
    checks.push({ name: 'stale confirmation revision, switched amount format and forged parent membership reject all members', passed: true });
    const child = f.rows('SELECT proposal_json FROM historical_repair WHERE id=?', [first.previewId])[0].proposal_json;
    raw(db => db.prepare('UPDATE historical_repair SET proposal_json=? WHERE id=?').run(json({ ...JSON.parse(child), money: false, fields: { commission_earned: 999999 } }), first.previewId));
    const forgedBefore = f.books(atomicTables); await assert.rejects(confirm(record)); assert.deepEqual(f.books(atomicTables), forgedBefore);
    raw(db => db.prepare('UPDATE historical_repair SET proposal_json=? WHERE id=?').run(child, first.previewId));
    checks.push({ name: 'tampered persisted proposal cannot inject a monetary field into a relation batch', passed: true });
    const secondId = Number(record.items[1].issueKey.split(':')[1]);
    raw(db => db.exec("CREATE TRIGGER fixture_batch_fail BEFORE UPDATE OF goods_id ON sales_order_item WHEN NEW.id=" + secondId + " BEGIN SELECT RAISE(ABORT,'Controlled batch member failure'); END"));
    const faultBefore = f.books(atomicTables); await assert.rejects(confirm(record), /Controlled batch member failure/); assert.deepEqual(f.books(atomicTables), faultBefore);
    raw(db => db.exec('DROP TRIGGER fixture_batch_fail'));
    checks.push({ name: 'a later member failure rolls back earlier links, audit rows, all statuses, outbox, revision and receipt', passed: true });
    const applied = await confirm(record, { proposal: { type: 'link', fields: { earned_amount: 999999 }, money: false }, items: [{ issueKey: 'account:1:NGN' }], confirmAmounts: true });
    assert.equal(applied.appliedCount, 4); assert.equal(applied.money, false); assert.equal(f.rows('SELECT COUNT(*) AS count FROM sales_order_item WHERE order_id=? AND goods_id IS NULL', [focus.orderId])[0].count, 1);
    assert.deepEqual(f.books(businessTables), before); assert.equal(f.rows('SELECT COUNT(*) AS count FROM historical_repair WHERE status=? AND id IN (' + record.items.map(() => '?').join(',') + ')', ['applied', ...record.items.map(item => item.previewId)])[0].count, 4);
    const backup = new DatabaseSync(applied.backupPath, { readOnly: true }); try { assert.equal(backup.prepare('PRAGMA quick_check').get().quick_check, 'ok'); assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM sales_order_item WHERE order_id=? AND goods_id IS NULL').get(focus.orderId).count, 5); } finally { backup.close(); }
    const replayBefore = f.books([...businessTables, 'sales_order_item', 'historical_repair', 'audit_log', 'dashboard_revision', 'cloud_dashboard_outbox']);
    const replay = await confirm(record); assert.equal(replay.alreadyApplied, true); assert.deepEqual(f.books([...businessTables, 'sales_order_item', 'historical_repair', 'audit_log', 'dashboard_revision', 'cloud_dashboard_outbox']), replayBefore);
    checks.push({ name: 'one verified backup and transaction apply only sealed links; replay adds no link, audit or business revision', passed: true });
    const pageBefore = f.books(businessTables), firstPage = await preview(broad.prefix); assert.equal(firstPage.items.length, 100); assert.equal(firstPage.summary.hasMore, true); assert(firstPage.nextCursor);
    await confirm(firstPage); const nextPage = await preview(broad.prefix, { cursor: firstPage.nextCursor }); assert.equal(nextPage.items.length, 3); assert.equal(nextPage.summary.hasMore, false);
    assert(nextPage.items.every(item => !firstPage.items.some(firstItem => firstItem.issueKey === item.issueKey))); await confirm(nextPage);
    assert.equal(f.rows('SELECT COUNT(*) AS count FROM sales_order_item WHERE order_id=? AND goods_id IS NULL', [broad.orderId])[0].count, 0); assert.deepEqual(f.books(businessTables), pageBefore);
    checks.push({ name: 'bounded keyset batches continue after an earlier batch changes revision and removes candidates without skipping remaining lines', passed: true });
    const moneyColumns = 'id,base_amount,earned_amount,deferred_amount,deduction_amount,wallet_amount,recovery_amount,balance_delta,recovery_delta,currency_code,rule_version_id,payload_json';
    const ledgerMoneyBefore = f.rows('SELECT ' + moneyColumns + ' FROM customer_commission_ledger ORDER BY id');
    const omitGoods = values => values.map(value => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'goods_id')));
    const allocationValuesBefore = omitGoods(f.rows('SELECT * FROM order_payment_item_allocation ORDER BY id'));
    const legacyBefore = f.books(businessTables), legacyPreview = await preview('SO-20260809-');
    assert(legacyPreview.items.some(item => item.kind === 'legacy-commission-backfill')); assert(legacyPreview.skipped.some(item => item.kind === 'legacy-commission-backfill'));
    assert(legacyPreview.items.some(item => item.kind === 'goods-link' && item.businessNo === linkedLegacy.orderNo));
    assert(legacyPreview.items.some(item => item.kind === 'payment-goods-link' && item.businessNo === linkedLegacy.orderNo));
    assert(legacy.moneyRecords.every(entry => legacyPreview.skipped.some(item => item.issueKey === 'legacy-commission-backfill:' + entry.ledgerId)));
    await confirm(legacyPreview);
    const ledgerAfter = f.rows('SELECT * FROM customer_commission_ledger ORDER BY id');
    assert(legacyPreview.items.filter(item => item.kind === 'legacy-commission-backfill').every(item => ledgerAfter.find(row => row.id === Number(item.issueKey.split(':')[1])).payment_id === legacy.records.find(row => row.ledgerId === Number(item.issueKey.split(':')[1])).paymentId));
    const preserved = legacyBefore.customer_commission_ledger;
    assert(preserved.count === ledgerAfter.length); assert.deepEqual(f.rows('SELECT ' + moneyColumns + ' FROM customer_commission_ledger ORDER BY id'), ledgerMoneyBefore);
    for (const table of businessTables.filter(table => !['customer_commission_ledger', 'order_payment_item_allocation'].includes(table))) assert.deepEqual(f.books([table])[table], legacyBefore[table]);
    assert.deepEqual(omitGoods(f.rows('SELECT * FROM order_payment_item_allocation ORDER BY id')), allocationValuesBefore);
    assert(f.rows('SELECT goods_id FROM sales_order_item WHERE order_id=?', [linkedLegacy.orderId]).every(value => value.goods_id));
    assert(f.rows('SELECT goods_id FROM order_payment_item_allocation WHERE payment_id=?', [linkedLegacy.paymentId]).every(value => value.goods_id));
    report.legacyMoneyColumnHash = fixture.hash(json(f.rows('SELECT ' + moneyColumns + ' FROM customer_commission_ledger ORDER BY id')));
    checks.push({ name: 'legacy payment associations batch safely while four proven monetary corrections remain excluded and other financial books remain unchanged', passed: true });
    report.checks = checks; report.assertionsCompleted = true; f.assertSourcePreserved();
  } catch (error) { failure = error; }
  finally { await fixture.finalize(report, failure, () => f?.close(), stability); }
})().catch(error => fixture.failEarly(error, 'history-repair-batch-independent'));
