'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), vm = require('node:vm');
const sourceFile = path.resolve(__dirname, '../src/renderer/app.js');
const source = fs.readFileSync(sourceFile, 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('  state.modal.onSave = async () => {', source.indexOf('const confirmCollectionButton ='));
const end = source.indexOf('\n}\n\nconst CUSTOMER_DEBT_PANEL_PAGE_SIZE', start);
assert(start >= 0 && end > start, 'The actual collection completion handler must be tested');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const resultArg = process.argv.find(value => value.startsWith('--result='));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-payment-completion-'));
const report = { kind: 'actual-renderer-payment-completion-vm', sourceFile, sourceSha256: hash(sourceFile), testSha256: hash(__filename), root,
  limitation: 'Checks refresh/printing coordination in the actual handler with held promises; real Electron and SQL are verified separately.', cases: [] };
const defer = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
async function check(name, { print = false, suppress = false, sandbox = false } = {}) {
  const refresh = defer(), confirmation = defer(), printed = [], prompts = [], events = [];
  const updated = { orderNo: 'SO-20261107-00001', paidAmount: 100, financialEffective: true };
  const box = { state: { modal: {} }, commissionPreviewTimer: 0, clearTimeout() {}, cashManuallyEdited: true,
    loadCollectionCommissionPreview: async () => ({}), calculateRemaining: () => true, validateOnboardingSandboxPayment: () => '',
    order: { orderNo: updated.orderNo }, confirmedParts: { cashAmount: 100, returnDeduction: 0, commissionDeduction: 0 },
    paymentTenders: { __paymentTenders: { validate: () => true, values: () => [{ method: 'Cash' }] } },
    source: '订单收款', latestCommissionPreview: {}, options: { suppressPrintPrompt: suppress }, confirmPaymentAction: async () => true,
    mutateOrderPayment: async () => { events.push('committed'); return updated; }, orderFromMutationResult: result => result,
    recordOrderPaymentIslandEvent: result => { assert.equal(result, updated); events.push('notified'); },
    closeModal: () => { box.state.modal = null; events.push('closed'); }, onboardingSandboxActive: () => sandbox,
    render: () => events.push('sandbox-render'), renderTableAndStats: () => { events.push('refresh-start'); return refresh.promise; },
    appConfirm: (_message, options) => { assert.equal(options.title, '打印订单'); prompts.push(options); return confirmation.promise; },
    printDocument: (module, result) => { assert.equal(module.id, 'orderMoney'); assert.equal(result, updated); printed.push(result); },
    showToast: message => { throw new Error(message); } };
  vm.createContext(box); vm.runInContext(source.slice(start, end), box, { filename: sourceFile });
  let settled = false; const saving = box.state.modal.onSave().finally(() => { settled = true; });
  const row = { name };
  try {
    await flush();
    assert(events.includes('committed')); assert(events.includes('notified')); assert(events.includes('closed'));
    if (sandbox) { await saving; assert(events.includes('sandbox-render')); assert(!events.includes('refresh-start')); assert.equal(prompts.length, 0); }
    else {
      assert(events.includes('refresh-start')); assert.equal(settled, false);
      assert.equal(prompts.length, suppress ? 0 : 1, 'The printing choice must be available while the committed table refresh is running');
      confirmation.resolve(print); await flush();
      assert.equal(settled, false, 'Completion must still wait for the refreshed business result');
      assert.equal(printed.length, 0, 'Printing starts only after the committed result refresh');
      refresh.resolve(); await saving; assert.equal(printed.length, !suppress && print ? 1 : 0);
    }
    row.passed = true;
  } catch (error) { row.passed = false; row.error = error.stack; }
  finally { refresh.resolve(); confirmation.resolve(false); await saving.catch(error => { row.passed = false; row.error ||= error.stack; }); row.events = events; report.cases.push(row); }
}
(async () => {
  await check('decline-print-while-refreshing'); await check('accept-print-after-refresh', { print: true });
  await check('suppressed-prompt-waits-for-refresh', { suppress: true }); await check('onboarding-sandbox-completion', { sandbox: true });
  report.sourceUnchanged = report.sourceSha256 === hash(sourceFile); report.passed = report.sourceUnchanged && report.cases.every(row => row.passed);
  const result = resultArg ? path.resolve(resultArg.slice('--result='.length)) : path.join(root, 'result.json');
  fs.writeFileSync(result, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ result, passed: report.passed, cases: report.cases }));
  if (!report.passed) process.exitCode = 1;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
