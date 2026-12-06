'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { source, sourcePath } = require('./fixtures/renderer-review-source.cjs')();
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-commission-scope-lifecycle-'));
const report = { sourcePath, sourceSha256: crypto.createHash('sha256').update(source).digest('hex'), testSha256: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'), checks: [],
  limitations: ['Actual scope handlers run in a structural DOM with controlled query/confirmation promises; no browser, database mutation or scale acceptance.'] };
const settle = async () => { for (let index = 0; index < 6; index++) await Promise.resolve(); };
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

function fixture() {
  class Element {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.queries = new Map(); this.dataset = {};
      this.classList = { add() {}, remove() {}, toggle() {} }; this.style = { setProperty() {} };
    }
    set innerHTML(value) { this.children.forEach(child => { if (child.parent === this) child.parent = null; }); this.html = value; this.children = value ? [{ textContent: value }] : []; this.queries.clear(); if (document.activeElement && !document.activeElement.isConnected) document.activeElement = document.body; }
    get innerHTML() { return this.html || ''; }
    get childNodes() { return this.children; }
    get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    append(...children) { children.forEach(child => this.appendChild(child)); }
    querySelector(selector) {
      if (!this.queries.has(selector)) {
        const node = new Element(selector === 'input' ? 'input' : 'fixture-selector');
        if (selector === 'input') node.checked = /\schecked(?:\s|=|$)/.test((this.html || '').match(/<input\b([^>]*)>/)?.[1] || '');
        this.queries.set(selector, this.appendChild(node));
      }
      return this.queries.get(selector);
    }
    querySelectorAll() { return []; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; if (document.activeElement && !document.activeElement.isConnected) document.activeElement = document.body; }
    addEventListener() {}
    setAttribute() {}
    focus() { if (this.isConnected) document.activeElement = this; }
  }
  const document = { createElement: tag => new Element(tag) };
  document.body = new Element('body');
  document.activeElement = document.body;
  document.querySelector = selector => {
    const visit = node => { if (selector.startsWith('.') && String(node.className || '').split(/\s+/).includes(selector.slice(1))) return node; for (const child of node.children || []) { const match = visit(child); if (match) return match; } return null; };
    return visit(document.body);
  };
  const queries = [];
  const commissionQuery = (module, filters, options) => {
    let resolve, reject;
    const promise = new Promise((pass, fail) => { resolve = pass; reject = fail; });
    queries.push({ module, filters, options, resolve, reject });
    return promise;
  };
  const context = { document, console, commissionQuery, window: { desktopAPI: { queryDatabaseList() {} } },
    state: { modal: { kind: 'rule-editor' }, currentUser: { id: 1, username: 'admin' }, data: { settings: { ledgerGeneration: 'ledger-A' } } },
    applicationRenderSequence: 1, modalLifecycleSequence: 1, modalReadSequence: 0,
    text: value => String(value ?? ''), escapeHtml: value => String(value ?? ''),
    categoryChildren: () => [], categoryPath: () => '', appConfirm: async () => true };
  vm.createContext(context);
  vm.runInContext(source.match(/const COMMISSION_SCOPE_DEFINITIONS = Object\.freeze\([^]*?\n\}\);/)[0], context);
  for (const name of ['commissionScopeRowLabel', 'commissionScopePicker', 'captureModalReadOwner', 'openCommissionScopeManager']) {
    vm.runInContext(source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'))[0], context);
  }
  return { ...context, queries, context };
}

function manager(entries = {}, configure = null) {
  const test = fixture(), applied = {};
  configure?.(test);
  const pickers = Object.fromEntries(['includeGoods', 'excludeGoods', 'includeCategories', 'excludeCategories'].map(key => [key, {
    entries: () => new Map(entries[key] || []),
    setEntries: values => { applied[key] = [...values.keys()]; }
  }]));
  test.openCommissionScopeManager(pickers);
  const backdrop = test.document.body.children[0];
  return { ...test, applied, backdrop, pickers,
    selectTab: index => backdrop.querySelector('.commission-scope-tabs').children[index].onclick(),
    apply: () => backdrop.querySelector('[data-apply-scope]').onclick() };
}

