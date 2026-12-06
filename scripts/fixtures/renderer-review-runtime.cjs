'use strict';
const vm = require('node:vm');
const money = require('../../src/shared/money'), wire = require('../../src/shared/money-wire');
const goodsSize = require('../../src/shared/goods-size');

module.exports = function reviewRuntime(sourceInfo, { currency = 'USD', data = {} } = {}) {
  const fixture = require('./renderer-review-dom.cjs')();
  const { document, Element } = fixture;
  const backdrop = document.createElement('div'), modal = document.createElement('section'); modal.className = 'modal';
  backdrop.id = 'modalBackdrop'; backdrop.appendChild(modal); document.body.appendChild(backdrop);
  const dom = { modalBackdrop: backdrop, modalTitle: document.createElement('h2'), modalBody: document.createElement('div') };
  modal.append(dom.modalTitle, dom.modalBody);
  for (const id of ['modalSave', 'modalCancel', 'modalClose']) { const button = document.createElement('button'); button.id = id; modal.appendChild(button); }
  const state = { currentUser: { id: 1, username: 'admin' }, modal: null, fullDataLoaded: false,
    data: { settings: { amountFormatVersion: 2 }, goods: [], customers: [], salesReps: [], returns: [], orders: [],
      sampleRecords: [], inventoryMoves: [], goodsCategories: [], ...data } };
  const context = { ...fixture, dom, state, console, HTMLElement: Element, Node: Element, companyCurrency: currency,
    notices: [], confirmations: [], applicationRenderSequence: 1, modalLifecycleSequence: 0, modalReadSequence: 0,
    modalRestoreFocus: null, lastModalEditable: null, modalCloseTimer: 0, rendererDatabaseEpoch: 0,
    goodsSizeIdentityValue: goodsSize.goodsSizeIdentityValue,
    text: value => String(value ?? ''), clone: value => JSON.parse(JSON.stringify(value)),
    currencyCode: () => context.companyCurrency, normalizeCurrencyCode: value => money.moneyContext(value || context.companyCurrency).currencyCode,
    moneyV2: () => true, onboardingSandboxActive: () => false, appendOnboardingModalTaskNotice() {},
    displayLabelText: value => String(value ?? ''), escapeHtml: value => String(value ?? ''),
    nowDateTime: () => '2026-10-15 12:00:00', setTimeout: () => 1, clearTimeout() {}, queueMicrotask() {},
    showMotionBackdrop() {}, hideMotionBackdrop() {}, flushPendingBridgeStateUpdate() {}, render() {},
    showToast: message => context.notices.push(message), confirmRiskAction: async message => { context.confirmations.push(message); return true; },
    boundedNumber(value, { min = 0, max = Infinity, fallback = 0 } = {}) { const n = Number(value); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback; },
    schemaFields: () => [],
    createSmartSelect: options => { const node = document.createElement('select'); node.value = options.value ?? ''; node.options = options.options || []; return node; },
    createSmartCombobox: options => { const node = document.createElement('input'); node.value = options.value ?? ''; return node; },
    createCategoryCascader: options => { const node = document.createElement('div'), input = document.createElement('input'); input.dataset.key = options.key; input.value = options.value ?? ''; node.appendChild(input); return node; },
    attachSmartNativeMirror() {}, nextId: rows => Math.max(0, ...rows.map(row => Number(row.id) || 0)) + 1,
    MAX_GOODS_SIZE: 100, UNKNOWN_SIZE: '-',
    window: { BusinessMoney: money, BusinessMoneyWire: wire, desktopAPI: {}, setTimeout: () => 1, clearTimeout() {},
      RendererDialogSystem: { focusFirstEditable() {}, restoreFocus() {} } },
    $: id => document.getElementById(id)
  };
  vm.createContext(context);
  context.loadFunctions = (...names) => { for (const name of names) vm.runInContext(sourceInfo.extract(name), context); };
  for (const name of ['goodsPriorityValue', 'goodsDiscountValue']) vm.runInContext(sourceInfo.source.match(new RegExp('^const ' + name + '.*$', 'm'))[0], context);
  vm.runInContext(sourceInfo.source.match(/const roundGoodsPrice =[^]*?\n\};/)[0], context);
  context.loadFunctions('moneyInputText', 'readMoneyInput', 'documentCurrencyCode', 'currencyMoneyStepFor', 'currencyMoneyStep', 'applyCurrencyStep', 'currencyStepHint',
    'goodsOriginalPrice', 'goodsDiscountedPrice', 'normalizeGoodsPricing', 'coerceRecord', 'openModal', 'closeModal', 'modalValue', 'disposeSmartControls',
    'goodsSkuKey', 'rendererDatabaseContextKey', 'assertRendererDatabaseContext', 'captureModalReadOwner');
  for (const name of ['prepareGoodsImportRows', 'queryGoodsImportSkuMatches']) {
    if (sourceInfo.source.includes('function ' + name + '(')) context.loadFunctions(name);
  }
  context.currencyMoneyFor = (value, code) => code + ' ' + money.minorToDecimal(Number(value || 0), code);
  context.money = (value, code = context.companyCurrency) => money.minorToDecimal(Number(value || 0), code);
  context.currencyMoney = value => context.currencyMoneyFor(value, context.companyCurrency);
  return context;
};
