'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
const store = fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-delete-preflight-'));
const report = { mainSha256: crypto.createHash('sha256').update(main).digest('hex'), checks: [] };
const db = new DatabaseSync(path.join(root, 'preflight.sqlite'));
db.function('person_name_key', { deterministic: true }, value => String(value ?? '').trim().toLowerCase());
db.exec('PRAGMA journal_mode=WAL');
db.exec(`CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_no TEXT,customer TEXT,customer_id INTEGER,sales_rep TEXT);
  CREATE TABLE return_order(id INTEGER PRIMARY KEY,return_no TEXT,customer TEXT,customer_id INTEGER,sales_rep TEXT);
  CREATE TABLE sample_record(id INTEGER PRIMARY KEY,sample_no TEXT,customer TEXT,customer_id INTEGER,sales_rep TEXT);
  CREATE TABLE customer(id INTEGER PRIMARY KEY,name TEXT,name_key TEXT,sales_rep TEXT);
  CREATE TABLE sales_representative(id INTEGER PRIMARY KEY,name TEXT,name_key TEXT);
  INSERT INTO sales_order VALUES(700,'SO-A','Customer A',900,'Rep A'),(701,'SO-B','Customer B',901,'Rep B');
  INSERT INTO return_order VALUES(600,'RT-A','Customer A',900,'Rep A'),(601,'RT-B','Customer B',901,'Rep B'),(602,'RT-A2','Customer A',900,'Rep A');
  INSERT INTO customer VALUES(900,'Customer A','customer a','Rep A'),(901,'Customer B','customer b','Rep B');
  INSERT INTO sales_representative VALUES(800,'Rep A','rep a'),(801,'Rep B','rep b');`);
