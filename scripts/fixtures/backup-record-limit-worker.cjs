'use strict';
// A fresh process models the production maintenance worker's 384 MiB old-gen
// limit. Fixture creation and test expectations must not retain extra copies
// of the tested 32 MiB record in this worker.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const repository = path.resolve(__dirname, '../..'), native = require('../../src/store/backup-native');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const report = { kind: config.kind, passed: false, heapLimitBytes: require('node:v8').getHeapStatistics().heap_size_limit, phases: [] };
const checkpoint = phase => {
  const next = { phase, at: new Date().toISOString(), memory: process.memoryUsage() }; report.phases.push(next);
  fs.writeFileSync(config.reportPath, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ recordLimit: config.kind, phase, heapUsed: next.memory.heapUsed }));
};
(async () => {
  checkpoint('starting');
  if (config.kind === 'native-audit') {
    const root = fs.realpathSync(config.directory);
    assert(path.basename(root).startsWith('business-manager-money-v2-runtime-'));
    assert.equal(native.hashFile(path.join(root, 'business-manager.sqlite')), config.sourceHash);
    require('../../src/store/runtime-environment').initializeStoreEnvironment({ allowMainThreadForTest: true, role: 'reader', dataRoot: root,
      appDataRoot: root, tempRoot: root, appPath: repository, persistentConnections: false,
      dataContract: require('../../src/shared/update-data-contract').contractForMode('v2') });
    const store = require('../../src/store'), backup = require('../../src/store/business-backup'), originalOpen = backup.openSnapshotFile, expected = config.expected;
    function verifyModule(index) {
      const pointer = '/snapshot/modules/business/tables/audit_log', row = index.page(pointer, { offset: expected.originalCount, limit: 1 }).rows[0];
      assert.equal(row.id, expected.id); assert.equal(hash(row.payload_json), expected.portablePayloadHash);
      const range = index.db.native.prepare('SELECT * FROM backup_json_array WHERE path=? AND position=?').get(pointer, expected.originalCount);
      assert.equal(range.canonical_bytes, expected.canonicalBytes); assert.equal(range.value_json, null);
      return { sourceRangeBytes: range.source_length };
    }
    function verifyPreview(index) {
      const row = index.page('/snapshot/data/auditLog', { offset: expected.originalCount, limit: 1 }).rows[0];
      assert.equal(hash(row.beforeJson), expected.beforeHash); assert.equal(hash(row.afterJson), expected.afterHash);
      for (const value of [row.before, row.after]) {
        assert.equal(value.paymentRecords.length, 1024);
        assert(value.paymentRecords.every((payment, position) => payment.id === position + 1 && payment.amount === 100
          && payment.currencyCode === 'USD' && payment.note === 'p'.repeat(expected.noteLength)));
      }
    }
    backup.openSnapshotFile = async (...args) => {
      const index = await originalOpen(...args);
      try {
        checkpoint('indexed'); const range = verifyModule(index); checkpoint('module-verified'); verifyPreview(index); checkpoint('preview-verified');
        report.audit = { ...expected, ...range, indexBytes: fs.statSync(index.indexPath).size, sourceSpans: index.information.sourceSpans, nativeRowAndPortablePreviewVerified: true };
        return index;
      } catch (error) { index.close({ remove: true }); throw error; }
    };
    let result, phase = '';
    try {
      result = await store.queryBusinessBackupFile({ onProgress(value) { if (phase !== value.phase) { phase = value.phase; checkpoint(phase); } } });
      assert(report.audit); report.audit.backupBytes = result.fileBytes;
      assert(!fs.readdirSync(result.workDirectory).some(name => name.startsWith('.backup-index-')));
      assert.equal(native.hashFile(path.join(root, 'business-manager.sqlite')), config.sourceHash); checkpoint('complete-workflow-verified');
    } finally { backup.openSnapshotFile = originalOpen; if (result) store.disposeBusinessBackupWork(result); }
  } else {
    assert.equal(config.kind, 'raw-escapes'); assert(path.basename(config.workDirectory).startsWith('business-manager-source-span-'));
    const parser = require('../../src/store/backup-parser');
    const index = await parser.openSnapshotFile(config.sourcePath, { workDirectory: config.workDirectory, allowLegacy: true });
    try {
      checkpoint('indexed');
      const value = index.read('/data/beforeJson'); assert.equal(value.length, config.decodedLength);
      const expected = crypto.createHash('sha256'), batch = 'A'.repeat(32768); let remaining = config.decodedLength;
      while (remaining) { const count = Math.min(remaining, batch.length); expected.update(count === batch.length ? batch : batch.slice(0, count)); remaining -= count; }
      assert.equal(hash(value), expected.digest('hex'));
      const row = index.db.native.prepare("SELECT * FROM backup_json_node WHERE path='/data/beforeJson'").get();
      assert(row.source_length > parser.MAX_RECORD_BYTES * 5 && row.canonical_bytes < parser.MAX_RECORD_BYTES);
      report.largestDecodedBytes = row.canonical_bytes; report.largestRawBytes = row.source_length; report.indexBytes = fs.statSync(index.indexPath).size;
      checkpoint('raw-escape-value-verified');
    } finally { index.close({ remove: true }); }
  }
  report.passed = true;
})().catch(error => { report.error = error.stack; process.exitCode = 1; console.error(error.stack); }).finally(() => {
  report.resourceUsage = process.resourceUsage(); report.finishedAt = new Date().toISOString(); fs.writeFileSync(config.reportPath, JSON.stringify(report, null, 2) + '\n');
});
