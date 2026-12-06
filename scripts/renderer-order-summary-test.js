'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const money = require('../src/shared/money');
const extract = name => { const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}')); assert(found, name); return found[0]; };
const summary = { id: 1, orderNo: 'SUMMARY-1', date: '2026-01-01 12:00:00', accountingDate: '2026-02-01 12:00:00', financialDate: '2026-02-01 12:00:00',
  customer: 'Summary customer', customerId: 1, salesRep: 'Rep', currencyCode: 'USD', quantity: 2, orderAmount: 30000, payableAmount: 30000, paidAmount: 10000,
  arrearsAmount: 20000, returnReceivableReduction: 0, financialActive: true, financialEffective: true, collectionProcessed: true, paymentMethod: 'Cash…',
  detailsDeferred: true, deleteReasonIsPreview: true, deleteReasonTruncated: true, paymentMethodIsPreview: true, paymentMethodTruncated: true };
const markerNames = ['detailsDeferred', 'deleteReasonIsPreview', 'deleteReasonTruncated', 'paymentMethodIsPreview', 'paymentMethodTruncated'];
const full = { ...summary, items: [{ goodsId: 11, itemName: 'Historical item', quantity: 2, unitPrice: 15000, amount: 30000 }],
  paymentRecords: [{ amount: 10000, cashAmount: 10000, customerCommissionRate: 0, salesCommissionRate: 0, time: '2026-02-01 12:00:00', method: 'Cash', commissionRuleSnapshot: { name: 'Original payment rule' } }],
  remark: '完整备注'.repeat(7 * 1024 * 1024 / 12), paymentMethod: 'Cash', deleteReason: 'Full deletion reason', customerReturnBalance: 1000, customerCommissionBalance: 2000 };
for (const marker of markerNames) delete full[marker];
const state = { fullDataLoaded: false, currentUser: { id: 1 }, modal: {}, data: { settings: {}, orders: [], goods: [], returns: [], sampleRecords: [], inventoryMoves: [], customers: [], salesReps: [], users: [], roles: [], configs: [] } };
const reads = [], opened = [], notices = [], mutations = [];
let detailMode = 'full', currentModule = { id: 'orderManage', entity: 'orders' }, v2 = true;
const context = { state, console: { warn() {}, error() {} }, window: { BusinessMoney: money, desktopAPI: {} },
  text: value => String(value ?? ''), moneyV2: () => v2, onboardingSandboxActive: () => false,
  currencyCode: () => 'NGN', normalizeCurrencyCode: value => value, documentCurrencyCode: row => row?.currencyCode || 'NGN',
  formatDateTime: value => String(value || ''), DEFAULT_TABLE_PAGE_SIZE: 30, CUSTOMER_DEBT_PANEL_PAGE_SIZE: 8,
  dbPagedRequestId: 0, dbListFiltersForModule: () => ({}), tablePaginationState: () => ({ page: 1, pageSize: 30 }), currentModule: () => currentModule,
  captureModalReadOwner: () => () => true, financePaymentContext: async () => ({ enabled: false, accounts: [] }),
  showToast: value => notices.push(value), ensureDialogGoodsForItemsLoaded: async items => { assert(items.length); },
  openOrderEditor: async (_mod, row) => opened.push({ kind: 'editor', row }), openOrderCollectionDialog: (row, options) => opened.push({ kind: 'collection', row, options }),
  openDetailDialog: (_mod, row) => opened.push({ kind: 'detail', row }), printDocument: (_mod, row) => opened.push({ kind: 'print', row }),
  appPrompt: async () => 'Authorized reason', confirmRiskAction: async () => true, databaseDeleteBlockReason: async () => '',
  mutateDesktopOrderDelete: async payload => mutations.push({ action: 'delete', payload }), mutateDesktopOrderRestore: async payload => mutations.push({ action: 'restore', payload }),
  render() {}, entitySchemas: {}, ensureDefaultConfigs() {}, normalizeSettings() {}, ensureDefaultDictionaries() {},
  normalizeGoodsPricing() {}, normalizeMobileLoginRecord() {}, normalizeUserStatus: value => value, isSystemConfig: () => false,
  allRendererPermissionIds: () => [], invalidateFinancialOrderCache() {}, applyCompanyBranding() {},
  ensurePaymentCommissionSnapshot() { throw new Error('A summary must never synthesize a payment snapshot'); },
  paymentRecordIsFinancialActivity: () => false,
  databaseReportListFilters: (_module, filters) => filters, reportRowsWithTotal: (rows, total) => ({ rows, total }),
  debtPanelOrders: rows => rows, clone: value => JSON.parse(JSON.stringify(value)), renderPaymentCommissionPreview() {},
  setTimeout: () => 1, clearTimeout() {}, scheduleDialogMoneyFit() {}, validateOnboardingSandboxPayment: () => '',
  recordOrderPaymentIslandEvent() {}, closeModal() { state.modal = null; } };
