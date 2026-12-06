'use strict';
// Actual schema-18 executable -> schema-18 compatibility installer -> schema-19
// installer -> authenticated maintenance activation. This script never builds.
// Required: BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT (v2-compat and v2).
// Source: BUSINESS_MANAGER_UPDATE_SOURCE_APP and/or
// BUSINESS_MANAGER_ACCEPTANCE_SOURCE_BUILD_RESULT (the isolated old v2 build).
// The latter also supplies the old package's isolated offline signing fixture.
// Electron changes processes during installer/maintenance handoffs, so this
// acceptance test reuses the repository's Electron/CDP harness rather than an
// existing browser tab. All databases, exports and registry entries are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('../vendor/test-runner/node_modules/playwright');
const helpers = require('./update-nsis-e2e-test');
const { normalizeDataContract } = require('../src/shared/update-data-contract');
const { installedLauncherProtocol, installedLauncherSchemaVersion } = require('../src/shared/installed-launcher');

const project = path.resolve(__dirname, '..');
const guid = '7f351662-cf5c-47fb-84e6-a6ed95c13407';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const quoted = value => '"' + value.replaceAll('"', '""') + '"';
const username = 'pricing_admin';
const password = 'Pricing-install-Admin123';
const errors = [];
const stages = [];
let root, install, data, databasePath, browser, page, application, port, stage = 'inputs';

function stagePassed(name, details = {}) {
  stage = name;
  stages.push({ name, ...details });
  fs.writeFileSync(path.join(root, 'progress.json'), JSON.stringify({ stages }, null, 2));
  console.log('ORDER_PRICING_INSTALL_STAGE_PASS', name);
}

function environment(overrides = {}) {
  const env = { ...process.env,
    APPDATA: path.join(root, 'isolated-roaming'),
    BUSINESS_MANAGER_USER_DATA: data,
    BUSINESS_MANAGER_UPDATE_ROOT: install,
    BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT: path.join(root, 'stage'),
    BUSINESS_MANAGER_EXPORT_DIR: path.join(root, 'exports'),
    BUSINESS_MANAGER_NSIS_TEST_MODE: '1',
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0',
    BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
    BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
    BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
    BUSINESS_MANAGER_DISABLE_GPU: '1',
    BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY: '0',
    BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY_MS: '2500',
    BUSINESS_MANAGER_LAUNCH_STABILITY_MS: '15000',
    ...overrides };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'BUSINESS_MANAGER_RELEASE_CONFIG', 'BUSINESS_MANAGER_PACKAGE_PROBE',
    'BUSINESS_MANAGER_NEW_LEDGER_V2', 'BUSINESS_MANAGER_UPDATE_TEST_FAIL_STARTUP', 'BUSINESS_MANAGER_FORCE_SQLITE_FALLBACK']) delete env[key];
  return env;
}

function copyTree(from, to, omitLauncher = false) {
  // Preserve Unicode paths on Windows; do not use the affected fs.cpSync path.
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (omitLauncher && entry.name === 'launcher') continue;
    assert(!entry.isSymbolicLink(), 'Source application must not contain junctions or links');
    const source = path.join(from, entry.name), target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}

function stopInstalled() {
  if (!install || !fs.existsSync(install)) return;
  const stopped = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(project, 'launcher-src', 'installer-helper.ps1'), '-Action', 'stop', '-InstallRoot', install],
  { windowsHide: true, encoding: 'utf8', timeout: 120000 });
  assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout || stopped.error?.message);
}

async function disconnect() {
  await browser?.close().catch(() => {});
  browser = null;
  page = null;
}

async function stopApplication() {
  await disconnect();
  stopInstalled();
  if (application && application.exitCode === null) {
    await helpers.waitFor(() => application.exitCode !== null, 10000);
  }
  application = null;
}

