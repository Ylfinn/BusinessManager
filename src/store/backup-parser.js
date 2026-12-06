'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const native = require('./backup-native');
const backup = require('./business-backup');
const streaming = require('./backup-stream');
const sourceSpans = require('./backup-source-spans');
const journal = require('../shared/maintenance-journal');
const MAX_FILE_BYTES = 32 * 1024 ** 3;
const MAX_RECORD_BYTES = 32 * 1024 ** 2;
const failure = (message, code = 'BACKUP_INTEGRITY_INVALID') => Object.assign(new Error(message), { code, status: 400 });
const childPath = (parent, key) => parent + '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1');
function structuralObject(pointer) {
  return ['', '/snapshot', '/snapshot/modules', '/snapshot/data', '/snapshot/ai', '/data', '/ai'].includes(pointer)
    || /^\/snapshot\/modules\/[^/]+(?:\/tables)?$/.test(pointer);
}

function createIndexHandle(db, indexPath, information, sourceReader = null) {
  const getNode = db.native.prepare('SELECT * FROM backup_json_node WHERE path=?');
  const getRows = db.native.prepare('SELECT * FROM backup_json_array WHERE path=? AND position>=? AND position<? ORDER BY position');
  const allRows = db.native.prepare('SELECT * FROM backup_json_array WHERE path=? ORDER BY position');
  const rawNode = pointer => getNode.get(pointer);
  const readValue = row => {
    if (!sourceSpans.hasSourceSpan(row)) {
      if (typeof row.value_json !== 'string') throw failure('备份索引记录无效。');
      return row.value_json;
    }
    if (information.sourceSpans?.version !== 1) throw failure('备份源范围索引版本无效。');
    sourceReader ||= sourceSpans.createSourceReader(information.sourcePath, { fileBytes: information.fileBytes, expectedHash: information.fileSha256,
      maxFileBytes:MAX_FILE_BYTES,maxRecordBytes: MAX_RECORD_BYTES, canonicalJson: backup.canonicalJson });
    return sourceReader.readCanonical(row);
  };
  const node = pointer => {
    const row = rawNode(pointer);
    if (!row) return row;
    const result = { path: row.path, kind: row.kind };
    result.value_json = sourceSpans.hasSourceSpan(row) ? readValue(row) : row.value_json;
    result.row_count = row.row_count; return result;
  };
  function* canonicalChunks(pointer = '', omitKeys = []) {
    const value = rawNode(pointer);
    if (!value) throw failure('备份段不存在：' + pointer);
    if (value.kind === 'value') { yield readValue(value); return; }
    if (value.kind === 'array') {
      yield '['; let first = true;
      for (const row of allRows.iterate(pointer)) { if (!first) yield ','; first = false; yield readValue(row); }
      yield ']'; return;
    }
    yield '{'; let first = true;
    for (const key of JSON.parse(value.value_json).filter(key => !omitKeys.includes(key)).sort()) {
      if (!first) yield ','; first = false; yield JSON.stringify(key) + ':';
      yield* canonicalChunks(childPath(pointer, key));
    }
    yield '}';
  }
  function checksum(pointer, omitKeys = []) {
    const hash = crypto.createHash('sha256'); let pieces = [], bytes = 0;
    for (const token of canonicalChunks(pointer, omitKeys)) {
      pieces.push(token); bytes += token.length;
      if (bytes >= 64 * 1024) { hash.update(pieces.join('')); pieces = []; bytes = 0; }
    }
    if (pieces.length) hash.update(pieces.join(''));
    return hash.digest('hex');
  }
  function read(pointer, { maxBytes = MAX_RECORD_BYTES } = {}) {
    const parts = []; let bytes = 0;
    for (const token of canonicalChunks(pointer)) {
      bytes += Buffer.byteLength(token);
      if (bytes > maxBytes) throw failure('该备份段较大，请使用分页或流式读取。', 'BACKUP_SECTION_REQUIRES_STREAM');
      parts.push(token);
    }
    return JSON.parse(parts.join(''));
  }
  function* iterateArray(pointer) { for (const row of allRows.iterate(pointer)) yield JSON.parse(readValue(row)); }
  function toSource(pointer) {
    const value = rawNode(pointer);
    if (!value) throw failure('备份段不存在：' + pointer);
    if (value.kind === 'array') return streaming.arraySource(() => iterateArray(pointer));
    if (value.kind === 'value') return JSON.parse(readValue(value));
    return Object.fromEntries(JSON.parse(value.value_json).map(key => [key, toSource(childPath(pointer, key))]));
  }
  return { indexPath, information, db, node, read, checksum, canonicalChunks, iterateArray, toSource,
    has: pointer => Boolean(rawNode(pointer)),
    count: pointer => Number(rawNode(pointer)?.row_count || 0),
    keys: pointer => { const value = rawNode(pointer); return value?.kind === 'object' ? JSON.parse(value.value_json) : []; },
    page(pointer, { offset = 0, limit = 100 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw failure('备份分页参数无效。');
      return { rows: getRows.all(pointer, offset, offset + limit).map(row => JSON.parse(readValue(row))), total: Number(rawNode(pointer)?.row_count || 0), offset, limit };
    },
    close({ remove = false } = {}) { try { db.close(); } finally { sourceReader?.close(); } if (remove && fs.existsSync(indexPath)) fs.unlinkSync(indexPath); }
  };
}

function validateContainer(index, { tableNames = require('./table-inventory.json'), allowLegacy = false } = {}) {
  if (!index.has('/snapshot')) {
    if (allowLegacy) return { legacy: true, validation: 'json-indexed', fileSha256: index.information.fileSha256 };
    throw failure('完整备份缺少 snapshot 容器。');
  }
  const version = index.read('/snapshot/version');
  if (![1, 2, 3, 4].includes(version)) throw failure('备份 snapshot 版本不受支持。');
  const amountFormatVersion = version >= 3 ? 2 : 1;
  const schemaVersion = index.read('/schemaVersion');
  if (schemaVersion !== version + 6) throw failure('备份容器版本与 snapshot 版本不一致。');
  if (index.has('/amountFormatVersion') && index.read('/amountFormatVersion') !== amountFormatVersion) throw failure('备份金额格式不一致。');
  if ((version >= 2 && !index.has('/snapshot/amountFormatVersion')) || index.has('/snapshot/amountFormatVersion') && index.read('/snapshot/amountFormatVersion') !== amountFormatVersion) throw failure('snapshot 金额格式不一致。');
  if (index.has('/minimumMoneyReaderVersion') && index.read('/minimumMoneyReaderVersion') !== amountFormatVersion) throw failure('备份读取能力声明与金额格式不一致。');
  if (version >= 3 && index.read('/snapshot/amountEncoding') !== 'minor-integer') throw failure('备份金额编码无效。');
  if (index.has('/snapshot/migration') && index.read('/snapshot/migration')?.state === 'prepared-not-activatable') throw failure('未完成核对的迁移方案不能作为可恢复备份。');
  const expected = index.read('/snapshot/checksum');
  if (!/^[a-f0-9]{64}$/.test(expected) || index.checksum('/snapshot', ['checksum']) !== expected) throw failure('备份整体校验不一致，请使用完整原文件。');
  const meta = index.read('/snapshot/meta');
  if (!meta || Array.isArray(meta) || typeof meta !== 'object' || Object.entries(meta).some(([key, value]) => !backup.BACKUP_META_KEYS.includes(key) || typeof value !== 'string')) throw failure('备份包含不允许导入的本机配置。');
  if (index.keys('/snapshot/modules').sort().join('|') !== 'business|commission|finance') throw failure('备份模块不完整。');
  const inventory = amountFormatVersion === 2 ? [...new Set([...tableNames, ...backup.V2_FUNDS_TABLES, ...(version >= 4 ? backup.V2_PRICING_TABLES : [])])] : tableNames;
  const counts = {};
  for (const [module, tables] of Object.entries(backup.tableGroups(inventory))) {
    const pointer = '/snapshot/modules/' + module;
    const expectedTables = version === 1 ? tables.filter(name => !['customer_return_account_state', 'customer_return_account'].includes(name)) : tables;
    if (index.read(pointer + '/version') !== 1 || index.keys(pointer + '/tables').sort().join('|') !== expectedTables.slice().sort().join('|')) throw failure('备份关系表不完整：' + module);
    if (index.checksum(pointer + '/tables') !== index.read(pointer + '/checksum')) throw failure('备份模块校验失败：' + module);
    const declared = index.read(pointer + '/counts');
    for (const table of expectedTables) {
      const array = index.node(pointer + '/tables/' + table), count = Number(array?.row_count);
      if (array?.kind !== 'array' || !Number.isSafeInteger(count) || count < 0 || count > backup.MAX_BACKUP_TABLE_ROWS || declared[table] !== count) throw failure('备份表记录数不一致：' + table);
      counts[table] = count;
    }
  }
  for (const key of ['providers','models','routes','conversations','messages','toolExecutions','reminders','documents','generatedFiles','health']) {
    if (index.node('/snapshot/ai/' + key)?.kind !== 'array') throw failure('备份缺少 AI ' + key + ' 列表。');
  }
  // Early full exports recorded the snapshot time only on the outer envelope.
  // Keep that historical cutoff when replaying their AI rows; using today's
  // retention window would discard valid archived conversations and files.
  const asOfPointer = index.has('/snapshot/aiAsOf') ? '/snapshot/aiAsOf'
    : amountFormatVersion === 1 && index.has('/exportedAt') ? '/exportedAt' : null;
  let aiAsOf;
  if (asOfPointer) {
    const supplied = index.read(asOfPointer), time = typeof supplied === 'string' && supplied.trim() ? Date.parse(supplied) : NaN;
    if (!Number.isFinite(time) || time > Date.now()) throw failure('AI 快照时间无效。');
    aiAsOf = new Date(time).toISOString();
  }
  return { schemaVersion, snapshotVersion: version, amountFormatVersion, snapshotChecksum: expected, counts,
    aiAsOf,
    validation: 'checksums-and-counts', requiresRelationalValidation: true };
}

async function openSnapshotFile(sourcePath, options = {}) {
  sourcePath = journal.safePath(path.resolve(sourcePath));
  const before = fs.statSync(sourcePath, { bigint: true }), fileBytes = Number(before.size), maxBytes = Math.min(options.maxFileBytes || MAX_FILE_BYTES, MAX_FILE_BYTES);
  if (!before.isFile() || fileBytes <= 0 || fileBytes > maxBytes) throw failure('备份文件为空或超过支持的文件上限。');
  const workDirectory = journal.safePath(path.resolve(options.workDirectory || path.dirname(sourcePath)));
  fs.mkdirSync(workDirectory, { recursive: true });
  const indexPath = options.indexPath ? journal.safePath(path.resolve(options.indexPath)) : path.join(workDirectory, '.backup-index-' + crypto.randomUUID() + '.sqlite');
  if (fs.existsSync(indexPath)) throw failure('备份索引目标已存在，不能覆盖。');
  options.signal?.throwIfAborted(); options.onProgress?.({ phase:'indexing-backup', rows:0, bytes:0, totalBytes:fileBytes });
  const reservation = fs.openSync(indexPath, 'wx', 0o600); fs.closeSync(reservation);
  let db, sourceFd = null, sourceReader = null, index = null;
  const information = { sourcePath, fileBytes: 0, fileSha256: '' };
  try {
    sourceFd = fs.openSync(sourcePath, 'r');
    const opened = fs.fstatSync(sourceFd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) throw failure('打开期间备份文件发生变化。', 'BACKUP_FILE_CHANGED');
    const [{ parserStream }, { default: Assembler }] = await Promise.all([
      import(pathToFileURL(path.resolve(__dirname, '../../vendor/ai-runtime/node_modules/stream-json/src/index.js')).href),
      import(pathToFileURL(path.resolve(__dirname, '../../vendor/ai-runtime/node_modules/stream-json/src/core/assembler.js')).href)
    ]);
    db = native.openNativeDatabase(indexPath);
    const spanColumns = 'source_offset INTEGER,source_length INTEGER,source_sha256 TEXT,canonical_sha256 TEXT,canonical_bytes INTEGER';
    db.run(`CREATE TABLE backup_json_node(path TEXT PRIMARY KEY,kind TEXT NOT NULL,value_json TEXT,row_count INTEGER NOT NULL DEFAULT 0,${spanColumns}) WITHOUT ROWID;
      CREATE TABLE backup_json_array(path TEXT NOT NULL,position INTEGER NOT NULL,value_json TEXT,${spanColumns},PRIMARY KEY(path,position)) WITHOUT ROWID;
      CREATE TABLE backup_index_state(id INTEGER PRIMARY KEY CHECK(id=1),metadata_json TEXT NOT NULL);`);
    const insertNode = db.native.prepare('INSERT INTO backup_json_node(path,kind,value_json,row_count) VALUES(?,?,?,?)');
    const updateNode = db.native.prepare('UPDATE backup_json_node SET value_json=?,row_count=? WHERE path=?');
    const insertRow = db.native.prepare('INSERT INTO backup_json_array(path,position,value_json) VALUES(?,?,?)');
    const insertNodeSpan = db.native.prepare('INSERT INTO backup_json_node(path,kind,value_json,row_count,source_offset,source_length,source_sha256,canonical_sha256,canonical_bytes) VALUES(?,?,NULL,0,?,?,?,?,?)');
    const insertRowSpan = db.native.prepare('INSERT INTO backup_json_array(path,position,value_json,source_offset,source_length,source_sha256,canonical_sha256,canonical_bytes) VALUES(?,?,NULL,?,?,?,?,?)');
    let pendingSourceChunk = null, sourceSpanCount = 0;
    const releaseSourceChunk = () => {
      if (pendingSourceChunk && tracker.pending <= 1) { const callback = pendingSourceChunk; pendingSourceChunk = null; callback(); }
    };
    const tracker = new sourceSpans.SourceSpanTracker({ structuralObject, childPath, maxRecordBytes: MAX_RECORD_BYTES, onPendingChanged: releaseSourceChunk });
    const stack = []; let assembler = null, target = null, valueBytes = 0, valueNodes = 0, nestedKeys = [], stringKind = '', strings = [], stringBytes = 0, rowsWritten = 0, roots = 0;
    let stringParts = [], stringPartUnits = 0, stringLastHighSurrogate = false;
    const flushStringParts = () => {
      if (stringParts.length) strings.push(stringParts.join(''));
      stringParts = []; stringPartUnits = 0;
    };
    db.run('BEGIN IMMEDIATE');
    const flushBatch = () => { db.run('COMMIT'); db.run('BEGIN IMMEDIATE'); options.onProgress?.({ phase: 'indexing-backup', rows: rowsWritten, bytes: information.fileBytes }); };
    function finishValue() {
      const json = backup.canonicalJson(assembler.current);
      const jsonBytes = Buffer.byteLength(json), span = tracker.take(target);
      if (jsonBytes > MAX_RECORD_BYTES) throw failure('备份中的单条记录过大。', 'BACKUP_RECORD_TOO_LARGE');
      const large = jsonBytes > sourceSpans.INLINE_VALUE_BYTES;
      const spanValues = large ? [span.offset, span.length, span.sha256, crypto.createHash('sha256').update(json).digest('hex'), jsonBytes] : null;
      if (large) sourceSpanCount++;
      if (target.array) {
        if (large) insertRowSpan.run(target.path, target.position, ...spanValues);
        else insertRow.run(target.path, target.position, json);
        rowsWritten++;
        if (rowsWritten % 500 === 0) flushBatch();
      } else if (large) insertNodeSpan.run(target.path, 'value', ...spanValues);
      else insertNode.run(target.path, 'value', json, 0);
      assembler = null; target = null; nestedKeys = []; valueBytes = 0; valueNodes = 0;
    }
    function feedValue(token) {
      valueNodes++; valueBytes += token.value === undefined ? 2 : Buffer.byteLength(String(token.value)) + 2;
      if (valueNodes > 200000 || valueBytes > MAX_RECORD_BYTES || assembler.depth > 128) throw failure('备份中的单条记录过大或层次过深。', 'BACKUP_RECORD_TOO_LARGE');
      if (token.name === 'startObject') nestedKeys.push(new Set());
      else if (token.name === 'startArray') nestedKeys.push(null);
      else if (token.name === 'keyValue') {
        const keys = nestedKeys.at(-1);
        if (keys?.has(token.value)) throw failure('备份 JSON 包含重复字段。', 'BACKUP_JSON_DUPLICATE_KEY');
        keys?.add(token.value);
      } else if (token.name === 'endObject' || token.name === 'endArray') nestedKeys.pop();
      if (token.name === 'numberValue' && !Number.isFinite(Number(token.value))) throw failure('备份包含非有限数值。');
      assembler.consume(token);
      if (assembler.done) finishValue();
    }
    function consume(token) {
      if (assembler) { feedValue(token); return; }
      const parent = stack.at(-1);
      if (token.name === 'keyValue') {
        if (!parent || parent.kind !== 'object' || parent.keys.has(token.value)) throw failure('备份 JSON 包含重复或非法字段。', 'BACKUP_JSON_DUPLICATE_KEY');
        if (parent.keys.size >= 10000) throw failure('备份对象字段过多。');
        parent.keys.add(token.value); parent.key = token.value; return;
      }
      if (token.name === 'endObject' || token.name === 'endArray') {
        if (!parent || (token.name === 'endObject') !== (parent.kind === 'object')) throw failure('备份 JSON 结构不完整。');
        stack.pop(); updateNode.run(parent.kind === 'object' ? JSON.stringify([...parent.keys]) : null, parent.count || 0, parent.path); return;
      }
      let pointer = '', array = false, position;
      if (parent?.kind === 'array') {
        pointer = parent.path; array = true; position = parent.count++;
        if (parent.count > backup.MAX_BACKUP_TABLE_ROWS) throw failure('备份数组记录数超过支持范围。');
      } else if (parent) {
        if (parent.key === null || parent.key === undefined) throw failure('备份 JSON 字段缺失。');
        pointer = childPath(parent.path, parent.key); parent.key = null;
      } else if (++roots !== 1) throw failure('备份不能包含多个 JSON 文档。');
      if (!array && (token.name === 'startArray' || token.name === 'startObject' && structuralObject(pointer))) {
        const kind = token.name === 'startArray' ? 'array' : 'object';
        insertNode.run(pointer, kind, kind === 'object' ? '[]' : null, 0);
        stack.push({ path: pointer, kind, key: null, keys: new Set(), count: 0 });
        if (stack.length > 128) throw failure('备份结构层次过深。');
        return;
      }
      target = { path: pointer, array, position }; assembler = new Assembler(); feedValue(token);
    }
    function token(token) {
      if (['startKey','startString','startNumber'].includes(token.name)) {
        stringKind = token.name; strings = []; stringBytes = 0; stringParts = []; stringPartUnits = 0; stringLastHighSurrogate = false; return;
      }
      if (['stringChunk','numberChunk'].includes(token.name)) {
        if (!token.value.length) return;
        stringBytes += Buffer.byteLength(token.value);
        const first = token.value.charCodeAt(0), last = token.value.charCodeAt(token.value.length - 1);
        if (stringLastHighSurrogate && first >= 0xdc00 && first <= 0xdfff) stringBytes -= 2;
        stringLastHighSurrogate = last >= 0xd800 && last <= 0xdbff;
        if (stringBytes > MAX_RECORD_BYTES) throw failure('备份文本字段过大。', 'BACKUP_RECORD_TOO_LARGE');
        stringParts.push(token.value); stringPartUnits += token.value.length;
        if (stringParts.length >= 4096 || stringPartUnits >= 64 * 1024) flushStringParts();
        return;
      }
      if (['endKey','endString','endNumber'].includes(token.name)) {
        const name = stringKind === 'startKey' ? 'keyValue' : stringKind === 'startNumber' ? 'numberValue' : 'stringValue';
        flushStringParts(); const value = strings.join(''); strings = []; stringKind = ''; consume({ name, value }); return;
      }
      consume(token);
    }
    const fileHash = crypto.createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true }); let lastProgressBytes = 0;
    const bytes = new Transform({ transform(chunk, _encoding, callback) {
      try {
        information.fileBytes += chunk.length;
        if (information.fileBytes > maxBytes) throw failure('备份实际字节数超过文件上限。');
        fileHash.update(chunk); tracker.write(chunk);
        this.push(decoder.decode(chunk, { stream: true }));
        if (information.fileBytes - lastProgressBytes >= 1024 * 1024) { lastProgressBytes = information.fileBytes; options.onProgress?.({ phase:'indexing-backup',rows:rowsWritten,bytes:information.fileBytes,totalBytes:fileBytes }); }
        pendingSourceChunk = callback; releaseSourceChunk();
      } catch (error) { callback(error); }
    }, flush(callback) { try { tracker.finish(); callback(null, decoder.decode()); } catch (error) { callback(error); } },
    destroy(error, callback) { if (pendingSourceChunk) { const pending = pendingSourceChunk; pendingSourceChunk = null; pending(error || failure('备份源读取已中断。')); } callback(error); } });
    await pipeline(fs.createReadStream(sourcePath, { fd:sourceFd,autoClose:false,start:0,highWaterMark:sourceSpans.SOURCE_CHUNK_BYTES }), bytes,
      parserStream({ packKeys: false, packStrings: false, packNumbers: false, streamValues: true }),
      new Writable({ objectMode: true, write(value, _encoding, callback) { try { token(value); callback(); } catch (error) { callback(error); } } }), { signal: options.signal });
    if (stack.length || assembler || stringKind || roots !== 1) throw failure('备份 JSON 没有完整结束。');
    tracker.assertConsumed();
    const after = fs.statSync(sourcePath, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs || information.fileBytes !== fileBytes) throw failure('读取期间备份文件发生变化。', 'BACKUP_FILE_CHANGED');
    information.fileSha256 = fileHash.digest('hex');
    if (options.expectedHash && information.fileSha256 !== options.expectedHash) throw failure('备份文件哈希已变化。', 'BACKUP_FILE_CHANGED');
    information.sourceSpans = { version:1,count:sourceSpanCount,inlineValueBytes:sourceSpans.INLINE_VALUE_BYTES,peakPendingRanges:tracker.peakPending };
    const heldFd = sourceFd; sourceFd = null;
    if (sourceSpanCount) sourceReader = sourceSpans.createSourceReader(sourcePath, { fd:heldFd,fileBytes,expectedHash:information.fileSha256,
      maxFileBytes:MAX_FILE_BYTES,maxRecordBytes:MAX_RECORD_BYTES,canonicalJson:backup.canonicalJson,signal:options.signal });
    else fs.closeSync(heldFd);
    db.run('COMMIT');
    index = createIndexHandle(db, indexPath, information, sourceReader);
    Object.assign(information, validateContainer(index, options));
    db.native.prepare('INSERT INTO backup_index_state(id,metadata_json) VALUES(1,?)').run(JSON.stringify(information));
    return index;
  } catch (error) {
    try { db?.run('ROLLBACK'); } catch {}
    try { if (index) index.close(); else { db?.close(); sourceReader?.close(); } } catch {}
    if (sourceFd !== null) { try { fs.closeSync(sourceFd); } catch {} }
    if (fs.existsSync(indexPath)) { try { fs.unlinkSync(indexPath); } catch {} }
    throw error.code ? error : failure('备份 JSON 无效或未完整写入。', 'BACKUP_JSON_INVALID');
  }
}

