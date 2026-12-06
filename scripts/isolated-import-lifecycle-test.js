'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict'), vm = require('node:vm'), crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const mainSource = fs.readFileSync(require.resolve('../src/main'), 'utf8'), storeSource = fs.readFileSync(require.resolve('../src/store'), 'utf8');
const baseline = process.argv.includes('--capture-baseline'), reportPath = process.argv.find(value => value.startsWith('--report='))?.slice(9);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-isolated-lifecycle-')), cases = [];
function extract(source, first, last) { const start = source.indexOf(first), end = source.indexOf(last, start + first.length); assert(start >= 0 && end > start, first); return source.slice(start, end); }
async function record(name, action) {
  try { const details = await action(); cases.push({ name, passed: true, ...details }); }
  catch (error) { cases.push({ name, passed: false, harnessError: error.name !== 'AssertionError', error: error.stack }); }
}
function mainFixture(name) {
  const directory = path.join(root, name); fs.mkdirSync(directory); const file = path.join(directory, 'retained-review.sqlite'); fs.writeFileSync(file, 'user-retained-review');
  const handlers = new Map(), timers = [], pending = []; let clock = Date.now(), calls = 0, delayed = false;
  const user = { id: 1, username: 'admin', password: 'test-hash' }, event = { sender: { id: 1, isDestroyed: () => false, send() {} } };
  const context = vm.createContext({ crypto, fs, path, Buffer, Date: class extends Date { static now() { return clock; } },
    require: require('node:module').createRequire(require.resolve('../src/main')),
    currentState: { settings: { ledgerGeneration: 'original' }, users: [user] }, currentRevision: 5, dataReplacementEpoch: 1, dataReplacementInProgress: false,
    acceptingStateWrites: true, desktopStore: { invalidateStoreRequests() {}, disposeBusinessBackupWork() {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    assertTrustedIpcOrigin() {}, assertCloudBusinessAccess() {}, userDisabled: () => false, desktopAccessForUser: () => ({ admin: true, permissions: new Set() }),
    DESKTOP_SESSION_IDLE_MS: 2 * 60 * 60 * 1000, DESKTOP_SESSION_ABSOLUTE_MS: 12 * 60 * 60 * 1000,
    databaseReadAccessFingerprint: session => String(session.access.admin), permissionForQuery: () => 'dataManage', scopedDatabaseOptions: (_session, options) => options,
    authError: (code, message, status) => Object.assign(new Error(message), { code, status }), checkRateLimit() {},
    sanitizeSensitivePayload: value => value, businessWireResult: value => value,
    queryIsolatedDatabaseList: async () => ({ rows: [{ marker: fs.readFileSync(file, 'utf8') }], total: 1, page: 1, pageCount: 1 }),
    createIsolatedLegacyRestore: async () => { calls++; if (delayed) await new Promise(resolve => pending.push(resolve)); return { databasePath: file, counts: { orders: 1 } }; },
    cancelAiRequestsForSender() {}, cancelAllAiRequests() {}, recoveryDocuments: { releaseSender() {} }, recordOperationalFailure() {},
    mutationLocks: new Map(), printPreviews: new Map(), aiSenderRequestCounts: new Map(), aiProviderSaveRequests: new Map(),
    removePrintPreview() {}, cleanupPrintPreviewFiles() {}, aiAttachments: { cleanup() {} }, broadcastMobileEvent() {}, mobileServer: { stop: async () => {} }, applicationTray: null,
    lifecycle: { setInterval(fn) { timers.push(fn); return 1; }, registerCleanup(_name, fn) { context.cleanup = fn; } }
  });
  const timerStart = mainSource.indexOf('importPreviewCleanupTimer = lifecycle.setInterval('), timerEndText = '}, 60 * 1000, "import-preview-cleanup");';
  const timerEnd = mainSource.indexOf(timerEndText, timerStart) + timerEndText.length;
  vm.runInContext(extract(mainSource, 'const desktopLoginTokens = new Map();', '\nconst recoveryDocuments')
    + extract(mainSource, 'const importPreviews = ', '\nconst printPreviews')
    + extract(mainSource, 'function desktopSession(', '\nfunction sanitizedUser')
    + extract(mainSource, 'function captureDatabaseReadSession(', '\nfunction databaseReadAccessFingerprint')
    + extract(mainSource, 'function disposeImportPreviewWork(', '\nasync function checkFileImportPermissions')
    + extract(mainSource, 'function releaseRendererResources(', '\nfunction initialWindowSize')
    + extract(mainSource, '  ipcMain.handle("auth:logout",', '\n  ipcMain.handle("auth:session",')
    + extract(mainSource, '  ipcMain.handle("db:query-list",', '\n  ipcMain.handle("db:query-stats",')
    + extract(mainSource, '  ipcMain.handle("app:create-isolated-import",', '\n  ipcMain.handle("app:get-mobile-status",')
    + mainSource.slice(timerStart, timerEnd)
    + '\nglobalThis.sessions=desktopSessions;globalThis.previews=importPreviews;globalThis.isolated=isolatedImportPreviews;', context);
  const login = () => context.sessions.set(1, { username: 'admin', passwordHash: user.password, createdAt: clock, lastSeenAt: clock });
  login();
  context.previews.set('preview', { senderId: 1, createdAt: clock, state: { marker: 'legacy' }, report: { missingModules: ['commission'] } });
  return { context, file, event, timers, handlers, login, get calls() { return calls; }, delay() { delayed = true; }, advance(ms) { clock += ms; }, release() { while (pending.length) pending.shift()(); },
    create: () => handlers.get('app:create-isolated-import')(event, { previewToken: 'preview' }),
    query: token => handlers.get('db:query-list')(event, { module: 'orderManage', isolatedToken: token, page: 1, pageSize: 20 }) };
}
async function ioCase(name, spec) {
  const directory = path.join(root, name); fs.mkdirSync(directory); const original = Object.assign(new Error('isolated worker failure'), { code: 'TEST_WORKER_FAILED' });
  const cleanup = Object.assign(new Error('isolated cleanup lock'), { code: 'EBUSY' });
  let created;
  class Worker extends EventEmitter {
    constructor(_file, options) {
      super(); created = options.workerData.directory;
      if (spec.constructorFailure) throw original;
      fs.writeFileSync(path.join(created, 'business-manager.sqlite'), 'isolated-only');
      queueMicrotask(() => {
        if (spec.workerFailure) this.emit('error', original);
        else this.emit('message', { ok: true, databasePath: path.join(created, 'business-manager.sqlite'),
          ...(spec.capture ? { source: { sourceDatabaseBytes: new Uint8Array([1, 2]) } } : {}) });
        this.emit('exit', spec.workerFailure ? 1 : 0);
      });
    }
  }
  const context = vm.createContext({ fs: { ...fs, rmSync(file, options) { if (spec.cleanupFailure && file === created) throw cleanup; return fs.rmSync(file, options); } }, path, Buffer,
    __dirname: path.dirname(require.resolve('../src/store')), process, getDataRoot: () => directory,
    maintenanceJournal: require('../src/shared/maintenance-journal'),
    require: name => name === 'worker_threads' || name === 'node:worker_threads' ? { Worker } : require(name) });
  vm.runInContext(extract(storeSource, 'async function createIsolatedLegacyRestore(', '\n// Internal maintenance input.'), context);
  let result, failure; try { result = await context.createIsolatedLegacyRestore({}, null, null, { captureMoneySource: spec.capture === true }); } catch (error) { failure = error; }
  const remains = fs.existsSync(created);
  if (spec.constructorFailure) { assert.equal(failure?.code, original.code); assert.equal(remains, false, 'A worker that never started must not leave its empty private directory.'); }
  else if (spec.workerFailure) {
    assert.equal(failure?.code, original.code, 'Cleanup errors must not mask the original worker failure.');
    if (spec.cleanupFailure) assert.equal(failure.cleanupWarning?.causeCode, 'EBUSY');
    assert.equal(remains, !spec.capture || Boolean(spec.cleanupFailure));
  } else {
    assert.ifError(failure); assert(result.ok);
    if (spec.cleanupFailure) assert.equal(result.cleanupWarning?.causeCode, 'EBUSY');
    assert.equal(remains, !spec.capture || Boolean(spec.cleanupFailure), 'Successful user review copies are retained; capture-only working copies are disposable.');
  }
  return { remains, capture: spec.capture, failureCode: failure?.code || null, resultReturned: Boolean(result) };
}

(async () => {
  await record('Successful user review database remains accessible and retained', async () => {
    const f = mainFixture('success'), result = await f.create(); assert.equal((await f.query(result.token)).rows[0].marker, 'user-retained-review'); assert(fs.existsSync(f.file));
  });
  await record('Logout during creation cannot deliver a new capability', async () => {
    const f = mainFixture('pending-logout'); f.delay(); const pending = f.create(); let result, error; const done = pending.then(value => { result = value; }, failure => { error = failure; });
    await Promise.resolve(); f.handlers.get('auth:logout')(f.event); f.release(); await done;
    assert.equal(result, undefined); assert(error); assert.equal(f.context.isolated.size, 0); assert(fs.existsSync(f.file));
  });
  await record('Logout and login as the same user cannot revive a prior capability', async () => {
    const f = mainFixture('logout-relogin'), result = await f.create(); f.handlers.get('auth:logout')(f.event); f.login();
    await assert.rejects(f.query(result.token)); assert.equal(f.context.isolated.size, 0); assert(fs.existsSync(f.file));
  });
  await record('Ledger replacement invalidates old review capabilities', async () => {
    const f = mainFixture('ledger-change'), result = await f.create(); f.context.dataReplacementEpoch++;
    await assert.rejects(f.query(result.token)); assert(fs.existsSync(f.file));
  });
  await record('Window disposal drops capabilities without deleting the user review database', async () => {
    const f = mainFixture('window-close'); await f.create(); f.context.releaseRendererResources(1);
    assert.equal(f.context.isolated.size, 0); assert(fs.existsSync(f.file));
  });
  await record('Idle capability expiry prunes only in-memory records', async () => {
    const f = mainFixture('expiry'), result = await f.create(); f.advance(31 * 60 * 1000); f.timers.forEach(fn => fn());
    assert.equal(f.context.isolated.size, 0); await assert.rejects(f.query(result.token)); assert(fs.existsSync(f.file));
  });
  await record('An expired input preview is rejected before starting a worker', async () => {
    const f = mainFixture('expired-input'); f.context.previews.get('preview').createdAt -= 11 * 60 * 1000;
    await assert.rejects(f.create()); assert.equal(f.calls, 0);
  });
  if (!baseline) await record('One input preview cannot create concurrent or repeated user copies', async () => {
    const f = mainFixture('duplicate-create'); f.delay(); const first = f.create();
    await assert.rejects(f.create(), { code: 'DATABASE_MAINTENANCE_BUSY' }); assert.equal(f.calls, 1);
    f.release(); await first; await assert.rejects(f.create(), { code: 'INVALID_IMPORT_PREVIEW' }); assert.equal(f.calls, 1); assert(fs.existsSync(f.file));
  });
  for (const [name, spec] of [
    ['Retain a successful user review database', {}], ['Dispose a successful capture-only working copy', { capture: true }],
    ['Preserve a failed user review database for diagnosis', { workerFailure: true }], ['Dispose failed capture-only working copies', { capture: true, workerFailure: true }],
    ['Clean the empty directory when worker construction fails', { capture: true, constructorFailure: true }],
    ['Preserve worker failure when temporary cleanup also fails', { capture: true, workerFailure: true, cleanupFailure: true }],
    ['Return successful captured source with a cleanup warning', { capture: true, cleanupFailure: true }]
  ]) await record(name, () => ioCase('io-' + cases.length, spec));
  if (baseline) { assert(cases.filter(row => !row.passed).length >= 6); assert(!cases.some(row => row.harnessError), JSON.stringify(cases)); console.log('ISOLATED_IMPORT_LIFECYCLE_BASELINE_CAPTURED'); }
  else { assert(cases.every(row => row.passed), cases.filter(row => !row.passed).map(row => row.name + '\n' + row.error).join('\n')); console.log('ISOLATED_IMPORT_LIFECYCLE_TEST_PASS ' + cases.length); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  if (reportPath) fs.writeFileSync(path.resolve(reportPath), JSON.stringify({ at: new Date().toISOString(), baseline, actualMainHandlers: true, actualStoreFactory: true,
    boundaries: ['Worker creation and completion are controlled fixtures', 'Only test directories and in-memory session maps are modified'],
    mainHash: crypto.createHash('sha256').update(mainSource).digest('hex'), storeHash: crypto.createHash('sha256').update(storeSource).digest('hex'), cases }, null, 2) + '\n');
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert(path.basename(root).startsWith('business-manager-isolated-lifecycle-'));
  fs.rmSync(root, { recursive: true, force: true });
});
