'use strict';

// Focused event/ownership fixtures stop the save at source attachment.
// Integration tests verify the subsequent financial and stock transaction.

const assert = require('node:assert/strict');
const vm = require('node:vm');

function section(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from, `Renderer source section missing: ${start}`);
  return source.slice(from, to);
}

function extractRenderer(source) {
  const smartControl = section(source, 'function createSmartControl(', 'function createSmartSelect(');
  return {
    context: section(source, 'function rendererDatabaseContextKey()', 'function assertRendererDatabaseContext('),
    customer: section(source, 'function bindCustomerSalesRep(', 'function columnVisibilitySettings('),
    returns: section(source, 'async function openReturnEditor(', 'async function openSampleEditor('),
    smartInput: section(smartControl, '    input.oninput = () => {', '    input.onblur = () => {')
  };
}

class FixtureEvent {
  constructor(type, { bubbles = false } = {}) {
    this.type = type;
    this.bubbles = bubbles;
    this.isTrusted = false;
    this.target = null;
    this.currentTarget = null;
    this.stopped = false;
  }
  stopPropagation() { this.stopped = true; }
}

class FixtureNode {
  constructor() {
    this.value = '';
    this.options = [];
    this.listeners = new Map();
    this.parent = null;
    this.isConnected = true;
    this.dataset = {};
    this.children = [];
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => {
        const enabled = force === undefined ? !classes.has(name) : force;
        enabled ? classes.add(name) : classes.delete(name);
        return enabled;
      },
      contains: name => classes.has(name)
    };
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    for (let node = this; node; node = node.parent) {
      event.currentTarget = node;
      node['on' + event.type]?.(event);
      for (const listener of node.listeners.get(event.type) || []) listener(event);
      if (!event.bubbles || event.stopped) break;
    }
    return true;
  }
  appendChild(child) {
    this.children.push(child);
    child.parent = this;
    return child;
  }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  setAttribute() {}
  querySelectorAll() { return []; }
  querySelector() { return null; }
  closest() { return null; }
}

async function flush() {
  for (let index = 0; index < 16; index++) await Promise.resolve();
}

const LINE_ITEM = Object.freeze({
  goodsId: 1, itemName: 'Fixture goods', size: 'S', color: 'C',
  quantity: 1, unitPrice: 10, amount: 10, sourceOrderLineId: ''
});

function sourceRow(orderNo = 'SOURCE-A', unitPrice = 20) {
  return { row: {
    orderNo, customer: 'Customer-A', currencyCode: 'USD', financialEffective: true,
    paidAmount: unitPrice * 2,
    items: [{ goodsId: 1, lineId: 'LINE-A', size: 'S', color: 'C', quantity: 2, unitPrice }]
  } };
}

