// Actual isolated NSIS: kill before commit, verify rollback, then retry.
// Required: BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT and BUSINESS_MANAGER_UPDATE_SOURCE_APP.
// BUILD_RESULT / UPDATE_SOURCE_APP are accepted aliases. Source is read-only.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const repo = path.resolve(process.env.BUSINESS_MANAGER_TEST_REPO || path.join(__dirname, '..'));
const buildFile = process.env.BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT || process.env.BUILD_RESULT;
const sourceInput = process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP || process.env.UPDATE_SOURCE_APP;
assert(buildFile && sourceInput, 'Supply the isolated BUILD_RESULT and UPDATE_SOURCE_APP.');
const source = path.resolve(sourceInput);
const build = JSON.parse(fs.readFileSync(path.resolve(buildFile), 'utf8'));
const builds = ['bridge', 'v2'].map(mode => build.results.find(row => row.mode === mode));
assert(build.passed === true && builds.every(Boolean) && build.keysFile, 'A complete isolated installer build result is required.');
for (const row of builds) {
  assert(/^\d+\.\d+\.\d+$/.test(row.version));
  assert(/^BusinessManagerUpdateE2E-Setup-/.test(path.basename(row.file)), 'Production installers are not allowed.');
  assert(/^[a-f0-9]{64}$/.test(row.sha256));
}
assert(fs.existsSync(path.join(source, 'BusinessManager.exe')), 'Archived source executable is missing.');
const helpers = require(path.join(repo, 'scripts/update-nsis-e2e-test'));
const journal = require(path.join(repo, 'src/shared/maintenance-journal'));
const guid = '7f351662-cf5c-47fb-84e6-a6ed95c13407';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-money-install-crash-'));
const install = path.join(root, '公司 安装测试', 'BusinessManager');
const data = path.join(root, 'data');
const file = path.join(data, 'business-manager.sqlite');
const probeScript = path.join(__dirname, 'fixtures/audit26-installed-write-fence-probe.cjs');
const results = [];
let lease, taskBefore, original, sourceVersion, packages, failure;

