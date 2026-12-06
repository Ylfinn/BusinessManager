'use strict';

// Executes the production renderer and the two production main-process handlers.
// DOM event queues, credentials, leases, backups, and final database writes are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
async function flush() { for (let i = 0; i < 20; i += 1) await Promise.resolve(); }

function mainSegments(source) {
  const text = source.replace(/\r\n/g, '\n');
  function take(startMarker, endMarker) {
    const start = text.indexOf(startMarker);
    assert(start >= 0, `Missing production main handler: ${startMarker}`);
    const end = text.indexOf(endMarker, start) + endMarker.length;
    assert(end >= start + startMarker.length, 'Missing production main handler end');
    return text.slice(start, end);
  }
  return {
    origin: take('  const handleMaintenance = (channel, callback) => {', '\n  };'),
    confirm: take('  handleMaintenance("maintenance:confirm", async (_event, value = {}) => {', '\n  });')
  };
}

class FixtureNode {
  constructor(tag, id, queue) {
    Object.assign(this, { tag, id, queue, children: [], listeners: new Map(), hidden: false,
      disabled: false, value: '', open: false, className: '', _text: '', fields: {} });
    this.elements = { password: { value: 'fixture-password' } };
  }
  set innerHTML(value) { this.html = value; this.children = []; }
  get innerHTML() { return this.html || ''; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  addEventListener(type, callback) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(callback); this.listeners.set(type, listeners);
  }
  showModal() { this.open = true; }
  close() {
    if (!this.open) return;
    this.open = false;
    // HTMLDialogElement.close removes `open` now and queues its close event later.
    this.queue.push(() => { for (const callback of this.listeners.get('close') || []) callback(); });
  }
}

function lineRow(id) {
  return { id, returnNo: `RT-${id}`, sourceOrderNo: `SO-${id}`, customer: `Fixture customer ${id}`,
    items: [{ goodsId: 1, itemName: '同一商品', size: 'S', color: 'BLACK', associationStatus: 'pending-confirmation' }] };
}
function customerRow(id, issueType = 'return') {
  return { ...lineRow(id), salesRep: 'Fixture rep', commissionMigrationCustomerPending: true,
    commissionMigrationIssueType: issueType, commissionMigrationIssueId: id + 1000 };
}

