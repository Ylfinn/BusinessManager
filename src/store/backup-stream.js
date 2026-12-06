'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const backup = require('./business-backup');
const native = require('./backup-native');
const journal = require('../shared/maintenance-journal');
const ARRAY_SOURCE = Symbol('backup-array-source');
const FILE_SOURCE = Symbol('backup-canonical-file-source');
const REPLAY_SOURCE = Symbol('backup-checked-replay-source');

function sourceChanged(location) {
  return Object.assign(new Error('备份来源在重复读取期间发生变化：' + location), { code: 'BACKUP_SOURCE_CHANGED' });
}
function checkedReplaySource(value, { expected = null, filterKey = null } = {}) {
  return { [REPLAY_SOURCE]: true, value, expected, filterKey };
}

function arraySource(factory, map = value => value) {
  if (typeof factory !== 'function') throw new TypeError('A backup array source requires an iterator factory.');
  return { [ARRAY_SOURCE]: true, factory, map };
}
async function* iterateArraySource(value) {
  if (value?.[ARRAY_SOURCE]) {
    for await (const row of value.factory()) yield value.map(row);
  } else if (value && (typeof value[Symbol.iterator] === 'function' || typeof value[Symbol.asyncIterator] === 'function')) {
    for await (const row of value) yield row;
  } else throw new TypeError('A normalized backup array requires an iterable source.');
}
function canonicalFileSource(file) { return { [FILE_SOURCE]: true, path: journal.safePath(path.resolve(file)) }; }
function filterRecord(value, filterKey) {
  if (!filterKey || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => filterRecord(item, filterKey));
  return Object.fromEntries(Object.entries(value).filter(([key]) => filterKey(key)).map(([key, item]) => [key, filterRecord(item, filterKey)]));
}

async function* encode(value, options = {}) {
  const { filterKey = null, onProgress = null, location = '' } = options;
  options.signal?.throwIfAborted();
  if (value?.[REPLAY_SOURCE]) {
    const hash = crypto.createHash('sha256'); let fileBytes = 0;
    // V2 sources come from one detached database image. Verify every replay
    // before publication, including equal-length changes and one-shot sources.
    for await (const chunk of canonicalBuffers(value.value, { ...options, filterKey: value.filterKey || filterKey })) {
      options.signal?.throwIfAborted(); hash.update(chunk); fileBytes += chunk.length; yield chunk;
    }
    const actual = { fileSha256: hash.digest('hex'), fileBytes };
    if (value.expected && (value.expected.fileSha256 !== actual.fileSha256 || value.expected.fileBytes !== actual.fileBytes)) throw sourceChanged(location);
    value.expected ||= actual;
    return;
  }
  if (value?.[FILE_SOURCE]) {
    for await (const chunk of fs.createReadStream(value.path, { highWaterMark: 64 * 1024 })) yield chunk;
    return;
  }
  if (value?.[ARRAY_SOURCE]) {
    yield '['; let count = 0;
    for await (const input of value.factory()) {
      options.signal?.throwIfAborted();
      if (count) yield ',';
      const mapped = value.map(input);
      yield backup.canonicalJson(filterRecord(mapped === undefined ? null : mapped, filterKey));
      count += 1;
      if (onProgress && count % 1000 === 0) onProgress({ phase: 'writing-snapshot', section: location, rows: count });
    }
    yield ']'; return;
  }
  if (Array.isArray(value)) {
    yield '[';
    for (let index = 0; index < value.length; index += 1) {
      if (index) yield ',';
      yield backup.canonicalJson(filterRecord(value[index] === undefined ? null : value[index], filterKey));
    }
    yield ']'; return;
  }
  if (value && typeof value === 'object') {
    yield '{'; let first = true;
    for (const key of Object.keys(value).filter(key => value[key] !== undefined && (!filterKey || filterKey(key))).sort()) {
      if (!first) yield ','; first = false;
      yield JSON.stringify(key) + ':';
      yield* encode(value[key], { ...options, location: location ? location + '.' + key : key });
    }
    yield '}'; return;
  }
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string') throw new TypeError('Backup values must be JSON-compatible.');
  yield encoded;
}

async function* canonicalBuffers(value, options = {}) {
  // Coalesce tiny syntax tokens before entering the stream pipeline. The
  // working buffer is bounded independently of document and table lengths.
    let parts = [], size = 0;
    for await (const token of encode(value, options)) {
      const bytes = Buffer.isBuffer(token) ? token : Buffer.from(token);
      if (parts.length && size + bytes.length > 64 * 1024) { yield Buffer.concat(parts, size); parts = []; size = 0; }
      if (bytes.length >= 64 * 1024) { yield bytes; continue; }
      parts.push(bytes); size += bytes.length;
    }
    if (parts.length) yield Buffer.concat(parts, size);
}