async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: error.stack }); }
}

(async () => {
  await check('summary label hydration cannot resurrect a cleared selection', async () => {
    const test = fixture();
    const picker = test.commissionScopePicker({ title: 'Included goods', kind: 'goods', selectedIds: [101] });
    test.document.body.appendChild(picker.node);
    await picker.node.querySelector('[data-clear-scope]').onclick();
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Original product' }] });
    await picker.ready;
    assert.deepEqual([...picker.ids()], []);
    return { selectedIds: [...picker.ids()] };
  });
  await check('summary label hydration cannot resurrect a manager replacement', async () => {
    const test = fixture();
    const picker = test.commissionScopePicker({ title: 'Included goods', kind: 'goods', selectedIds: [101] });
    picker.setEntries(new Map([[202, 'Replacement product']]));
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Original product' }] });
    await picker.ready;
    assert.deepEqual([...picker.ids()], [202]);
    return { selectedIds: [...picker.ids()] };
  });
  await check('selected label hydration stays in its original goods tab', async () => {
    const test = manager({ includeGoods: [[101, '商品 #101']] });
    const hydration = test.queries.find(query => query.filters.goodsIds === '101');
    assert(hydration, 'The real selected-label hydration request must be started');
    test.selectTab(2);
    hydration.resolve({ rows: [{ id: 101, displayName: 'Original product' }] });
    await settle(); await test.apply();
    assert.deepEqual(test.applied.includeCategories, []);
    assert.deepEqual(test.applied.includeGoods, [101]);
    return { applied: test.applied };
  });
  await check('selected label hydration cannot undo removal from its own tab', async () => {
    const test = manager({ includeGoods: [[101, '商品 #101']] });
    const hydration = test.queries.find(query => query.filters.goodsIds === '101');
    await test.backdrop.querySelector('[data-clear-current]').onclick();
    hydration.resolve({ rows: [{ id: 101, displayName: 'Original product' }] });
    await settle(); await test.apply();
    assert.deepEqual(test.applied.includeGoods, []);
    return { applied: test.applied };
  });
  await check('in-flight filtered goods selection cannot add goods ids to categories', async () => {
    const test = manager();
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const request = test.queries.find(query => query.options.pageSize === 200);
    assert.equal(request.module, 'goodsManage');
    test.selectTab(2);
    request.resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 });
    await batch; await test.apply();
    assert.deepEqual(test.applied.includeCategories, []);
    return { applied: test.applied };
  });
  await check('a loading tab cannot select the previous tab page rows', async () => {
    const test = manager();
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Loaded goods row' }], total: 1, pageCount: 1 });
    await settle(); test.selectTab(2);
    test.backdrop.querySelector('[data-select-page]').onclick();
    await test.apply();
    assert.deepEqual(test.applied.includeCategories, []);
    return { applied: test.applied };
  });
  await check('cancelled batch does not accept the pending response', async () => {
    const test = manager();
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const request = test.queries.find(query => query.options.pageSize === 200);
    test.backdrop.querySelector('[data-batch-status]').querySelector('button').onclick();
    request.resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 });
    await batch; await test.apply();
    assert.deepEqual(test.applied.includeGoods, []);
    return { applied: test.applied };
  });
  await check('all batch pages retain the initiating filter text', async () => {
    const test = manager(), input = test.backdrop.querySelector('[data-scope-query]');
    input.value = 'Original filter';
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const first = test.queries.find(query => query.options.pageSize === 200);
    input.value = 'Unsaved new filter';
    first.resolve({ rows: [{ id: 101 }], total: 2, pageCount: 2 }); await settle();
    const second = test.queries.filter(query => query.options.pageSize === 200).at(-1);
    assert.equal(second.options.page, 2);
    // Always finish the operation before asserting, retaining all diagnostics.
    second.resolve({ rows: [{ id: 102 }], total: 2, pageCount: 2 }); await batch;
    assert.equal(second.filters.search, 'Original filter');
    await test.apply(); assert.deepEqual(test.applied.includeGoods, [101, 102]);
    return { firstFilter: first.filters.search, secondFilter: second.filters.search };
  });
  await check('replacement batch rejects the older pending result', async () => {
    const test = manager();
    const first = test.backdrop.querySelector('[data-select-filter]').onclick();
    const firstRequest = test.queries.find(query => query.options.pageSize === 200);
    const second = test.backdrop.querySelector('[data-select-filter]').onclick();
    const secondRequest = test.queries.filter(query => query.options.pageSize === 200).at(-1);
    firstRequest.resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 }); await first;
    secondRequest.resolve({ rows: [{ id: 202 }], total: 1, pageCount: 1 }); await second;
    await test.apply(); assert.deepEqual(test.applied.includeGoods, [202]);
    return { applied: test.applied };
  });
  await check('apply confirmation freezes the shown IDs before a pending batch returns', async () => {
    const test = manager({ includeGoods: [[101, 'Original product']] }), confirmation = deferred(), prompts = [];
    test.context.appConfirm = message => { prompts.push(message); return confirmation.promise; };
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const request = test.queries.find(query => query.options.pageSize === 200);
    const applying = test.apply(); assert(prompts[0].includes('1 项'));
    request.resolve({ rows: [{ id: 202 }], total: 1, pageCount: 1 }); await batch;
    confirmation.resolve(true); await applying;
    assert.deepEqual(test.applied.includeGoods, [101]); return { prompts, applied: test.applied };
  });
  await check('application uses the confirmation snapshot when page selection is changed while waiting', async () => {
    const test = manager({ includeGoods: [[101, 'Original product']] }), confirmation = deferred();
    test.queries[0].resolve({ rows: [{ id: 101 }, { id: 202 }], total: 2, pageCount: 1 }); await settle();
    test.context.appConfirm = () => confirmation.promise; const applying = test.apply();
    test.backdrop.querySelector('[data-select-page]').onclick(); confirmation.resolve(true); await applying;
    assert.deepEqual(test.applied.includeGoods, [101]); return { applied: test.applied };
  });
  for (const change of ['closed', 'owner', 'user', 'render', 'ledger']) await check('delayed apply cannot outlive its ' + change + ' context', async () => {
    const test = manager({ includeGoods: [[101, 'Original product']] }), confirmation = deferred();
    test.context.appConfirm = () => confirmation.promise; const applying = test.apply();
    if (change === 'closed') test.backdrop.querySelector('[data-cancel-scope]').onclick();
    if (change === 'owner') test.state.modal = { kind: 'replacement-editor' };
    if (change === 'user') test.state.currentUser = { id: 2, username: 'replacement' };
    if (change === 'render') test.context.applicationRenderSequence++;
    if (change === 'ledger') test.state.data.settings.ledgerGeneration = 'ledger-B';
    confirmation.resolve(true); await applying; assert.deepEqual(test.applied, {}); return { applied: test.applied };
  });
  for (const edit of ['checkbox', 'unselect-page', 'remove-selected']) await check('manual ' + edit + ' cannot be undone by the pending batch', async () => {
    const test = manager({ includeGoods: [[101, 'Original product']] });
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Original product' }], total: 1, pageCount: 1 }); await settle();
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const request = test.queries.find(query => query.options.pageSize === 200);
    if (edit === 'checkbox') test.backdrop.querySelector('[data-scope-manager-results]').children[0].querySelector('input').onchange({ target: { checked: false } });
    if (edit === 'unselect-page') test.backdrop.querySelector('[data-unselect-page]').onclick();
    if (edit === 'remove-selected') await test.backdrop.querySelector('[data-manager-selected]').children[0].querySelector('button').onclick();
    request.resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 }); await batch; await test.apply();
    assert.deepEqual(test.applied.includeGoods, []); return { applied: test.applied };
  });
  await check('clearing an empty tab still cancels its pending first batch', async () => {
    const test = manager(); const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const request = test.queries.find(query => query.options.pageSize === 200);
    await test.backdrop.querySelector('[data-clear-current]').onclick();
    request.resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 }); await batch; await test.apply();
    assert.deepEqual(test.applied.includeGoods, []); return { applied: test.applied };
  });
  for (const change of ['cancel', 'tab']) await check('old batch rejection stays silent after ' + change, async () => {
    const test = manager(), batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const request = test.queries.find(query => query.options.pageSize === 200), status = test.backdrop.querySelector('[data-batch-status]');
    if (change === 'cancel') status.querySelector('button').onclick(); else test.selectTab(2);
    status.textContent = 'CURRENT BATCH STATUS'; request.reject(new Error('OBSOLETE BATCH FAILURE')); await batch;
    assert.equal(status.textContent, 'CURRENT BATCH STATUS'); return { status: status.textContent };
  });
  for (const action of ['cancel', 'search']) await check('partial batch selection is visible immediately after ' + action, async () => {
    const test = manager(), batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const first = test.queries.find(query => query.options.pageSize === 200);
    first.resolve({ rows: [{ id: 101, displayName: 'Accepted first page' }], total: 2, pageCount: 2 }); await settle();
    const second = test.queries.filter(query => query.options.pageSize === 200).at(-1);
    assert.equal(second.options.page, 2);
    if (action === 'cancel') test.backdrop.querySelector('[data-batch-status]').querySelector('button').onclick();
    else test.backdrop.querySelector('[data-search-scope]').onclick();
    const visibleTitle = test.backdrop.querySelector('[data-selected-title]').textContent;
    const visibleRows = test.backdrop.querySelector('[data-manager-selected]').children.filter(row => row.tagName === 'div').length;
    second.resolve({ rows: [{ id: 202 }], total: 2, pageCount: 2 }); await batch; await test.apply();
    assert(visibleTitle.includes('已选 1 项'), 'The accepted first page must be reflected before the pending response settles');
    assert.equal(visibleRows, 1); assert.deepEqual(test.applied.includeGoods, [101]);
    return { visibleTitle, visibleRows, applied: test.applied };
  });
  for (const desired of [false, true]) await check('manual checkbox ' + desired + ' updates its live checked state during a pending batch', async () => {
    const test = manager({ includeGoods: desired ? [] : [[101, 'Original product']] });
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Original product' }], total: 1, pageCount: 1 }); await settle();
    const list = test.backdrop.querySelector('[data-scope-manager-results]'), input = list.children[0].querySelector('input');
    assert.equal(input.checked, !desired, 'The fixture must reflect the actual initial checked attribute');
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick(), request = test.queries.find(query => query.options.pageSize === 200);
    input.checked = desired; input.onchange({ target: input });
    const liveChecked = list.children[0].querySelector('input').checked;
    request.resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 }); await batch; await test.apply();
    assert.equal(liveChecked, desired); assert.deepEqual(test.applied.includeGoods, desired ? [101] : []);
    return { desired, liveChecked, applied: test.applied };
  });
  await check('manual checkbox keeps its live checked state without a batch', async () => {
    const results = [];
    for (const desired of [false, true]) {
      const test = manager({ includeGoods: desired ? [] : [[101, 'Original product']] });
      test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Original product' }], total: 1, pageCount: 1 }); await settle();
      const list = test.backdrop.querySelector('[data-scope-manager-results]'), input = list.children[0].querySelector('input');
      assert.equal(input.checked, !desired); input.checked = desired; input.onchange({ target: input });
      const liveChecked = list.children[0].querySelector('input').checked;
      await test.apply(); assert.equal(liveChecked, desired); assert.deepEqual(test.applied.includeGoods, desired ? [101] : []);
      results.push({ desired, liveChecked });
    }
    return { results };
  });
  for (const pendingBatch of [false, true]) await check('manual checkbox retains its focused control with pendingBatch=' + pendingBatch, async () => {
    const test = manager();
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Focused product' }], total: 1, pageCount: 1 }); await settle();
    const list = test.backdrop.querySelector('[data-scope-manager-results]'), input = list.children[0].querySelector('input');
    const batch = pendingBatch ? test.backdrop.querySelector('[data-select-filter]').onclick() : null;
    input.focus(); assert.equal(test.document.activeElement, input); input.checked = true; input.onchange({ target: input });
    const retained = test.document.activeElement === input && input.isConnected;
    const sameLiveInput = list.children[0].querySelector('input') === input;
    if (batch) { test.queries.find(query => query.options.pageSize === 200).resolve({ rows: [{ id: 202 }], total: 1, pageCount: 1 }); await batch; }
    await test.apply(); assert(retained, 'Changing the checked state must retain the focused input');
    assert(sameLiveInput); assert.deepEqual(test.applied.includeGoods, [101]);
    return { retained, sameLiveInput, applied: test.applied };
  });
  await check('a current batch failure displays its already accepted partial selection', async () => {
    const test = manager(), batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    const first = test.queries.find(query => query.options.pageSize === 200);
    first.resolve({ rows: [{ id: 101, displayName: 'Accepted first page' }], total: 2, pageCount: 2 }); await settle();
    const second = test.queries.filter(query => query.options.pageSize === 200).at(-1);
    assert.equal(second.options.page, 2); second.reject(new Error('CURRENT PARTIAL BATCH FAILURE')); await batch;
    const visibleTitle = test.backdrop.querySelector('[data-selected-title]').textContent;
    const visibleRows = test.backdrop.querySelector('[data-manager-selected]').children.filter(row => row.tagName === 'div').length;
    const status = test.backdrop.querySelector('[data-batch-status]').textContent;
    await test.apply(); assert(visibleTitle.includes('已选 1 项')); assert.equal(visibleRows, 1);
    assert.equal(status, 'CURRENT PARTIAL BATCH FAILURE'); assert.deepEqual(test.applied.includeGoods, [101]);
    return { visibleTitle, visibleRows, status, applied: test.applied };
  });
  await check('parent modal cleanup closes the child scope manager', async () => {
    let previousCleanupCalls = 0;
    const test = manager({}, value => { value.state.modal.cleanup = () => { previousCleanupCalls++; }; });
    test.state.modal.cleanup();
    assert.equal(test.backdrop.isConnected, false); assert.equal(previousCleanupCalls, 1);
    return { connected: test.backdrop.isConnected, previousCleanupCalls };
  });
  await check('closing and reopening scope managers restores the parent cleanup without nesting', async () => {
    const cleanup = () => {};
    const test = manager({}, value => { value.state.modal.cleanup = cleanup; });
    test.backdrop.querySelector('[data-cancel-scope]').onclick(); assert.equal(test.state.modal.cleanup, cleanup);
    for (let count = 0; count < 3; count++) {
      test.openCommissionScopeManager(test.pickers);
      test.document.querySelector('.commission-scope-manager-backdrop').querySelector('[data-cancel-scope]').onclick();
      assert.equal(test.state.modal.cleanup, cleanup);
    }
    return { parentCleanupRestored: true };
  });
  await check('current summary hydration keeps the selected identity', async () => {
    const test = fixture();
    const picker = test.commissionScopePicker({ title: 'Included goods', kind: 'goods', selectedIds: [101] });
    test.queries[0].resolve({ rows: [{ id: 101, displayName: 'Resolved product' }] });
    await picker.ready;
    assert.deepEqual([...picker.ids()], [101]);
    assert.equal(picker.entries().get(101), 'Resolved product');
    return { selectedIds: [...picker.ids()] };
  });
  await check('current filtered selection still accepts the requested page', async () => {
    const test = manager();
    const batch = test.backdrop.querySelector('[data-select-filter]').onclick();
    test.queries.find(query => query.options.pageSize === 200).resolve({ rows: [{ id: 101 }], total: 1, pageCount: 1 });
    await batch; await test.apply();
    assert.deepEqual(test.applied.includeGoods, [101]);
    return { applied: test.applied };
  });
  report.passed = report.checks.every(row => row.passed);
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ evidence: output, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Commission scope lifecycle regression failed');
  console.log('COMMISSION_SCOPE_LIFECYCLE_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