context.window.desktopAPI.queryDatabaseDetail = async options => {
  reads.push(options);
  if (detailMode === 'error') throw new Error('Controlled read failure');
  if (detailMode === 'missing') return { row: null };
  if (detailMode === 'summary') return { row: summary };
  const row = { ...full, ...(detailMode === 'trash' ? { deletedAt: '2026-03-01', status: '已删除' } : {}) };
  return { row: options.paymentDisplayOnly === true ? require('../src/store/order-detail-display').projectOrderPaymentDisplay(row) : row };
};
context.window.desktopAPI.queryDatabaseList = async options => {
  reads.push(options);
  return options.module === 'commissionCollectionPreview' ? { enabled: false } : { rows: [{ ...summary }], total: 1, page: options.page || 1, pageSize: options.pageSize || 30, pageCount: 1 };
};
context.queryRendererDatabase = (_method, options) => context.window.desktopAPI.queryDatabaseList(options);
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/order-pages.js'), 'utf8'), context);
for (const name of ['orderListUsesSummary', 'queryDbPagedRows', 'mergeDocumentDetailRow', 'documentDetailRowFromDatabase',
  'openDetailDialogWithDatabase', 'printDocumentWithDatabase', 'openEditor', 'openOrderCollectionDialogWithDatabase',
  'deleteRowDetailFromDatabase', 'deleteRow', 'restoreOrderFromTrash', 'queryCustomerDebtOrderPage', 'databaseListReportRows',
  'normalizedOrderPaymentRecords', 'orderHasFinancialActivity', 'orderAccountingDate', 'orderPaymentMethodSummary', 'normalizeData',
  'moneyInputText', 'readMoneyInput', 'applyCurrencyStep', 'orderRemainingAmount', 'normalizePaymentParts', 'validatePaymentParts',
  'customerAccountBalance', 'setupDebtRepaymentCard']) vm.runInContext(extract(name), context);
context.customersByName = () => [];
const assertFull = row => {
  assert.equal(row.items.length, full.items.length); assert.equal(row.paymentRecords.length, full.paymentRecords.length);
  assert.equal(row.remark.length, full.remark.length); assert.equal(row.customerReturnBalance, 1000);
  for (const marker of markerNames) assert.equal(marker in row, false, marker + ' must not survive detail hydration');
};

