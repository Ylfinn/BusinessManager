const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const Module = require('node:module');

const argument = (name, fallback) => { const at = process.argv.indexOf(name); return path.resolve(at < 0 ? fallback : process.argv[at + 1]); };
const repository = argument('--repository', path.join(__dirname, '..'));
const previewPath = argument('--preview-source', path.join(repository, 'scripts/interface-preview.js'));
const sharedPath = path.join(repository, 'scripts/test-paths.js');
const { withTimeout, finalizeTestResources, closeTestServer, listenTestServer, stopTestProcessTree, uniqueTestDir } = require(sharedPath);
const sourceFiles = [...new Set([__filename, previewPath, sharedPath, path.join(repository, 'src/mobile-server.js'), path.join(repository, 'scripts/cloud-dashboard-ui-test.js'), path.join(repository, 'cloud/worker/src/dashboard-query.js')])];
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sourceBefore = Object.fromEntries(sourceFiles.map(file => [file, hash(fs.readFileSync(file))]));
const source = fs.readFileSync(previewPath, 'utf8');
const sharedSource = fs.readFileSync(sharedPath, 'utf8');
const importText = 'await import("../cloud/worker/src/dashboard-query.js")';
assert.equal(source.split(importText).length, 2, 'Expected exactly one actual dashboard dependency import');
const vmSource = source.replace(importText, 'await __importDashboard()');

function loadNativePreview(observation) {
  const filename = path.join(repository, 'scripts/interface-preview.js');
  const loaded = new Module(filename, module);
  loaded.filename = filename; loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const nativeRequire = loaded.require.bind(loaded);
  loaded.require = specifier => {
    if (specifier === '../src/mobile-server') {
      const actual = nativeRequire(specifier);
      return { ...actual, createMobileServer(options) { observation.securityRoots.push(options.securityRoot); return actual.createMobileServer(options); } };
    }
    if (specifier === 'https') {
      const actual = nativeRequire(specifier);
      return { ...actual, request(...args) {
        const request = actual.request(...args);
        observation.upstreamCount += 1;
        request.once('close', () => { observation.upstreamClosedCount += 1; observation.upstreamClosed?.(); });
        request.once('response', () => { observation.upstreamResponses += 1; });
        request.on('socket', socket => socket.once('secureConnect', () => { observation.secureConnections += 1; observation.secureReady?.(); }));
        return request;
      } };
    }
    return nativeRequire(specifier);
  };
  loaded._compile(source, filename);
  return loaded.exports;
}

