'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto');
const { finalizeTestResources, withTimeout } = require('./test-paths');
const resourceDiagnostics = {};
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const { DatabaseSync } = require('node:sqlite');
const { createStoreWorkerPool } = require('../src/store/worker-pool');
const { runStoreMaintenanceTask } = require('../src/store/maintenance-worker');
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-commission-calibration-review-'));
const dataRoot = path.join(root, 'data'), file = path.join(dataRoot, 'business-manager.sqlite');
const evidenceDirectory = require('./test-evidence-path').validationPath('business'); fs.mkdirSync(evidenceDirectory, { recursive: true });
const evidencePath = path.join(evidenceDirectory, `commission-calibration-${native ? 'native' : 'builtin'}-${Date.now().toString(36)}.json`);
const sourceNames = ['src/store.js', 'src/store/customer-commission.js', 'src/shared/business-number.js', 'src/store/physical-restore.js',
  'src/store/worker-adapter.js', 'src/store/worker-pool.js', 'src/store/worker-runtime.js', 'src/store/maintenance-worker.js'];
const hashes = () => Object.fromEntries(sourceNames.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, name))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), root, kind: 'independent-cp-ca-calibration-and-reservation', beforeHashes: hashes(), observations: [] };
const environment = { dataRoot, appPath: repository, isPackaged: false, version: 'independent-calibration',
  dataContract: require('../src/shared/update-data-contract').contractForMode('v2'), independentCommissionClock: '2030-06-30T23:30:00.000Z' };
const configuration = { adapterModule: path.join(__dirname, 'fixtures/independent-commission-clock-adapter.cjs'), environment,
  startupTimeoutMs: 60000, requestTimeoutMs: 30000 };
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const base = { context: { system: true }, actorKey: 'independent-calibration', expectedRevision: null };
let pool;
let primaryError, primaryFailed = false;
const call = (method, args = []) => { evidence.lastRequest = { method, args }; return pool.call(method, args, base); };
const mutate = (action, payload) => call('mutateActionInDatabase', [action, { ...payload, ...actor }]);
const commission = (action, payload) => call('mutateCustomerCommissionInDatabase', [action, { ...payload, ...actor }]);
function read(sql, parameters = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(...parameters).map(row => ({ ...row })); } finally { db.close(); }
}
const counters = () => read('SELECT * FROM business_no_counter ORDER BY counter_key');
const highWater = (prefix, day) => read('SELECT max_no FROM business_no_counter WHERE counter_key=?', [prefix + ':' + day])[0]?.max_no;
const businessNo = (prefix, day, sequence) => `${prefix}-${day.replaceAll('-', '')}-${String(sequence).padStart(5, '0')}`;
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
function protectedState() { return { counters: counters(), revision: read("SELECT value FROM app_meta WHERE key='mutation_revision'")[0].value,
  calibration: read("SELECT value FROM app_meta WHERE key='business_no_source_version'")[0].value,
  adjustments: read('SELECT COUNT(*) AS count FROM customer_commission_adjustment')[0].count,
  payables: read('SELECT COUNT(*) AS count FROM customer_commission_payable')[0].count,
  ledger: read('SELECT COUNT(*) AS count FROM customer_commission_ledger')[0].count,
  audit: read('SELECT COUNT(*) AS count FROM audit_log')[0].count,
  receipts: read('SELECT COUNT(*) AS count FROM local_mutation_receipt')[0].count }; }