async function hashCanonicalValue(value, options = {}) {
  const hash = crypto.createHash('sha256'); let fileBytes = 0, bytesSinceYield = 0;
  for await (const chunk of canonicalBuffers(value, options)) {
    options.signal?.throwIfAborted(); hash.update(chunk); fileBytes += chunk.length; bytesSinceYield += chunk.length;
    // Native SQLite iterators are synchronous. Let worker cancellation and
    // progress messages run while hashing without a file stream to yield for us.
    if (bytesSinceYield >= 1024 * 1024) { bytesSinceYield = 0; await new Promise(resolve => setImmediate(resolve)); }
  }
  options.signal?.throwIfAborted();
  return { fileSha256: hash.digest('hex'), fileBytes };
}

async function writeCanonicalFile(value, file, options = {}) {
  file = journal.safePath(path.resolve(file));
  const hash = crypto.createHash('sha256'); let fileBytes = 0;
  const counter = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); fileBytes += chunk.length; callback(null, chunk); } });
  await pipeline(Readable.from(canonicalBuffers(value, options), { objectMode: false }), counter, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal: options.signal });
  const descriptor = fs.openSync(file, 'r+');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  return { path: file, fileBytes, fileSha256: hash.digest('hex') };
}

function aiSourceFromDatabase(db, aiAsOf) {
  return require('./ai-snapshot').readAiSnapshot(db, (_db, sql, parameters) => ({
    map: mapper => arraySource(() => db.iterate(sql, parameters), mapper)
  }), aiAsOf);
}

function metadataFromDatabase(db) {
  return Object.fromEntries(native.sqlRows(db, `SELECT key,value FROM app_meta WHERE key IN (${backup.BACKUP_META_KEYS.map((_, index) => '$k' + index).join(',')})`,
    Object.fromEntries(backup.BACKUP_META_KEYS.map((key, index) => ['$k' + index, key]))).map(row => [row.key, row.value]));
}

function exportMetadata(value = {}) {
  const keys = ['app', 'companyName', 'companyPhone', 'companyPhones'];
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !keys.includes(key))) throw new Error('备份外层元数据包含不支持的字段。');
  const result = {};
  for (const key of keys) if (Object.hasOwn(value, key)) {
    const entry = value[key];
    if (key === 'companyPhones' ? !Array.isArray(entry) || entry.length > 1000 || entry.some(phone => typeof phone !== 'string') : typeof entry !== 'string') throw new Error('备份公司元数据格式无效。');
    result[key] = Array.isArray(entry) ? [...entry] : entry;
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) throw new Error('备份公司元数据过大。');
  return result;
}

