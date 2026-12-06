'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function argument(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}
function repositoryRoot() {
  for (const beginning of [argument('--repo', process.cwd()), __dirname]) {
    let candidate = path.resolve(beginning);
    for (;;) {
      if (fs.existsSync(path.join(candidate, 'src/store/desktop-store.js')) && fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  throw new Error('Run from the repository or provide --repo.');
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function resultOf(promise) {
  return Promise.resolve(promise).then(value => ({ ok: true, value }), error => {
    const result = { ok: false, error: { code: error.code, message: error.message, outcome: error.outcome, operationId: error.operationId,
      ...(error.cause ? { cause: { code: error.cause.code, message: error.cause.message, outcome: error.cause.outcome } } : {}) } };
    Object.defineProperty(result, 'rawError', { value: error });
    return result;
  });
}
function deadline(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Control deadline expired.'), { code: 'CONTROL_DEADLINE' })), milliseconds);
  })]).finally(() => clearTimeout(timer));
}
function loadCommonJs(source, filename, overrides = {}) {
  const actualRequire = createRequire(filename), output = { exports: {} };
  const localRequire = name => Object.hasOwn(overrides, name) ? overrides[name] : actualRequire(name);
  const localProcess = Object.create(process);
  localProcess.env = { ...process.env, BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_PACKAGE_PROBE: '0', BUSINESS_MANAGER_PERFORMANCE_DIR: '' };
  localProcess.argv = ['node', filename];
  const factory = vm.runInThisContext('(function(require,module,exports,__filename,__dirname,process){\n' + source + '\n})', { filename });
  factory(localRequire, output, output.exports, filename, path.dirname(filename), localProcess);
  return output.exports;
}
const quietTrace = { enabled: false, measure: (_, callback) => callback(), measureAsync: (_, callback) => callback(),
  run: (_, fields, callback) => callback(), epochNow: () => Date.now(), record: () => {}, label: String };

function sourcesFrom(root) {
  const paths = { facade: path.join(root, 'src/store/desktop-store.js'), pool: path.join(root, 'src/store/worker-pool.js'),
    runtime: path.join(root, 'src/store/worker-runtime.js'), main: path.join(root, 'src/main.js') };
  const explicitFacade = argument('--facade-source');
  if (explicitFacade) paths.facade = path.resolve(explicitFacade);
  const bytes = Object.fromEntries(Object.entries(paths).map(([key, file]) => [key, fs.readFileSync(file)]));
  const text = Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, value.toString('utf8')]));
  const start = text.main.indexOf('function captureReportExportSession('), end = text.main.indexOf('function databaseReadAccessFingerprint(', start);
  assert(start >= 0 && end > start, 'Main must expose the captured session guard helper.');
  return { paths, text, guard: text.main.slice(start, end), hashes: {
    ...Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, digest(value)])),
    guard: digest(text.main.slice(start, end)), fixture: digest(fs.readFileSync(__filename)),
    adapter: digest(fs.readFileSync(path.join(__dirname, '../controlled-memory-adapter.cjs')))
  } };
}

