'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const vm = require('node:vm');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
const { uniqueTestDir, removeDir } = require('./test-paths');
const defaults = require('../src/shared/default-state');
const fixtures = require('../src/shared/seed-data');
const { businessStorageRoot, STABLE_DATA_DIR_NAME, DEVELOPMENT_DATA_DIR_NAME } = require('../src/shared/storage-paths');
const businessKeys = ['customers', 'salesReps', 'goodsCategories', 'goods', 'orders', 'returns', 'sampleRecords', 'inventoryMoves', 'financialAdjustments', 'goodsPriceHistory', 'stockHistory', 'devices'];
const demoNames = /Grace Beauty|Grace Hair|Natural Wave|Purple Lace|Front Desk Pad|李多鱼/;
const root = uniqueTestDir('test-pristine-ledger');
const originalLoad = Module._load;
const app = { isPackaged: true, getPath: () => process.env.BUSINESS_MANAGER_USER_DATA || process.env.APPDATA };
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function assertBlank(data, label) {
  for (const key of businessKeys) assert.equal(data[key]?.length ?? 0, 0, `${label}: ${key} must be empty`);
  assert.equal(demoNames.test(JSON.stringify(data)), false, `${label}: demonstration names must be absent`);
}
function functionSource(source, declaration, nextDeclaration) {
  const start = source.indexOf(declaration), end = source.indexOf(nextDeclaration, start + declaration.length);
  assert(start >= 0 && end > start, `Missing source boundary: ${declaration}`);
  return source.slice(start, end);
}
async function checkRendererPreview() {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const stored = new Map([['businessManagerPreview', JSON.stringify(fixtures)]]);
  const reads = [];
  const context = vm.createContext({
    window: {}, state: {}, clone: structuredClone, text: value => String(value ?? ''),
    localStorage: { getItem(key) { reads.push(key); return stored.get(key) || null; }, setItem(key, value) { stored.set(key, value); } },
    SYSTEM_CONFIG_DEFINITIONS: defaults.configs, DEFAULT_WIG_COLORS: defaults.dictionaries[0].items.map(item => item.name),
    DEFAULT_CUSTOMER_COMMISSION_RATE: 0.05, DEFAULT_SALES_COMMISSION_RATE: 0.003,
    resetDialogGoodsLoadState() {}, normalizeData() {}, loadOpenTabs() {},
    migrateDesktopUserPasswords: async () => false, onboardingSandboxActive: () => false,
    FULL_STATE_PERSIST_ACTIONS: new Set()
  });
  vm.runInContext(functionSource(source, 'const PREVIEW_STORAGE_KEY =', '\nfunction emptyRuntimeState()'), context);
  vm.runInContext(functionSource(source, 'async function load(options = {})', '\nasync function ensureFullAppStateLoaded()'), context);
  vm.runInContext(functionSource(source, 'async function persist(action = "")', '\nfunction mergeBootstrapData('), context);
  await context.load();
  assertBlank(context.state.data, 'fresh browser preview');
  assert.equal(reads.includes('businessManagerPreview'), false, 'Old preview storage must not be read');
  assert.equal(stored.get('businessManagerPreview'), JSON.stringify(fixtures), 'Old preview data must remain untouched');
  context.state.data.customers.push({ id: 77, name: '本次预览资料' });
  await context.persist('desktop-customer-save');
  await context.load();
  assert.equal(context.state.data.customers[0].name, '本次预览资料', 'Current preview changes must survive refresh');
}
function checkJsonFallback() {
  const file = path.join(root, 'json-fallback', 'business-manager.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const source = fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8');
  const context = vm.createContext({ fs, process, getJsonStorePath: () => file,
    freshState: () => structuredClone(defaults), freshSeed: () => structuredClone(fixtures),
    atomicWriteFileSync: (...args) => fs.writeFileSync(...args) });
  vm.runInContext(functionSource(source, 'function loadJsonState(forceSeed = false)', '\nfunction dbScalar('), context);
  assertBlank(context.loadJsonState(), 'emergency JSON initialization');
  fs.writeFileSync(file, '{broken-json', 'utf8');
  assert.throws(() => context.loadJsonState(), error => error.code === 'JSON_LOAD_FAILED');
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken-json', 'A corrupt existing file must not be replaced with fixtures');
}
(async () => {
  fs.mkdirSync(root, { recursive: true });
  process.env.APPDATA = path.join(root, 'appdata');
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? '0' : '1';
  for (const key of ['BUSINESS_MANAGER_ALLOW_TEST_FIXTURES', 'BUSINESS_MANAGER_NEW_LEDGER_V2', 'BUSINESS_MANAGER_V2_RUNTIME_TEST', 'BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK']) delete process.env[key];
  assertBlank(defaults, 'production template');
  assert.equal(defaults.users[0].nickname, '管理员');
  for (const code of ['company_name', 'company_phone']) assert.equal(defaults.configs.find(row => row.code === code).value, '');
  const environment = { APPDATA: process.env.APPDATA };
  assert.equal(businessStorageRoot({ isPackaged: true }, environment), path.join(environment.APPDATA, STABLE_DATA_DIR_NAME));
  assert.equal(businessStorageRoot({ isPackaged: false }, environment), path.join(environment.APPDATA, DEVELOPMENT_DATA_DIR_NAME));
  const explicit = path.join(root, 'explicit');
  for (const isPackaged of [true, false]) assert.equal(businessStorageRoot({ isPackaged }, { ...environment, BUSINESS_MANAGER_USER_DATA: explicit }), explicit);
  await checkRendererPreview();
  checkJsonFallback();
  Module._load = function(name, ...args) { return name === 'electron' ? { app } : originalLoad.call(this, name, ...args); };
  app.isPackaged = false; // Use the source data contract without fabricating release resources.
  const store = require('../src/store');
  app.isPackaged = true;
  const oldRoot = path.join(environment.APPDATA, STABLE_DATA_DIR_NAME);
  process.env.BUSINESS_MANAGER_USER_DATA = oldRoot;
  const old = await store.loadState(true); // Only an explicit fixture request may seed business records.
  assert.equal(old.customers[0].name, 'Grace Beauty');
  const oldJson = path.join(oldRoot, 'business-manager.json');
  fs.writeFileSync(oldJson, JSON.stringify(fixtures), 'utf8');
  const oldFile = store.getSqliteStorePath(), oldHashes = [digest(oldFile), digest(oldJson)];
  delete process.env.BUSINESS_MANAGER_USER_DATA;
  app.isPackaged = false;
  assertBlank(await store.loadState(), 'default development ledger beside an old production ledger');
  assert.equal(store.getSqliteStorePath(), path.join(environment.APPDATA, DEVELOPMENT_DATA_DIR_NAME, 'business-manager.sqlite'));
  assert.deepEqual([digest(oldFile), digest(oldJson)], oldHashes, 'Opening a separate ledger must not touch older databases or JSON');
  app.isPackaged = true;
  process.env.BUSINESS_MANAGER_USER_DATA = path.join(root, 'fresh-production');
  assertBlank(await store.loadState(), 'first production launch');
  await store.mutateActionInDatabase('desktop-onboarding-start', { mode: 'new', actor: 'admin' });
  assertBlank(await store.loadState(), 'new selection and restart');
  const counts = await store.relationalTableCounts();
  for (const [key, table] of require('../src/store/relational-array-sources')) {
    if (businessKeys.includes(key)) assert.equal(counts[table], 0, `Authoritative ${table} must be empty`);
  }
  const backup = await store.queryBusinessBackupSnapshot();
  assertBlank(backup.snapshot.data, 'new ledger backup');
  assert.equal(demoNames.test(JSON.stringify(backup)), false, 'Backup tables and snapshots must contain no demonstration names');
  assert.equal((await store.databaseHealthCheck()).ok, true);
  await store.mutateActionInDatabase('desktop-sales-rep-save', { name: '李多鱼', baseSalary: '0', commissionRate: 0, actor: 'admin' });
  await store.mutateActionInDatabase('desktop-customer-save', { name: 'Grace Beauty', salesRep: '李多鱼', returnBalance: '0', commissionBalance: '0', actor: 'admin' });
  const before = await store.loadState();
  await assert.rejects(store.mutateActionInDatabase('desktop-onboarding-start', { mode: 'new', actor: 'admin' }), error => error.code === 'ONBOARDING_DATA_NOT_PRISTINE');
  const after = await store.loadState();
  assert.deepEqual(after.customers, before.customers, 'A real customer with a sample name must not be deleted');
  assert.deepEqual(after.auditLog, before.auditLog, 'Rejected new selection must roll back all audit writes');
  process.env.BUSINESS_MANAGER_USER_DATA = path.join(root, 'legacy-json');
  fs.mkdirSync(process.env.BUSINESS_MANAGER_USER_DATA, { recursive: true });
  const legacy = structuredClone(fixtures);
  legacy.configs.find(row => row.code === 'company_name').value = '已有公司的真实资料';
  const legacyFile = path.join(process.env.BUSINESS_MANAGER_USER_DATA, 'business-manager.json');
  fs.writeFileSync(legacyFile, JSON.stringify(legacy), 'utf8');
  const legacyHash = digest(legacyFile), loadedLegacy = await store.loadState();
  assert.equal(loadedLegacy.customers[0].name, 'Grace Beauty', 'An existing local legacy ledger must remain readable');
  assert.equal(loadedLegacy.configs.find(row => row.code === 'company_name').value, '已有公司的真实资料');
  assert.equal(digest(legacyFile), legacyHash, 'Existing local JSON must remain unchanged');
  process.env.BUSINESS_MANAGER_USER_DATA = path.join(root, 'interrupted-initialization');
  fs.mkdirSync(process.env.BUSINESS_MANAGER_USER_DATA, { recursive: true });
  fs.writeFileSync(path.join(process.env.BUSINESS_MANAGER_USER_DATA, '.money-new-ledger.json'), JSON.stringify({ kind: 'new-v2' }));
  assertBlank(await store.loadState(), 'resumed new ledger initialization');
  assert.equal(fs.existsSync(path.join(process.env.BUSINESS_MANAGER_USER_DATA, '.money-new-ledger.json')), false);
  process.env.BUSINESS_MANAGER_USER_DATA = path.join(root, 'invalid-existing-database');
  fs.mkdirSync(process.env.BUSINESS_MANAGER_USER_DATA, { recursive: true });
  fs.writeFileSync(store.getSqliteStorePath(), Buffer.alloc(0));
  await assert.rejects(store.loadState(), error => error.code === 'DATABASE_MAINTENANCE_RECOVERY_REQUIRED');
  assert.equal(fs.statSync(store.getSqliteStorePath()).size, 0, 'An invalid existing database must never be overwritten');
  removeDir(root);
  console.log('PRISTINE_LEDGER_PASS', native ? 'native' : 'sqljs');
})().catch(error => { console.error(error.stack, '\nEvidence preserved:', root); process.exitCode = 1; })
  .finally(() => { Module._load = originalLoad; });
