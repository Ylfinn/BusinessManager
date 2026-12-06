'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if(process.argv.includes('--native') && !process.versions.electron) {
  const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0'},windowsHide:true,stdio:'inherit'});
  process.exit(result.status ?? 1);
}
const backup = require('../src/store/business-backup'), parser = require('../src/store/backup-parser'), native = require('../src/store/backup-native');
const { openLocalBackupReviewIndex } = require('../src/store/backup-review-index');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-review-index-'));
const reportPath = process.argv.find(value => value.startsWith('--report='))?.slice(9), cases = [];
const sourceFiles = ['src/store/backup-review-index.js', 'src/store/backup-source-spans.js', 'src/store/backup-parser.js', 'src/store/money-migration-task-files.js', 'src/store/money-migration-file.js', 'scripts/backup-review-index-test.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, native.hashFile(path.resolve(__dirname, '..', file))]));
const beforeHashes = hashes();
let fixture;
function sign(value) {
  for (const module of Object.values(value.snapshot.modules)) { module.counts = Object.fromEntries(Object.entries(module.tables).map(([name, rows]) => [name, rows.length])); module.checksum = backup.checksum(module.tables); }
  const { checksum, ...content } = value.snapshot; value.snapshot.checksum = backup.checksum(content); return value;
}
async function record(name, fn) { try { cases.push({ name, passed: true, ...await fn() }); } catch (error) { cases.push({ name, passed: false, error: error.stack }); } }
function measureReads(indexPath, sourcePath, fn) {
  const saved = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync }, open = new Map(), bytes = { index: 0, source: 0 };
  fs.openSync = (file, ...args) => {
    const fd = saved.openSync(file, ...args);
    if (String(file) === indexPath || String(file) === sourcePath) open.set(fd, String(file) === indexPath ? 'index' : 'source');
    return fd;
  };
  fs.readSync = (fd, ...args) => { const count = saved.readSync(fd, ...args); if (open.has(fd)) bytes[open.get(fd)] += count; return count; };
  fs.closeSync = fd => { const result = saved.closeSync(fd); open.delete(fd); return result; };
  try { const result = fn(); assert.equal(open.size, 0, 'Review pages must release every held source/index descriptor.'); return { result, bytes }; }
  finally { Object.assign(fs, saved); }
}