(async () => {
  for (const moduleId of ['orderManage', 'orderMoney', 'arrearsOrder', 'orderTrash']) {
    currentModule = { id: moduleId, entity: 'orders' }; await context.queryDbPagedRows(currentModule);
    assert.equal(reads.at(-1).summaryOnly, true); assert.equal(reads.at(-1).pageSize, 30);
  }
  v2 = false; await context.queryDbPagedRows(currentModule); assert.equal(reads.at(-1).summaryOnly, undefined); v2 = true;
  await context.databaseListReportRows('orderManage'); assert.equal(reads.at(-1).summaryOnly, true);
  await context.queryCustomerDebtOrderPage('Summary customer', { currencyCode: 'USD' });
  assert.equal(reads.at(-1).summaryOnly, true); assert.equal(reads.at(-1).filters.currencyCode, 'USD');
  state.data.orders = [{ ...summary }]; context.normalizeData();
  assert.equal('items' in state.data.orders[0], false); assert.equal('paymentRecords' in state.data.orders[0], false);
  assert.equal(context.normalizedOrderPaymentRecords(summary).length, 0);
  assert.equal(context.orderHasFinancialActivity(summary), true); assert.equal(context.orderAccountingDate(summary), summary.accountingDate);
  assert.equal(context.orderPaymentMethodSummary(summary), 'Cash…');
  assert.equal(context.orderHasFinancialActivity({ ...summary, paidAmount: 0, collectionProcessed: true }), true, 'Zero collection stays financially effective');
  assert.equal(context.orderHasFinancialActivity({ ...summary, paidAmount: 0, collectionProcessed: false, financialActive: false, financialEffective: false }), false);
  for (const invoke of [() => context.openDetailDialogWithDatabase({ entity: 'orders' }, summary), () => context.printDocumentWithDatabase({ entity: 'orders' }, summary),
    () => context.openEditor({ entity: 'orders', id: 'orderMoney' }, summary), () => context.openOrderCollectionDialogWithDatabase(summary, { financeContext: { enabled: false } })]) {
    const before = reads.length; await invoke(); assert.equal(reads.length, before + 1); assertFull(opened.at(-1).row);
    if (opened.at(-1).kind === 'detail') {
      assert.equal(reads.at(-1).paymentDisplayOnly, true);
      assert.equal(opened.at(-1).row.paymentDisplayOnly, true);
      assert.equal(opened.at(-1).row.paymentRecords[0].commissionRuleSnapshot, undefined);
    } else {
      assert.equal(reads.at(-1).paymentDisplayOnly, undefined, 'Printing and editing reread full history');
      assert.deepEqual(opened.at(-1).row.paymentRecords[0].commissionRuleSnapshot, full.paymentRecords[0].commissionRuleSnapshot);
    }
  }
  await context.openDetailDialogWithDatabase({ entity: 'orders' }, summary);
  const displayedOrder = opened.at(-1).row;
  await context.printDocumentWithDatabase({ entity: 'orders' }, displayedOrder);
  assert.equal(opened.at(-1).row.paymentDisplayOnly, undefined);
  assert.deepEqual(opened.at(-1).row.paymentRecords[0].commissionRuleSnapshot, full.paymentRecords[0].commissionRuleSnapshot);
  assert.equal(summary.detailsDeferred, true); assert.equal('items' in summary, false, 'Opening a detail cannot expand the list cache');
  assertFull(await context.deleteRowDetailFromDatabase({ entity: 'orders' }, summary));
  const financial = context.orderHasFinancialActivity;
  context.orderHasFinancialActivity = row => { assertFull(row); return true; };
  await context.deleteRow({ entity: 'orders', id: 'orderManage' }, summary); assert.equal(mutations.at(-1).action, 'delete');
  context.orderHasFinancialActivity = financial;
  detailMode = 'trash'; await context.restoreOrderFromTrash({ ...summary, deletedAt: '2026-03-01' }); assert.equal(mutations.at(-1).action, 'restore'); detailMode = 'full';
  for (const mode of ['missing', 'error', 'summary']) {
    detailMode = mode; state.fullDataLoaded = true;
    assert.equal(await context.documentDetailRowFromDatabase({ entity: 'orders' }, summary), null, 'A summary may not fall back on a missing/failed/incomplete detail');
    await assert.rejects(context.deleteRowDetailFromDatabase({ entity: 'orders' }, summary));
  }
  detailMode = 'full'; state.fullDataLoaded = false;
  const readMethod = context.window.desktopAPI.queryDatabaseDetail; delete context.window.desktopAPI.queryDatabaseDetail;
  assert.equal(await context.documentDetailRowFromDatabase({ entity: 'orders' }, summary), null);
  await assert.rejects(context.deleteRowDetailFromDatabase({ entity: 'orders' }, summary)); context.window.desktopAPI.queryDatabaseDetail = readMethod;
  assert.throws(() => context.mergeDocumentDetailRow(summary, { ...full, orderNo: 'OTHER-ORDER' }));

  // Exercise the real repayment card handler through the decimal input boundary
  // and its fresh detail read immediately before the confirmation/write.
  const saved = [];
  for (const code of ['USD', 'NGN']) {
    const cardOrder = { ...summary, currencyCode: code }, controls = new Map();
    const control = (value = '0', max = '0') => ({ value, max, dataset: {}, checked: false, disabled: false, handlers: {},
      addEventListener(name, callback) { this.handlers[name] = callback; }, setAttribute() {}, removeAttribute() {} });
    for (const role of ['debt-amount', 'debt-return-deduction', 'debt-commission-deduction', 'debt-remaining', 'debt-commission-preview', 'debt-submit']) controls.set("[data-role='" + role + "']", control(role === 'debt-amount' ? '20000' : '0', '20000'));
    for (const type of ['return', 'commission']) for (const value of ['yes', 'no']) controls.set("[data-role='debt-apply-" + type + "'][value='" + value + "']", control(value));
    const payCard = { querySelector: () => ({}), insertBefore() {} };
    const row = { dataset: { orderNo: summary.orderNo }, querySelector: selector => selector === '.debt-pay-card' ? payCard : controls.get(selector) || null };
    context.dom = { modalBody: { querySelectorAll: () => [row] } }; context.document = { body: { contains: node => node === row } };
    state.modal = {};
    const amount = controls.get("[data-role='debt-amount']");
    context.paymentTenderSection = (_context, cash) => ({ __paymentTenders: { sync() {}, validate: () => true, values: () => [{ method: 'Cash', amount: cash(), currency: code }] } });
    context.currencyMoneyFor = (value, currency) => currency + ' ' + value;
    context.orderIsFinancialArrears = row => row.arrearsAmount > 0;
    context.boundedNumber = (value, { min = 0, max = Infinity, fallback = 0 } = {}) => { const n = Number(value); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback; };
    context.window.desktopAPI.queryDatabaseDetail = async options => { reads.push(options); return { row: { ...full, currencyCode: code } }; };
    context.window.desktopAPI.mutateDatabase = () => {};
    context.mutateOrderPayment = async payload => { saved.push(payload); return { orderNo: payload.orderNo }; };
    context.orderFromMutationResult = () => ({ ...full, currencyCode: code });
    context.confirmPaymentAction = async row => { assertFull(row); return true; };
    context.setupDebtRepaymentCard(cardOrder, { enabled: false, defaultCurrency: code });
    assert.equal(Number(amount.value), 200, 'Visible repayment value is a major-unit amount');
    amount.value = code === 'USD' ? '10.25' : '100'; amount.handlers.input();
    const before = reads.length; await controls.get("[data-role='debt-submit']").onclick();
    assert(reads.slice(before).some(request => request.module === 'orders'), 'Repayment rereads the full order at submission');
    assert.equal(saved.at(-1).parts.cashAmount, code === 'USD' ? 1025 : 10000);
    assert.equal(saved.at(-1).paymentTenders[0].amount, saved.at(-1).parts.cashAmount);
  }
  console.log('RENDERER_ORDER_SUMMARY_PASS (four list requests, scoped debt/preview, financial flags, full action reads, marker cleanup, failure fences, USD/NGN repayment inputs)');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
