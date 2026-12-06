'use strict';
if (process.argv.includes('--near-record-limit') && !process.argv.includes('--record-limit-child')) {
  const child = require('node:child_process').spawnSync(process.execPath, ['--max-old-space-size=384', __filename, ...process.argv.slice(2), '--record-limit-child'], {
    windowsHide: true, stdio: 'inherit', env: process.env
  });
  process.exit(child.status ?? 1);
}
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const backup = require('../src/store/business-backup'), parser = require('../src/store/backup-parser');
const spans = require('../src/store/backup-source-spans'), stream = require('../src/store/backup-stream'), native = require('../src/store/backup-native');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-source-span-'));
const cases = [];
const reportPath = process.argv.find(value => value.startsWith('--report='))?.slice(9);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sourceFiles = ['src/store/backup-source-spans.js', 'src/store/backup-parser.js', 'src/store/backup-review-index.js', 'src/store/money-migration-task-files.js'];
const sourceHashes = Object.fromEntries(sourceFiles.map(file => [file, native.hashFile(path.resolve(__dirname, '..', file))]));
const fixedTime = 1728000000;
function sign(value) {
  for (const module of Object.values(value.snapshot.modules)) {
    module.counts = Object.fromEntries(Object.entries(module.tables).map(([name, rows]) => [name, rows.length])); module.checksum = backup.checksum(module.tables);
  }
  const { checksum: previous, ...content } = value.snapshot; value.snapshot.checksum = backup.checksum(content); return value;
}
async function record(name, test) {
  try { const detail = await test(); cases.push({ name, passed: true, ...detail }); }
  catch (error) { cases.push({ name, passed: false, error: error.stack }); }
}
function writeSource(name, value, { escaped = false, bom = false } = {}) {
  const file = path.join(root, name + '.json');
  let json = JSON.stringify(value, null, 2);
  if (escaped) json = json.replaceAll('A'.repeat(70000), '\\u0041'.repeat(70000));
  fs.writeFileSync(file, (bom ? '\ufeff' : '') + json); fs.utimesSync(file, fixedTime, fixedTime); return file;
}
const open = (file, options = {}) => parser.openSnapshotFile(file, { workDirectory: root, expectedHash: native.hashFile(file), ...options });
function createPlainIndex(file, value) {
  const indexPath = path.join(root, 'old-plain-index.sqlite'), db = native.openNativeDatabase(indexPath);
  try {
    db.run('CREATE TABLE backup_json_node(path TEXT PRIMARY KEY,kind TEXT NOT NULL,value_json TEXT,row_count INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;'
      + 'CREATE TABLE backup_json_array(path TEXT NOT NULL,position INTEGER NOT NULL,value_json TEXT NOT NULL,PRIMARY KEY(path,position)) WITHOUT ROWID;'
      + 'CREATE TABLE backup_index_state(id INTEGER PRIMARY KEY CHECK(id=1),metadata_json TEXT NOT NULL);');
    const node = db.native.prepare('INSERT INTO backup_json_node VALUES(?,?,?,?)'), row = db.native.prepare('INSERT INTO backup_json_array VALUES(?,?,?)');
    function write(pointer, next) {
      if (Array.isArray(next)) { node.run(pointer, 'array', null, next.length); next.forEach((item, position) => row.run(pointer, position, backup.canonicalJson(item))); }
      else if (next && typeof next === 'object' && (['', '/snapshot', '/snapshot/modules', '/snapshot/data', '/snapshot/ai', '/data', '/ai'].includes(pointer)
        || /^\/snapshot\/modules\/[^/]+(?:\/tables)?$/.test(pointer))) {
        const keys = Object.keys(next); node.run(pointer, 'object', JSON.stringify(keys), 0);
        for (const key of keys) write(parser.childPath(pointer, key), next[key]);
      } else node.run(pointer, 'value', backup.canonicalJson(next), 0);
    }
    db.run('BEGIN'); write('', value);
    db.native.prepare('INSERT INTO backup_index_state VALUES(1,?)').run(JSON.stringify({ sourcePath: file, fileBytes: fs.statSync(file).size, fileSha256: native.hashFile(file) }));
    db.run('COMMIT'); return indexPath;
  } finally { db.close(); }
}
function assertNoPartialIndex() { assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('.backup-index-')), []); }
function largeRecordValue() { return { z: 'A'.repeat(70000), a: '汉字😀 "引号" \\斜线\n\t'.repeat(4000), beforeJson: JSON.stringify({ note: 'B'.repeat(68000) }) }; }
async function withIndex(name, value, run, options = {}) {
  const file = writeSource(name, value, options), index = await open(file, options);
  try { return await run(index, file); } finally { index.close({ remove: true }); }
}

