'use strict';
// File-based backup work uses its own disk connection, never the live store
// singleton or an in-memory sql.js copy of the database image.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const journal = require('../shared/maintenance-journal');
const quoted = value => '"' + String(value).replaceAll('"', '""') + '"';
const parameters = values => Array.isArray(values) ? values : Object.fromEntries(Object.entries(values || {}).map(([name, value]) => [name.replace(/^[$:@]/, ''), value]));

function openNativeDatabase(file, { readonly = false, Database = null } = {}) {
  if (file !== ':memory:') {
    file = journal.safePath(path.resolve(file));
    if (readonly && !fs.existsSync(file)) throw new Error('备份数据库副本不存在。');
  }
  Database ||= require('./sqlite-driver').getNativeDatabase() || require('./maintenance-sqlite').MaintenanceSqlite;
  const nativePath = process.platform === 'win32' && file !== ':memory:' && file.length >= 230 ? path.toNamespacedPath(file) : file;
  const native = new Database(nativePath, { readonly, fileMustExist: readonly });
  const call = (statement, method, values = {}) => {
    const params = parameters(values);
    return Array.isArray(params) ? statement[method](...params) : Object.keys(params).length ? statement[method](params) : statement[method]();
  };
  const db = {
    __engine: 'native', __readOnly: readonly, native,
    run(sql, values = {}) {
      if (Array.isArray(values) ? values.length : Object.keys(values || {}).length) return call(native.prepare(sql), 'run', values);
      native.exec(sql);
      return { changes: Number(native.prepare('SELECT changes() AS n').get().n) };
    },
    exec(sql, values = {}) {
      const statement = native.prepare(sql);
      const columns = statement.columns().map(column => column.name);
      if (!columns.length) { call(statement, 'run', values); return []; }
      const result = call(statement, 'all', values);
      return [{ columns, values: result.map(row => columns.map(column => row[column])) }];
    },
    prepare(sql) {
      const statement = native.prepare(sql);
      let values = {}, iterator = null, current = null;
      return {
        bind(next = {}) { values = next; iterator?.return?.(); iterator = null; return true; },
        step() { iterator ||= call(statement, 'iterate', values); const next = iterator.next(); current = next.value; return !next.done; },
        getAsObject() { return current; },
        free() { iterator?.return?.(); iterator = null; current = null; }
      };
    },
    iterate(sql, values = {}) { return call(native.prepare(sql), 'iterate', values); },
    async backup(destination, options = {}) {
      if (process.platform === 'win32' && destination.length >= 230) destination = path.toNamespacedPath(destination);
      const progress = value => { options.signal?.throwIfAborted(); options.onProgress?.({ phase:'copying-database', ...value, producerAt:performance.timeOrigin + performance.now() }); };
      options.signal?.throwIfAborted();
      const sourcePages = Number(native.pragma('page_count', { simple:true }));
      progress({ totalPages:sourcePages, remainingPages:sourcePages, phaseStarted:true });
      const result = native.db?.constructor?.name === 'DatabaseSync'
        ? await require('node:sqlite').backup(native.db, destination, { rate:1000, progress })
        : await native.backup(destination, { progress: value => { progress(value); return 1000; } });
      options.signal?.throwIfAborted();
      const totalPages = typeof result === 'number' ? result : Number(result?.totalPages ?? sourcePages);
      progress({ totalPages, remainingPages:0, phaseComplete:true });
      return result;
    },
    close() { native.close(); }
  };
  try {
    native.pragma('busy_timeout=5000');
    native.pragma('cache_size=-20000');
    native.pragma('temp_store=FILE');
    native.pragma('foreign_keys=ON');
    if (readonly) native.pragma('query_only=ON');
    else { native.pragma('journal_mode=DELETE'); native.pragma('synchronous=FULL'); }
    require('./money-sql').registerMoneySql(native, 'native');
    return db;
  } catch (error) { db.close(); throw error; }
}

