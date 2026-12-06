'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), crypto = require('node:crypto');
const path = require('node:path'), os = require('node:os');
const { withTimeout } = require('./test-paths');
const sourceArg = process.argv.indexOf('--source');
const candidatePath = path.resolve(sourceArg >= 0 ? process.argv[sourceArg + 1] : path.join(__dirname, '../src/mobile/mobile.js'));
const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-mobile-identity-'));
const source = fs.readFileSync(candidatePath, 'utf8');
function slice(first, next) {
  const start = source.search(new RegExp('  (?:async )?function ' + first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const tail = source.slice(start + 1);
  const endRelative = tail.search(new RegExp('  (?:async )?function ' + next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert(start >= 0 && endRelative >= 0, first);
  return source.slice(start, start + 1 + endRelative);
}
const helpers = slice('customerById(', 'ordersForCustomer(');
const testedSource = helpers + slice('currentCustomer(', 'maybeShowCustomerLoginReminder(') + slice('bindCustomerResultEvents(', 'refreshCustomerList(')
  + slice('selectOrderCustomer(', 'refreshCatalog(')
  + slice('selectOrderForCustomerDetail(', 'bindCommissionEvents(')
  + slice('customerPhoneForOrder(', 'whatsappUrlForOrder(')
  + slice('renderCustomerPickerListHtml(', 'renderCustomerPickerSheet(')
  + slice('mobileHistoryState(', 'canUseMobileHistory(')
  + slice('restoreMobileHistory(', 'bindLoginSuggestionButtons(').split('  window.addEventListener("popstate"')[0];
const results = [];
const sameNameCustomers = () => [{ id: 11, name: 'Same customer', phone: '111', arrearsAmount: 100 }, { id: 22, name: 'Same customer', phone: '222', arrearsAmount: 200 }];
function contextFor({ customerId = 22, authorizedIds = [11, 22], selectedRecordId = 11 } = {}) {
  const customers = sameNameCustomers(), requested = [], errors = [], stored = [];
  const detailButton = { dataset: { customerDetail: 'Same customer', ...(customerId === undefined ? {} : { customerId: String(customerId) }) } };
  const root = { querySelectorAll: selector => { if (selector === '[data-order-customer-id]') return []; assert.equal(selector, '[data-customer-detail]'); return [detailButton]; } };
  const state = { view: 'customers', customers, selectedCustomerDetailId: selectedRecordId || 0,
    selectedCustomerDetail: selectedRecordId ? 'Same customer' : '', selectedCustomerRecord: customers.find(row => row.id === selectedRecordId) || null,
    selectedCustomerId: 0, selectedCustomer: '', actor: { type: 'salesRep', id: 77 }, orderDetail: null, cart: [] };
  const requestIds = {};
  const context = { state, app: root, sessionEpoch: 1, requested, errors, stored, renderCalls: 0,
    text: value => value == null ? '' : String(value), Number, encodeURIComponent, URLSearchParams,
    nextMobileRequestId: key => requestIds[key] = Number(requestIds[key] || 0) + 1,
    isLatestMobileRequest: (key, id) => requestIds[key] === id, render: () => { context.renderCalls++; }, pushMobileHistory: () => {},
    localLabel: value => value, setError: error => { errors.push(error.message); }, canOrder: () => true,
    localStorage: { setItem: (key, value) => { stored.push({ key, value: JSON.parse(value) }); } }, cartStorageKey: () => 'bound-cart',
    escapeHtml: value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char])),
    t: value => value, currentHistoryLayer: () => '', firstAllowedView: () => 'catalog',
    historyRestoreRequestId: 0, restoringMobileHistory: false, mobileViewDirection: 1,
    ensureAllowedView: () => {}, restoreLayerFromHistory: () => {}, restoreOrderDetailFromHistory: async () => {},
    api: async url => { requested.push(url); const id = Number(new URL(url, 'https://fixture.invalid').searchParams.get('customerId')); return { customers: customers.filter(row => row.id === id && authorizedIds.includes(id)) }; } };
  vm.createContext(context); vm.runInContext(testedSource, context);
  return { context, state, detailButton, requested, errors, stored };
}
async function check(name, action) { await action(); results.push({ name, passed: true }); }
withTimeout((async () => {
  await check('current-customer-uses-actor-id-despite-same-name', async () => { const c=contextFor();c.state.actor={id:22,type:'customer',name:'Same customer'};assert.equal(c.context.currentCustomer().id,22); });
  await check('current-customer-falls-back-to-same-actor-without-row', async () => { const c=contextFor();c.state.customers=[];c.state.selectedCustomerRecord=null;c.state.actor={id:22,type:'customer',name:'Same customer',phone:'222'};assert.equal(c.context.currentCustomer(),c.state.actor); });
  await check('same-name-second-id-detail', async () => { const c = contextFor(); c.context.bindCustomerResultEvents(); await c.detailButton.onclick(); assert.equal(c.state.selectedCustomerDetailId, 22); assert.equal(c.state.selectedCustomerRecord.id, 22); assert(c.requested[0].includes('customerId=22')); });
  await check('existing-same-name-other-id-does-not-win', async () => { const c = contextFor({ selectedRecordId: 22, customerId: 11 }); c.context.bindCustomerResultEvents(); await c.detailButton.onclick(); assert.equal(c.state.selectedCustomerRecord.id, 11); });
  for (const id of [999, 0, -1, 1.5]) await check('invalid-or-absent-detail-id-' + id, async () => { const c = contextFor({ customerId: id }); c.context.bindCustomerResultEvents(); await c.detailButton.onclick(); assert.equal(c.state.selectedCustomerDetailId, 11); assert.equal(c.errors.length, 1); if (id !== 999) assert.equal(c.requested.length, 0); });
  await check('missing-detail-button-id-rejected', async () => { const c = contextFor(); delete c.detailButton.dataset.customerId; c.context.bindCustomerResultEvents(); await c.detailButton.onclick(); assert.equal(c.requested.length, 0); assert.equal(c.state.selectedCustomerDetailId, 11); assert.equal(c.errors.length, 1); });
  await check('trusted-scope-excludes-existing-detail-id', async () => { const c = contextFor({ authorizedIds: [11] }); c.context.bindCustomerResultEvents(); await c.detailButton.onclick(); assert.equal(c.state.selectedCustomerDetailId, 11); assert.equal(c.errors.length, 1); });
  await check('sales-order-for-same-name-second-id', async () => { const c = contextFor(); c.state.selectedCustomerDetailId = 22; await c.context.selectOrderForCustomerDetail(); assert.equal(c.state.selectedCustomerId, 22); assert.equal(c.state.view, 'catalog'); assert.equal(c.state.selectedCustomerDetailId, 0); assert.equal(c.stored[0].value.id, 22); });
  await check('sales-order-for-forged-id-rejected', async () => { const c = contextFor(); c.state.selectedCustomerDetailId = 999; await c.context.selectOrderForCustomerDetail(); assert.equal(c.state.selectedCustomerId, 0); assert.equal(c.state.view, 'customers'); assert.equal(c.errors.length, 1); });
  await check('sales-order-for-scope-denied-id-rejected', async () => { const c = contextFor({ authorizedIds: [11] }); c.state.selectedCustomerDetailId = 22; await c.context.selectOrderForCustomerDetail(); assert.equal(c.state.selectedCustomerId, 0); assert.equal(c.state.view, 'customers'); assert.equal(c.errors.length, 1); });
  await check('legacy-name-only-detail-history-returns-to-list', async () => { const c = contextFor(); await c.context.restoreMobileHistory({ mobileApp: true, view: 'customers', selectedCustomerName: 'Same customer' }); assert.equal(c.state.selectedCustomerDetailId, 0); assert.equal(c.state.selectedCustomerRecord, null); assert.equal(c.requested.length, 0); });
  await check('same-name-id-history-restores-correct-record', async () => { const c = contextFor(); await c.context.restoreMobileHistory({ mobileApp: true, view: 'customers', selectedCustomerName: 'Same customer', selectedCustomerDetailId: 22 }); assert.equal(c.state.selectedCustomerRecord.id, 22); });
  await check('customer-history-preserves-page-filter-and-disclosure', async () => {
    const c=contextFor();await c.context.restoreMobileHistory({mobileApp:true,view:'customers',selectedCustomerDetailId:22,customerOrderPage:2,customerOrderSegment:'arrears',customerInfoExpanded:true});
    assert.equal(c.state.selectedCustomerRecord.id,22);assert.equal(c.state.customerOrders.page,2);assert.equal(c.state.customerOrders.segment,'arrears');assert.equal(c.state.customerInfoExpanded,true);
    const snapshot=c.context.mobileHistoryState();assert.equal(snapshot.customerOrderPage,2);assert.equal(snapshot.customerOrderSegment,'arrears');
    assert.equal(c.context.sameMobileHistoryState(snapshot,{...snapshot,customerOrderPage:1}),false);
  });
  await check('customer-history-normalizes-invalid-display-options', async () => {
    const c=contextFor();await c.context.restoreMobileHistory({mobileApp:true,view:'customers',selectedCustomerDetailId:22,customerOrderPage:-1,customerOrderSegment:'forged',customerInfoExpanded:'true'});
    assert.equal(c.state.customerOrders.page,1);assert.equal(c.state.customerOrders.segment,'all');assert.equal(c.state.customerInfoExpanded,false);
  });
  await check('forged-history-id-does-not-fallback-to-name', async () => { const c = contextFor(); await c.context.restoreMobileHistory({ mobileApp: true, view: 'customers', selectedCustomerName: 'Same customer', selectedCustomerDetailId: 999 }); assert.equal(c.state.selectedCustomerDetailId, 0); });
  await check('history-identity-distinguishes-same-names', async () => { const c = contextFor(); assert.equal(c.context.sameMobileHistoryState({ selectedCustomerName: 'Same customer', selectedCustomerDetailId: 11 }, { selectedCustomerName: 'Same customer', selectedCustomerDetailId: 22 }), false); assert.equal(c.context.mobileHistoryState().selectedCustomerDetailId, 11); });
  await check('picker-selects-only-correct-id', async () => { const c = contextFor(); c.state.selectedCustomerId = 22; const html = c.context.renderCustomerPickerListHtml(c.state.customers); assert.equal((html.match(/aria-selected="true"/g) || []).length, 1); assert(html.includes('aria-selected="true" title="Same customer" data-customer-id="22"')); });
  await check('whatsapp-phone-uses-order-owner-id', async () => { const c = contextFor(); const historical = { customerId: 22, customer: 'Historical customer snapshot', orderNo: 'ORD-1' }; const before = JSON.stringify(historical); assert.equal(c.context.customerPhoneForOrder(historical), '222'); assert.equal(JSON.stringify(historical), before); });
  await check('legacy-missing-owner-id-does-not-guess-phone', async () => { const c = contextFor(); assert.equal(c.context.customerPhoneForOrder({ customer: 'Same customer' }), ''); assert.equal(c.context.customerPhoneForOrder({ customerId: 999, customer: 'Same customer' }), ''); });
  await check('actor-phone-fallback-requires-matching-id', async () => { const c = contextFor(); c.state.customers = []; c.state.selectedCustomerRecord = null; c.state.actor = { type: 'customer', id: 22, name: 'Same customer', phone: '222' }; assert.equal(c.context.customerPhoneForOrder({ customerId: 22, customer: 'Old snapshot' }), '222'); assert.equal(c.context.customerPhoneForOrder({ customerId: 11, customer: 'Same customer' }), ''); });
  await check('session-change-during-order-verification-does-not-open-cart', async () => { const c = contextFor(); c.state.selectedCustomerDetailId = 22; let release; c.context.api = () => new Promise(resolve => { release = resolve; }); const work = c.context.selectOrderForCustomerDetail(); c.context.sessionEpoch = 2; c.state.selectedCustomerId = 0; release({ customers: [c.state.customers[1]] }); await work; assert.equal(c.state.selectedCustomerId, 0); assert.equal(c.state.view, 'customers'); });
  for (const finish of ['success', 'failure']) {
    await check('clear-same-customers-view-ignores-late-' + finish, async () => {
      const c = contextFor(); let resolve, reject;
      c.context.api = () => new Promise((yes, no) => { resolve = yes; reject = no; });
      c.context.bindCustomerResultEvents(); const work = c.detailButton.onclick();
      c.context.clearSelectedCustomerDetail(); const renders = c.context.renderCalls;
      if (finish === 'success') resolve({ customers: [c.state.customers[1]] }); else reject(new Error('OLD_CLEARED_DETAIL_ERROR'));
      await work; assert.equal(c.state.selectedCustomerDetailId, 0); assert.equal(c.state.selectedCustomerRecord, null);
      assert.equal(c.errors.length, 0); assert.equal(c.context.renderCalls, renders);
    });
    await check('clear-and-reselect-same-id-ignores-late-' + finish, async () => {
      const c = contextFor({ selectedRecordId: 22 }); let resolve, reject;
      c.context.api = () => new Promise((yes, no) => { resolve = yes; reject = no; });
      c.context.bindCustomerResultEvents(); const work = c.detailButton.onclick();
      c.context.clearSelectedCustomerDetail(); c.context.selectCustomerDetail({id: 22, name: 'Same customer', phone: 'CURRENT_222'});
      const renders = c.context.renderCalls;
      if (finish === 'success') resolve({ customers: [c.state.customers[1]] }); else reject(new Error('OLD_REOPENED_DETAIL_ERROR'));
      await work; assert.equal(c.state.selectedCustomerRecord.phone, 'CURRENT_222'); assert.equal(c.errors.length, 0); assert.equal(c.context.renderCalls, renders);
    });
    await check('detail-page-navigation-ignores-late-' + finish, async () => {
      const c = contextFor(); let resolve, reject;
      c.context.api = () => new Promise((yes, no) => { resolve = yes; reject = no; });
      c.context.bindCustomerResultEvents(); const work = c.detailButton.onclick(); c.state.view = 'me'; const renders = c.context.renderCalls;
      if (finish === 'success') resolve({ customers: [c.state.customers[1]] }); else reject(new Error('OLD_NAVIGATION_DETAIL_ERROR'));
      await work; assert.equal(c.state.selectedCustomerDetailId, 11); assert.equal(c.errors.length, 0); assert.equal(c.context.renderCalls, renders);
    });
    await check('delegated-order-clear-and-reselect-same-id-ignores-late-' + finish, async () => {
      const c = contextFor({ selectedRecordId: 22 }); let resolve, reject;
      c.context.api = () => new Promise((yes, no) => { resolve = yes; reject = no; });
      const work = c.context.selectOrderForCustomerDetail();
      c.context.clearSelectedCustomerDetail(); c.context.selectCustomerDetail({id: 22, name: 'Same customer', phone: 'CURRENT_222'});
      const renders = c.context.renderCalls;
      if (finish === 'success') resolve({ customers: [c.state.customers[1]] }); else reject(new Error('OLD_DELEGATED_ORDER_ERROR'));
      await work; assert.equal(c.state.selectedCustomerId, 0); assert.equal(c.state.view, 'customers');
      assert.equal(c.errors.length, 0); assert.equal(c.context.renderCalls, renders); assert.equal(c.stored.length, 0);
    });
  }
  await check('latest-detail-request-keeps-new-row-after-older-failure', async () => {
    const c = contextFor(); let rejectOld, resolveNew, calls = 0;
    c.context.api = () => ++calls === 1 ? new Promise((_yes, no) => { rejectOld = no; }) : new Promise(yes => { resolveNew = yes; });
    c.context.bindCustomerResultEvents(); const old = c.detailButton.onclick(); const current = c.detailButton.onclick();
    resolveNew({customers: [{id: 22, name: 'Same customer', phone: 'LATEST_222'}]}); await current;
    const renders = c.context.renderCalls; rejectOld(new Error('OLD_REQUEST_ERROR')); await old;
    assert.equal(c.state.selectedCustomerRecord.phone, 'LATEST_222'); assert.equal(c.errors.length, 0); assert.equal(c.context.renderCalls, renders);
  });
  const result = { kind: 'actual-mobile-customer-identity-candidate-r2-controls', candidatePath,
    candidateSha256: crypto.createHash('sha256').update(fs.readFileSync(candidatePath)).digest('hex'),
    testedSourceSha256: crypto.createHash('sha256').update(testedSource).digest('hex'),
    results, passed: true, qualification: 'Actual candidate functions in isolated VM with trusted-ID API model. Not real browser, SQLite transaction, all-module runtime, scale or release acceptance.' };
  fs.writeFileSync(path.join(evidenceRoot, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: true, controls: results.length, evidenceRoot, candidateSha256: result.candidateSha256 }));
})(), 30000).catch(error => { console.error(error); process.exitCode = 1; });