async function nativeChild(mode) {
  const http = require('node:http'), net = require('node:net');
  const observation = { securityRoots: [], upstreamCount: 0, secureConnections: 0, upstreamResponses: 0, upstreamClosedCount: 0, incomingPaths: [], incomingBodyBytes: 0, incomingEnded: false, incomingClosedCount: 0 };
  const actualHttps = require('node:https'), originalCreateServer = actualHttps.createServer;
  actualHttps.createServer = (...args) => {
    const server = originalCreateServer(...args);
    server.on('request', request => {
      observation.incomingPaths.push(request.url);
      request.on('data', chunk => { observation.incomingBodyBytes += chunk.length; observation.bodyReady?.(); });
      request.once('end', () => { observation.incomingEnded = true; });
      request.once('close', () => { observation.incomingClosedCount += 1; observation.incomingClosed?.(); });
    });
    return server;
  };
  const previewModule = loadNativePreview(observation);
  const resources = [], diagnostics = {};
  let error, failed = false, result;
  const previousDashboardPort = process.env.BUSINESS_MANAGER_PREVIEW_DASHBOARD_PORT;
  try {
    let occupiedPort;
    if (mode.endsWith('occupied')) {
      const occupied = http.createServer(); resources.push(() => closeTestServer(occupied));
      await listenTestServer(occupied); occupiedPort = occupied.address().port;
      if (mode === 'interface-occupied') process.env.BUSINESS_MANAGER_PREVIEW_DASHBOARD_PORT = String(occupiedPort);
    }
    if (mode.endsWith('occupied')) {
      await assert.rejects(mode === 'mobile-occupied' ? previewModule.startMobilePreview({ port: occupiedPort }) : previewModule.startInterfacePreview(), e => e.code === 'EADDRINUSE');
      assert.equal(observation.securityRoots.length, 1);
      assert(observation.securityRoots.every(root => !fs.existsSync(root)), 'Failed startup must remove its actual security root');
      result = { startupRejected: 'EADDRINUSE', securityRootRemoved: true };
    } else {
      const preview = mode === 'interface-normal' ? await previewModule.startInterfacePreview() : await previewModule.startMobilePreview();
      resources.push(() => preview.close());
      const mobilePreview = preview.mobile || preview;
      const url = new URL(mobilePreview.url);
      if (mode === 'mobile-live' || mode === 'client-disconnect') {
        let secureResolve;
        const secure = new Promise(resolve => { secureResolve = resolve; }); observation.secureReady = secureResolve;
        let bodyResolve;
        const bodyArrived = new Promise(resolve => { bodyResolve = resolve; }); observation.bodyReady = bodyResolve;
        const upstreamClosed = new Promise(resolve => { observation.upstreamClosed = resolve; });
        const incomingClosed = new Promise(resolve => { observation.incomingClosed = resolve; });
        const client = net.connect({ host: url.hostname, port: Number(url.port) });
        resources.push(() => client.destroy()); client.on('error', () => {});
        await withTimeout(new Promise(resolve => client.once('connect', resolve)), 5000);
        const binding = new URL(mobilePreview.entryUrl).searchParams;
        client.write('POST /mobile/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nX-Mobile-Receiver-Id: ' + binding.get('receiver') + '\r\nX-Mobile-Ledger-Id: ' + binding.get('ledger') + '\r\nContent-Length: 4096\r\n\r\n{');
        await withTimeout(secure, 5000);
        await withTimeout(bodyArrived, 5000);
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(observation.upstreamCount, 1); assert.equal(observation.secureConnections, 1);
        assert.deepEqual(observation.incomingPaths, ['/mobile/auth/login']);
        assert.equal(observation.incomingBodyBytes, 1); assert.equal(observation.incomingEnded, false); assert.equal(observation.upstreamResponses, 0, 'Identity-bound body must still be pending before disconnect/teardown');
        if (mode === 'client-disconnect') {
          const disconnected = new Promise(resolve => client.once('close', resolve)); client.destroy(); await withTimeout(disconnected, 5000);
          await withTimeout(upstreamClosed, 5000); await withTimeout(incomingClosed, 5000);
          assert.equal(observation.upstreamClosedCount, 1); assert.equal(observation.incomingClosedCount, 1);
          assert.equal(observation.incomingEnded, false);
        }
      } else {
        const response = await withTimeout(fetch(mobilePreview.url), 5000);
        assert.equal(response.status, 200); assert((await response.text()).includes('mobile'));
        if (mode === 'interface-normal') { const response = await withTimeout(fetch(preview.dashboardUrl), 5000); assert.equal(response.status, 200); await response.text(); }
      }
      await preview.close();
      assert(observation.securityRoots.every(root => !fs.existsSync(root)), 'Successful close must remove its actual security root');
      await assert.rejects(withTimeout(fetch(mobilePreview.url), 5000), /fetch failed/);
      result = { actualClosed: true, securityRootRemoved: true, incompleteBodyHeld: mode === 'mobile-live', clientDisconnected: mode === 'client-disconnect' };
    }
  } catch (value) { error = value; failed = true; }
  actualHttps.createServer = originalCreateServer;
  if (previousDashboardPort === undefined) delete process.env.BUSINESS_MANAGER_PREVIEW_DASHBOARD_PORT;
  else process.env.BUSINESS_MANAGER_PREVIEW_DASHBOARD_PORT = previousDashboardPort;
  await finalizeTestResources({ error, failed, diagnostics, transportErrorDetails: true, close: resources.reverse() });
  assert.deepEqual(Object.fromEntries(sourceFiles.map(file => [file, hash(fs.readFileSync(file))])), sourceBefore, 'Child source changed');
  console.log(JSON.stringify({ mode, completed: true, passed: true, ...result, observation, sourceBefore }));
}