function sqlRows(db, sql, values = {}) {
  const result = db.exec(sql, values)[0];
  return result ? result.values.map(values => Object.fromEntries(result.columns.map((name, index) => [name, values[index]]))) : [];
}
function openImmutableDatabase(file) {
  class ImmutableDatabase extends (require('./maintenance-sqlite').MaintenanceSqlite) {
    constructor(source,options) { super(require('node:url').pathToFileURL(source).href+'?immutable=1',{...options,readonly:true,fileMustExist:false}); }
  }
  return openNativeDatabase(file,{readonly:true,Database:ImmutableDatabase});
}
const scalar = (db, sql, values = {}, fallback = null) => Object.values(sqlRows(db, sql, values)[0] || {})[0] ?? fallback;

function tableOrder(db, table) {
  const definition = String(scalar(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name=$name", { $name: table }, ''));
  if (!definition) throw new Error('备份关系表不存在：' + table);
  if (!/\bWITHOUT\s+ROWID\b/i.test(definition)) return 'rowid';
  const keys = sqlRows(db, 'PRAGMA table_info(' + quoted(table) + ')').filter(row => row.pk).sort((a, b) => a.pk - b.pk);
  if (!keys.length) throw new Error('无 rowid 的备份表缺少主键：' + table);
  return keys.map(row => quoted(row.name)).join(',');
}

function tableFingerprint(db, table, { columns = null, onProgress = null, batchSize = 1000, signal = null } = {}) {
  columns ||= sqlRows(db, 'PRAGMA table_info(' + quoted(table) + ')').map(column => column.name);
  const hash = crypto.createHash('sha256');
  const canonical = require('./business-backup').canonicalJson;
  let count = 0;
  hash.update('[');
  for (const row of db.iterate('SELECT ' + columns.map(quoted).join(',') + ' FROM ' + quoted(table) + ' ORDER BY ' + tableOrder(db, table))) {
    if (count) hash.update(',');
    hash.update(canonical(row)); count += 1;
    if (count % batchSize === 0) { signal?.throwIfAborted(); onProgress?.({ phase: 'fingerprinting', table, rows: count }); }
  }
  hash.update(']');
  return { table, columns, count, checksum: hash.digest('hex') };
}

function assertSealedDatabase(file, expectedHash) {
  file = journal.safePath(path.resolve(file));
  if (!fs.statSync(file).isFile()) throw new Error('迁移来源必须是数据库文件。');
  if (!/^[a-f0-9]{64}$/.test(String(expectedHash || ''))) throw new Error('迁移来源缺少物理副本哈希。');
  for (const suffix of ['-wal', '-journal']) if (fs.existsSync(file + suffix) && fs.statSync(file + suffix).size) throw new Error('迁移来源仍含未关闭日志，请重新创建一致副本。');
  if (journal.hashFile(file) !== expectedHash) throw new Error('迁移来源物理副本已改变。');
  return file;
}

async function assertSealedDatabaseAsync(file, expectedHash, signal) {
  file = journal.safePath(path.resolve(file));
  if (!fs.statSync(file).isFile()) throw new Error('迁移来源必须是数据库文件。');
  if (!/^[a-f0-9]{64}$/.test(String(expectedHash || ''))) throw new Error('迁移来源缺少物理副本哈希。');
  for (const suffix of ['-wal', '-journal']) if (fs.existsSync(file + suffix) && fs.statSync(file + suffix).size) throw new Error('迁移来源仍含未关闭日志，请重新创建一致副本。');
  if (await hashFileStreaming(file, { signal }) !== expectedHash) throw new Error('迁移来源物理副本已改变。');
  return file;
}

function cleanupVerifiedBackupSidecars(destination) {
  destination = journal.safePath(path.resolve(destination));
  for (const suffix of ['-wal','-journal']) {
    const file = journal.safePath(destination + suffix);
    if (fs.existsSync(file) && fs.statSync(file).size > 0) throw Object.assign(new Error('数据库副本仍有非空日志，不能作为已封存备份发布。'), { code:'BACKUP_COPY_LOGS_REMAIN' });
  }
  // A readonly integrity check can create an empty WAL and a nonempty shared
  // memory index for a WAL-mode header. With all verification connections now
  // closed and no nonempty journal, these sidecars contain no pending writes.
  for (const suffix of ['-wal','-shm','-journal']) {
    const file = journal.safePath(destination + suffix);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}

async function copyDatabaseConsistent(source, destination, { expectedHash = null, onProgress = null, signal = null } = {}) {
  signal?.throwIfAborted();
  source = expectedHash ? await assertSealedDatabaseAsync(source, expectedHash, signal) : journal.safePath(path.resolve(source));
  destination = journal.safePath(path.resolve(destination));
  if (source === destination || fs.existsSync(destination)) throw new Error('数据库副本目标必须是新的独立文件。');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  // Reserve ownership before the native backup API (which otherwise accepts
  // existing files). A concurrent caller must never overwrite or clean ours.
  const reservation = fs.openSync(destination, 'wx', 0o600); fs.closeSync(reservation);
  try {
    const db = openNativeDatabase(source, { readonly: true });
    try { onProgress?.({ phase: 'copying-database' }); await db.backup(destination, {onProgress, signal}); signal?.throwIfAborted(); }
    finally { db.close(); }
    await require('./backup-integrity-process').verifyBackupIntegrity(destination, { signal, onProgress });
    cleanupVerifiedBackupSidecars(destination);
    if (expectedHash) await assertSealedDatabaseAsync(source, expectedHash, signal);
    onProgress?.({phase:'hashing-database'}); signal?.throwIfAborted();
    return { path: destination, fileBytes: fs.statSync(destination).size, fileSha256: await hashFileStreaming(destination, { signal, onProgress }) };
  } catch (error) {
    // The destination was required to be new. An interrupted native backup can
    // leave a truncated file, which must not be reused as a sealed artifact.
    const pending = ['-wal','-journal'].some(suffix => fs.existsSync(journal.safePath(destination+suffix)) && fs.statSync(destination+suffix).size > 0);
    if (pending) throw error;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const incomplete = journal.safePath(destination + suffix);
      if (fs.existsSync(incomplete)) fs.unlinkSync(incomplete);
    }
    throw error;
  }
}

async function hashFileStreaming(file, { signal, onProgress = null } = {}) {
  signal?.throwIfAborted();
  const totalBytes = onProgress ? fs.statSync(file).size : null;
  let bytes = 0;
  onProgress?.({ phase: 'hashing-database', bytes, totalBytes });
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024, ...(signal ? { signal } : {}) });
  const completion = require('node:stream/promises').finished(stream); completion.catch(() => {});
  const hash = crypto.createHash('sha256');
  try {
    for await (const chunk of stream) { signal?.throwIfAborted(); hash.update(chunk); bytes += chunk.length; onProgress?.({ phase: 'hashing-database', bytes, totalBytes }); }
    signal?.throwIfAborted();
    const digest = hash.digest('hex');
    onProgress?.({ phase: 'hashing-database', bytes, totalBytes, phaseComplete: true });
    return digest;
  } finally { stream.destroy(); await completion.catch(() => {}); }
}

function nonBusinessSnapshotTables() {
  return new Set([
    ...require('./money-projection-support').AUXILIARY_TABLES,
    'money_financial_event', 'money_goods_event', ...require('./worker-control').LOCAL_OPERATION_TABLES
  ]);
}

module.exports = { openNativeDatabase, openImmutableDatabase, sqlRows, scalar, quoted, tableOrder, tableFingerprint, assertSealedDatabase,
  copyDatabaseConsistent, cleanupVerifiedBackupSidecars, nonBusinessSnapshotTables, hashFile: journal.hashFile, hashFileStreaming };
