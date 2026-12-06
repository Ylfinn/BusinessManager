'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const { repository, createLoader, assert } = require('./fixtures/current-store-query-loader.cjs');
if(process.argv.includes('--native')&&!process.versions.electron){const p=require('node:child_process').spawnSync(require(path.join(repository,'vendor/test-runner/node_modules/electron')),[__filename,'--native'],{cwd:repository,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:60000});process.exit(p.status??1);}
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sourceFiles = ['src/store.js','src/renderer/app.js','src/shared/goods-size.js','src/shared/mobile-order.js','src/shared/mobile-goods-order.js','src/store/goods-size-sql.js'];
const sourceHashes = Object.fromEntries(sourceFiles.map(file => [file, digest(fs.readFileSync(path.join(repository, file)))]));
const loader = createLoader(), api = loader.store();
const shared = require(path.join(repository, 'src/shared/goods-size.js'));
const mobile = loader.load('src/shared/mobile-goods-order.js'), mobileData = loader.mobileData();

function renderer(candidate) {
  const source = loader.source('src/renderer/app.js');
  const between = (from, to) => { const start = source.indexOf(from), end = source.indexOf(to, start); assert(start >= 0 && end > start); return source.slice(start, end); };
  const context = { compareSortPath: () => 0, categoryPriorityPath: () => [1], categoryPath: () => 'Fixture', colorSortValue: () => 1,
    sizeSortValue: shared.goodsSizeSortValue };
  vm.createContext(context);
  vm.runInContext(between('const boundedNumber =', 'function splitDelimitedLine(') + '\n' + source.match(/^const goodsPriorityValue =.*$/m)[0] + '\n'
    + between('function compareGoodsOrder(', 'function goodsOrderAuditSnapshot(') + '\nglobalThis.compare=compareGoodsOrder;', context);
  return context.compare;
}
const rendererCompare = renderer(true);
const evidenceRoot=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'business-manager-goods-query-')); const checks = [];
function check(name, callback) { callback(); checks.push({ name, passed: true }); }
const rawRows = [
  { id: 1, size: '12', priority: 9, name: 'Zulu' }, { id: 2, size: '12.0', priority: 1, name: 'Alpha' },
  { id: 3, size: '0012', priority: 5, name: 'Bravo' }, { id: 4, size: '1.2e1', priority: 2, name: 'Charlie' },
  { id: 5, size: '0xC', priority: 3, name: 'Delta' }, { id: 6, size: '12.000', priority: 5, name: 'Bravo' }
].map(row => ({ ...row, categoryId: 1, categorySortPath: [1], categoryName: 'Fixture', colorPriority: 1, color: 'black',
  originalPrice: 1000, price: 1000, discount: 1, stock: 1, warn: 0, customerCommissionRate: 0.07 }));
const wanted = [2, 4, 5, 3, 6, 1], ids = rows => rows.map(row => row.id), sort = (rows, compare) => ids(rows.slice().sort(compare));
const state = { settings: { currencyHistoryPreserved: true }, configs: [{ id: 1, code: 'currency_code', value: 'NGN' }], goodsCategories: [{ id: 1, parentId: 0, name: 'Fixture', priority: 1 }],
  dictionaries: [{ id: 1, code: 'wig_color', items: [{ id: 1, code: 'black', name: 'black', priority: 1 }] }],
  goods: structuredClone(rawRows), orders: [], returns: [], sampleRecords: [], customers: [], salesReps: [], users: [], roles: [], auditLog: [] };
