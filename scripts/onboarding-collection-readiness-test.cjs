'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const file = path.join(__dirname, 'onboarding-test.js'), source = fs.readFileSync(file, 'utf8');
const start = source.indexOf('\nasync function waitForOnboardingCollectionModal(');
const end = source.indexOf('\nasync function assertAdvancedCommission(', start);
assert(start >= 0 && end > start);
let current, observations = [];
const node = (text, shown = true) => ({ textContent: text, shown,
  getBoundingClientRect: () => ({ width: shown ? 100 : 0, height: shown ? 40 : 0 }) });
function fixture(options = {}) {
  const title = node(options.title || '订单收款 - SO-TEST-1');
  const notice = node(options.notice || '本步任务：完成收款', options.noticeVisible !== false);
  const confirm = node('', options.confirmVisible !== false);
  const modal = Object.assign(node('', options.modalVisible !== false), { querySelector(selector) {
    return { '#modalTitle': title, '.onboarding-modal-task-notice': notice, '#confirmCollection': confirm }[selector] || null;
  } });
  return { modal: options.hidden ? null : modal, stage: options.stage ?? 7 };
}
const context = { assert: (yes, message) => { if (!yes) throw new Error(message); },
  document: { querySelector(selector) {
    if (selector === '#modalBackdrop:not(.hidden) .modal.collection-modal') return current.modal;
    if (selector === '#onboardingSandboxChrome[data-stage="7"]') return current.stage === 7 ? {} : null;
    return null;
  } }, getComputedStyle: element => ({ display: element.shown ? 'block' : 'none', visibility: 'visible' }) };
vm.createContext(context); vm.runInContext(source.slice(start, end), context, { filename: file });
async function execute(states, orderNo = 'SO-TEST-1') {
  observations = [];
  return context.waitForOnboardingCollectionModal({ async waitForFunction(predicate, argument, options) {
    assert.equal(options.timeout, 20000, 'Keep the original twenty-second UI deadline');
    for (current of states) { const ready = Boolean(predicate(argument)); observations.push(ready); if (ready) return; }
    throw new Error('No matching current collection modal');
  } }, orderNo);
}
(async () => {
  for (const [name, invalid] of [
    ['previous-order-notice', { title: '新增订单', notice: '本步任务：创建订单' }],
    ['other-order', { title: '订单收款 - SO-OTHER' }],
    ['hidden-dialog', { hidden: true }],
    ['hidden-confirm-button', { confirmVisible: false }],
    ['wrong-task', { notice: '本步任务：创建订单' }],
    ['other-stage', { stage: 6 }],
  ]) {
    await assert.rejects(execute([fixture(invalid)]), /No matching current collection modal/, name);
  }
  await execute([fixture({ hidden: true }), fixture()]); assert.deepEqual(observations, [false, true]);
  await assert.rejects(execute([fixture()], ''), /must retain its order number/);
  console.log(JSON.stringify({ passed: true, cases: 8, waitForCurrentOrder: true, originalDeadlineMs: 20000 }));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
