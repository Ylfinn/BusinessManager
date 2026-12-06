'use strict';
// Recovery of a fixture interrupted while building its long-payment template.
// Inspection is the default. --continue must be selected by the coordinator.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
const argument = (name, fallback) => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
assert(argument('fixture'), 'Required: --fixture=<fixture.json>');
const manifestPath = path.resolve(argument('fixture'));
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.kind, 'native-v2-scale-fixture');
assert(['failed', 'templates-only', 'templates-complete-awaiting-expansion'].includes(manifest.status), 'Only an interrupted template phase can resume');
const root = path.resolve(manifest.root), dataRoot = path.resolve(manifest.dataRoot), file = path.resolve(manifest.databaseFile);
assert(dataRoot.startsWith(root + path.sep) && file.startsWith(dataRoot + path.sep));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
  BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
  BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') });
const helper = require('./fixtures/scale-native-ledger.cjs');
const actor = { actor: 'scale-admin', actorUsername: 'scale-admin', actorId: 1 };
const actorKey = 'system:scale-fixture', method = 'mutateOrderPaymentInDatabase';
const shouldContinue = process.argv.includes('--continue'), templatesOnly = process.argv.includes('--templates-only');
const target = Number(argument('target-long-payments', manifest.options.longPayments));
assert(Number.isSafeInteger(target) && target >= manifest.options.longPayments && target <= 4096);
assert(target === manifest.options.longPayments || manifest.qualification === 'author-sanity-not-scale-gate', 'Formal fixture dimensions cannot be altered by recovery');
const evidencePath = path.join(root, 'evidence', 'resume-' + Date.now().toString(36) + '.json');
const recovery = { startedAt: new Date().toISOString(), mode: shouldContinue ? 'continue' : 'inspect-only', actions: [], sourceHashesBefore: helper.sourceHashes(), scriptSha256: helper.sha256(__filename) };
const operationId = (generation, orderId, index) => 'scale-long:' + generation + ':' + orderId + ':' + index;
let pool;
function save() { helper.writeJson(evidencePath, recovery); }
function inspect() {
  const db = helper.open(file, true);
  try {
    const identity = helper.assertNativeContract(db);
    const orders = db.prepare('SELECT id,order_no,customer_id,money_currency_code,financial_effective,paid_amount,payable_amount,deleted_at FROM sales_order ORDER BY id LIMIT 18').all();
    assert.equal(orders.length, 17, 'Bulk expansion has not started; refuse to guess a partial-batch resume point');
    const customers = db.prepare('SELECT payload_json FROM customer ORDER BY id').all().map(row => JSON.parse(row.payload_json));
    const representatives = db.prepare('SELECT payload_json FROM sales_representative ORDER BY id').all().map(row => JSON.parse(row.payload_json));
    assert.equal(customers.length, manifest.options.customers); assert.equal(representatives.length, manifest.options.representatives);
    assert.equal(db.prepare('SELECT username FROM app_user WHERE id=1').get().username, 'scale-admin');
    const categories = new Map(db.prepare('SELECT id,name FROM goods_category').all().map(row => [row.id, row.name]));
    const catalog = {};
    for (const currency of ['NGN', 'USD']) {
      catalog[currency] = db.prepare('SELECT category_id,payload_json FROM goods WHERE money_currency_code=? ORDER BY id').all(currency)
        .map(row => ({ ...JSON.parse(row.payload_json), categoryName: categories.get(row.category_id) }));
      assert.equal(catalog[currency].length, manifest.options.goodsPerCurrency);
    }
    const shapes = [];
    for (const itemCount of [2, 5]) for (const mode of ['unpaid', 'zero', 'partial', 'paid']) for (const currency of ['NGN', 'USD']) shapes.push({ itemCount, mode, currency, discounted: itemCount === 5 });
    const templates = shapes.map((shape, index) => {
      const row = orders[index];
      assert.equal(row.customer_id, customers[0].id); assert.equal(row.money_currency_code, shape.currency);
      assert.equal(row.financial_effective, shape.mode === 'unpaid' ? 0 : 1); assert(!row.deleted_at);
      const items = db.prepare('SELECT COUNT(*) AS count FROM sales_order_item WHERE order_id=?').get(row.id).count;
      const payments = db.prepare('SELECT COUNT(*) AS count FROM order_payment WHERE order_id=?').get(row.id).count;
      assert.equal(items, shape.itemCount); assert.equal(payments, { unpaid: 0, zero: 1, partial: 2, paid: 3 }[shape.mode]);
      return { ...shape, id: row.id, orderNo: row.order_no };
    });
    const longOrder = orders[16];
    assert.equal(longOrder.money_currency_code, 'NGN'); assert.equal(longOrder.customer_id, customers[0].id); assert(!longOrder.deleted_at);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sales_order_item WHERE order_id=? AND quantity=200').get(longOrder.id).count, 5);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM return_order WHERE source_order_no=?').get(longOrder.order_no).count, 0);
    const paid = db.prepare(`SELECT COUNT(*) AS count,SUM(amount) AS total,MAX(id) AS maxId,
      SUM(CASE WHEN amount<>10000 OR cash_amount<>10000 OR return_deduction<>0 OR commission_deduction<>0 OR source<>'订单收款' OR COALESCE(deleted_at,'')<>'' THEN 1 ELSE 0 END) AS invalid
      FROM order_payment WHERE order_id=?`).get(longOrder.id);
    assert.equal(paid.invalid || 0, 0); assert.equal(paid.total || 0, paid.count * 10000); assert.equal(longOrder.paid_amount, paid.total || 0);
    assert(paid.count > 0 && paid.count <= target);
    const payload = { orderNo: longOrder.order_no, cashAmount: '100', collection: true, ...actor };
    const fingerprint = require('../src/store/rpc-protocol').operationFingerprint(method, [payload], actorKey, identity.ledger_generation);
    // Use the generation/revision index to locate narrow keys first. Extract
    // JSON only from the last candidate receipt, not from every old large body.
    const receipt = db.prepare(`WITH last AS MATERIALIZED (SELECT request_id FROM local_mutation_receipt
      WHERE ledger_generation=? AND actor_key=? AND method=? ORDER BY mutation_revision DESC LIMIT 1)
      SELECT r.request_id,r.ledger_generation,r.actor_key,r.method,r.request_hash,r.mutation_revision,r.created_at,
        r.error_json,LENGTH(r.result_json) AS resultBytes,json_extract(r.result_json,'$.orderNo') AS orderNo,
        json_array_length(r.result_json,'$.order.paymentRecords') AS paymentCount FROM local_mutation_receipt r JOIN last ON last.request_id=r.request_id`)
      .get(identity.ledger_generation, actorKey, method);
    assert(receipt && !receipt.error_json, 'A successful committed receipt is required');
    assert.equal(receipt.request_hash, fingerprint, 'The final receipt must match the exact long-template payment request');
    assert(receipt.orderNo === longOrder.order_no || receipt.request_id === operationId(identity.ledger_generation, longOrder.id, paid.count),
      'The receipt must identify the long order directly or through its stable index and exact request fingerprint');
    assert(receipt.paymentCount === paid.count || receipt.request_id === operationId(identity.ledger_generation, longOrder.id, paid.count), 'The receipt must establish the exact committed payment boundary');
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM order_payment p LEFT JOIN customer_commission_ledger l ON l.payment_id=p.id AND l.event_key=p.commission_event_key
      WHERE p.order_id=? AND p.commission_event_key IS NOT NULL AND l.id IS NULL`).get(longOrder.id).count, 0);
    templates.push({ id: longOrder.id, orderNo: longOrder.order_no, currency: 'NGN', mode: 'long-history', itemCount: 5 });
    return { identity, paid, receipt, fingerprint, payload, metadata: { customers, representatives, catalog, templates,
      credentials: { username: 'scale-admin', password: 'ScaleFixture123!' }, longOrderNo: longOrder.order_no, longOrderId: longOrder.id } };
  } finally { db.close(); }
}
(async () => {
  try {
    const initial = inspect();
    recovery.confirmedBoundary = { paymentCount: initial.paid.count, paidMinor: initial.paid.total, receipt: initial.receipt, generation: initial.identity.ledger_generation };
    save(); console.log('SCALE_RESUME_CONFIRMED', JSON.stringify(recovery.confirmedBoundary));
    if (!shouldContinue) { recovery.passed = true; return; }
    manifest.status = 'resuming-template'; manifest.options.longPayments = target;
    manifest.resumeEvidence = evidencePath; helper.writeJson(manifestPath, manifest);
    pool = helper.newPool(dataRoot); await pool.start();
    const { call } = helper.calls(pool);
    for (let index = initial.paid.count + 1; index <= target; index++) {
      const id = operationId(initial.identity.ledger_generation, initial.metadata.longOrderId, index);
      recovery.pending = { index, operationId: id, fingerprint: initial.fingerprint }; save();
      try {
        await call(method, [initial.payload], { operationId: id });
      } catch (error) {
        // Resolve the issued operation by its transaction receipt before any
        // later run can decide whether that payment should be submitted again.
        try {
          const receipt = await call('queryMutationReceipt', [{ id, generation: initial.identity.ledger_generation, actorKey, method }]);
          recovery.failedRequestReceipt = receipt ? { present: true, fingerprint: receipt.fingerprint, identity: receipt.identity, error: receipt.error || null } : { present: false };
        } catch (lookupError) { recovery.failedRequestReceipt = { lookupFailed: true, code: lookupError.code, message: lookupError.message }; }
        throw error;
      }
      recovery.actions.push({ index, operationId: id, confirmedAt: new Date().toISOString() }); delete recovery.pending;
      if (index % 32 === 0 || index === target) { save(); console.log(JSON.stringify({ phase: 'resumed-long-payment-template', completed: index, total: target })); }
    }
    await pool.close(); pool = null;
    const verified = inspect(); assert.equal(verified.paid.count, target);
    recovery.finalBoundary = { paymentCount: verified.paid.count, paidMinor: verified.paid.total, receipt: verified.receipt };
    helper.writeJson(path.join(root, 'templates.json'), verified.metadata);
    manifest.credentials = verified.metadata.credentials; manifest.longOrderNo = verified.metadata.longOrderNo; manifest.longOrderId = verified.metadata.longOrderId;
    manifest.bytesAfterTemplates = fs.statSync(file).size;
    if (templatesOnly) manifest.status = 'templates-complete-awaiting-expansion';
    else {
      const progress = event => { manifest.events.push({ at: new Date().toISOString(), ...event }); helper.writeJson(manifestPath, manifest); console.log(JSON.stringify(event)); };
      manifest.expansion = helper.expandTemplates(file, verified.metadata, manifest.options, progress);
      manifest.rebuild = await helper.rebuild(dataRoot, progress);
      assert.equal(manifest.rebuild.counts.orders, manifest.options.orders);
      manifest.databaseBytes = fs.statSync(file).size; manifest.status = 'generated-awaiting-independent-sql-verification';
    }
    delete manifest.error; manifest.sourceHashesAfter = helper.sourceHashes(); recovery.passed = true;
    helper.writeJson(manifestPath, manifest);
  } catch (error) {
    recovery.passed = false; recovery.error = { code: error.code, message: error.message, stack: error.stack };
    if (shouldContinue) { manifest.status = 'failed'; manifest.error = recovery.error; helper.writeJson(manifestPath, manifest); }
    throw error;
  } finally { await pool?.close(); recovery.completedAt = new Date().toISOString(); recovery.sourceHashesAfter = helper.sourceHashes(); save(); console.log('SCALE_RESUME_EVIDENCE', evidencePath); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
