'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os');
const path = require('node:path'), crypto = require('node:crypto');
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-ai-reminder-stage-review-'));
const directory = require('./test-evidence-path').validationPath('business');
fs.mkdirSync(directory, { recursive: true });
const evidencePath = path.join(directory, 'ai-reminder-stage-' + Date.now().toString(36) + '.json');
const inspected = ['src/store.js', 'src/store/ai-reminder-run.js', 'src/ai-business-query.js', 'src/main.js', path.relative(repository, __filename)];
const hashes = () => Object.fromEntries(inspected.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, file))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), kind: 'independent-native-writer-reminder-transaction', root, beforeHashes: hashes(), checks: [] };
const pool = require('../src/store/worker-pool').createStoreWorkerPool({
  adapterModule: path.join(repository, 'src/store/worker-adapter.js'),
  environment: { dataRoot: path.join(root, 'data'), appPath: repository, isPackaged: false, version: 'ai-reminder-stage-review',
    dataContract: require('../src/shared/update-data-contract').contractForMode('v2') }
});
const context = { context: { system: true }, actorKey: 'independent-reminder-review', expectedRevision: null };
const call = (method, args) => pool.call(method, args, context);
const mutate = (action, payload) => call('mutateAiStore', [action, payload]);
const snapshot = () => call('queryAiStore', ['source-snapshot']);
async function reminders() {
  const results = await Promise.all(['active', 'resolved'].map(status => call('queryAiStore', ['reminders', { status, page: 1, pageSize: 200 }])));
  return results.flatMap(result => result.rows).sort((a, b) => a.id.localeCompare(b.id));
}
async function begin(rows) {
  const run = { runId: crypto.randomUUID(), ...await snapshot() };
  await mutate('reminder-run-stage', { ...run, rows });
  return run;
}
async function rejectWithCode(operation, code) {
  let caught;
  try { await operation(); } catch (error) { caught = error; }
  assert(caught, 'Expected rejection with ' + code);
  assert.equal(caught.code, code);
  return { code: caught.code, message: caught.message };
}
function stock(id, fingerprint = id) {
  return { id, fingerprint, type: 'ai-stock-risk', severity: 'high', entityType: 'goods', entityId: id,
    title: 'Stock risk ' + id, message: 'Independent fixture', target: { moduleId: 'inventoryWarn', goodsId: 7 }, period: '2026-10' };
}
function arrears(id, salesRep) {
  return { id, fingerprint: id, type: 'ai-arrears-reminder', severity: 'critical', entityType: 'customer', entityId: id,
    title: 'Arrears risk ' + id, message: 'Independent fixture', target: { moduleId: 'customerArrears', salesRep }, period: '2026-10' };
}
(async () => {
  try {
    await pool.start();
    const originals = [stock('existing-stock'), arrears('existing-arrears', 'Alpha')];
    for (const reminder of originals) await mutate('reminder-upsert', { reminder });
    const baseline = await reminders();

    const cancelled = await begin([stock('candidate-stock')]);
    assert.deepEqual(await reminders(), baseline, 'Staging must not expose or resolve any reminder');
    await mutate('reminder-run-cancel', cancelled);
    assert.deepEqual(await reminders(), baseline);
    const afterCancel = await rejectWithCode(() => mutate('reminder-run-complete', cancelled), 'AI_REMINDER_RUN_INVALID');
    evidence.checks.push({ name: 'cancel-before-complete-preserves-originals', preserved: baseline.length, afterCancel });

    const invalid = await begin([]);
    const invalidBatch = await rejectWithCode(() => mutate('reminder-run-stage', { ...invalid,
      rows: [stock('valid-before-invalid'), { ...stock('invalid-candidate'), severity: 'unsupported' }] }), 'AI_REMINDER_RUN_INVALID');
    assert.deepEqual(await reminders(), baseline);
    await mutate('reminder-run-cancel', invalid);
    evidence.checks.push({ name: 'invalid-stage-batch-preserves-originals', invalidBatch });

    const stale = await begin([stock('stale-candidate')]);
    await call('mutateActionInDatabase', ['desktop-goods-category-save', { name: 'Revision changed during AI assessment', actor: 'admin', actorUsername: 'admin', actorId: 1 }]);
    assert.notDeepEqual(await snapshot(), { sourceRevision: stale.sourceRevision, generation: stale.generation });
    const staleError = await rejectWithCode(() => mutate('reminder-run-complete', stale), 'AI_SOURCE_CHANGED');
    assert.deepEqual(await reminders(), baseline);
    await mutate('reminder-run-cancel', stale);
    evidence.checks.push({ name: 'business-revision-change-preserves-originals', staleError });

    const wrongGeneration = await begin([stock('generation-candidate')]);
    const generationError = await rejectWithCode(() => mutate('reminder-run-complete', { ...wrongGeneration, generation: wrongGeneration.generation + '-stale' }), 'AI_SOURCE_CHANGED');
    assert.deepEqual(await reminders(), baseline);
    await mutate('reminder-run-cancel', wrongGeneration);
    evidence.checks.push({ name: 'ledger-generation-mismatch-preserves-originals', generationError });

    // A deterministic primary-key conflict occurs after the completion UPDATE,
    // proving that a later SQL failure rolls that earlier status change back.
    const faulted = await begin([stock('existing-stock', 'different-fingerprint')]);
    let sqlFailure;
    try { await mutate('reminder-run-complete', faulted); } catch (error) { sqlFailure = { code: error.code, message: error.message }; }
    assert(sqlFailure && /constraint/i.test(sqlFailure.message), 'The injected completion must reach the intended SQL constraint failure');
    assert.deepEqual(await reminders(), baseline, 'The complete transaction must roll back earlier resolution before returning an error');
    await mutate('reminder-run-cancel', faulted);
    evidence.checks.push({ name: 'completion-sql-fault-rolls-back-resolution', sqlFailure, preserved: baseline.length });

    const candidates = [stock('existing-stock'), stock('new-stock'), arrears('new-alpha-arrears', 'Alpha'), arrears('new-beta-arrears', 'Beta')];
    const scoped = await begin(candidates);
    const complete = await mutate('reminder-run-complete', { ...scoped, allowStock: false, allowArrears: true, responseScopeSalesReps: [' alpha '] });
    assert.equal(complete.completed, true); assert.equal(complete.detectedCount, 4); assert.equal(complete.newCount, 1);
    assert.deepEqual(complete.newCountsByType, { 'ai-arrears-reminder': 1 });
    assert.deepEqual(complete.freshRows.map(row => row.id), ['new-alpha-arrears']);
    const committed = await reminders();
    assert.equal(committed.filter(row => row.status === 'active').length, 4);
    assert.equal(committed.find(row => row.id === 'existing-arrears').status, 'resolved');
    evidence.checks.push({ name: 'global-assessment-commit-with-scoped-response', detectedCount: complete.detectedCount, newCount: complete.newCount, freshIds: complete.freshRows.map(row => row.id) });

    const repeated = await begin(candidates);
    const repeat = await mutate('reminder-run-complete', { ...repeated, allowStock: false, allowArrears: true, responseScopeSalesReps: ['Alpha'] });
    assert.equal(repeat.newCount, 0); assert.equal(repeat.freshRows.length, 0);
    evidence.checks.push({ name: 'unchanged-active-risk-does-not-renotify', newCount: repeat.newCount });

    const clear = await begin([]);
    await mutate('reminder-run-complete', clear);
    assert.equal((await reminders()).filter(row => row.status === 'active').length, 0);
    const revived = await begin(candidates);
    const revival = await mutate('reminder-run-complete', { ...revived, allowStock: false, allowArrears: true, responseScopeSalesReps: ['Alpha'] });
    evidence.checks.push({ name: 'resolved-risk-returning-is-newly-active', expectedNewCount: 1, actualNewCount: revival.newCount, freshIds: revival.freshRows.map(row => row.id) });
    assert.equal(revival.newCount, 1, 'A resolved risk becoming active again must match the legacy active-only notification contract');
    assert.deepEqual(revival.freshRows.map(row => row.id), ['new-alpha-arrears']);
    evidence.passed = true;
    console.log('AI_REMINDER_STAGE_INDEPENDENT_PASS (cancel, revision, generation, SQL rollback, scope, recurrence)');
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally {
    await pool.close(); evidence.afterHashes = hashes(); evidence.completedAt = new Date().toISOString();
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', evidencePath);
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
