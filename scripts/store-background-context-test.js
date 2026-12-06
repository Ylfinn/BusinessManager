'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), Module = require('node:module'), vm = require('node:vm');
const repository = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-background-context-'));
process.env.BUSINESS_MANAGER_USER_DATA = root; process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0';
const originalLoad = Module._load, requests = [], pools = [];
const app = { isPackaged: false, getVersion: () => 'test', getAppPath: () => repository, getPath: () => root };
Module._load = function(name, parent, ...args) {
  if (name === 'electron') return { app };
  const loaded = originalLoad.call(this, name, parent, ...args);
  if (name === './worker-pool' && parent?.filename === path.join(repository, 'src/store/desktop-store.js')) return { ...loaded, createStoreWorkerPool(options) {
    const pool = loaded.createStoreWorkerPool({ ...options, adapterModule: path.join(__dirname, 'fixtures/store-background-context-adapter.cjs'), environment: { testDirectory: root }, requestTimeoutMs: 300 });
    const request = pool.request.bind(pool); pool.request = (method, args, options) => { requests.push({ method, args, options }); return request(method, args, options); };
    pools.push(pool); return pool;
  } };
  return loaded;
};
const store = require('../src/store/desktop-store');
const waitFor = async check => { const deadline = Date.now() + 5000; while (!check()) { if (Date.now() > deadline) throw new Error('Barrier timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
const release = gate => fs.writeFileSync(path.join(root, 'release-' + gate), 'release');
let backup, scan;
(async () => {
  try {
    await store.startStoreWorkers();
    backup = store.createAutomaticDatabaseBackup('test'); backup.catch(() => {});
    await waitFor(() => fs.existsSync(path.join(root, 'backup-started')));
    const main = fs.readFileSync(path.join(repository, 'src/main.js'), 'utf8'), functionSource = main.match(/async function evaluateAiReminders\([^]*?\n\}/); assert(functionSource);
    const context = { currentState: { __runtimeOnly: true }, desktopStore: store, createAiBusinessQueries: () => ({ runReminders: () => store.queryDatabaseList({ module: 'aiArrearsReminders' }) }) };
    vm.createContext(context); vm.runInContext(functionSource[0], context);
    scan = context.evaluateAiReminders({}, () => {}); scan.catch(() => {});
    await waitFor(() => requests.some(request => request.args[0]?.module === 'aiArrearsReminders'));
    const ai = requests.find(request => request.args[0]?.module === 'aiArrearsReminders');
    assert.equal(ai.options.background, true); assert.equal(ai.options.workerId, 'reader:1'); assert(ai.options.timeoutMs > 5000, 'A trusted background scan may wait behind the backup');
    const foreground = await Promise.all([1, 2, 3].map(id => store.queryDatabaseList({ module: 'orders', id, background: true, filters: { background: true } })));
    assert.deepEqual(foreground.map(row => row.id), [1, 2, 3]);
    assert(!fs.existsSync(path.join(root, 'ai-started')), 'The AI scan remains queued behind the background backup, not on the interactive reader');
    assert(requests.filter(request => request.args[0]?.module === 'orders').every(request => !request.options.background && request.options.timeoutMs === undefined), 'Renderer data cannot opt out of the foreground deadline');
    await new Promise(resolve => setTimeout(resolve, 350));
    release('backup'); await backup; await waitFor(() => fs.existsSync(path.join(root, 'ai-started')));
    const duringScan = await store.queryDatabaseList({ module: 'orders', id: 4 }); assert.equal(duringScan.id, 4);
    const authority = { type: 'desktop', userId: 12, fingerprint: 'unchanged' };
    const preserved = store.withStoreRequestContext({ authority, actorKey: 'desktop:12', sessionGeneration: 'session-12' }, () => store.withBackgroundStoreRequestContext(() => store.queryAiStore('source-snapshot')));
    preserved.catch(() => {});
    // The metadata call is behind the held AI task too, so release it before
    // awaiting; authority assertions below inspect the captured immutable args.
    release('ai'); await Promise.all([scan, preserved]);
    const last = requests.at(-1); assert.deepEqual(last.options.context.authority, authority); assert.equal(last.options.context.sessionGeneration, 'session-12');
    console.log('STORE_BACKGROUND_CONTEXT_PASS', JSON.stringify({ root, foreground: foreground.map(row => row.threadId), aiWorker: fs.readFileSync(path.join(root, 'ai-started'), 'utf8'), queuedTimeoutMs: ai.options.timeoutMs }));
  } finally {
    release('backup'); release('ai'); await Promise.allSettled([backup, scan]); await store.closeStoreWorkers({ cancelReads: true }); Module._load = originalLoad;
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
