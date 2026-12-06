'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-report-stream-'));
const capture = (startText, endText) => { const start = source.indexOf(startText), end = source.indexOf(endText, start); assert(start >= 0 && end > start); return source.slice(start, end); };
const errors = [], uncaught = error => errors.push(error); process.on('uncaughtException', uncaught);
(async () => {
  let disposed = false;
  const context = { fs, path, process: { pid: process.pid }, crypto: require('node:crypto'), setImmediate, setTimeout,
    validateReportExportWorkbook: async () => {}, reportWorkbookXmlHead: () => '<Workbook>', reportWorkbookXmlFoot: () => '</Workbook>',
    desktopStore: { createReportReadSnapshot: async () => ({ amountFormatVersion: 2, currencyCode: 'USD', dispose: async () => { disposed = true; } }) },
    // Real export waits for a database page after writing its small header.
    writeDatabaseReportSheet: async stream => { await new Promise(resolve => setTimeout(resolve, 30)); await context.writeStreamChunk(stream, '<Row/>'); return { rows: 1, total: 1 }; }
  };
  vm.createContext(context);
  const streamStart = source.includes('const WRITE_STREAM_FAILURES') ? 'const WRITE_STREAM_FAILURES' : 'function writeStreamChunk(';
    vm.runInContext(capture(streamStart, '\nasync function writeJsonValueStreaming') + '\n'
    + capture('async function writeDatabaseReportWorkbookXml(', '\nfunction displayMetricsForWindow'), context);
  let timer, failure;
  try { await Promise.race([
    context.writeDatabaseReportWorkbookXml(path.join(root, 'missing-directory', 'report.xls'), { querySheets: [{}] }, () => ({})),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Export stayed pending after filesystem failure')), 1000); })
  ]); } catch (error) { failure = error; } finally { clearTimeout(timer); }
  assert.equal(errors.length, 0, 'Async file-open errors must be owned by the export, not uncaught by the main process');
  assert.equal(failure?.code, 'ENOENT', 'Return the original filesystem error promptly');
  assert(disposed, 'A failed output still releases its database snapshot');
  assert.deepEqual(fs.readdirSync(root), [], 'No final or temporary file was published');
  disposed = false;
  const good = path.join(root, 'report.xls');
  await context.writeDatabaseReportWorkbookXml(good, { querySheets: [{}] }, () => ({}));
  assert(fs.readFileSync(good, 'utf8').endsWith('<Row/></Workbook>')); assert(disposed);
  context.ENCRYPTED_BACKUP_MAGIC = 'STREAM-TEST\n';
  vm.runInContext(capture('async function writeJsonValueStreaming(', '\nfunction captureReportExportSession'), context);
  const input = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => ['key' + index, '测试值']));
  for (const [kind, write] of [
    ['json', file => context.writeJsonFileStreaming(file, input)],
    ['encrypted', file => context.writeEncryptedJsonFileStreaming(file, input, 'Stream-Password-123')]
  ]) {
    await assert.rejects(write(path.join(root, 'missing-directory', kind)), error => {
      assert.equal(error.code, 'ENOENT', kind + ': ' + error.stack); return true;
    });
    const file = path.join(root, kind); await write(file);
    if (kind === 'json') assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), input);
    else {
      const crypto = require('node:crypto'), content = fs.readFileSync(file), metadataEnd = content.indexOf(10, Buffer.byteLength(context.ENCRYPTED_BACKUP_MAGIC));
      const metadata = JSON.parse(content.subarray(Buffer.byteLength(context.ENCRYPTED_BACKUP_MAGIC), metadataEnd));
      const key = crypto.scryptSync('Stream-Password-123', Buffer.from(metadata.salt, 'base64'), 32, { N: 16384, r: 8, p: 1 });
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(metadata.iv, 'base64'));
      decipher.setAuthTag(content.subarray(-16));
      assert.deepEqual(JSON.parse(Buffer.concat([decipher.update(content.subarray(metadataEnd + 1, -16)), decipher.final()]).toString('utf8')), input);
      key.fill(0);
    }
  }
  assert.equal(errors.length, 0, 'Plain/encrypted JSON failures cannot escape the operation either');
  console.log('REPORT_STREAM_ERRORS_PASS', root);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => process.off('uncaughtException', uncaught));
