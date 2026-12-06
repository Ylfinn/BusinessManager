'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { repository, createLoader, assert } = require('./fixtures/current-store-query-loader.cjs');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require(path.join(repository, 'vendor/test-runner/node_modules/electron')),
    [__filename, '--native'], { cwd: repository, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 60000 });
  process.exit(result.status ?? 1);
}
process.env.TZ = 'Africa/Lagos';
const loader = createLoader();
const api = loader.load('src/store.js', '\nmodule.exports.__calendar={insert:financeInsertTransaction,normalize:financeNormalizeOccurredInput,rows:sqlRows,wrap:wrapNativeSqliteDatabase,configure:configureSqlJsConnection,nativeConfigure:configureNativeSqliteConnection};\n').__calendar;
const withMoneyScope = require('../src/shared/money-scope').withMoneyScope;
const manual = require('../src/shared/finance-manual').manualFinancePayload;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sourceHash = hash(fs.readFileSync(path.join(repository, 'src/store.js')));
const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-finance-calendar-'));
const schema = "CREATE TABLE finance_account(id INTEGER PRIMARY KEY,name TEXT,account_type TEXT,currency TEXT,opening_date TEXT,opening_balance INTEGER,status TEXT,bank_name TEXT,account_last4 TEXT);INSERT INTO finance_account VALUES(1,'isolated fixture','cash','NGN','2024-01-01',1000000,'active','','');CREATE TABLE finance_category(id INTEGER PRIMARY KEY,name TEXT,direction TEXT,status TEXT,is_system INTEGER,payload_json TEXT);INSERT INTO finance_category VALUES(1,'fixture income','income','active',0,'{}');CREATE TABLE finance_period_close(id INTEGER PRIMARY KEY,period_type TEXT,period_key TEXT,version INTEGER,status TEXT);INSERT INTO finance_period_close VALUES(1,'month','2026-02',1,'closed');CREATE TABLE finance_transaction(id INTEGER PRIMARY KEY AUTOINCREMENT,transaction_no TEXT UNIQUE,transaction_type TEXT,account_id INTEGER,currency TEXT,amount INTEGER,occurred_at TEXT,occurred_date TEXT,occurred_at_original TEXT,date_source TEXT,entered_at TEXT,actor_id INTEGER,actor TEXT,category_id INTEGER,counterparty TEXT,purpose TEXT,note TEXT,source_type TEXT,source_id TEXT,reversal_of_id INTEGER,transfer_group TEXT,exchange_rate REAL,account_name_snapshot TEXT,account_type_snapshot TEXT,bank_name_snapshot TEXT,account_last4_snapshot TEXT,category_name_snapshot TEXT,category_direction_snapshot TEXT,status TEXT,payload_json TEXT)";
function snapshot(db) {
  return hash(JSON.stringify({
    schema: api.rows(db, 'SELECT name,sql FROM sqlite_master ORDER BY type,name'),
    tables: api.rows(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(row =>
      [row.name, api.rows(db, 'SELECT * FROM "' + row.name.replaceAll('"', '""') + '"')])
  }));
}
const checks = [];
(async () => {
  const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
  const engines = ['sqljs', 'builtin', ...(process.argv.includes('--native') ? ['native'] : [])];
  for (const engine of engines) for (const format of [1, 2]) {
    let db, native;
    if (engine === 'sqljs') { db = new SQL.Database(); api.configure(db); }
    else {
      const Native = engine === 'native' ? require('../vendor/native-sqlite/node_modules/better-sqlite3')
        : require('../src/store/maintenance-sqlite').MaintenanceSqlite;
      native = new Native(':memory:'); api.nativeConfigure(native); db = api.wrap(native);
    }
    try {
      db.run(schema);
      const scope = callback => withMoneyScope({ amountFormatVersion: format, currencyCode: 'NGN', businessTimeZone: 'Africa/Lagos', purpose: 'cash' }, callback);
      const payload = date => manual({ accountId: 1, categoryId: 1, currency: 'NGN', amount: 1000000, transactionType: 'income', occurredAt: date, note: '' });
      const post = date => {
        db.run('BEGIN IMMEDIATE');
        try { const row = scope(() => api.insert(db, payload(date), { id: 1, username: 'isolated-review' }, {})); db.run('COMMIT'); return row; }
        catch (error) { db.run('ROLLBACK'); throw error; }
      };
      post('2026-03-03T12:00:00Z');
      for (const input of ['2026-02-30','2026-02-30 12:00:00','2026-02-30T12:00:00Z','2025-02-29T12:00:00+01:00','2026-04-31T12:00:00Z']) {
        const before = snapshot(db);
        assert.throws(() => post(input), /日期无效/);
        assert.equal(snapshot(db), before, 'Rejected date must not change accounts, rows, sequence or schema');
        checks.push({ engine, format, input, rejected: true, fullDatabaseRollback: true });
      }
      const beforeClosed = snapshot(db);
      assert.throws(() => post('2026-02-28T12:00:00Z'), /月结/);
      assert.equal(snapshot(db), beforeClosed);
      checks.push({ engine, format, input: 'valid-closed-February', rejected: true, fullDatabaseRollback: true });
      for (const [input, expectedDay] of [['2024-02-29T12:00:00Z','2024-02-29'],['2026-03-01T00:30:00+01:00','2026-03-01'],
        ['2026-02-28T23:30:00Z','2026-03-01'],['2026-03-01T24:00:00Z','2026-03-02']]) {
        const row = post(input);
        assert.equal(row.occurredDate, expectedDay);
        assert.equal(row.dateSource, 'validated_iso');
        assert.equal(row.occurredAtOriginal, '');
        checks.push({ engine, format, input, expectedDay, accepted: true });
      }
      const invalid = '2026-02-30T12:00:00Z';
      const recovered = scope(() => api.normalize(invalid, { migration: true, fallback: '2026-01-15 10:20:30', openingDate: '2024-01-01' }));
      assert.equal(recovered.dateSource, 'legacy_recovered'); assert.equal(recovered.original, invalid); assert.equal(recovered.occurredDate, '2026-01-15');
      const valid = scope(() => api.normalize('2024-02-29T12:00:00Z', { migration: true, fallback: '2026-01-15' }));
      assert.equal(valid.dateSource, 'validated_iso'); assert.equal(valid.original, '');
      checks.push({ engine, format, migrationFallbackPreservesOriginal: true }, { engine, format, validMigrationUnchanged: true });
      assert.equal(api.rows(db, 'SELECT COUNT(*) AS count FROM finance_transaction')[0].count, 5);
    } finally { db.close(); }
  }
  assert.equal(hash(fs.readFileSync(path.join(repository, 'src/store.js'))), sourceHash);
  const report = { passed: true, sourceHash, checks, engines, moneyScopes: [1, 2],
    qualification: 'Current finance insertion functions and real memory SQL transactions; no whole Main/UI/receipt or large-ledger acceptance.' };
  fs.writeFileSync(path.join(evidenceRoot, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: true, checks: checks.length, engines, evidenceRoot }));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
