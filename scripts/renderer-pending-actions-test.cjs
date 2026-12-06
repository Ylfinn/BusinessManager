'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { withTimeout } = require('./test-paths');
const candidate = require('./fixtures/renderer-review-source.cjs')();
const outputIndex = process.argv.indexOf('--output');
const output = outputIndex < 0 ? fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-pending-actions-'))
  : path.resolve(process.argv[outputIndex + 1]);
fs.mkdirSync(output, { recursive: true });
const cases = [];
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const plain = value => JSON.parse(JSON.stringify(value));
async function check(id, action) { await action(); cases.push({ id, passed: true }); }
function goodsRuntime(native = true) {
  const reply = deferred(), sent = [], toasts = [];
  const state = { goodsMaintainDraftRows: [{ _draftId: 1, categoryId: 7, name: 'Category', color: 'Black', size: '2', originalPrice: 100, discount: 1, warn: 10 }],
    goodsMaintainNextDraftId: 2, data: { goods: [] } };
  const ctx = vm.createContext({ state, window: { desktopAPI: native ? { mutateDatabase() {} } : null },
    ensureGoodsMaintainSelection: () => 7, categoryHasChildren: () => false, categoryName: () => 'Category', MAX_GOODS_SIZE: 100,
    isValidGoodsSize: value => value === '-' || /^(?:[1-9]|[1-9][0-9]|100)$/.test(String(value)),
    normalizeGoodsSize: String, goodsColorOptions: () => ['Black', 'Brown'],
    boundedNumber: (value, options = {}) => Math.max(options.min ?? 0, Math.min(options.max ?? Infinity, Number(value ?? options.fallback ?? 0))),
    roundGoodsPrice: Number, goodsDiscountValue: Number, goodsPriorityValue: value => Number(value || 0), text: value => String(value ?? ''),
    normalizeGoodsPricing: record => { record.price = record.originalPrice * record.discount; },
    mutateDesktopGoodsBatchAdd: payload => { sent.push(plain(payload)); return reply.promise; },
    render() {}, resetTablePagination() {}, currentModule: () => ({ id: 'goodsMaintain' }), renderFilters() {}, renderActions() {}, renderTableAndStats() {},
    showToast: message => toasts.push(message), goodsSkuKey: row => row.color + ':' + row.size,
    findDuplicateGoodsSku: () => null, nextId: () => 1, appendBatchAddGoodsAudit() {}, persist: () => reply.promise });
  const names = ['goodsMaintainDraftRows', 'createGoodsMaintainDraft', 'clearGoodsMaintainDrafts', 'goodsMaintainRecordFromDraft', 'saveAllGoodsMaintainDrafts', 'startAddGoodsMaintainRow'];
  vm.runInContext(names.map(candidate.extract).join('\n'), ctx);
  return { ctx, state, reply, sent, toasts, save: () => vm.runInContext('saveAllGoodsMaintainDrafts(7)', ctx),
    add: () => vm.runInContext('startAddGoodsMaintainRow()', ctx) };
}
function healthRuntime() {
  const replies = [], toasts = [], paints = [];
  const state = { activeModuleId: 'dataManage', currentUser: { id: 1, roleId: 1 }, data: { settings: { ledgerGeneration: 'a' }, __revision: 1 }, databaseHealthReport: null };
  const ctx = vm.createContext({ state, rendererDatabaseEpoch: 1, text: value => String(value ?? ''),
    window: { desktopAPI: { checkDatabaseHealth() { const gate = deferred(); replies.push(gate); return gate.promise; } } },
    showToast: message => toasts.push(message), renderDataManagementPage: () => paints.push(state.activeModuleId) });
  vm.runInContext(['rendererDatabaseContextKey', 'runDatabaseHealthCheck'].map(candidate.extract).join('\n'), ctx);
  return { ctx, state, replies, toasts, paints, run: () => vm.runInContext('runDatabaseHealthCheck()', ctx) };
}
function historyRuntime() {
  const reply = deferred(), opened = [];
  const state = { currentUser: { id: 1 }, modal: null, data: { settings: { ledgerGeneration: 'a' }, __revision: 1 } };
  const ctx = vm.createContext({ state, rendererDatabaseEpoch: 1, modalReadSequence: 0, modalLifecycleSequence: 0, applicationRenderSequence: 0,
    commissionQuery: () => reply.promise, openModal: title => { opened.push(title); state.modal = { title }; },
    document: { querySelector: () => null }, dom: { modalBody: { innerHTML: '' } }, configureReadOnlyModal() {} });
  vm.runInContext(['rendererDatabaseContextKey', 'captureModalReadOwner', 'openCommissionRuleHistory'].map(candidate.extract).join('\n'), ctx);
  return { ctx, state, reply, opened, run: () => vm.runInContext('openCommissionRuleHistory({id:1,name:"规则"})', ctx) };
}
function customerRuntime(native = true) {
  const reply = deferred(), submitted = [], toasts = [], saveButton = { disabled: false };
  const state = { currentUser: { id: 1 }, modal: null, data: { customers: [], settings: { ledgerGeneration: 'a' } } };
  const ctx = vm.createContext({ state, rendererDatabaseEpoch: 1, modalLifecycleSequence: 0,
    window: { desktopAPI: native ? { mutateDatabase() {} } : null },
    openModal: (title, fields, draft) => { state.modal = { title, fields, draft: { ...draft } }; ctx.modalLifecycleSequence++; },
    closeModal: () => { state.modal = null; ctx.modalLifecycleSequence++; },
    salesRepNameOptions: () => ['销售甲'], sameSalesRepName: (a, b) => a === b, entitySchemas: { customers: { title: '客户' } },
    DEFAULT_MOBILE_PASSWORD: '123456', onboardingSandboxActive: () => false, text: value => String(value ?? ''),
    coerceRecord: (_entity, row) => row, applyMobileCredentialFields: async () => true, customerRenameBlockReasonWithDatabase: async () => '',
    sameCustomerName: (a, b) => a === b, mutateDesktopCustomerSave: value => { submitted.push(plain(value)); return reply.promise; },
    showToast: message => toasts.push(message), render() {}, $: () => saveButton, validateModalRequiredFields: () => '',
    clone: plain, nextEntityId: () => 1, appendRecordAudit() {}, persist: () => reply.promise });
  const statusAliases = candidate.source.match(/^const USER_DISABLED_STATUS_ALIASES = new Set\(\[[^]*?\]\);/m);
  assert(statusAliases, 'Missing actual renderer user status aliases');
  vm.runInContext(statusAliases[0] + '\n' + ['normalizedStatusText', 'userStatusDisabled', 'normalizeUserStatus',
    'openCustomerEditor', 'runModalSave'].map(candidate.extract).join('\n'), ctx);
  const open = () => vm.runInContext('openCustomerEditor({id:"customerManage",entity:"customers"})', ctx);
  open();
  const save = () => { ctx.savePayload = { name: '客户甲', salesRep: '销售甲', mobileEnabled: 1, mobilePassword: '123456' };
    return vm.runInContext('runModalSave(savePayload)', ctx); };
  return { ctx, state, reply, submitted, toasts, open, save, saveButton };
}
function arrearsRuntime(native = true) {
  const reply = deferred(), opened = [], toasts = [];
  const state = { currentUser: { id: 1 }, modal: null, fullDataLoaded: !native, data: { settings: { ledgerGeneration: 'a' }, __revision: 1 } };
  const ctx = vm.createContext({ state, rendererDatabaseEpoch: 1, modalReadSequence: 0, modalLifecycleSequence: 0, applicationRenderSequence: 0,
    window: { desktopAPI: native ? {} : null }, console: { warn() {} }, queryCustomerDebtOrderPage: () => reply.promise,
    openDebtRepaymentPanel: (...args) => opened.push(plain(args)), showToast: message => toasts.push(message) });
  vm.runInContext(['rendererDatabaseContextKey', 'captureModalReadOwner', 'openCustomerArrearsDetail'].map(candidate.extract).join('\n'), ctx);
  return { ctx, state, reply, opened, toasts, run: () => vm.runInContext('openCustomerArrearsDetail({name:"旧客户",currencyCode:"USD"})', ctx) };
}
async function drain() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
let harnessError = null;
withTimeout((async () => {
  await check('goods-new-draft-survives-pending-save', async () => {
    const h = goodsRuntime(), pending = h.save(); h.add();
    const newDraft = h.state.goodsMaintainDraftRows.find(row => row._draftId === 2);
    Object.assign(newDraft, { color: 'Brown', size: '4', originalPrice: 200 });
    const added = plain(newDraft);
    h.reply.resolve({ created: 1 }); await pending;
    assert.equal(h.sent[0].records.length, 1); assert.deepEqual(plain(h.state.goodsMaintainDraftRows), [added]);
  });
  await check('goods-edited-submitted-draft-survives', async () => {
    const h = goodsRuntime(), pending = h.save(); h.state.goodsMaintainDraftRows[0].originalPrice = 300;
    h.reply.resolve({ created: 1 }); await pending;
    assert.equal(h.sent[0].records[0].originalPrice, 100); assert.equal(h.state.goodsMaintainDraftRows[0].originalPrice, 300);
  });
  await check('goods-new-property-survives', async () => {
    const h = goodsRuntime(), pending = h.save(); h.state.goodsMaintainDraftRows[0].remark = 'new edit';
    h.reply.resolve({ created: 1 }); await pending; assert.equal(h.state.goodsMaintainDraftRows[0].remark, 'new edit');
  });
  await check('goods-unchanged-submitted-draft-clears', async () => {
    const h = goodsRuntime(), pending = h.save(); h.reply.resolve({ created: 1 }); await pending; assert.equal(h.state.goodsMaintainDraftRows.length, 0);
  });
  await check('goods-rejected-save-retains-all-drafts', async () => {
    const h = goodsRuntime(), pending = h.save(); h.add(); const before = plain(h.state.goodsMaintainDraftRows);
    h.reply.reject(new Error('SAVE_REJECTED')); await pending;
    assert.deepEqual(plain(h.state.goodsMaintainDraftRows), before); assert.deepEqual(h.toasts, ['SAVE_REJECTED']);
  });
  await check('goods-explicit-category-and-all-clear', async () => {
    const h = goodsRuntime(); h.state.goodsMaintainDraftRows.push({ _draftId: 9, categoryId: 8, name: 'Other' });
    vm.runInContext('clearGoodsMaintainDrafts(7)', h.ctx); assert.equal(h.state.goodsMaintainDraftRows[0]._draftId, 9);
    vm.runInContext('clearGoodsMaintainDrafts()', h.ctx); assert.equal(h.state.goodsMaintainDraftRows.length, 0);
  });
  await check('goods-sandbox-pending-persist-retains-new-entry', async () => {
    const h = goodsRuntime(false), pending = h.save(); h.add(); h.reply.resolve(); await pending;
    assert.equal(h.state.data.goods.length, 1); assert.equal(h.state.goodsMaintainDraftRows.length, 1); assert.equal(h.state.goodsMaintainDraftRows[0]._draftId, 2);
  });
  await check('health-current-page-success-and-error', async () => {
    for (const failed of [false, true]) { const h = healthRuntime(), pending = h.run();
      if (failed) h.replies[0].reject(new Error('HEALTH_REJECTED')); else h.replies[0].resolve({ ok: true });
      await pending; assert.deepEqual(h.paints, ['dataManage', 'dataManage']); assert.equal(h.toasts.length, 1);
      assert.equal(h.state.databaseHealthReport.ok, !failed); }
  });
  await check('health-navigation-retains-new-page-on-success-and-error', async () => {
    for (const failed of [false, true]) { const h = healthRuntime(), pending = h.run(); h.state.activeModuleId = 'customerManage';
      if (failed) h.replies[0].reject(new Error('HEALTH_REJECTED')); else h.replies[0].resolve({ ok: true });
      await pending; assert.deepEqual(h.paints, ['dataManage']); assert.equal(h.toasts.length, 0); assert.equal(h.state.databaseHealthReport.ok, !failed); }
  });
  for (const key of ['actor', 'epoch', 'ledger', 'revision']) await check('health-stale-' + key + '-discards-result', async () => {
    const h = healthRuntime(), pending = h.run();
    if (key === 'actor') h.state.currentUser.id = 2;
    if (key === 'epoch') h.ctx.rendererDatabaseEpoch += 1;
    if (key === 'ledger') h.state.data.settings.ledgerGeneration = 'b';
    if (key === 'revision') h.state.data.__revision = 2;
    h.replies[0].resolve({ ok: true, privateDetail: 'OLD' }); await pending;
    assert.equal(h.state.databaseHealthReport, null); assert.equal(h.toasts.length, 0); assert.equal(h.paints.length, 1);
  });
  await check('health-older-reply-cannot-overwrite-newer-request', async () => {
    const h = healthRuntime(), older = h.run(), newer = h.run();
    h.replies[1].resolve({ ok: true, marker: 'new' }); await newer;
    h.replies[0].reject(new Error('OLD_FAILURE')); await older;
    assert.equal(h.state.databaseHealthReport.marker, 'new'); assert.equal(h.toasts.length, 1); assert.equal(h.paints.length, 3);
  });
  await check('history-current-request-opens-dialog', async () => {
    const h = historyRuntime(), pending = h.run(); h.reply.resolve({ rows: [] }); await pending;
    assert.deepEqual(h.opened, ['规则 · 版本历史']); assert(h.ctx.dom.modalBody.innerHTML.includes('暂无版本'));
  });
  await check('history-current-query-error-remains-visible-to-caller', async () => {
    const h = historyRuntime(), pending = h.run(); h.reply.reject(new Error('CURRENT_FAILURE'));
    await assert.rejects(pending, /CURRENT_FAILURE/); assert.equal(h.opened.length, 0);
  });
  for (const key of ['modal', 'lifecycle', 'render', 'request', 'actor', 'ledger', 'revision']) await check('history-stale-' + key + '-retains-new-draft', async () => {
    for (const failed of [false, true]) {
      const h = historyRuntime(), pending = h.run();
      if (key === 'modal') h.state.modal = { title: '客户', draftName: '新客户' };
      if (key === 'lifecycle') h.ctx.modalLifecycleSequence += 1;
      if (key === 'render') h.ctx.applicationRenderSequence += 1;
      if (key === 'request') h.ctx.modalReadSequence += 1;
      if (key === 'actor') h.state.currentUser = { id: 2 };
      if (key === 'ledger') h.state.data.settings.ledgerGeneration = 'b';
      if (key === 'revision') h.state.data.__revision = 2;
      const current = h.state.modal;
      if (failed) h.reply.reject(new Error('OLD_QUERY_FAILURE')); else h.reply.resolve({ rows: [] });
      await pending; assert.equal(h.opened.length, 0); assert.equal(h.state.modal, current);
    }
  });
  await check('history-older-request-cannot-open-after-newer-request', async () => {
    const h = historyRuntime(), older = h.run(); h.ctx.commissionQuery = async () => ({ rows: [] });
    await h.run(); const current = h.state.modal; h.reply.resolve({ rows: [] }); await older;
    assert.equal(h.opened.length, 1); assert.equal(h.state.modal, current);
  });
  await check('customer-current-save-closes-original-editor', async () => {
    const h = customerRuntime(), pending = h.save(); await drain(); assert.equal(h.submitted.length, 1);
    h.reply.resolve(); await pending; assert.equal(h.state.modal, null); assert.equal(h.submitted[0].name, '客户甲');
  });
  for (const failed of [false, true]) await check('customer-late-save-' + failed + '-retains-new-draft', async () => {
    const h = customerRuntime(), pending = h.save(); await drain(); h.ctx.closeModal(); h.open();
    const current = h.state.modal; current.draft.name = '客户乙';
    if (failed) h.reply.reject(new Error('OLD_SAVE_FAILURE')); else h.reply.resolve();
    await pending; assert.equal(h.state.modal, current); assert.equal(current.draft.name, '客户乙');
    assert.equal(h.submitted.length, 1); assert.equal(h.toasts.length, 0);
  });
  for (const boundary of ['credential', 'rename']) await check('customer-cancel-during-' + boundary + '-does-not-write', async () => {
    const h = customerRuntime(), gate = deferred();
    if (boundary === 'credential') h.ctx.applyMobileCredentialFields = () => gate.promise;
    else h.ctx.customerRenameBlockReasonWithDatabase = () => gate.promise;
    const pending = h.save(); await drain(); h.ctx.closeModal(); h.open(); const current = h.state.modal;
    gate.resolve(boundary === 'credential' ? true : ''); await pending;
    assert.equal(h.submitted.length, 0); assert.equal(h.state.modal, current);
  });
  for (const context of ['actor', 'epoch', 'ledger', 'lifecycle']) await check('customer-postwrite-stale-' + context + '-retains-current-ui', async () => {
    const h = customerRuntime(), pending = h.save(); await drain(); const editor = h.state.modal;
    if (context === 'actor') h.state.currentUser = { id: 2 };
    if (context === 'epoch') h.ctx.rendererDatabaseEpoch += 1;
    if (context === 'ledger') h.state.data.settings.ledgerGeneration = 'b';
    if (context === 'lifecycle') h.ctx.modalLifecycleSequence += 1;
    h.reply.resolve(); await pending; assert.equal(h.state.modal, editor); assert.equal(h.submitted.length, 1);
  });
  await check('customer-sandbox-pending-persist-retains-new-draft', async () => {
    const h = customerRuntime(false), pending = h.save(); await drain(); assert.equal(h.state.data.customers.length, 1);
    h.ctx.closeModal(); h.open(); const current = h.state.modal; h.reply.resolve(); await pending;
    assert.equal(h.state.modal, current); assert.equal(h.state.data.customers[0].name, '客户甲');
  });
  await check('customer-current-save-error-retains-original-editor', async () => {
    const h = customerRuntime(), pending = h.save(); await drain(); const editor = h.state.modal;
    h.reply.reject(new Error('CURRENT_SAVE_FAILURE')); await pending;
    assert.equal(h.state.modal, editor); assert.equal(editor.saving, false); assert.equal(h.saveButton.disabled, false);
    assert.deepEqual(h.toasts, ['CURRENT_SAVE_FAILURE']);
  });
  await check('arrears-current-read-opens-debt-panel', async () => {
    const h = arrearsRuntime(), pending = h.run(); h.reply.resolve({ rows: [], total: 0 }); await pending;
    assert.equal(h.opened.length, 1); assert.equal(h.opened[0][1].customerName, '旧客户');
  });
  await check('arrears-late-success-and-error-retain-new-modal', async () => {
    for (const failed of [false, true]) { const h = arrearsRuntime(), pending = h.run(); h.state.modal = { draftName: '客户乙' }; const current = h.state.modal;
      if (failed) h.reply.reject(new Error('OLD_DEBT_FAILURE')); else h.reply.resolve({ rows: [] });
      await pending; assert.equal(h.opened.length, 0); assert.equal(h.toasts.length, 0); assert.equal(h.state.modal, current); }
  });
  for (const context of ['actor', 'ledger', 'revision']) await check('arrears-stale-' + context + '-does-not-open', async () => {
    const h = arrearsRuntime(), pending = h.run();
    if (context === 'actor') h.state.currentUser.id = 2;
    if (context === 'ledger') h.state.data.settings.ledgerGeneration = 'b';
    if (context === 'revision') h.state.data.__revision = 2;
    h.reply.resolve({ rows: [] }); await pending; assert.equal(h.opened.length, 0);
  });
  await check('arrears-newer-read-supersedes-older-request', async () => {
    const h = arrearsRuntime(), older = h.run(); h.ctx.queryCustomerDebtOrderPage = async () => ({ rows: [] });
    await h.run(); h.reply.resolve({ rows: [] }); await older; assert.equal(h.opened.length, 1);
  });
  await check('arrears-sandbox-fallback-still-opens-current-panel', async () => {
    const h = arrearsRuntime(false), pending = h.run(); h.reply.resolve(null); await pending; assert.equal(h.opened[0][0].name, '旧客户');
  });
})(), 30000).catch(error => { harnessError = error?.stack || String(error); process.exitCode = 1; }).finally(() => {
  const after = crypto.createHash('sha256').update(fs.readFileSync(candidate.sourcePath)).digest('hex');
  const complete = cases.length === 42 && !harnessError, sourceFrozen = after === candidate.sourceSha256;
  if (!complete || !sourceFrozen) process.exitCode = 1;
  const report = { sourcePath: candidate.sourcePath, sourceSha256: candidate.sourceSha256, sourceAfterSha256: after, sourceFrozen, complete, cases, harnessError,
    qualification: 'Actual renderer handlers in isolated IPC/DOM models; no GUI, database, packaging or scale certification.' };
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ output, complete, sourceFrozen, cases: cases.length, harnessError }));
});
