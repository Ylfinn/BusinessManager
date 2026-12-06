'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const start = source.indexOf('async function refreshAppData() {'), end = source.indexOf('\nfunction bindDesktopBridgeEvents()', start);
assert(start >= 0 && end > start);
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function scenario(failedLoad = false) {
  const loading = deferred(), rendering = deferred(), button = { textContent: '刷新', disabled: false }, events = [], errors = [];
  const context = { applicationRenderSequence: 10, state: { currentUser: { id: 1, username: 'admin' }, activeModuleId: 'orderMoney', data: { users: [{ id: 1, username: 'admin' }] } },
    $: () => button, window: { setTimeout() {} }, closeModal() {}, currentModule: () => ({ id: 'orderMoney' }),
    currentUserIsUsableInData: () => true, beginPageTransition: id => events.push(['busy', id]), abortPageTransition: () => events.push(['abort']),
    console: { error(error) { errors.push(error.message); } }, showToast(message) { events.push(['toast', message]); },
    load: () => { events.push(['load']); return loading.promise; }, render: () => { context.applicationRenderSequence++; events.push(['render']); return rendering.promise; } };
  vm.createContext(context); vm.runInContext(source.slice(start, end), context);
  let settled = false; const refresh = context.refreshAppData().then(() => { settled = true; });
  assert.equal(button.disabled, true);
  assert(context.applicationRenderSequence > 10, 'Refresh must retire old renders before replacing their data context');
  assert.deepEqual(events[0], ['busy', 'orderMoney'], 'The old table must become busy before asynchronous bootstrap loading');
  if (failedLoad) {
    loading.reject(new Error('Bootstrap failed')); await refresh;
    assert.equal(button.disabled, false); assert.equal(button.textContent, '刷新');
    assert(events.some(row => row[0] === 'abort')); assert.deepEqual(errors, ['Bootstrap failed']); return;
  }
  loading.resolve(); await tick();
  assert(events.some(row => row[0] === 'render'));
  assert.equal(settled, false, 'Refresh cannot finish when bootstrap is ready but paged rows are still pending');
  assert.equal(button.disabled, true); assert.equal(button.textContent, '刷新中');
  rendering.resolve(); await refresh;
  assert.equal(button.disabled, false); assert.equal(button.textContent, '已刷新'); assert.deepEqual(errors, []);
}
(async () => { await scenario(); await scenario(true); console.log('RENDERER_REFRESH_LIFECYCLE_PASS'); })()
  .catch(error => { console.error(error.stack); process.exitCode = 1; });