function registeredVersion(version) {
  for (const [key, name, value] of [
    [`HKCU\\Software\\${guid}`, 'InstallLocation', install],
    [`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`, 'DisplayVersion', version]
  ]) assert.equal(helpers.registry(['add', key, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']).status, 0);
}

function installerRow(build, mode, expectedSchema) {
  const row = build.results?.find(item => item.mode === mode);
  assert(row && /^\d+\.\d+\.\d+$/.test(row.version) && fs.existsSync(row.file), 'Missing installer for ' + mode);
  assert.equal(helpers.hash(row.file), row.sha256, 'Installer bytes must match the frozen build result');
  const manifest = readJson(row.file + '.data-contract.json');
  const contract = normalizeDataContract(manifest.dataContract);
  assert.equal(manifest.version, row.version);
  assert.equal(manifest.fileSize, fs.statSync(row.file).size);
  assert.equal(contract.schemaVersion, expectedSchema);
  assert.equal(contract.amountFormatVersion, 2);
  return { ...row, contract };
}

function assertIsolatedCloud(cloud) {
  assert.equal(cloud.required, true, 'Acceptance uses a real signed offline entitlement');
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(cloud.apiBaseUrl).hostname), 'Only the isolated loopback cloud fixture is allowed');
}

function authorize(build, applicationDirectory = null) {
  const keysFile = build?.keysFile || process.env.BUSINESS_MANAGER_ACCEPTANCE_SOURCE_KEYS_FILE;
  assert(keysFile && fs.existsSync(keysFile), 'Supply the source build result (or its isolated keys file) to authorize the real schema-18 package');
  const keys = readJson(keysFile);
  assert.equal(keys.kind, 'audit26-isolated-signing-keys');
  assertIsolatedCloud(keys.cloud);
  if (applicationDirectory) {
    const bundled = readJson(path.join(applicationDirectory, 'resources', 'business-manager-release.json'));
    assertIsolatedCloud(bundled.cloud);
    assert.deepEqual(bundled.cloud.licenseSigningPublicJwk, keys.cloud.licenseSigningPublicJwk,
      'The offline authorization must use the old executable\'s actual isolated key');
  }
  const result = spawnSync(require('../vendor/test-runner/node_modules/electron'),
    [path.join(__dirname, 'fixtures', 'audit26-install-auth.cjs'), data, path.resolve(keysFile)],
    { env: environment(), windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
}

function checkDiskSpace() {
  const pointer = path.join(install, 'current.json');
  if (!fs.existsSync(pointer)) return;
  const size = directory => fs.readdirSync(directory, { withFileTypes: true }).reduce((sum, entry) => {
    const file = path.join(directory, entry.name);
    assert(!entry.isSymbolicLink());
    return sum + (entry.isDirectory() ? size(file) : fs.statSync(file).size);
  }, 0);
  const slot = readJson(pointer).slot, free = fs.statfsSync(root);
  const requiredMiB = Math.floor(size(slot) / 1048576) * 4 + Math.floor(size(data) / 1048576) * 3 + 1024;
  const availableMiB = Math.floor(free.bavail * free.bsize / 1048576);
  assert(availableMiB >= requiredMiB, `Installer disk guard requires ${requiredMiB} MiB; available ${availableMiB} MiB`);
}

async function installPackage(row, { expectedExit = 0, fresh = false } = {}) {
  await stopApplication();
  if (!fresh) {
    registeredVersion(readJson(path.join(install, 'current.json')).version);
    checkDiskSpace();
  }
  const installer = spawn(row.file, ['/S', '/currentuser', '/D=' + (fresh ? install : path.join(install, 'versions', row.version))],
    { cwd: project, windowsHide: true, stdio: 'ignore', env: environment() });
  assert.equal(await helpers.waitForProcessExit(installer, 120000), expectedExit, 'Installer ' + row.version);
  if (expectedExit) return;
  await helpers.waitFor(() => {
    const pointer = readJson(path.join(install, 'current.json'));
    if (pointer.version !== row.version) return false;
    if (fresh) return fs.existsSync(databasePath);
    const pending = readJson(path.join(install, 'pending-update.json'));
    return pending.state === 'committed' && pending.targetVersion === row.version;
  }, 90000);
  stopInstalled();
  const installedContract = normalizeDataContract(readJson(path.join(install, 'versions', row.version, 'resources', 'update-data-contract.json')));
  assert.deepEqual(installedContract, row.contract);
  assert.equal(installedLauncherProtocol(install), 3);
}

async function connect(pattern = /renderer\/index\.html/) {
  const end = Date.now() + 90000;
  let failure;
  while (Date.now() < end) {
    let connected;
    try {
      const info = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }).then(response => response.json());
      connected = await chromium.connectOverCDP(info.webSocketDebuggerUrl, { timeout: 5000 });
      const found = connected.contexts().flatMap(context => context.pages()).find(item => pattern.test(item.url()));
      if (found) {
        browser = connected;
        page = found;
        page.setDefaultTimeout(30000);
        page.on('pageerror', error => errors.push({ stage, message: error.message }));
        return;
      }
    } catch (error) { failure = error; }
    await connected?.close().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw failure || new Error('The installed application did not expose its expected window');
}

async function launch(version) {
  await stopApplication();
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const output = fs.openSync(path.join(root, `application-${version}.log`), 'a');
  application = spawn(path.join(install, 'versions', version, 'BusinessManager.exe'), [`--remote-debugging-port=${port}`, '--disable-gpu'],
    { cwd: install, env: environment(), windowsHide: true, stdio: ['ignore', output, output] });
  fs.closeSync(output);
  await connect();
}

async function login({ initialize = false } = {}) {
  await page.waitForFunction(() => Boolean(window.nativeDesktopAPI));
  const auth = await page.evaluate(() => nativeDesktopAPI.getAuthBootstrap());
  if (initialize) {
    assert.equal(auth.setupRequired, true, 'The source must create a clean ledger through the actual first-run flow');
    await page.evaluate(async credentials => {
      const result = await nativeDesktopAPI.setupInitialAdmin({ ...credentials,
        securityQuestion: 'Which isolated acceptance created this account?', securityAnswer: 'pricing installation acceptance' });
      if (!result.configured) throw Error('Initial administrator setup did not commit');
      if (result.recoveryDocumentToken && nativeDesktopAPI.releaseRecoveryDocument) await nativeDesktopAPI.releaseRecoveryDocument({ token: result.recoveryDocumentToken });
    }, { username, password });
    await page.reload();
  } else assert.equal(auth.setupRequired, false, 'The existing administrator must remain configured');
  await page.locator('#loginUsername').fill(username);
  await page.locator('#loginPassword').fill(password);
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  const cloud = await page.evaluate(() => nativeDesktopAPI.getCloudBootstrap());
  assert(cloud.required && cloud.active && cloud.authorization.state === 'active');
  const engine = await page.evaluate(() => nativeDesktopAPI.getDatabaseEngineStatus());
  assert.equal(engine.active, 'native', 'The installed native SQLite binary must load');
  return { licenseRequired: cloud.required, authorizationActive: cloud.active, engine: engine.active };
}

function readDatabase(expectedSchema) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const scalar = (handle, sql, params = {}, fallback = null) => {
      const statement = handle.prepare(sql);
      return Object.values((Object.keys(params).length ? statement.get(params) : statement.get()) || {})[0] ?? fallback;
    };
    const format = require('../src/store/money-format').assertRuntimeMoneyFormat(db, scalar, { dbPath: databasePath });
    assert.equal(format.schemaVersion, expectedSchema);
    assert.equal(format.amountFormatVersion, 2);
    assert.equal(format.integrationOnly, false, 'Activation must be real, without an integration fixture capability');
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const selected = [...new Set([...require('../src/store/table-inventory.json').filter(name => !name.startsWith('ai_') && name !== 'audit_log'),
      'admin_recovery', 'commission_return_state', 'commission_allocation_correction', 'daily_financial_summary',
      'customer_period_summary', 'sales_rep_period_summary', 'goods_period_summary', 'customer_arrears_summary',
      'customer_fund_operation', 'customer_fund_source', 'customer_fund_reservation', 'customer_fund_movement',
      'customer_receipt', 'customer_fund_order_application', 'customer_refund', 'customer_fund_opening',
      'customer_fund_recovery_offset', 'customer_fund_correction', 'customer_fund_merge_transfer', 'goods_currency_price',
      'order_pricing_operation', 'order_pricing_history'])].filter(name => names.has(name));
    return { format, generation: scalar(db, "SELECT value FROM app_meta WHERE key='ledger_generation'"),
      control: db.prepare('SELECT * FROM money_migration_control WHERE singleton=1').get(),
      sequences: db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(),
      tables: Object.fromEntries(selected.map(name => [name, {
        columns: db.prepare('PRAGMA table_info(' + quoted(name) + ')').all().map(column => column.name),
        rows: db.prepare('SELECT * FROM ' + quoted(name) + ' ORDER BY rowid').all()
      }])) };
  } finally { db.close(); }
}

