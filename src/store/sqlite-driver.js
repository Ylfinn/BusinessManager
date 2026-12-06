'use strict';
const path = require('node:path');

function createSQLiteDriverSelector({ env = process.env, loadPrimary, loadBuiltin } = {}) {
  const primaryPath = path.resolve(__dirname, '../../vendor/native-sqlite/node_modules/better-sqlite3');
  loadPrimary ||= () => require(primaryPath);
  loadBuiltin ||= () => require('./maintenance-sqlite').MaintenanceSqlite;
  let selection, selectionMode;
  function probe(Database) {
    let handle;
    try {
      // better-sqlite3 loads its native addon in the constructor. Test that
      // capability using memory, never by catching errors from a real ledger.
      handle = new Database(':memory:');
      handle.prepare('SELECT 1 AS ready').get();
      return Database;
    } finally { if (handle?.open) handle.close(); }
  }
  function select() {
    const mode = env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE === '1' ? 'compatibility'
      : env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE === '1' ? 'builtin' : 'auto';
    if (selection && selectionMode === mode) return selection;
    selection = undefined;
    selectionMode = mode;
    if (env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE === '1') {
      selection = { Database: null, driver: 'sqljs', primaryAvailable: false, reason: 'Disk SQLite is explicitly disabled for compatibility testing.' };
      return selection;
    }
    let reason = '';
    if (env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE !== '1') {
      try {
        selection = { Database: probe(loadPrimary()), driver: 'better-sqlite3', primaryAvailable: true, reason: '' };
        return selection;
      } catch (error) { reason = error?.message || 'The primary SQLite module could not load.'; }
    } else reason = 'The built-in disk driver is explicitly selected for verification.';
    try {
      selection = { Database: probe(loadBuiltin()), driver: 'node:sqlite', primaryAvailable: false, reason };
      return selection;
    } catch (error) {
      const failure = new Error('No supported disk SQLite driver is available. Repair the installation before opening business data.');
      failure.code = 'SQLITE_DRIVER_UNAVAILABLE';
      failure.cause = error;
      throw failure;
    }
  }
  return {
    getDatabase: () => { const Database = select().Database; return Database ? require('../performance-trace').instrumentDriver(Database) : null; },
    status() {
      const value = select();
      return { active: value.Database ? 'native' : 'sqljs', driver: value.driver,
        nativeAvailable: Boolean(value.Database), primaryAvailable: value.primaryAvailable,
        fallbackReason: value.reason, nativeModulePath: primaryPath };
    }
  };
}

const defaultSelector = createSQLiteDriverSelector();
module.exports = { createSQLiteDriverSelector, getNativeDatabase: defaultSelector.getDatabase, nativeDriverStatus: defaultSelector.status };
