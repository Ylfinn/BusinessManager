'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const source = require('./fixtures/renderer-review-source.cjs')(), runtime = require('./fixtures/renderer-review-runtime.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-modal-lifecycle-'));
const report = { sourcePath: source.sourcePath, sourceSha256: source.sourceSha256, testSha256: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'), checks: [],
  limitations: ['Actual modal/prompt/member-center functions run in a structural DOM with controlled async endpoints.', 'No browser, main-process authorization, real database mutation or scale acceptance is exercised.'] };
const settle = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture() {
  const context = runtime(source);
  context.loadFunctions('appPrompt', 'showLoginStatus', 'captureModalReadOwner', 'openCommissionGroupMembersCenter');
  return context;
}
async function groupFixture() {
  const context = fixture();
  context.state.data.settings.ledgerGeneration = 'ledger-A';
  Object.assign(context, { mutations: [], appConfirm: async () => true, commissionNextMonthStart: () => '2026-11-01',
    createCommissionCustomerControl: async () => { const node = context.document.createElement('input'); node.__smartOptions = []; return node; },
    commissionQuery: async () => ({ rows: [{ customerId: 1, customerName: 'Fixture customer', groupName: 'Fixture group', effectiveFrom: '2026-01-01' }], page: 1, pageCount: 1, total: 1 }),
    mutateDesktopCommissionAction: async (action, payload) => { context.mutations.push({ action, payload }); } });
  await context.openCommissionGroupMembersCenter({ id: 7, name: 'Fixture group' }); await settle();
  const remove = context.nodes.find(node => node.handlers.click?.length && node.isConnected);
  assert(remove, 'A real rendered member-row removal callback must exist');
  return { context, remove: () => remove.handlers.click[0]() };
}
(async () => {
  await check('replacing a modal calls the previous cleanup once', () => {
    const context = fixture(); let cleanups = 0;
    context.openModal('First', [], {}); context.state.modal.cleanup = () => { cleanups++; };
    context.openModal('Second', [], {}); assert.equal(cleanups, 1);
    context.closeModal(); assert.equal(cleanups, 1);
    return { cleanups };
  });
  await check('replacing an unresolved prompt settles its promise', async () => {
    const context = fixture(); let settled = false, answer;
    const pending = context.appPrompt('Original prompt').then(value => { settled = true; answer = value; });
    context.openModal('Replacement view', [], {}); await settle();
    assert.equal(settled, true); assert.equal(answer, null); await pending;
    assert.equal(context.dom.modalTitle.textContent, 'Replacement view');
    return { settled, answer };
  });
  await check('replacement cleanup removes customer-funds modal styling', () => {
    const context = fixture(), modal = context.document.querySelector('.modal');
    context.openModal('Customer funds', [], {}); modal.classList.add('customer-funds-modal');
    context.state.modal.cleanup = () => modal.classList.remove('customer-funds-modal');
    context.openModal('Receive funds', [], {});
    assert.equal(modal.classList.contains('customer-funds-modal'), false);
    return { className: modal.className };
  });
  await check('replacing a cloud-gated prompt retains the new prompt gate layer', async () => {
    const context = fixture(), gate = context.document.createElement('div'); gate.id = 'cloudAccessOverlay'; context.document.body.append(gate);
    let firstSettled = false, answer;
    const first = context.appPrompt('First gated prompt').then(value => { firstSettled = true; answer = value; });
    const second = context.appPrompt('Second gated prompt'); await settle();
    const gateLayer = context.dom.modalBackdrop.classList.contains('cloud-gate-modal-backdrop');
    context.closeModal(); await second;
    assert(firstSettled); assert.equal(answer, null); await first;
    assert.equal(gateLayer, true); assert.equal(context.dom.modalBackdrop.classList.contains('cloud-gate-modal-backdrop'), false);
    return { firstSettled, gateLayer };
  });
  for (const id of ['requiredPasswordChangeForm', 'loginForm']) {
    await check(id + ' displays validation errors', () => {
      const context = fixture(), overlay = context.document.createElement('div'), form = context.document.createElement('form'); form.id = id;
      const status = context.document.createElement('div'); status.className = 'login-status'; form.appendChild(status); overlay.appendChild(form);
      context.showLoginStatus(overlay, 'Passwords do not match', 'error');
      assert.equal(status.textContent, 'Passwords do not match'); assert(status.classList.contains('is-error'));
      return { text: status.textContent };
    });
  }
  await check('member removal survives the real reason-prompt modal transition', async () => {
    const { context, remove } = await groupFixture();
    const work = remove();
    assert.equal(context.dom.modalTitle.textContent, '预约移出客户分组');
    await context.state.modal.onSave({ value: 'Reviewed membership change' }); await work;
    assert.equal(context.mutations.length, 1);
    assert.equal(context.mutations[0].action, 'desktop-commission-group-members-schedule');
    assert.deepEqual([...context.mutations[0].payload.customerIds], [1]);
    assert.equal(context.mutations[0].payload.operation, 'remove');
    assert(context.notices.some(message => message.includes('已预约')));
    return { mutation: context.mutations[0] };
  });
  await check('cancelling member removal returns to the member center', async () => {
    const { context, remove } = await groupFixture();
    const work = remove(); context.closeModal(); await work;
    assert.equal(context.mutations.length, 0); assert(context.state.modal);
    assert.equal(context.dom.modalTitle.textContent, 'Fixture group · 分组成员管理');
    return { returned: true, mutations: 0 };
  });
  await check('navigation during member removal prevents a stale mutation', async () => {
    const { context, remove } = await groupFixture();
    const work = remove(); context.applicationRenderSequence += 1;
    await context.state.modal.onSave({ value: 'Obsolete request' }); await work;
    assert.equal(context.mutations.length, 0); return { mutations: 0 };
  });
  for (const outcome of ['success', 'failure']) for (const change of ['render', 'owner', 'user', 'ledger']) {
    await check('member-removal ' + outcome + ' notice is not published after reopening changes ' + change, async () => {
      const { context, remove } = await groupFixture(), reopenedControl = deferred(); let controlRequested = false, disposed = false;
      context.createCommissionCustomerControl = () => { controlRequested = true; return reopenedControl.promise; };
      if (outcome === 'failure') context.mutateDesktopCommissionAction = async (action, payload) => { context.mutations.push({ action, payload }); throw new Error('OLD MEMBERSHIP FAILURE'); };
      const work = remove(); await context.state.modal.onSave({ value: 'Reviewed membership change' }); await settle();
      assert(controlRequested, 'The real reopened center must be waiting on its customer control');
      if (change === 'render') context.applicationRenderSequence++;
      if (change === 'owner') context.openModal('Replacement editor', [], {});
      if (change === 'user') context.state.currentUser = { id: 2, username: 'other' };
      if (change === 'ledger') context.state.data.settings.ledgerGeneration = 'ledger-B';
      const control = context.document.createElement('input'); control.__smartOptions = []; control.__disposeSmartControl = () => { disposed = true; };
      reopenedControl.resolve(control); await work;
      assert.equal(context.mutations.length, 1, 'The previously confirmed mutation endpoint was called exactly once');
      assert.equal(context.notices.length, 0); assert(disposed, 'The detached reopened control must be disposed');
      return { mutationCalls: context.mutations.length, notices: context.notices, disposed };
    });
  }
  await check('a current membership failure still returns to the center and shows its error', async () => {
    const { context, remove } = await groupFixture();
    context.mutateDesktopCommissionAction = async () => { throw new Error('CURRENT MEMBERSHIP FAILURE'); };
    const work = remove(); await context.state.modal.onSave({ value: 'Reviewed membership change' }); await work;
    assert.equal(context.notices.at(-1), 'CURRENT MEMBERSHIP FAILURE');
    assert.equal(context.dom.modalTitle.textContent, 'Fixture group · 分组成员管理');
    return { notice: context.notices.at(-1) };
  });
  report.passed = report.checks.every(row => row.passed);
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ evidence: root, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Renderer modal lifecycle regression failed');
  console.log('RENDERER_MODAL_LIFECYCLE_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
