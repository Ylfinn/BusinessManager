'use strict';
// Resume only an explicitly identified synthetic scale fixture. Existing
// business rows/number reservations are retained when extending a tier.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto');
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
const argument = (name, fallback) => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
assert(argument('fixture'), 'Required: --fixture=<fixture.json>');
const input = path.resolve(argument('fixture')), manifest = JSON.parse(fs.readFileSync(input, 'utf8'));
const manifestPath = path.resolve(argument('output-manifest', input));
assert.equal(manifest.kind, 'native-v2-scale-fixture');
const root = path.resolve(manifest.root), dataRoot = path.resolve(manifest.dataRoot), file = path.resolve(manifest.databaseFile);
assert(dataRoot === path.join(root, 'data') && file === path.join(dataRoot, 'business-manager.sqlite'));
require('../src/shared/maintenance-journal').safePath(root);
const orders = Number(argument('orders', manifest.options.orders));
assert(require('./fixtures/scale-tiers.cjs').isScaleTier(orders) || manifest.qualification === 'author-sanity-not-scale-gate' && orders <= 2000);
assert(orders >= manifest.options.orders, 'A continuation never reduces the agreed fixture size');
if (manifestPath !== input) assert(!fs.existsSync(manifestPath), 'Preserve earlier tier manifests');
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
  BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
  BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') });
const helper = require('./fixtures/scale-native-ledger.cjs');
const metadata = JSON.parse(fs.readFileSync(path.join(root, 'templates.json'), 'utf8'));
const checkpointPath = path.join(root, 'evidence', 'continue-' + Date.now().toString(36) + '.json');
const report = { startedAt: new Date().toISOString(), sourceHashesBefore: helper.sourceHashes(), sourceManifest: input,
  sourceManifestSha256: helper.sha256(input), targetOrders: orders, events: [] };
const save = () => helper.writeJson(checkpointPath, report);
const progress = event => { report.events.push({ at: new Date().toISOString(), ...event }); save(); console.log(JSON.stringify(event)); };

function repairGeneratedAudits() {
  const db = helper.open(file);
  try {
    const { source, selected } = helper.captureTemplates(db, metadata);
    const seedIds = metadata.templates.map(row => row.id), seedNumbers = metadata.templates.map(row => row.orderNo);
    assert.deepEqual(seedIds, Array.from({ length: seedIds.length }, (_, index) => index + 1));
    const integerTables = new Set(helper.TABLES.filter(table => db.prepare('PRAGMA table_info(' + table + ')').all().some(column => column.name === 'id')));
    const marks = seedIds.map(() => '?').join(',');
    const next = {};
    for (const table of helper.TABLES) {
      if (!integerTables.has(table)) { next[table] = 0; continue; }
      const column = table === 'sales_order' ? 'id' : table === 'stock_history' ? 'source_no' : table === 'audit_log' ? 'entity_no' : 'order_id';
      const values = ['stock_history','audit_log'].includes(table) ? seedNumbers : seedIds;
      next[table] = Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM ' + table + ' WHERE ' + column + ' IN (' + marks + ')').get(...values).id);
      assert(next[table] >= Math.max(0, ...source[table].map(row => Number(row.id) || 0)));
    }
    const before = db.prepare('SELECT COUNT(*) AS count,MAX(id) AS maxId,SUM(order_amount) AS amount,SUM(paid_amount) AS paid FROM sales_order').get();
    assert.equal(before.count, before.maxId, 'Do not infer generator positions after deletion or external writes');
    const marker = Number(db.prepare("SELECT value FROM app_meta WHERE key='scale_fixture_rows'").get()?.value || 0);
    assert.equal(marker, before.count, 'A committed expansion checkpoint is required');
    const write = db.prepare('UPDATE audit_log SET payload_json=? WHERE id=? AND entity_no=?');
    const read = db.prepare('SELECT payload_json FROM audit_log WHERE id=? AND entity_no=?');
    let changed = 0, checked = 0, last = seedIds.length;
    const digests = { before: crypto.createHash('sha256'), after: crypto.createHash('sha256') };
    while (last < before.maxId) {
      const rows = db.prepare('SELECT id,order_no,order_date FROM sales_order WHERE id>? ORDER BY id LIMIT 1000').all(last);
      assert(rows.length);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const order of rows) {
          const index = order.id - 1, template = selected[(index - seedIds.length) % selected.length];
          assert.equal(++next.sales_order, order.id);
          const ids = { sales_order: new Map([[template.order.id, order.id]]) };
          for (const table of helper.TABLES.slice(1)) ids[table] = new Map(integerTables.has(table) ? template.rows[table].map(row => [row.id, ++next[table]]) : []);
          const transform = helper.expansionTransform(template, metadata, index, order.id, order.order_no, order.order_date.slice(0, 10), ids);
          for (const audit of template.rows.audit_log) {
            const expected = transform(audit, 'audit_log', true), original = read.get(expected.id, order.order_no);
            assert(original, 'Generated audit identity must match the original committed batch');
            digests.before.update(original.payload_json); digests.after.update(expected.payload_json); checked++;
            if (original.payload_json !== expected.payload_json) { assert.equal(write.run(expected.payload_json, expected.id, order.order_no).changes, 1); changed++; }
          }
          last = order.id;
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      progress({ phase: 'repair-synthetic-audit-identities', completed: last, total: before.maxId, checked, changed });
    }
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS count,MAX(id) AS maxId,SUM(order_amount) AS amount,SUM(paid_amount) AS paid FROM sales_order').get(), before);
    return { checked, changed, beforeSha256: digests.before.digest('hex'), afterSha256: digests.after.digest('hex'), businessTotalsUnchanged: true };
  } finally { db.close(); }
}