async function captureSnapshotFile(options = {}) {
  options.signal?.throwIfAborted();
  const outputPath = journal.safePath(path.resolve(options.outputPath));
  if (fs.existsSync(outputPath)) throw new Error('备份目标已存在，不能覆盖未核验的文件。');
  if (options.dataSource === undefined) throw new Error('流式完整备份需要可信的数据投影源。');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const workDirectory = path.join(path.dirname(outputPath), '.backup-parts-' + crypto.randomUUID());
  fs.mkdirSync(workDirectory);
  let db = options.db, ownConnection = false, copied = null, captureError = null;
  const warnings = [];
  const temporaryOutput = path.join(workDirectory, 'result.json');
  try {
    if (!db) {
      const copyPath = options.sourceCopyPath ? path.resolve(options.sourceCopyPath) : path.join(workDirectory, 'source.sqlite');
      if (copyPath === outputPath) throw new Error('数据库副本与 JSON 备份必须使用不同的目标文件。');
      copied = await native.copyDatabaseConsistent(options.databasePath, copyPath, { expectedHash: options.sourceDatabaseHash, onProgress: options.onProgress, signal: options.signal });
      db = native.openNativeDatabase(copyPath, { readonly: true }); ownConnection = true;
    }
    if (typeof db.iterate !== 'function') throw new Error('流式备份需要支持逐行读取的原生数据库连接。');
    const amountFormatVersion = require('./money-format').moneyFormatVersion(db, native.scalar);
    const target = amountFormatVersion === 2 ? backup.targetForDatabase(db, native.sqlRows) : null;
    const schemaVersion = target?.backupSchemaVersion || backup.BACKUP_SCHEMA_VERSION;
    const snapshotVersion = target?.snapshotVersion || 2;
    const tableNames = options.tableNames || require('./table-inventory.json');
    const inventory = amountFormatVersion === 2 ? [...new Set([...tableNames, ...backup.V2_FUNDS_TABLES,
      ...(snapshotVersion >= 4 ? backup.V2_PRICING_TABLES : [])])] : tableNames;
    const groups = backup.tableGroups(inventory), modules = {}, counts = {};
    for (const [name, names] of Object.entries(groups)) {
      const tables = {}, moduleCounts = {};
      for (const table of names) {
        const columns = native.sqlRows(db, 'PRAGMA table_info(' + native.quoted(table) + ')');
        const query = 'SELECT * FROM ' + native.quoted(table) + ' ORDER BY ' + native.tableOrder(db, table);
        let expectedCount;
        tables[table] = arraySource(function* () {
          let count = 0;
          for (const row of db.iterate(query)) {
            if (++count > backup.MAX_BACKUP_TABLE_ROWS) throw new Error('备份表记录数超过支持范围：' + table);
            yield row;
          }
          if (expectedCount !== undefined && expectedCount !== count) throw sourceChanged(table);
          expectedCount = count; moduleCounts[table] = count;
        }, row => {
          if (options.validateRows) {
            if (amountFormatVersion === 2) require('./money-v2-integrity').validateV2NumericRow(table, row, columns);
            else require('./backup-numeric').validateBackupNumericRow(table, row, columns);
          }
          return table === 'audit_log' ? require('./audit-payload').auditTableRowForBackup(row) : row;
        });
      }
      const streamOptions = { onProgress: options.onProgress, signal: options.signal };
      const tableResult = amountFormatVersion === 2
        ? await hashCanonicalValue(tables, streamOptions)
        : await writeCanonicalFile(tables, path.join(workDirectory, name + '-tables.json'), streamOptions);
      modules[name] = { version: 1, tables: amountFormatVersion === 2 ? checkedReplaySource(tables, { expected: tableResult }) : canonicalFileSource(tableResult.path),
        counts: moduleCounts, checksum: tableResult.fileSha256 }; Object.assign(counts, moduleCounts);
    }
    const aiAsOf = options.aiAsOf || new Date().toISOString();
    if (!Number.isFinite(Date.parse(aiAsOf))) throw new Error('AI 快照时间无效。');
    const context = { db, rows: native.sqlRows, scalar: native.scalar, iterate: (sql, parameters) => db.iterate(sql, parameters), arraySource, aiAsOf };
    const metadata = exportMetadata(typeof options.metadataSource === 'function' ? await options.metadataSource(context) : options.metadataSource ?? options.metadata ?? {});
    const data = typeof options.dataSource === 'function' ? await options.dataSource(context) : options.dataSource;
    const ai = options.aiSource === undefined ? aiSourceFromDatabase(db, aiAsOf) : typeof options.aiSource === 'function' ? await options.aiSource(context) : options.aiSource;
    const aiFilterKey = key => !/(api[-_]?key|authorization|token|secret|password|credential)/i.test(key);
    let dataValue, aiValue;
    if (amountFormatVersion === 2) {
      dataValue = checkedReplaySource(data);
      aiValue = checkedReplaySource(ai, { filterKey: aiFilterKey });
    } else {
      // Legacy normalization may have stateful iterators. Keep its single-pass
      // projection files until that path has a replayable normalization contract.
      const dataFile = await writeCanonicalFile(data, path.join(workDirectory, 'data.json'), { onProgress: options.onProgress, signal: options.signal });
      const aiFile = await writeCanonicalFile(ai, path.join(workDirectory, 'ai.json'), { filterKey: aiFilterKey, onProgress: options.onProgress, signal: options.signal });
      dataValue = canonicalFileSource(dataFile.path); aiValue = canonicalFileSource(aiFile.path);
    }
    const snapshot = { version: snapshotVersion, amountFormatVersion, aiAsOf,
      ...(amountFormatVersion === 2 ? { amountEncoding: 'minor-integer' } : {}),
      data: dataValue, ai: aiValue, modules, meta: metadataFromDatabase(db) };
    const bodyFile = await hashCanonicalValue(snapshot, { onProgress: options.onProgress, signal: options.signal });
    const result = await writeCanonicalFile({ ...metadata, schemaVersion, amountFormatVersion, minimumMoneyReaderVersion: amountFormatVersion,
      exportedAt: aiAsOf, snapshot: { ...snapshot, checksum: bodyFile.fileSha256 } }, temporaryOutput, { onProgress: options.onProgress, signal: options.signal });
    // Linking publishes the already flushed file atomically without replacing
    // an export that won a concurrent race after the initial existence check.
    options.signal?.throwIfAborted(); options.assertCurrent?.();
    fs.linkSync(temporaryOutput, outputPath);
    return { kind: 'business-backup-file', path: outputPath, fileBytes: result.fileBytes, fileSha256: result.fileSha256, schemaVersion, snapshotVersion,
      amountFormatVersion, snapshotChecksum: bodyFile.fileSha256, counts, aiAsOf, warnings, ...(Object.keys(metadata).length ? { metadata } : {}),
      ...(options.sourceCopyPath && copied ? { sourceDatabasePath: copied.path, sourceDatabaseHash: copied.fileSha256 } : {}) };
  } catch (error) {
    captureError = error; throw error;
  } finally {
    try { if (ownConnection) db?.close(); }
    catch (error) { warnings.push('备份数据库副本连接待关闭：' + error.message); }
    const resolved = path.resolve(workDirectory), parent = path.resolve(path.dirname(outputPath));
    try {
      if (path.dirname(resolved) === parent && path.basename(resolved).startsWith('.backup-parts-')) fs.rmSync(resolved, { recursive: true, force: true });
    } catch (error) { warnings.push('备份临时工作目录待清理：' + error.message); }
    if (captureError && warnings.length) {
      try { captureError.cleanupWarnings = warnings; } catch { /* Preserve the original failure even if its reason is immutable. */ }
    }
  }
}

module.exports = { arraySource, iterateArraySource, canonicalFileSource, writeCanonicalFile, hashCanonicalValue, aiSourceFromDatabase, metadataFromDatabase, exportMetadata, captureSnapshotFile };
