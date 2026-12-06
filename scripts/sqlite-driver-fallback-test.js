'use strict';
const assert = require('node:assert/strict');
const { createSQLiteDriverSelector } = require('../src/store/sqlite-driver');
const { MaintenanceSqlite } = require('../src/store/maintenance-sqlite');
const { registerMoneySql } = require('../src/store/money-sql');

let primaryAttempts = 0;
const selector = createSQLiteDriverSelector({ env: {}, loadPrimary() {
  primaryAttempts++;
  return class BrokenAddon { constructor() { throw Object.assign(new Error('test ABI mismatch'), { code: 'ERR_DLOPEN_FAILED' }); } };
}, loadBuiltin: () => MaintenanceSqlite });
const Database = selector.getDatabase();
assert.equal(selector.status().driver, 'node:sqlite');
assert.equal(selector.status().active, 'native');
assert.equal(selector.status().primaryAvailable, false);
assert.equal(selector.getDatabase(), Database);
assert.equal(primaryAttempts, 1);
const db = new Database(':memory:');
try {
  registerMoneySql(db, 'native');
  db.exec('CREATE TABLE value_test(value TEXT,currency TEXT,policy TEXT,period TEXT)');
  db.prepare('INSERT INTO value_test VALUES(?,?,?,?)').run('5000', 'NGN', 'currency-minor', '2026-01');
  db.prepare('INSERT INTO value_test VALUES(?,?,?,?)').run('5000', 'NGN', 'currency-minor', '2026-01');
  const row = db.prepare('SELECT money_sum(value) amount,money_sales_sum(value,currency,policy,period) posted FROM value_test').get();
  assert.equal(row.amount, 10000);
  assert.equal(row.posted, 10000);
  db.exec('BEGIN IMMEDIATE;INSERT INTO value_test VALUES(\'20\',\'USD\',\'currency-minor\',\'2026-01\');ROLLBACK');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM value_test').get().n, 2);
} finally { db.close(); }

const explicitCompatibility = createSQLiteDriverSelector({ env: { BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '1' },
  loadPrimary() { throw Error('Must not try primary'); }, loadBuiltin() { throw Error('Must not try builtin'); } });
assert.equal(explicitCompatibility.getDatabase(), null);
assert.equal(explicitCompatibility.status().active, 'sqljs');
const changingEnvironment = {};
const changeable = createSQLiteDriverSelector({ env: changingEnvironment, loadPrimary: () => MaintenanceSqlite, loadBuiltin: () => MaintenanceSqlite });
assert.equal(changeable.status().active, 'native');
changingEnvironment.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '1';
assert.equal(changeable.status().active, 'sqljs');
delete changingEnvironment.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE;
changingEnvironment.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
assert.equal(changeable.status().driver, 'node:sqlite');
assert.throws(() => createSQLiteDriverSelector({ env: {}, loadPrimary() { throw Error('Unavailable'); }, loadBuiltin() { throw Error('Unavailable'); } }).getDatabase(),
  error => error.code === 'SQLITE_DRIVER_UNAVAILABLE');
// Selection is a capability check only. A ledger open error must be surfaced
// by the chosen constructor and must never cause another driver to open it.
let fallbackAttempted = false;
class ValidModuleWithRejectedLedger extends MaintenanceSqlite {
  constructor(file, options) { if (file !== ':memory:') throw Object.assign(new Error('Corrupt ledger fixture'), { code: 'SQLITE_CORRUPT' }); super(file, options); }
}
const noBypass = createSQLiteDriverSelector({ env: {}, loadPrimary: () => ValidModuleWithRejectedLedger,
  loadBuiltin() { fallbackAttempted = true; return MaintenanceSqlite; } });
assert.throws(() => new (noBypass.getDatabase())('corrupt.sqlite'), error => error.code === 'SQLITE_CORRUPT');
assert.equal(fallbackAttempted, false);
console.log('SQLITE_DRIVER_FALLBACK_PASS');
