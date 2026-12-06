const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { spawnSync } = require("child_process");
const { uniqueTestDir, removeDir } = require("./test-paths");
const vm = require('node:vm');

const cwd = path.resolve(__dirname, "..");
const testRoot = process.env.BUSINESS_MANAGER_BACKUP_SAFETY_ROOT || uniqueTestDir("test-startup-backup-safety");
const dataRoot = path.join(testRoot, "data");

function installElectronStub() {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => dataRoot } };
    return originalLoad.call(this, request, parent, isMain);
  };
}

function sqlJsRuntime() {
  const moduleRoot = path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js");
  const initSqlJs = require(moduleRoot);
  return initSqlJs({ locateFile: (file) => path.join(moduleRoot, "dist", file) });
}

async function schemaVersion(filePath) {
  const SQL = await sqlJsRuntime();
  const db = new SQL.Database(fs.readFileSync(filePath));
  try {
    const result = db.exec("SELECT COALESCE(MAX(version), 0) FROM schema_migrations");
    return Number(result?.[0]?.values?.[0]?.[0] || 0);
  } finally {
    db.close();
  }
}

async function downgradeSchemaMarker(filePath) {
  const SQL = await sqlJsRuntime();
  const db = new SQL.Database(fs.readFileSync(filePath));
  try {
    db.run("DELETE FROM schema_migrations");
    fs.writeFileSync(filePath, Buffer.from(db.export()));
  } finally {
    db.close();
  }
}

async function runMigrationChild() {
  process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";
  installElectronStub();
  const { loadState } = require("../src/store");
  await loadState(false);
  process.stdout.write("MIGRATION_CHILD_PASS\n");
}