(async () => {
  try {
    pool = createStoreWorkerPool(configuration); await pool.start();
    const runtime = await call('queryRuntimeState');
    await mutate('desktop-system-record-save', { ...runtime.configs.find(row => row.code === 'currency_code'), entity: 'configs', value: 'USD' });
    const setup = await commission('desktop-commission-preset-apply', { mode: 'disabled' });
    await commission('desktop-commission-setup-confirm', { versionId: setup.versionId, confirmed: true });
    await mutate('desktop-sales-rep-save', { name: 'Calibration Rep', commissionRate: 0, baseSalary: '0' });
    const buyer = await mutate('desktop-customer-save', { name: 'Calibration Buyer', salesRep: 'Calibration Rep' });
    await pool.close();
    const fixture = new DatabaseSync(file); fixture.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    const expected = new Map();
    try {
      fixture.exec("INSERT INTO customer_commission_period(id,period,business_time_zone,status,payload_json) VALUES(1000000,'2000-01','Africa/Lagos','open','{}')");
      const putCounter = fixture.prepare("INSERT INTO business_no_counter(counter_key,prefix,business_date,max_no,payload_json) VALUES(?,?,?,?,'{}') ON CONFLICT(counter_key) DO UPDATE SET max_no=excluded.max_no");
      const putPayable = fixture.prepare("INSERT INTO customer_commission_payable(payable_no,period_id,period,customer_id,customer_name_snapshot,currency_code,status,created_at,updated_at,payload_json,money_currency_code,amount_format_version) VALUES(?,1000000,'2000-01',?,'Historical void payable','USD','void',?,?, '{}','USD',2)");
      const putAdjustment = fixture.prepare("INSERT INTO customer_commission_adjustment(adjustment_no,customer_id,customer_name_snapshot,period,currency_code,amount,adjustment_type,reason,actor,created_at,payload_json,money_currency_code,amount_format_version) VALUES(?,?,'Calibration Buyer','2000-01','USD',0,'correction','Historical number evidence','review',?,'{}','USD',2)");
      for (let index = 0; index < 1101; index++) {
        const day = new Date(Date.UTC(2010, 0, 1 + index)).toISOString().slice(0, 10), compact = day.replaceAll('-', '');
        for (const prefix of ['CP', 'CA']) {
          putCounter.run(prefix + ':' + compact, prefix, day, 1000 + index);
          if (index % 2) putCounter.run(prefix + ':' + day, prefix, day, 3000 + index);
          expected.set(prefix + ':' + day, 7000 + index);
        }
        putPayable.run(businessNo('CP', day, 7000 + index), 100000 + index, day + 'T12:00:00.000Z', day + 'T12:00:00.000Z');
        putAdjustment.run(businessNo('CA', day, 7000 + index), buyer.id, day + 'T12:00:00.000Z');
      }
      for (const [prefix, sequence] of [['CP', 80000], ['CA', 82000]]) {
        putCounter.run(prefix + ':20300630', prefix, '2030-06-30', sequence);
        putCounter.run(prefix + ':2030-06-30', prefix, '2030-06-30', sequence - 1000);
        expected.set(prefix + ':2030-06-30', sequence); // Higher hard-deleted number is retained only in this counter.
      }
      putPayable.run(businessNo('CP', '2030-06-30', 75000), 300000, '2030-06-30T12:00:00.000Z', '2030-06-30T12:00:00.000Z');
      putAdjustment.run(businessNo('CA', '2030-06-30', 76000), buyer.id, '2030-06-30T12:00:00.000Z');
      putPayable.run(businessNo('CP', '2029-12-31', 88001), 300001, '2029-12-31T12:00:00.000Z', '2029-12-31T12:00:00.000Z');
      putAdjustment.run(businessNo('CA', '2029-12-31', 88002), buyer.id, '2029-12-31T12:00:00.000Z');
      expected.set('CP:2029-12-31', 88001); expected.set('CA:2029-12-31', 88002);
      fixture.exec("UPDATE app_meta SET value='1' WHERE key='business_no_source_version'; COMMIT");
      assert.equal(fixture.prepare('PRAGMA foreign_key_check').all().length, 0);
    } catch (error) { try { fixture.exec('ROLLBACK'); } catch {} throw error; } finally { fixture.close(); }
    const rawCount = counters().length;
    pool = createStoreWorkerPool(configuration); await pool.start();
    const calibrated = new Map(counters().map(row => [row.counter_key, row.max_no]));
    for (const [key, value] of expected) assert.equal(calibrated.get(key), value, 'Calibration missed or lowered ' + key);
    assert.equal(read("SELECT value FROM app_meta WHERE key='business_no_source_version'")[0].value, '2');
    evidence.observations.push({ stage: 'calibration-crosses-1000-key-and-source-pages', originalCounterRows: rawCount, sourceRowsPerPrefix: 1103,
      normalizedKeysChecked: expected.size, finalCounterRows: calibrated.size, utcInstant: environment.independentCommissionClock }); save();
    const beforePreview = protectedState();
    for (const workerId of ['reader:0', 'reader:1']) for (const prefix of ['CP', 'CA']) {
      for (let repeat = 0; repeat < 2; repeat++) {
        const preview = await pool.call('previewBusinessNo', [{ prefix }], { ...base, workerId });
        assert.equal(preview.day, '2030-06-30'); assert.equal(preview.sequence, prefix === 'CP' ? 80001 : 82001);
      }
    }
    assert.deepEqual(protectedState(), beforePreview);
    const backupPath = path.join(root, 'before-reservations.sqlite'); await call('createVerifiedOnlineDatabaseBackup', [file, backupPath]);
    const adjustmentPayload = { customerId: buyer.id, currencyCode: 'USD', amount: '1.00', period: '2030-05', reason: 'Independent calibration transaction' };
    const adjustment = await commission('desktop-commission-adjustment-save', adjustmentPayload);
    assert.equal(adjustment.adjustmentNo, businessNo('CA', '2030-06-30', 82001));
    const edit = new DatabaseSync(file);
    try {
      edit.exec("INSERT INTO business_no_counter(counter_key,prefix,business_date,max_no,payload_json) VALUES('CP:20291231','CP','2029-12-31',99000,'{}') ON CONFLICT(counter_key) DO UPDATE SET max_no=99000; UPDATE app_meta SET value='1' WHERE key='business_no_source_version'");
      edit.exec("CREATE TRIGGER independent_commission_receipt_failure BEFORE INSERT ON local_mutation_receipt WHEN NEW.method='mutateCustomerCommissionInDatabase' BEGIN SELECT RAISE(ABORT,'independent-commission-receipt-failure'); END");
    } finally { edit.close(); }
    const beforeFailure = protectedState();
    await assert.rejects(commission('desktop-commission-adjustment-save', adjustmentPayload), error => /independent-commission-receipt-failure/.test(error.message) && error.outcome === 'not-committed');
    assert.deepEqual(protectedState(), beforeFailure, 'CA failure must roll back reservation, calibration and all business rows');
    const periodPayload = { period: '2030-05', businessTimeZone: 'Africa/Lagos', testNow: '2030-07-01T00:30:00+01:00' };
    await assert.rejects(commission('desktop-commission-period-generate', periodPayload), error => /independent-commission-receipt-failure/.test(error.message) && error.outcome === 'not-committed');
    assert.deepEqual(protectedState(), beforeFailure, 'CP failure must roll back reservation, calibration and all business rows');
    const clear = new DatabaseSync(file); try { clear.exec('DROP TRIGGER independent_commission_receipt_failure'); } finally { clear.close(); }
    const generated = await commission('desktop-commission-period-generate', periodPayload); assert.equal(generated.payableCount, 1);
    assert.equal(highWater('CP', '2029-12-31'), 99000, 'Successful calibration must now apply the higher compact key');
    assert.equal(read('SELECT payable_no FROM customer_commission_payable WHERE period=? AND customer_id=?', ['2030-05', buyer.id])[0].payable_no, businessNo('CP', '2030-06-30', 80001));
    assert.equal(highWater('CP', '2030-06-30'), 80001); assert.equal(highWater('CA', '2030-06-30'), 82001);
    const afterGenerated = counters(); await commission('desktop-commission-period-generate', periodPayload); assert.deepEqual(counters(), afterGenerated);
    evidence.observations.push({ stage: 'trusted-cp-ca-reservation-utc-and-rollback', adjustmentNo: adjustment.adjustmentNo, payableNo: businessNo('CP', '2030-06-30', 80001),
      rollbackStateUnchanged: true, previewDoesNotReserve: true }); save();
    await pool.close();
    const restored = await runStoreMaintenanceTask({ method: 'restoreDatabaseFileFromBackup', args: [backupPath, { reason: 'independent-cp-ca-restore' }], environment, context: { system: true } });
    assert.equal(restored.restored, true);
    pool = createStoreWorkerPool(configuration); await pool.start();
    const afterRestore = {};
    for (const prefix of ['CP', 'CA']) {
      const preview = await call('previewBusinessNo', [{ prefix }]);
      assert.equal(preview.sequence, prefix === 'CP' ? 80002 : 82002); afterRestore[prefix] = preview;
    }
    evidence.observations.push({ stage: 'physical-restore-preserves-cp-ca-deleted-high-water', afterRestore });
    evidence.passed = true;
  } catch (error) {
    primaryError = error; primaryFailed = true;
    evidence.passed = false; evidence.error = { code: error?.code, message: error?.message || String(error), stack: error?.stack };
    throw error;
  }
  finally {
    await finalizeTestResources({ error: primaryError, failed: primaryFailed, evidence, diagnostics: resourceDiagnostics,
      close: [() => pool ? withTimeout(pool.close({ timeoutMs: 15000 }), 15000) : undefined],
      saveEvidence: () => { evidence.completedAt = new Date().toISOString(); save(); }
    });
    console.log('Evidence:', evidencePath, root);
  }
  console.log('COMMISSION_CALIBRATION_INDEPENDENT_PASS');
})().catch(error => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exitCode = 1;
});
