'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const { DatabaseSync } = require('node:sqlite');
const { createStoreWorkerPool } = require('../src/store/worker-pool');
const { contractForMode } = require('../src/shared/update-data-contract');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scale200k-commission-worker-'));
const dataRoot = path.join(root, 'data'), file = path.join(dataRoot, 'business-manager.sqlite');
const files = ['src/store.js', 'src/store/customer-commission.js', 'src/store/money-runtime.js',
  'src/store/worker-adapter.js', 'src/store/worker-runtime.js', 'src/store/worker-pool.js',
  'src/store/operation-journal.js', 'scripts/scale200k-commission-worker-test.js'];
const hashes = () => Object.fromEntries(files.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', name))).digest('hex')]));
const evidence = { kind: 'author-regression-after-independent-finding', startedAt: new Date().toISOString(), root,
  sourceHashesBefore: hashes(), checks: [], limitation: 'Trusted system RPC fixture; rendered UI/session authentication is outside this test.' };
const base = { context: { system: true }, actorKey: 'scale200k-review', expectedRevision: null };
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
let pool;
const call = (method, args = []) => pool.call(method, args, base);
const act = (action, payload) => call('mutateActionInDatabase', [action, { ...payload, ...actor }]);
function sql(query) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(query).all().map(row => ({ ...row })); } finally { db.close(); }
}
function state() {
  return Object.fromEntries(['customer_commission_adjustment', 'customer_commission_account', 'customer_commission_ledger',
    'customer_commission_period', 'business_no_counter', 'audit_log', 'local_mutation_receipt']
    .map(table => [table, sql('SELECT * FROM ' + table + ' ORDER BY rowid')]));
}
(async () => {
  try {
    pool = createStoreWorkerPool({ adapterModule: path.resolve(__dirname, '../src/store/worker-adapter.js'),
      environment: { dataRoot, dataContract: contractForMode('v2'), appPath: path.resolve(__dirname, '..'), isPackaged: false, version: 'scale200k-financial-review' },
      startupTimeoutMs: 30000, requestTimeoutMs: 15000 });
    await pool.start();
    const initial = await call('queryRuntimeState');
    await act('desktop-system-record-save', { ...initial.configs.find(row => row.code === 'currency_code'), entity: 'configs', value: 'USD' });
    await act('desktop-sales-rep-save', { name: 'Worker currency rep', baseSalary: '0', commissionRate: 0 });
    const customer = await act('desktop-customer-save', { name: 'Worker currency buyer', salesRep: 'Worker currency rep' });
    const action = 'desktop-commission-adjustment-save';
    const payload = { ...actor, customerId: customer.id, currencyCode: 'XOF', amount: '100',
      period: new Date().toISOString().slice(0, 7), reason: 'Selected currency with an atomic RPC receipt' };
    const args = [action, payload], operationId = crypto.randomUUID();
    const posted = await pool.request('mutateCustomerCommissionInDatabase', args, { ...base, operationId });
    assert.equal(posted.committed, true);
    assert.equal(posted.result.amount, 100);
    assert.equal(sql('SELECT amount FROM customer_commission_adjustment')[0].amount, 100);
    const committedState = state();
    const replay = await pool.request('mutateCustomerCommissionInDatabase', args, { ...base, operationId, expectedRevision: 0 });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, posted.result);
    assert.deepEqual(state(), committedState);
    await assert.rejects(pool.request('mutateCustomerCommissionInDatabase', [action, { ...payload, currencyCode: 'USD' }],
      { ...base, operationId }), error => error.code === 'DB_RPC_IDEMPOTENCY_CONFLICT');
    assert.deepEqual(state(), committedState);
    evidence.checks.push({ name: 'selected-currency-replay-and-conflict', passed: true, operationId, amountMinor: 100, currencyCode: 'XOF' });
    const fault = new DatabaseSync(file);
    fault.exec("CREATE TRIGGER scale200k_commission_receipt_failure BEFORE INSERT ON local_mutation_receipt WHEN NEW.method='mutateCustomerCommissionInDatabase' BEGIN SELECT RAISE(ABORT,'scale200k commission receipt failure'); END");
    fault.close();
    await assert.rejects(pool.request('mutateCustomerCommissionInDatabase', [action, { ...payload, amount: '-50', reason: 'Rollback after account and ledger changes' }],
      { ...base, operationId: crypto.randomUUID() }), error => /scale200k commission receipt failure/.test(error.message) && error.outcome === 'not-committed');
    assert.deepEqual(state(), committedState);
    evidence.checks.push({ name: 'receipt-failure-rolls-back-adjustment-account-ledger-audit-and-number', passed: true });
    evidence.passed = true;
  } catch (error) {
    evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack };
    throw error;
  } finally {
    await pool?.close({ timeoutMs: 10000 });
    evidence.sourceHashesAfter = hashes();
    evidence.changedDuringRun = files.filter(name => evidence.sourceHashesBefore[name] !== evidence.sourceHashesAfter[name]);
    const dir = require('./test-evidence-path').validationPath('reviews');
    fs.mkdirSync(dir, { recursive: true });
    const output = path.join(dir, 'commission-worker-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n');
    console.log('SCALE200K_COMMISSION_WORKER_' + (evidence.passed ? 'PASS ' : 'FAIL ') + output);
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
