"use strict";
// Machine-local recovery evidence. Never included in a business JSON backup.
// This database is separate from the lease database: journal commits must stay
// durable while another connection holds the business maintenance lease.
// Electron's fs treats app.asar as a virtual directory. Maintenance hashes and
// path checks must inspect the physical archive and its real filesystem path.
let fs;
try { fs = require('original-fs'); } catch { fs = require('node:fs'); }
const path = require("node:path");
const crypto = require("node:crypto");
const TERMINAL = new Set(["committed", "restored"]);
const TRANSITIONS = {
  prepared: ["replacing", "health-pending", "recovery-required", "restored"],
  replacing: ["health-pending", "recovery-required", "restored"],
  "health-pending": ["committed", "recovery-required", "restored"],
  "recovery-required": ["replacing", "health-pending", "committed", "restored"],
  committed: [], restored: []
};
function failure(message, code = "DATABASE_MAINTENANCE_RECOVERY_REQUIRED") {
  return Object.assign(new Error(message), { code, status: 423 });
}
// Windows scanners/readers can briefly deny replacement of a metadata file.
// Never unlink the destination to make progress: retry the same durable temp
// file for at most 700ms, then preserve the caller's existing failure handling.
function renameMetadataFileWithRetry(source, destination) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 7) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}
function writeMetadataFileAtomic(filePath, content) {
  const target = safePath(path.resolve(filePath));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, content, { encoding: 'utf8' });
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor); descriptor = undefined;
    renameMetadataFileWithRetry(temporary, target);
  } catch (error) {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  return target;
}
function safePath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw failure("维护路径必须是可信绝对路径。");
  const absolute = path.resolve(value);
  let current = path.parse(absolute).root, existingPath = null, missingParts = [];
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
    if (stat) {
      if (stat.isSymbolicLink()) throw failure("维护路径不能经过符号链接或目录联接。");
      existingPath = current;
      missingParts = [];
    } else missingParts.push(part);
  }
  // Every existing ancestor is checked for links before canonicalizing once.
  // Append missing suffixes to the real existing prefix, preserving staging paths.
  return existingPath ? path.join(fs.realpathSync.native(existingPath), ...missingParts) : absolute;
}
function databaseKey(value) { const file=safePath(value);return process.platform==='win32'?file.toLowerCase():file; }
function hashFile(file) {
  const descriptor = fs.openSync(safePath(file), 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const hash = crypto.createHash('sha256');
  try {
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally { fs.closeSync(descriptor); }
}
function managedVersionSlot(root, slot, expectedVersion = '') {
  try {
    const resolved = safePath(path.resolve(slot)), versions = safePath(path.join(root, 'versions')), version = path.basename(resolved);
    if (databaseKey(path.dirname(resolved)) !== databaseKey(versions) || !/^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
      || (expectedVersion && expectedVersion !== version)) return false;
    const marker = JSON.parse(fs.readFileSync(safePath(path.join(resolved, '.business-manager-slot.json')), 'utf8'));
    return marker?.product === 'BusinessManager' && marker.layoutVersion === 1 && marker.version === version;
  } catch { return false; }
}
function removeManagedVersionSlot(root, slot, protectedPaths = []) {
  if (!managedVersionSlot(root, slot)) return false;
  const resolved = safePath(path.resolve(slot));
  const protectedKeys = protectedPaths.filter(Boolean).map(value => databaseKey(path.resolve(value)));
  if (protectedKeys.includes(databaseKey(resolved))) return false;
  const inspect = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (fs.lstatSync(file).isSymbolicLink()) throw failure('版本目录包含链接，已停止清理。');
      safePath(file);
      if (entry.isDirectory()) inspect(file);
    }
  };
  inspect(resolved);
  if (!managedVersionSlot(root, resolved) || protectedKeys.includes(databaseKey(resolved))) return false;
  fs.rmSync(resolved, { recursive: true, force: false });
  return true;
}
function journalPathFromResolvedDatabasePath(databasePath) { return path.join(path.dirname(databasePath), ".business-manager-maintenance-journal.sqlite"); }
function journalPath(databasePath) { return journalPathFromResolvedDatabasePath(safePath(databasePath)); }
function open(databasePath, create = false) {
  return openJournalFile(safePath(journalPath(databasePath)), create);
}
// Private synchronous callers validate the primary path and journal path once
// each. Never carry a resolved path or cached journal across requests.
function openJournalFile(file, create = false) {
  if (!fs.existsSync(file) && !create) return null;
  if (create) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new (require('node:sqlite').DatabaseSync)(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;");
    if (create) db.exec(`CREATE TABLE IF NOT EXISTS ledger_presence (
      database_path TEXT PRIMARY KEY, last_seen TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS maintenance_operation (
        id TEXT PRIMARY KEY, database_path TEXT NOT NULL, kind TEXT NOT NULL,
        stage TEXT NOT NULL, record_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS maintenance_operation_ledger ON maintenance_operation(database_path,stage);`);
    return db;
  } catch (error) { db.close(); throw failure("维护协调日志无法读取，请保留账本和日志后恢复。", error.code || "DATABASE_MAINTENANCE_RECOVERY_REQUIRED"); }
}
function readOperations(databasePath) {
  return readOperationsFromResolvedDatabasePath(safePath(databasePath));
}
function readOperationsFromResolvedDatabasePath(databasePath) {
  let db;
  try {
    db = openJournalFile(safePath(journalPathFromResolvedDatabasePath(databasePath)));
    if (!db) return [];
    return db.prepare("SELECT * FROM maintenance_operation ORDER BY updated_at,id").all().filter(row => databaseKey(row.database_path) === databaseKey(databasePath)).map(row => {
      const record = JSON.parse(row.record_json);
      if (record.version !== 1 || record.id !== row.id || databaseKey(record.databasePath) !== databaseKey(databasePath) || record.stage !== row.stage
          || !Object.hasOwn(TRANSITIONS, record.stage)) throw failure("维护协调记录不一致，不能推断恢复状态。");
      return record;
    });
  } catch (error) { if (error.code === "DATABASE_MAINTENANCE_RECOVERY_REQUIRED") throw error; throw failure("维护协调记录已损坏，不能自动初始化或覆盖账本。"); }
  finally { db?.close(); }
}
function recordPresence(databasePath) {
  databasePath = safePath(databasePath);
  if (!fs.existsSync(databasePath)) return;
  const db = open(databasePath, true);
  try {
    if (!db.prepare('SELECT database_path FROM ledger_presence').all().some(row=>databaseKey(row.database_path)===databaseKey(databasePath))) db.prepare("INSERT INTO ledger_presence(database_path,last_seen) VALUES(?,?) ON CONFLICT(database_path) DO NOTHING").run(databasePath, new Date().toISOString());
    for(const row of db.prepare("SELECT id,database_path,record_json FROM maintenance_operation WHERE stage='restored' AND kind='update'").all()) {
      if(databaseKey(row.database_path)!==databaseKey(databasePath))continue;
      const record=JSON.parse(row.record_json);
      if(record.sourceDataFormat!=='legacy-json'||record.jsonRebuilt===true)continue;
      record.jsonRebuilt=true;
      db.prepare('UPDATE maintenance_operation SET record_json=? WHERE id=?').run(JSON.stringify(record),row.id);
    }
  }
  finally { db.close(); }
}
function prepareOperation(databasePath, input) {
  databasePath = safePath(databasePath);
  if (!input || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.id || "") || !["update", "restore", "migration"].includes(input.kind)) throw failure("维护操作身份无效。");
  for (const key of ["sourceHash", "candidateHash"]) if (!/^[a-f0-9]{64}$/.test(input[key] || "")) throw failure("维护来源或候选校验值无效。");
  for (const key of ["backupPath", "candidatePath", "previousPath", "installRoot"]) if (input[key]) safePath(input[key]);
  const db = open(databasePath, true);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (db.prepare("SELECT database_path FROM maintenance_operation WHERE stage NOT IN ('committed','restored')").all().some(row=>databaseKey(row.database_path)===databaseKey(databasePath))) throw failure("已有未完成维护任务，请先恢复原任务。");
    const now = new Date().toISOString();
    const record = { ...input, version: 1, databasePath, stage: "prepared", createdAt: now, updatedAt: now };
    db.prepare("INSERT INTO ledger_presence(database_path,last_seen) VALUES(?,?) ON CONFLICT(database_path) DO NOTHING").run(databasePath, now);
    db.prepare("INSERT INTO maintenance_operation(id,database_path,kind,stage,record_json,updated_at) VALUES(?,?,?,?,?,?)")
      .run(record.id, databasePath, record.kind, record.stage, JSON.stringify(record), now);
    db.exec("COMMIT"); return record;
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
  finally { db.close(); }
}
function transition(databasePath, id, stage, patch = {}) {
  const db = open(databasePath);
  if (!db) throw failure("维护协调日志缺失。");
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM maintenance_operation WHERE id=?").get(id);
    if (!row || databaseKey(row.database_path)!==databaseKey(databasePath) || (row.stage !== stage && !TRANSITIONS[row.stage]?.includes(stage))) throw failure("维护阶段不允许此转换。");
    if (Object.keys(patch).some(key => ["id", "kind", "version", "databasePath", "sourceHash", "candidateHash", "attemptId", "installRoot", "generation", "sourceRevision", "backupPath", "previousPath"].includes(key))) throw failure("维护来源身份不能被改写。");
    const record = { ...JSON.parse(row.record_json), ...patch, stage, updatedAt: new Date().toISOString() };
    db.prepare("UPDATE maintenance_operation SET stage=?,record_json=?,updated_at=? WHERE id=? AND stage=?")
      .run(stage, JSON.stringify(record), record.updatedAt, id, row.stage);
    db.exec("COMMIT"); return record;
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
  finally { db.close(); }
}
function assertCanOpen(databasePath, { maintenance = false } = {}) {
  databasePath = safePath(databasePath);
  if (maintenance) return;
  assertCanOpenResolvedDatabasePath(databasePath);
}
// Synchronous write admission reuses this check only within its own call.
function assertCanOpenResolvedDatabasePath(databasePath) {
  const operations = readOperationsFromResolvedDatabasePath(databasePath);
  const pending = operations.find(row => !TERMINAL.has(row.stage));
  if (pending && pending.kind !== "update") throw failure("账本有未完成的恢复或迁移任务，请进入维护核对。禁止新建空账本。 ");
  // An existing but truncated primary is not a fresh installation. SQLite
  // accepts an empty file as a new database, which could silently replay an
  // older JSON snapshot after this ledger has already received new writes.
  if (fs.existsSync(databasePath)) {
    const stat = fs.statSync(databasePath);
    if (!stat.isFile() || stat.size < 100) throw failure("原有账本文件不完整，请进入维护恢复，不能重新初始化或回读旧 JSON。");
    const fd = fs.openSync(databasePath, 'r');
    try {
      const header = Buffer.alloc(16);
      if (fs.readSync(fd, header, 0, header.length, 0) !== 16 || !header.equals(Buffer.from('SQLite format 3\0'))) {
        throw failure("原有账本文件格式损坏，请进入维护恢复，不能重新初始化或回读旧 JSON。");
      }
    } finally { fs.closeSync(fd); }
  }
  if (!fs.existsSync(databasePath)) {
    const db = open(databasePath);
    try {
      if (db?.prepare("SELECT database_path FROM ledger_presence").all().some(row=>databaseKey(row.database_path)===databaseKey(databasePath))) {
        const last=operations.at(-1), json=path.join(path.dirname(databasePath),'business-manager.json');
        const restoredJson=last?.kind==='update'&&last.stage==='restored'&&last.sourceDataFormat==='legacy-json'&&last.jsonRebuilt!==true
          &&fs.existsSync(json)&&hashFile(json)===last.sourceHash&&fs.existsSync(last.backupPath)&&hashFile(last.backupPath)===last.sourceHash;
        if(!restoredJson)throw failure("原有账本文件缺失，请进入维护恢复，不能按新安装初始化。");
      }
    }
    finally { db?.close(); }
    const directory = path.dirname(databasePath), base = path.basename(databasePath);
    if (fs.existsSync(directory) && fs.readdirSync(directory).some(name => name.startsWith(base + ".restore-") || name.startsWith(base + ".migration-"))) throw failure("检测到未完成的账本替换文件，请先恢复原任务。");
  }
  return operations;
}
function installRoot() {
  if (process.env.BUSINESS_MANAGER_UPDATE_ROOT) return safePath(path.resolve(process.env.BUSINESS_MANAGER_UPDATE_ROOT));
  const directory = path.dirname(process.execPath);
  if (path.basename(path.dirname(directory)).toLowerCase() === "versions") return safePath(path.dirname(path.dirname(directory)));
  return fs.existsSync(path.join(directory, "pending-update.json")) ? safePath(directory) : null;
}
function assertBusinessWritesAllowed(databasePath) {
  const operations=assertCanOpenResolvedDatabasePath(safePath(databasePath));
  if (operations.some(row => !TERMINAL.has(row.stage))) throw failure("更新或恢复尚未提交，本次业务操作未写入。", "UPDATE_COMMIT_REQUIRED");
  if(process.env.BUSINESS_MANAGER_UPDATE_PENDING==='1'&&!operations.some(row=>row.kind==='update'&&row.attemptId===process.env.BUSINESS_MANAGER_UPDATE_ATTEMPT&&row.stage==='committed')) throw failure("启动器尚未持久确认本次更新，业务写入仍被封锁。", "UPDATE_COMMIT_REQUIRED");
  const root = installRoot();
  if (!root) return;
  const file = safePath(path.join(root, "pending-update.json"));
  if (!fs.existsSync(file)) return;
  let pending;
  try { pending = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw failure("更新记录无法验证，请进入维护检查。", "UPDATE_COMMIT_REQUIRED"); }
  if (!pending || !["committed", "rolled-back"].includes(pending.state)) throw failure("软件正在完成更新健康确认，请稍后再提交业务。", "UPDATE_COMMIT_REQUIRED");
  if (pending.journalOperationId) {
    const record = operations.find(row => row.id === pending.journalOperationId);
    if (!record || record.stage !== (pending.state === "committed" ? "committed" : "restored")) throw failure("更新提交证据不完整，业务写入仍被封锁。", "UPDATE_COMMIT_REQUIRED");
  }
}
module.exports = { safePath, databaseKey, hashFile, journalPath, readOperations, recordPresence, prepareOperation, transition, assertCanOpen, assertBusinessWritesAllowed, managedVersionSlot, removeManagedVersionSlot, renameMetadataFileWithRetry, writeMetadataFileAtomic };
