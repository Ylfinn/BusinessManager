'use strict';
// Offline integration probe: execute the whole retained production app.js and
// its registered click/submit/await callbacks against a controlled DOM adapter.
// The default subject is cloud/admin/app.js under the project working directory.
// --source is reserved for read-only review or an old-source negative control.
// No browser is launched; fetch has no network implementation or real account.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const workspace = path.resolve(process.cwd());
const args = process.argv.slice(2), sourceArgument = args.indexOf('--source');
if (sourceArgument >= 0 && !args[sourceArgument + 1]) throw new Error('--source requires a path');
const sourcePath = sourceArgument >= 0 ? path.resolve(args[sourceArgument + 1]) : path.join(workspace, 'cloud/admin/app.js');
const baselineBytes = fs.readFileSync(sourcePath);
const baseline = baselineBytes.toString('utf8');
assert(Buffer.from(baseline, 'utf8').equals(baselineBytes), 'The subject source must preserve UTF-8 exactly');

class Element {
  constructor(tag = 'div', document = null) {
    this.tagName = tag.toUpperCase(); this.document = document;
    this.children = []; this.parentNode = null; this.dataset = {}; this.listeners = new Map(); this.virtual = new Map();
    this.className = ''; this.hidden = false; this.disabled = false; this.textContent = ''; this.values = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  set innerHTML(value) { this.html = String(value); this.virtual = new Map(); }
  get innerHTML() { return this.html || ''; }
  get firstChild() { return this.children[0] || null; }
  get isConnected() { let node = this; while (node) { if (node === this.document?.body) return true; node = node.parentNode; } return false; }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parentNode = this; this.children.push(node); if (this.id === 'layerRoot') this.document.timeline.push({ action: 'append', title: node.innerHTML.match(/<h2[^>]*>([^<]*)<\/h2>/)?.[1] || '' }); } }
  replaceChildren(...nodes) { if (this.id === 'layerRoot') this.document.timeline.push({ action: 'replaceChildren', previousTitles: this.children.map(node => node.innerHTML.match(/<h2[^>]*>([^<]*)<\/h2>/)?.[1] || '') }); for (const node of this.children) node.parentNode = null; this.children = []; this.append(...nodes); }
  remove() { if (!this.parentNode) return; const parent = this.parentNode; parent.children = parent.children.filter(node => node !== this); this.parentNode = null; }
  addEventListener(type, listener) { const list = this.listeners.get(type) || []; list.push(listener); this.listeners.set(type, list); }
  async dispatch(type, target = this) { for (const listener of this.listeners.get(type) || []) await listener({ target, currentTarget: this, preventDefault() {} }); }
  querySelector(selector) {
    if (selector === '#layerForm') {
      if (!this.innerHTML.includes('id="layerForm"')) return null;
      if (!this.virtual.has(selector)) { const form = new Element('form', this.document); form.id = 'layerForm'; form.parentNode = this; this.virtual.set(selector, form); }
      return this.virtual.get(selector);
    }
    if (selector === '[type="submit"]') { if (!this.virtual.has(selector)) { const submit = new Element('button', this.document); submit.parentNode = this; this.virtual.set(selector, submit); } return this.virtual.get(selector); }
    if (selector.includes('input:not(')) return null;
    return null;
  }
  querySelectorAll(selector) {
    if (selector === '[data-layer-close]' && this.innerHTML.includes('data-layer-close')) {
      if (!this.virtual.has(selector)) { const close = new Element('button', this.document); close.parentNode = this; this.virtual.set(selector, [close]); }
      return this.virtual.get(selector);
    }
    return [];
  }
  closest(selector) { let node = this; while (node) { if (selector === '[data-action]' && node.dataset.action) return node; if (selector === '.drawer-scrim' && node.className === 'drawer-scrim') return node; node = node.parentNode; } return null; }
  setAttribute() {}
  focus() {}
}

