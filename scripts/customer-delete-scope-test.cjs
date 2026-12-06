'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' }); process.exit(child.status ?? 1);
}
const helper = require('./store-source-fixture.cjs');
const snapshot = helper.captureStability(['src/main.js', 'src/store.js', 'src/shared/mobile-order.js'], [__filename]);
const record = { name: 'customer-delete-scope', engine: process.argv.includes('--native') ? 'better-sqlite3' : process.argv.includes('--builtin') ? 'node:sqlite' : 'sql.js', directory: helper.fixtureDirectory('customer-delete-scope'), checks: [],
  qualification: 'Actual trusted-scope and preflight SQL helpers plus shared deletion on isolated historical duplicate/Unicode inputs; no real login/GUI claim.' };
let db;
function check(name, fn) { try { fn(); record.checks.push({ name, passed: true }); } catch (error) { record.checks.push({ name, passed: false, message: error.message }); } }
(async () => {
  let bodyError;
  try {
    const { api } = helper.compileStore('wrapNativeSqliteDatabase,mutationScopeStateFromDb,assertDeletePreflightScopeFromDb,customerDeleteBlockReasonFromDb', record.directory);
    if (record.engine === 'sql.js') { const SQL = await helper.sqlJs(); db = new SQL.Database(); }
    else {
      const Native = process.argv.includes('--native') ? require('../vendor/native-sqlite/node_modules/better-sqlite3') : require('../src/store/maintenance-sqlite').MaintenanceSqlite;
      db = api.wrapNativeSqliteDatabase(new Native(':memory:'));
    }
    db.run(fs.readFileSync(path.join(helper.repository, 'database/schema.sql'), 'utf8'));
    const normalizeName = value => String(value || '').trim().toLowerCase();
    if (db.native) db.native.function('person_name_key', { deterministic: true }, normalizeName); else db.create_function('person_name_key', normalizeName);
    const insert = (table, row) => { const columns = Object.keys(row), params = Object.fromEntries(columns.map(column => ['$' + column, row[column]]));
      db.run('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + columns.map(column => '$' + column).join(',') + ')', params); };
    const customers = [{ id: 1, name: 'Scope Buyer', salesRep: 'Inside' }, { id: 2, name: 'scope buyer', salesRep: 'Outside' }];
    for (const row of customers) insert('customer', { id: row.id, name: row.name, name_key: row.name.toLowerCase(), sales_rep: row.salesRep,
      sales_rep_key: row.salesRep.toLowerCase(), payload_json: JSON.stringify(row) });
    const shared = require('../src/shared/mobile-order'), data = { customers: structuredClone(customers) };
    shared.applyDesktopCustomerDeleteMutation(data, { id: 1, actor: 'admin' });
    check('The historical same-name deletion set contains both persisted IDs', () => assert.equal(data.customers.length, 0));
    const scope = api.mutationScopeStateFromDb(db, 'desktop-customer-delete', { id: 1 });
    check('ID-only trusted scope includes every actual same-name deletion row', () => assert.deepEqual(scope.customers.map(row => row.id), [1, 2]));
    check('Trusted Inside-only scope rejects the Outside duplicate before deletion', () => assert.throws(() =>
      api.assertDeletePreflightScopeFromDb(db, 'desktop-customer-delete', { id: 1, scopeSalesReps: ['Inside'] }), { code: 'DATA_SCOPE_FORBIDDEN' }));
    const main = fs.readFileSync(path.join(helper.repository, 'src/main.js'), 'utf8'), context = {
      desktopSalesRepScope: () => ['Inside'], desktopRowInSalesRepScope: (_session, row) => row.salesRep === 'Inside',
      authError: (code, message, status) => Object.assign(new Error(message), { code, status }) };
    vm.createContext(context);
    for (const name of ['findBusinessRow', 'assertMutationDataScope']) {
      const source = main.match(new RegExp('function ' + name + '\\([^]*?\\n\\}'))?.[0]; assert(source); vm.runInContext(source, context);
    }
    check('Main checks every actual same-name customer scope', () => assert.throws(() =>
      context.assertMutationDataScope({}, 'desktop-customer-delete', { id: 1 }, { customers }), { code: 'DATA_SCOPE_FORBIDDEN' }));
    const owned = customers.map(row => ({ ...row, salesRep: 'Inside' }));
    check('Main permits a valid second ID with the same historical name when the whole group is owned', () =>
      context.assertMutationDataScope({}, 'desktop-customer-delete', { id: 2, name: 'scope buyer' }, { customers: owned }));
    insert('customer', { id: 3, name: 'Å Buyer', name_key: 'å buyer', sales_rep: 'Inside', sales_rep_key: 'inside', payload_json: '{}' });
    insert('sales_order', { id: 1, order_no: 'UNICODE-1', order_date: '2020-01-01', customer: 'å buyer', customer_key: 'å buyer', customer_id: 3,
      sales_rep: 'Inside', sales_rep_key: 'inside', quantity: 1, order_amount: 100, payable_amount: 100, arrears_amount: 100, financial_effective: 0, payload_json: '{}' });
    const byName = api.customerDeleteBlockReasonFromDb(db, { name: 'å buyer' });
    check('Unicode name lookup finds the same authoritative customer', () => assert.equal(byName.id, 3));
    const byId = api.customerDeleteBlockReasonFromDb(db, { id: 3 });
    check('Unpaid Unicode snapshot history blocks deletion by ID and by name', () => { assert.equal(byName.counts.orders, 1); assert.equal(byId.counts.orders, 1); });
    check('Unused row/customer hints cannot expand the actual deletion scope', () => {
      const hinted = api.mutationScopeStateFromDb(db, 'desktop-customer-delete', { id: 1, name: 'Å Buyer', customerId: 3, rows: [{ customerId: 3 }] });
      assert.deepEqual(hinted.customers.map(row => row.id), [1, 2]);
    });
    const conflict = { customers: [{ id: 1, name: 'Other Buyer' }, { id: 2, name: 'Chosen Buyer' }] };
    shared.applyDesktopCustomerDeleteMutation(conflict, { id: 2, name: 'Other Buyer', actor: 'admin' });
    check('A persisted ID wins over a conflicting supplied name just as SQL preflight does', () => assert.deepEqual(conflict.customers.map(row => row.id), [1]));
    record.assertionsCompleted = true;
    if (record.checks.some(row => !row.passed)) throw new Error(record.checks.filter(row => !row.passed).length + ' customer deletion scope checks failed');
  } catch (error) { bodyError = error; }
  finally { await helper.finalize(record, bodyError, async () => db?.close(), snapshot); }
})().catch(error => helper.failEarly(error, 'customer-delete-scope'));
