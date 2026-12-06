'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');

const repository = path.resolve(__dirname, '..');
const engine = process.argv.find(value => value.startsWith('--engine='))?.slice(9) || 'sqljs';
assert(['sqljs', 'builtin', 'native'].includes(engine), 'Unknown SQLite test engine');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const sourceArgument = process.argv.find(value => value.startsWith('--source='));
const sourceFile = sourceArgument ? path.resolve(sourceArgument.slice(9)) : path.join(repository, 'src/store.js');
const sourceBytes = fs.readFileSync(sourceFile);
const sourceHash = hash(sourceBytes);

if (!process.argv.includes('--child')) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-schema-fk-'));
  const executable = engine === 'native'
    ? require(path.join(repository, 'vendor/test-runner/node_modules/electron'))
    : process.execPath;
  const environment = {
    ...process.env,
    BUSINESS_MANAGER_SCHEMA_TEST_ROOT: root,
    BUSINESS_MANAGER_USER_DATA: root,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1',
    BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: engine === 'sqljs' ? '1' : '0'
  };
  for (const key of ['BUSINESS_MANAGER_RELEASE_CONFIG', 'BUSINESS_MANAGER_UPDATE_ROOT',
    'BUSINESS_MANAGER_NEW_LEDGER_V2', 'BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK']) delete environment[key];
  if (engine === 'native') environment.ELECTRON_RUN_AS_NODE = '1';
  else delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawnSync(executable, [__filename, '--child', '--engine=' + engine, '--source=' + sourceFile], {
    cwd: repository, env: environment, encoding: 'utf8', windowsHide: true, timeout: 90000
  });
  fs.writeFileSync(path.join(root, 'child.log'), (child.stdout || '') + (child.stderr || ''), { flag: 'wx' });
  const reportFile = path.join(root, 'report.json');
  let report;
  if (fs.existsSync(reportFile)) report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const sourceStable = hash(fs.readFileSync(sourceFile)) === sourceHash;
  if (child.status !== 0 || !report || report.passed !== true || !sourceStable) {
    console.error(child.stdout || '', child.stderr || '', child.error?.message || '');
    console.error(JSON.stringify({ engine, root, exitCode: child.status, sourceStable, report: report || null }));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ engine, root, checks: report.checks.length, sourceHash, sourceStable, passed: true }));
    console.log('SCHEMA_FOREIGN_KEY_REPAIR_TEST_PASS');
  }
} else {
  const root = fs.realpathSync(process.env.BUSINESS_MANAGER_SCHEMA_TEST_ROOT);
  const relative = path.relative(fs.realpathSync(os.tmpdir()), root);
  assert(relative.startsWith('business-manager-schema-fk-') && !relative.startsWith('..') && !path.isAbsolute(relative));
  const currentStore = path.join(repository, 'src/store.js');
  const originalLoad = Module._load;
  let compiledStore;
  Module._load = function (name, parent, isMain) {
    if (name === 'electron') return { app: {
      getPath: () => root, getAppPath: () => repository, getVersion: () => '0.1.58', isPackaged: false
    } };
    const resolved = Module._resolveFilename(name, parent, isMain);
    if (engine === 'builtin' && resolved === path.join(repository, 'src/store/sqlite-driver.js')) {
      return { getNativeDatabase: () => originalLoad.call(this,
        path.join(repository, 'src/store/maintenance-sqlite.js'), parent, false).MaintenanceSqlite,
      nativeDriverStatus: () => ({ fallbackReason: '' }) };
    }
    if (resolved !== currentStore) return originalLoad.call(this, name, parent, isMain);
    if (!compiledStore) {
      const value = new Module(currentStore, parent);
      value.filename = currentStore;
      value.paths = Module._nodeModulePaths(path.dirname(currentStore));
      // Expose existing functions only to this supervised process. The tested
      // migration and its callers are the actual file, without substitute logic.
      value._compile(sourceBytes.toString('utf8') +
        '\nmodule.exports.__schemaTest = { ensureStoreSchema, wrapNativeSqliteDatabase, sqlRows, dbScalar };\n', currentStore);
      compiledStore = value;
    }
    return compiledStore.exports;
  };
  const report = { engine, sourceHash, root, checks: [], passed: false, gui: false, largeDatabase: false };
  const watchdog = setTimeout(() => {
    report.error = 'Independent schema test watchdog expired';
    fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
    process.exit(1);
  }, 80000);
  (async () => {
    const SQL = await require(path.join(repository, 'vendor/sqljs/node_modules/sql.js'))();
    let store = require(currentStore);
    const check = async (name, operation) => {
      await operation();
      report.checks.push({ name, passed: true });
    };
    const reloadStore = () => { compiledStore = null; store = require(currentStore); };
    const file = store.getSqliteStorePath();
    const sqlRows = (db, sql, parameters = {}) => {
      const statement = db.prepare(sql);
      try {
        statement.bind(parameters);
        const rows = [];
        while (statement.step()) rows.push(statement.getAsObject());
        return rows;
      } finally { statement.free(); }
    };
    const image = operation => {
      const db = new SQL.Database(new Uint8Array(fs.readFileSync(file)));
      try { return operation(db); } finally { db.close(); }
    };
    const ignoredMetadata = new Set(['app_meta', 'app_state', 'schema_migrations', 'dashboard_revision',
      'cloud_dashboard_outbox', 'app_onboarding', 'app_onboarding_step']);
    const snapshot = (db, rows, includeMetadata = false) => {
      const tables = rows(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .map(row => row.name).filter(name => includeMetadata || !ignoredMetadata.has(name));
      return Object.fromEntries(tables.map(table => [table, rows(db, 'SELECT * FROM "' + table.replaceAll('"', '""') + '"')
        .map(row => JSON.stringify(Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])))).sort()]));
    };
    const assertParity = (before, after, label) => {
      const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
      const changed = names.filter(name => hash(JSON.stringify(before[name] || [])) !== hash(JSON.stringify(after[name] || [])));
      if (changed.length) {
        fs.writeFileSync(path.join(root, 'parity-failure-' + crypto.randomUUID() + '.json'),
          JSON.stringify({ label, changed, before, after }, null, 2), { flag: 'wx' });
      }
      assert.deepEqual(changed, [], label + ': changed tables');
    };
    const removeForeignKey = (db, table, parent, query = sqlRows) => {
      const sql = query(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name=$name", { $name: table })[0].sql;
      const stripped = sql.replace(new RegExp(',\\s*FOREIGN KEY \\([^)]*\\) REFERENCES ' + parent + '\\(id\\) ON DELETE SET NULL', 'i'), '');
      assert.notEqual(stripped, sql, 'Fixture must actually remove the expected foreign key');
      db.run('ALTER TABLE ' + table + ' RENAME TO fixture_old_' + table);
      db.run(stripped);
      const columns = query(db, 'PRAGMA table_info(' + table + ')').map(row => row.name).join(',');
      db.run('INSERT INTO ' + table + '(' + columns + ') SELECT ' + columns + ' FROM fixture_old_' + table);
      db.run('DROP TABLE fixture_old_' + table);
    };
    await store.loadState(true);
    const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
    await action('desktop-onboarding-start', { mode: 'new' });
    const preset = await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply', { mode: 'disabled', actor: 'admin' });
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', { versionId: preset.versionId, confirmed: true, actor: 'admin' });
    await action('desktop-sales-rep-save', { name: 'Schema representative', baseSalary: 12000, commissionRate: 0.05 });
    await action('desktop-customer-save', { name: 'Schema customer', salesRep: 'Schema representative', returnBalance: 0, commissionBalance: 0 });
    const category = await action('desktop-goods-category-save', { name: 'Schema category' });
    const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Schema goods', size: '8', color: 'NATURE',
      originalPrice: 1000, stock: 100, customerCommissionRate: 0.1 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Schema customer',
      items: [{ goodsId: goods.id, quantity: 3 }], actor: 'admin', actorId: 1 })).order;
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: 1000, collection: true, actor: 'admin', actorId: 1 });
    const baseline = fs.readFileSync(file);
    const workingDatabase = async operation => {
      const workingFile = path.join(root, 'working-' + crypto.randomUUID() + '.sqlite');
      fs.writeFileSync(workingFile, baseline, { flag: 'wx' });
      let db, native;
      if (engine === 'sqljs') db = new SQL.Database(new Uint8Array(baseline));
      else {
        const Native = engine === 'native' ? require(path.join(repository, 'vendor/native-sqlite/node_modules/better-sqlite3'))
          : require(path.join(repository, 'src/store/maintenance-sqlite.js')).MaintenanceSqlite;
        native = new Native(workingFile);
        db = store.__schemaTest.wrapNativeSqliteDatabase(native);
      }
      try { await operation(db, store.__schemaTest.sqlRows, store.__schemaTest.dbScalar); }
      finally { db.close(); }
    };
    for (const childRepair of [false, true]) await check(childRepair ? 'parent-and-child-rebuild-preserve-deleted-sequence' : 'mixed-parent-rebuild-preserves-existing-child-link', async () => {
      fs.writeFileSync(file, baseline);
      const before = image(db => {
        db.run('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON');
        removeForeignKey(db, 'goods', 'goods_category');
        if (childRepair) removeForeignKey(db, 'sales_order_item', 'goods');
        db.run("UPDATE sqlite_sequence SET seq=500 WHERE name='sales_order_item'");
        db.run('UPDATE business_no_counter SET max_no=MAX(max_no,991)');
        assert.equal(sqlRows(db, 'SELECT goods_id FROM sales_order_item WHERE order_no=$no', { $no: order.orderNo })[0].goods_id, goods.id);
        const result = snapshot(db, sqlRows);
        fs.writeFileSync(file, Buffer.from(db.export()));
        return result;
      });
      reloadStore();
      await store.loadState();
      image(db => {
        assertParity(before, snapshot(db, sqlRows), 'Schema repair must preserve every business field and snapshot');
        assert.equal(sqlRows(db, 'SELECT goods_id FROM sales_order_item WHERE order_no=$no', { $no: order.orderNo })[0].goods_id, goods.id);
        assert.equal(sqlRows(db, 'PRAGMA foreign_key_check').length, 0);
        assert.equal(sqlRows(db, "SELECT seq FROM sqlite_sequence WHERE name='sales_order_item'")[0].seq, 500);
        assert(sqlRows(db, 'SELECT max_no FROM business_no_counter').every(row => row.max_no >= 991));
      });
      if (childRepair) {
        await store.mutateDesktopOrderCreateInDatabase({ customer: 'Schema customer',
          items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin', actorId: 1 });
        image(db => assert.equal(sqlRows(db, "SELECT seq FROM sqlite_sequence WHERE name='sales_order_item'")[0].seq, 501));
      }
    });
    await check('active-caller-transaction-is-not-rolled-back', () => workingDatabase(async (db, rows, scalar) => {
      db.run('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      db.run("UPDATE goods SET name='caller transaction sentinel'");
      assert.throws(() => store.__schemaTest.ensureStoreSchema(db), error =>
        error.code === 'SCHEMA_MIGRATION_FAILED' && error.originalCode === 'SCHEMA_FK_MIGRATION_ACTIVE_TRANSACTION');
      assert.equal(rows(db, 'SELECT name FROM goods WHERE id=$id', { $id: goods.id })[0].name, 'caller transaction sentinel');
      assert.equal(Number(scalar(db, 'PRAGMA foreign_keys')), 1);
      db.run('ROLLBACK');
    }));
    for (const cleanupFault of [false, true]) await check(cleanupFault ? 'rollback-cleanup-preserves-primary-failure' : 'schema-failure-rolls-back-tables-and-rows', () => workingDatabase(async (db, rows, scalar) => {
      db.run('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON');
      removeForeignKey(db, 'goods', 'goods_category', rows);
      db.run('PRAGMA foreign_keys=ON; PRAGMA legacy_alter_table=OFF');
      const before = snapshot(db, rows, true);
      const schemaBefore = rows(db, 'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name');
      const run = db.run.bind(db);
      let injected = false, rollbackInjected = false, failure;
      db.run = (sql, parameters) => {
        if (/DROP TABLE goods__schema_v7/.test(sql)) {
          run(sql, parameters); injected = true;
          throw Object.assign(new Error('SCHEMA_PRIMARY_FAULT'), { code: 'SCHEMA_PRIMARY_FAULT' });
        }
        if (cleanupFault && /ROLLBACK TO SAVEPOINT schema_v4_migration/.test(sql)) {
          run(sql, parameters); rollbackInjected = true;
          throw new Error('SCHEMA_SECONDARY_ROLLBACK_FAULT');
        }
        return run(sql, parameters);
      };
      try { store.__schemaTest.ensureStoreSchema(db); } catch (error) { failure = error; }
      finally { db.run = run; }
      assert(injected, 'Fault must occur after the actual parent table drop');
      assert.equal(failure?.code, 'SCHEMA_MIGRATION_FAILED');
      assert.equal(failure.cause?.code || failure.originalCode, 'SCHEMA_PRIMARY_FAULT');
      if (cleanupFault) {
        assert(rollbackInjected);
        assert.match(failure.schemaRollbackError || '', /SCHEMA_SECONDARY_ROLLBACK_FAULT/);
        db.run('ROLLBACK');
      } else {
        assert.equal(Number(scalar(db, 'PRAGMA foreign_keys')), 1);
        assert.equal(Number(scalar(db, 'PRAGMA legacy_alter_table')), 0);
      }
      assertParity(before, snapshot(db, rows, true), 'Failed schema repair rollback');
      assert.equal(hash(JSON.stringify(rows(db, 'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name'))), hash(JSON.stringify(schemaBefore)));
    }));
    await check('original-connection-pragmas-are-restored', () => workingDatabase(async (db, rows, scalar) => {
      db.run('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON');
      removeForeignKey(db, 'goods', 'goods_category', rows);
      const before = snapshot(db, rows);
      store.__schemaTest.ensureStoreSchema(db);
      assert.equal(Number(scalar(db, 'PRAGMA foreign_keys')), 0);
      assert.equal(Number(scalar(db, 'PRAGMA legacy_alter_table')), 1);
      assert.equal(rows(db, 'PRAGMA foreign_key_check').length, 0);
      assertParity(before, snapshot(db, rows), 'Original pragma repair');
    }));
    await check('failed-compatibility-import-keeps-business-timestamps', async () => {
      fs.writeFileSync(file, baseline); reloadStore();
      const state = await store.loadState();
      const before = image(db => snapshot(db, sqlRows));
      await new Promise(resolve => setTimeout(resolve, 1100));
      await assert.rejects(store.importStateAndAiSnapshot(state, null, null, null), { code: 'LEGACY_BACKUP_REQUIRES_ISOLATION' });
      image(db => assertParity(before, snapshot(db, sqlRows), 'Rejected legacy import'));
    });
    await check('physical-restore-prepares-schema-before-business-transaction', async () => {
      fs.writeFileSync(file, baseline); reloadStore(); await store.loadState();
      const backup = await store.createAutomaticDatabaseBackup('schema-regression', { force: true });
      const original = hash(fs.readFileSync(backup.path));
      assert.equal((await store.restoreDatabaseFileFromBackup(backup.path, { reason: 'schema-regression' })).restored, true);
      assert.equal(hash(fs.readFileSync(backup.path)), original);
    });
    await check('unknown-money-format-keeps-its-error-code', async () => {
      const db = new SQL.Database();
      try {
        db.run("CREATE TABLE app_meta(key TEXT,value TEXT); INSERT INTO app_meta VALUES('amount_format_version','99'); CREATE TABLE schema_migrations(version INTEGER); INSERT INTO schema_migrations VALUES(17)");
        const before = hash(Buffer.from(db.export()));
        assert.throws(() => store.__schemaTest.ensureStoreSchema(db), { code: 'MONEY_FORMAT_UNSUPPORTED' });
        assert.equal(hash(Buffer.from(db.export())), before);
      } finally { db.close(); }
    });
    await check('foreign-key-failure-cannot-create-emergency-json', async () => {
      fs.writeFileSync(file, baseline);
      image(db => {
        db.run('PRAGMA foreign_keys=OFF');
        db.run('UPDATE sales_order_item SET goods_id=999999');
        fs.writeFileSync(file, Buffer.from(db.export()));
      });
      const source = hash(fs.readFileSync(file));
      const json = store.getJsonStorePath();
      assert.equal(fs.existsSync(json), false);
      reloadStore();
      process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK = '1';
      await assert.rejects(store.saveState({}, { fixtureReset: true }), { code: 'SCHEMA_MIGRATION_FAILED' });
      assert.equal(fs.existsSync(json), false);
      assert.equal(hash(fs.readFileSync(file)), source);
    });
    assert.equal(hash(fs.readFileSync(sourceFile)), sourceHash);
    report.passed = true;
  })().catch(error => {
    report.error = { message: error.message, code: error.code || null, stack: error.stack };
    process.exitCode = 1;
  }).finally(() => {
    clearTimeout(watchdog);
    Module._load = originalLoad;
    fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
  });
}
