'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { repository, createLoader, assert } = require('./fixtures/current-store-query-loader.cjs');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require(path.join(repository, 'vendor/test-runner/node_modules/electron')),
    [__filename, '--native'], { cwd: repository, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 60000 });
  process.exit(result.status ?? 1);
}
const api = createLoader().store();
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sourceHash = hash(fs.readFileSync(path.join(repository, 'src/store.js')));
const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-history-names-'));
const schema = "CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT);INSERT INTO app_meta VALUES('amount_format_version','1');CREATE TABLE schema_migrations(version INTEGER);INSERT INTO schema_migrations VALUES(17);CREATE TABLE goods_category(id INTEGER PRIMARY KEY,parent_id INTEGER,name TEXT,priority REAL);INSERT INTO goods_category VALUES(1,0,'新分类',1);CREATE TABLE goods(id INTEGER PRIMARY KEY,category_id INTEGER,name TEXT,size TEXT,color TEXT,price INTEGER,payload_json TEXT);CREATE TABLE stock_history(id INTEGER PRIMARY KEY,changed_at TEXT,goods_id INTEGER,goods_name TEXT,size TEXT,color TEXT,before_stock INTEGER,change_qty INTEGER,after_stock INTEGER,source_type TEXT,source_no TEXT,customer TEXT,actor TEXT,payload_json TEXT);CREATE TABLE goods_price_history(id INTEGER PRIMARY KEY,changed_at TEXT,goods_id INTEGER,goods_name TEXT,size TEXT,color TEXT,before_price INTEGER,after_price INTEGER,actor TEXT,source_type TEXT,source_no TEXT,payload_json TEXT)";
const cases = [
  { id: 1, current: '新目录名', saved: '历史专用名', expected: '历史专用名' },
  { id: 2, current: '同名商品', saved: '同名商品', expected: '同名商品' },
  { id: 3, current: null, saved: '已删除商品历史名', expected: '已删除商品历史名' },
  { id: 4, current: '空快照商品', saved: '', expected: '新分类 空快照商品' },
  { id: 5, current: '目录未改名', saved: '旧分类 目录未改名', expected: '旧分类 目录未改名' },
  { id: 6, current: '当前目录六', saved: '', payloadName: '历史载荷专用名', expected: '历史载荷专用名' },
  { id: 7, current: '无分类商品', category: null, saved: '无分类商品', expected: '无分类商品' },
  { id: 8, current: null, saved: '', expected: '' }
];
function rows(db, sql) {
  const result = db.exec(sql);
  return (result[0]?.values || []).map(values => Object.fromEntries(result[0].columns.map((column, index) => [column, values[index]])));
}
function snapshot(db) {
  return hash(JSON.stringify(['goods','goods_category','stock_history','goods_price_history','app_meta','schema_migrations']
    .map(table => [table, rows(db, 'SELECT * FROM ' + table + ' ORDER BY rowid')])));
}
(async () => {
  const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
  const engines = ['sqljs','builtin', ...(process.argv.includes('--native') ? ['native'] : [])], checks = [];
  for (const engine of engines) {
    let db, native;
    if (engine === 'sqljs') { db = new SQL.Database(); api.configure(db); }
    else {
      const Native = engine === 'native' ? require('../vendor/native-sqlite/node_modules/better-sqlite3') : require('../src/store/maintenance-sqlite').MaintenanceSqlite;
      native = new Native(':memory:'); api.nativeConfigure(native); db = api.wrapNative(native);
    }
    try {
      db.run(schema);
      for (const row of cases) {
        if (row.current !== null) db.run("INSERT INTO goods VALUES($id,$category,$name,'12','黑色',1000,'{}')",
          { $id: row.id, $category: row.category === null ? null : 1, $name: row.current });
        const payload = { id: row.id, goodsId: row.id, size: '12', color: '黑色' };
        if (row.saved) payload.goodsName = row.saved;
        if (row.payloadName) payload.name = row.payloadName;
        const parameters = { $id: row.id, $name: row.saved, $json: JSON.stringify(payload) };
        db.run("INSERT INTO stock_history VALUES($id,'2026-11-07T10:00:00Z',$id,$name,'12','黑色',5,1,6,'fixture','INV-fixture','','review',$json)", parameters);
        db.run("INSERT INTO goods_price_history VALUES($id,'2026-11-07T10:00:00Z',$id,$name,'12','黑色',900,1000,'review','fixture','fixture',$json)", parameters);
      }
      const before = snapshot(db);
      for (const table of ['stock_history','goods_price_history']) {
        const result = api.list(db, table, { page: 1, pageSize: 20, filters: {} });
        assert.equal(result.total, cases.length);
        const byId = new Map(result.rows.map(row => [row.id, row]));
        for (const row of cases) {
          assert.equal(byId.get(row.id).goodsName, row.expected);
          assert.equal(byId.get(row.id).size, '12'); assert.equal(byId.get(row.id).color, '黑色');
          checks.push({ engine, table, id: row.id, expectedName: row.expected });
        }
      }
      assert.equal(snapshot(db), before, 'Historical names and other SQL snapshots must remain unchanged by queries');
    } finally { db.close(); }
  }
  assert.equal(hash(fs.readFileSync(path.join(repository, 'src/store.js'))), sourceHash);
  fs.writeFileSync(path.join(evidenceRoot, 'report.json'), JSON.stringify({ passed: true, engines, sourceHash, checks,
    qualification: 'Current historical list functions with real memory SQL engines; no whole Main/UI/large-ledger acceptance.' }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: true, checks: checks.length, engines, evidenceRoot }));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