async function fixture(source, segments, options = {}) {
  const rows = options.rows || [lineRow(101), lineRow(102)];
  const queue = [], nodes = new Map(), handlers = new Map();
  const pending = { order: [], customers: [], bootstrap: [], refresh: [], login: [], logout: [], mutation: [] };
  const calls = [], confirmationRequests = [], loginRequests = [];
  const document = { title: '数据维护', getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, new FixtureNode('div', id, queue));
    return nodes.get(id);
  }, createElement: tag => new FixtureNode(tag, '', queue) };
  const frame = { url: 'file:///independent-fixture/maintenance.html' }, contents = { mainFrame: frame };
  const backend = { authenticated: options.authenticated !== false, revision: 7, session: 1,
    username: 'fixture-admin', repairProof: { token: 'P-7', revision: 7, rows }, startupError: '',
    maintenanceWindow: { webContents: contents }, maintenanceUrl: frame.url,
    getSqliteStorePath: () => path.join(root, 'scripts', 'fixtures', 'offline-maintenance.sqlite'),
    ipcMain: { removeHandler() {}, handle: (name, callback) => handlers.set(name, callback) },
    createAutomaticDatabaseBackup: async () => ({ path: 'fixture-backup' }),
    mutateActionInDatabase: async (action, payload) => {
      calls.push({ action, payload });
      if (!backend.deferMutation) return { saved: true };
      const gate = deferred(); pending.mutation.push(gate); return gate.promise;
    },
    require(name) {
      if (name === './store/database-maintenance-lease') return { acquireDatabaseLease: () => ({ close() {} }) };
      if (name === './store/maintenance-authority') return { withMaintenanceAuthority: async (_file, _lease, callback, guard) => { guard(); return callback(); } };
      throw new Error(`Unexpected production dependency: ${name}`);
    }
  };
  backend.maintenanceAuth = { capture() {
    if (!backend.authenticated) throw new Error('Fixture maintenance login expired');
    const revision = backend.revision, session = backend.session;
    return { user: { id: 1, username: backend.username, revision, generation: `fixture-${session}` }, assert() {
      if (!backend.authenticated || backend.revision !== revision || backend.session !== session) throw new Error('Fixture maintenance context expired');
    } };
  } };
  vm.createContext(backend); vm.runInContext(segments.origin + '\n' + segments.confirm, backend);
  function status(overrides = {}) {
    return { appVersion: `fixture-${backend.revision}`, companyName: '已配置公司',
      authentication: { authenticated: backend.authenticated, username: backend.authenticated ? backend.username : '' },
      source: { schemaVersion: 19, quickCheck: 'ok', sourceDataFormat: 'sqlite' },
      pending: { rows, total: rows.length }, nextAction: 'manual-repair-required',
      confirmationProof: backend.repairProof?.token || null, ...overrides };
  }
  function response(kind, value) {
    if (options[`auto${kind[0].toUpperCase()}${kind.slice(1)}`] !== false) return Promise.resolve(value);
    const gate = deferred(); pending[kind].push(gate); return gate.promise;
  }
  const api = {
    bootstrap: () => response('bootstrap', status()), refresh: () => response('refresh', status()),
    login(credentials) { loginRequests.push(credentials); backend.authenticated = true; backend.session += 1; return response('login', status()); },
    logout() { backend.authenticated = false; backend.session += 1; backend.repairProof = null; return response('logout', undefined); },
    order(value) { const gate = deferred(); pending.order.push({ ...gate, value }); return gate.promise; },
    customers(value) { const gate = deferred(); pending.customers.push({ ...gate, value }); return gate.promise; },
    confirm(value) { confirmationRequests.push(value); return handlers.get('maintenance:confirm')({ sender: contents, senderFrame: frame }, value); },
    showData() {}, exportReport: async () => ({ canceled: true }), exportRecovery: async () => ({ canceled: true }), continueUpdate: async () => {}
  };
  const context = { document, window: { maintenanceAPI: api }, FormData: class {
    constructor(form) { this.form = form; } get(key) { return this.form.fields[key] || `fixture-${key}`; }
  } };
  vm.createContext(context); vm.runInContext(source, context); await flush();
  const node = id => document.getElementById(id);
  const start = id => {
    const row = rows.find(value => value.id === id);
    const article = node('pending').children.find(value => value.children[0]?.textContent.includes(row.returnNo));
    assert(article, `Missing rendered repair row ${id}`);
    return article.children[1].onclick();
  };
  function resolveDetail(id) {
    const item = pending.order.find(value => value.value.orderNo === `SO-${id}` && !value.resolved);
    assert(item, `Missing order detail request ${id}`);
    item.resolved = true;
    item.resolve({ row: { orderNo: `SO-${id}`, items: [{ goodsId: 1, lineId: `LINE-${id}`, itemName: '同一商品', size: 'S', color: 'BLACK', quantity: 1 }] } });
  }
  function resolveCustomer(id) {
    const row = rows.find(value => value.id === id), item = pending.customers.find(value => value.value.name === row.customer && !value.resolved);
    assert(item, `Missing customer request ${id}`);
    item.resolved = true;
    item.resolve({ rows: [{ id: id + 2000, name: row.customer, salesRep: row.salesRep, phone: 'fixture-phone' },
      { id: 9999, name: row.customer, salesRep: 'different rep' }] });
  }
  const select = () => node('dialog-body').children[0]?.children[0];
  const choose = () => { const input = select(); assert(input?.children.length, 'Missing repair selection'); input.value = input.children[0].value; };
  const confirm = () => node('dialog-confirm').onclick({ preventDefault() {} });
  const login = () => node('maintenance-login').onsubmit({ preventDefault() {}, currentTarget: node('maintenance-login') });
  const closeEvents = () => { while (queue.length) queue.shift()(); };
  return { node, backend, rows, status, calls, confirmationRequests, loginRequests, pending, document, queue,
    start, resolveDetail, resolveCustomer, select, choose, confirm, login, closeEvents,
    confirmWithEvent: (value, event = { sender: contents, senderFrame: frame }) => handlers.get('maintenance:confirm')(event, value),
    refresh: () => node('refresh').onclick(), logout: () => node('maintenance-logout').onclick() };
}

