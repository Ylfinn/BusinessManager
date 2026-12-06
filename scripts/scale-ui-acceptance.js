'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const readline = require('node:readline');
const { renameMetadataFileWithRetry } = require('../src/shared/maintenance-journal');
const ui = require('./fixtures/scale-electron-ui.cjs');
const scenarios = require('./fixtures/scale-ui-scenarios.cjs');
const argument = (name, fallback) => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
assert(argument('fixture'), 'Required: --fixture=<fixture.json>');
const manifestPath = path.resolve(argument('fixture')), fixture = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const sanity = process.argv.includes('--sanity'), iterations = Number(argument('iterations', sanity ? 1 : 30));
const profileStages = process.argv.includes('--profile-stages');
const softwareRendering = process.argv.includes('--software-rendering');
assert(!profileStages || sanity, 'Stage profiling is diagnostic only, never formal acceptance');
assert(!softwareRendering || sanity, 'Formal UI measurements use the application rendering configuration');
const phase = argument('phase', sanity ? 'warm' : 'all');
const selected = argument('scenarios', scenarios.SCENARIOS.join(',')).split(',');
assert.equal(fixture.kind, 'native-v2-scale-fixture'); assert.equal(fixture.status, 'verified', 'Run independent SQL verification before UI measurement');
assert(sanity || require('./fixtures/scale-tiers.cjs').isScaleTier(fixture.options.orders));
assert(sanity || fixture.qualification !== 'author-sanity-not-scale-gate');
assert(sanity || fixture.enrichment?.status === 'completed', 'Formal measurements require the historical-action enrichment phase');
assert(Number.isSafeInteger(iterations) && iterations >= (sanity ? 1 : ui.LIMITS.minimumRepetitions));
assert(['warm', 'cold', 'all'].includes(phase));
assert(selected.length && selected.every(value => scenarios.SCENARIOS.includes(value)));
assert.equal(new Set(selected).size, selected.length, 'Scenario names must be unique');
const root = path.resolve(argument('output-root', path.join(fixture.root, 'evidence', 'ui-' + Date.now().toString(36))));
assert(!fs.existsSync(root), 'A UI evidence directory must be new'); fs.mkdirSync(root, { recursive: true });
const reportPath = path.join(root, 'result.json');
const samplesFile = path.join(root, 'samples.jsonl'), memoryFile = path.join(root, 'memory.jsonl');
const repository = path.resolve(__dirname, '..');
function hashes() {
  return require('./release-source-snapshot').captureSource(repository).files;
}
let fixtureIdentity, independentSqlSha256;
if (!sanity) {
  const verificationFile = fixture.sqlVerification?.evidencePath;
  assert(verificationFile && fs.existsSync(verificationFile), 'Formal UI measurement requires current independent release SQL evidence');
  const verified = JSON.parse(fs.readFileSync(verificationFile, 'utf8'));
  assert.equal(verified.passed, true);
  assert.equal(verified.checkerSha256, require('./release-source-snapshot').hashFile(path.join(__dirname, 'scale-fixture-verify.js')));
  assert.equal(verified.manifestPath, manifestPath); assert.equal(verified.databaseFile, path.resolve(fixture.databaseFile));
  fixtureIdentity = require('./scale-fixture-verify').captureFixtureIdentity(manifestPath, path.resolve(fixture.databaseFile));
  assert.deepEqual(fixtureIdentity, verified.fixtureIdentity, 'Reverify this exact initial database/WAL/manifest before the formal whole UI run');
  independentSqlSha256 = require('./release-source-snapshot').hashFile(verificationFile);
}
const stringify = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
const report = { format: 1, kind: 'real-electron-ui-performance', qualification: sanity ? 'author-ui-sanity-not-scale-acceptance' : 'performance-run-awaiting-all-gates',
  timingProtocol: 'trusted-click-paint-v2',
  fixture: manifestPath, fixtureOrders: fixture.options.orders, root, limits: ui.LIMITS, iterations, phase, scenarios: selected,
  databaseFile: path.resolve(fixture.databaseFile), fixtureIdentity, fixtureManifestSha256: fixtureIdentity?.manifestSha256, independentSqlSha256,
  startedAt: new Date().toISOString(), host: { platform: os.platform(), release: os.release(), totalMemoryBytes: os.totalmem(), cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length },
  measurementDefinition: 'Real UI navigation/form controls through Playwright Electron. Timing starts at the renderer-captured trusted initiating click, includes actual automatic confirmation clicks, and ends at the renderer following-paint epoch after correct DOM output. Driver start/end/duration and form-preparation feedback are retained separately. Independent SQL assertions run immediately afterwards.',
  coldDefinition: 'A new application process after a clean previous exit; the OS disk cache is retained. Preparation actions and automatic initial queries are recorded separately and may warm related data.',
  memoryDefinition: 'On Windows one persistent hidden PowerShell monitor samples actual process WS/private every 200 ms and refreshes complete descendant discovery through asynchronous CIM every 1 s. PID/start-time identities, raw rows, completeness, monitor/sample/delivery gaps and errors are retained. Node supplies receipt epoch timestamps; no Electron CDP memory evaluation or per-tick shell launch. Non-Windows uses Electron app metrics. The larger WS/private aggregate is checked.',
  sourceHashesBefore: hashes(), samples: [], sessions: [], errors: [], maxWorkingSetBytes: 0, maxPrivateBytes: 0, memorySamples: 0,
  concurrency: { mobileClients: 0, backgroundBackup: 'ordinary application daily scheduler enabled', verifiedOverlap: false },
  limitsOfThisHarness: ['No 8-hour stability run is claimed by this command.', 'Concurrent mobile workload and explicit backup overlap must be established separately before overall release acceptance.', 'SQL rows reported by telemetry are returned rows, not internal SQLite rows visited.'] };