function compareOriginal(before, after, label, { restored = false } = {}) {
  for (const [name, original] of Object.entries(before.tables)) {
    assert(after.tables[name], label + ': original table missing: ' + name);
    const columns = original.columns.filter(column => !(restored && name === 'business_no_counter' && column === 'updated_at'));
    const projectRow = row => Object.fromEntries(columns.map(column => [column, row[column]]));
    assert.deepEqual(after.tables[name].rows.map(projectRow), original.rows.map(projectRow), label + ': original fields changed in ' + name);
  }
  for (const sequence of before.sequences) {
    const next = after.sequences.find(row => row.name === sequence.name);
    assert(next && next.seq >= sequence.seq, label + ': sequence decreased for ' + sequence.name);
    if (before.tables[sequence.name]) assert.equal(next.seq, sequence.seq, label + ': occupied ids changed for ' + sequence.name);
  }
}

const tableEvidence = snapshot => Object.fromEntries(Object.entries(snapshot.tables).map(([name, value]) =>
  [name, { count: value.rows.length, sha256: digest(JSON.stringify(value)) }]));

async function exportBackup(expectedVersion) {
  const exported = await page.evaluate(() => nativeDesktopAPI.exportData({}));
  const file = path.resolve(exported.filePath || exported.path || exported);
  assert.equal(path.dirname(file), path.join(root, 'exports'));
  const backup = readJson(file);
  assert.equal(backup.schemaVersion, expectedVersion);
  assert.equal(backup.snapshot.version, expectedVersion === 9 ? 3 : 4);
  assert.equal(backup.amountFormatVersion, 2);
  return { file, backup };
}

