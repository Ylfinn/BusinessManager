'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
const argument = (name, fallback) => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
const manifestPath = path.resolve(argument('fixture', ''));
assert(argument('fixture'), 'Required: --fixture=<fixture.json>');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.kind, 'native-v2-scale-fixture');
assert(['verified', 'generated-awaiting-independent-sql-verification'].includes(manifest.status));
assert(!manifest.enrichment, 'Enrichment is a one-time phase; inspect an interrupted phase instead of replaying mutations');
const root = path.resolve(manifest.root), dataRoot = path.resolve(manifest.dataRoot);
assert(dataRoot.startsWith(root + path.sep));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_NEW_LEDGER_V2: '1',
  BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0',
  BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
  APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') });
const helper = require('./fixtures/scale-native-ledger.cjs');
const samples = Number(argument('samples-per-currency', 2));
assert(Number.isSafeInteger(samples) && samples >= 1 && samples <= 16);
const pool = helper.newPool(dataRoot), { call, actor, action } = helper.calls(pool);
const read = (sql, values = []) => { const db = helper.open(manifest.databaseFile, true); try { return db.prepare(sql).all(...values); } finally { db.close(); } };
function rateFingerprint(maxPaymentId) {
  const db = helper.open(manifest.databaseFile, true), hash = crypto.createHash('sha256');
  try {
    for (const row of db.prepare('SELECT id,customer_commission_rate,sales_commission_rate,commission_rule_version_id FROM order_payment WHERE id<=? ORDER BY id').iterate(maxPaymentId)) hash.update(JSON.stringify(row) + '\n');
    return hash.digest('hex');
  } finally { db.close(); }
}
const record = value => { manifest.enrichment.actions.push({ at: new Date().toISOString(), ...value }); helper.writeJson(manifestPath, manifest); console.log(JSON.stringify(value)); };
(async () => {
  const startingStatus = manifest.status;
  const originalPaymentMaxId = Number(read('SELECT COALESCE(MAX(id),0) AS id FROM order_payment')[0].id);
  manifest.status = 'enriching';
  manifest.enrichment = { status: 'started', startedAt: new Date().toISOString(), actions: [], scriptSha256: helper.sha256(__filename), sourceHashesBefore: helper.sourceHashes(),
    originalPaymentMaxId, historicalRateFingerprintBefore: rateFingerprint(originalPaymentMaxId) };
  helper.writeJson(manifestPath, manifest);
  try {
    await pool.start();
    const runtime = await call('queryRuntimeState');
    const currencyConfig = runtime.configs.find(row => row.code === 'currency_code');
    for (const currency of ['NGN', 'USD']) {
      await action('desktop-system-record-save', { ...currencyConfig, entity: 'configs', value: currency });
      const returns = read(`SELECT o.id,o.order_no,o.customer,o.order_date,i.goods_id,i.line_id,i.size,i.color,i.unit_price
        FROM sales_order o JOIN sales_order_item i ON i.order_id=o.id AND i.line_index=1
        WHERE o.money_currency_code=? AND o.paid_amount>0 AND COALESCE(o.deleted_at,'')='' AND substr(o.order_date,1,7)<?
        ORDER BY o.order_date,o.id LIMIT ?`, [currency, manifest.options.anchorDate.slice(0, 7), samples]);
      assert.equal(returns.length, samples, 'Need historical paid orders for cross-period returns');
      for (const row of returns) {
        const result = await action('desktop-return-save', { sourceOrderNo: row.order_no, customer: row.customer, remark: 'Scale cross-period return',
          items: [{ goodsId: row.goods_id, sourceOrderLineId: row.line_id, quantity: 1, unitPrice: helper.major(row.unit_price), size: row.size, color: row.color }] });
        assert(result.returnNo);
        const returned = read('SELECT return_date,deduction_amount FROM return_order WHERE return_no=?', [result.returnNo])[0];
        assert.notEqual(returned.return_date.slice(0, 7), row.order_date.slice(0, 7));
        record({ kind: 'cross-period-return', currency, orderNo: row.order_no, returnNo: result.returnNo, orderDate: row.order_date, returnDate: returned.return_date, amountMinor: returned.deduction_amount });
      }
      const edits = read(`SELECT id,order_no,customer,sales_rep,order_date FROM sales_order
        WHERE money_currency_code=? AND financial_effective=0 AND pricing_version=1 AND COALESCE(deleted_at,'')='' AND substr(order_date,1,7)<?
        ORDER BY order_date,id LIMIT ?`, [currency, manifest.options.anchorDate.slice(0, 7), samples]);
      assert.equal(edits.length, samples, 'Need historical unpaid orders for edit scenarios');
      for (const row of edits) {
        const items = read('SELECT goods_id,line_id,quantity,unit_price FROM sales_order_item WHERE order_id=? ORDER BY line_index', [row.id]);
        const result = await call('mutateDesktopOrderSaveInDatabase', [{ orderNo: row.order_no, customer: row.customer, salesRep: row.sales_rep,
          remark: 'Scale historical edit', items: items.map((item, index) => ({ goodsId: item.goods_id, lineId: item.line_id,
            quantity: item.quantity + (index === 0 ? 1 : 0), unitPrice: helper.major(item.unit_price) })), ...actor }]);
        const updated = read('SELECT order_date,quantity FROM sales_order WHERE id=?', [row.id])[0];
        assert.equal(updated.order_date, row.order_date);
        assert.equal(updated.quantity, items.reduce((sum, item) => sum + item.quantity, 0) + 1);
        record({ kind: 'historical-order-edit', currency, orderNo: row.order_no, quantity: updated.quantity, resultId: result.order?.id || result.id });
      }
    }
    await action('desktop-system-record-save', { ...currencyConfig, entity: 'configs', value: 'NGN' });
    const lifecycle = read(`SELECT order_no FROM sales_order o WHERE money_currency_code='NGN' AND financial_effective=1 AND paid_amount>0
      AND NOT EXISTS(SELECT 1 FROM return_order r WHERE r.source_order_no=o.order_no)
      AND o.id<>? ORDER BY order_date,id LIMIT 2`, [manifest.longOrderId]);
    assert.equal(lifecycle.length, 2);
    await call('mutateDesktopOrderDeleteInDatabase', [{ orderNo: lifecycle[0].order_no, reason: 'Scale delete/restore sample', ...actor }]);
    await call('mutateDesktopOrderRestoreInDatabase', [{ orderNo: lifecycle[0].order_no, reason: 'Scale restored history sample', ...actor }]);
    record({ kind: 'delete-and-restore', orderNo: lifecycle[0].order_no });
    await call('mutateDesktopOrderDeleteInDatabase', [{ orderNo: lifecycle[1].order_no, reason: 'Scale retained trash history', ...actor }]);
    record({ kind: 'retained-trash-order', orderNo: lifecycle[1].order_no });
    // Later master-rate edits must leave all existing payment snapshots intact.
    for (const currency of ['NGN', 'USD']) {
      await action('desktop-system-record-save', { ...currencyConfig, entity: 'configs', value: currency });
      const goods = read('SELECT payload_json FROM goods WHERE money_currency_code=? ORDER BY id LIMIT 1', [currency])[0];
      if (goods) {
        const original = JSON.parse(goods.payload_json);
        const wire = require('../src/shared/money-wire').transform(original, { currencyCode: currency });
        await action('desktop-goods-save', { ...wire, customerCommissionRate: 0.09 });
        record({ kind: 'later-master-rate-edit', currency, goodsId: original.id, newRate: 0.09 });
      }
    }
    await action('desktop-system-record-save', { ...currencyConfig, entity: 'configs', value: 'NGN' });
    manifest.enrichment.historicalRateFingerprintAfter = rateFingerprint(originalPaymentMaxId);
    assert.equal(manifest.enrichment.historicalRateFingerprintAfter, manifest.enrichment.historicalRateFingerprintBefore, 'Historical payment rates must not be rewritten by lifecycle or master edits');
    manifest.enrichment.status = 'completed'; manifest.enrichment.previousFixtureStatus = startingStatus;
    manifest.status = 'generated-awaiting-independent-sql-verification';
    manifest.databaseBytes = fs.statSync(manifest.databaseFile).size;
  } catch (error) { manifest.status = 'enrichment-failed'; manifest.enrichment.status = 'failed'; manifest.enrichment.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally {
    await pool.close(); manifest.enrichment.completedAt = new Date().toISOString(); manifest.enrichment.sourceHashesAfter = helper.sourceHashes();
    helper.writeJson(manifestPath, manifest); console.log('SCALE_ENRICHMENT_MANIFEST', manifestPath);
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