function copyTree(from, to) {
  // Node 22 fs.cpSync can corrupt Unicode destination names on this host.
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    assert(!entry.isSymbolicLink(), 'Fixture application cannot contain links.');
    const a = path.join(from, entry.name), b = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(a, b); else fs.copyFileSync(a, b);
  }
}
function readJson(name) { return JSON.parse(fs.readFileSync(name, 'utf8')); }
function persist(passed = false) {
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify({
    root, sourceVersion, source, original, results, packages, passed,
    failure, fixtureBypassDuringLiveInstall: false, moneyBypassDuringLiveInstall: false
  }, null, 2));
}
function inspect() {
  const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    return {
      format: db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get()?.value || '1',
      orders: db.prepare('SELECT id,order_no,order_amount,payable_amount,paid_amount,arrears_amount,quantity FROM sales_order ORDER BY id').all(),
      payments: db.prepare('SELECT id,order_no,cash_amount,return_deduction,commission_deduction FROM order_payment ORDER BY id').all(),
      customers: db.prepare('SELECT id,name,return_balance,commission_balance FROM customer ORDER BY id').all(),
      goods: db.prepare('SELECT id,price,stock FROM goods ORDER BY id').all(),
      rules: db.prepare('SELECT id,status,currency_code,money_step,effective_from,effective_to,snapshot_json FROM commission_rule_version ORDER BY id').all(),
      assignments: db.prepare('SELECT * FROM commission_rule_assignment ORDER BY id').all()
    };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
function stop(directory = install) {
  if (!fs.existsSync(directory)) return;
  const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(repo, 'launcher-src/installer-helper.ps1'), '-Action', 'stop', '-InstallRoot', directory],
  { windowsHide: true, encoding: 'utf8', timeout: 25000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
}
function register() {
  const version = readJson(path.join(install, 'current.json')).version;
  for (const [key, name, value] of [
    [`HKCU\\Software\\${guid}`, 'InstallLocation', install],
    [`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`, 'DisplayVersion', version]
  ]) assert.equal(helpers.registry(['add', key, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']).status, 0);
}
function authorize() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const r = cp.spawnSync(require(path.join(repo, 'vendor/test-runner/node_modules/electron')),
    [path.join(repo, 'scripts/fixtures/audit26-install-auth.cjs'), data, build.keysFile],
    { env, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
}
function liveEnvironment() {
  const env = { ...process.env, BUSINESS_MANAGER_USER_DATA: data,
    BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT: path.join(root, 'stage'), BUSINESS_MANAGER_NSIS_TEST_MODE: '1',
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
    BUSINESS_MANAGER_DISABLE_GPU: '1', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
    BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY: '0', BUSINESS_MANAGER_UPDATE_TEST_FAIL_STARTUP: '0',
    BUSINESS_MANAGER_LAUNCH_STABILITY_MS: '15000' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.BUSINESS_MANAGER_RELEASE_CONFIG;
  return env;
}

(async () => {
  const asar = await import(require('node:url').pathToFileURL(path.join(repo, 'vendor/builder-runtime/node_modules/@electron/asar/lib/asar.js')).href);
  sourceVersion = JSON.parse(asar.extractFile(path.join(source, 'resources/app.asar'), 'package.json')).version;
  assert(/^\d+\.\d+\.\d+$/.test(sourceVersion), 'Archived source must declare its actual version.');
  assert(fs.existsSync(probeScript), 'Packaged fence fixture is missing.');
  lease = helpers.lockInstallerTests();
  taskBefore = helpers.dashboardTaskSnapshot();
  packages = Object.fromEntries(builds.map(row => [row.version, helpers.hash(row.file)]));
  for (const row of builds) assert.equal(packages[row.version], row.sha256);
  console.log('AUDIT26_INSTALLED_CRASH_ROOT', root);
  const previous = path.join(install, 'versions', sourceVersion);
  copyTree(source, previous); copyTree(path.join(source, 'launcher'), path.join(install, 'launcher'));
  fs.writeFileSync(path.join(install, 'current.json'), JSON.stringify({ layoutVersion: 1, version: sourceVersion, slot: previous }));
  helpers.clearRegistry();
  helpers.seedDatabase(data, source);
  const seeded = cp.spawnSync(path.join(source, 'BusinessManager.exe'), [path.join(repo, 'scripts/fixtures/archived-ledger-create.cjs')],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BUSINESS_MANAGER_USER_DATA: data,
      APPDATA: path.join(root, 'isolated-roaming'), BUSINESS_MANAGER_UPDATE_SOURCE_APP: source },
    windowsHide: true, encoding: 'utf8', timeout: 60000 });
  fs.writeFileSync(path.join(root, 'source-fixture.log'), seeded.stdout + '\n' + seeded.stderr);
  assert.equal(seeded.status, 0, seeded.stderr || seeded.stdout);
  original = inspect(); persist();

  for (const buildRow of builds) {
    for (const fail of [true, false]) {
      authorize(); register();
      const before = inspect(), beforeHash = helpers.hash(file);
      const previousVersion = readJson(path.join(install, 'current.json')).version;
      const env = liveEnvironment();
      const installer = cp.spawn(buildRow.file, ['/S', '/currentuser', `/D=${path.join(install, 'versions', buildRow.version)}`],
        { cwd: repo, windowsHide: true, env, stdio: 'ignore' });
      assert.equal(await helpers.waitForProcessExit(installer, 180000), 0);
      if (fail) {
        const healthy = await helpers.waitFor(() => {
          const p = readJson(path.join(install, 'pending-update.json'));
          return p.targetVersion === buildRow.version && p.state === 'healthy' && p.journalOperationId ? p : null;
        }, 60000);
        const operation = journal.readOperations(file).find(x => x.id === healthy.journalOperationId);
        assert.equal(operation.stage, 'health-pending');
        assert.equal(operation.readyEvidence.writeFenceProtocol, 3);
        assert.equal(operation.readyEvidence.authorizationState, 'active');
        const probeFile = path.join(root, buildRow.mode + '-fence.json');
        const probe = cp.spawnSync(path.join(healthy.candidateSlot, 'BusinessManager.exe'),
          [probeScript, healthy.candidateSlot, data, probeFile],
          { env: { ...env, ELECTRON_RUN_AS_NODE: '1', BUSINESS_MANAGER_UPDATE_ROOT: install, BUSINESS_MANAGER_UPDATE_ATTEMPT: healthy.attemptId },
          encoding: 'utf8', windowsHide: true, timeout: 10000 });
        assert.equal(probe.status, 0, probe.stderr || probe.stdout);
        assert(readJson(probeFile).passed);
        assert.equal(readJson(path.join(install, 'pending-update.json')).state, 'healthy');
        assert.equal(journal.readOperations(file).find(x => x.id === healthy.journalOperationId).stage, 'health-pending');
        stop(healthy.candidateSlot);
        const rolled = await helpers.waitFor(() => {
          const p = readJson(path.join(install, 'pending-update.json'));
          return p.state === 'rolled-back' && p.targetVersion === buildRow.version ? p : null;
        }, 60000);
        const restoredHashAtMarker = helpers.hash(file), backupHash = helpers.hash(operation.backupPath);
        assert.equal(restoredHashAtMarker, backupHash);
        stop();
        const after = inspect(); assert.deepEqual(after, before);
        assert.equal(readJson(path.join(install, 'current.json')).version, previousVersion);
        results.push({ version: buildRow.version, mode: buildRow.mode, scenario: 'killed-before-commit', previousVersion,
          beforeHash, restoredHashAtMarker, backupHash, before, after, writeFence: readJson(probeFile), state: rolled.state });
        console.log('INSTALLED_CRASH_RESTORED', buildRow.version);
      } else {
        const committed = await helpers.waitFor(() => {
          const p = readJson(path.join(install, 'pending-update.json'));
          return p.state === 'committed' && p.targetVersion === buildRow.version ? p : null;
        }, 60000);
        assert.equal(committed.authorizationState, 'active'); assert.equal(committed.writeFenceProtocol, 3);
        stop();
        const after = inspect(); assert.deepEqual(after, before);
        results.push({ version: buildRow.version, mode: buildRow.mode, scenario: 'retry-success', state: committed.state,
          beforeHash, afterHash: helpers.hash(file), before, after });
        console.log('INSTALLED_RETRY_COMMITTED', buildRow.version);
      }
      persist();
    }
  }
  assert.deepEqual(Object.fromEntries(builds.map(row => [row.version, helpers.hash(row.file)])), packages);
  assert.deepEqual(helpers.dashboardTaskSnapshot(), taskBefore);
  assert.equal(results.length, 4); persist(true);
  console.log('AUDIT26_INSTALLED_CRASH_PASS', root);
})().catch(error => {
  failure = error.stack; persist(); console.error(error.stack); console.error('Evidence:', root); process.exitCode = 1;
}).finally(() => {
  try { stop(); }
  catch (error) { failure ||= error.stack; persist(); process.exitCode = 1; }
  if (lease) {
    try {
      helpers.clearRegistry(); assert.deepEqual(helpers.dashboardTaskSnapshot(), taskBefore);
    } catch (error) { failure ||= error.stack; persist(); process.exitCode = 1; }
    finally { lease.close(); lease = null; }
  }
});