const dbRows = rawRows.map(row => ({ ...row, categorySortPath: '~', goodsPriority: row.priority, minGoodsId: row.id }));
check('renderer-equivalent-numeric-priority-name-id', () => assert.deepEqual(sort(rawRows, rendererCompare), wanted));
check('mobile-helper-equivalent-numeric-priority-name-id', () => assert.deepEqual(sort(rawRows, mobile.compareMobileGoods), wanted));
check('mobile-data-equivalent-numeric-priority-name-id', () => assert.deepEqual(sort(rawRows, (a, b) => mobileData.__sizeReview.compare(state, new Map([['black', 1]]), a, b)), wanted));
check('db-js-equivalent-numeric-priority-name-id', () => assert.deepEqual(sort(dbRows, api.js), wanted));
check('equal-id-and-name-size-text-does-not-rerank', () => {
  const a = { ...rawRows[2], size: '0xC' }, b = { ...rawRows[2], size: '0012' };
  assert.equal(rendererCompare(a, b), 0); assert.equal(mobile.compareMobileGoods(a, b), 0);
  assert.equal(mobileData.__sizeReview.compare(state, new Map([['black', 1]]), a, b), 0);
  assert.equal(api.js({ ...a, categorySortPath: '~', goodsPriority: 5, minGoodsId: 3 }, { ...b, categorySortPath: '~', goodsPriority: 5, minGoodsId: 3 }), 0);
});
const edgeValues = ['2bad', '14', '12', '2', '100', '', '-', '02', '00012', '12.0', '12.000', '12..0', '2.0.0', '12.5', '3', '0', '-2', '102', '1.2e1', '+12', '0x0c', ' 12 ', 'abc', 'Infinity', '1e309', null, '  ', '0b1100', '0o14'];
const edgeRows = edgeValues.map((size, index) => ({ ...rawRows[0], id: 101 + index, size, priority: 40 - index, name: 'Edge' }));
const allRows = [...rawRows, ...edgeRows];
const allWanted = ids(allRows.slice().sort((a, b) => shared.goodsSizeSortValue(a.size) - shared.goodsSizeSortValue(b.size) || a.priority - b.priority || a.name.localeCompare(b.name) || a.id - b.id));
const filteredIds = ids(allRows.filter(row => !shared.isHistoricalInvalidGoodsSize(row.size))).sort((a, b) => a - b);
function addEdgeFixture(db) {
  for (const row of edgeRows) {
    db.run("INSERT INTO goods(id,category_id,name,size,color,price,discount,stock,warn,promoted,promoted_priority,status,sort_order,customer_commission_rate,payload_json) VALUES($id,1,$name,$size,'black',1000,1,1,0,0,0,'启用',$priority,0.07,$payload)",
      { $id: row.id, $name: row.name, $size: row.size, $priority: row.priority, $payload: JSON.stringify(row) });
    db.run("INSERT INTO stats VALUES('~','Fixture',1,'black',$size,$priority,$name,$id,1,1000)", { $size: row.size, $priority: row.priority, $name: row.name, $id: row.id });
  }
}
check('invalid-and-empty-sizes-use-priority-not-raw-text', () => {
  const rows = ['-', '', null, '2bad', '102'].map((size, index) => ({ ...rawRows[0], id: 20 + index, size, priority: 5 - index, name: 'Same' }));
  assert.deepEqual(sort(rows, rendererCompare), [24, 23, 22, 21, 20]);
  assert.deepEqual(sort(rows, mobile.compareMobileGoods), [24, 23, 22, 21, 20]);
});
check('item-snapshots-rates-and-stable-id-ties-preserved', () => {
  const items = rawRows.map(row => ({ goodsId: row.id, itemName: row.name, size: row.size, color: row.color, quantity: 1,
    customerCommissionRate: 0.04, customerCommissionRateSnapshot: '0.0500', salesCommissionRateSnapshot: '0.0030', unitPrice: 1000 }));
  const bytes = JSON.stringify(items), ordered = mobileData.__sizeReview.sortItems(state, items);
  assert.deepEqual(ordered.map(item => item.goodsId), wanted); assert.equal(JSON.stringify(items), bytes);
  assert(ordered.every(item => items.includes(item)));
  assert.notEqual(mobileData.__sizeReview.signature(items), mobileData.__sizeReview.signature(items.map(item => ({...item,size:shared.normalizeGoodsSize(item.size)}))), 'Raw snapshot change signature must remain sensitive to equivalent display size strings.');
});
check('browser-loads-existing-shared-size-before-mobile-order', () => {
  const html = loader.source('src/mobile/index.html'); assert(html.indexOf('./goods-size.js') < html.indexOf('./mobile-goods-order.js'));
  const context = {}; vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(repository, 'src/shared/goods-size.js'), 'utf8'), context);
  vm.runInContext(loader.source('src/shared/mobile-goods-order.js'), context);
  assert.deepEqual(sort(rawRows, context.BusinessMobileGoodsOrder.compareMobileGoods), wanted);
  const server = loader.source('src/mobile-server.js');
  assert.equal((server.match(/"\/mobile\/goods-size\.js"/g) || []).length, 2);
  assert(server.includes('["goods-size.js", path.join(__dirname, "shared", "goods-size.js")]'));
});
const schema = "CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT);INSERT INTO app_meta VALUES('amount_format_version','1');CREATE TABLE schema_migrations(version INTEGER);INSERT INTO schema_migrations VALUES(17);CREATE TABLE goods_category(id INTEGER PRIMARY KEY,parent_id INTEGER,name TEXT,code TEXT,priority REAL,hide INTEGER,discount REAL,stock_warn INTEGER,payload_json TEXT);CREATE TABLE dictionary(id INTEGER PRIMARY KEY,code TEXT,name TEXT);CREATE TABLE dictionary_item(id INTEGER,dictionary_id INTEGER,name TEXT,code TEXT,priority REAL);CREATE TABLE goods(id INTEGER PRIMARY KEY,category_id INTEGER,name TEXT,size TEXT,color TEXT,price INTEGER,discount REAL,stock INTEGER,warn INTEGER,promoted INTEGER,promoted_priority INTEGER,status TEXT,sort_order REAL,customer_commission_rate REAL,payload_json TEXT);CREATE TABLE stats(categorySortPath TEXT,categoryName TEXT,colorPriority INTEGER,color TEXT,size TEXT,goodsPriority REAL,name TEXT,minGoodsId INTEGER,salesQty INTEGER,salesAmount INTEGER)";
async function runSqlJs() {
  const SQL = await require(path.join(repository, 'vendor/sqljs/node_modules/sql.js'))(), db = new SQL.Database();
  try {
    api.configure(db); db.run(schema); api.sync(db, state);
    for (const row of rawRows) db.run("INSERT INTO stats VALUES('~','Fixture',1,'black',$size,$priority,$name,$id,1,1000)", { $size: row.size, $priority: row.priority, $name: row.name, $id: row.id });
    addEdgeFixture(db);
    const readIds = sql => db.exec(sql)[0].values.map(row => row[0]);
    const before = Buffer.from(db.export()); api.configure(db);
    check('sqljs-catalog-stats-inventory-numeric-priority-id', () => {
      assert.deepEqual(readIds('SELECT id FROM goods WHERE id<=6 ORDER BY ' + api.catalog('goods')), wanted);
      assert.deepEqual(readIds('SELECT minGoodsId FROM stats WHERE minGoodsId<=6 ORDER BY ' + api.stats()), wanted);
      assert.deepEqual(readIds('SELECT minGoodsId FROM stats WHERE minGoodsId<=6 ORDER BY ' + api.inventory()), wanted);
      assert.deepEqual(readIds('SELECT id FROM goods ORDER BY ' + api.catalog('goods')), allWanted);
      assert.deepEqual(readIds('SELECT minGoodsId FROM stats ORDER BY ' + api.stats()), allWanted);
      assert.deepEqual(readIds('SELECT minGoodsId FROM stats ORDER BY ' + api.inventory()), allWanted);
    });
    for (const value of edgeValues) check('sqljs-shared-scalar-' + String(value), () => {
      const statement = db.prepare('SELECT goods_size_sort_value($v) AS sort, goods_size_is_historical_invalid($v) AS invalid');
      try { statement.bind({ $v: value }); assert(statement.step()); const row = statement.getAsObject();
        assert.equal(row.sort, shared.goodsSizeSortValue(value)); assert.equal(row.invalid, shared.isHistoricalInvalidGoodsSize(value) ? 1 : 0);
      } finally { statement.free(); }
    });
    check('sqljs-optional-invalid-filter-keeps-all-equivalent-forms', () => {
      const result = api.list(db, 'goods', { idsOnly: true, page: 1, pageSize: 200, filters: { excludeHistoricalInvalidSize: 'yes' } });
      assert.deepEqual(result.rows.map(row => row.id).sort((a, b) => a - b), filteredIds);
      assert.deepEqual(api.list(db, 'goods', { idsOnly: true, page: 1, pageSize: 200, filters: {} }).rows.map(row => row.id).sort((a, b) => a - b), ids(allRows).sort((a, b) => a - b));
    });
    check('sqljs-single-order-detail-preserves-snapshots', () => {
      const items = rawRows.map(row => ({ goodsId: row.id, itemName: row.name, size: row.size, color: row.color, quantity: 1, customerCommissionRateSnapshot: '0.0500', salesCommissionRateSnapshot: '0.0030' }));
      const snapshot = JSON.stringify(items); const ordered = api.detail(db, items);
      assert.deepEqual(ordered.map(item => item.goodsId), wanted); assert.equal(JSON.stringify(items), snapshot); assert(ordered.every(item => items.includes(item)));
    });
    assert.deepEqual(Buffer.from(db.export()), before, 'Queries must not change stored values'); api.configure(db);
    api.configure(db); db.run('UPDATE stats SET salesQty=100,salesAmount=9000 WHERE minGoodsId=1');
    check('metric-ranking-remains-primary',()=>{assert.equal(db.exec('SELECT minGoodsId FROM stats ORDER BY '+api.rank('quantity'))[0].values[0][0],1);assert.equal(db.exec('SELECT minGoodsId FROM stats ORDER BY '+api.rank('amount'))[0].values[0][0],1);});
    const clone = new SQL.Database(db.export()); try { api.configure(clone); assert.deepEqual(clone.exec('SELECT id FROM goods ORDER BY ' + api.catalog('goods'))[0].values.map(row => row[0]), allWanted); } finally { clone.close(); }
    check('legacy-normalization-and-sync-preserve-raw-valid-sizes', () => {
      const normalized = structuredClone(state); api.normalize(normalized, { preserveExistingMoney: true }); api.defaults(normalized);
      const byId = new Map(normalized.goods.map(row => [row.id, row.size]));
      for (const row of rawRows) assert.equal(byId.get(row.id), row.size);
      assert.deepEqual(db.exec('SELECT size FROM goods WHERE id<=6 ORDER BY id')[0].values.map(row => row[0]), rawRows.map(row => row.size));
    });
  } finally { db.close(); }
}
function runBuiltin(engine = 'builtin') {
  const { MaintenanceSqlite } = require(path.join(repository, 'src/store/maintenance-sqlite.js'));
  const Native = engine === 'native' ? require(path.join(repository,'vendor/native-sqlite/node_modules/better-sqlite3')) : MaintenanceSqlite;
  const native = new Native(':memory:');
  try {
    api.nativeConfigure(native); native.exec(schema); const db = api.wrapNative(native); api.sync(db, state);
    for (const row of rawRows) native.prepare("INSERT INTO stats VALUES('~','Fixture',1,'black',?,?,?, ?,1,1000)").run(row.size, row.priority, row.name, row.id);
    addEdgeFixture(db);
    check(engine + '-actual-catalog-stats-inventory', () => {
      assert.deepEqual(native.prepare('SELECT id FROM goods ORDER BY ' + api.catalog('goods')).all().map(row => row.id), allWanted);
      assert.deepEqual(native.prepare('SELECT minGoodsId FROM stats ORDER BY ' + api.stats()).all().map(row => row.minGoodsId), allWanted);
      assert.deepEqual(native.prepare('SELECT minGoodsId FROM stats ORDER BY ' + api.inventory()).all().map(row => row.minGoodsId), allWanted);
    });
    for (const value of edgeValues) check(engine + '-shared-scalar-' + String(value), () => {
      const row = native.prepare('SELECT goods_size_sort_value(?) AS sort, goods_size_is_historical_invalid(?) AS invalid').get(value, value);
      assert.equal(row.sort, shared.goodsSizeSortValue(value)); assert.equal(row.invalid, shared.isHistoricalInvalidGoodsSize(value) ? 1 : 0);
    });
    check(engine + '-optional-invalid-filter', () => assert.deepEqual(api.list(db, 'goods', { idsOnly: true, page: 1, pageSize: 200, filters: { excludeHistoricalInvalidSize: 'yes' } }).rows.map(row => row.id).sort((a, b) => a - b), filteredIds));
  } finally { native.close(); }
}
(async () => {
  await runSqlJs(); runBuiltin(); if(process.argv.includes('--native'))runBuiltin('native');
  assert(sourceFiles.every(file => digest(fs.readFileSync(path.join(repository, file))) === sourceHashes[file]), 'Source changed during goods query verification');
  const report = { passed: true, findingId: 'STFULL-03', checks, desiredIds: wanted, actualEngines: ['sqljs-memory', 'node:sqlite-memory'],
    nativeBetterSqliteExecution: process.argv.includes('--native'), guiExecution: false, releaseAcceptance: false, productionEdited: false, preservedRawSizes: rawRows.map(row => row.size),
    sourceHashes, sourceUnchanged: true,
    qualification: 'Current Store helpers, actual renderer comparator with equal category/color prefix, shared/mobile comparators and real memory SQL connections; native addon executes only with --native. No GUI or full query/performance acceptance.' };
  if (report.nativeBetterSqliteExecution) report.actualEngines.push('better-sqlite3-memory');
  fs.writeFileSync(path.join(evidenceRoot, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({passed:true,checks:checks.length,desiredIds:wanted,native:report.nativeBetterSqliteExecution,evidenceRoot})+'\n');
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