async function createEditorFixture(parts, {
  nativeCustomer = false, row = null, initialMode = {}, items = [], stopAfterSourceAttach = false
} = {}) {
  const mode = {
    exactDeferred: false, listDeferred: false, detailDeferred: false,
    goodsDeferred: false, cachedRep: false, listResponse: null, ...initialMode
  };
  const counters = {
    exact: 0, list: 0, detail: 0, options: 0, products: 0, prices: 0,
    sales: 0, previewTimers: 0, previewQueries: 0, warnings: 0, goods: 0
  };
  const pending = { exact: [], list: [], detail: [], goods: [] };
  const timers = new Map();
  const timerErrors = [];
  const sourceConsumers = [];
  const body = new FixtureNode();
  let nextTimer = 1;
  let lineOptions;
  const setTimer = (fn, delay) => {
    const id = nextTimer++;
    timers.set(id, { fn, delay });
    if (delay === 140) counters.previewTimers++;
    return id;
  };
  const clearTimer = id => timers.delete(id);

  function control(key, smart = true) {
    const root = new FixtureNode();
    root.dataset.key = key;
    root.parent = body;
    if (!smart) return root;
    Object.assign(root, {
      __smartControl: true, __smartAllowCustom: true, __smartStrictSelection: false,
      __smartValue: '', __smartOptions: []
    });
    const hidden = new FixtureNode();
    const input = new FixtureNode();
    hidden.parent = input.parent = root;
    root.__smartInput = hidden;
    root.__smartSearchInput = input;
    Object.defineProperty(root, 'value', {
      configurable: true,
      get: () => root.__smartValue,
      set: value => {
        root.__smartValue = String(value ?? '');
        hidden.value = input.value = root.__smartValue;
      }
    });
    root.__smartOpen = () => {};
    root.__loadSmartOptions = () => {};
    root.__setSmartOptions = options => {
      root.__smartOptions = options;
      if (key === 'sourceOrderNo') counters.options++;
    };
    return root;
  }

  const controls = {
    customer: control('customer', !nativeCustomer),
    source: control('sourceOrderNo'),
    sales: control('salesRep')
  };
  const salesValue = Object.getOwnPropertyDescriptor(controls.sales, 'value');
  Object.defineProperty(controls.sales, 'value', {
    get: salesValue.get,
    set: value => { counters.sales++; salesValue.set(value); }
  });
  body.querySelector = selector => {
    const key = /data-key=['"]([^'"]+)['"]/.exec(selector)?.[1];
    return { customer: controls.customer, sourceOrderNo: controls.source, salesRep: controls.sales }[key] || null;
  };

  const state = {
    currentUser: { id: 1, username: 'fixture-user', roleId: 1, role: 'fixture-role' },
    data: {
      settings: { commissionSetup: { status: 'ready' }, ledgerGeneration: 'fixture-ledger' },
      __revision: 1, salesReps: [], orders: [], returns: [],
      goods: [{ id: 1, size: 'S', color: 'C', price: 10, currencyCode: 'USD' }]
    },
    modal: null,
    fullDataLoaded: false
  };
  const lineEditor = {
    node: new FixtureNode(),
    ready: async () => {},
    getItems: () => items.map(item => ({ ...item })),
    validatePositiveQuantities: () => items.every(item => Number.isSafeInteger(item.quantity) && item.quantity > 0) ? '' : 'Invalid fixture quantity',
    refreshProducts: () => counters.products++,
    refreshPrices: () => counters.prices++
  };
  function request(kind, args, response, count = true) {
    if (count) counters[kind]++;
    if (!mode[kind + 'Deferred']) return Promise.resolve(response());
    return new Promise((resolve, reject) => pending[kind].push({ args, resolve, reject, response, settled: false }));
  }
  const api = {
    queryDatabaseList: options => {
      if (options.module === 'commissionReturnPreview') counters.previewQueries++;
      return request('list', options, () => mode.listResponse ? mode.listResponse(options)
        : options.module === 'commissionReturnPreview' ? { enabled: false, sourcePricingVersion: 1, rows: [] }
          : { rows: [{ orderNo: options.filters?.exactCustomer + '-SOURCE' }] }, options.module !== 'orderMoney' && options.module !== 'commissionReturnPreview');
    },
    queryDatabaseDetail: options => request('detail', options, () => sourceRow(options.businessNo, 10))
  };
  const context = {
    state,
    window: { desktopAPI: api, setTimeout: setTimer, clearTimeout: clearTimer },
    document: {
      querySelector: () => new FixtureNode(), createElement: () => new FixtureNode(),
      body: { contains: node => node.isConnected !== false }
    },
    dom: { modalBody: body },
    Event: FixtureEvent,
    queueMicrotask,
    rendererDatabaseEpoch: Number(initialMode.scopeEpoch || 0),
    modalLifecycleSequence: 0,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    console: { warn: () => counters.warnings++ },
    text: value => value == null ? '' : String(value),
    escapeHtml: value => value == null ? '' : String(value),
    uniqueValues: values => [...new Set(values)],
    sameCustomerName: (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase(),
    compareOrderByDateAsc: () => 0,
    orderListUsesSummary: () => true,
    financialOrders: () => [],
    onboardingSandboxActive: () => false,
    isSystemAdminRoleRecord: () => true,
    currentRole: () => ({}),
    setActive: () => {},
    showToast: () => {},
    ensureLineEditorGoodsLoaded: async () => true,
    nowDateTime: () => '2026-11-07 00:00:00',
    customerForEditor: async name => ({ name, salesRep: '' }),
    firstCustomerForEditor: async () => ({ name: 'Customer-A', salesRep: '' }),
    previewBusinessNoForModal: async () => 'RETURN-FIXTURE',
    customerComboOptionsForEditor: async () => [],
    attachCustomerComboDatabaseSuggestions: () => {},
    attachSmartNativeMirror: () => {},
    sourceOrderForReturn: () => null,
    sortedOrderLineItems: value => value,
    documentCurrencyCode: record => record.currencyCode || 'USD',
    ensureDialogGoodsForItemsLoaded: value => request('goods', value, () => true),
    createGoodsLineEditor: (_value, options) => { lineOptions = options; return lineEditor; },
    customerSalesRepName: () => mode.cachedRep ? 'Cached-Sales' : '',
    queryCustomerByExactName: name => request('exact', name, () => ({ name, salesRep: 'Sales-' + name })),
    renderReturnCommissionPreview: () => {},
    roundGoodsPrice: value => Number(value || 0),
    attachSourceOrderForReturn: (record, sourceOrder) => {
      sourceConsumers.push({
        sourcePresent: Boolean(sourceOrder), sourceMatches: sourceOrder?.orderNo === record.sourceOrderNo,
        lineLinked: Boolean(record.items?.[0]?.sourceOrderLineId)
      });
      if (stopAfterSourceAttach) throw Object.assign(new Error('Source attach consumer reached'), { code: 'FIXTURE_SOURCE_ATTACHED' });
      return record;
    }
  };
  Object.defineProperty(mode, 'scopeEpoch', {
    get: () => context.rendererDatabaseEpoch,
    set: value => { context.rendererDatabaseEpoch = Number(value); }
  });
  context.openModal = (_title, fields, initial) => {
    context.modalLifecycleSequence++;
    state.modal = { fields, row: initial, onSave: null };
    controls.customer.value = initial.customer || '';
    controls.source.value = initial.sourceOrderNo || '';
    controls.sales.value = initial.salesRep || '';
  };
  vm.createContext(context);
  vm.runInContext([parts.context, parts.customer, parts.returns].join('\n'), context, { filename: 'renderer-customer-input-fixture.js' });
  for (const root of [controls.customer, controls.source]) {
    if (!root.__smartControl) continue;
    context.fixtureControl = root;
    vm.runInContext(`(() => { const root = fixtureControl, input = root.__smartSearchInput, hidden = root.__smartInput; let highlightedIndex = -1; ${parts.smartInput} })()`, context);
  }
  await context.openReturnEditor({ id: 'returnService' }, row);
  await flush();

  const reset = () => Object.keys(counters).forEach(key => { counters[key] = 0; });
  reset();
  function input(root, value) {
    const target = root.__smartSearchInput || root;
    target.value = value;
    target.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
  }
  async function nativeInput(root, value) {
    const target = root.__smartSearchInput || root;
    target.value = value;
    const event = new FixtureEvent('input', { bubbles: true });
    event.isTrusted = true;
    event.target = event.currentTarget = target;
    target.oninput?.(event);
    await flush();
    // Trusted browser events can checkpoint between callbacks; a script's
    // synchronous dispatch cannot substitute for this native ordering.
    for (let node = target; node; node = node.parent) {
      event.currentTarget = node;
      for (const listener of node.listeners.get('input') || []) {
        listener(event);
        await flush();
      }
      if (event.stopped) break;
    }
  }
  const change = root => (root.__smartSearchInput || root).dispatchEvent(new FixtureEvent('change', { bubbles: true }));
  function select(root, value) {
    root.value = value;
    root.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    root.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
  }
  const close = () => { state.modal?.cleanup?.(); state.modal = null; context.modalLifecycleSequence++; };
  function resolve(kind, predicate = () => true, value = null, reject = false) {
    let count = 0;
    for (const entry of pending[kind]) {
      if (entry.settled || !predicate(entry)) continue;
      entry.settled = true;
      count++;
      if (reject) entry.reject(new Error('Fixture query failure'));
      else entry.resolve(value === null ? entry.response() : typeof value === 'function' ? value(entry) : value);
    }
    return count;
  }
  async function runTimers(delay) {
    for (const [id, timer] of [...timers]) {
      if (timer.delay !== delay) continue;
      timers.delete(id);
      Promise.resolve(timer.fn()).catch(error => timerErrors.push(error));
    }
    await flush();
  }
  return {
    controls, state, context, mode, counters, pending, lineEditor, sourceConsumers,
    reset, input, nativeInput, change, select, close, resolve, runTimers,
    lineOptions: () => lineOptions,
    assertClean: () => assert.deepEqual(timerErrors, [], 'A fixture timer must not hide an unexpected renderer error')
  };
}

function probeSave(fixture) {
  return fixture.state.modal.onSave({ customer: 'Customer-A', sourceOrderNo: 'SOURCE-A', salesRep: '' })
    .catch(error => { if (error.code !== 'FIXTURE_SOURCE_ATTACHED') throw error; });
}

module.exports = { extractRenderer, createEditorFixture, FixtureEvent, flush, LINE_ITEM, sourceRow, probeSave };
