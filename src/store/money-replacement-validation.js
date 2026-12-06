'use strict';
const native = require('./backup-native');
const { MaintenanceSqlite } = require('./maintenance-sqlite');

// The maintenance lease and absence of journals make these reads immutable.
// SQLite must not create WAL/SHM beside the installed file while checking it.
class ImmutableMaintenanceSqlite extends MaintenanceSqlite {
  constructor(file, options) {
    super(require('node:url').pathToFileURL(file).href + '?immutable=1', { ...options, readonly:true, fileMustExist:false });
  }
}
function openImmutable(file) { return native.openNativeDatabase(file, { readonly:true, Database:ImmutableMaintenanceSqlite }); }
function evidenceFromQuery(one) {
  return {
    control:one('SELECT * FROM money_migration_control WHERE singleton=1'),
    generation:one("SELECT value FROM app_meta WHERE key='ledger_generation'")?.value,
    amountFormatVersion:one("SELECT value FROM app_meta WHERE key='amount_format_version'")?.value,
    schemaVersion:one('SELECT MAX(version) AS version FROM schema_migrations')?.version,
    quickCheck:one('PRAGMA quick_check')?.quick_check,
    foreignKeyViolation:Boolean(one('PRAGMA foreign_key_check'))
  };
}
function readEvidence(file) {
  const db = openImmutable(file);
  try { return evidenceFromQuery(sql => db.native.prepare(sql).get()); }
  finally { db.close(); }
}
module.exports = { openImmutable, evidenceFromQuery, readEvidence };
