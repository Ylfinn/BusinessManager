'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const source = fs.readFileSync(require.resolve('../src/store'), 'utf8');
function fn(name, next) {
  const start = source.indexOf('function ' + name + '('), end = source.indexOf('\nfunction ' + next + '(', start);
  assert(start >= 0 && end > start); return source.slice(start, end);
}
const context = { text: value => String(value ?? ''), Date, require: module => {
  assert.equal(module, './shared/business-time'); return require('../src/shared/business-time');
} };
vm.createContext(context);
vm.runInContext(fn('appendDateRangeFilter', 'isoWeekRange') + '\n' + fn('appendMobileReturnActorFilter', 'appendMobileCommissionCustomerActorFilter'), context);
const db = new DatabaseSync(':memory:');
try {
  if (!process.argv.includes('--scope-only')) {
    db.exec('CREATE TABLE events(at TEXT); CREATE INDEX event_date ON events(at)');
    const insert = db.prepare('INSERT INTO events VALUES(?)');
    const days = ['2024-02-29', '2026-10-15', '2026-12-31', '9999-12-31'];
    for (const day of days) for (const suffix of ['', ' 12:00:00', 'T18:00:00.001Z', ' 23:59:59.999', 'T23:59:59.999Z']) insert.run(day + suffix);
    insert.run('2026-10-16'); insert.run('2027-01-01'); insert.run('2024-03-01');
    for (const day of days) {
      const where = [], params = {}; context.appendDateRangeFilter(where, params, 'at', { startDate: day, endDate: day });
      const sql = 'SELECT at FROM events WHERE ' + where.join(' AND ') + ' ORDER BY at';
      const values = Object.fromEntries(Object.entries(params).map(([key, value]) => [key.slice(1), value]));
      assert.equal(db.prepare(sql).all(values).length, 5, 'Include every timestamp representation on ' + day + ', exclude the next day');
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(values);
      assert(plan.some(row => row.detail.includes('SEARCH events USING COVERING INDEX event_date')), 'A range must remain an indexed comparison');
    }
    const where = [], params = {}; context.appendDateRangeFilter(where, params, 'at', { month: '2024-02' });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events WHERE ' + where.join(' AND ')).get(params).count, 5);
  }
  db.exec(`CREATE TABLE customer(name TEXT,sales_rep TEXT);
    CREATE TABLE return_order(id INTEGER PRIMARY KEY,customer TEXT,sales_rep TEXT);
    INSERT INTO customer VALUES('Mixed Case Customer','Rep B'),('Other Customer','Rep C');
    INSERT INTO return_order VALUES(1,'Mixed Case Customer','Rep A'),(2,'Other Customer','Rep C');`);
  const query = actor => {
    const where = [], params = {}; context.appendMobileReturnActorFilter(where, params, actor);
    return db.prepare('SELECT id FROM return_order WHERE ' + where.join(' AND ') + ' ORDER BY id').all(params).map(row => row.id);
  };
  const capabilities = { canViewOrders: true, canViewCustomers: true };
  assert.deepEqual(query({ type: 'user', salesRepScope: [' Rep B '], capabilities }), [1], 'A scoped mobile user sees the assigned customer despite historical name case');
  assert.deepEqual(query({ type: 'salesRep', name: 'Rep B' }), [1]);
  assert.deepEqual(query({ type: 'customer', name: ' mixed case customer ' }), [1]);
  assert.deepEqual(query({ type: 'user', salesRepScope: [], capabilities }), []);
  assert.deepEqual(query({ type: 'user', salesRepScope: ['Rep D'], capabilities }), []);
  assert.deepEqual(query({ type: 'user', salesRepScope: ['Rep B'], capabilities: {} }), []);
  assert.deepEqual(query({ type: 'user', capabilities }), []);
  console.log('QUERY_FILTER_BOUNDARIES_PASS (ISO/millisecond/end-day ranges, indexed access, mobile return customer scope)');
} finally { db.close(); }