(async () => {
  await record('A fixed queue pairs 100,000 source ranges without retaining their history', () => {
    const tracker = new spans.SourceSpanTracker({ structuralObject: pointer => pointer === '', childPath: parser.childPath, maxRecordBytes: parser.MAX_RECORD_BYTES });
    tracker.write(Buffer.from('{"rows":[')); let consumed = 0;
    for (let first = 0; first < 100000; first += 1000) {
      tracker.write(Buffer.from((first ? ',' : '') + Array(1000).fill('0').join(',')));
      while (tracker.pending) tracker.take({ path: '/rows', array: true, position: consumed++ });
    }
    tracker.write(Buffer.from(']}')); tracker.finish();
    while (tracker.pending) tracker.take({ path: '/rows', array: true, position: consumed++ });
    tracker.assertConsumed(); assert.equal(consumed, 100000); assert(tracker.peakPending <= 1001); assert.equal(tracker.queue.length, spans.SOURCE_CHUNK_BYTES + 2);
    return { totalRows: consumed, peakPendingRanges: tracker.peakPending, queueCapacity: tracker.queue.length };
  });

  await record('Byte range pairing survives every one-byte UTF-8, escape and literal boundary', () => {
    const json = '\ufeff{"x/~":["汉😀\\\"\\u0041",true,false,null,-0,1.2e-3,{"a":"\\uD800"}],"last":true}';
    const input = Buffer.from(json), tracker = new spans.SourceSpanTracker({ structuralObject: pointer => pointer === '', childPath: parser.childPath, maxRecordBytes: parser.MAX_RECORD_BYTES });
    const expected = JSON.parse(json.slice(1)), seen = []; let position = 0;
    for (let i = 0; i < input.length; i++) {
      tracker.write(input.subarray(i, i + 1));
      while (tracker.pending) {
        const target = position < expected['x/~'].length ? { path: '/x~1~0', array: true, position: position++ } : { path: '/last', array: false };
        const range = tracker.take(target), raw = input.subarray(range.offset, range.offset + range.length);
        assert.equal(hash(raw), range.sha256); seen.push(JSON.parse(raw.toString('utf8')));
      }
    }
    tracker.finish(); tracker.assertConsumed(); assert.deepEqual(seen, [...expected['x/~'], true]);
  });

  let legacy;
  const fixture18 = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ schemaVersion: 18, beforeMigration: async store => { legacy = await store.queryBusinessBackupSnapshot(); return {}; } });
  const nine = await fixture18.store.queryBusinessBackupSnapshot();
  const fixture19 = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ schemaVersion: 19 });
  const ten = await fixture19.store.queryBusinessBackupSnapshot();
  const seven = structuredClone(legacy); seven.schemaVersion = 7; seven.snapshot.version = 1; delete seven.snapshot.amountFormatVersion;
  for (const table of ['customer_return_account_state', 'customer_return_account']) delete seven.snapshot.modules.business.tables[table]; sign(seven);
  for (const original of [seven, legacy, nine, ten]) await record('Schema ' + original.schemaVersion + ' preserves checksums, getters and exact source spans', async () => {
    const value = structuredClone(original), large = largeRecordValue();
    value.snapshot.largeScalar = 'A'.repeat(70000); value.snapshot.data['x/~'] = '汉😀'.repeat(15000);
    value.snapshot.data.spanRows = [large, { id: 2, payload_json: JSON.stringify(large) }, true, null]; sign(value);
    await withIndex('schema-' + original.schemaVersion, value, async (index, file) => {
      assert.equal(index.information.snapshotChecksum, value.snapshot.checksum); assert(index.information.sourceSpans.count >= 4);
      assert(index.information.sourceSpans.peakPendingRanges <= spans.SOURCE_CHUNK_BYTES + 2);
      assert.equal(index.read('/snapshot/largeScalar'), value.snapshot.largeScalar);
      assert.equal(index.node('/snapshot/largeScalar').value_json, backup.canonicalJson(value.snapshot.largeScalar));
      assert.deepEqual(Object.keys(index.node('/snapshot/largeScalar')), ['path', 'kind', 'value_json', 'row_count']);
      assert.equal(index.read('/snapshot/data/x~1~0'), value.snapshot.data['x/~']);
      assert.deepEqual(index.page('/snapshot/data/spanRows', { offset: 0, limit: 4 }).rows, value.snapshot.data.spanRows);
      assert.deepEqual([...index.iterateArray('/snapshot/data/spanRows')], value.snapshot.data.spanRows);
      assert.throws(() => index.read('/snapshot/largeScalar', { maxBytes: 10 }), { code: 'BACKUP_SECTION_REQUIRES_STREAM' });
      const exported = path.join(root, 'getter-' + original.schemaVersion + '.json'); await stream.writeCanonicalFile(index.toSource('/snapshot/data/spanRows'), exported);
      assert.equal(fs.readFileSync(exported, 'utf8'), backup.canonicalJson(value.snapshot.data.spanRows));
      const ranges = native.sqlRows(index.db, 'SELECT * FROM backup_json_array WHERE source_offset IS NOT NULL');
      const input = fs.readFileSync(file);
      for (const range of ranges) {
        assert.equal(range.value_json, null);
        const raw = input.subarray(range.source_offset, range.source_offset + range.source_length);
        assert.equal(hash(raw), range.source_sha256);
        const canonical = backup.canonicalJson(JSON.parse(raw)); assert.equal(hash(canonical), range.canonical_sha256); assert.equal(Buffer.byteLength(canonical), range.canonical_bytes);
      }
      assert(ranges.some(range => range.source_length > range.canonical_bytes), 'Raw escaped/pretty values can exceed canonical byte counts.');
    }, { escaped: true, bom: true });
  });

  await record('Legacy plain indexes remain usable after their original source is removed', async () => {
    const value = structuredClone(ten); value.snapshot.largeScalar = 'old'.repeat(30000); sign(value);
    const file = writeSource('old-index', value), indexPath = createPlainIndex(file, value), expectedHash = native.hashFile(file); fs.unlinkSync(file);
    const index = parser.openSnapshotIndex(indexPath, { expectedHash });
    try { assert.equal(index.read('/snapshot/largeScalar'), value.snapshot.largeScalar); assert.equal(index.information.snapshotChecksum, value.snapshot.checksum); }
    finally { index.close({ remove: true }); }
  });

  await record('Escaped strings normalize within decoded bounds across every Unicode escape boundary', async () => {
    const escaped = '\\u0008\\u0009\\u000A\\u000c\\u000D\\u0000\\u001f\\u0022\\u005c\\/\\\\u0041\\u0041\\u00e9\\u4e2d\\ud83d\\ude00\\ud800Z\\udc00\\ud800\\ud800\\udc00';
    for (let offset = 0; offset < 12; offset++) {
      const raw = '"' + 'A'.repeat(spans.SOURCE_CHUNK_BYTES - 5 + offset) + escaped.repeat(2000) + '"';
      const canonical = backup.canonicalJson(JSON.parse(raw)), file = path.join(root, 'escape-boundary-' + offset + '.json'); fs.writeFileSync(file, raw);
      const reader = spans.createSourceReader(file, { fileBytes: Buffer.byteLength(raw), maxFileBytes: parser.MAX_FILE_BYTES,
        expectedHash: hash(raw), maxRecordBytes: Buffer.byteLength(canonical), canonicalJson: backup.canonicalJson });
      try { assert.equal(reader.readCanonical({ source_offset: 0, source_length: Buffer.byteLength(raw), source_sha256: hash(raw), canonical_sha256: hash(canonical), canonical_bytes: Buffer.byteLength(canonical) }), canonical); }
      finally { reader.close(); }
    }
    const value = { schemaVersion: 6, data: { value: JSON.parse('"' + escaped.repeat(2000) + '"') } }, file = writeSource('escaped-parser', value);
    const index = await open(file, { allowLegacy: true });
    try { assert.equal(index.read('/data/value'), value.data.value); } finally { index.close({ remove: true }); }
  });

  await record('Explicit node results remain detached and closing releases the source descriptor before disposal', async () => {
    const directory = path.join(root, 'closed-preview'); fs.mkdirSync(directory);
    const value = structuredClone(ten); value.snapshot.largeScalar = 'close'.repeat(18000); sign(value);
    const file = path.join(directory, 'source.json'); fs.writeFileSync(file, JSON.stringify(value));
    const originalOpen = fs.openSync, descriptors = [];
    fs.openSync = (name, ...args) => { const descriptor = originalOpen(name, ...args); if (String(name) === file) descriptors.push(descriptor); return descriptor; };
    let index;
    try { index = await parser.openSnapshotFile(file, { workDirectory: directory }); } finally { fs.openSync = originalOpen; }
    const row = index.node('/snapshot/largeScalar'); assert(descriptors.length > 0); index.close({ remove: true });
    for (const descriptor of descriptors) assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
    assert.equal(row.value_json, backup.canonicalJson(value.snapshot.largeScalar));
    fs.unlinkSync(file); fs.rmdirSync(directory); assert(!fs.existsSync(directory));
  });

  const value = structuredClone(ten); value.snapshot.largeScalar = 'A'.repeat(70000); value.snapshot.data.spanRows = [largeRecordValue(), { z: 'C'.repeat(70000) }]; sign(value);
  await record('Held descriptors retain the verified source across equal-size/equal-mtime pathname replacement', async () => {
    const file = writeSource('path-replacement', value), index = await open(file), stat = fs.statSync(file), originalPath = file + '.original';
    const changed = fs.readFileSync(file).toString('utf8').replace('A'.repeat(100), 'D'.repeat(100));
    fs.renameSync(file, originalPath); fs.writeFileSync(file, changed); fs.utimesSync(file, fixedTime, fixedTime);
    assert.equal(fs.statSync(file).size, stat.size); assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
    assert.equal(index.read('/snapshot/largeScalar'), value.snapshot.largeScalar, 'The open index must not switch to the new pathname contents.');
    const indexPath = index.indexPath, expectedHash = index.information.fileSha256; index.close();
    assert.throws(() => parser.openSnapshotIndex(indexPath, { expectedHash }), { code: 'BACKUP_FILE_CHANGED' });
    fs.copyFileSync(originalPath, file); fs.utimesSync(file, fixedTime, fixedTime);
    const restored = parser.openSnapshotIndex(indexPath, { expectedHash }); restored.close({ remove: true });
  });

  await record('In-place same-size/same-mtime changes are rejected by raw digest checks', async () => {
    await withIndex('in-place', value, async (index, file) => {
      const row = native.sqlRows(index.db, "SELECT * FROM backup_json_node WHERE path='/snapshot/largeScalar'")[0], before = fs.statSync(file);
      const fd = fs.openSync(file, 'r+'); try { fs.writeSync(fd, Buffer.from('B'), 0, 1, row.source_offset + 1); } finally { fs.closeSync(fd); }
      fs.utimesSync(file, fixedTime, fixedTime); assert.equal(fs.statSync(file).size, before.size); assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
      assert.throws(() => index.read('/snapshot/largeScalar'), { code: 'BACKUP_FILE_CHANGED' });
    });
  });

  await record('Canonical digests reject a substituted raw span even when its own raw hash is valid', async () => {
    await withIndex('canonical-digest', value, async index => {
      const rows = native.sqlRows(index.db, "SELECT * FROM backup_json_array WHERE path='/snapshot/data/spanRows' ORDER BY position");
      index.db.run('UPDATE backup_json_array SET source_offset=?,source_length=?,source_sha256=? WHERE path=? AND position=0',
        [rows[1].source_offset, rows[1].source_length, rows[1].source_sha256, '/snapshot/data/spanRows']);
      assert.throws(() => index.page('/snapshot/data/spanRows', { offset: 0, limit: 1 }), { code: 'BACKUP_FILE_CHANGED' });
    });
  });

  await record('Invalid UTF-8, duplicate keys, truncation and trailing documents still reject and clean indexes', async () => {
    const base = JSON.stringify(value);
    const inputs = [base.slice(0, -1), base + '{}', base.replace('"schemaVersion":10', '"schemaVersion":10,"schemaVersion":10'),
      base.replace('"largeScalar":"', '"largeScalar":"\\uXY00'), Buffer.concat([Buffer.from('{"bad":"'), Buffer.from([0xff]), Buffer.from('"}')])];
    for (let i = 0; i < inputs.length; i++) {
      const file = path.join(root, 'invalid-' + i + '.json'); fs.writeFileSync(file, inputs[i]);
      await assert.rejects(open(file)); assertNoPartialIndex();
    }
  });

  await record('Cancellation and injected SQLite write failures preserve source bytes and remove partial indexes', async () => {
    const source = structuredClone(ten); source.snapshot.largeScalar = 'a'.repeat(1200000); sign(source);
    const file = writeSource('cancel-and-fail', source), sourceHash = native.hashFile(file), controller = new AbortController();
    await assert.rejects(open(file, { signal: controller.signal, onProgress(event) { if (event.phase === 'indexing-backup' && event.bytes >= 1024 * 1024) controller.abort(); } }),
      error => error.name === 'AbortError' || error.code === 'ABORT_ERR'); assertNoPartialIndex();
    const original = native.openNativeDatabase, failure = Object.assign(new Error('simulated index disk full'), { code: 'ENOSPC' });
    native.openNativeDatabase = function(name, options) {
      const db = original(name, options);
      if (path.basename(name).startsWith('.backup-index-')) {
        const prepare = db.native.prepare.bind(db.native);
        db.native.prepare = sql => sql.startsWith('INSERT INTO backup_json_array') ? { run() { throw failure; } } : prepare(sql);
      }
      return db;
    };
    try { await assert.rejects(open(file), error => error === failure); } finally { native.openNativeDatabase = original; }
    assertNoPartialIndex(); assert.equal(native.hashFile(file), sourceHash);
  });

  if (process.argv.includes('--near-record-limit')) await record('A native near-32-MiB audit payload with 1,024 payments survives the complete backup workflow', async () => {
    const audit = require('../src/store/audit-payload'), db = native.openNativeDatabase(fixture19.file);
    let expected;
    try {
      const id = Number(native.scalar(db, 'SELECT COALESCE(MAX(id),0)+1 FROM audit_log')), originalCount = Number(native.scalar(db, 'SELECT COUNT(*) FROM audit_log'));
      const build = noteLength => {
        const paymentRecords = Array.from({ length: 1024 }, (_, position) => ({ id: position + 1, amount: 100, currencyCode: 'USD',
          createdAt: '2026-10-15 00:00:00', note: 'p'.repeat(noteLength) }));
        const before = { orderNo: 'AUDIT-LIMIT-01', paymentRecords, historicalName: '保留原始商品名称' }, after = { ...before, remark: '核对后的历史快照' };
        const record = { id, createdAt: '2026-10-15 00:00:00', actor: 'admin', action: 'audit-record-limit-fixture', entityType: 'order', entityId: 1,
          entityNo: 'AUDIT-LIMIT-01', summary: '单条完整审计备份上限测试', before, after, beforeJson: JSON.stringify(before), afterJson: JSON.stringify(after) };
        const payload_json = audit.auditPayloadJson(record), row = { id, created_at: record.createdAt, actor: record.actor, action: record.action,
          entity_type: record.entityType, entity_id: record.entityId, entity_no: record.entityNo, summary: record.summary, payload_json };
        return { record, row, portable: audit.auditTableRowForBackup(row) };
      };
      const base = Buffer.byteLength(backup.canonicalJson(build(0).portable));
      const noteLength = Math.floor((parser.MAX_RECORD_BYTES - 128 * 1024 - base) / (4 * 1024));
      const built = build(noteLength), canonicalBytes = Buffer.byteLength(backup.canonicalJson(built.portable));
      assert(canonicalBytes > 31 * 1024 * 1024 && canonicalBytes < parser.MAX_RECORD_BYTES);
      const compact = JSON.parse(built.row.payload_json); assert(!Object.hasOwn(compact, 'before')); assert(!Object.hasOwn(compact, 'after'));
      db.native.prepare('INSERT INTO audit_log(id,created_at,actor,action,entity_type,entity_id,entity_no,summary,payload_json) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(...['id', 'created_at', 'actor', 'action', 'entity_type', 'entity_id', 'entity_no', 'summary', 'payload_json'].map(key => built.row[key]));
      expected = { id, originalCount, canonicalBytes, compactBytes: Buffer.byteLength(built.row.payload_json), compactHash: hash(built.row.payload_json),
        portablePayloadHash: hash(built.portable.payload_json), beforeHash: hash(built.record.beforeJson), afterHash: hash(built.record.afterJson), paymentCount: 1024, noteLength };
      assert.equal(native.scalar(db, 'PRAGMA quick_check'), 'ok'); assert.deepEqual(native.sqlRows(db, 'PRAGMA foreign_key_check'), []);
    } finally { db.close(); }
    const databaseHash = native.hashFile(fixture19.file);
    const runLimitedWorker = (kind, settings) => {
      const configFile = path.join(root, kind + '-worker-config.json'), outputFile = reportPath ? path.resolve(reportPath + '.' + kind + '.json') : path.join(root, kind + '-result.json');
      fs.writeFileSync(configFile, JSON.stringify({ kind, ...settings, reportPath: outputFile }));
      const child = require('node:child_process').spawnSync(process.execPath, ['--max-old-space-size=384', path.join(__dirname, 'fixtures/backup-record-limit-worker.cjs'), configFile], { windowsHide: true, stdio: 'inherit' });
      assert.equal(child.status, 0, 'The isolated ' + kind + ' worker must finish under its actual memory limit.');
      const output = JSON.parse(fs.readFileSync(outputFile, 'utf8')); assert.equal(output.passed, true); return output;
    };
    const nativeResult = runLimitedWorker('native-audit', { directory: fixture19.root, sourceHash: databaseHash, expected });
    const auditEvidence = nativeResult.audit; assert.equal(native.hashFile(fixture19.file), databaseHash);
    console.log(JSON.stringify({ phase: 'near-limit-native-audit-verified', canonicalBytes: expected.canonicalBytes, compactBytes: expected.compactBytes }));
    const decodedLength = parser.MAX_RECORD_BYTES - 2048;
    const file = path.join(root, 'near-limit-raw-escapes.json'), fd = fs.openSync(file, 'wx');
    try {
      fs.writeSync(fd, '{"schemaVersion":6,"data":{"beforeJson":"');
      const batch = '\\u0041'.repeat(32768); let remaining = decodedLength;
      while (remaining) { const count = Math.min(remaining, 32768); fs.writeSync(fd, count === 32768 ? batch : '\\u0041'.repeat(count)); remaining -= count; }
      fs.writeSync(fd, '"}}');
    } finally { fs.closeSync(fd); }
    const escapedResult = runLimitedWorker('raw-escapes', { sourcePath: file, workDirectory: root, decodedLength });
    return { singlePaymentCount: 1024, audit: auditEvidence, largestDecodedBytes: escapedResult.largestDecodedBytes, largestRawBytes: escapedResult.largestRawBytes,
      indexBytes: escapedResult.indexBytes, nativeWorker: nativeResult, rawEscapeWorker: escapedResult };
  });

  for (const fixture of [fixture18, fixture19]) require('./backup-stream-replay-test').removeFixture(fixture.root);
  assert(cases.every(row => row.passed), cases.filter(row => !row.passed).map(row => row.name + '\n' + row.error).join('\n\n'));
  console.log('BACKUP_SOURCE_SPAN_TEST_PASS ' + cases.length);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  const after = Object.fromEntries(sourceFiles.map(file => [file, native.hashFile(path.resolve(__dirname, '..', file))]));
  if (reportPath) { fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify({
    at: new Date().toISOString(), sourceHashesBefore: sourceHashes, sourceHashesAfter: after, sourceStable: JSON.stringify(sourceHashes) === JSON.stringify(after),
    testSha256: native.hashFile(__filename), nearRecordLimit: process.argv.includes('--near-record-limit'), cases,
    passed: cases.filter(row => row.passed).length, failed: cases.filter(row => !row.passed).length
  }, null, 2) + '\n'); }
  const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert(path.basename(resolved).startsWith('business-manager-source-span-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});