function vmHarness(options = {}) {
  const calls = [], servers = [], upstreams = [], responses = [];
  class FakeServer extends EventEmitter {
    constructor(kind, handler) { super(); this.kind = kind; this.handler = handler; this.listening = false; }
    listen(_port, _host, ready) {
      calls.push('listen-' + this.kind);
      queueMicrotask(() => {
        if (options.listenFailure === this.kind) this.emit('error', options.primary ?? Error('LISTEN_' + this.kind));
        else { this.listening = true; ready(); }
      });
    }
    address() { return { port: this.kind === 'proxy' ? 9998 : 9999 }; }
    close(done) { calls.push('close-' + this.kind); this.listening = false; if (options.pendingClose === this.kind) return; if (options.closeFailure === this.kind) throw options.closeError; queueMicrotask(() => done()); }
    closeAllConnections() { calls.push('force-' + this.kind); }
  }
  const fakeFs = { mkdtempSync: () => '/tmp/business-manager-interface-preview-control', rmSync: () => { calls.push('remove'); if (options.removeFailure) throw options.removeError; }, mkdirSync: () => {} };
  const sharedModule = { exports: {} };
  vm.runInNewContext(sharedSource, { require: specifier => specifier === 'fs' ? fakeFs : specifier === 'os' ? { tmpdir: () => '/tmp' } : specifier === 'child_process' ? {} : require(specifier), module: sharedModule,
    __dirname: path.join(repository, 'scripts'), process, SharedArrayBuffer, Int32Array, Atomics, Promise, Error,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 25)), clearTimeout }, { filename: sharedPath, timeout: 1000 });
  const actualHelpers = sharedModule.exports;
  const helperFacade = { ...actualHelpers, closeTestServer: async server => { calls.push('attempt-' + (server?.kind || 'missing')); return actualHelpers.closeTestServer(server); } };
  const mobile = { start: async () => { calls.push('mobile-start'); if (Object.hasOwn(options, 'startError')) throw options.startError; return { port: 9997 }; },
    identity: () => { if (options.identityFailure) throw options.primary; return { receiverId: 'receiver', ledgerIdentity: 'ledger' }; },
    stop: () => { calls.push('mobile-stop'); if (Object.hasOwn(options, 'stopError')) throw options.stopError; } };
  const fakeHttps = { request(_options, callback) {
    const upstream = new EventEmitter(); upstream.destroy = () => { calls.push('destroy-upstream'); upstream.destroyed = true; upstream.emit('close'); };
    upstream.respond = () => { const response = new EventEmitter(); response.statusCode = 200; response.headers = {}; response.destroy = () => { calls.push('destroy-incoming'); response.destroyed = true; response.emit('close'); }; response.pipe = () => {}; responses.push(response); callback(response); return response; };
    upstreams.push(upstream); return upstream;
  } };
  const fakeHttp = { createServer(handler) { const server = new FakeServer('proxy', handler); servers.push(server); return server; } };
  const fakeDashboard = { createHarness() { if (options.harnessFailure) throw options.primary; const server = new FakeServer('dashboard'); servers.push(server); return { server, dataOverrides: { set() { if (options.overrideFailure) throw options.primary; } } }; } };
  const loaded = { exports: {} };
  const requireFacade = specifier => {
    if (specifier === 'fs') return fakeFs;
    if (specifier === 'os') return { tmpdir: () => '/tmp' };
    if (specifier === 'http') return fakeHttp;
    if (specifier === 'https') return fakeHttps;
    if (specifier === './test-paths') return helperFacade;
    if (specifier === '../src/mobile-server') return { createMobileServer() { calls.push('mobile-create'); if (options.createFailure) throw options.primary; return mobile; } };
    if (specifier === '../src/shared/mobile-order') return { applyMobileDefaults() {}, hashPassword: () => 'hash' };
    if (specifier === '../src/shared/goods-name') return { fullGoodsDisplayName: () => 'goods', canonicalGoodsDisplayName: () => 'goods' };
    if (specifier === '../src/shared/local-time') return { localDateStamp: () => '2026-11-14' };
    if (specifier === '../src/shared/seed-data') return { settings: {}, configs: [{ code: 'company_name' }], roles: [], users: [] };
    if (specifier === './cloud-dashboard-ui-test') return fakeDashboard;
    return require(specifier);
  };
  vm.runInNewContext(vmSource, { require: requireFacade, module: loaded, structuredClone, URLSearchParams, process: { env: {} }, console,
    __importDashboard: async () => { calls.push('dashboard-import'); if (options.importFailure) throw options.primary; return { dashboardSnapshotQuery() {} }; } }, { filename: previewPath, timeout: 1000 });
  const makeRequest = () => {
    const request = new EventEmitter(); request.url = '/mobile/login'; request.method = 'POST'; request.headers = {}; request.pipe = () => {};
    const response = new EventEmitter(); response.headersSent = false; response.destroyed = false; response.writableEnded = false;
    response.writeHead = () => { assert(!response.headersSent); response.headersSent = true; }; response.end = () => { response.writableEnded = true; };
    servers.find(server => server.kind === 'proxy').handler(request, response); return { request, response };
  };
  return { api: loaded.exports, calls, servers, upstreams, responses, makeRequest };
}

