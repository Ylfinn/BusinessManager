'use strict';
// Opt-in diagnostic, never part of the routine 100k/200k order acceptance.
// The real store.queryBusinessBackupFile call owns the complete export/index/
// verification lifecycle. Baseline modules are frozen review artifacts.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const repository = path.resolve(__dirname, '..');
function filesUnder(root) {
  if (!fs.existsSync(root)) return [];
  const result = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    try {
      if (entry.isDirectory()) result.push(...filesUnder(file));
      else if (entry.isFile()) { const stat = fs.statSync(file, { bigint: true }); result.push({ path: file, bytes: Number(stat.size), identity: stat.dev + ':' + stat.ino }); }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return result;
}
function diskObserver(roots) {
  let peak = { bytes: 0, files: [], phase: 'starting' }, samples = 0;
  const maximumFiles = new Map();
  return { sample(phase) {
    const unique = new Map();
    for (const file of roots.flatMap(filesUnder)) {
      unique.set(file.identity, file);
      if (file.bytes > (maximumFiles.get(file.path)?.bytes || -1)) maximumFiles.set(file.path, file);
    }
    const files = [...unique.values()], bytes = files.reduce((sum, file) => sum + file.bytes, 0); samples++;
    if (bytes > peak.bytes) peak = { bytes, files, phase };
  }, result() { return { peak, samples, maximumFiles: [...maximumFiles.values()] }; } };
}

if (!isMainThread && workerData?.operation === 'disk-monitor') {
  const observer = diskObserver(workerData.roots); let phase = 'starting';
  const timer = setInterval(() => observer.sample(phase), 10);
  parentPort.on('message', message => {
    if (message.type === 'phase') phase = message.phase;
    if (message.type === 'stop') { clearInterval(timer); observer.sample(phase); parentPort.postMessage({ type: 'result', ...observer.result() }); parentPort.close(); }
  });
  parentPort.postMessage({ type: 'ready' });
} else main().catch(error => { console.error(error.stack); process.exitCode = 1; });

async function main() {
  const caseArg = process.argv.find(value => value.startsWith('--case='));
  if (caseArg) return runCase(JSON.parse(fs.readFileSync(path.resolve(caseArg.slice(7)), 'utf8')));
  assert(process.argv.includes('--run-large-fixture') || process.argv.includes('--smoke'), 'Use --run-large-fixture only in the parent-approved disk IO window, or --smoke for the small diagnostic.');
  const large = process.argv.includes('--run-large-fixture'), native = require('../src/store/backup-native'), audit = require('../src/store/audit-payload');
  const helpers = require('./backup-stream-replay-test'), outputDirectory = path.resolve(process.argv.find(value => value.startsWith('--output='))?.slice(9)
    || path.join(repository, 'dist/validation/scale-200k-20261015/reviews'));
  const baselineStream = path.join(outputDirectory, 'backup-stream-before-60d38d585fda.js'), baselineParser = path.join(outputDirectory, 'backup-parser-before-spans-d8d3c71339bf.js');
  assert(fs.existsSync(baselineStream) && fs.existsSync(baselineParser), 'The frozen baseline artifacts are required for a differential.');
  assert.equal(native.hashFile(baselineParser), 'd8d3c71339bf51cb8ceb876f73dc5ff75295001ab5f0a3512fcb6ec8154ec5fa');
  const sourceFiles = ['src/store.js', 'src/store/backup-stream.js', 'src/store/backup-parser.js', 'src/store/backup-source-spans.js', 'src/store/backup-verify.js',
    'src/store/backup-validation-store.js', 'src/store/backup-native.js', 'src/store/audit-payload.js', 'src/store/business-backup.js'];
  const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, native.hashFile(path.join(repository, file))]));
  const reportPath = path.join(outputDirectory, large ? 'backup-workflow-disk-results.json' : 'backup-workflow-disk-smoke.json');
  const report = { at: new Date().toISOString(), largeFixture: large, actualStoreMethod: 'queryBusinessBackupFile', formalPerformanceGate: false,
    productionMutation: false, packagingPerformed: false, baselineStreamSha256: native.hashFile(baselineStream), baselineParserSha256: native.hashFile(baselineParser),
    concurrentWork: 'Parent granted an independent disk IO window during abnormal-startup recovery preparation 02. Its application may be performing full integrity checks; formal UI/latency measurements are deferred until this batch ends.',
    sourceHashesBefore: hashes(), cases: [],
    peakDefinition: 'Observed logical bytes of all workflow-owned files, deduplicated by inode, sampled every 10 ms in an independent thread and at writes/commit/close/delete/progress boundaries. Includes retained SQLite copy, JSON, parser index, verifier scratch and journals plus a private SQLite TEMP directory. Existing source ledger is reported separately. This is not physical allocated-block usage or a formal latency gate.' };
  const save = () => { fs.mkdirSync(outputDirectory, { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n'); };
  let fixture;
  try {
    const disk = fs.statfsSync(os.tmpdir()); assert(disk.bavail * disk.bsize > (large ? 1024 ** 3 : 64 * 1024 ** 2), 'Insufficient isolated test disk budget.');
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ schemaVersion: 19 });
    const db = native.openNativeDatabase(fixture.file); let inserted = 0, payloadBytes = 0, firstId, originalCount;
    const note = Array.from({ length: 1024 }, (_, index) => require('node:crypto').createHash('sha256').update('backup-workflow-fixture-' + index).digest('base64')).join('');
    try {
      firstId = Number(native.scalar(db, 'SELECT COALESCE(MAX(id),0)+1 FROM audit_log')); originalCount = Number(native.scalar(db, 'SELECT COUNT(*) FROM audit_log'));
      const insert = db.native.prepare('INSERT INTO audit_log(id,created_at,actor,action,entity_type,entity_id,entity_no,summary,payload_json) VALUES(?,?,?,?,?,?,?,?,?)');
      db.run('BEGIN');
      while (payloadBytes < (large ? 33 * 1024 ** 2 : 256 * 1024)) {
        const id = firstId + inserted, before = { note, label: '原始历史-' + id }, after = { note, label: '更新历史-' + id };
        const row = { id, createdAt: '2026-10-14T12:00:00.000Z', actor: 'admin', action: 'backup-workflow-fixture', entityType: 'fixture', entityId: id,
          summary: '完整备份磁盘峰值测试', before, after, beforeJson: JSON.stringify(before), afterJson: JSON.stringify(after) };
        const payload = audit.auditPayloadJson(row);
        insert.run(id, row.createdAt, row.actor, row.action, row.entityType, id, null, row.summary, payload);
        inserted++; payloadBytes += Buffer.byteLength(payload); assert(inserted <= 1024);
      }
      db.run('COMMIT'); assert.equal(native.scalar(db, 'PRAGMA quick_check'), 'ok'); assert.deepEqual(native.sqlRows(db, 'PRAGMA foreign_key_check'), []);
    } finally { db.close(); }
    report.fixture = { sourceBytes: fs.statSync(fixture.file).size, sourceSha256: native.hashFile(fixture.file), compactRows: inserted, compactPayloadBytes: payloadBytes, firstId, originalCount };
    if (large) assert(report.fixture.sourceBytes >= 32 * 1024 ** 2);
    save();
    for (const name of ['baseline', 'replay-only', 'source-spans', 'source-spans-repeat']) {
      const temporaryDirectory = path.join(fixture.root, 'probe-temp-' + name); fs.mkdirSync(temporaryDirectory);
      const config = { name, directory: fixture.root, temporaryDirectory, baselineStream, baselineParser, sourceHash: report.fixture.sourceSha256,
        firstId, originalCount, reportPath: path.join(outputDirectory, 'backup-workflow-case-' + (large ? 'large-' : 'smoke-') + name + '.json') };
      const input = path.join(fixture.root, 'probe-case-' + name + '.json'); fs.writeFileSync(input, JSON.stringify(config));
      const child = require('node:child_process').spawnSync(process.execPath, ['--max-old-space-size=384', __filename, '--case=' + input], {
        windowsHide: true, stdio: 'inherit', env: { ...process.env, TEMP: temporaryDirectory, TMP: temporaryDirectory, SQLITE_TMPDIR: temporaryDirectory }
      });
      assert.equal(child.status, 0, name + ' failed; inspect its retained case report.');
      const measured = JSON.parse(fs.readFileSync(config.reportPath, 'utf8')); assert.equal(measured.passed, true);
      report.cases.push(measured); save();
      assert.equal(native.hashFile(fixture.file), report.fixture.sourceSha256, 'The real source ledger must remain unchanged.');
    }
    const baseline = report.cases[0], final = report.cases[2];
    for (const row of report.cases.slice(1)) {
      assert.equal(row.result.fileSha256, baseline.result.fileSha256); assert.equal(row.result.snapshotChecksum, baseline.result.snapshotChecksum);
      assert.equal(row.result.fileBytes, baseline.result.fileBytes); assert.deepEqual(row.result.counts, baseline.result.counts);
    }
    assert(final.peak.bytes < baseline.peak.bytes, 'The complete workflow peak must fall, not only the exporter stage.');
    report.savings = { ownedBytes: baseline.peak.bytes - final.peak.bytes, ownedPercent: 100 * (baseline.peak.bytes - final.peak.bytes) / baseline.peak.bytes,
      baselineWithExistingLedgerBytes: baseline.peak.bytes + report.fixture.sourceBytes, finalWithExistingLedgerBytes: final.peak.bytes + report.fixture.sourceBytes,
      byteIdenticalAcrossAllCases: true };
    report.sourceHashesAfter = hashes(); assert.deepEqual(report.sourceHashesAfter, report.sourceHashesBefore, 'A tested supporting source changed during the differential.'); report.passed = true;
  } catch (error) { report.error = error.stack; throw error; }
  finally {
    if (fixture) { helpers.removeFixture(fixture.root); report.fixtureRemoved = true; }
    report.sourceHashesAfter ||= hashes(); report.testSha256 = native.hashFile(__filename); report.finishedAt = new Date().toISOString(); save();
    console.log(JSON.stringify({ passed: report.passed === true, reportPath, savings: report.savings }));
  }
}