function createHarness(source, mode = 'success') {
  const document = { timeline: [], listeners: new Map() };
  document.body = new Element('body', document);
  const ids = ['content', 'layerRoot', 'toastRegion', 'sidebar', 'sidebarScrim', 'pageTitle', 'pageSubtitle', 'serviceDot', 'serviceStatus', 'sellerEmail', 'environmentDot', 'environmentLabel', 'menuButton', 'refreshButton'];
  const elements = Object.fromEntries(ids.map(id => { const element = new Element('div', document); element.id = id; document.body.append(element); return [id, element]; }));
  document.getElementById = id => elements[id];
  document.createElement = tag => new Element(tag, document);
  document.querySelectorAll = () => [];
  document.querySelector = () => null;
  document.addEventListener = (type, listener) => { const listeners = document.listeners.get(type) || []; listeners.push(listener); document.listeners.set(type, listeners); };
  const requests = [];
  const account = { id: 'offline-account', username: 'Offline customer', status: 'active', version: 1, features: [] };
  const reset = { ok: true, account: { id: account.id, username: account.username }, temporaryPassword: 'SYNTHETIC-PASSWORD', recoveryCode: 'SYNTHETIC-RECOVERY', expiresAt: '2099-01-01T00:00:00.000Z' };
  const window = { BUSINESS_MANAGER_CLOUD_API: '', addEventListener() {}, removeEventListener() {} };
  const marker = '  const initialView = location.hash.replace(/^#\\//, "");';
  assert.equal(source.split(marker).length, 2, 'Only the final startup is bypassed');
  const instrumented = source.replace(marker, '  window.__review = { openLayer, promptReason, openAccountDetail }; return;\n' + marker);
  const context = {
    window, document, location: { origin: 'https://offline.invalid', hash: '' }, history: {},
    Headers, Response, FormData: class { constructor(form) { this.values = form.values; } get(name) { return this.values[name] ?? ''; } getAll() { return []; } },
    URL, Blob, crypto: crypto.webcrypto, navigator: { clipboard: { writeText: async () => {} } },
    MutationObserver: class { observe() {} }, CSS: { escape: value => value },
    queueMicrotask: callback => callback(), setTimeout: () => 1, clearTimeout() {}, btoa,
    fetch: async (url, options = {}) => {
      requests.push({ url: String(url), method: options.method || 'GET', json: options.body ? JSON.parse(options.body) : null });
      if (String(url).endsWith('/credentials/reset')) {
        if (mode === 'failure') throw new Error('Controlled offline transport failure');
        return new Response(JSON.stringify(reset), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      assert.equal(String(url), '/v1/seller/accounts/offline-account', 'No unexpected request is permitted');
      return new Response(JSON.stringify({ ok: true, account, devices: [], redemptions: [], backup: {} }), { headers: { 'content-type': 'application/json' } });
    }
  };
  vm.runInNewContext(instrumented, context, { filename: sourcePath });
  return { document, elements, requests, review: window.__review, reset, fixtureSha256: hash(JSON.stringify({ account, reset })) };
}

async function openResetPrompt(harness) {
  await harness.review.openAccountDetail('offline-account');
  const drawer = harness.elements.layerRoot.firstChild;
  const action = new Element('button', harness.document); action.dataset = { action: 'credential-reset', id: 'offline-account' }; action.parentNode = drawer;
  await harness.elements.layerRoot.dispatch('click', action);
  const prompt = harness.elements.layerRoot.firstChild;
  assert(prompt.innerHTML.includes('重置客户登录凭据'));
  return { prompt, form: prompt.querySelector('#layerForm'), cancel: prompt.querySelectorAll('[data-layer-close]')[0] };
}

async function runCases(source, label) {
  const cases = [];
  {
    const harness = createHarness(source), { form, cancel } = await openResetPrompt(harness);
    form.values.reason = 'Controlled reset fixture'; await form.dispatch('submit');
    const result = harness.elements.layerRoot.firstChild;
    const visible = Boolean(result?.innerHTML.includes(harness.reset.temporaryPassword) && result.innerHTML.includes(harness.reset.recoveryCode));
    const title = result?.innerHTML.match(/<h2[^>]*>([^<]*)<\/h2>/)?.[1] || null;
    cases.push({ name: 'reset-success-result-remains', passed: visible, resetRequests: harness.requests.filter(row => row.method === 'POST').length, title, timeline: harness.document.timeline });
    if (visible) { await cancel.dispatch('click'); cases.push({ name: 'retired-prompt-cancel-preserves-result', passed: harness.elements.layerRoot.firstChild === result }); }
    else cases.push({ name: 'retired-prompt-cancel-preserves-result', passed: false, note: 'The current source already removed the result before this old callback could be tested.' });
  }
  for (const [mode, reason] of [['success', ' x '], ['failure', 'Controlled reset fixture']]) {
    const harness = createHarness(source, mode), { prompt, form } = await openResetPrompt(harness);
    form.values.reason = reason; await form.dispatch('submit');
    cases.push({ name: mode === 'failure' ? 'reset-request-failure-keeps-prompt' : 'short-reason-keeps-prompt-without-request', passed: harness.elements.layerRoot.firstChild === prompt && !form.querySelector('[type="submit"]').disabled && (mode === 'failure' || harness.requests.every(row => row.method !== 'POST')), resetRequests: harness.requests.filter(row => row.method === 'POST').length, toastCount: harness.elements.toastRegion.children.length });
  }
  {
    const harness = createHarness(source); let called = 0;
    harness.review.promptReason({ title: 'Ordinary confirmation', description: '', onConfirm: async () => { called += 1; } });
    const form = harness.elements.layerRoot.firstChild.querySelector('#layerForm'); form.values.reason = 'Controlled ordinary fixture'; await form.dispatch('submit');
    cases.push({ name: 'ordinary-confirmation-closes-owned-layer', passed: called === 1 && harness.elements.layerRoot.children.length === 0 });
  }
  {
    const harness = createHarness(source); let oldClosed = 0;
    const old = harness.review.openLayer({ title: 'Old layer', body: '', onClose: () => { oldClosed += 1; } });
    const next = harness.review.openLayer({ title: 'Next layer', body: '' });
    old.close();
    cases.push({ name: 'old-layer-close-preserves-new-layer', passed: harness.elements.layerRoot.firstChild === next.scrim && oldClosed === 0, oldOnCloseCalls: oldClosed });
  }
  {
    const harness = createHarness(source), { cancel } = await openResetPrompt(harness);
    await cancel.dispatch('click');
    cases.push({ name: 'original-prompt-cancel-closes-without-request', passed: harness.elements.layerRoot.children.length === 0 && harness.requests.every(row => row.method !== 'POST') });
  }
  return { label, sha256: hash(Buffer.from(source)), passed: cases.filter(row => row.passed).length, total: cases.length, cases };
}

let watchdog;
Promise.race([
  (async () => {
    const before = hash(fs.readFileSync(sourcePath));
    const regression = await runCases(baseline, 'actual-source-layer-ownership-regression');
    const fixture = createHarness(baseline);
    const result = {
      kind: 'independent-cloud-admin-layer-owner-regression', generatedAt: new Date().toISOString(),
      subject: path.relative(workspace, sourcePath).replaceAll('\\', '/'), sourcePath,
      total: regression.total, passed: regression.passed, cases: regression.cases,
      sourceHashes: { before, loaded: hash(baselineBytes), after: hash(fs.readFileSync(sourcePath)) },
      testScriptSha256: hash(fs.readFileSync(__filename)),
      fixtureDependencies: [{ kind: 'embedded-controlled-dom-and-http-fixtures', file: __filename, sha256: hash(fs.readFileSync(__filename)) }],
      fixtureSha256: fixture.fixtureSha256, watchdogMs: 10000,
      networkRequestsPerformed: false, realAccountDataRead: false, guiExecuted: false,
      releaseApproval: false, acceptanceEvidence: false,
      limitations: 'Complete subject app script and real registered click/submit/await callbacks; DOM and HTTP are controlled offline adapters, with no browser rendering, Cloudflare Access, D1 or real credentials.'
    };
    console.log(JSON.stringify(result, null, 2));
    assert.equal(result.sourceHashes.before, result.sourceHashes.loaded, 'The loaded source must match the pre-run source');
    assert.equal(result.sourceHashes.after, result.sourceHashes.loaded, 'The subject source changed during the test');
    assert.equal(result.passed, result.total, 'Every layer-owner regression must pass');
  })(),
  new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error('Cloud admin layer-owner test exceeded its 10-second watchdog')), 10000); })
]).catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => clearTimeout(watchdog));