async function main() {
  if (process.argv.includes("--migration-child")) return runMigrationChild();
  removeDir(testRoot);
  fs.mkdirSync(dataRoot, { recursive: true });
  process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";
  installElectronStub();
  const seed = require("../src/shared/seed-data");
  const { saveState, getSqliteStorePath, createAutomaticDatabaseBackup, queryDatabaseList } = require("../src/store");

  await saveState(structuredClone(seed));
  const databasePath = getSqliteStorePath();
  await downgradeSchemaMarker(databasePath);
  assert.equal(await schemaVersion(databasePath), 0, "The migration fixture should start below the current schema version.");

  const child = spawnSync(process.execPath, [__filename, "--migration-child"], {
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_BACKUP_SAFETY_ROOT: testRoot,
      BUSINESS_MANAGER_USER_DATA: dataRoot,
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: "1"
    },
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true
  });
  assert.equal(child.status, 0, `Schema migration child failed: ${child.stderr || child.stdout}`);
  assert.match(child.stdout, /MIGRATION_CHILD_PASS/, "Schema migration child did not finish.");

  const migrationDirectory = path.join(dataRoot, "backups", "pre-migration");
  const migrationBackups = fs.readdirSync(migrationDirectory)
    .filter((name) => /^business-manager-pre-migration-.*\.sqlite$/i.test(name));
  assert.equal(migrationBackups.length, 1, "Schema migration should create exactly one pre-migration backup for this run.");
  assert.equal(await schemaVersion(path.join(migrationDirectory, migrationBackups[0])), 0, "The pre-migration backup must preserve the original schema marker.");
  assert((await schemaVersion(databasePath)) >= 7, "The active database should migrate after the original backup is secured.");
  const SQL = await sqlJsRuntime();
  const originalRun = SQL.Database.prototype.run;
  let migrations = 0, runCalls = 0;
  SQL.Database.prototype.run = function(sql, ...args) {
    runCalls += 1;
    if (String(sql).includes("SAVEPOINT schema_v4_migration")) migrations += 1;
    return originalRun.call(this, sql, ...args);
  };
  try { for (let attempt=0; attempt<3; attempt++) await queryDatabaseList({module:"goodsManage",page:1,pageSize:10}); }
  finally { SQL.Database.prototype.run = originalRun; }
  assert(runCalls>0, "The observer must see actual SQLite work.");
  assert.equal(migrations,0,"Repeated hot queries must not re-run schema migrations.");
  assert.equal(fs.readdirSync(migrationDirectory).filter(name=>name.endsWith(".sqlite")).length,1);

  const automaticPath = path.join(dataRoot, "backups", "automatic");
  removeDir(automaticPath);
  fs.mkdirSync(path.dirname(automaticPath), { recursive: true });
  fs.writeFileSync(automaticPath, "not-a-directory", "utf8");
  await assert.rejects(
    () => createAutomaticDatabaseBackup("failure-fixture", { force: true }),
    /not a directory|ENOTDIR|EEXIST/i,
    "The fixture should reproduce an unusable automatic backup directory."
  );

  const mainSource = fs.readFileSync(path.join(cwd, "src", "main.js"), "utf8");
  const startupBegin = mainSource.indexOf('app.whenReady().then(async () => {');
  assert(startupBegin >= 0, 'Actual application startup entry must be present');
  const loadIndex = mainSource.indexOf("currentState = await loadState();", startupBegin);
  const backupIndex = mainSource.indexOf("lifecycle.setTimeout(() => runBackgroundAutomaticBackup('startup')", loadIndex);
  const normalizeIndex = mainSource.indexOf("currentState = normalizeStateForPersist(currentState);", loadIndex);
  const startupEnd = mainSource.indexOf('  cloudService = createCloudService(', normalizeIndex);
  assert(loadIndex >= 0 && backupIndex > loadIndex && normalizeIndex > backupIndex && startupEnd > normalizeIndex,
    'Ordinary startup schedules the background backup after loading runtime metadata');
  const startup = mainSource.slice(loadIndex, startupEnd), trace = [], scheduled = [], failures = [];
  let rejectBackup;
  const pendingBackup = new Promise((_resolve, reject) => { rejectBackup = reject; });
  const context = vm.createContext({
    loadState: async () => { trace.push('runtime-load'); return { __runtimeOnly: true, __counts: { orders: 100000 },
      users: [{ id: 1, password: 'test-only-hash' }], settings: {}, orders: [], goods: [], customers: [] }; },
    clone: value => structuredClone(value),
    lifecycle: { setTimeout(callback, delay, name) { scheduled.push({ callback, delay, name }); trace.push('backup-scheduled'); } },
    runBackgroundAutomaticBackup(reason) { assert.equal(reason, 'startup'); trace.push('backup-started'); return pendingBackup; },
    recordOperationalFailure(domain, operation, error) { failures.push({ domain, operation, message: error.message }); },
    normalizeStateForPersist(value) { assert.equal(value.__runtimeOnly, true); assert.deepEqual(value.orders, []); trace.push('runtime-normalized'); return value; },
    applyMobileDefaults() {}, normalizeInitialAdminSetupState: async () => {},
    persistStartupSecurityInDatabase: async (before, after) => { assert.deepEqual(before, after); trace.push('security-persisted'); }
  });
  const completeStartup = async source => {
    let timeout;
    try {
      await Promise.race([vm.runInContext('(async () => {' + source + '})()', context), new Promise((_resolve, reject) => {
        timeout = setTimeout(() => reject(Object.assign(new Error('Ordinary startup awaited the pending full backup'), { code: 'STARTUP_BACKUP_BLOCKED' })), 100);
      })]);
    } finally { clearTimeout(timeout); }
  };
  await completeStartup(startup);
  assert.deepEqual(trace, ['runtime-load', 'backup-scheduled', 'runtime-normalized', 'security-persisted']);
  assert.equal(scheduled.length, 1); assert.equal(scheduled[0].delay, 1000);
  assert.equal(scheduled[0].name, 'startup-automatic-backup');
  assert(!startup.includes('await saveState('), 'Ordinary startup cannot add a normal full-state business write');
  const backupWork = scheduled[0].callback(); rejectBackup(new Error('controlled backup failure')); await backupWork;
  assert.deepEqual(failures, [{ domain: 'database', operation: 'startup-backup', message: 'controlled backup failure' }],
    'Background backup failure is recorded without rejecting completed ordinary startup');
  context.runBackgroundAutomaticBackup = () => new Promise(() => {});
  const blockingCounterexample = startup.replace('currentState = normalizeStateForPersist(currentState);',
    "await runBackgroundAutomaticBackup('startup');\ncurrentState = normalizeStateForPersist(currentState);");
  assert.notEqual(blockingCounterexample, startup, 'The deliberate blocking counterexample must reach the actual startup fragment');
  await assert.rejects(() => completeStartup(blockingCounterexample), error => error.code === 'STARTUP_BACKUP_BLOCKED',
    'The timing control must detect a synchronous full backup instead of exiting without finishing its assertions');

  const storeSource = fs.readFileSync(path.join(cwd, "src", "store.js"), "utf8");
  assert(storeSource.includes("await sqlite.db.backup(backupPath)"), "Automatic backup should use the native SQLite online backup API.");
  assert(!storeSource.includes('sqlite.db.run("PRAGMA wal_checkpoint(FULL)")') && !storeSource.includes('sqlite.db.run("VACUUM INTO $backupPath"'), "Automatic backup must not block the main process with FULL checkpoint or VACUUM INTO.");
  const schemaVersionStart = storeSource.indexOf("function schemaVersionFromOpenDb(db)");
  const schemaVersionEnd = storeSource.indexOf("function migrationBackupFiles", schemaVersionStart);
  const schemaVersionSource = storeSource.slice(schemaVersionStart, schemaVersionEnd);
  assert(schemaVersionStart >= 0 && schemaVersionEnd > schemaVersionStart, "Schema-version inspection helper must remain present.");
  assert(!schemaVersionSource.includes("catch"), "Schema-version inspection errors must not be mistaken for legacy schema version zero.");
  assert(storeSource.includes('migrationProbe.pragma?.("busy_timeout = 5000")'), "The native migration probe must tolerate transient SQLite lock contention.");

  console.log("STARTUP_BACKUP_SAFETY_TEST_PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  if (!process.argv.includes("--migration-child")) removeDir(testRoot);
});
