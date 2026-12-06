'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), Module = require('node:module');
const assert = require('node:assert/strict');
const repository = path.resolve(__dirname, '..');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require(path.join(repository, 'vendor/test-runner/node_modules/electron')),
    [__filename, '--native'], { cwd: repository, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 90000 });
  process.exit(result.status ?? 1);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fixture-maintenance-'));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1',
  BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: process.argv.includes('--native') ? '0' : '1',
  BUSINESS_MANAGER_NEW_LEDGER_V2: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0' });
delete process.env.BUSINESS_MANAGER_RELEASE_CONFIG;
const load = Module._load;
Module._load = function (name, parent, isMain) {
  if (name === 'electron') return { app: { getPath: () => root, getAppPath: () => repository, getVersion: () => '0.1.58', isPackaged: false } };
  return load.call(this, name, parent, isMain);
};
const facade = require('../src/store/desktop-store');
const report = { root, native: process.argv.includes('--native'), checks: [], passed: false, gui: false };
const check = async (name, run) => { await run(); report.checks.push({ name, passed: true }); };
let timer;
const run = (async () => {
  const state = await facade.loadState(true);
  assert.equal(state.settings.amountFormatVersion || 1, 1, 'Fixture must use a real legacy V1 ledger');
  await facade.startStoreWorkers();
  const epochs = facade.storeWorkerStatus().workers.map(row => row.epoch);
  await check('running normal full-state save is forbidden before maintenance starts', async () => {
    await assert.rejects(facade.saveState(state), { code: 'FULL_STATE_SAVE_FORBIDDEN' });
    assert.deepEqual(facade.storeWorkerStatus().workers.map(row => row.epoch), epochs);
  });
  const customerId = Math.max(0, ...state.customers.map(row => Number(row.id))) + 1;
  state.customers.push({ id: customerId, name: 'Maintenance fixture customer', salesRep: state.salesReps[0].name,
    returnBalance: 0, commissionBalance: 0 });
  let approvals = 0;
  await check('fixture-only save runs in maintenance and reaches SQLite once', async () => {
    const result = await facade.withStoreRequestContext({ system: true, actorKey: 'system:fixture-maintenance' },
      () => facade.saveState(state, { fixtureReset: true, beforeReplace: async () => { approvals++; } }));
    assert.equal(result.storage, 'sqlite'); assert.equal(approvals, 1);
    assert(facade.storeWorkerStatus().workers.every((row, index) => row.epoch !== epochs[index]));
    const list = await facade.queryDatabaseList({ module: 'customerManage', page: 1, pageSize: 100 });
    assert(list.rows.some(row => row.id === customerId && row.name === 'Maintenance fixture customer'));
  });
  await check('fixture allowance is checked again in the trusted facade', async () => {
    process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '0';
    try { await assert.rejects(facade.saveState(state, { fixtureReset: true }), { code: 'FULL_STATE_SAVE_FORBIDDEN' }); }
    finally { process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1'; }
  });
  await check('cancelled before-replace callback cannot commit fixture replacement', async () => {
    const jsonPath = facade.getJsonStorePath();
    assert.equal(fs.existsSync(jsonPath), false);
    const previousJsonFallback = process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK;
    process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK = '1';
    let entered, release, taskId;
    const gate = new Promise(resolve => release = resolve);
    const reached = new Promise(resolve => entered = resolve);
    const changed = structuredClone(state);
    changed.customers.push({ id: customerId + 1, name: 'Cancelled fixture customer', salesRep: state.salesReps[0].name,
      returnBalance: 0, commissionBalance: 0 });
    const pending = facade.withStoreRequestContext({ system: true, actorKey: 'system:fixture-cancel', sessionGeneration: 'fixture-owner' },
      () => facade.saveState(changed, { fixtureReset: true, onProgress: value => { taskId = value.taskId; },
        beforeReplace: async () => { entered(); await gate; } }));
    const result = pending.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    await reached; assert(taskId);
    const cancelled = facade.cancelStoreTask(taskId, 'fixture-owner');
    assert.equal(cancelled.cancelled, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    release();
    const outcome = await result;
    if (previousJsonFallback === undefined) delete process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK;
    else process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK = previousJsonFallback;
    report.cancelOutcome = { ok: outcome.ok, code: outcome.error?.code, outcome: outcome.error?.outcome };
    assert.equal(outcome.ok, false, 'A cancelled gated maintenance must not report success');
    const list = await facade.queryDatabaseList({ module: 'customerManage', page: 1, pageSize: 100 });
    assert(!list.rows.some(row => row.name === 'Cancelled fixture customer'), 'Cancelled fixture row must not reach SQLite');
    assert.equal(fs.existsSync(jsonPath), false, 'Cancellation must not fall through to emergency JSON');
  });
  report.passed = true;
})();
Promise.race([run, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture maintenance watchdog expired')), 60000); })])
  .catch(error => { report.error = { code: error.code, message: error.message, stack: error.stack }; process.exitCode = 1; })
  .finally(async () => {
    clearTimeout(timer);
    try { await facade.closeStoreWorkers({ timeoutMs: 10000, cancelReads: true }); report.closed = true; }
    catch (error) { report.passed = false; report.closeError = error.message; process.exitCode = 1; }
    report.passed = report.passed === true && report.closed === true && !report.error && !report.closeError && !process.exitCode;
    Module._load = load;
    fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
  });
