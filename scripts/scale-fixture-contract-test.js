'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
if (!process.versions.electron) {
  const result = spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-scale-contract-'));
for (const name of ['data','roaming','local','evidence']) fs.mkdirSync(path.join(root, name));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: path.join(root, 'data'), BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
  BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
  APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') });
const helper = require('./fixtures/scale-native-ledger.cjs');
const options = { orders: 64, batchSize: 11, customers: 12, representatives: 3, goodsPerCurrency: 10, longPayments: 4,
  hotDayOrders: 21, initialStock: 100000000, startDate: '2019-01-01', anchorDate: new Date().toISOString().slice(0, 10) };
(async () => {
  const metadata = await helper.createTemplates(path.join(root, 'data'), options, () => {});
  helper.writeJson(path.join(root, 'templates.json'), metadata);
  const file = path.join(root, 'data', 'business-manager.sqlite');
  assert.throws(() => helper.expandTemplates(file, metadata, options, event => {
    if (event.phase === 'native-batch-expansion') throw new Error('SIMULATED_GENERATOR_PAUSE');
  }), /SIMULATED_GENERATOR_PAUSE/);
  const db = helper.open(file);
  const originalOrders = db.prepare('SELECT id,order_no,payload_json FROM sales_order ORDER BY id').all();
  const counters = db.prepare('SELECT counter_key,max_no FROM business_no_counter ORDER BY counter_key').all();
  assert.equal(originalOrders.length, 28);
  // Recreate the old generator's exact audit identity error, without changing
  // the original order, its financial values or its number reservation.
  const audit = db.prepare('SELECT * FROM audit_log WHERE entity_no=? ORDER BY id LIMIT 1').get(originalOrders[17].order_no);
  const wrong = JSON.parse(audit.payload_json); wrong.entityId = 1;
  const after = JSON.parse(wrong.afterJson); after.id = 1; after.customerId = 1; wrong.afterJson = JSON.stringify(after);
  db.prepare('UPDATE audit_log SET payload_json=? WHERE id=?').run(JSON.stringify(wrong), audit.id);
  assert.notEqual(JSON.parse(JSON.parse(db.prepare('SELECT payload_json FROM audit_log WHERE id=?').get(audit.id).payload_json).afterJson).id, originalOrders[17].id);
  db.close();
  const manifestPath = path.join(root, 'fixture.json');
  helper.writeJson(manifestPath, { kind: 'native-v2-scale-fixture', status: 'building', qualification: 'author-sanity-not-scale-gate', root,
    dataRoot: path.join(root, 'data'), databaseFile: file, options, longOrderId: metadata.longOrderId,
    longOrderNo: metadata.longOrderNo, credentials: metadata.credentials });
  const run = spawnSync(process.execPath, [path.join(__dirname, 'scale-fixture-continue.js'), '--fixture=' + manifestPath, '--repair-generated-audits'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 120000 });
  fs.writeFileSync(path.join(root, 'evidence', 'continue.log'), run.stdout + run.stderr);
  assert.equal(run.status, 0, run.stderr);
  const check = helper.open(file, true);
  try {
    assert.deepEqual(check.prepare('SELECT id,order_no,payload_json FROM sales_order WHERE id<=28 ORDER BY id').all(), originalOrders, 'Continuation retains every original business row');
    for (const counter of counters) assert(check.prepare('SELECT max_no FROM business_no_counter WHERE counter_key=?').get(counter.counter_key).max_no >= counter.max_no);
    assert.equal(check.prepare('SELECT COUNT(*) AS count FROM sales_order').get().count, 64);
    assert.equal(check.prepare(`SELECT COUNT(*) AS count FROM audit_log a JOIN sales_order o ON o.order_no=a.entity_no
      WHERE o.id>17 AND (json_extract(a.payload_json,'$.entityId')<>o.id OR json_extract(json_extract(a.payload_json,'$.afterJson'),'$.id')<>o.id
        OR json_extract(json_extract(a.payload_json,'$.afterJson'),'$.customerId')<>o.customer_id)`).get().count, 0);
  } finally { check.close(); }
  const report = require('./scale-fixture-verify').verifyFixture(manifestPath, { markReady: true });
  assert(report.passed);
  const originalManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const source = helper.open(file, true);
  let beforeExtension;
  try { beforeExtension = source.prepare('SELECT id,order_no,payload_json FROM sales_order ORDER BY id').all(); }
  finally { source.close(); }
  const extend = spawnSync(process.execPath, [path.join(__dirname, 'scale-fixture-continue.js'), '--fixture=' + manifestPath, '--orders=128'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 120000 });
  fs.writeFileSync(path.join(root, 'evidence', 'extend.log'), extend.stdout + extend.stderr);
  assert.equal(extend.status, 0, extend.stderr);
  const extendedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(extendedManifest.options.hotDayOrders, originalManifest.options.hotDayOrders, 'Extension keeps the approved concentrated day and its number headroom');
  const extended = helper.open(file, true);
  try {
    assert.equal(extended.prepare('SELECT COUNT(*) AS count FROM sales_order').get().count, 128);
    assert.deepEqual(extended.prepare('SELECT id,order_no,payload_json FROM sales_order WHERE id<=64 ORDER BY id').all(), beforeExtension);
  } finally { extended.close(); }
  assert(require('./scale-fixture-verify').verifyFixture(manifestPath, { markReady: true }).passed);
  console.log('SCALE_FIXTURE_CONTRACT_PASS', root);
})().catch(error => { console.error(error.stack); console.error('SCALE_FIXTURE_CONTRACT_EVIDENCE', root); process.exitCode = 1; });
