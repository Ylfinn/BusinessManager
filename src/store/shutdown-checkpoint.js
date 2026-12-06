'use strict';

function checkpointResult(rows, { path, engine }) {
  const checkpoint = Array.isArray(rows) && rows.length === 1 ? rows[0] : {};
  const busy = Number(checkpoint.busy), log = Number(checkpoint.log), checkpointed = Number(checkpoint.checkpointed);
  const countersValid = ['busy', 'log', 'checkpointed'].every(key => ['number', 'bigint'].includes(typeof checkpoint[key]))
    && [busy, log, checkpointed].every(Number.isSafeInteger);
  const complete = countersValid && busy === 0
    && ((log >= 0 && checkpointed === log) || (log === -1 && checkpointed === -1));
  return { ok: complete, path, engine, checkpoint, quickCheck: [],
    integrityChecked: false,
    issues: complete ? [] : [`SQLite WAL checkpoint incomplete: busy=${String(checkpoint.busy)}, log=${String(checkpoint.log)}, checkpointed=${String(checkpoint.checkpointed)}`] };
}

function checkpointNativeDatabase(file, { Database, maintenanceLease = null, assertCurrent = () => {} } = {}) {
  const fs = require('node:fs'), path = require('node:path');
  const journal = require('../shared/maintenance-journal'), leases = require('./database-maintenance-lease');
  const databasePath = path.resolve(file);
  journal.assertCanOpen(databasePath, { maintenance: Boolean(maintenanceLease) });
  if (!fs.existsSync(databasePath)) throw Object.assign(new Error('SQLite store is unavailable.'), { code: 'DATABASE_NOT_FOUND' });
  if (maintenanceLease && !leases.ownsExclusiveLease(maintenanceLease, databasePath)) throw Object.assign(new Error('无效的数据库维护权限。'), { code: 'DATABASE_MAINTENANCE_BUSY' });
  const ownedLease = maintenanceLease ? null : leases.acquireDatabaseLease(databasePath);
  let db;
  try {
    assertCurrent();
    // Shutdown opens only an existing file. It performs no schema initialization,
    // data calibration, JSON loading, or full integrity scan.
    db = new Database(databasePath, { fileMustExist: true });
    db.pragma('busy_timeout=5000');
    db.pragma('synchronous=FULL');
    const rows = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all();
    assertCurrent();
    return checkpointResult(rows, { path: databasePath, engine: 'native' });
  } finally { try { db?.close(); } finally { ownedLease?.close(); } }
}

module.exports = { checkpointResult, checkpointNativeDatabase };
