'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const engines = process.argv.includes('--builtin') ? ['builtin'] : process.argv.includes('--native') ? ['native'] : ['builtin', 'native'];
if (engines.includes('native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 45000
  });
  if (child.error) console.error(child.error.message);
  process.exit(child.status ?? 1);
}

const helper = require('./store-source-fixture.cjs');
const schema = fs.readFileSync(path.join(helper.repository, 'database/schema.sql'), 'utf8');
const previous = '2026-11-30', first = '2026-12-01', following = '2026-12-02';

function insert(db, table, row) {
  const columns = Object.keys(row);
  const bindings = Object.fromEntries(columns.map(column => ['$' + column, row[column]]));
  db.run(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${Object.keys(bindings).join(',')})`, bindings);
}

function order(db, id, date, { active = 1, amount = 100, quantity = 1, arrears = 0, rep = 'Alpha', deleted = null } = {}) {
  const payload = { id, orderNo: 'O' + id, date, customerId: 1, customer: 'Buyer', salesRep: rep, arrearsAmount: arrears };
  insert(db, 'sales_order', { id, order_no: payload.orderNo, order_date: date, accounting_date: active ? date : null,
    customer_id: 1, customer: 'Buyer', customer_key: 'buyer', sales_rep: rep, sales_rep_key: rep.toLowerCase(),
    quantity, order_amount: amount, payable_amount: amount, paid_amount: active ? amount - arrears : 0, arrears_amount: arrears,
    financial_effective: active, collection_processed: active, deleted_at: deleted, payload_json: JSON.stringify(payload) });
}

function payment(db, id, time, cash, deleted = null) {
  insert(db, 'order_payment', { order_id: id, order_no: 'O' + id, pay_time: time, recorded_action: 1,
    cash_amount: cash, amount: cash, deleted_at: deleted, payload_json: '{}' });
}

function observed(db, api, statementKind, operation) {
  const statements = [];
  const traced = Object.create(db);
  for (const method of ['run', 'exec']) {
    traced[method] = (sql, params) => {
      if (statementKind.test(sql)) statements.push({ sql, params });
      return db[method](sql, params);
    };
  }
  const result = operation(traced);
  assert.equal(statements.length, 1, `Expected exactly one production statement matching ${statementKind}`);
  const { sql, params } = statements[0];
  const plan = api.sqlRows(db, 'EXPLAIN QUERY PLAN ' + sql, params).map(row => row.detail);
  return { result, sql, params, plan };
}

function dailyCase(db, api) {
  order(db, 1, previous + ' 20:00:00', { active: 0, quantity: 2, arrears: 81 });
  order(db, 2, previous + ' 09:00:00', { amount: 40 });
  order(db, 3, first + ' 10:00:00', { amount: 12, arrears: 12, deleted: first + ' 20:00:00' });
  order(db, 4, following + ' 00:00:00', { amount: 30 });
  order(db, 5, previous, { active: 0, arrears: 100 });
  payment(db, 2, previous + 'T23:59:59.999Z', 30);
  payment(db, 2, first + ' 00:00:00', 10);
  payment(db, 3, first, 99, first + ' 19:59:59');
  payment(db, 4, following + ' 00:00:00', 30);
  insert(db, 'sales_order_item', { order_id: 3, order_no: 'O3', line_index: 0, quantity: 1, payload_json: '{}' });
  insert(db, 'financial_adjustment', { adjustment_no: 'DELETE-O3', adjustment_date: first, order_no: 'O3',
    order_amount: -12, payable_amount: -12, payload_json: JSON.stringify({ adjustmentType: 'order-delete' }) });
  for (const [id, source, date, value, deleted] of [
    [1, 'O1', previous, 19, null], [2, '', previous, 5, ''], [3, 'O2', first, 7, null],
    [4, 'O5', first, 71, null], [5, '', first, 89, first]
  ]) insert(db, 'return_order', { id, return_no: 'R' + id, source_order_no: source, return_date: date,
    quantity: 1, deduction_amount: value, deleted_at: deleted, payload_json: '{}' });

  const allDays = [previous, first, following];
  const read = () => api.sqlRows(db, 'SELECT * FROM daily_financial_summary ORDER BY summary_date');
  const rebuild = (target, dates) => api.rebuildPeriodSummaries(target, { dates });
  const dailyInsert = /^\s*INSERT\s+INTO\s+daily_financial_summary\b/i;
  rebuild(db, allDays);
  assert.deepEqual(read().map(row => [row.summary_date, row.order_count, row.returns_amount]),
    [[previous, 1, 5], [first, 0, 7], [following, 1, 0]], 'Uncollected source returns must not be recognized');

  const beforeCollection = read();
  rebuild(db, [previous]);
  rebuild(db, [first]);
  assert.deepEqual(read(), beforeCollection, 'Single-day plan also excludes a return before first collection');
  payment(db, 1, first + 'T00:00:00Z', 0);
  db.run("UPDATE sales_order SET financial_effective=1,collection_processed=1,accounting_date=$day WHERE id=1", { $day: first });
  const reference = observed(db, api, dailyInsert, target => rebuild(target, allDays));
  assert.doesNotMatch(reference.sql, /INDEXED BY idx_payment_time_active_cover/i, 'Multi-day control must not use the single-day hint');
  const expected = read();
  assert.deepEqual(expected.map(row => [row.summary_date, row.order_count, row.quantity, row.order_amount, row.payable_amount,
    row.arrears_amount, row.cash_amount, row.paid_amount, row.past_payment, row.returns_amount, row.returns_qty]), [
    [previous, 1, 1, 40, 40, 0, 30, 30, 0, 5, 1],
    [first, 1, 2, 100, 100, 81, 10, 0, 10, 26, 2],
    [following, 1, 1, 30, 30, 0, 30, 30, 0, 0, 0]
  ], 'Zero first collection recognizes the prior return on the collection day; delete and repayment keep their own effects');

  const orderIndexes = api.sqlRows(db, 'PRAGMA index_list(sales_order)').map(row => row.name);
  let ranges;
  for (const day of allDays) {
    db.run('DELETE FROM daily_financial_summary WHERE summary_date=$day', { $day: day });
    const { plan } = observed(db, api, dailyInsert, target => rebuild(target, [day]));
    const orderRange = plan.find(line => /^SEARCH sales_order USING (?:COVERING )?INDEX \S+.*accounting_date>\? AND accounting_date<\?/i.test(line));
    const payRange = plan.find(line => /^SEARCH p USING (?:COVERING )?INDEX idx_payment_time_active_cover\b.*pay_time>\? AND pay_time<\?/i.test(line));
    assert.ok(orderRange && orderIndexes.includes(orderRange.match(/INDEX (\S+)/i)[1]), `No existing order date range index for ${day}: ${plan.join('; ')}`);
    assert.ok(payRange, `No existing active-payment time range index for ${day}: ${plan.join('; ')}`);
    assert.deepEqual(read(), expected, 'Single-day rebuild must restore the whole row without changing neighboring days');
    ranges = [orderRange, payRange];
  }
  return { dates: allDays, dateRangePlans: ranges };
}

function pageCase(db, api) {
  order(db, 9, null);
  order(db, 8, previous, { arrears: -2, deleted: '' });
  order(db, 7, first, { rep: 'Beta' });
  order(db, 4, first);
  order(db, 5, following);
  order(db, 2, previous, { active: 0 });
  order(db, 3, previous, { deleted: following });
  order(db, 10, previous, { arrears: 11 });

  const pageQuery = (filters, page = 1) => observed(db, api, /^\s*SELECT\s+sales_order\.id\s*,[\s\S]*?\bAS page_date\s+FROM sales_order\b/i,
    target => api.listOrdersFromDb(target, 'orderManage', { page, pageSize: 3, filters }));
  const settled = { hasArrears: '否' };
  const ids = reading => reading.result.rows.map(row => row.id);
  const firstPage = pageQuery(settled);
  assert.deepEqual(ids(firstPage), [9, 8, 4], 'NULL date, negative arrears and equal-date id ordering');
  assert.equal(firstPage.result.total, 5);
  assert.equal(firstPage.result.summary.arrearsAmount, -2);
  assert.equal(firstPage.result.summary.currentArrears, 11, 'Unscoped global positive arrears is not the filtered header sum');
  const pageIndex = /\bINDEXED BY idx_order_financial_cover\b/i;
  assert.match(firstPage.sql, pageIndex);
  const readKeys = sql => api.sqlRows(db, sql, firstPage.params);
  assert.deepEqual(readKeys(firstPage.sql), readKeys(firstPage.sql.replace(pageIndex, '')), 'Same bound predicate must return the same ordered IDs and dates with and without the hint');
  assert.ok(firstPage.plan.some(line => /USING (?:COVERING )?INDEX idx_order_financial_cover\b/i.test(line)), firstPage.plan.join('; '));
  assert.ok(!firstPage.plan.some(line => /USE TEMP B-TREE.*ORDER BY/i.test(line)), firstPage.plan.join('; '));
  const nextPage = pageQuery(settled, 2), scoped = pageQuery({ ...settled, __scopeSalesReps: ['Beta'] }), owing = pageQuery({ hasArrears: '是' });
  assert.deepEqual(ids(nextPage), [7, 5]);
  assert.deepEqual(ids(scoped), [7]);
  assert.deepEqual(ids(owing), [10]);
  for (const control of [nextPage, scoped, owing]) assert.doesNotMatch(control.sql, pageIndex);
  return { firstPageIds: ids(firstPage), plan: firstPage.plan };
}

async function main() {
  const record = { name: 'legacy-return-access-paths', mode: 'V1-memory', engine: engines.join('+'),
    directory: helper.fixtureDirectory('legacy-return-access-paths'), checks: [],
    qualification: 'Production SQL on small relational V1 fixtures; validates result semantics and access paths, not IPC latency.' };
  const stability = helper.captureStability(['database/schema.sql', 'src/store.js', 'src/store/order-page-keys.js', 'src/store/financial-events.js'], [__filename]);
  let bodyError;
  try {
    const { api } = helper.compileStore('wrapNativeSqliteDatabase,sqlRows,rebuildPeriodSummaries,listOrdersFromDb', record.directory);
    for (const engine of engines) {
      const Driver = engine === 'native' ? require('../vendor/native-sqlite/node_modules/better-sqlite3') : require('../src/store/maintenance-sqlite').MaintenanceSqlite;
      for (const exercise of [dailyCase, pageCase]) {
        const db = api.wrapNativeSqliteDatabase(new Driver(':memory:'));
        try {
          db.run('PRAGMA temp_store=MEMORY');
          db.run(schema);
          insert(db, 'customer', { id: 1, name: 'Buyer', name_key: 'buyer', payload_json: '{}' });
          record.checks.push({ engine, name: exercise.name, ...exercise(db, api), passed: true });
        } finally { db.close(); }
      }
    }
    record.assertionsCompleted = true;
  } catch (error) { bodyError = error; }
  await helper.finalize(record, bodyError, () => {}, stability);
}

main().catch(error => helper.failEarly(error, 'legacy-return-access-paths'));
