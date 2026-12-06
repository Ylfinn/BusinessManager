'use strict';
// Source-derived policy checks only: no GUI, ledger writes or performance pass.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), vm = require('node:vm'), cp = require('node:child_process');
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-scale-gates-'));
const inventory = require('./fixtures/scale-scenario-names.cjs').SCENARIOS;
const acceptance = fs.readFileSync(path.join(__dirname, 'scale-ui-acceptance.js'), 'utf8');
const stability = fs.readFileSync(path.join(__dirname, 'scale-ui-stability.js'), 'utf8');
const release = fs.readFileSync(path.join(__dirname, 'release-evidence.js'), 'utf8');
const percentile = (values, ratio = .95) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * ratio) - 1] : null;
const report = { kind: 'scale-acceptance-policy-model', guiRuns: 0, ledgerWrites: 0, performanceAcceptance: false, checks: [] };
const segment = (source, start, end) => {
  const offset = source.indexOf(start), stop = source.indexOf(end, offset);
  assert(offset >= 0 && stop > offset, 'Expected the current policy source boundary');
  return source.slice(offset, stop);
};
function summarize(selected, { repetitions = 30, missingWarm = false, sanity = false, change = null } = {}) {
  const samples = [];
  for (const phase of missingWarm ? ['cold'] : ['cold', 'warm']) for (const scenario of selected) for (let repetition = 0; repetition < repetitions; repetition++) {
    samples.push({ phase, scenario, repetition: repetition + 1, durationMs: 1000, success: true,
      feedback: [{ interaction: 'click', durationMs: 10 }, { interaction: 'input', durationMs: 10 }] });
  }
  if (change) samples.forEach(change);
  const value = { samples, sessions: Array.from({ length: 392 }, () => ({ startup: { durationMs: 5000 }, memoryErrors: [] })),
    errors: [], sourceHashesBefore: { model: 'stable' }, memorySamples: 1, maxWorkingSetBytes: 512 * 1024 ** 2,
    maxPrivateBytes: 512 * 1024 ** 2, traces: [{ spans: 1 }] };
  vm.runInNewContext(segment(acceptance, 'function summarize() {', '(async () => {') + '\nsummarize();', {
    report: value, selected, sanity, phase: 'all', iterations: repetitions, scenarios: { SCENARIOS: inventory },
    hashes: () => ({ model: 'stable' }), ui: { percentile, LIMITS: { minimumRepetitions: 30, p95Ms: 2000,
      maximumMs: 5000, feedbackP95Ms: 100, startupMs: 8000, processBytes: 2 * 1024 ** 3 } }
  });
  return value;
}
async function overlapModel({ delayed = false, duringCopy = true, completionMissing = false } = {}) {
  const callbacks = {}, backupTasks = new Map(), clients = ['customer-1', 'customer-2', 'sales-1'].map(id => ({ id }));
  const times = duringCopy ? [1200, 1500, 1800] : [6000, 6500, 7000];
  const writers = times.map((at, index) => ({ desktopBusiness: true, startedAt: at - 10, endedAt: at + 110,
    method: 'mutateOrderPaymentInDatabase', requestId: 'writer-' + index }));
  const requests = times.map((at, index) => ({ client: clients[index].id, startedAt: at, endedAt: at + 100, success: true, ordinary: true }));
  const value = { backup: { requestedAt: 900, endedAt: 15000, preexistingTaskIds: [] } };
  let receiptAt = 1000;
  const context = { assert, fs, path, root, report: value, backupTasks, clients, writerSpans: writers, desktopIntervals: writers, requests,
    ui: { epoch: () => receiptAt }, append() {}, save() {}, fail(_stage, error) { throw error; },
    session: { page: { async exposeFunction(name, callback) { callbacks[name] = callback; }, async evaluate() {} } } };
  vm.runInNewContext(segment(stability, 'function overlap(a, b, c) {', 'function isDesktopMutation')
    + segment(stability, '  async function installBackupObservers() {', '  async function startBackup()')
    + segment(stability, '  function concurrencyEvidence() {', '  async function verifyBackup()')
    + '\nglobalThis.install=installBackupObservers;globalThis.check=concurrencyEvidence;', context);
  await context.install();
  const emit = (received, progress) => {
    receiptAt = received; callbacks.__stabilityTaskProgress({ method: 'createAutomaticDatabaseBackup', taskId: 'model-copy', ...progress });
  };
  emit(delayed ? 5000 : 1000, { phase: 'copying-database', producerAt: 1000, phaseStarted: true, totalPages: 1000, remainingPages: 1000 });
  if (!completionMissing) emit(delayed ? 10000 : 2000, { phase: 'copying-database', producerAt: 2000, phaseComplete: true, totalPages: 1000, remainingPages: 0 });
  emit(12000, { phase: 'hashing-database' }); emit(15000, { completed: true });
  return context.check();
}
function releaseBoundary(copyEnd, delayedCompletion = false) {
  const progress = [{ taskId: 'copy', phase: 'copying-database', at: 5000, producerAt: 1000, phaseStarted: true, totalPages: 1000, remainingPages: 1000 },
    { taskId: 'copy', phase: 'copying-database', at: 10000, producerAt: 2000, phaseComplete: true, remainingPages: 0 },
    { taskId: 'copy', phase: 'hashing-database', at: 12000 }, { taskId: 'copy', completed: true, at: delayedCompletion ? 16000 : 15000 }];
  vm.runInNewContext(segment(release, '  const copyStart = progress.find(row => row.taskId === copy.taskId', '  const writerIds = new Set();'),
    { assert, progress, copy: { taskId: 'copy', startedAt: 1000, endedAt: copyEnd }, report: { backup: { endedAt: 15000 } },
      window: { start: 0, end: 20000 }, proof: { interval(start, end, range) { assert(start >= range.start && end <= range.end && end >= start); } } });
}
(async () => {
  try {
    const duplicate = Array(inventory.length).fill(inventory[0]);
    assert.equal(summarize(duplicate).corePerformancePassed, false, 'Repeating one scenario cannot establish all thirteen');
    assert.equal(summarize(inventory).corePerformancePassed, true);
    assert.equal(summarize([...inventory.slice(1), 'unknown-scenario']).corePerformancePassed, false);
    assert.equal(summarize(inventory, { repetitions: 29 }).corePerformancePassed, false);
    assert.equal(summarize(inventory, { missingWarm: true }).corePerformancePassed, false);
    assert.equal(summarize(inventory, { sanity: true }).corePerformancePassed, false);
    for (const change of [
      row => { if (row.scenario === 'linked-return') row.scenario = inventory[0]; },
      row => { row.phase = 'cold'; }, row => { row.phase = 'warm'; },
      row => { row.phase = 'unknown'; }, row => { delete row.phase; },
      row => { row.scenario = 'unknown'; }, row => { delete row.scenario; },
      row => { row.repetition = 1; }, row => { delete row.repetition; },
      row => { row.repetition = 0; }, row => { row.repetition = 31; }
    ]) assert.equal(summarize(inventory, { change }).corePerformancePassed, false,
      'Configured names and total sample count cannot replace complete observed groups and repetition identities');
    report.checks.push('exact unique scenario inventory, thirty cold/warm samples, and diagnostic exclusion');
    const fixture = path.join(root, 'fixture.json');
    fs.writeFileSync(fixture, JSON.stringify({ kind: 'native-v2-scale-fixture', status: 'verified', root,
      options: { orders: 100000 }, enrichment: { status: 'completed' }, databaseFile: path.join(root, 'unused.sqlite') }));
    const cli = cp.spawnSync(process.execPath, [path.join(__dirname, 'scale-ui-acceptance.js'), '--fixture=' + fixture,
      '--scenarios=' + duplicate.join(','), '--output-root=' + path.join(root, 'must-not-be-created')],
    { cwd: repository, windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(cli.status, 1); assert.match(cli.stderr, /Scenario names must be unique/);
    assert(!fs.existsSync(path.join(root, 'must-not-be-created')));
    report.checks.push('actual CLI rejects duplicates before database proof, GUI or output creation');
    assert.equal((await overlapModel({ duringCopy: false })).passed, false, 'Integrity work is outside the copy interval');
    assert.equal((await overlapModel({ duringCopy: true })).passed, true);
    assert.equal((await overlapModel({ delayed: true, duringCopy: false })).passed, false, 'Delayed messages cannot extend physical copying');
    assert.equal((await overlapModel({ delayed: true, duringCopy: true })).passed, true);
    assert.equal((await overlapModel({ completionMissing: true })).passed, false, 'Hashing cannot fill a missing copy completion');
    report.checks.push('three clients and desktop writer must intersect producer copying, excluding integrity and delivery delay');
    releaseBoundary(2000);
    releaseBoundary(2000, true);
    assert.throws(() => releaseBoundary(10000)); assert.throws(() => releaseBoundary(12000));
    report.checks.push('release validation uses the same actual producer boundary');
    report.passed = true;
  } catch (error) { report.passed = false; report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; }
  finally { fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ ...report, result: path.join(root, 'result.json') })); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
