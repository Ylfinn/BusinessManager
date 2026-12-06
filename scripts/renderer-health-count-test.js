'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { source, sourcePath } = require('./fixtures/renderer-review-source.cjs')();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-health-count-'));
const report = { sourcePath, sourceSha256: crypto.createHash('sha256').update(source).digest('hex'), cases: [] };
const context = { state: { databaseHealthReport: null }, document: { createElement: () => ({ append() {} }) },
  databaseHealthStatusClass: () => 'ok', databaseHealthStatusLabel: () => '正常',
  databaseHealthMetric: (label, value) => { context.metrics[label] = String(value); return {}; }, databaseHealthIssueList: () => ({}),
  money: value => require('../src/shared/money').minorToDecimal(value, 'USD'),
  runDatabaseHealthCheck() {}, rebuildRelationalDatabaseCache() {}, exportDatabaseHealthReport() {} };
vm.createContext(context);
vm.runInContext(source.match(/function createDatabaseHealthCard\([^]*?\n\}/)[0], context);
try {
  for (const [orders, goods] of [[100000,1000],[200000,512],[1,0]]) {
    context.metrics = {};
    context.state.databaseHealthReport = { ok: true, engine: 'native', schemaVersion: 19, issues: [], tableCounts: { sales_order: orders, goods } };
    context.createDatabaseHealthCard(); report.cases.push({ orders, goods, rendered: context.metrics });
    assert.equal(Number(context.metrics['订单'].replaceAll(',', '')), orders, 'A database row count is not a minor-unit monetary amount');
    assert.equal(Number(context.metrics['商品'].replaceAll(',', '')), goods);
  }
  report.passed = true; console.log('RENDERER_HEALTH_COUNT_PASS');
} catch (error) { report.passed = false; report.error = error.stack; console.error(error.stack); process.exitCode = 1; }
finally { fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2)); console.log('Evidence: ' + root); }
