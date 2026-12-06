"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const journal = require("../shared/maintenance-journal");
const { acquireDatabaseLease, ownsExclusiveLease } = require("./database-maintenance-lease");
const COMMIT_KEY = "maintenance_restore_commit_id";
function failure(message) { return Object.assign(new Error(message), { code: "DATABASE_MAINTENANCE_RECOVERY_REQUIRED", status: 423 }); }
function fileHash(file) { return fs.existsSync(file) ? journal.hashFile(file) : null; }
function hasLogs(file) { return ["-wal", "-shm", "-journal"].some(suffix => fs.existsSync(file + suffix) && fs.statSync(file + suffix).size > 0); }
function readCommit(file) {
  if (!fs.existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(hasLogs(file) ? file : require("node:url").pathToFileURL(file).href + "?immutable=1", { readOnly: true });
    return db.prepare("SELECT value FROM app_meta WHERE key=?").get(COMMIT_KEY)?.value || null;
  } catch { return null; }
  finally { db?.close(); }
}
function durableCopy(source, destination) {
  journal.safePath(source); journal.safePath(destination);
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  const fd = fs.openSync(destination, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (fileHash(source) !== fileHash(destination)) throw failure("恢复副本未完整写入。");
}
function restoreOriginal(record) {
  if (fileHash(record.backupPath) !== record.sourceHash) throw failure("恢复前原库校验失败，禁止覆盖当前文件。");
  if (readCommit(record.databasePath) === record.id) throw failure("恢复已经提交，不能覆盖升级前副本。");
  const current = fileHash(record.databasePath);
  if (current === record.sourceHash) return journal.transition(record.databasePath, record.id, "restored");
  if (hasLogs(record.databasePath) || (current !== record.candidateHash && !(current === null && !record.commitIntent))) throw failure("当前账本已变化或提交状态不明，请保留文件进入维护核对。");
  const temporary = record.databasePath + ".recovery-" + crypto.randomUUID();
  durableCopy(record.backupPath, temporary);
  // Never remove the primary path first. Windows refuses an unsafe replacement
  // while an incompatible old process still has the SQLite file open.
  fs.renameSync(temporary, record.databasePath);
  return journal.transition(record.databasePath, record.id, "restored");
}
function recoverInterruptedRestore(databasePath, { lease = null, validateCurrent = null } = {}) {
  const pending = journal.readOperations(databasePath).find(row => row.kind === "restore" && !["committed", "restored"].includes(row.stage));
  if (!pending) return null;
  const owned = lease && ownsExclusiveLease(lease, databasePath);
  if (lease && !owned) throw failure("恢复缺少排他维护权限。");
  const held = owned ? lease : acquireDatabaseLease(databasePath, { exclusive: true });
  try {
    if (readCommit(databasePath) === pending.id) {
      if (validateCurrent) validateCurrent(databasePath);
      else {
        const db = new DatabaseSync(databasePath, { readOnly: true });
        try { if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").all().length) throw failure("已提交恢复的健康检查失败，禁止恢复旧库。"); }
        finally { db.close(); }
      }
      return journal.transition(databasePath, pending.id, "committed");
    }
    return restoreOriginal(pending);
  } catch (error) {
    try { journal.transition(databasePath, pending.id, "recovery-required", { failureCode: error.code || "RESTORE_INTERRUPTED" }); } catch {}
    throw error;
  } finally { if (!owned) held.close(); }
}
async function replaceDatabaseFromBackup({ databasePath, sourcePath, NativeSqlite, validate, prepareSchema = () => {}, prepareCandidate,
  assertContext = () => {}, beforeReplace = () => {}, reason = "restore", fault = () => {} }) {
  databasePath = journal.safePath(databasePath); sourcePath = journal.safePath(sourcePath);
  journal.assertBusinessWritesAllowed(databasePath); assertContext();
  const id = crypto.randomUUID(), candidatePath = databasePath + ".restore-" + id + ".tmp";
  const backupDirectory = path.join(path.dirname(databasePath), "backups", "maintenance", id);
  const backupPath = path.join(backupDirectory, "original.sqlite");
  let sourceDb, candidate, held, record;
  try {
    // Online backup captures a consistent source even when the selected SQLite
    // file has WAL. Do not copy only its primary file.
    sourceDb = new NativeSqlite(sourcePath, { readonly: true, fileMustExist: true });
    await sourceDb.backup(candidatePath); sourceDb.close(); sourceDb = null;
    assertContext();
    candidate = new NativeSqlite(candidatePath);
    candidate.pragma("journal_mode=DELETE");
    candidate.pragma("synchronous=FULL");
    candidate.pragma("foreign_keys=ON");
    prepareSchema(candidate);
    candidate.exec("BEGIN IMMEDIATE");
    try {
      prepareCandidate(candidate);
      candidate.exec("DELETE FROM app_meta WHERE key='maintenance_restore_commit_id'");
      candidate.prepare("INSERT INTO app_meta(key,value,updated_at) VALUES('maintenance_restore_pending_id',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(id);
      candidate.exec("COMMIT");
    }
    catch (error) { try { candidate.exec("ROLLBACK"); } catch {} throw error; }
    candidate.close(); candidate = null;
    const fd = fs.openSync(candidatePath, "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    validate(candidatePath,{pendingRestoreOperationId:id}); assertContext();
    await beforeReplace();
    held = acquireDatabaseLease(databasePath, { exclusive: true });
    // Close/checkpoint all writer state before the immutable physical copy.
    const original = new NativeSqlite(databasePath, { fileMustExist: true });
    let sourceRevision = 0, sourceGeneration = "", installationCommit = null, counters = [], sequences = [];
    let recoverySchema = null, recoveryColumns = [], recoveryRows = [];
    try {
      const checkpoint = original.pragma("wal_checkpoint(TRUNCATE)")[0];
      if (checkpoint?.busy) throw failure("数据库连接尚未释放，未执行恢复。");
      sourceRevision = original.prepare("SELECT revision FROM dashboard_revision WHERE id=1").get()?.revision || 0;
      sourceGeneration = original.prepare("SELECT value FROM app_meta WHERE key='ledger_generation'").get()?.value || "";
      installationCommit = original.prepare("SELECT value FROM app_meta WHERE key='maintenance_update_commit_id'").get()?.value || null;
      counters = original.prepare('SELECT * FROM business_no_counter').all();
      if (original.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get()) sequences = original.prepare('SELECT name,seq FROM sqlite_sequence').all();
      recoverySchema = original.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='admin_recovery'").get()?.sql || null;
      if (recoverySchema) {
        recoveryColumns = original.prepare('PRAGMA table_info(admin_recovery)').all().map(column => column.name);
        recoveryRows = original.prepare('SELECT * FROM admin_recovery ORDER BY user_id').all();
      }
    } finally { original.close(); }
    if (hasLogs(databasePath)) throw failure("数据库仍有未关闭日志，未执行恢复。");
    fs.mkdirSync(backupDirectory, { recursive: true });
    durableCopy(databasePath, backupPath);
    // Installation state belongs to this machine, not the restored business
    // backup. Keeping an old/foreign commit marker would make a legitimate
    // restore appear to have undone the installed program on the next launch.
    const localMetadata = new NativeSqlite(candidatePath, { fileMustExist: true });
    try {
      localMetadata.exec('BEGIN IMMEDIATE');
      // Recovery credentials and their attempt/lock state belong to this
      // machine. A business restore must not import an old or foreign ability.
      if (recoverySchema && !localMetadata.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_recovery'").get()) localMetadata.exec(recoverySchema);
      if (localMetadata.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_recovery'").get()) {
        localMetadata.prepare('DELETE FROM admin_recovery').run();
        if (recoveryRows.length) {
          const columns = recoveryColumns.map(name => '"' + name.replaceAll('"', '""') + '"').join(',');
          const insert = localMetadata.prepare('INSERT INTO admin_recovery(' + columns + ') VALUES(' + recoveryColumns.map(() => '?').join(',') + ')');
          for (const row of recoveryRows) insert.run(...recoveryColumns.map(name => row[name]));
        }
      }
      localMetadata.prepare("DELETE FROM app_meta WHERE key='maintenance_update_commit_id'").run();
      if (installationCommit) localMetadata.prepare("INSERT INTO app_meta(key,value,updated_at) VALUES('maintenance_update_commit_id',?,datetime('now'))").run(installationCommit);
      for (const row of counters) {
        if (!Number.isSafeInteger(row.max_no) || row.max_no < 0) throw failure('当前业务编号高水位无效，请核对后恢复。');
        const prior = localMetadata.prepare('SELECT prefix,business_date FROM business_no_counter WHERE counter_key=?').get(row.counter_key);
        if (prior && (prior.prefix !== row.prefix || prior.business_date !== row.business_date)) throw failure('原备份与当前编号归属冲突，不能猜测合并。');
        localMetadata.prepare(`INSERT INTO business_no_counter(counter_key,prefix,business_date,max_no,payload_json,updated_at) VALUES(?,?,?,?,?,?)
          ON CONFLICT(counter_key) DO UPDATE SET max_no=MAX(business_no_counter.max_no,excluded.max_no),
          payload_json=CASE WHEN excluded.max_no>business_no_counter.max_no THEN excluded.payload_json ELSE business_no_counter.payload_json END`)
          .run(row.counter_key,row.prefix,row.business_date,row.max_no,row.payload_json,row.updated_at);
      }
      for (const row of sequences) {
        if (!Number.isSafeInteger(row.seq) || row.seq < 0) throw failure('当前自增编号高水位无效，请核对后恢复。');
        const table = localMetadata.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(row.name);
        if (!table || !/\bAUTOINCREMENT\b/i.test(table.sql || '')) continue;
        const changed = localMetadata.prepare('UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name=?').run(row.seq,row.name);
        if (!Number(changed.changes)) localMetadata.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run(row.name,row.seq);
      }
      localMetadata.prepare("INSERT INTO app_meta(key,value,updated_at) VALUES('app_state_snapshot_dirty','1',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='1'").run();
      localMetadata.exec('COMMIT');
    } finally { localMetadata.close(); }
    const sealed = fs.openSync(candidatePath, 'r+'); try { fs.fsyncSync(sealed); } finally { fs.closeSync(sealed); }
    validate(candidatePath,{pendingRestoreOperationId:id}); assertContext();
    record = journal.prepareOperation(databasePath, { id, kind: "restore", sourceHash: fileHash(backupPath), candidateHash: fileHash(candidatePath),
      backupPath, previousPath: backupPath, candidatePath, sourceRevision, sourceGeneration, reason });
    fault("after-prepared"); assertContext();
    journal.transition(databasePath, id, "replacing");
    fs.renameSync(candidatePath, databasePath);
    fault("after-candidate-install");
    journal.transition(databasePath, id, "health-pending");
    validate(databasePath,{pendingRestoreOperationId:id});
    journal.transition(databasePath, id, "health-pending", { commitIntent: true });
    fault("before-database-commit");
    const commit = new NativeSqlite(databasePath, { fileMustExist: true });
    try {
      commit.exec("BEGIN IMMEDIATE");
      commit.prepare("INSERT INTO app_meta(key,value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(COMMIT_KEY, id);
      commit.prepare("DELETE FROM app_meta WHERE key='maintenance_restore_pending_id' AND value=?").run(id);
      commit.exec("COMMIT");
    } finally { commit.close(); }
    fault("after-database-commit");
    journal.transition(databasePath, id, "committed");
    return { restored: true, path: databasePath, operationId: id, safetyBackupPath: backupPath };
  } catch (error) {
    if (record) {
      try {
        const recovery = recoverInterruptedRestore(databasePath, { lease: held, validateCurrent: validate });
        if (recovery?.stage === "committed") return { restored: true, path: databasePath, operationId: id, safetyBackupPath: backupPath, recoveredAfterCommit: true };
      }
      catch (recoveryError) { error.recoveryError = recoveryError.message; error.recoveryBackupPath = backupPath; }
    }
    throw error;
  } finally {
    sourceDb?.close(); candidate?.close(); held?.close();
    if (!record && fs.existsSync(candidatePath)) fs.unlinkSync(candidatePath);
  }
}
module.exports = { replaceDatabaseFromBackup, recoverInterruptedRestore, readCommit, COMMIT_KEY };