db.exec("ALTER TABLE sales_order ADD COLUMN deleted_at TEXT; ALTER TABLE return_order ADD COLUMN deleted_at TEXT; ALTER TABLE return_order ADD COLUMN source_order_no TEXT; UPDATE return_order SET source_order_no='SO-A' WHERE id=601");
const writer = new DatabaseSync(path.join(root, 'preflight.sqlite'));
const handle = { close() {}, run(sql, values) { if (values) db.prepare(sql).run(values); else db.exec(sql); } };
const extract = (source, name) => source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'))?.[0];
let generation = 1, scopeAfterRead, blockAfterRead, transactionAfterScope, inPreflight = false, scopeReads = 0, blockReads = 0;
const session = { user: { id: 1 }, access: { admin: false, dataScope: 'sales', salesReps: ['Rep A'], permissions: new Set(['orderManage','returnService','customerManage','salesRepManage']) } };
const tableHash = () => crypto.createHash('sha256').update(JSON.stringify(['sales_order','return_order','customer','sales_representative'].map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all()))).digest('hex');
const context = { console, currentState: { __runtimeOnly: true, orders: [], returns: [], customers: [], salesReps: [] },
  text: value => String(value ?? ''), number: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback, QUERY_PERMISSION_ALIASES: {},
  authError: (code, message, status) => Object.assign(new Error(message), { code, status }),
  desktopSession: () => session,
  captureDatabaseReadSession() { const before = generation; return { session, assertCurrent() {
    if (generation !== before) throw Object.assign(new Error('账号、权限或账本已变化'), { code: 'DATABASE_READ_CONTEXT_CHANGED' });
  } }; },
  openSqliteDatabase: async () => ({ db: handle }), sqliteEngineLabel: () => 'native',
  dbScalar: (_handle, sql, values = {}, fallback = 0) => Object.values(db.prepare(sql).get(Object.fromEntries(Object.entries(values).map(([key,value]) => [key.replace(/^[$:@]/, ''), value]))) || {})[0] ?? fallback,
  sqlRows: (_handle, sql, values = {}) => db.prepare(sql).all(Object.fromEntries(Object.entries(values).map(([key,value]) => [key.replace(/^[$:@]/, ''), value]))).map(row => ({ ...row })),
  canonicalCommissionCustomerId: (_db, id) => id,
  ipcMain: { handle(name, handler) { if (name === 'db:query-delete-block') context.handler = handler; } }
};
for (const [name, table, field] of [['Order','sales_order','order_no'],['Customer','customer','name'],['Return','return_order','return_no'],['SalesRep','sales_representative','name'],['Goods','',''],['GoodsCategory','','']]) {
  context['query' + name + 'DeleteBlockReason'] = async options => {
    blockReads++;
    if (!table) return { found: false, counts: {} };
    const id = Number(options.id || options.rows?.[0]?.id || 0);
    const no = options.orderNo || options.returnNo || options.name || options.rows?.[0]?.returnNo || '';
    const row = db.prepare('SELECT * FROM ' + table + ' WHERE id=? OR ' + field + '=? ORDER BY id LIMIT 1').get(id, no);
    if (blockAfterRead) { const next = blockAfterRead; blockAfterRead = null; next(); }
    return { found: Boolean(row), id: row?.id, reason: row ? 'Dependency counts for ' + row[field] : '', counts: { dependencies: 1 } };
  };
}
vm.createContext(context);
for (const name of ['desktopSalesRepScope','desktopRowInSalesRepScope','findBusinessRow','assertMutationDataScope','deleteBlockScopePayload','queryDeleteBlockForDesktopSession']) {
  const fn = extract(main, name); if (fn) vm.runInContext(fn, context);
}
for (const name of ['mutationScopeStateFromDb','queryMutationScopeState','assertDeletePreflightScopeFromDb','queryScopedDeleteBlockReason','orderDeleteBlockReasonFromDb','queryOrderDeleteBlockReason']) {
  const fn = extract(store, name); if (fn) vm.runInContext(fn, context);
}
const actualOrderPreflight = context.queryOrderDeleteBlockReason;
context.queryOrderDeleteBlockReason = async options => {
  blockReads++; inPreflight = true;
  try {
    const result = await actualOrderPreflight(options);
    if (blockAfterRead) { const next = blockAfterRead; blockAfterRead = null; next(); }
    return result;
  } finally { inPreflight = false; }
};
if (context.mutationScopeStateFromDb) {
  const original = context.mutationScopeStateFromDb;
  context.mutationScopeStateFromDb = (...args) => {
    const result = original(...args);
    if (inPreflight && transactionAfterScope) { const next = transactionAfterScope; transactionAfterScope = null; next(); }
    return result;
  };
}
const actualScopeQuery = context.queryMutationScopeState;
context.queryMutationScopeState = async (...args) => {
  scopeReads++; const value = await actualScopeQuery(...args);
  if (scopeAfterRead) { const next = scopeAfterRead; scopeAfterRead = null; next(); }
  return value;
};
const start = main.indexOf('  ipcMain.handle("db:query-delete-block"');
const end = main.indexOf('  ipcMain.handle("db:query-dictionary-item-block"', start);
assert(start > 0 && end > start); vm.runInContext(main.slice(start, end), context);
const call = options => context.handler({ sender: { id: 1 } }, options);
(async () => {
  const before = tableHash();
  for (const options of [
    { target: 'orders', id: 700, orderNo: 'SO-A' },
    { target: 'customers', id: 900, name: 'Customer A' },
    { target: 'returns', id: 600, returnNo: 'RT-A' },
    { target: 'salesReps', id: 800, name: 'Rep A' },
    { target: 'orderMoney', rowId: 700, businessNo: 'SO-A' },
    { target: 'accountDetails', rowId: 900, customerName: 'Customer A' },
    { target: 'returnService', rows: [{ rowId: 600, returnNo: 'RT-A' }, { rowId: 602, returnNo: 'RT-A2' }] },
    { target: 'salesRepManage', rowId: 800, salesRep: 'Rep A' }
  ]) {
    const count = scopeReads; const result = await call(options);
    assert(result.found, JSON.stringify(options)); assert.equal(scopeReads, count + 1);
    report.checks.push({ name: 'authorized point-read absent from mirror', target: options.target, passed: true });
  }
  for (const options of [
    { target: 'orders', id: 701, orderNo: 'SO-B' },
    { target: 'orders', id: 701, orderNo: 'SO-A' },
    { target: 'orders', id: 700, businessNo: 'SO-B' },
    { target: 'orders', id: 701, scopeSalesReps: ['Rep B'], filters: { __scopeSalesReps: ['Rep B'] } },
    { target: 'orders', id: 701, scopeSalesReps: null },
    { target: 'customers', id: 901, name: 'Customer B' },
    { target: 'customers', id: 901, name: 'Customer A' },
    { target: 'returns', rows: [{ id: 600, returnNo: 'RT-A' }, { id: 601, returnNo: 'RT-B' }] },
    { target: 'returns', id: 601, rows: [{ id: 600, returnNo: 'RT-A' }] },
    { target: 'returns', rows: [{ id: 600, returnNo: 'RT-A' }], returnNos: ['RT-B'] },
    { target: 'returns', id: 601, rows: [{ id: 600, returnNo: 'RT-A' }], confirmations: [{ id: 600, returnNo: 'RT-A' }] },
    { target: 'salesReps', id: 801, name: 'Rep A' },
    { target: 'salesReps', id: 999, name: 'Rep A' },
    { target: 'orders', id: 999, orderNo: 'MISSING' }
  ]) {
    const count = blockReads; await assert.rejects(call(options), error => error.code === 'DATA_SCOPE_FORBIDDEN');
    assert.equal(blockReads, count, 'Unauthorized dependencies must never be queried');
    report.checks.push({ name: 'forbidden/mismatched/forged identity', options, passed: true });
  }
  for (const stage of ['scope', 'dependency']) {
    if (stage === 'scope') scopeAfterRead = () => generation++;
    else blockAfterRead = () => generation++;
    await assert.rejects(call({ target: 'orders', id: 700, orderNo: 'SO-A' }), error => error.code === 'DATABASE_READ_CONTEXT_CHANGED');
    report.checks.push({ name: 'session/access/ledger guard after ' + stage + ' await', passed: true });
  }
  scopeAfterRead = () => writer.prepare('UPDATE sales_order SET sales_rep=? WHERE id=700').run('Rep B');
  try {
    await assert.rejects(async () => {
      const result = await call({ target: 'orders', id: 700, orderNo: 'SO-A' });
      report.targetOwnershipInterleave = { initiallyAssignedTo: 'Rep A', nowAssignedTo: 'Rep B', returned: result };
    }, error => error.code === 'DATA_SCOPE_FORBIDDEN');
    report.checks.push({ name: 'target ownership changes between point read and dependency read', passed: true });
  } finally { writer.prepare('UPDATE sales_order SET sales_rep=? WHERE id=700').run('Rep A'); }
  transactionAfterScope = () => {
    writer.exec("BEGIN IMMEDIATE; UPDATE sales_order SET sales_rep='Rep B' WHERE id=700; UPDATE return_order SET source_order_no='SO-A' WHERE id=602; COMMIT;");
  };
  try {
    const result = await call({ target: 'orders', id: 700, orderNo: 'SO-A' });
    assert.equal(result.counts.returns, 1, 'Ownership and dependency counts use the same snapshot while a writer commits');
    assert.equal(writer.prepare("SELECT COUNT(*) AS count FROM return_order WHERE source_order_no='SO-A'").get().count, 2);
    assert.equal(writer.prepare('SELECT sales_rep FROM sales_order WHERE id=700').get().sales_rep, 'Rep B');
    assert.doesNotThrow(() => { db.exec('BEGIN'); db.exec('ROLLBACK'); }, 'The preflight must release its read transaction');
    report.checks.push({ name: 'WAL writer commits inside preflight; dependency count stays on authorized snapshot', passed: true, returnedCount: 1, laterCount: 2 });
  } finally { writer.exec("UPDATE sales_order SET sales_rep='Rep A' WHERE id=700; UPDATE return_order SET source_order_no=NULL WHERE id=602;"); }
  session.access.admin = true;
  assert((await call({ target: 'orders', id: 701, orderNo: 'SO-B' })).found);
  session.access.admin = false;
  for (const options of [{}, { target: 'orders', module: 'orders' }, { target: 'orders', entity: 'orders' }]) {
    await assert.rejects(call(options), error => error.code === 'INVALID_QUERY_OPTIONS');
  }
  assert.equal(tableHash(), before); report.passed = true;
  console.log('DELETE_PREFLIGHT_SCOPE_PASS (' + report.checks.length + ' cases, trusted SQLite point reads and context guards)');
})().catch(error => { report.passed = false; report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { writer.close(); db.close(); fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2)); console.log('Evidence: ' + root); });
