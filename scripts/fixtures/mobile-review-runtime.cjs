'use strict';
// Full mobile source with only boot, DOM rendering, HTTP, and image encoding
// replaced. This isolates handlers and state; it is not a browser/visual test.
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const reviewDom = require('./renderer-review-dom.cjs');
function storage() {
  const rows = new Map();
  return { get length() { return rows.size; }, key: index => [...rows.keys()][index] ?? null,
    getItem: key => rows.get(String(key)) ?? null, setItem: (key, value) => rows.set(String(key), String(value)),
    removeItem: key => rows.delete(String(key)), clear: () => rows.clear() };
}
module.exports = function mobileReviewRuntime(sourcePath) {
  const bytes = fs.readFileSync(sourcePath), source = bytes.toString('utf8');
  const marker = /  syncDocumentLocale\(\);\r?\n  boot\(\);\r?\n\}\)\(\);/;
  if (!marker.test(source)) throw new Error('Expected unique mobile boot boundary');
  const dom = reviewDom(), app = dom.document.createElement('div'); app.id = 'app'; dom.document.body.append(app);
  dom.document.documentElement = dom.document.createElement('html');
  const localStorage = storage(), sessionStorage = storage(), listeners = new Map(), timers = new Map();
  let nextTimerId = 0;
  dom.document.addEventListener = (name, callback) => listeners.set('document:' + name, callback);
  const effects = { renders: 0, historyPushes: 0, shares: [], objectUrls: [], revokedUrls: [], http: [] };
  const hooks = { api: async (url, options) => { effects.http.push({ url, options }); throw new Error('Unexpected HTTP: ' + url); },
    share: async () => {}, copy: async () => true, refreshCatalog: async () => true,
    verifyCustomer: async id => state.customers.find(row => Number(row.id) === Number(id)), fetchGoods: async () => true };
  const window = { localStorage, sessionStorage, innerWidth: 390, innerHeight: 844, isSecureContext: true,
    addEventListener: (name, callback) => listeners.set('window:' + name, callback),
    BusinessGoodsName: require('../../src/shared/goods-name'), BusinessMoney: require('../../src/shared/money'),
    BusinessMobileGoodsOrder: require('../../src/shared/mobile-goods-order'),
    BusinessUIMotion: { enabled: () => false }, crypto };
  const navigator = { share: payload => { effects.shares.push(payload); return hooks.share(payload); } };
  const urlApi = class extends URL {};
  urlApi.createObjectURL = () => { const value = 'blob:mobile-review-' + (effects.objectUrls.length + 1); effects.objectUrls.push(value); return value; };
  urlApi.revokeObjectURL = value => effects.revokedUrls.push(value);
  const context = { window, document: dom.document, localStorage, sessionStorage, navigator, crypto,
    screen: { orientation: { angle: 0, addEventListener() {} } }, console,
    URL: urlApi, URLSearchParams, AbortController, TextEncoder, Blob,
    setTimeout: callback => { const key = ++nextTimerId; timers.set(key, callback); return key; },
    clearTimeout: key => timers.delete(key), requestAnimationFrame: callback => callback(), __review: { hooks, effects } };
  window.setTimeout = context.setTimeout; window.clearTimeout = context.clearTimeout;
  vm.createContext(context);
  const instrumented = source.replace(marker, `
  render = () => { __review.effects.renders++; };
  pushMobileHistory = () => { __review.effects.historyPushes++; };
  api = (...args) => __review.hooks.api(...args);
  generateOrderImageBlob = () => new Blob(['mock image bytes'], {type:'image/png'});
  createShareFile = (blob, name) => ({blob, name});
  nativeShareSupport = () => ({canShareFiles:true, canShareText:true, reason:''});
  copyTextToClipboard = value => __review.hooks.copy(value);
  syncStatusBanner = () => {};
  refreshCatalog = (...args) => __review.hooks.refreshCatalog(...args);
  refreshCustomers = async () => true;
  refreshOrdersForCurrentView = async () => true;
  replaceCurrentMobileHistory = () => {};
  fetchCurrentGoods = (...args) => __review.hooks.fetchGoods(...args);
  verifyOrderCustomer = (...args) => __review.hooks.verifyCustomer(...args);
  window.__mobileReview = {state, cartDisplayLines, cartHasInvalidQuantity, purchasableCartLines,
    commitCartQuantityInput, setCartQuantityDraft, cartQuantityDraft, cartTotal, cartCount, goodsCartSnapshot,
    discountText, discountDisplay, renderCartLine, bindCustomerResultEvents, confirmDeleteOrder,
    shareOrderImage, copyShareText, resetIdentityState, showOrderSubmissionConfirmation, submitOrder,
    currentErrorText, sessionKey, nextMobileRequestId, isLatestMobileRequest,
    bindShellEvents, bindOrderResultEvents, confirmBuyAgain, showConfirm, closeConfirm, clearSelectedCustomerDetail,
    selectCustomerDetail, refreshCustomerOrders, selectOrderForCustomerId, renderCustomerOrderResults, shell, renderCatalog, renderCart,
    renderOrderCard, renderOrderDetail, mobileHistoryState,
    get epoch() {return sessionEpoch;}, get pendingSubmission() {return pendingSubmission;},
    setPending(value) {pendingSubmission=value;}};
})();`);
  vm.runInContext(instrumented, context, {filename: sourcePath, timeout: 5000});
  const api = window.__mobileReview, state = api.state;
  state.binding = {receiverId:'review-receiver',ledgerIdentity:'review-ledger'};
  state.bindingVerified = true; state.actor = {id:3,type:'salesRep',name:'review seller',isAdmin:true}; state.token = 'mock-session';
  state.customers = [{id:10,name:'客户甲'},{id:11,name:'客户乙'}];
  state.selectedCustomerId = 10; state.selectedCustomer = '客户甲';
  state.catalog.settings = {amountFormatVersion:2,currencyCode:'USD',currencySymbol:'$',moneyStep:1};
  state.catalog.goods = [{id:21,name:'测试商品',goodsName:'测试商品',stock:20,active:true,price:123400,originalPrice:123400,discount:1,size:'40',color:'蓝'}];
  state.cart = [{goodsId:21,quantity:2}]; state.view = 'cart';
  return { ...api, api, state, dom, app, hooks, effects, context,
    sourcePath:path.resolve(sourcePath), sourceSha256:crypto.createHash('sha256').update(bytes).digest('hex') };
};