async function rejection(promise) { try { await promise; } catch (error) { return { error, rejected: true }; } return { rejected: false }; }

const childAt = process.argv.indexOf('--child-mode');
if (childAt >= 0) {
  nativeChild(process.argv[childAt + 1]).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const evidence = argument('--evidence-dir', uniqueTestDir('interface-preview-lifecycle'));
  fs.mkdirSync(evidence, { recursive: true });
  const cases = [], children = [];
  let deadlineTimer;
  const deadline = new Promise((_, reject) => { deadlineTimer = setTimeout(() => reject(Object.assign(Error('Preview lifecycle validation exceeded 60000 ms'), { code: 'PREVIEW_VALIDATOR_TIMEOUT' })), 60000); });
  const check = async (name, operation) => { const result = await operation(); cases.push({ name, passed: true, result }); };
  const runChild = async mode => {
    const child = spawn(process.execPath, [__filename, '--repository', repository, '--preview-source', previewPath, '--child-mode', mode], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BUSINESS_MANAGER_PREVIEW_MOBILE_PORT: '0', BUSINESS_MANAGER_PREVIEW_DASHBOARD_PORT: '0' } });
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const exit = await withTimeout(new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); }), 15000);
    const record = { mode, ...exit, stdout, stderr }; fs.writeFileSync(path.join(evidence, 'native-' + mode + '.json'), JSON.stringify(record, null, 2), { flag: 'wx' });
    assert.equal(exit.code, 0, stdout + stderr); assert.equal(exit.signal, null, 'Natural child exit required');
    const payload = JSON.parse(stdout.trim()); assert.equal(payload.completed, true); assert.equal(payload.passed, true); assert.equal(payload.mode, mode);
    return { code: exit.code, signal: exit.signal, observation: payload.observation, incompleteBodyHeld: payload.incompleteBodyHeld, startupRejected: payload.startupRejected };
  };
  Promise.race([(async () => {
    await check('actual-mobile-normal-close-and-idempotence', async () => { const h = vmHarness(), p = await h.api.startMobilePreview(); await p.close(); await p.close(); assert.deepEqual(h.calls, ['mobile-create', 'mobile-start', 'listen-proxy', 'attempt-proxy', 'close-proxy', 'force-proxy', 'mobile-stop', 'remove']); return h.calls; });
    for (const primary of [Error('PRIMARY'), undefined, null, false, 0, '']) await check('actual-start-error-preserved-' + String(primary?.message ?? primary), async () => {
      const h = vmHarness({ startError: primary }); const result = await rejection(h.api.startMobilePreview()); assert(result.rejected); assert.equal(result.error, primary); assert.deepEqual(h.calls.slice(-3), ['attempt-missing', 'mobile-stop', 'remove']); return { rejected: true, cleaned: true };
    });
    for (const stage of ['createFailure', 'identityFailure']) await check('actual-mobile-' + stage + '-cleans-acquired', async () => { const primary = Error(stage), h = vmHarness({ [stage]: true, primary }); const result = await rejection(h.api.startMobilePreview()); assert(result.rejected); assert.equal(result.error, primary); assert.equal(h.calls.at(-1), 'remove'); if (stage === 'identityFailure') assert(h.calls.includes('mobile-stop')); return h.calls; });
    await check('actual-proxy-listen-failure-cleans-mobile-and-root', async () => { const primary = Error('OCCUPIED'), h = vmHarness({ listenFailure: 'proxy', primary }); const result = await rejection(h.api.startMobilePreview()); assert(result.rejected); assert.equal(result.error, primary); assert(h.calls.includes('mobile-stop')); assert.equal(h.calls.at(-1), 'remove'); return h.calls; });
    for (const failure of ['proxy', 'stop', 'remove', 'all']) await check('actual-mobile-close-all-attempted-' + failure, async () => {
      const closeError = Error('PROXY'), stopError = Error('STOP'), removeError = Error('REMOVE');
      const h = vmHarness({ ...(failure === 'proxy' || failure === 'all' ? { closeFailure: 'proxy', closeError } : {}), ...(failure === 'stop' || failure === 'all' ? { stopError } : {}), ...(failure === 'remove' || failure === 'all' ? { removeFailure: true, removeError } : {}) });
      const p = await h.api.startMobilePreview(); const result = await rejection(p.close()); assert(result.rejected); assert(h.calls.includes('mobile-stop')); assert.equal(h.calls.at(-1), 'remove'); assert.equal(result.error.closeErrors.length, failure === 'all' ? 3 : 1); return h.calls;
    });
    for (const raw of [undefined, null, false, 0, '']) await check('actual-falsy-stop-is-failure-' + String(raw), async () => { const h = vmHarness({ stopError: raw }), p = await h.api.startMobilePreview(); const result = await rejection(p.close()); assert(result.rejected); assert.equal(result.error.cause, raw); assert.equal(h.calls.at(-1), 'remove'); return { rejected: true }; });
    await check('actual-proxy-pending-close-bounded-and-mobile-root-attempted', async () => { const h = vmHarness({ pendingClose: 'proxy' }), p = await h.api.startMobilePreview(); const result = await rejection(p.close()); assert(result.rejected); assert.equal(result.error.code, 'TEST_CLEANUP_TIMEOUT'); assert(h.calls.includes('force-proxy')); assert(h.calls.includes('mobile-stop')); assert.equal(h.calls.at(-1), 'remove'); return h.calls; });
    for (const event of ['aborted', 'close', 'teardown', 'incoming-teardown', 'late-response']) await check('actual-owned-upstream-' + event, async () => {
      const h = vmHarness(), p = await h.api.startMobilePreview(), client = h.makeRequest(), upstream = h.upstreams[0];
      if (event === 'aborted') client.request.emit('aborted');
      if (event === 'close') client.response.emit('close');
      if (event === 'aborted' || event === 'close') assert(upstream.destroyed, 'Client disconnect must destroy its upstream before whole-preview teardown');
      if (event === 'incoming-teardown') upstream.respond();
      await p.close();
      if (event === 'late-response') upstream.respond();
      assert(upstream.destroyed); if (event === 'incoming-teardown' || event === 'late-response') assert(h.responses[0].destroyed); return h.calls;
    });
    await check('actual-error-after-headers-does-not-write-head-twice', async () => { const h = vmHarness(), p = await h.api.startMobilePreview(), client = h.makeRequest(); h.upstreams[0].respond(); h.upstreams[0].emit('error', Error('UPSTREAM')); assert(client.response.writableEnded); await p.close(); return h.calls; });
    for (const stage of ['importFailure', 'harnessFailure', 'overrideFailure']) await check('actual-interface-start-' + stage + '-cleans-mobile', async () => { const primary = Error(stage), h = vmHarness({ [stage]: true, primary }); const result = await rejection(h.api.startInterfacePreview()); assert(result.rejected); assert.equal(result.error, primary); assert(h.calls.includes('mobile-stop')); assert.equal(h.calls.at(-1), 'remove'); return h.calls; });
    await check('actual-interface-dashboard-listen-failure-cleans-both', async () => { const primary = Error('DASHBOARD_LISTEN'), h = vmHarness({ listenFailure: 'dashboard', primary }); const result = await rejection(h.api.startInterfacePreview()); assert(result.rejected); assert.equal(result.error, primary); assert(h.calls.includes('attempt-dashboard')); assert(h.calls.includes('mobile-stop')); return h.calls; });
    for (const mode of ['normal', 'dashboard-failure', 'dashboard-pending', 'mobile-failure', 'both-failure']) await check('actual-interface-close-' + mode, async () => {
      const h = vmHarness({ ...(mode === 'dashboard-failure' || mode === 'both-failure' ? { closeFailure: 'dashboard', closeError: Error('DASHBOARD_CLOSE') } : {}), ...(mode === 'dashboard-pending' ? { pendingClose: 'dashboard' } : {}), ...(mode === 'mobile-failure' || mode === 'both-failure' ? { stopError: Error('STOP_CLOSE') } : {}) });
      const p = await h.api.startInterfacePreview(); const result = await rejection(p.close()); assert.equal(result.rejected, mode !== 'normal'); assert(h.calls.includes('attempt-dashboard')); assert(h.calls.includes('mobile-stop')); assert.equal(h.calls.at(-1), 'remove'); if (mode === 'both-failure') assert.equal(result.error.closeErrors.length, 2); return h.calls;
    });
    await check('actual-start-primary-keeps-cleanup-diagnostics', async () => { const primary = Error('IDENTITY'), h = vmHarness({ identityFailure: true, primary, closeFailure: 'proxy', closeError: Error('CLOSE'), stopError: Error('STOP') }); const result = await rejection(h.api.startMobilePreview()); assert(result.rejected); assert.equal(result.error, primary); assert.equal(primary.closeErrors.length, 2); assert.equal(h.calls.at(-1), 'remove'); return h.calls; });
    if (!process.argv.includes('--vm-only')) for (const mode of ['mobile-normal', 'mobile-live', 'client-disconnect', 'mobile-occupied', 'interface-normal', 'interface-occupied']) await check('native-child-' + mode, () => runChild(mode));
    assert.equal(cases.length, process.argv.includes('--vm-only') ? 36 : 42, 'Every planned source-bound and native control must complete');
    assert.deepEqual(Object.fromEntries(sourceFiles.map(file => [file, hash(fs.readFileSync(file))])), sourceBefore, 'Reviewed source changed during validation');
  })(), deadline]).then(() => {
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ completed: true, passed: true, sourceFrozen: true, sourceBefore, cases, nativeExecuted: !process.argv.includes('--vm-only'), vmSourceSha256: hash(vmSource), adapter: 'Whole actual producer executes. Only its unique dynamic dashboard import is replaced by a controlled dependency facade in VM; whole shared test-paths executes with in-memory fs and timers capped at 25ms. When enabled, six native children compile unchanged actual producer bytes with real repository dependency paths and passive mobile-root/HTTPS observations, and must exit normally. No GUI/business database/third-party implementation audit.' }, null, 2), { flag: 'wx' });
    console.log('PASS interface-preview lifecycle: ' + cases.length + ' controls');
  }).catch(async error => {
    const cleanupErrors = []; for (const child of children) { try { await stopTestProcessTree(child); } catch (failure) { cleanupErrors.push(failure?.stack || String(failure)); } }
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ completed: false, passed: false, sourceBefore, cases, error: error?.stack || String(error), cleanupErrors }, null, 2), { flag: 'wx' }); console.error(error); process.exitCode = 1;
  }).finally(() => clearTimeout(deadlineTimer));
}
