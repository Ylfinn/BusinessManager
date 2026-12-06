'use strict';
const fs = require('node:fs'), path = require('node:path');
const journal = require('../shared/maintenance-journal');
function databaseIdentity(db, scalar, sourcePath = '') {
  return {
    sourcePath: sourcePath ? path.resolve(sourcePath) : '',
    ledgerGeneration: String(scalar(db, "SELECT value FROM app_meta WHERE key='ledger_generation'", {}, '')),
    amountFormatVersion: Number(scalar(db, "SELECT value FROM app_meta WHERE key='amount_format_version'", {}, '1')),
    schemaVersion: Number(scalar(db, "SELECT value FROM app_meta WHERE key='relational_schema_version'", {}, '0')),
    revision: Number(scalar(db, 'SELECT revision FROM dashboard_revision WHERE id=1', {}, 0))
  };
}
function sameLedger(left, right) {
  return Boolean(left?.ledgerGeneration && right?.ledgerGeneration && left.ledgerGeneration === right.ledgerGeneration
    && left.amountFormatVersion === right.amountFormatVersion && left.schemaVersion === right.schemaVersion
    && (!left.sourcePath || !right.sourcePath || left.sourcePath === right.sourcePath));
}
function inspectBackupIdentity(file, sourcePath = '') {
  const native = require('./backup-native');
  const db = native.openNativeDatabase(file, { readonly: true });
  try {
    const scalar = (database, sql, params, fallback) => Object.values(native.sqlRows(database, sql, params)[0] || {})[0] ?? fallback;
    return databaseIdentity(db, scalar, sourcePath);
  } finally { db.close(); }
}
function readAutomaticBackupState(directory) {
  const file = journal.safePath(path.join(directory, 'status.json'));
  let stored = { status: 'not-started' };
  if (fs.existsSync(file)) {
    if (fs.statSync(file).size > 64 * 1024) throw new Error('自动备份状态文件过大。');
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const disk = fs.statfsSync(directory);
  return { ...stored, availableBytes: Number(BigInt(disk.bavail) * BigInt(disk.bsize)), directory };
}
function writeAutomaticBackupState(directory, state) {
  fs.mkdirSync(directory, { recursive: true });
  const target = journal.safePath(path.join(directory, 'status.json'));
  journal.writeMetadataFileAtomic(target, JSON.stringify({ version: 1, ...state, updatedAt: new Date().toISOString() }));
}
module.exports = { readAutomaticBackupState, writeAutomaticBackupState, databaseIdentity, sameLedger, inspectBackupIdentity };