function createControl(suite, options) {
  const { root, sources, evidenceDirectory } = suite;
  const protocol = require(path.join(root, 'src/store/rpc-protocol.js'));
  const gates = Object.fromEntries(['mutation', 'unknown', 'startup', 'recoveryClose', 'maintenance', 'direct', 'maintenanceRelease', 'directRelease', 'watchdog'].map(name => [name, deferred()]));
  gates.watchdog.promise.catch(() => {});
  const model = { identity: { generation: 'controlled-ledger', revision: 0 }, tickets: new Map(), receipts: new Map(), pools: [], workers: [], tasks: [],
    events: [], recovered: [], undelivered: [], authReads: [], externalCloses: [], executions: 0, adapterClosures: 0, directCalls: 0, maintenanceCalls: 0,
    maintenanceCompletions: 0, originalOperationId: null };
  const sessions = new Map([[42, { user: { id: 1 }, access: { admin: true }, sessionGeneration: 'desktop-old' }]]);
  const captureFactory = vm.runInThisContext('(function(desktopSession,desktopSessions,dataReplacementEpoch,databaseReadAccessFingerprint,authError){'
    + sources.guard + '\nreturn captureReportExportSession;})');
  const capture = captureFactory(() => {
    if (!sessions.has(42)) throw protocol.rpcError('AUTH_REQUIRED', 'Control desktop session was logged out.', { status: 401 });
    return sessions.get(42);
  }, sessions, 0, () => 'unchanged-authority', protocol.rpcError);
  const guard = capture({ sender: { id: 42 } }, 'aiAssistant');
  const record = (phase, value = {}) => model.events.push({ phase, ...value });
  const bounded = promise => Promise.race([promise, gates.watchdog.promise]);
  let facade, heldMutation = null, heldStartup = null, startupReleased = false, writePromise = null;
  const answer = (entry, message, value, error = null) => entry.worker.postMessage({ type: 'recovery-control-response', id: message.id, ...(error ? { error } : { value }) });
  function broker(entry, message) {
    if (message?.type !== 'recovery-control-request') return;
    if (message.kind === 'initialize' || message.kind === 'identity') {
      if (message.kind === 'initialize' && entry.poolOrdinal > 0 && options.failRecoveryStartup) {
        record('startup-failed', { poolOrdinal: entry.poolOrdinal });
        answer(entry, message, null, { code: 'CONTROL_RECOVERY_START_FAILED', message: 'Injected startup failure.', outcome: 'not-committed' });
      } else if (message.kind === 'initialize' && entry.poolOrdinal > 0 && entry.role === 'writer' && options.holdRecoveryStartup && !startupReleased) {
        heldStartup = { entry, message }; record('replacement-startup-held'); gates.startup.resolve();
      } else answer(entry, message, { ...model.identity });
    } else if (message.kind === 'receipt') {
      const ticket = message.value, receipt = model.receipts.get(ticket.id || ticket.operationId);
      const matching = receipt && receipt.actorKey === ticket.actorKey && (ticket.maintenance || receipt.generation === ticket.generation) ? receipt : null;
      answer(entry, message, matching);
    } else if (message.kind === 'mutation') {
      model.executions++; assert.equal(model.executions, 1, 'The original write must never be replayed.');
      const value = message.value, result = { staged: true, runId: 'controlled-run' };
      model.originalOperationId = value.operation.id;
      if (options.commit) {
        model.identity.revision++;
        model.receipts.set(value.operation.id, { fingerprint: value.operation.fingerprint, method: value.method, generation: model.identity.generation,
          actorKey: value.actorKey, identity: { ...model.identity }, result });
      }
      heldMutation = { entry, message, response: { result, identity: { ...model.identity }, committed: options.commit === true } };
      record(options.commit ? 'atomic-memory-commit-held' : 'precommit-held', { actorKey: value.actorKey, sessionGeneration: value.context.sessionGeneration });
      gates.mutation.resolve();
    } else if (message.kind === 'auth-read') {
      model.authReads.push({ poolOrdinal: entry.poolOrdinal, userId: message.value.userId, afterExplicitClose: model.externalCloses.length > 0 });
      answer(entry, message, { ok: true });
    } else if (message.kind === 'adapter-close') { model.adapterClosures++; answer(entry, message, { closed: true }); }
    else throw new Error('Unexpected control broker request: ' + message.kind);
  }
  const poolApi = loadCommonJs(sources.text.pool, path.join(root, 'src/store/worker-pool.js'), { '../performance-trace': quietTrace });
  const poolFactory = configuration => {
    const poolOrdinal = model.pools.length; record('pool-created', { poolOrdinal, afterExplicitClose: model.externalCloses.length > 0 });
    const created = poolApi.createStoreWorkerPool({ ...configuration, adapterModule: path.join(__dirname, '../controlled-memory-adapter.cjs'), startupTimeoutMs: 4000,
      workerFactory(file, configuration) {
        const worker = new Worker(sources.paths.runtime, { ...configuration, env: { ...process.env, BUSINESS_MANAGER_PERFORMANCE_DIR: '' } });
        const entry = { worker, poolOrdinal, role: configuration.workerData.role, epoch: configuration.workerData.epoch, exited: false, exitCode: null };
        model.workers.push(entry);
        worker.on('message', message => { try { broker(entry, message); } catch (error) { gates.watchdog.reject(error); void worker.terminate(); } });
        worker.on('exit', code => { entry.exited = true; entry.exitCode = code; });
        return worker;
      } });
    model.pools.push(created); return created;
  };
  const directStore = new Proxy({}, { get(target, name) {
    if (name !== 'loadState' || !options.allowForceLoad) throw new Error('Production Store must never load in a recovery control.');
    return async () => {
      model.directCalls++; record('force-load-held'); gates.direct.resolve(); await gates.directRelease.promise;
      if (options.failForceLoad) throw protocol.rpcError('CONTROL_FORCE_LOAD_FAILED', 'Injected direct-load failure.');
      return { __runtimeOnly: true, users: [], settings: { ledgerGeneration: model.identity.generation } };
    };
  } });
  const maintenance = { async runStoreMaintenanceTask(request) {
    model.maintenanceCalls++; record('maintenance-held', { method: request.method }); gates.maintenance.resolve(); await gates.maintenanceRelease.promise;
    request.assertCurrent?.();
    if (options.failMaintenance) throw protocol.rpcError('CONTROL_MAINTENANCE_FAILED', 'Injected maintenance failure.');
    await request.beforeReplace?.();
    const result = { maintenanceCompleted: true, method: request.method };
    if (request.operation) {
      model.identity.revision++;
      model.receipts.set(request.operation.id, { fingerprint: request.operation.fingerprint, method: request.method, actorKey: request.operation.actorKey,
        generation: model.identity.generation, identity: { ...model.identity }, result });
    }
    model.maintenanceCompletions++;
    return result;
  } };
  facade = loadCommonJs(sources.text.facade, path.join(root, 'src/store/desktop-store.js'), {
    electron: { app: { getPath: () => evidenceDirectory, getAppPath: () => root, getVersion: () => 'recovery-control', isPackaged: false } },
    './worker-pool': { createStoreWorkerPool: poolFactory }, '../store': directStore, './maintenance-worker': maintenance,
    './operation-journal': { createOperationJournal: () => ({ prepare: ticket => { assert(!model.tickets.has(ticket.id)); model.tickets.set(ticket.id, { ...ticket }); },
      pending: () => [...model.tickets.values()], finish: id => model.tickets.delete(id) }) },
    '../shared/storage-paths': { businessStorageRoot: () => evidenceDirectory }, '../release-config': { loadReleaseConfig: () => ({ dataContract: {} }) }
  });
  const control = {
    options, model, gates, facade, facts: {}, bounded,
    async start() { await bounded(facade.startStoreWorkers()); },
    async startWrite(actor = 'ai-system') {
      const context = actor === 'ai-system' ? { system: true, actorKey: 'system:ai-assessment', background: true, assertCurrent: guard }
        : { authority: { type: 'desktop', userId: 1, fingerprint: 'controlled-authority' }, actorKey: 'desktop:1', sessionGeneration: 'desktop-old', ledgerEpoch: 0, assertCurrent: guard };
      writePromise = resultOf(facade.withStoreRequestContext(context, () => facade.mutateAiStore('reminder-run-stage', { runId: 'controlled-run', rows: [] })));
      writePromise.then(result => record('original-write-returned', { outcome: result.error?.outcome }));
      model.tasks.push(writePromise); await bounded(gates.mutation.promise);
    },
    revoke() { sessions.delete(42); facade.invalidateStoreRequests('desktop-old'); },
    async waitUnknown() { await bounded(gates.unknown.promise); await new Promise(resolve => setImmediate(resolve)); },
    releaseMutation() { if (heldMutation) { answer(heldMutation.entry, heldMutation.message, heldMutation.response); heldMutation = null; } },
    async writeResult() { return bounded(writePromise); },
    releaseStartup() { startupReleased = true; if (heldStartup) { answer(heldStartup.entry, heldStartup.message, { ...model.identity }); heldStartup = null; } },
    read(id = 10, stale = false) {
      const context = stale ? { authority: { type: 'desktop', userId: 1, fingerprint: 'controlled-authority' }, actorKey: 'desktop:1',
        sessionGeneration: 'desktop-old', ledgerEpoch: 0, assertCurrent: guard } : { system: true, actorKey: 'system:auth-control:' + id };
      const promise = resultOf(facade.withStoreRequestContext(context, () => facade.queryAdminRecoveryStatus(id)));
      model.tasks.push(promise); return promise;
    },
    close(reason = 'explicit-control') {
      const entry = { reason }; model.externalCloses.push(entry); record('explicit-close-requested', { reason });
      const promise = resultOf(facade.closeStoreWorkers({ timeoutMs: 5000, cancelReads: true })).then(result => {
        entry.result = result; entry.stateAtReturn = facade.storeWorkerStatus().state; record('explicit-close-returned', { reason, state: entry.stateAtReturn }); return result;
      });
      model.tasks.push(promise); return promise;
    },
    async startMaintenance(method) {
      const promise = resultOf(facade.withStoreRequestContext({ system: true, actorKey: 'system:maintenance-control' }, () => facade[method]({ controlled: true })));
      model.tasks.push(promise); control.maintenancePromise = promise; await bounded(gates.maintenance.promise);
    },
    async startForceLoad() {
      const promise = resultOf(facade.loadState(true)); model.tasks.push(promise); control.forceLoadPromise = promise; await bounded(gates.direct.promise);
    },
    async pause() { await delay(25); },
    snapshot() { return { ...control.facts, stateBeforeCleanup: facade.storeWorkerStatus().state, poolsCreated: model.pools.length,
      executions: model.executions, authReads: model.authReads, ticketsRemaining: model.tickets.size, receiptsPresent: model.receipts.size,
      recovered: model.recovered, undelivered: model.undelivered, directCalls: model.directCalls, maintenanceCalls: model.maintenanceCalls,
      maintenanceCompletions: model.maintenanceCompletions, originalOperationId: model.originalOperationId,
      externalCloses: model.externalCloses, events: model.events }; }
  };
  facade.configureDesktopStore({
    onUnknownWrite(value) {
      record('dispatch-aborted', { reason: value.reason });
      if (options.closeBeforeRecovery) control.hookClosePromise = control.close('unknown-hook-before-recovery');
      gates.unknown.resolve();
    }, onRecoveredOperations(values) {
      model.recovered.push(...values);
      if (options.closeAfterStartupReceipt) queueMicrotask(() => {
        control.hookClosePromise = control.close('after-startup-receipt-before-write-delivery'); gates.recoveryClose.resolve();
      });
    }, onUndeliveredCommit: value => model.undelivered.push(value.operationId), onRuntimeState: () => {}
  });
  const watchdog = setTimeout(() => {
    gates.watchdog.reject(Object.assign(new Error('Recovery control watchdog expired.'), { code: 'CONTROL_WATCHDOG' }));
    for (const entry of model.workers) if (!entry.exited) void entry.worker.terminate();
  }, 8000);
  control.cleanup = async () => {
    clearTimeout(watchdog); control.releaseMutation(); control.releaseStartup(); gates.maintenanceRelease.resolve(); gates.directRelease.resolve();
    const errors = [];
    await deadline(Promise.allSettled(model.tasks), 2000).catch(error => errors.push(error.message));
    await deadline(resultOf(facade.closeStoreWorkers({ timeoutMs: 1000, cancelReads: true })), 2000).then(result => {
      if (!result.ok || result.value.closed !== true) errors.push(result.error?.message || 'Facade close was not acknowledged.');
    }).catch(error => errors.push(error.message));
    const forced = model.workers.filter(entry => !entry.exited);
    if (forced.length) errors.push('Workers remained alive after acknowledged cleanup close.');
    await Promise.allSettled(forced.map(entry => entry.worker.terminate()));
    return { errors, adapterClosures: model.adapterClosures, actualWorkerExits: model.workers.map(({ poolOrdinal, role, epoch, exited, exitCode }) => ({ poolOrdinal, role, epoch, exited, exitCode })) };
  };
  return control;
}