async function createOldBusiness() {
  return page.evaluate(async () => {
    const action = async (action, payload) => {
      const current = await nativeDesktopAPI.bootstrapDatabase();
      return (await nativeDesktopAPI.mutateDatabase({ action, payload, meta: { baseRevision: current.__revision, moneyProtocolVersion: 2 } })).result;
    };
    await action('desktop-onboarding-start', { mode: 'new' });
    const current = await nativeDesktopAPI.bootstrapDatabase();
    const company = current.configs.find(row => row.code === 'company_name');
    const currency = current.configs.find(row => row.code === 'currency_code');
    await action('desktop-system-record-save', { ...company, entity: 'configs', value: 'Pricing Upgrade Acceptance' });
    if (currency.value !== 'NGN') await action('desktop-system-record-save', { ...currency, entity: 'configs', value: 'NGN' });
    const rule = await action('desktop-commission-preset-apply', { mode: 'product_monthly' });
    await action('desktop-commission-setup-confirm', { versionId: rule.versionId, confirmed: true });
    await action('desktop-onboarding-progress', { stepId: 'company', status: 'completed' });
    await action('desktop-onboarding-complete', { teachingSkipped: true });
    const category = await action('desktop-goods-category-save', { name: 'Original V2 goods' });
    await action('desktop-sales-rep-save', { name: 'Pricing Rep', baseSalary: '12300', commissionRate: 0.02 });
    const customer = await action('desktop-customer-save', { name: 'Pricing Buyer', salesRep: 'Pricing Rep', returnBalance: '0', commissionBalance: '0' });
    const a = await action('desktop-goods-save', { categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '30000', stock: 100, customerCommissionRate: 0.1 });
    const b = await action('desktop-goods-save', { categoryId: category.id, size: '10', color: 'NATURE', originalPrice: '20000', stock: 100, customerCommissionRate: 0.05 });
    const paid = (await action('desktop-order-create', { customer: 'Pricing Buyer', items: [{ goodsId: a.id, quantity: 3 }] })).order;
    await action('order-payment', { orderNo: paid.orderNo, cashAmount: '30000', collection: true });
    const unpaid = (await action('desktop-order-create', { customer: 'Pricing Buyer', items: [{ goodsId: a.id, quantity: 2 }, { goodsId: b.id, quantity: 2 }] })).order;
    await action('desktop-commission-adjustment-save', { customerId: customer.id, currencyCode: 'NGN', period: '2020-01', amount: '100', reason: 'Isolated original period evidence' });
    await action('desktop-commission-period-generate', { period: '2020-01' });
    return { a: a.id, b: b.id, customerId: customer.id, paidOrderNo: paid.orderNo, unpaidOrderNo: unpaid.orderNo };
  });
}

