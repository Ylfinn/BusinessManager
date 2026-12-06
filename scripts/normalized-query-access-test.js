'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), access = require('../src/store/normalized-query-access');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-normalized-keys-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
const tables = [...new Set(access.KEYS.map(([table]) => table))];
const queryHistory = [];
const source = fs.readFileSync(require.resolve('../src/store'), 'utf8');
const start = source.indexOf('function backfillNormalizedQueryKeys('), end = source.indexOf('\nconst RUNTIME_FOREIGN_KEY_TABLES', start);
assert(start >= 0 && end > start);
const backfill = vm.runInNewContext('(' + source.slice(start, end) + ')', { number: Number,
  require: module => { assert.equal(module, './store/normalized-query-access'); return access; },
  dbScalar: (db, sql, values, fallback) => { queryHistory.push(sql); return native.scalar(db, sql, values, fallback); }
});
function readsTable(sql, table) {
  const rootpage = Number(native.scalar(db, "SELECT rootpage FROM sqlite_master WHERE name=$table AND type='table'", { $table: table }));
  const vm = native.sqlRows(db, 'EXPLAIN ' + sql);
  const cursors = vm.filter(op => op.opcode === 'OpenRead' && Number(op.p2) === rootpage).map(op => op.p1);
  return vm.some(op => op.opcode === 'Column' && cursors.includes(op.p1));
}
try {
  db.run('CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT); BEGIN');
  for (const table of tables) {
    db.run(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY,name TEXT,name_key TEXT,customer TEXT,customer_key TEXT,sales_rep TEXT,sales_rep_key TEXT,payload_json TEXT)`);
    const insert = db.native.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?,?,?)`);
    for (let id = 1; id <= 32; id++) insert.run(id, ' Alice ', 'alice', ' Customer ', 'customer', ' REP ', 'rep', JSON.stringify({ history: '原始业务记录'.repeat(512) }));
  }
  db.run('COMMIT');
  const original = Object.fromEntries(tables.map(table => [table, native.sqlRows(db, 'SELECT * FROM ' + table + ' ORDER BY id')]));
  const baseline = access.KEYS.map(([table, key, source]) => ({ table, key, readFullRows: readsTable(`SELECT COUNT(*) FROM ${table} WHERE ${access.mismatch(key, source)}`, table) }));
  assert(baseline.every(row => row.readFullRows), 'Reproduce the original repeated full-table validation');
  assert.equal(backfill(db), false);
  assert.equal(queryHistory.length, 11);
  for (const [table, key, source] of access.KEYS) {
    const query = `SELECT COUNT(*) FROM ${table} WHERE ${access.mismatch(key, source)}`;
    assert.equal(native.scalar(db, query), 0);
    assert(!readsTable(query, table), 'An unchanged startup must visit only the empty mismatch index: ' + table + '/' + key);
  }
  assert.equal(backfill(db), false);
  for (const table of tables) assert.deepEqual(native.sqlRows(db, 'SELECT * FROM ' + table + ' ORDER BY id'), original[table], 'No-op validation preserves every business/snapshot field');
  // Independent old-writer changes do not update metadata. Every index must
  // immediately expose the changed key and the normal startup must repair it.
  for (const [table, key, source] of access.KEYS) {
    db.run(`UPDATE ${table} SET ${key}='old-writer-key' WHERE id=1`);
    assert.equal(native.scalar(db, `SELECT COUNT(*) FROM ${table} WHERE ${access.mismatch(key, source)}`), 1);
    assert.equal(backfill(db), true);
    assert.equal(native.scalar(db, `SELECT ${key} FROM ${table} WHERE id=1`), original[table][0][key]);
    assert.equal(backfill(db), false);
  }
  db.run("BEGIN; UPDATE sales_order SET customer_key='rolled-back' WHERE id=1; ROLLBACK");
  assert.equal(backfill(db), false, 'A rolled-back action cannot leave a mismatch');
  db.run('DROP INDEX idx_query_key_v1_order_payment_sales_rep_key');
  assert.equal(backfill(db), false, 'A missing index is rebuilt even with current metadata');
  db.run("UPDATE app_meta SET value='0' WHERE key='normalized_query_access_version'");
  assert.equal(backfill(db), false);
  for (const table of tables) assert.deepEqual(native.sqlRows(db, 'SELECT * FROM ' + table + ' ORDER BY id'), original[table]);
  const blueprint = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
  for (const sql of access.INDEX_SQL.split('\n')) assert(blueprint.includes(sql), 'The runtime and saved schema must match');
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ passed: true, baseline, keys: access.KEYS.length }, null, 2));
  console.log('NORMALIZED_QUERY_ACCESS_PASS', JSON.stringify({ root, keys: access.KEYS.length, engine: process.argv.includes('--native') ? 'native' : 'builtin' }));
} finally { db.close(); }