function createSuite(name) {
  const root = repositoryRoot(), sources = sourcesFrom(root);
  const providedDirectory = argument('--evidence-dir');
  const evidenceDirectory = providedDirectory ? path.resolve(providedDirectory) : fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-recovery-'));
  fs.mkdirSync(evidenceDirectory, { recursive: true });
  const suite = { name, root, sources, evidenceDirectory, results: [] };
  suite.test = async (label, options, run) => {
    const control = createControl(suite, options), startedAt = Date.now(); let error = null;
    try { await run(control); } catch (failure) { error = { code: failure.code, message: failure.message, stack: failure.stack }; }
    const facts = control.snapshot(), cleanup = await control.cleanup();
    if (!error && cleanup.errors.length) error = { code: 'CONTROL_CLEANUP_FAILED', message: cleanup.errors.join('; ') };
    assert(cleanup.actualWorkerExits.every(worker => worker.exited), 'Every actual Worker must exit.');
    suite.results.push({ name: label, ok: !error, error, facts, cleanup, durationMs: Date.now() - startedAt });
  };
  suite.finish = runnerFile => {
    const changedSources = Object.entries(sources.paths).filter(([key, file]) => digest(fs.readFileSync(file)) !== sources.hashes[key]).map(([key]) => key);
    const result = { ok: suite.results.every(test => test.ok) && changedSources.length === 0, suite: name, root,
      scope: 'Current production facade/pool/runtime and bounded Main guard with private in-memory adapter, no production Store, GUI, network or SQLite writes.',
      sourceHashes: { ...sources.hashes, runner: digest(fs.readFileSync(runnerFile)) }, changedSources, tests: suite.results };
    const output = path.join(evidenceDirectory, name + '.json');
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    process.stdout.write(JSON.stringify({ ok: result.ok, artifact: output, sourceHashes: result.sourceHashes, changedSources,
      tests: suite.results.map(test => ({ name: test.name, ok: test.ok, error: test.error?.message, stateBeforeCleanup: test.facts.stateBeforeCleanup,
        writeOutcome: test.facts.write?.error?.outcome, poolsCreated: test.facts.poolsCreated, authReads: test.facts.authReads.length,
        actualWorkerExits: test.cleanup.actualWorkerExits.length })) }, null, 2) + '\n');
    if (!result.ok) process.exitCode = 1;
    return result;
  };
  return suite;
}
module.exports = { createSuite, resultOf, assert };
