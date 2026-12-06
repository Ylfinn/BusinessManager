'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, '--native'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true });
  process.exit(result.status ?? 1);
}
const { checksum } = require('../src/store/business-backup'), { planMoneyMigration } = require('../src/store/money-migration');
function sign(snapshot) {
  for (const module of Object.values(snapshot.modules)) {
    module.counts = Object.fromEntries(Object.entries(module.tables).map(([name, rows]) => [name, rows.length])); module.checksum = checksum(module.tables);
  }
  const { checksum: previous, ...content } = snapshot; snapshot.checksum = checksum(content);
}
let fixture;
const evidence = { engine: native ? 'native' : 'sqljs', checks: [] }, ids = {};
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'XOF', native, beforeMigration: async store => {
    const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
    await action('desktop-sales-rep-save', { name: 'Mixed currency rep', baseSalary: 0, commissionRate: 0 });
    for (const name of ['Mixed', 'Net zero']) ids[name] = (await action('desktop-customer-save', { name, salesRep: 'Mixed currency rep' })).id;
    const category = await action('desktop-goods-category-save', { name: 'Mixed category' });
    const goods = await action('desktop-goods-save', { name: 'XOF unit', categoryId: category.id, originalPrice: 100, stock: 10, size: '8', color: 'NATURE' });
    for (const customer of ['Mixed', 'Net zero']) await action('desktop-return-save', { customer, priceOverrideReason: '核对跨币种历史退货来源',
      items: [{ goodsId: goods.id, quantity: 1, unitPrice: 100, manualUnitPrice: 100, size: '8', color: 'NATURE' }] });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Net zero', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin' })).order;
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { returnDeduction: 100 }, collection: true, actor: 'admin', actorId: 1 });
    const config = (await store.loadState()).configs.find(row => row.code === 'currency_code');
    await assert.rejects(action('desktop-system-record-save', { ...config, entity: 'configs', value: 'NGN' }), { code: 'BUSINESS_CURRENCY_LOCKED' });
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(store.getSqliteStorePath(), 'NGN');
    const backup = await store.queryBusinessBackupSnapshot(), tables = backup.snapshot.modules.business.tables;
    for (const [name, balance] of [['Mixed', 3100], ['Net zero', 3000]]) {
      const customer = tables.customer.find(row => row.id === ids[name]), saved = JSON.parse(customer.payload_json);
      customer.return_balance = balance; saved.returnBalance = balance; delete saved.returnOpeningCurrencyCode; customer.payload_json = JSON.stringify(saved);
      const shown = backup.snapshot.data.customers.find(row => row.id === ids[name]); shown.returnBalance = balance; delete shown.returnOpeningCurrencyCode;
    }
    tables.customer_return_account = tables.customer_return_account.filter(row => !Object.values(ids).includes(row.customer_id));
    tables.customer_return_account_state = tables.customer_return_account_state.filter(row => !Object.values(ids).includes(row.customer_id));
    sign(backup.snapshot);
    await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
    const source = await store.queryBusinessBackupSnapshot(), sourceHash = checksum(source);
    const options = { currencyResolutions: Object.fromEntries(Object.values(ids).map(id => [`customer:${id}`, 'NGN'])) };
    const blocked = planMoneyMigration(source, options);
    assert.equal(blocked.canConvert, false); assert.equal(blocked.proposedBackup, null);
    const mixedIssues = blocked.issues.filter(issue => issue.code === 'MONEY_RETURN_ACCOUNT_REVIEW_REQUIRED');
    assert.deepEqual(mixedIssues.map(issue => issue.id), [String(ids.Mixed)]);
    assert.equal(checksum(source), sourceHash);
    evidence.checks.push({ case: 'unresolved foreign net balance blocks migration; a fully consumed foreign balance does not', passed: true, issues: mixedIssues });
    const repair = (name, payload) => store.mutateHistoryRepairInDatabase(name, { ...payload, historyRepairAuthorized: true, actor: 'admin', actorId: 1 });
    const preview = await repair('desktop-history-repair-preview', { issueKey: `return-currency:${ids.Mixed}`, openingCurrencyCode: 'NGN' });
    assert.equal(preview.canApply, true); assert.equal(preview.proposal.openingAmount, 3000);
    await repair('desktop-history-repair-confirm', { previewId: preview.previewId, evidenceHash: preview.evidenceHash, confirmAmounts: true });
    const resolved = await store.queryBusinessBackupSnapshot(), accepted = planMoneyMigration(resolved, options);
    assert.equal(accepted.canConvert, true, JSON.stringify(accepted.issues));
    const accounts = accepted.proposedBackup.snapshot.modules.business.tables.customer_return_account.filter(row => row.customer_id === ids.Mixed);
    assert.deepEqual(accounts.map(row => [row.currency_code, row.available_balance]).sort(), [['NGN', 300000], ['XOF', 100]]);
    evidence.checks.push({ case: 'V1 explicit resolution preserves NGN 3000 plus XOF 100 after conversion', passed: true });
    return options;
  } });
  const mixed = fixture.readTable('customer_return_account').filter(row => row.customer_id === ids.Mixed);
  assert.deepEqual(mixed.map(row => [row.currency_code, row.available_balance, row.amount_format_version]).sort(), [['NGN', 300000, 2], ['XOF', 100, 2]]);
  const repair = (name, payload) => fixture.store.mutateHistoryRepairInDatabase(name, { ...payload, historyRepairAuthorized: true, actor: 'admin', actorId: 1 });
  const zero = await repair('desktop-history-repair-preview', { issueKey: `return-currency:${ids['Net zero']}`, openingCurrencyCode: 'NGN' });
  assert.equal(zero.canApply, true); assert.equal(zero.proposal.openingAmount, 300000);
  await repair('desktop-history-repair-confirm', { previewId: zero.previewId, evidenceHash: zero.evidenceHash, confirmAmounts: true });
  assert.equal(fixture.readTable('customer_return_account').find(row => row.customer_id === ids['Net zero'] && row.currency_code === 'NGN').available_balance, 300000);
  evidence.checks.push({ case: 'zero-net XOF history does not alter an NGN 3000 opening in V2', passed: true });
  // A private in-memory copy simulates an earlier V2 image that had already
  // carried an unresolved unsegregated 3100-major balance into 310000 minor.
  // The current service must diagnose it without inventing NGN 3099.
  const db = new fixture.SQL.Database(fs.readFileSync(fixture.file));
  const rows = (db, sql, params = {}) => { const query = db.prepare(sql); try { query.bind(params); const all = []; while (query.step()) all.push(query.getAsObject()); return all; } finally { query.free(); } };
  const scalar = (db, sql, params, fallback) => Object.values(rows(db, sql, params)[0] || {})[0] ?? fallback;
  try {
    db.run('DELETE FROM customer_return_account WHERE customer_id=$id', { $id: ids.Mixed });
    db.run('DELETE FROM customer_return_account_state WHERE customer_id=$id', { $id: ids.Mixed });
    db.run("UPDATE customer SET return_balance=310000,payload_json=json_remove(json_set(payload_json,'$.returnBalance',310000),'$.returnOpeningCurrencyCode') WHERE id=$id", { $id: ids.Mixed });
    const before = Buffer.from(db.export());
    const result = require('../src/store/return-accounts').createReturnAccountService(rows, scalar, () => 'NGN').diagnoseResolution(db, ids.Mixed, { openingCurrencyCode: 'NGN' });
    assert.equal(result.proposal, null); assert(result.evidence.issues.some(issue => issue.code === 'MIXED_CURRENCY_OPENING_REVIEW'));
    assert.deepEqual(Buffer.from(db.export()), before);
    evidence.checks.push({ case: 'an unresolved V2 mixed-currency copy produces a read-only review, never a computed opening', passed: true });
  } finally { db.close(); }
  evidence.passed = true;
  console.log('AUDIT26_MIXED_OPENING_MIGRATION_PASS ' + evidence.engine);
})().catch(error => { evidence.passed = false; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) { fs.writeFileSync(path.join(fixture.root, 'mixed-opening-migration-result.json'), JSON.stringify(evidence, null, 2)); console.log('Evidence: ' + fixture.root); } });