function save() { fs.writeFileSync(reportPath + '.writing', JSON.stringify(report, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2) + '\n'); renameMetadataFileWithRetry(reportPath + '.writing', reportPath); }
let sessionSequence = 0, activeSession;
function memorySample(sessionId, sample) {
  report.memorySamples++; report.maxWorkingSetBytes = Math.max(report.maxWorkingSetBytes, sample.workingSetBytes || 0);
  report.maxPrivateBytes = Math.max(report.maxPrivateBytes, sample.privateBytes || 0);
  fs.appendFileSync(memoryFile, stringify({ sessionId, ...sample }) + '\n');
}
async function openSession(label) {
  const id = ++sessionSequence, directory = path.join(root, 'session-' + String(id).padStart(4, '0') + '-' + label);
  const result = { id, label, directory, openedAt: ui.epoch(), memoryPeakBytes: 0 };
  report.sessions.push(result); save();
  activeSession = await ui.launchSession(fixture, directory, { profileStages, softwareRendering, onMemory(sample) { result.memoryPeakBytes = Math.max(result.memoryPeakBytes, sample.workingSetBytes || 0, sample.privateBytes || 0); memorySample(id, sample); } });
  result.startup = activeSession.startup;
  result.displayState = activeSession.displayState;
  result.rendering = activeSession.rendering;
  return { ...activeSession, result };
}
async function closeSession(session) {
  const start = ui.epoch();
  await session.close(); activeSession = null;
  session.result.closedAt = ui.epoch(); session.result.shutdownMs = ui.epoch() - start;
  session.result.memoryErrors = session.memory.errors; session.result.pageErrors = session.pageErrors;
  save();
  assert.equal(session.result.memoryErrors.length, 0, 'Windows process memory sampling failed; preserve this session and stop the invalid measurement');
}
async function sample(session, phaseName, name, repetition) {
  await ui.focusSession(session);
  const context = scenarios.scenarioContext(fixture, session.page);
  const record = { phase: phaseName, scenario: name, repetition, sessionId: session.result.id };
  const preparationStart = ui.epoch();
  record.preparationStartedAt = preparationStart;
  let prepared;
  try {
    prepared = await scenarios.prepareScenario(context, name, 'scale-ui-' + session.result.id + '-' + name + '-' + repetition);
    await ui.focusSession(session); await ui.nextPaint(session.page);
  }
  catch (error) {
    record.preparationError = { code: error.code, message: error.message }; record.success = false;
    try { record.contextChanges = await session.page.evaluate(() => window.__scaleUiObservations?.contextChanges || []); }
    catch (captureError) { record.contextCaptureError = captureError.message; }
    try { const screenshot = path.join(root, phaseName + '-' + name + '-' + repetition + '-preparation-failed.png'); await session.page.screenshot({ path: screenshot, animations: 'disabled' }); record.screenshot = screenshot; }
    catch (captureError) { record.screenshotError = captureError.message; }
    record.preparationEndedAt = ui.epoch(); record.preparationMs = record.preparationEndedAt - preparationStart;
    report.samples.push(record); fs.appendFileSync(samplesFile, stringify(record) + '\n'); save(); throw error;
  }
  finally { if (!record.preparationEndedAt) { record.preparationEndedAt = ui.epoch(); record.preparationMs = record.preparationEndedAt - preparationStart; } }
  record.preparationUi = await session.page.evaluate(() => ({
    module: document.querySelector('.menu-item.active')?.dataset.moduleId,
    dateRange: [...document.querySelectorAll('#filters .date-range-trigger')].map(node => node.textContent.trim()),
    filterInputs: [...document.querySelectorAll('#filters input:not([type="password"]),#filters select')].map(node => ({
      key: node.dataset.key || node.name || node.getAttribute('placeholder') || node.type,
      value: node.value
    }))
  }));
  record.displayBefore = await ui.focusSession(session);
  if (!sanity) assert(record.displayBefore.visibility === 'visible' && record.displayBefore.focused, 'Formal UI measurement requires the active visible application');
  record.driverStartedAt = ui.epoch(); record.startedAt = record.driverStartedAt;
  await session.page.evaluate(() => { window.__scaleUiObservations.measurement = { initialClick: null }; });
  try {
    const verify = await scenarios.runScenario(context, name, prepared);
    record.paintAt = await ui.nextPaint(session.page);
    record.driverEndedAt = ui.epoch(); record.driverDurationMs = record.driverEndedAt - record.driverStartedAt;
    const observed = await session.page.evaluate(() => ({ initialClick: window.__scaleUiObservations.measurement?.initialClick, paint: window.__scaleUiPaintState }));
    record.initialClick = observed.initialClick; record.displayAfter = { visibility: observed.paint.visibility, focused: observed.paint.focused };
    assert(record.initialClick?.trusted && record.initialClick.interaction === 'click', 'A measured action must have its real initiating click');
    record.startedAt = record.initialClick.at; record.endedAt = record.paintAt; record.durationMs = record.endedAt - record.startedAt;
    if (!sanity) assert(record.displayAfter.visibility === 'visible' && record.displayAfter.focused, 'Formal UI measurement lost the active visible application');
    record.correctness = await verify();
    record.feedback = await session.page.evaluate(({ from, to }) => window.__scaleUiObservations.feedback.filter(row => row.at >= from && row.at <= to), { from: record.startedAt, to: record.endedAt });
    record.preparationFeedback = await session.page.evaluate(({ from, to }) => window.__scaleUiObservations.feedback.filter(row => row.at >= from && row.at <= to), { from: record.preparationStartedAt, to: record.preparationEndedAt });
    record.success = true;
    record.withinMaximum = record.durationMs <= ui.LIMITS.maximumMs;
    console.log(stringify({ phase: phaseName, scenario: name, repetition, durationMs: record.durationMs, driverDurationMs: record.driverDurationMs, success: true }));
  } catch (error) {
    record.driverEndedAt = ui.epoch(); record.driverDurationMs = record.driverEndedAt - record.driverStartedAt;
    record.endedAt = record.driverEndedAt; record.durationMs = record.endedAt - record.startedAt; record.success = false;
    record.error = { code: error.code, message: error.message, stack: error.stack };
    try { record.contextChanges = await session.page.evaluate(() => window.__scaleUiObservations?.contextChanges || []); }
    catch (captureError) { record.contextCaptureError = captureError.message; }
    try { record.failureUi = await session.page.evaluate(() => ({ module: document.querySelector('.menu-item.active')?.dataset.moduleId,
      title: document.querySelector('#pageTitle')?.textContent, busy: document.querySelector('.page')?.getAttribute('aria-busy'),
      modal: document.querySelector('.modal')?.className, text: document.body.innerText.slice(-12000) })); }
    catch (captureError) { record.failureUiError = captureError.message; }
    try { const screenshot = path.join(root, phaseName + '-' + name + '-' + repetition + '-failed.png'); await session.page.screenshot({ path: screenshot, animations: 'disabled' }); record.screenshot = screenshot; }
    catch (captureError) { record.screenshotError = captureError.message; }
    throw error;
  } finally {
    await session.page.evaluate(() => { window.__scaleUiObservations.measurement = null; }).catch(() => {});
    if (profileStages && record.startedAt && record.endedAt) {
      try { record.uiStages = await session.page.evaluate(({ from, to }) => (window.__scaleUiObservations.stages || []).filter(row => row.startedAt >= from && row.startedAt <= to), { from: record.startedAt, to: record.endedAt }); }
      catch (error) { record.stageCaptureError = error.message; }
    }
    record.memoryPeakBytesForSession = session.result.memoryPeakBytes;
    report.samples.push(record); fs.appendFileSync(samplesFile, stringify(record) + '\n'); save();
  }
}
async function readTraceSummary() {
  const summaries = [];
  for (const session of report.sessions) {
    const directory = path.join(session.directory, 'performance');
    if (!fs.existsSync(directory)) { summaries.push({ sessionId: session.id, missing: true }); continue; }
    const files = fs.readdirSync(directory), relevant = report.samples.filter(sample => sample.sessionId === session.id);
    const summary = { sessionId: session.id, directory, files: files.filter(file => file.endsWith('.jsonl')), overflow: files.some(file => file.endsWith('.overflow')), spans: 0 };
    for (const filename of summary.files) {
      const stream = readline.createInterface({ input: fs.createReadStream(path.join(directory, filename)), crlfDelay: Infinity });
      for await (const line of stream) {
        if (!line.trim()) continue;
        const event = JSON.parse(line); if (event.kind !== 'span') continue;
        summary.spans++;
        if (!event.role || !['writer','reader'].includes(event.role)) continue;
        for (const sample of relevant) if (event.startedAt >= sample.startedAt && event.startedAt <= sample.endedAt) {
          sample.sql ||= { calls: 0, returnedRows: 0, changes: 0, durationMs: 0, internalRowsVisited: null };
          sample.sql.calls += Number(event.sqlCalls || 0); sample.sql.returnedRows += Number(event.sqlRows || 0);
          sample.sql.changes += Number(event.sqlChanges || 0); sample.sql.durationMs += Number(event.sqlMs || 0);
        }
      }
    }
    summaries.push(summary);
  }
  return summaries;
}
function summarize() {
  report.groups = [];
  for (const phaseName of ['cold', 'warm']) for (const name of selected) {
    const rows = report.samples.filter(row => row.phase === phaseName && row.scenario === name);
    if (!rows.length) continue;
    const repetitions = rows.map(row => row.repetition);
    const times = rows.map(row => row.durationMs ?? Infinity);
    const group = { phase: phaseName, scenario: name, attempts: rows.length, successes: rows.filter(row => row.success).length,
      p95Ms: ui.percentile(times), maxMs: Math.max(...times), feedback: {} };
    for (const interaction of ['input', 'click']) {
      const observations = rows.flatMap(row => [...(row.feedback || []), ...(row.preparationFeedback || [])]).filter(row => row.interaction === interaction).map(row => row.durationMs);
      group.feedback[interaction] = { samples: observations.length, p95Ms: ui.percentile(observations), maxMs: observations.length ? Math.max(...observations) : null };
    }
    group.passed = group.attempts === iterations && group.attempts >= ui.LIMITS.minimumRepetitions
      && new Set(repetitions).size === iterations && repetitions.every(value => Number.isSafeInteger(value) && value >= 1 && value <= iterations)
      && group.successes === group.attempts && group.p95Ms <= ui.LIMITS.p95Ms && group.maxMs <= ui.LIMITS.maximumMs
      && Object.values(group.feedback).every(value => value.p95Ms === null || value.p95Ms <= ui.LIMITS.feedbackP95Ms);
    report.groups.push(group);
  }
  const startups = report.sessions.filter(row => row.startup).map(row => row.startup.durationMs);
  report.startup = { samples: startups.length, p95Ms: ui.percentile(startups), maxMs: startups.length ? Math.max(...startups) : null,
    passed: startups.length >= ui.LIMITS.minimumRepetitions && startups.every(value => value <= ui.LIMITS.startupMs) };
  report.sourceHashesAfter = hashes(); report.sourceStable = JSON.stringify(report.sourceHashesBefore) === JSON.stringify(report.sourceHashesAfter);
  report.memoryPassed = report.memorySamples > 0 && Math.max(report.maxWorkingSetBytes, report.maxPrivateBytes) <= ui.LIMITS.processBytes
    && report.sessions.every(row => row.memoryErrors?.length === 0);
  report.functionalPassed = report.errors.length === 0 && report.samples.length === selected.length * iterations * (phase === 'all' ? 2 : 1) && report.samples.every(row => row.success);
  const completeScenarioCoverage = selected.length === scenarios.SCENARIOS.length
    && new Set(selected).size === scenarios.SCENARIOS.length && selected.every(value => scenarios.SCENARIOS.includes(value))
    && report.groups.length === scenarios.SCENARIOS.length * 2
    && report.samples.every(row => ['cold', 'warm'].includes(row.phase) && scenarios.SCENARIOS.includes(row.scenario));
  report.corePerformancePassed = !sanity && phase === 'all' && completeScenarioCoverage && report.functionalPassed && report.sourceStable && report.memoryPassed && report.startup.passed
    && report.groups.every(row => row.passed) && report.traces?.every(row => !row.missing && !row.overflow && row.spans > 0);
  report.overallAcceptancePassed = false;
  report.overallAcceptanceReason = 'The separate multi-client/backup-overlap, 8-hour stability, cross-boundary and frozen-source release gates remain required.';
}
(async () => {
  save();
  try {
    // Establish a normal clean exit before measuring process-cold starts.
    if (phase === 'cold' || phase === 'all') { const warmup = await openSession('clean-exit-preparation'); await closeSession(warmup); }
    if (phase === 'cold' || phase === 'all') for (const name of selected) for (let repetition = 1; repetition <= iterations; repetition++) {
      const session = await openSession('cold-' + name + '-' + repetition);
      try { await sample(session, 'cold', name, repetition); } finally { await closeSession(session); }
    }
    if (phase === 'warm' || phase === 'all') {
      const session = await openSession('warm');
      try { for (let repetition = 1; repetition <= iterations; repetition++) for (const name of selected) await sample(session, 'warm', name, repetition); }
      finally { await closeSession(session); }
    }
  } catch (error) { report.errors.push({ code: error.code, message: error.message, stack: error.stack }); console.error(error.stack); process.exitCode = 1; }
  finally {
    if (activeSession) await activeSession.close().catch(error => report.errors.push({ teardown: true, message: error.message }));
    try { report.traces = await readTraceSummary(); } catch (error) { report.errors.push({ telemetry: true, message: error.message }); }
    report.completedAt = new Date().toISOString(); summarize(); save();
    if (!report.functionalPassed || (!sanity && !report.corePerformancePassed)) process.exitCode = 1;
    console.log('SCALE_UI_RESULT', reportPath);
    console.log(stringify({ functionalPassed: report.functionalPassed, corePerformancePassed: report.corePerformancePassed, overallAcceptancePassed: false, sanity }));
  }
})();