async function runCase(config) {
  const native = require('../src/store/backup-native'), Module = require('node:module');
  const dataRoot = fs.realpathSync(config.directory), sourceFile = path.join(dataRoot, 'business-manager.sqlite');
  assert(path.basename(dataRoot).startsWith('business-manager-money-v2-runtime-'));
  assert.equal(path.dirname(path.resolve(config.temporaryDirectory)), dataRoot); assert(path.basename(config.temporaryDirectory).startsWith('probe-temp-'));
  assert.equal(native.hashFile(sourceFile), config.sourceHash);
  function replaceModule(relative, implementation) {
    const filename = require.resolve(relative), loaded = new Module(filename, module); loaded.filename = filename; loaded.paths = Module._nodeModulePaths(path.dirname(filename));
    loaded._compile(fs.readFileSync(implementation, 'utf8'), filename); require.cache[filename] = loaded;
  }
  if (config.name === 'baseline') replaceModule('../src/store/backup-stream', config.baselineStream);
  if (config.name === 'baseline' || config.name === 'replay-only') replaceModule('../src/store/backup-parser', config.baselineParser);
  require('../src/store/runtime-environment').initializeStoreEnvironment({ allowMainThreadForTest: true, role: 'reader', dataRoot,
    appDataRoot: dataRoot, appPath: repository, tempRoot: config.temporaryDirectory, persistentConnections: false,
    dataContract: require('../src/shared/update-data-contract').contractForMode('v2') });
  const workDirectory = path.join(dataRoot, '.backup-work', require('node:crypto').randomUUID());
  const store = require('../src/store'), backup = require('../src/store/business-backup'), roots = [workDirectory, config.temporaryDirectory];
  const observer = diskObserver(roots), monitor = new Worker(__filename, { workerData: { operation: 'disk-monitor', roots } });
  await new Promise((resolve, reject) => { monitor.once('message', value => value.type === 'ready' ? resolve() : reject(new Error('Monitor did not initialize'))); monitor.once('error', reject); });
  let phase = 'starting', result, report = { name: config.name, passed: false }, monitorResult;
  const sample = label => observer.sample(label || phase);
  const original = { rmSync: fs.rmSync, unlinkSync: fs.unlinkSync, renameSync: fs.renameSync, linkSync: fs.linkSync, openNativeDatabase: native.openNativeDatabase, Date };
  for (const method of ['rmSync', 'unlinkSync', 'renameSync', 'linkSync']) fs[method] = (...args) => { sample('before-' + method); const value = original[method](...args); sample('after-' + method); return value; };
  native.openNativeDatabase = (...args) => {
    const db = original.openNativeDatabase(...args), run = db.run.bind(db), close = db.close.bind(db);
    db.run = (sql, ...values) => { const observe = /\b(COMMIT|ROLLBACK)\b/i.test(sql); if (observe) sample('before-sqlite-finalize'); const result = run(sql, ...values); if (observe) sample('after-sqlite-finalize'); return result; };
    db.close = () => { sample('before-database-close'); const value = close(); sample('after-database-close'); return value; }; return db;
  };
  global.Date = class extends original.Date { constructor(...args) { super(...(args.length ? args : ['2026-10-14T12:00:00.000Z'])); } };
  const start = performance.now();
  try {
    result = await store.queryBusinessBackupFile({ workDirectory, onProgress(value) {
      if (value.phase !== phase) { phase = value.phase; monitor.postMessage({ type: 'phase', phase }); console.log(JSON.stringify({ case: config.name, phase })); }
      sample();
    } });
    report.elapsedMs = performance.now() - start; sample('method-returned');
    assert.equal(native.hashFile(result.path), result.fileSha256); assert.equal(result.schemaVersion, 10);
    assert(!filesUnder(result.workDirectory).some(file => /(?:backup-index|validation-)/.test(path.basename(file.path))), 'Temporary indexes and relational verification scratch must be closed/removed on return.');
    report.result = result; report.returnedDescriptorBytes = Buffer.byteLength(JSON.stringify(result)); report.companyMetadataBytes = Buffer.byteLength(JSON.stringify(result.metadata || {}));
    assert(report.returnedDescriptorBytes < 64 * 1024); report.relationalVerificationCompleted = true;
    store.disposeBusinessBackupWork(result); result = null; sample('disposed');
    assert.deepEqual(filesUnder(roots[0]), []); assert.deepEqual(filesUnder(roots[1]), []);
    assert.equal(native.hashFile(sourceFile), config.sourceHash); report.sourceUnchanged = true; report.passed = true;
  } catch (error) { report.error = error.stack; throw error; }
  finally {
    Object.assign(fs, { rmSync: original.rmSync, unlinkSync: original.unlinkSync, renameSync: original.renameSync, linkSync: original.linkSync });
    native.openNativeDatabase = original.openNativeDatabase; global.Date = original.Date;
    if (result) store.disposeBusinessBackupWork(result);
    monitorResult = await new Promise((resolve, reject) => { monitor.once('message', resolve); monitor.once('error', reject); monitor.postMessage({ type: 'stop' }); });
    const local = observer.result(); report.peak = local.peak.bytes >= monitorResult.peak.bytes ? local.peak : monitorResult.peak;
    report.sampling = { lifecycleSamples: local.samples, intervalSamples: monitorResult.samples, intervalMs: 10 };
    const maxima = new Map();
    for (const file of [...local.maximumFiles, ...monitorResult.maximumFiles]) if (file.bytes > (maxima.get(file.path)?.bytes || -1)) maxima.set(file.path, file);
    report.maximumFiles = [...maxima.values()]; report.resourceUsage = process.resourceUsage(); report.heapLimitBytes = require('node:v8').getHeapStatistics().heap_size_limit;
    fs.writeFileSync(config.reportPath, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ case: config.name, passed: report.passed, peak: report.peak.bytes, elapsedMs: report.elapsedMs }));
  }
}