async function verifyOldReader(version, applicationDirectory = path.join(install, 'versions', version)) {
  const probe = path.join(root, 'old-reader-' + version), report = path.join(probe, 'report.json');
  fs.mkdirSync(probe);
  const file = path.join(probe, 'business-manager.sqlite');
  fs.copyFileSync(databasePath, file);
  const before = helpers.hash(file);
  const result = spawnSync(path.join(applicationDirectory, 'BusinessManager.exe'), ['--update-probe', probe, report],
    { cwd: install, env: environment({ BUSINESS_MANAGER_USER_DATA: probe }), windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 1, 'The actual schema-18 executable must reject the schema-19 ledger');
  const outcome = readJson(report);
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /金额|格式|结构|版本|账本/);
  assert.equal(helpers.hash(file), before, 'An old reader must not change the schema-19 image');
  return { version, exitCode: result.status, message: outcome.message, unchangedDatabase: true };
}

(async () => {
  const buildPath = process.env.BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT;
  assert(buildPath, 'Set BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT to the new isolated build result');
  const build = readJson(buildPath), compat = installerRow(build, 'v2-compat', 18), target = installerRow(build, 'v2', 19);
  const sourceBuildPath = process.env.BUSINESS_MANAGER_ACCEPTANCE_SOURCE_BUILD_RESULT;
  const sourceBuild = sourceBuildPath ? readJson(sourceBuildPath) : null;
  const sourceApp = process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP ? path.resolve(process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP) : null;
  assert(sourceApp || sourceBuild, 'Supply an actual schema-18 source application or old isolated build result');
  const asar = await import('../vendor/builder-runtime/node_modules/@electron/asar/lib/asar.js');
  let oldInstaller = null, sourceVersion;
  if (sourceApp) {
    assert.equal(normalizeDataContract(readJson(path.join(sourceApp, 'resources', 'update-data-contract.json'))).schemaVersion, 18);
    sourceVersion = JSON.parse(asar.extractFile(path.join(sourceApp, 'resources', 'app.asar'), 'package.json')).version;
    assert(/^\d+\.\d+\.\d+$/.test(sourceVersion));
  } else { oldInstaller = installerRow(sourceBuild, 'v2', 18); sourceVersion = oldInstaller.version; }
  assert.equal(new Set([sourceVersion, compat.version, target.version]).size, 3);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-money-install-pricing-'));
  install = path.join(root, '公司 app versions', 'BusinessManager');
  data = path.join(root, 'data');
  databasePath = path.join(data, 'business-manager.sqlite');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(root, 'exports'));
  const sourceReader = sourceApp || path.join(root, 'retained-source-reader');
  const lease = helpers.lockInstallerTests(), dashboardBefore = helpers.dashboardTaskSnapshot();
  try {
    helpers.clearRegistry();
    authorize(sourceBuild, sourceApp);
    if (sourceApp) {
      const slot = path.join(install, 'versions', sourceVersion);
      copyTree(sourceApp, slot, true);
      const sourceLauncher = fs.existsSync(path.join(sourceApp, 'launcher')) ? path.join(sourceApp, 'launcher') : path.resolve(sourceApp, '..', '..', 'launcher');
      copyTree(sourceLauncher, path.join(install, 'launcher'));
      const pointer = { layoutVersion: 1, version: sourceVersion, slot };
      fs.writeFileSync(path.join(install, 'current.json'), JSON.stringify(pointer));
      fs.writeFileSync(path.join(install, 'last-known-good.json'), JSON.stringify(pointer));
      fs.writeFileSync(path.join(install, 'active-install-path.txt'), slot);
      fs.writeFileSync(path.join(install, 'active-version.txt'), sourceVersion);
      registeredVersion(sourceVersion);
    } else await installPackage(oldInstaller, { fresh: true });
    assert.equal(installedLauncherSchemaVersion(install), 18, 'Start with the actual previous launcher capability');
    await launch(sourceVersion);
    const sourceRuntime = await login({ initialize: true });
    const fresh = readDatabase(18);
    assert.equal(fresh.control.source_origin, 'new-ledger');
    for (const name of ['sales_order', 'order_payment', 'customer', 'goods']) assert.equal(fresh.tables[name].rows.length, 0);
    const fixtures = await createOldBusiness();
    const sourceBackup = await exportBackup(9);
    fs.copyFileSync(sourceBackup.file, path.join(root, 'source-backup-v9.json'));
    await stopApplication();
    const original = readDatabase(18);
    assert(original.tables.admin_recovery.rows.length > 0 && original.tables.commission_rule_version.rows.length > 0);
    assert(original.tables.customer_commission_period.rows.length > 0 && original.tables.customer_commission_payable.rows.length > 0);
    assert.equal(original.tables.sales_order.rows.find(row => row.order_no === fixtures.paidOrderNo).order_amount, 9000000);
    assert.equal(original.tables.sales_order.rows.find(row => row.order_no === fixtures.paidOrderNo).paid_amount, 3000000);
    assert.equal(original.tables.sales_order.rows.find(row => row.order_no === fixtures.unpaidOrderNo).order_amount, 10000000);
    fs.writeFileSync(path.join(root, 'source-evidence.json'), JSON.stringify({ version: sourceVersion, sourceRuntime,
      contract: { schema: 18, backup: 9, snapshot: 3 }, sourceOrigin: original.control.source_origin,
      fixtureBypass: false, moneyBypass: false, tables: tableEvidence(original),
      asarSha256: helpers.hash(path.join(install, 'versions', sourceVersion, 'resources', 'app.asar')) }, null, 2));
    stagePassed('real-source-18', { sourceVersion });
    if (!sourceApp) copyTree(path.join(install, 'versions', sourceVersion), sourceReader);

    const originalHash = helpers.hash(databasePath);
    // The pricing transition has its own refusal branch (22). Code 21 is
    // reserved for the amount-format-1 bridge, exercised by the schema-17 test.
    await installPackage(target, { expectedExit: 22 });
    assert.equal(helpers.hash(databasePath), originalHash, 'Direct schema-19 install must leave the original database byte-for-byte unchanged');
    assert.equal(readJson(path.join(install, 'current.json')).version, sourceVersion);
    assert(!fs.existsSync(path.join(install, 'versions', target.version, 'BusinessManager.exe')));
    stagePassed('direct-19-refused');

    authorize(build);
    await installPackage(compat);
    assert.equal(installedLauncherSchemaVersion(install), 19);
    compareOriginal(original, readDatabase(18), 'Compatibility installation');
    await launch(compat.version);
    await login();
    const denied = await page.evaluate(async () => {
      try { await nativeDesktopAPI.moneyMigrationCreate(); return ''; }
      catch (error) { return error.message; }
    });
    assert.match(denied, /MONEY_TARGET_PROGRAM_REQUIRED|兼容过渡程序|先安装目标版本/);
    await exportBackup(9);
    await stopApplication();
    compareOriginal(original, readDatabase(18), 'Compatibility program read/write contract');
    stagePassed('compatibility-keeps-18', { version: compat.version, prematureMigrationDenied: true });

    await installPackage(target);
    compareOriginal(original, readDatabase(18), 'Target installation before explicit activation');
    await launch(target.version);
    await login();
    const task = await page.evaluate(async () => {
      const created = await nativeDesktopAPI.moneyMigrationCreate();
      if (created.sourceSchemaVersion !== 18 || created.targetSchemaVersion !== 19 || !created.canConvert || created.totalIssues !== 0) throw Error('Unexpected structure-only migration plan');
      return nativeDesktopAPI.moneyMigrationBuild({ taskId: created.taskId, taskRevision: created.taskRevision });
    });
    assert.equal(task.candidateReady, true);
    await page.evaluate(task => nativeDesktopAPI.moneyMigrationHandoff({ taskId: task.taskId, taskRevision: task.taskRevision }), task);
    await helpers.waitFor(() => application.exitCode !== null, 60000);
    application = null;
    await disconnect();
    await connect(/money-maintenance\.html/);
    await page.locator('#login input[name=username]').fill(username);
    await page.locator('#login input[name=password]').fill(password);
    await page.locator('#login button').click();
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await page.locator('#confirmed').check();
    await page.locator('#install').click();
    await page.waitForFunction(() => document.querySelector('#statusText')?.textContent.includes('候选库已经安装'));
    await page.screenshot({ path: path.join(root, 'structure-health-pending.png') });
    await page.locator('#confirmed').check();
    await page.locator('#activate').click();
    await page.waitForFunction(() => document.querySelector('#statusText')?.textContent.includes('新账本已启用'));
    const rollback = await page.evaluate(async () => {
      try { await moneyMaintenanceAPI.restore(); return ''; }
      catch (error) { return error.message; }
    });
    assert.match(rollback, /MONEY_ROLLBACK_NEW_WRITES|禁止恢复旧备份/);
    await page.screenshot({ path: path.join(root, 'structure-active.png') });
    await page.locator('#finish').click();
    await disconnect();
    await connect();
    const targetRuntime = await login();
    const activated = readDatabase(19);
    compareOriginal(original, activated, 'Activated schema-19 structure');
    assert.notEqual(activated.generation, original.generation);
    assert.equal(activated.control.task_id, task.taskId);
    const oldPreview = await page.evaluate(async backup => {
      const state = await nativeDesktopAPI.getAppState();
      return nativeDesktopAPI.previewImport({ ...backup, baseRevision: state.__revision });
    }, sourceBackup.backup);
    assert.equal(oldPreview.canCommit, true, 'Unmodified backup-9 remains a valid explicit restore input');
    stagePassed('activated-19', { version: target.version, oldFieldsPreserved: Object.keys(original.tables), oldBackupAccepted: true, rollbackDenied: true });

    const priced = await page.evaluate(async goods => {
      const payload = { customer: 'Pricing Buyer', items: [{ goodsId: goods.a, quantity: 2 }, { goodsId: goods.b, quantity: 2 }],
        pricing: { lines: [{ goodsId: goods.a, kind: 'unit-price', value: '25000' }], order: { kind: 'amount', value: '9000' } } };
      const preview = (await nativeDesktopAPI.queryDatabaseDetail({ module: 'orderPricingPreview', ...payload })).row;
      const current = await nativeDesktopAPI.bootstrapDatabase();
      return (await nativeDesktopAPI.mutateDatabase({ action: 'desktop-order-create',
        meta: { baseRevision: current.__revision, moneyProtocolVersion: 2 },
        payload: { ...payload, reason: 'Installed negotiated net price', operationId: crypto.randomUUID(),
          previewFingerprint: preview.previewFingerprint, expectedDatabaseRevision: preview.databaseRevision } })).result;
    }, fixtures);
    const withPricing = readDatabase(19), newOrder = withPricing.tables.sales_order.rows.find(row => row.order_no === priced.orderNo);
    assert(newOrder);
    assert.equal(newOrder.pricing_version, 2);
    assert.equal(newOrder.order_amount, 8100000);
    assert.equal(newOrder.paid_amount, 0);
    assert.equal(withPricing.tables.order_pricing_history.rows.length, 1);
    const newLines = withPricing.tables.sales_order_item.rows.filter(row => row.order_id === newOrder.id);
    assert.deepEqual(newLines.map(row => row.amount).sort((a, b) => a - b), [3600000, 4500000]);
    const output = await exportBackup(10);
    assert.equal(output.backup.snapshot.modules.business.tables.order_pricing_history.length, 1);
    fs.copyFileSync(output.file, path.join(root, 'priced-backup-v10.json'));
    const preview = await page.evaluate(async backup => {
      const current = await nativeDesktopAPI.getAppState();
      return nativeDesktopAPI.previewImport({ ...backup, baseRevision: current.__revision });
    }, output.backup);
    assert.equal(preview.canCommit, true);
    await page.evaluate(token => nativeDesktopAPI.commitImport({ previewToken: token }), preview.previewToken);
    await stopApplication();
    const restored = readDatabase(19);
    compareOriginal(withPricing, restored, 'Full priced backup round trip', { restored: true });
    assert.notEqual(restored.generation, withPricing.generation);
    stagePassed('priced-backup-10-roundtrip', { orderNo: priced.orderNo, netAmountMinor: 8100000 });

    await launch(target.version);
    await login();
    await stopApplication();
    compareOriginal(restored, readDatabase(19), 'Post-restore installed restart');
    const oldReaders = [await verifyOldReader(sourceVersion, sourceApp || sourceReader), await verifyOldReader(compat.version)];
    assert.deepEqual(errors, []);
    assert.deepEqual(helpers.dashboardTaskSnapshot(), dashboardBefore);
    const result = { passed: true, sourceVersion, compatVersion: compat.version, targetVersion: target.version,
      fixtureBypass: false, moneyBypass: false, sourceRuntime, targetRuntime, stages, oldReaders,
      sourceGeneration: original.generation, activatedGeneration: activated.generation, restoredGeneration: restored.generation,
      pricing: { orderNo: priced.orderNo, amountMinor: 8100000, backupVersion: 10, snapshotVersion: 4 },
      installers: { compatibility: compat.sha256, target: target.sha256 }, finalTables: tableEvidence(readDatabase(19)) };
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(result, null, 2));
    console.log('ORDER_PRICING_INSTALLED_UPGRADE_PASS', root);
  } catch (error) {
    await page?.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
    throw error;
  } finally {
    try { await stopApplication(); }
    finally {
      helpers.clearRegistry();
      try { assert.deepEqual(helpers.dashboardTaskSnapshot(), dashboardBefore); }
      finally { lease.close(); }
    }
  }
})().catch(async error => {
  console.error(error.stack || error);
  if (root) {
    await page?.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
    fs.writeFileSync(path.join(root, 'failure.json'), JSON.stringify({ passed: false, stage, message: error.message, stages, errors }, null, 2));
    console.error('Evidence:', root);
  }
  process.exitCode = 1;
});