function openSnapshotIndex(indexPath, options = {}) {
  indexPath = journal.safePath(path.resolve(indexPath));
  const db = native.openNativeDatabase(indexPath, { readonly: options.readonly !== false });
  let index, sourceReader;
  try {
    const row = db.native.prepare('SELECT metadata_json FROM backup_index_state WHERE id=1').get();
    if (!row) throw failure('备份索引尚未完成，不能用于恢复。');
    const information = JSON.parse(row.metadata_json);
    if (options.expectedHash && information.fileSha256 !== options.expectedHash) throw failure('备份索引不属于当前文件。');
    if (information.sourceSpans && (information.sourceSpans.version !== 1 || !Number.isSafeInteger(information.sourceSpans.count) || information.sourceSpans.count < 0)) throw failure('备份源范围索引版本或计数无效。');
    if (information.sourceSpans?.count) sourceReader = sourceSpans.createSourceReader(information.sourcePath, { fileBytes:information.fileBytes,expectedHash:information.fileSha256,
      maxFileBytes:MAX_FILE_BYTES,maxRecordBytes:MAX_RECORD_BYTES,canonicalJson:backup.canonicalJson,signal:options.signal });
    index = createIndexHandle(db, indexPath, information, sourceReader);
    Object.assign(information, validateContainer(index, options));
    if (options.expectedSnapshotChecksum && index.checksum('/snapshot', ['checksum']) !== options.expectedSnapshotChecksum) throw failure('备份索引已变化。');
    return index;
  } catch (error) { if (index) index.close(); else { db.close(); sourceReader?.close(); } throw error; }
}

module.exports = { MAX_FILE_BYTES, MAX_RECORD_BYTES, openSnapshotFile, openSnapshotIndex, validateContainer, childPath };
