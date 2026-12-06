"use strict";
const fs = require('node:fs'), path = require('node:path'), https = require('node:https'), vm = require('node:vm');
const crypto = require('node:crypto'), assert = require('node:assert/strict');
const { createMobileServer } = require('../src/mobile-server');
const mobile = require('../src/shared/mobile-order');
const { uniqueTestDir, removeDir } = require('./test-paths');
const root = uniqueTestDir('process-session-race');
const checks = [];
function request(port, route, { method = 'GET', body, headers = {} } = {}) {
  const buffer = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port, path: route, method, rejectUnauthorized: false, agent: false,
      headers: { ...headers, ...(buffer ? { 'Content-Type': 'application/json', 'Content-Length': buffer.length } : {}) } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })); res.on('error', reject);
    });
    req.setTimeout(10000, () => req.destroy(new Error('Loopback test timeout'))); req.on('error', reject); req.end(buffer);
  });
}
async function fixture(thin = false, hooks = {}) {
  let state = structuredClone(require('../src/shared/seed-data'));
  mobile.applyMobileDefaults(state);
  state.settings = { ...state.settings, initialAdminSetupRequired: false, mobileLedgerIdentity: 'session-test-ledger', amountFormatVersion: 1 };
  state.customers = [{ ...state.customers[0], id: 901, name: 'Session customer', mobileEnabled: true, mobilePasswordHash: mobile.hashPassword('123456') }];
  state.roles = [{ id: 903, name: 'Session role', code: 'session-role', scope: 'sales', dataScopeSalesReps: ['A'], permissions: ['mobileOrder', 'orderManage'] }];
  state.users = [{ id: 902, username: 'session-user', roleId: 903, status: '启用', password: mobile.hashPassword('123456') }];
  const source = () => thin ? { ...state, customers: [], salesReps: [], orders: [], returns: [] } : state;
  let hold = null, entered = null, release = null;
  const providerCalls = [];
  const trustedQueries = [];
  const queryList = async () => {
    if (hold) { const started = entered; const wait = hold; hold = null; started(); await wait; }
    return { rows: [{ id: 1, orderNo: 'SESSION-PRIVATE', customer: 'Session customer', items: [] }], total: 1, page: 1, pageSize: 30, pageCount: 1 };
  };
  const queryDetail = async () => ({ row: { id: 1, orderNo: 'SESSION-PRIVATE', customerId: 901, customer: 'Session customer', items: [] } });
  const server = createMobileServer({ getState: source, listenHost: '127.0.0.1', listenPort: 0, installationId: 'process-session-fixture', securityRoot: path.join(root, 'security'),
    ...(thin ? { getAuthenticationState: async subject => {
      providerCalls.push(subject);
      const rows = state.customers.filter(row => subject.actorId ? row.id === subject.actorId : row.name === subject.account);
      assert(rows.length <= 1);
      return { ...source(), customers: rows };
    }, queryLoginAccounts: async ({ query }) => query ? state.customers.filter(row => row.name.toLowerCase().includes(query.toLowerCase())).map(row => row.name) : [] } : {}),
    queryDatabaseList: queryList, queryDatabaseDetail: queryDetail, mutateState: hooks.mutateState,
    ...(thin ? { onQuery: (kind, options, context) => { trustedQueries.push(context); return (kind === 'list' ? queryList : queryDetail)(options); } } : {}) });
  const { port } = await server.start(), identity = server.identity();
  const binding = { 'X-Mobile-Receiver-Id': identity.receiverId, 'X-Mobile-Ledger-Id': identity.ledgerIdentity };
  const loginBody = () => ({ ...identity, loginType: 'customer', account: 'Session customer', password: '123456', clientVersion: 4 });
  return { server, port, identity, binding, providerCalls, trustedQueries, get state() { return state; }, replaceState(value) { state = value; }, loginBody,
    login: () => request(port, '/mobile/auth/login', { method: 'POST', headers: binding, body: loginBody() }),
    pauseQuery() { const ready = new Promise(resolve => { entered = resolve; }); hold = new Promise(resolve => { release = resolve; }); return { ready, release: () => release() }; } };
}
async function mobileQueries() {
  for (const thin of [false, true]) {
    const f = await fixture(thin);
    try {
      const login = await f.login(); assert.equal(login.status, 200, JSON.stringify(login.body));
      const headers = { ...f.binding, Authorization: 'Bearer ' + login.body.token };
      const suggested = await request(f.port, '/mobile/auth/accounts?type=customer&q=S', { headers: f.binding });
      assert.deepEqual(suggested.body.accounts, ['Session customer'], 'One-character account suggestions remain available');
      const pause = f.pauseQuery(), pending = request(f.port, '/mobile/orders', { headers });
      await pause.ready;
      assert.equal((await request(f.port, '/mobile/catalog', { headers })).status, 200);
      pause.release(); assert.equal((await pending).status, 200, 'Concurrent valid requests may refresh the same session record');
      const detail = await request(f.port, '/mobile/orders/SESSION-PRIVATE', { headers });
      assert.equal(detail.status, 200); assert.equal(detail.body.order.orderNo, 'SESSION-PRIVATE');
      const revokedPause = f.pauseQuery(), revoked = request(f.port, '/mobile/orders', { headers });
      await revokedPause.ready;
      let synchronouslyAborted = false;
      if (thin) {
        const first = f.trustedQueries[0], last = f.trustedQueries.at(-1);
        assert.equal(last.authority.type, 'mobile'); assert.deepEqual(last.authority.actor, { type: 'customer', id: 901 });
        assert.equal(last.authority.credentialFingerprint, crypto.createHash('sha256').update(f.state.customers[0].mobilePasswordHash).digest('hex'));
        assert.equal(last.authority.authorizationFingerprint, mobile.mobileLoginSubject(f.state, { loginType: 'customer', account: 'Session customer' }).fingerprint);
        assert.equal(last.sessionGeneration, first.sessionGeneration); assert.equal(last.signal, first.signal);
        last.signal.addEventListener('abort', () => { synchronouslyAborted = true; }, { once: true });
      }
      assert.equal(f.server.invalidateActorSessions(login.body.actor), 1);
      if (thin) assert(synchronouslyAborted, 'Session invalidation must synchronously cancel trusted worker contexts');
      revokedPause.release();
      const response = await revoked; assert.equal(response.status, 401); assert.equal(response.body.localizedKey, 'loginExpired'); assert(!response.body.orders);
      assert.equal((await request(f.port, '/mobile/orders', { headers })).status, 401);
      if (thin) assert(f.providerCalls.some(subject => subject.actorId === 901), 'Thin mode must re-read the concrete authenticated record');
      checks.push('mobile pending read revocation + valid concurrency + thin identity=' + thin);
    } finally { await f.server.stop(); }
  }
}
async function mobileLoginRaces() {
  for (const mutation of ['password', 'sessions', 'actor']) {
    const f = await fixture(true), original = crypto.pbkdf2;
    let delivered, release;
    const held = new Promise(resolve => { delivered = resolve; });
    try {
      const newHash = mobile.hashPassword('New-session-password');
      crypto.pbkdf2 = (...args) => { const callback = args.pop(); return original(...args, (error, value) => { release = () => callback(error, value); delivered(); }); };
      const pending = f.login(); await held;
      crypto.pbkdf2 = original;
      if (mutation === 'password') f.replaceState({ ...f.state, customers: [{ ...f.state.customers[0], mobilePasswordHash: newHash }] });
      else if (mutation === 'sessions') f.server.invalidateAllSessions();
      else f.server.invalidateActorSessions({ type: 'customer', id: 901 });
      release();
      const result = await pending; assert.equal(result.status, 401, JSON.stringify(result.body)); assert.equal(result.body.localizedKey, 'loginExpired'); assert(!result.body.token);
      if (mutation === 'password') assert.equal((await f.login()).status, 401);
      else assert.equal((await f.login()).status, 200, 'A new login attempt remains usable after invalidation');
      checks.push('pending login rejects ' + mutation + ' change');
    } finally { crypto.pbkdf2 = original; await f.server.stop(); }
  }
}
async function mobileScopeChange() {
  const f = await fixture(true);
  try {
    const login = await request(f.port, '/mobile/auth/login', { method: 'POST', headers: f.binding,
      body: { ...f.loginBody(), loginType: 'user', account: 'session-user' } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const headers = { ...f.binding, Authorization: 'Bearer ' + login.body.token };
    const pause = f.pauseQuery(), pending = request(f.port, '/mobile/orders', { headers });
    await pause.ready;
    f.state.roles[0].dataScopeSalesReps = ['B'];
    pause.release();
    const result = await pending;
    assert.equal(result.status, 409); assert.equal(result.body.code, 'MOBILE_READ_CONTEXT_CHANGED'); assert(!result.body.orders);
    checks.push('mobile in-flight read rejects changed role scope from point identity provider');
  } finally { await f.server.stop(); }
}
async function mobileWriteContext() {
  let captured, ready, release, commits = 0;
  const entered = new Promise(resolve => { ready = resolve; }), held = new Promise(resolve => { release = resolve; });
  const f = await fixture(true, { mutateState: async (_action, _callback, context) => {
    captured = context; ready(); await held; await context.assertCurrent(); commits++;
    return { order: { orderNo: 'SHOULD-NOT-COMMIT', customer: 'Session customer' } };
  } });
  try {
    const login = await f.login(); assert.equal(login.status, 200);
    const headers = { ...f.binding, Authorization: 'Bearer ' + login.body.token };
    const pending = request(f.port, '/mobile/orders', { method: 'POST', headers, body: { ...f.identity, submissionProtocol: 4,
      clientOrderId: 'trusted-context-write', customerId: 901, customerName: 'Session customer', authority: { type: 'system' },
      items: [{ goodsId: 1, quantity: 1, confirmedUnitPrice: 1 }], confirmedCurrency: 'NGN', confirmedTotal: 1 } });
    await entered;
    assert.equal(captured.authority.type, 'mobile'); assert.equal(captured.authority.actor.id, 901); assert.equal(captured.signal.aborted, false);
    assert(captured.sessionGeneration); assert.equal(typeof captured.assertCurrent, 'function');
    assert.equal((await request(f.port, '/mobile/auth/logout', { method: 'POST', headers })).status, 200);
    assert.equal(captured.signal.aborted, true);
    release(); const result = await pending;
    assert.equal(result.status, 401); assert.equal(commits, 0);
    checks.push('trusted mobile write context cannot be forged and synchronously aborts on logout');
  } finally { release(); await f.server.stop(); }
}
async function desktopQueuedMutation(mode) {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const start = source.indexOf('  ipcMain.handle("db:mutate",'), end = source.indexOf('  ipcMain.handle("app:save-state",', start);
  assert(start >= 0 && end > start);
  const functions = ['desktopSalesRepScope', 'aiHistoryAccessFingerprint', 'databaseReadAccessFingerprint'].map(name => {
    const match = source.match(new RegExp('function ' + name + '\\([^]*?\\n\\}'));
    assert(match, 'Missing real main-process fingerprint dependency: ' + name); return match[0];
  }).join('\n');
  const sessions = new Map([[9, { username: 'cashier' }]]);
  let handler, queued, ready, commits = 0;
  const gate = new Promise(resolve => { ready = resolve; });
  const session = { user: { id: 2, username: 'cashier' }, access: { admin: false, roleId: 3, dataScope: 'sales', salesReps: ['A'], permissions: new Set(['orderMoney']), financeAccounts: [1] } };
  const context = { crypto, performanceTrace: require('../src/performance-trace'), ipcMain: { handle(_name, fn) { handler = fn; } }, currentState: { settings: {}, auditLog: [] }, currentRevision: 7,
    dataReplacementEpoch: 0, desktopSessions: sessions, activeMutationAuditLogBeforeIds: null,
    mutationDescriptor: () => ({ execution: 'payment', permissionsAll: [], onboardingSetupAllowed: true }), permissionForMutation: () => 'orderMoney',
    desktopSession: () => { if (!sessions.has(9)) throw Object.assign(new Error('Logged out'), { code: 'AUTH_REQUIRED' }); return session; },
    authError: (code, message, status) => Object.assign(new Error(message), { code, status }),
    HIGH_RISK_AUTH_MUTATIONS: new Set(), queryOnboardingState: async () => ({ status: 'completed' }), assertUpdateBusinessWriteAllowed() {}, checkRateLimit() {},
    trustedActorPayload: payload => ({ ...payload, actorId: 2, actor: 'cashier' }), assertMutationDataScope() {}, acquireMutationLock() {}, releaseMutationLock() {},
    runStateWrite: task => new Promise((resolve, reject) => { queued = () => Promise.resolve().then(task).then(resolve, reject); ready(); }),
    auditLogIdSet: () => new Set(), assertMutationRevision: meta => assert.equal(meta.baseRevision, 7),
    mutateOrderPaymentInDatabase: async payload => { commits++; return { order: { orderNo: payload.orderNo } }; },
    applyDatabaseMutationState() {}, broadcastMutationUpdate() {}, mutationResponse: (_action, result) => ({ ok: true, result }) };
  vm.runInNewContext(functions + '\n' + source.slice(start, end), context, { filename: 'main-db-mutate-session-regression.js' });
  const pending = handler({ sender: { id: 9 } }, { action: 'order-payment', payload: { orderNo: 'SESSION-ORDER', cashAmount: 0, collection: true }, meta: { baseRevision: 7 } });
  await gate;
  if (mode === 'logout') sessions.delete(9);
  if (mode === 'replacement') sessions.set(9, { username: 'cashier' });
  if (mode === 'scope') session.access.salesReps = ['B'];
  const expected = mode === 'logout' ? 'AUTH_REQUIRED' : 'SESSION_EXPIRED';
  const checked = mode === 'valid' ? pending.then(value => { assert.equal(value.ok, true); })
    : assert.rejects(pending, error => error.code === expected && !(error instanceof ReferenceError));
  await queued(); await checked;
  assert.equal(commits, mode === 'valid' ? 1 : 0);
  checks.push('desktop queue ' + mode);
}
(async () => {
  await mobileQueries(); await mobileLoginRaces(); await mobileScopeChange(); await mobileWriteContext();
  for (const mode of ['logout', 'replacement', 'scope', 'valid']) await desktopQueuedMutation(mode);
  console.log('PROCESS_SESSION_RACE_PASS', checks.length, JSON.stringify(checks));
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => removeDir(root));
