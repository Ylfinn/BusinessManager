"use strict";
// Synthetic test adapter only; it never opens the application ledger.
const { DatabaseSync } = require('node:sqlite');
const { threadId } = require('node:worker_threads');
const { acquireDatabaseLease } = require('../../src/store/database-maintenance-lease');
const { rpcError } = require('../../src/store/rpc-protocol');
async function createStoreWorkerAdapter({ role, environment }) {
  const lease = acquireDatabaseLease(environment.databasePath);
  let db;
  try { db = new DatabaseSync(environment.databasePath, { readOnly: role === 'reader' }); }
  catch (error) { lease.close(); throw error; }
  if (role === 'writer') {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS identity(generation TEXT NOT NULL, revision INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS effect(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS receipt(generation TEXT NOT NULL, actor_key TEXT NOT NULL, method TEXT NOT NULL, operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL, result_json TEXT NOT NULL, revision INTEGER NOT NULL, error_json TEXT, PRIMARY KEY(generation,actor_key,method,operation_id)); CREATE TABLE IF NOT EXISTS auth_attempt(id INTEGER PRIMARY KEY CHECK(id=1), attempts INTEGER NOT NULL); INSERT OR IGNORE INTO auth_attempt VALUES(1,0);");
    if (!db.prepare('SELECT 1 FROM identity').get()) db.prepare('INSERT INTO identity VALUES(?,0)').run(environment.generation);
  }
  db.exec('PRAGMA busy_timeout=500');
  const identity = () => ({ ...db.prepare('SELECT generation,revision FROM identity').get() });
  const pause = (milliseconds, signal) => new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(); };
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(rpcError('DB_RPC_CANCELLED', 'Synthetic operation cancelled', { outcome: 'not-committed' })); };
    const timer = setTimeout(done, milliseconds); signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
  return { identity, initialize: async () => { if (environment.startDelayMs) await pause(environment.startDelayMs); return identity(); },
    authorize(request) { if (request.context.authorized === false) throw rpcError('FORBIDDEN', 'Synthetic authorization denied', { status: 403 }); },
    lookupReceipt(operation) {
      const row = db.prepare('SELECT * FROM receipt WHERE generation=? AND actor_key=? AND method=? AND operation_id=?')
        .get(operation.generation, operation.actorKey, operation.method, operation.id);
      return row ? { fingerprint: row.fingerprint, result: JSON.parse(row.result_json), error: row.error_json ? JSON.parse(row.error_json) : null,
        identity: { generation: row.generation, revision: row.revision } } : null;
    },
    async execute({ method, args, operation, actorKey, signal, assertCurrent, emitChunk, reportProgress }) {
      if (method === 'queryRuntimeIdentity') return { result: identity(), identity: identity(), committed: false };
      if (method === 'queryMutationReceipt') {
        const row = db.prepare('SELECT operation_id,revision FROM receipt WHERE operation_id=?').get(args[0]);
        return { result: row ? { ...row } : null, identity: identity(), committed: false };
      }
      if (method === 'queryFinanceReportData') {
        for (let i = 0; i < 3; i++) await emitChunk({ sequence: i, rows: [{ value: i }] });
        return { result: { streamed: 3 }, identity: identity(), committed: false };
      }
      if (method === 'queryBusinessBackupFile') {
        const options = args[0] || {};
        reportProgress(options.oversize ? { message: 'x'.repeat(65537) } : { phase: 'read', rows: 0 });
        for (let rows = 1; rows < 100; rows++) reportProgress({ phase: 'read', rows });
        await pause(120, signal);
        reportProgress({ phase: 'read', rows: 100 });
        return { result: { exported: 100 }, identity: identity(), committed: false };
      }
      if (method === 'queryDatabaseList') {
        const options = args[0] || {};
        if (options.delayMs) await pause(options.delayMs, signal);
        if (options.spinMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.spinMs);
        assertCurrent();
        return { result: { rows: db.prepare('SELECT * FROM effect ORDER BY id').all().map(row => ({ ...row })),
          attempts: db.prepare('SELECT attempts FROM auth_attempt WHERE id=1').get().attempts, threadId }, identity: identity(), committed: false };
      }
      if (method === 'recoverAdminPasswordInDatabase') {
        db.exec('BEGIN IMMEDIATE');
        let error;
        try {
          db.exec('UPDATE auth_attempt SET attempts=attempts+1; UPDATE identity SET revision=revision+1');
          const count = db.prepare('SELECT attempts FROM auth_attempt WHERE id=1').get().attempts, current = identity();
          error = rpcError(count >= 3 ? 'ADMIN_RECOVERY_LOCKED' : 'ADMIN_RECOVERY_INVALID', 'Synthetic recovery credential rejected',
            { status: 401, outcome: 'committed', ...current });
          db.prepare('INSERT INTO receipt VALUES(?,?,?,?,?,?,?,?)').run(current.generation, actorKey, method, operation.id, operation.fingerprint,
            'null', current.revision, JSON.stringify({ code: error.code, message: error.message, status: error.status }));
          assertCurrent(); db.exec('COMMIT');
        } catch (failure) { db.exec('ROLLBACK'); failure.outcome = 'not-committed'; throw failure; }
        if (args[0]?.replyDelayMs) await pause(args[0].replyDelayMs);
        if (args[0]?.missingCommitIdentity) { delete error.generation; delete error.revision; }
        throw error;
      }
      if (method !== 'mutateActionInDatabase') throw rpcError('TEST_METHOD', 'Unsupported synthetic method', { outcome: 'not-committed' });
      const payload = args[1] || {};
      if (payload.delayMs) await pause(payload.delayMs, signal);
      assertCurrent();
      let result, committedIdentity;
      db.exec('BEGIN IMMEDIATE');
      try {
        const insert = db.prepare('INSERT INTO effect(value) VALUES(?)').run(payload.value || 'effect');
        db.exec('UPDATE identity SET revision=revision+1');
        committedIdentity = identity();
        result = { id: Number(insert.lastInsertRowid), value: payload.value || 'effect' };
        if (operation) db.prepare('INSERT INTO receipt VALUES(?,?,?,?,?,?,?,?)')
          .run(committedIdentity.generation, actorKey, method, operation.id, operation.fingerprint, JSON.stringify(result), committedIdentity.revision, null);
        if (payload.failBeforeCommit) throw rpcError('TEST_ROLLBACK', 'Synthetic rollback');
        if (payload.pauseBeforeCommitMs) {
          require('node:fs').writeFileSync(environment.databasePath + '.before-commit', 'held');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, payload.pauseBeforeCommitMs);
        }
        assertCurrent();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); error.outcome = 'not-committed'; throw error; }
      if (payload.crashAfterCommit) process.exit(42);
      // Deliberately ignore cancellation after COMMIT: the result can be lost,
      // but an already committed transaction must not be re-executed.
      if (payload.replyDelayMs) await pause(payload.replyDelayMs);
      return { result, identity: committedIdentity, committed: true };
    },
    close() { try { db.close(); } finally { lease.close(); } }
  };
}
module.exports = { createStoreWorkerAdapter };