async function runMaintenanceLifecycle(options = {}) {
  const sourceFile = path.resolve(options.sourceFile || path.join(root, 'src', 'maintenance.js'));
  const mainFile = path.resolve(options.mainFile || path.join(root, 'src', 'main.js'));
  const htmlFile = path.resolve(options.htmlFile || path.join(root, 'src', 'maintenance.html'));
  const source = options.source ?? fs.readFileSync(sourceFile, 'utf8');
  const mainSource = options.mainSource ?? fs.readFileSync(mainFile, 'utf8');
  const html = options.html ?? fs.readFileSync(htmlFile, 'utf8');
  const segments = options.segments || mainSegments(mainSource);
  const cases = [];
  async function test(name, callback) {
    const record = { name, passed: false }; cases.push(record);
    let timer;
    try {
      await Promise.race([callback(record), new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Fixture case did not settle within 1000ms')), 1000);
      })]);
      record.passed = true;
    } catch (error) { record.error = error.message; }
    finally { clearTimeout(timer); }
  }
  const create = values => fixture(source, segments, values);
  await test('latest line lookup owns the displayed and submitted return', async record => {
    const h = await create(), first = h.start(101), latest = h.start(102);
    h.resolveDetail(102); await latest; h.resolveDetail(101); await first;
    record.displayedLine = h.select()?.children[0]?.value; h.choose(); await h.confirm();
    record.submittedReturnId = h.calls[0]?.payload.confirmations?.[0]?.returnId;
    record.mainMutationCalls = h.calls.length;
    assert.equal(record.displayedLine, 'LINE-102'); assert.equal(record.submittedReturnId, 102); assert.equal(h.calls.length, 1);
  });
  await test('latest customer lookup owns the payment identity action', async record => {
    const h = await create({ rows: [customerRow(201), customerRow(202, 'payment')] });
    const first = h.start(201), latest = h.start(202);
    h.resolveCustomer(202); await latest; h.resolveCustomer(201); await first;
    record.displayedCustomerId = h.select()?.children[0]?.value; h.choose(); await h.confirm();
    record.action = h.calls[0]?.action; record.issueId = h.calls[0]?.payload.issueId;
    assert.equal(record.displayedCustomerId, '2202'); assert.equal(record.action, 'desktop-commission-migration-identity-confirm'); assert.equal(record.issueId, 1202);
  });
  for (const kind of ['line', 'customer']) await test(`logout retires the pending ${kind} lookup before it resolves`, async record => {
    const id = kind === 'line' ? 101 : 201, h = await create({ rows: kind === 'line' ? [lineRow(id)] : [customerRow(id)] });
    const pending = h.start(id); await h.logout();
    kind === 'line' ? h.resolveDetail(id) : h.resolveCustomer(id); await pending;
    record.staleDialogVisible = h.node('repair-dialog').open;
    if (h.node('repair-dialog').open) h.choose(); await h.confirm();
    record.confirmationRequests = h.confirmationRequests.length; record.mainMutationCalls = h.calls.length;
    assert.equal(record.staleDialogVisible, false); assert.equal(record.confirmationRequests, 0); assert.equal(record.mainMutationCalls, 0);
  });
  await test('refresh retires the displayed proof and cannot adopt a newer proof', async record => {
    const h = await create({ autoRefresh: false }), pending = h.start(102); h.resolveDetail(102); await pending; h.choose();
    const refresh = h.refresh(); record.closedAtRefreshStart = !h.node('repair-dialog').open;
    h.backend.revision = 8; h.backend.repairProof = { token: 'P-8', revision: 8, rows: h.rows };
    h.pending.refresh[0].resolve(h.status()); await refresh;
    const staleConfirm = h.confirm(); await flush();
    if (h.pending.refresh[1]) h.pending.refresh[1].resolve(h.status());
    await staleConfirm;
    record.confirmationProof = h.confirmationRequests[0]?.confirmationProof || null; record.mainMutationCalls = h.calls.length;
    assert.equal(record.closedAtRefreshStart, true); assert.equal(record.mainMutationCalls, 0); assert.equal(record.confirmationProof, null);
    const replacement = h.start(102); h.resolveDetail(102); await replacement; h.choose();
    const confirming = h.confirm(); await flush(); h.pending.refresh[1].resolve(h.status()); await confirming;
    assert.equal(h.confirmationRequests[0].confirmationProof, 'P-8'); assert.equal(h.calls[0].payload.expectedLedgerRevision, 8);
  });
  await test('queued close of A cannot cancel pending B', async record => {
    const h = await create(), first = h.start(101); h.resolveDetail(101); await first;
    h.node('repair-dialog').close(); const latest = h.start(102); h.closeEvents(); h.resolveDetail(102); await latest;
    record.dialogVisible = h.node('repair-dialog').open; h.choose(); await h.confirm();
    record.submittedReturnId = h.calls[0]?.payload.confirmations?.[0]?.returnId;
    assert.equal(record.dialogVisible, true); assert.equal(record.submittedReturnId, 102);
  });
  await test('queued close of A cannot clear newly displayed B', async record => {
    const h = await create(), first = h.start(101); h.resolveDetail(101); await first;
    h.node('repair-dialog').close(); const latest = h.start(102); h.resolveDetail(102); await latest; h.closeEvents();
    h.choose(); await h.confirm(); record.submittedReturnId = h.calls[0]?.payload.confirmations?.[0]?.returnId;
    assert.equal(record.submittedReturnId, 102);
  });
  await test('user close retires a displayed repair', async record => {
    const h = await create(), pending = h.start(101); h.resolveDetail(101); await pending; h.choose();
    h.node('repair-dialog').close(); h.closeEvents(); await h.confirm();
    record.confirmationRequests = h.confirmationRequests.length; assert.equal(record.confirmationRequests, 0);
  });
  await test('duplicate confirmation sends one request while its result is pending', async record => {
    const h = await create(), pending = h.start(101); h.resolveDetail(101); await pending; h.choose(); h.backend.deferMutation = true;
    const first = h.confirm(), second = h.confirm(); await flush();
    record.confirmationRequests = h.confirmationRequests.length; record.mainMutationCalls = h.calls.length;
    for (const gate of h.pending.mutation) gate.resolve({ saved: true }); await Promise.all([first, second]);
    assert.equal(record.confirmationRequests, 1); assert.equal(record.mainMutationCalls, 1);
  });
  await test('late confirmation success cannot close a newer repair', async record => {
    const h = await create(), first = h.start(101); h.resolveDetail(101); await first; h.choose(); h.backend.deferMutation = true;
    const confirming = h.confirm(); await flush(); const latest = h.start(102); h.resolveDetail(102); await latest;
    h.pending.mutation[0].resolve({ saved: true }); await confirming;
    record.newDialogVisible = h.node('repair-dialog').open; record.displayedLine = h.select()?.children[0]?.value;
    assert.equal(record.newDialogVisible, true); assert.equal(record.displayedLine, 'LINE-102');
  });
  await test('late confirmation failure cannot replace a newer repair notice', async record => {
    const h = await create(), first = h.start(101); h.resolveDetail(101); await first; h.choose(); h.backend.deferMutation = true;
    const confirming = h.confirm(); await flush(); const latest = h.start(102); h.resolveDetail(102); await latest;
    const notice = h.node('notice').textContent; h.pending.mutation[0].reject(new Error('fixture-old-repair-failure')); await confirming;
    record.noticeChanged = h.node('notice').textContent !== notice; assert.equal(record.noticeChanged, false);
    assert.equal(h.node('repair-dialog').open, true);
  });
  await test('later refresh response wins over an older response', async record => {
    const h = await create({ autoRefresh: false }), first = h.refresh(), latest = h.refresh();
    h.pending.refresh[1].resolve(h.status({ appVersion: 'latest-response' })); await latest;
    h.pending.refresh[0].resolve(h.status({ appVersion: 'old-response' })); await first;
    record.displayedVersion = h.node('version').textContent; assert.equal(record.displayedVersion, 'vlatest-response');
  });
  await test('late bootstrap response cannot replace a completed login', async record => {
    const h = await create({ authenticated: false, autoBootstrap: false }); await h.login();
    h.pending.bootstrap[0].resolve(h.status({ authentication: { authenticated: false }, appVersion: 'stale-bootstrap' })); await flush();
    record.loginVisible = !h.node('maintenance-login').hidden; assert.equal(record.loginVisible, false);
    assert.equal(h.loginRequests.length, 1);
  });
  await test('late login response cannot reopen a logged-out session', async record => {
    const h = await create({ authenticated: false, autoLogin: false }), login = h.login(); await h.logout();
    h.pending.login[0].resolve(h.status({ authentication: { authenticated: true, username: 'stale-admin' } })); await login;
    record.loginVisible = !h.node('maintenance-login').hidden; assert.equal(record.loginVisible, true);
  });
  await test('new login retires detail work from the previous session', async record => {
    const h = await create(), pending = h.start(101); await h.login(); h.resolveDetail(101); await pending;
    record.staleDialogVisible = h.node('repair-dialog').open; assert.equal(record.staleDialogVisible, false);
  });
  await test('configured company name and generic fallback become the document title', async record => {
    const h = await create(); record.configuredTitle = h.document.title; assert.equal(record.configuredTitle, '已配置公司 数据维护');
    const fallback = await create({ autoBootstrap: false }); fallback.pending.bootstrap[0].resolve(fallback.status({ companyName: '' })); await flush();
    record.fallbackTitle = fallback.document.title; assert.equal(record.fallbackTitle, '数据维护');
  });
  await test('boot HTML title is generic before company status arrives', async record => {
    record.bootTitle = html.match(/<title>([^]*?)<\/title>/)?.[1]; assert.equal(record.bootTitle, '数据维护');
  });
  await test('trusted confirmation origin and current proof still reject invalid input', async record => {
    const h = await create(), value = { kind: 'return-lines', returnId: 101, returnNo: 'RT-101', confirmed: true,
      confirmationProof: 'P-7', items: [{ itemIndex: 0, sourceOrderLineId: 'LINE-101' }] };
    await assert.rejects(h.confirmWithEvent(value, { sender: {}, senderFrame: { url: h.backend.maintenanceUrl } }), /来源无效/);
    await assert.rejects(h.confirmWithEvent({ ...value, confirmationProof: 'stale-proof' }), /失效/);
    await assert.rejects(h.confirmWithEvent({ ...value, confirmed: false }), /失效/);
    h.backend.revision = 8;
    await assert.rejects(h.confirmWithEvent(value), /失效/);
    record.mainMutationCalls = h.calls.length; assert.equal(record.mainMutationCalls, 0);
  });
  return { kind: 'portable-maintenance-ui-lifecycle-regression', completedAt: new Date().toISOString(),
    passed: cases.every(value => value.passed), cases, sourceSha256: sha256(source), htmlSha256: sha256(html),
    mainSha256: options.segments ? null : sha256(mainSource), handlerSource: options.segments ? 'provided-targeted-snapshots' : 'current-main-extraction',
    handlerSha256: { origin: sha256(segments.origin), confirm: sha256(segments.confirm) },
    limitations: ['Fixture DOM queue; native browser verification remains separate.', 'Authentication, leases, backups and final database mutation are recording fixtures.',
      'Only maintenance renderer lifecycle and two main handler segments are exercised; no whole-main review or overall acceptance is claimed.'],
    guiOpened: false, realCredentialsUsed: false, actualDatabaseMutated: false, productionEdited: false, acceptanceComplete: false };
}

module.exports = { runMaintenanceLifecycle, mainSegments, fixture, lineRow, customerRow };
if (require.main === module) {
  const value = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  runMaintenanceLifecycle({ sourceFile: value('source'), mainFile: value('main-source'), htmlFile: value('html-source') }).then(result => {
    const report = value('report');
    if (report) { const output = path.resolve(report); fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' }); }
    console.log(JSON.stringify({ kind: result.kind, passed: result.passed, cases: result.cases.length, failed: result.cases.filter(item => !item.passed), sourceSha256: result.sourceSha256 }));
    if (!result.passed) process.exitCode = 1;
  }).catch(error => { console.error(error.stack); process.exitCode = 1; });
}
