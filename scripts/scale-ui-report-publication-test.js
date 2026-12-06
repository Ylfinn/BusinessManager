'use strict';
const assert = require('node:assert/strict'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
let fs; try { fs = require('original-fs'); } catch { fs = require('node:fs'); }
const { renameMetadataFileWithRetry } = require('../src/shared/maintenance-journal');
const sourcePath = process.env.BUSINESS_MANAGER_REPORT_WRITER_SOURCE || path.join(__dirname, 'scale-ui-acceptance.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const start = source.indexOf('function save()'), end = source.indexOf('\nlet sessionSequence', start);
assert(start > 0 && end > start, 'Exercise the actual UI evidence writer');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-ui-report-publication-'));
const reportPath = path.join(root, 'result.json'), previous = '{"completedAt":null,"samples":[]}\n';
const report = { completedAt: '2026-11-15T00:00:00.000Z', samples: [{ success: true, amount: 12345678901234567890n }], note: '保留完整样本和失败证据', errors: [] };
const save = vm.runInNewContext('(' + source.slice(start, end).trim() + ')', { fs, reportPath, report, renameMetadataFileWithRetry });
const originalRename = fs.renameSync, originalWrite = fs.writeFileSync;
const checks = [];
try {
  save();
  assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).samples[0].amount, '12345678901234567890');
  assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).note, report.note);
  assert(!fs.existsSync(reportPath + '.writing'));
  checks.push('first publication retains Chinese and exact bigint');
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    fs.renameSync = originalRename; fs.writeFileSync(reportPath, previous);
    let attempts = 0;
    fs.renameSync = function (from, to) {
      assert.equal(path.resolve(to), reportPath);
      assert.equal(fs.readFileSync(reportPath, 'utf8'), previous, 'Never unlink the prior published evidence');
      if (++attempts <= 2) throw Object.assign(new Error('temporary report reader'), { code });
      return originalRename.apply(this, arguments);
    };
    if (process.platform === 'win32') {
      save(); assert.equal(attempts, 3);
      assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).completedAt, report.completedAt);
    } else {
      assert.throws(save, { code }); assert.equal(attempts, 1);
    }
    checks.push('transient ' + code);
  }
  for (const code of ['EPERM', 'EIO']) {
    fs.renameSync = originalRename; fs.writeFileSync(reportPath, previous);
    let attempts = 0;
    fs.renameSync = function () { attempts++; throw Object.assign(new Error('persistent publication failure'), { code }); };
    assert.throws(save, { code });
    assert.equal(attempts, code === 'EPERM' && process.platform === 'win32' ? 8 : 1);
    assert.equal(fs.readFileSync(reportPath, 'utf8'), previous);
    assert.equal(JSON.parse(fs.readFileSync(reportPath + '.writing', 'utf8')).samples.length, 1, 'Retain the complete unpublished final report');
    checks.push('persistent ' + code + ' preserves both reports');
  }
  fs.renameSync = originalRename; fs.writeFileSync(reportPath, previous);
  let renamed = false;
  fs.renameSync = function () { renamed = true; return originalRename.apply(this, arguments); };
  fs.writeFileSync = function () { throw Object.assign(new Error('report disk full'), { code: 'ENOSPC' }); };
  assert.throws(save, { code: 'ENOSPC' }); assert.equal(renamed, false);
  assert.equal(fs.readFileSync(reportPath, 'utf8'), previous);
  checks.push('write failure cannot replace prior report');
  console.log('SCALE_UI_REPORT_PUBLICATION_PASS ' + checks.length + ' ' + root);
} finally {
  fs.renameSync = originalRename; fs.writeFileSync = originalWrite;
  fs.writeFileSync(path.join(root, 'checks.json'), JSON.stringify({ checks, sourcePath, passed: checks.length === 7 }, null, 2));
}