(async () => {
  const lock = path.join(root, '.fixture-continuation.lock');
  const descriptor = fs.openSync(lock, 'wx'); fs.closeSync(descriptor);
  try {
    const db = helper.open(file, true);
    try {
      helper.assertNativeContract(db);
      assert.equal(db.prepare('SELECT username FROM app_user WHERE id=1').get()?.username, 'scale-admin');
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS count FROM order_payment WHERE order_id=?').get(metadata.longOrderId).count), manifest.options.longPayments);
      report.initialOrders = Number(db.prepare('SELECT COUNT(*) AS count FROM sales_order').get().count);
      assert(report.initialOrders <= orders);
    } finally { db.close(); }
    save();
    if (process.argv.includes('--repair-generated-audits')) {
      assert(['building','failed','generated-awaiting-independent-sql-verification'].includes(manifest.status), 'Only pre-acceptance generated audit fixtures can be corrected');
      report.auditRepair = repairGeneratedAudits(); save();
    }
    manifest.options.orders = orders;
    // Keep the already-approved concentrated day and its number headroom when
    // extending this same fixture. Remaining new orders span the history range.
    manifest.status = 'building'; manifest.continuationEvidence = checkpointPath; helper.writeJson(manifestPath, manifest);
    manifest.expansion = helper.expandTemplates(file, metadata, manifest.options, progress);
    manifest.rebuild = await helper.rebuild(dataRoot, progress);
    assert.equal(manifest.rebuild.counts.orders, orders);
    manifest.databaseBytes = fs.statSync(file).size;
    manifest.status = 'generated-awaiting-independent-sql-verification';
    delete manifest.enrichment; delete manifest.sqlVerification;
    manifest.completedAt = new Date().toISOString(); manifest.sourceHashesAfter = helper.sourceHashes();
    helper.writeJson(manifestPath, manifest); report.passed = true;
  } catch (error) { report.passed = false; report.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { report.completedAt = new Date().toISOString(); report.sourceHashesAfter = helper.sourceHashes(); save(); fs.unlinkSync(lock); console.log('SCALE_CONTINUE_EVIDENCE', checkpointPath); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
