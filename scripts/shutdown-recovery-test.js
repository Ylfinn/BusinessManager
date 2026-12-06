'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
const restore = source.match(/async function restoreAfterShutdownFailure\([^]*?\n\}/); assert(restore);
const quit = source.match(/app.on\("before-quit", \(event\) => \{[^]*?\n\}\);/); assert(quit);
const tick = () => new Promise(resolve => setImmediate(resolve));

async function check(failureAt) {
  const calls = [], messages = []; let releaseStart, releaseRefresh;
  const context = { acceptingStateWrites: true, exitIntent: 'quit', activeSessionMarker: { sessionId: 'old-session' },
    lifecycle: { stats: () => ({ disposed: false }) },
    app: { getPath: () => 'fixture-only', getVersion: () => 'test' }, diagnostics: { write() {} },
    desktopStore: { async startStoreWorkers() { calls.push('start'); await new Promise(resolve => { releaseStart = resolve; }); if (failureAt === 'start') throw new Error('start rejected'); },
      async refreshRuntimeState() { calls.push('refresh'); await new Promise(resolve => { releaseRefresh = resolve; }); if (failureAt === 'refresh') throw new Error('refresh rejected'); },
      async closeStoreWorkers() { calls.push('close'); } },
    markSessionActive() { calls.push('active'); return {}; }, markSessionFailed() { calls.push('failed'); return {}; },
    async ensureMobileServerStarted() { assert.equal(context.acceptingStateWrites, true); calls.push('mobile'); },
    async ensureCloudDashboardRuntime() { assert.equal(context.acceptingStateWrites, true); calls.push('cloud'); },
    recordOperationalFailure() { calls.push('record-error'); }, updateService: { cancelInstall() { calls.push('cancel-update'); } },
    showMainWindow: () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, isLoadingMainFrame: () => false, send(channel, value) { messages.push({ channel, value }); } } }), dialog: {} };
  vm.createContext(context); vm.runInContext(restore[0], context);
  const pending = context.restoreAfterShutdownFailure(new Error('checkpoint busy'), 'user-quit');
  await tick(); assert.equal(context.acceptingStateWrites, false); assert.deepEqual(calls, ['start']);
  releaseStart(); await tick();
  if (failureAt !== 'start') {
    assert.equal(context.acceptingStateWrites, false); assert(!calls.includes('mobile')); assert(!calls.includes('cloud'));
    releaseRefresh();
  }
  await pending;
  assert.equal(context.acceptingStateWrites, !failureAt);
  assert.equal(messages.length, 1); assert.equal(messages[0].value.restartRequired, Boolean(failureAt));
  if (failureAt) {
    assert(calls.includes('close') && calls.includes('failed'));
    assert(!calls.includes('active') && !calls.includes('mobile') && !calls.includes('cloud'));
    assert(messages[0].value.message.includes('重启') && messages[0].value.message.includes('暂停'));
  } else assert.deepEqual(calls.slice(0, 5), ['start', 'refresh', 'active', 'mobile', 'cloud']);
  return { failureAt: failureAt || 'none', calls };
}

(async () => {
  const cases = [];
  for (const mode of [null, 'start', 'refresh']) cases.push(await check(mode));
  let handler, releaseRecovery, shutdowns = 0;
  const context = { independentMaintenanceMode: false, applicationShutdownComplete: false, applicationShutdownPromise: null, exitIntent: 'none', acceptingStateWrites: true,
    app: { on(_name, value) { handler = value; }, quit() {}, exit() {} }, diagnostics: { error() {} },
    async shutdownApplication() { shutdowns++; throw new Error('checkpoint busy'); },
    restoreAfterShutdownFailure: () => new Promise(resolve => { releaseRecovery = resolve; }) };
  vm.createContext(context); vm.runInContext(quit[0], context);
  handler({ preventDefault() {} }); await tick(); handler({ preventDefault() {} }); await tick();
  assert.equal(shutdowns, 1, 'A second quit cannot race pool recovery with a second shutdown');
  const pending = context.applicationShutdownPromise; releaseRecovery(); await pending; assert.equal(context.applicationShutdownPromise, null);
  console.log('SHUTDOWN_RECOVERY_PASS', JSON.stringify({ cases, duplicateQuitShutdowns: shutdowns }));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
