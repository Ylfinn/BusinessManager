'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const sourcePath = process.argv.includes('--source') ? path.resolve(process.argv[process.argv.indexOf('--source') + 1]) : path.join(__dirname, '../src/renderer/app.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const editor = source.slice(source.indexOf('async function openReturnEditor('));
const nested = name => {
  const found = editor.match(new RegExp('^  (?:async )?function ' + name + '\\([^]*?^  \\}', 'm'));
  assert(found, name); return found[0];
};
const save = editor.match(/^  state\.modal\.onSave = async \(value\) => \{[^]*?^  \};/m);
assert(save, 'actual return save callback');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function fixture() {
  const calls = [], rendered = [], timers = new Map(), warnings = [], mutations = [];
  const owner = {}, box = { hidden: false, innerHTML: '', classList: { add() {} } };
  const item = { goodsId: 1, lineId: 'line-1', sourceOrderLineId: 'line-1', quantity: 1, unitPrice: 100, amount: 100, size: '8', color: 'BLUE' };
  const order = { orderNo: 'SO-1', customer: 'Customer', currencyCode: 'USD', items: [item] };
  let timerId = 0;
  const context = { console, state: { modal: owner, fullDataLoaded: false, data: { returns: [], goods: [{ id: 1, price: 100 }] } },
    returnEditorOwner: owner, sourceOrderSelect: { value: 'SO-1' }, customerSelect: { value: 'Customer' },
    returnDispositionSelect: { value: 'return-account' }, returnRefundAccountSelect: { value: '0' },
    syncReturnRefundDisposition() {},
    selectedSourceOrder: () => order,
    returnCommissionPreviewBox: box, returnCommissionPreviewTimer: 0, sourceOrderSearchTimer: 0,
    returnCommissionPreviewRequest: 0, sourceOrderOptionsRequest: 0, latestReturnCommissionPreview: null, selectedSourceOrderDetail: null,
    row: null, initial: { returnNo: 'RT-preview' }, mod: { id: 'returnService' },
    text: value => String(value ?? ''), rendererDatabaseContextKey: () => 'ledger-A',
    isReturnEditorCurrent: () => context.state.modal === owner,
    document: { body: { contains: node => node === box && context.connected !== false } },
    lineEditor: { ready: async () => {}, getItems: () => [item], refreshProducts() {}, validatePositiveQuantities: () => '', node: { querySelectorAll: () => [] } },
    loadSelectedSourceOrderDetail: async () => order, onboardingSandboxActive: () => false,
    renderReturnCommissionPreview: (_box, preview) => rendered.push(preview), escapeHtml: String,
    queryCustomerByExactName: async () => ({ name: 'Customer' }), orderListUsesSummary: () => true,
    uniqueValues: values => [...new Set(values)], window: { desktopAPI: {
      queryDatabaseList: async options => {
        calls.push(options);
        if (options.module === 'orderManage') return { rows: [{ orderNo: 'SO-paid' }] };
        if (options.module === 'orderMoney') return { rows: [{ orderNo: 'SO-pending' }] };
        return { sourcePricingVersion: 2, lineSnapshots: [], customerCreditAmount: 100, currencyCode: 'USD' };
      },
      mutateDatabase() {}
    }, setTimeout: callback => { timers.set(++timerId, callback); return timerId; } },
    clearTimeout: id => timers.delete(id), documentCurrencyCode: value => value?.currencyCode || 'USD',
    roundGoodsPrice: Number, nowDateTime: () => '2026-11-15 00:00:00', formatDateTime: String,
    clone: value => structuredClone(value), attachSourceOrderForReturn() {}, applyReturnSourceOrderPricing() {}, ensureReturnCommissionSnapshot() {},
    validateOnboardingSandboxReturnItems: () => '', validateReturnAgainstSourceWithDatabase: async () => '',
    returnCreditMutationBlockReason: () => '', returnStockMutationBlockReason: () => '',
    commissionMoney: value => String(value), currencyMoney: value => String(value), confirmRiskAction: async () => true,
    showToast: message => warnings.push(message), mutateDesktopReturnSave: async payload => { mutations.push(payload); return { result: { returnNo: 'RT-1' } }; },
    recordReturnIslandEvent() {}, recordStockWarningsForReturn() {}, closeModal() { context.state.modal = null; },
    currentModule: () => ({ id: 'returnService' }), render() { context.fullRenders = (context.fullRenders || 0) + 1; },
    async renderTableAndStats() { context.tableRefreshes = (context.tableRefreshes || 0) + 1; }
  };
  vm.createContext(context);
  context.sourceOrderSelect.__smartControl = true;
  context.sourceOrderSelect.__setSmartOptions = () => { throw Error('stale search rendered'); };
  for (const name of ['normalizeReturnPreviewItems', 'loadReturnCommissionPreview', 'cancelReturnBackgroundRequests', 'requestReturnCommissionPreview', 'customerOrderNos', 'syncReturnSourceOrders']) {
    if (source.includes('function ' + name + '(')) vm.runInContext(nested(name), context);
  }
  vm.runInContext(save[0], context);
  const settled = editor.match(/^  state\.modal\.onSaveSettled = [^\n]+/m);
  if (settled) vm.runInContext(settled[0], context);
  return { context, calls, rendered, timers, warnings, mutations, owner, box, item, order,
    input() { context.requestReturnCommissionPreview(); },
    fireTimers() { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } }
  };
}
const checks = [];
async function check(name, run) { await run(); checks.push(name); }
(async () => {
  for (const boundary of ['ready', 'source']) await check('input invalidates a preview awaiting ' + boundary, async () => {
    const f = fixture(), gate = deferred();
    if (boundary === 'ready') f.context.lineEditor.ready = () => gate.promise;
    else f.context.loadSelectedSourceOrderDetail = () => gate.promise;
    const old = f.context.loadReturnCommissionPreview(); await settle(); f.input();
    gate.resolve(boundary === 'ready' ? undefined : f.order); await old;
    assert.equal(f.calls.length, 0, 'old draft cannot issue SQL after an input'); assert.equal(f.rendered.length, 0);
  });
  for (const outcome of ['resolve', 'reject']) await check('stale ' + outcome + ' cannot replace the current preview', async () => {
    const f = fixture(), gate = deferred(); f.context.window.desktopAPI.queryDatabaseList = options => { f.calls.push(options); return gate.promise; };
    const old = f.context.loadReturnCommissionPreview(); await settle(); assert.equal(f.calls.length, 1); f.input();
    if (outcome === 'resolve') gate.resolve({ customerCreditAmount: 999 }); else gate.reject(Error('old failure'));
    await old; assert.equal(f.rendered.length, 0); assert.match(f.box.innerHTML, /正在重新计算退货净额/);
    f.context.window.desktopAPI.queryDatabaseList = async options => { f.calls.push(options); return { customerCreditAmount: 100 }; };
    f.fireTimers(); await settle(); assert.equal(f.rendered.length, 1); assert.equal(f.rendered[0].customerCreditAmount, 100);
  });
  for (const boundary of ['ready', 'source', 'reply']) await check('closing an editor invalidates ' + boundary, async () => {
    const f = fixture(), gate = deferred();
    if (boundary === 'ready') f.context.lineEditor.ready = () => gate.promise;
    else if (boundary === 'source') f.context.loadSelectedSourceOrderDetail = () => gate.promise;
    else f.context.window.desktopAPI.queryDatabaseList = options => { f.calls.push(options); return gate.promise; };
    const old = f.context.loadReturnCommissionPreview(); await settle(); f.context.state.modal = {}; f.context.connected = false;
    gate.resolve(boundary === 'source' ? f.order : {}); await old;
    assert.equal(f.calls.length, boundary === 'reply' ? 1 : 0); assert.equal(f.rendered.length, 0);
  });
  await check('saving suppresses background work and retains a fresh authoritative preview', async () => {
    const f = fixture(), ready = deferred(), customer = deferred(); f.context.lineEditor.ready = () => ready.promise;
    const old = f.context.loadReturnCommissionPreview(); await settle(); f.input();
    f.context.sourceOrderSearchTimer = f.context.window.setTimeout(() => { throw Error('old search timer'); });
    f.context.queryCustomerByExactName = () => customer.promise;
    const optionsRead = f.context.syncReturnSourceOrders();
    f.owner.saving = true; const work = f.owner.onSave({ customer: 'Customer', sourceOrderNo: 'SO-1', salesRep: 'Rep' });
    assert.equal(f.timers.size, 0); f.input(); assert.equal(f.timers.size, 0);
    ready.resolve(); customer.resolve({ name: 'Customer' }); await old; await optionsRead; await work;
    const previewCalls = f.calls.filter(call => call.module === 'commissionReturnPreview');
    assert.equal(previewCalls.length, 1, 'only the final save preview reaches SQL');
    assert.equal(previewCalls[0].sourceOrderNo, 'SO-1');
    assert.equal(previewCalls[0].items[0].sourceOrderLineId, 'line-1');
    assert.equal(f.mutations.length, 1); assert.equal(f.warnings.length, 0);
  });
  for (const change of ['source', 'customer', 'ledger']) await check('preview ownership follows ' + change, async () => {
    const f = fixture(), gate = deferred(); f.context.lineEditor.ready = () => gate.promise;
    const old = f.context.loadReturnCommissionPreview(); await settle();
    if (change === 'source') f.context.sourceOrderSelect.value = 'SO-2';
    else if (change === 'customer') f.context.customerSelect.value = 'Other customer';
    else f.context.rendererDatabaseContextKey = () => 'ledger-B';
    gate.resolve(); await old; assert.equal(f.calls.length, 0); assert.equal(f.rendered.length, 0);
  });
  await check('return source lookup includes paid and unpaid orders', async () => {
    const f = fixture();
    const orderNos = await f.context.customerOrderNos('Customer', '', 50, () => true);
    assert.deepEqual(orderNos, ['SO-paid', 'SO-pending']);
    assert.deepEqual(f.calls.map(call => call.module).sort(), ['orderManage', 'orderMoney']);
  });
  await check('commission preview preserves the selected refund destination and account', async () => {
    const f = fixture(); f.context.returnDispositionSelect.value = 'offline'; f.context.returnRefundAccountSelect.value = '17';
    await f.context.loadReturnCommissionPreview();
    const preview = f.calls.find(call => call.module === 'commissionReturnPreview');
    assert.equal(preview.refundDisposition, 'offline'); assert.equal(preview.refundAccountId, 17);
  });
  await check('cancelled or invalid saves resume background preview after settling', async () => {
    const f = fixture(); f.owner.saving = true; f.owner.onSaveSettled(); assert.equal(f.timers.size, 0);
    f.owner.saving = false; f.owner.onSaveSettled(); assert.equal(f.timers.size, 1);
    f.fireTimers(); await settle(); assert.equal(f.calls.length, 1); assert.equal(f.rendered.length, 1);
  });
  for (const result of ['error', 'null']) await check('a failed final preview prevents saving: ' + result, async () => {
    const f = fixture(); f.owner.saving = true;
    f.context.window.desktopAPI.queryDatabaseList = async options => { f.calls.push(options); if (result === 'error') throw Error('fresh failure'); return null; };
    await f.owner.onSave({ customer: 'Customer', sourceOrderNo: 'SO-1', salesRep: 'Rep' });
    assert.equal(f.calls.length, 1); assert.equal(f.mutations.length, 0); assert(f.warnings.some(message => message.includes('未保存任何数据')));
  });
  await check('successful return waits for the current table refresh', async () => {
    const f = fixture(), refresh = deferred(); f.owner.saving = true;
    f.context.renderTableAndStats = () => { f.context.tableRefreshes = 1; return refresh.promise; };
    let finished = false; const work = f.owner.onSave({ customer: 'Customer', sourceOrderNo: 'SO-1', salesRep: 'Rep' }).then(() => { finished = true; });
    for (let attempt = 0; attempt < 20 && !f.context.tableRefreshes; attempt++) await settle();
    assert.equal(f.mutations.length, 1); assert.equal(f.context.state.modal, null);
    assert.equal(f.context.tableRefreshes, 1); assert.equal(f.context.fullRenders || 0, 0);
    assert.equal(finished, false, 'Saving cannot complete before fresh rows and statistics');
    refresh.resolve(); await work; assert.equal(finished, true);
  });
  await check('navigation during a return save keeps the new module render', async () => {
    const f = fixture(); f.owner.saving = true; f.context.currentModule = () => ({ id: 'orderMoney' });
    await f.owner.onSave({ customer: 'Customer', sourceOrderNo: 'SO-1', salesRep: 'Rep' });
    assert.equal(f.mutations.length, 1); assert.equal(f.context.fullRenders, 1); assert.equal(f.context.tableRefreshes || 0, 0);
  });
  await check('failed return mutation leaves the editor and page intact', async () => {
    const f = fixture(); f.owner.saving = true; f.context.mutateDesktopReturnSave = async () => { throw Error('expected revision conflict'); };
    await f.owner.onSave({ customer: 'Customer', sourceOrderNo: 'SO-1', salesRep: 'Rep' });
    assert.equal(f.context.state.modal, f.owner); assert.equal(f.context.tableRefreshes || 0, 0); assert.equal(f.context.fullRenders || 0, 0);
    assert(f.warnings.includes('expected revision conflict'));
  });
  console.log('RENDERER_RETURN_PREVIEW_LIFECYCLE_PASS (' + checks.length + ' controlled async cases)');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