(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ schemaVersion: 19, native:process.argv.includes('--native') });
  const value = await fixture.store.queryBusinessBackupSnapshot(), table = 'customer_commission_account';
  const group = Object.keys(value.snapshot.modules).find(name => table in value.snapshot.modules[name].tables);
  const rows = [0, 1].map(position => ({ customer_id: position + 1, currency_code: 'USD', available_balance: 123 + position, recovery_balance: 0,
    created_at: '2026-10-15 00:00:00', updated_at: '2026-10-15 00:00:00', payload_json: JSON.stringify({ note: (position ? 'B' : 'A').repeat(150000), position }) }));
  value.snapshot.modules[group].tables[table] = rows; sign(value);
  const sourcePath = path.join(root, 'source.json'), indexPath = path.join(root, 'source.index.sqlite'), pointer = '/snapshot/modules/' + group + '/tables/' + table;
  fs.writeFileSync(sourcePath, JSON.stringify(value, null, 2));
  const index = await parser.openSnapshotFile(sourcePath, { indexPath, workDirectory: root });
  const spans = index.db.native.prepare('SELECT * FROM backup_json_array WHERE path=? ORDER BY position').all(pointer);
  const information = structuredClone(index.information); index.close();
  const task = { dir: root, record: { sourceIndexHash: native.hashFile(indexPath), sourceBackup: information } };
  const read = position => { const handle = openLocalBackupReviewIndex(task); try { return handle.page(pointer, { offset: position, limit: 1 }); } finally { handle.close(); } };
  await record('A verified index is hashed once; each later page reads only its requested source range', () => {
    const first = measureReads(indexPath, sourcePath, () => read(0)), second = measureReads(indexPath, sourcePath, () => read(1));
    assert.deepEqual(first.result.rows, [rows[0]]); assert.deepEqual(second.result.rows, [rows[1]]);
    assert.equal(first.bytes.index, fs.statSync(indexPath).size); assert.equal(second.bytes.index, 0);
    assert.equal(first.bytes.source, spans[0].source_length); assert.equal(second.bytes.source, spans[1].source_length);
    assert(first.bytes.source < information.fileBytes); assert.equal(first.result.total, 2);
    const db = native.openImmutableDatabase(indexPath);
    let plan;
    try { plan = db.native.prepare('EXPLAIN QUERY PLAN SELECT * FROM backup_json_array WHERE path=? AND position>=? AND position<? ORDER BY position').all(pointer, 0, 1).map(row => row.detail); }
    finally { db.close(); }
    assert(plan.some(text => /SEARCH.*PRIMARY KEY.*path=.*position>.*position</.test(text)), JSON.stringify(plan));
    return { firstPage: first.bytes, secondPage: second.bytes, indexBytes: fs.statSync(indexPath).size, sourceBytes: information.fileBytes, queryPlan: plan };
  });
  await record('Wrong trusted digests and unsupported paths cannot bypass review scope', () => {
    assert.throws(() => openLocalBackupReviewIndex({ ...task, record: { ...task.record, sourceIndexHash: '0'.repeat(64) } }), { code: 'MONEY_MIGRATION_TASK_INVALID' });
    assert.throws(() => openLocalBackupReviewIndex({ ...task, record: { ...task.record, sourceBackup: { ...information, fileSha256: '0'.repeat(64) } } }), { code: 'MONEY_MIGRATION_TASK_INVALID' });
    const handle = openLocalBackupReviewIndex(task);
    try {
      for (const options of [{ offset: -1 }, { offset: 1.5 }, { limit: 1001 }]) assert.throws(() => handle.page(pointer, options), { code: 'MONEY_MIGRATION_TASK_INVALID' });
      assert.throws(() => handle.page('/snapshot/data/orders'), { code: 'MONEY_MIGRATION_TASK_INVALID' });
      assert.equal(handle.toSource, undefined); assert.equal(handle.read, undefined);
    } finally { handle.close(); }
  });
  for(const hasResolved of [false,true])await record('The money-review row decorator uses the bounded reader for a table without id ('+(hasResolved?'current':'legacy')+' review schema)', () => {
    fs.copyFileSync(fixture.file, path.join(root, 'source.sqlite'));
    const reviewFile = 'review-'+(hasResolved?'current':'legacy')+'.sqlite', db = native.openNativeDatabase(path.join(root, reviewFile));
    const fingerprint = 'a'.repeat(64), issue = { code: 'MONEY_CURRENCY_REVIEW_REQUIRED', table, id: 0, fields: ['available_balance'] };
    try {
      // Match the columns and indexes created by newReviewDatabase. Earlier
      // real review files lacked only the resolved-currency cache, not the
      // issue identity and sequence required by canonical paged reading.
      db.run('CREATE TABLE migration_plan(singleton INTEGER PRIMARY KEY CHECK(singleton=1),value_json TEXT NOT NULL);'
        + 'CREATE TABLE migration_choice(sequence INTEGER PRIMARY KEY,key TEXT NOT NULL UNIQUE,value_json TEXT NOT NULL);'
        + 'CREATE TABLE migration_issue(sequence INTEGER PRIMARY KEY,code TEXT NOT NULL,table_name TEXT,record_id TEXT,currency_position INTEGER,other_position INTEGER,detail_json TEXT NOT NULL);'
        + 'CREATE INDEX migration_issue_identity ON migration_issue(code,table_name,record_id);'
        + 'CREATE UNIQUE INDEX migration_issue_currency_page ON migration_issue(currency_position); CREATE UNIQUE INDEX migration_issue_other_page ON migration_issue(other_position);'
        + (hasResolved?'CREATE TABLE migration_resolved_currency(key TEXT PRIMARY KEY,currency_code TEXT NOT NULL);':''));
      db.native.prepare('INSERT INTO migration_plan VALUES(1,?)').run(JSON.stringify({ fingerprint, sourceChecksum: information.snapshotChecksum, currencyIssueCount: 1, otherIssueCount: 0 }));
      db.native.prepare('INSERT INTO migration_issue(sequence,code,table_name,record_id,currency_position,other_position,detail_json) VALUES(0,?,?,?,0,NULL,?)')
        .run(issue.code,table,String(issue.id),JSON.stringify(issue));
    } finally { db.close(); }
    task.record.reviewFile = reviewFile; task.record.baselineReviewFile = reviewFile; task.record.review = { fingerprint };
    const reviewHash=native.hashFile(path.join(root,reviewFile));
    const measured = measureReads(indexPath, sourcePath, () => require('../src/store/money-migration-task-files').readFileReview(task, 1));
    assert.equal(measured.result.issues[0].originalValues.available_balance, 123);
    assert.equal(measured.bytes.index, 0); assert.equal(measured.bytes.source, spans[0].source_length);
    assert.equal(measured.result.summary.currencyIssueCount,1);assert.equal(measured.result.filteredTotal,1);
    assert.equal(native.hashFile(path.join(root,reviewFile)),reviewHash,'Paged review must preserve the sealed review file.');
    return { bytes: measured.bytes, recordLabel: measured.result.issues[0].recordLabel,hasResolved };
  });
  await record('An unchanged displayed range is not misrepresented as proof of the complete source', () => {
    const before = fs.statSync(sourcePath), fd = fs.openSync(sourcePath, 'r+'), raw = Buffer.alloc(spans[1].source_length);
    try {
      fs.readSync(fd, raw, 0, raw.length, spans[1].source_offset);
      const found = raw.indexOf(Buffer.from('B'.repeat(64))); assert(found >= 0);
      fs.writeSync(fd, Buffer.from('C'), 0, 1, spans[1].source_offset + found + 20);
    } finally { fs.closeSync(fd); }
    fs.utimesSync(sourcePath, before.atime, before.mtime);
    assert.deepEqual(read(0).rows, [rows[0]], 'Display-only reads can prove this unchanged range.');
    assert.throws(() => read(1), { code: 'BACKUP_FILE_CHANGED' });
    assert.throws(() => parser.openSnapshotIndex(indexPath, { expectedHash: information.fileSha256 }), { code: 'BACKUP_FILE_CHANGED' }, 'Import/restore must still reject any source change.');
  });
  await record('An in-place index change with preserved size and mtime invalidates the cached digest', () => {
    const before = fs.statSync(indexPath), db = native.openNativeDatabase(indexPath);
    try { db.native.prepare('UPDATE backup_json_array SET canonical_sha256=? WHERE path=? AND position=0').run('f'.repeat(64), pointer); }
    finally { db.close(); }
    fs.utimesSync(indexPath, before.atime, before.mtime); assert.equal(fs.statSync(indexPath).size, before.size);
    assert.throws(() => read(0), { code: 'MONEY_MIGRATION_TASK_INVALID' });
  });
  assert(cases.every(row => row.passed), cases.filter(row => !row.passed).map(row => row.name + ': ' + row.error).join('\n'));
  console.log('BACKUP_REVIEW_INDEX_TEST_PASS ' + cases.length);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  if (reportPath) { fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify({ at: new Date().toISOString(), beforeHashes, afterHashes: hashes(), cases }, null, 2) + '\n'); }
  if (fixture) require('./backup-stream-replay-test').removeFixture(fixture.root);
  const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert(path.basename(resolved).startsWith('business-manager-review-index-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});
