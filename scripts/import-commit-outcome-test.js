'use strict';
const { withTimeout } = require('./test-paths');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), vm = require('node:vm'), Module = require('node:module');
const facadePath = require.resolve('../src/store/desktop-store'), mainPath = require.resolve('../src/main');
const facadeSource = fs.readFileSync(facadePath, 'utf8'), mainSource = fs.readFileSync(mainPath, 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-import-outcome-'));
const reportPath = process.argv.find(value => value.startsWith('--report='))?.slice(9);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const observations = [], captured = new Map();
const originalFetch = global.fetch;
function extract(startText, endText) {
  const start = mainSource.indexOf(startText), end = mainSource.indexOf(endText, start + startText.length);
  assert(start >= 0 && end > start, startText); return mainSource.slice(start, end);
}
const testCases = [
  { kind: 'success', commit: true },
  { kind: 'success-without-return-payload', commit: true, noResult: true },
  { kind: 'not-committed', outcome: 'not-committed', expected: 'not-committed' },
  { kind: 'before-replace-rejected', beforeReplaceFailure: true, expected: 'not-committed' },
  { kind: 'unknown-proven-rollback', outcome: 'unknown', expected: 'not-committed' },
  { kind: 'not-committed-restart-failed', outcome: 'not-committed', failRestart: true, expected: 'unknown' },
  { kind: 'source-changed-after-rollback', outcome: 'not-committed', differentSource: true, expected: 'unknown' },
  { kind: 'committed-restart-failed', commit: true, failRestart: true, expected: 'committed' },
  { kind: 'unknown-restart-failed', commit: true, outcome: 'unknown', failRestart: true, expected: 'unknown', recoverAfterRestart: true, queueWrite: true },
  { kind: 'unknown-with-atomic-receipt', commit: true, outcome: 'unknown' },
  { kind: 'unknown-with-missing-receipt', commit: true, outcome: 'unknown', missingReceipt: true, expected: 'unknown' },
  { kind: 'unknown-with-wrong-fingerprint', commit: true, outcome: 'unknown', wrongFingerprint: true, expected: 'unknown' },
  { kind: 'unknown-with-receipt-read-failure', commit: true, outcome: 'unknown', receiptReadFailure: true, expected: 'unknown' },
  { kind: 'committed-reload-first-fails', commit: true, reloadFailures: 1 },
  { kind: 'committed-reload-twice-fails', commit: true, reloadFailures: 2, expected: 'committed' },
  { kind: 'committed-reload-wrong-generation', commit: true, wrongRuntimeGeneration: true, expected: 'committed' }
];
for (const entry of ['legacy', 'cloud', 'cloud-package', 'money-file', 'money-legacy']) {
  testCases.push({ kind: entry + '-success', entry, commit: true },
    { kind: entry + '-committed-restart-failed', entry, commit: true, failRestart: true, expected: 'committed' },
    { kind: entry + '-unknown-restart-failed', entry, commit: true, outcome: 'unknown', failRestart: true, expected: 'unknown' });
}

async function scenario(spec) {
  const { kind } = spec, directory = path.join(root, kind); fs.mkdirSync(directory);
  const entry = spec.entry || 'file', physical = entry.startsWith('cloud'), guarded = physical || entry.startsWith('money');
  const marker = path.join(directory, 'committed-ledger-marker'), receiptFile = path.join(directory, 'atomic-maintenance-receipt.json');
  const recoveryFile = path.join(directory, 'local-admin-recovery-marker');
  fs.writeFileSync(marker, 'original'); fs.writeFileSync(recoveryFile, JSON.stringify({ answerHash: hash('isolated-answer'), recoveryCodeHash: hash('isolated-code'), failedAttempts: 3 }));
  const recoveryHashBefore = hash(fs.readFileSync(recoveryFile));
  const counters = { starts: 0, maintenance: 0, beforeReplace: 0, reloads: 0, receiptReads: 0, aiCancelled: 0, mobileInvalidated: 0, disposed: 0, broadcasts: 0, queuedWrites: 0 };
  const timers = [], diagnostics = [], hostRequire = Module.createRequire(facadePath);
  const contract = require('../src/shared/update-data-contract').contractForMode('v2');
  const app = { isPackaged: false, getVersion: () => '0.0.0-outcome-test', getAppPath: () => path.resolve(__dirname, '..'), getPath: () => directory, relaunch() {}, quit() {} };
  const user = { id: 1, username: 'admin', password: 'isolated-password-hash', roleId: 1 };
  const state = () => ({ __runtimeOnly: true, settings: { ledgerGeneration: fs.readFileSync(marker, 'utf8'), amountFormatVersion: 2 }, users: [user], roles: [{ id: 1 }], auditLog: [] });
  let releaseMaintenance, reachedMaintenance;
  const reached = new Promise(resolve => { reachedMaintenance = resolve; });
  const released = new Promise(resolve => { releaseMaintenance = resolve; });
  function poolFactory() {
    const number = ++counters.starts; let phase = 'starting';
    return {
      async start() {
        if (number === 2 && spec.failRestart) { phase = 'failed'; throw Object.assign(new Error('simulated replacement worker startup failure'), { code: 'TEST_WORKER_START_FAILED' }); }
        phase = 'running';
      },
      status: () => ({ state: phase, identity: { generation: fs.readFileSync(marker, 'utf8'), revision: 1 }, workers: [] }),
      async close() { phase = 'closed'; return { closed: true, unknownOperations: [] }; },
      async call(method) {
        if (method === 'queryMaintenanceReceipt') {
          counters.receiptReads++;
          if (spec.receiptReadFailure) throw new Error('simulated receipt read failure');
          return fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : null;
        }
        if (method === 'queryRuntimeState') return state();
        throw new Error('Unexpected pool call: ' + method);
      },
      async request(method) {
        if (method === 'queryLedgerGeneration') return { result: fs.readFileSync(marker, 'utf8'), committed: false };
        if (method === 'prepareBusinessBackupFile') return { result: { kind: 'prepared-business-backup-file', workDirectory: directory }, committed: false };
        assert.equal(method, 'queryRuntimeState'); counters.reloads++;
        if (counters.reloads <= (spec.reloadFailures || 0)) throw Object.assign(new Error('simulated runtime reload failure'), { code: 'TEST_RELOAD_FAILED', outcome: 'not-committed' });
        const next = state(); if (spec.wrongRuntimeGeneration) next.settings.ledgerGeneration = 'original';
        return { result: next, committed: false };
      }
    };
  }
  const moduleObject = { exports: {} };
  const context = vm.createContext({ Buffer, Uint8Array, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    process: { env: { ...process.env, BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_PACKAGE_PROBE: '0' }, argv: ['node', __filename], resourcesPath: directory } });
  const factory = new vm.Script(Module.wrap(facadeSource), { filename: facadePath }).runInContext(context);
  const mockRequire = name => {
    if (name === 'electron') return { app };
    if (name === './worker-pool') return { createStoreWorkerPool: poolFactory };
    if (name === '../shared/storage-paths') return { businessStorageRoot: () => directory };
    if (name === '../release-config') return { loadReleaseConfig: () => ({ dataContract: contract }) };
    if (name === '../store') return { disposeBusinessBackupWork() { counters.disposed++; } };
    if (name === './maintenance-worker') return { async runStoreMaintenanceTask(options) {
      counters.maintenance++;
      if (spec.beforeReplaceFailure) throw new Error('simulated rejection before replacement');
      await options.beforeReplace(); counters.beforeReplace++; reachedMaintenance();
      if (spec.queueWrite) await released;
      const result = spec.noResult ? undefined : { restored: true, ledgerGeneration: 'restored' };
      if (spec.commit) {
        fs.writeFileSync(marker, 'restored');
        if (options.operation && !spec.missingReceipt) fs.writeFileSync(receiptFile, JSON.stringify({ result, identity: { generation: 'restored', revision: 1 },
          fingerprint: spec.wrongFingerprint ? '0'.repeat(64) : options.operation.fingerprint, committed: true }));
      } else if (spec.differentSource) fs.writeFileSync(marker, 'different');
      if (spec.outcome) throw Object.assign(new Error('simulated maintenance ' + spec.outcome), { outcome: spec.outcome, operationId: options.operation?.id || crypto.randomUUID() });
      return result;
    } };
    return hostRequire(name);
  };
  factory(moduleObject.exports, mockRequire, moduleObject, facadePath, path.dirname(facadePath));
  const facade = moduleObject.exports, aiDataGrants = new Map([['old-ai-grant', { generation: 'original' }]]), mobileSessions = new Map([['old-mobile-session', 1]]);
  const recoveryDocuments = require('../src/recovery-document').createRecoveryDocumentStore({ getDesktopPath: () => directory });
  const handlers = new Map(), importPreviews = new Map(), packageFile = path.join(directory, 'isolated.bmrestore');
  fs.writeFileSync(packageFile, JSON.stringify({ format: 'BMRESTORE-V3', apiBaseUrl: 'https://isolated.invalid', token: 'isolated-confirmation-token', backupId: 'fixture' }));
  const cloud = { secure: { account: { id: 'isolated' } }, device: { installId: 'isolated' }, sessionEpoch: 1,
    hasFeature: () => true, status: () => ({ active: true }), request: async () => new Response('isolated-backup', { headers: { 'x-backup-original-bytes': '15' } }) };
  const cloudBackupService = require('../src/cloud-backup').createCloudBackupService({ cloudService: cloud, userDataPath: directory,
    getDatabasePath: () => path.join(directory, 'business-manager.sqlite'), restoreDatabaseFile: (...args) => facade.restoreDatabaseFileFromBackup(...args) });
  if (entry === 'cloud-package') global.fetch = async url => new URL(url).pathname.endsWith('/download')
    ? cloud.request() : Response.json({ ok: true });
  const main = vm.createContext({ crypto, desktopStore: facade, currentState: state(), currentRevision: 42,
    dataReplacementEpoch: 7, dataReplacementInProgress: false, dataReplacementRecoveryScheduled: false, acceptingStateWrites: true, stateWriteQueue: Promise.resolve(),
    assertTrustedIpcOrigin() {}, assertCloudBusinessAccess() {}, userDisabled: () => false, desktopAccessForUser: () => ({ admin: true, permissions: new Set() }),
    DESKTOP_SESSION_IDLE_MS: 3600000, DESKTOP_SESSION_ABSOLUTE_MS: 7200000, databaseReadAccessFingerprint: () => 'isolated-admin-access', cancelAiRequestsForSender() {},
    assertMutationRevision() {}, checkFileImportPermissions: async () => [], createAutomaticDatabaseBackup: async () => ({ path: 'isolated-safety-marker' }),
    trustedActorPayload: () => ({ actorId: 1, actor: 'admin' }), aiDataGrants,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, importPreviews, isolatedImportPreviews: new Map(),
    assertUpdateBusinessWriteAllowed() {}, checkRateLimit() {}, assertImportAuthPermission() {}, assertImportConfigurationPermission: async () => {},
    recordAuthorizationDenial: async () => {}, normalizeStateForPersist: value => structuredClone(value), backupDataSummary: () => ({}), appendMainAuditLog: (next, row) => next.auditLog.push(row),
    recoveryDocuments, systemAdminUserByUsername: username => username === user.username ? user : null,
    importStateAndAiSnapshot: (...args) => facade.importStateAndAiSnapshot(...args),
    cloudService: cloud, cloudBackupService, cloudStatusPayload: () => cloud.status(), AbortController,
    runOperationalTask: (_area, _operation, action) => action(), BrowserWindow: { fromWebContents: () => ({}) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [packageFile] }) },
    moneyMigrationTasks: { read: () => ({ sourceRevision: 1, sourceGeneration: 'original' }), restoreSnapshot: async () => ({
      record: { sourceFinanceIncluded: true }, ...(entry === 'money-file' ? { backup: { kind: 'business-backup-file' } } : { snapshot: { version: 4 } }) }) },
    queryDashboardRevision: async () => 1, queryBusinessBackupInfo: async () => ({}),
    cancelAllAiRequests() { counters.aiCancelled++; }, mobileServer: { invalidateAllSessions() { counters.mobileInvalidated++; mobileSessions.clear(); } },
    broadcastStateUpdate() { counters.broadcasts++; }, broadcastToAuthenticatedWindows() {}, sanitizeSensitivePayload: value => value,
    authError: (code, message, status) => Object.assign(new Error(message), { code, status }),
    recordOperationalFailure: (...args) => diagnostics.push(args.map(value => value instanceof Error ? value.message : value)),
    diagnostics: { error: (...args) => diagnostics.push(args), write: (...args) => diagnostics.push(args) },
    app, performanceTrace: { run: (_name, _metadata, action) => action() },
    lifecycle: { setTimeout(fn, ms, label) { timers.push({ fn, ms, label }); }, setInterval() { return 1; }, clearTimer() {} },
    loadState: () => facade.loadState(), queryLedgerGeneration: () => facade.queryLedgerGeneration()
  });
  main.stateWithRevision = () => ({ ...main.currentState, revision: main.currentRevision });
  vm.runInContext(extract('const dataReplacementContinuations = new WeakMap();', '\nlet dataReplacementRecoveryScheduled')
    + extract('const desktopLoginTokens = new Map();', '\nconst recoveryDocuments')
    + extract('function desktopSession(', '\nfunction sanitizedUser')
    + extract('function captureDatabaseReadSession(', '\nfunction databaseReadAccessFingerprint')
    + extract('function restoreOperationGuard(', '\nfunction desktopSession')
    + extract('function withRecoveryDocument(', '\nfunction normalizeRecoveryCode')
    + extract('function disposeImportPreviewWork(', '\nasync function checkFileImportPermissions')
    + extract('async function commitFileImportPreview(', '\nfunction backupDataSummary')
    + extract('function runStateWrite(', '\nfunction broadcastCloudStatus')
    + extract('desktopStore.configureDesktopStore({', '\nconst registerIpcWithStoreContext')
    + extract('const registerIpcWithStoreContext =', '\napp.whenReady().then')
    + extract('  ipcMain.handle("app:commit-import",', '\n  ipcMain.handle("app:import-data",')
    + extract('  ipcMain.handle("cloud:backup-restore",', '\n  ipcMain.handle("update:status",')
    + extract('  for(const operation of [', '\n  ipcMain.handle("db:health-check",')
    + '\nglobalThis.testSessions = desktopSessions;', main);
  const event = { sender: { id: 1, send() {}, isDestroyed: () => false } };
  main.testSessions.set(1, { username: 'admin', passwordHash: user.password, createdAt: Date.now(), sessionGeneration: 'isolated-old-session' });
  const recoveryDocument = main.withRecoveryDocument(event, { recoveryCode: 'BM-ABCDE-FGHJK-LMNPQ-RSTUV' }, 'local', 'admin');
  importPreviews.set('isolated-preview', { senderId: 1, createdAt: Date.now(), baseRevision: 42, state: state(), report: { fileName: 'fixture.json', blockingErrors: [] } });
  // Exercise the actual IPC context builder for the direct file helper too.
  main.ipcMain.handle('test:file-import', incoming => main.commitFileImportPreview(incoming,
    { baseRevision: 42, preparedFile: { kind: 'prepared-business-backup-file', workDirectory: directory }, report: { fileName: 'isolated-fixture.json' } }));
  await facade.startStoreWorkers();
  let failure, queuedFailure;
  const invoke = () => entry === 'legacy' ? handlers.get('app:commit-import')(event, { previewToken: 'isolated-preview' })
    : physical ? handlers.get(entry === 'cloud' ? 'cloud:backup-restore' : 'cloud:restore-package')(event, { backupId: 'fixture' })
    : entry.startsWith('money') ? handlers.get('db:money-migration-restore')(event, { taskId: 'isolated-task', taskRevision: 1, confirmed: true })
    : handlers.get('test:file-import')(event);
  const attempt = invoke();
  const completed = attempt.catch(error => { failure = error; });
  let queued;
  if (spec.queueWrite) {
    await Promise.race([reached, completed.then(() => { throw failure || new Error('Import completed before the controlled maintenance boundary.'); })]);
    queued = main.runStateWrite(() => { counters.queuedWrites++; }).catch(error => { queuedFailure = error; });
    releaseMaintenance();
  }
  await completed; await queued;
  let oldSessionError;
  try { main.desktopSession(event, 'dataManage'); } catch (error) { oldSessionError = error; }
  let recoveryDocumentError;
  try { recoveryDocuments.save(1, recoveryDocument.recoveryDocumentToken); } catch (error) { recoveryDocumentError = error; }
  const journal = require('../src/store/operation-journal').createOperationJournal(directory);
  const observation = { kind, marker: fs.readFileSync(marker, 'utf8'), error: failure ? { code: failure.code, message: failure.message, outcome: failure.outcome } : null,
    replacementBlocked: main.dataReplacementInProgress, acceptingWrites: main.acceptingStateWrites, epoch: main.dataReplacementEpoch,
    currentStateGeneration: main.currentState.settings.ledgerGeneration, poolState: facade.storeWorkerStatus().state,
    pendingTickets: journal.pending().length, oldSessionError: oldSessionError?.code || null, oldAiGrants: aiDataGrants.size, oldMobileSessions: mobileSessions.size,
    staleRecoveryDocumentError: recoveryDocumentError?.code || null,
    counters, scheduledRecovery: timers.map(value => value.label), queuedWriteError: queuedFailure?.code || null,
    pendingCloudConfirmations: cloudBackupService.pendingRestoreConfirmations().length,
    localAdminRecoveryUnchanged: hash(fs.readFileSync(recoveryFile)) === recoveryHashBefore };
  captured.set(kind, observation);
  try {
    assert.equal(observation.localAdminRecoveryUnchanged, true, 'Session invalidation must not change local administrator recovery data.');
    assert.equal(counters.maintenance, 1, 'A failed follow-up must never replay the import.');
    assert.equal(counters.disposed, entry === 'file' || entry === 'money-file' ? 1 : 0);
    if (!spec.expected) {
      assert.ifError(failure); assert.equal(observation.marker, 'restored'); assert.equal(observation.replacementBlocked, false);
      assert.equal(observation.acceptingWrites, true); assert.equal(observation.currentStateGeneration, 'restored'); assert.equal(observation.pendingTickets, 0);
      assert.equal(observation.oldSessionError, 'AUTH_REQUIRED');
      assert.equal(counters.reloads, spec.reloadFailures ? 2 : 1);
    } else if (spec.expected === 'not-committed') {
      assert.equal(failure?.outcome, 'not-committed'); assert.equal(observation.marker, 'original'); assert.equal(observation.replacementBlocked, false);
      assert.equal(observation.acceptingWrites, true); assert.equal(observation.pendingTickets, 0); assert.equal(observation.oldSessionError, null);
      assert.equal(observation.epoch, 7); assert.equal(counters.reloads, 0); assert.equal(counters.aiCancelled, 0);
      assert.equal(recoveryDocumentError, undefined, 'A proved rollback preserves the original local recovery document capability.');
    } else {
      assert.equal(failure?.outcome, spec.expected);
      assert.equal(observation.replacementBlocked, true, 'An applied or unresolved replacement must not reopen the old UI session.');
      assert.equal(observation.acceptingWrites, false, 'Do not admit writes while a committed/unknown replacement cannot reload.');
      assert.equal(observation.oldSessionError, 'DATA_REPLACEMENT_IN_PROGRESS'); assert.equal(main.testSessions.size, 0);
      assert.equal(timers.length, 1, 'Schedule one controlled recovery, even if two reload attempts fail.');
      if (spec.expected === 'committed') { assert.equal(observation.marker, 'restored'); assert.equal(observation.pendingTickets, 0); }
      else assert.equal(observation.pendingTickets, physical ? 0 : 1, 'Unresolved import admissions must survive for startup reconciliation.');
      if (spec.reloadFailures || spec.wrongRuntimeGeneration) assert.equal(counters.reloads, 2);
    }
    if (spec.expected !== 'not-committed') {
      assert.equal(observation.epoch, guarded ? 9 : 8); assert.equal(observation.oldAiGrants, 0); assert.equal(observation.oldMobileSessions, 0);
      assert.equal(counters.aiCancelled, guarded ? 2 : 1); assert.equal(counters.mobileInvalidated, 1);
      assert.equal(recoveryDocumentError?.code, 'RECOVERY_DOCUMENT_EXPIRED', 'A previous-ledger recovery document capability cannot export after replacement.');
    }
    if (spec.queueWrite) { assert.equal(counters.queuedWrites, 0); assert.equal(queuedFailure?.code, 'RESTORE_RECOVERY_REQUIRED'); }
    if (entry === 'cloud-package') assert.equal(observation.pendingCloudConfirmations, spec.expected === 'unknown' ? 1 : 0);
    if (spec.recoverAfterRestart) {
      await facade.closeStoreWorkers(); await facade.startStoreWorkers();
      const restored = await facade.withStoreRequestContext({ system: true }, () => facade.loadState());
      observation.afterRestart = { pendingTickets: journal.pending().length, generation: restored.settings.ledgerGeneration, maintenanceCalls: counters.maintenance };
      assert.equal(observation.afterRestart.pendingTickets, 0); assert.equal(observation.afterRestart.generation, 'restored'); assert.equal(counters.maintenance, 1);
      assert.equal(main.testSessions.size, 0, 'Reconciled tickets cannot restore old authenticated sessions.');
    }
    return observation;
  } finally { await facade.closeStoreWorkers(); global.fetch = originalFetch; }
}

withTimeout((async () => {
  for (const spec of testCases) {
    try { observations.push({ ...await scenario(spec), passed: true }); }
    catch (error) { observations.push({ ...(captured.get(spec.kind) || { kind: spec.kind }), passed: false, assertion: error.stack }); }
  }
  assert(observations.every(value => value.passed), observations.filter(value => !value.passed).map(value => value.kind + ': ' + value.assertion).join('\n'));
  console.log('IMPORT_COMMIT_OUTCOME_TEST_PASS ' + observations.length);
})(), 30000).catch(error => { console.error(error?.stack || error); process.exitCode = 1; }).finally(() => {
  if (reportPath) { fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify({
    at: new Date().toISOString(), actualFacadeAndMainHandlers: true, actualSessionGuardsAndOperationJournal: true,
    replacedBoundaries: ['Electron environment', 'worker startup and receipt responses', 'maintenance action uses an isolated disk marker'],
    sourceHashesBefore: { main: hash(mainSource), facade: hash(facadeSource) },
    sourceHashesAfter: { main: hash(fs.readFileSync(mainPath)), facade: hash(fs.readFileSync(facadePath)) }, observations
  }, null, 2) + '\n'); }
  const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert(path.basename(resolved).startsWith('business-manager-import-outcome-'));
  global.fetch = originalFetch;
  fs.rmSync(resolved, { recursive: true, force: true });
});
