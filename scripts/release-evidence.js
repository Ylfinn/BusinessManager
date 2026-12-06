'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { captureSource, assertSource, hashFile, fingerprint } = require('./release-source-snapshot');
const { normalizeDataContract } = require('../src/shared/update-data-contract');
const { assertUpdateManifest, MAX_UPDATE_MANIFEST_BYTES } = require('../src/release-manifest');
const proof = require('./release-evidence-proofs');

// These are release requirements, not thresholds supplied by an evidence file.
const LIMITS = Object.freeze({ repetitions: 30, p95Ms: 2000, maximumMs: 5000, startupMs: 8000,
  feedbackMs: 100, processBytes: 2 * 1024 ** 3, hours: 8, memoryGapMs: 30000, workloadGapMs: 120000 });
const COMMANDS = Object.freeze(['syntax-main', 'syntax-store', 'syntax-mobile', 'brand', 'smoke', 'full', 'mobile', 'stress100k']);
const SQL_CHECKS = ['positive-integer-item-quantities', 'audit-order-identities', 'order-item-totals',
  'original-and-discounted-item-pricing', 'parent-snapshot-money', 'item-parent-identities', 'payment-parent-identities',
  'payment-sums-and-arrears', 'payment-allocation-conservation', 'allocation-line-identity', 'unpaid-financial-exclusion',
  'zero-payment-has-no-commission-value', 'commission-payment-links', 'stock-conservation', 'normal-business-number-format', 'daily-number-counter-coverage'];
const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1];
const median = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const noErrors = (value, keys) => {
  for (const key of keys) assert(Array.isArray(value[key]) && value[key].length === 0, `Evidence contains or omits ${key}`);
};
function executionDates(report, source) {
  return proof.executionWindow(report, source);
}
function boundSources(before, after, source) {
  assert.equal(fingerprint(before || {}), source.sha256, 'Evidence did not start on the frozen source');
  assert.equal(fingerprint(after || {}), source.sha256, 'Evidence source changed or differs from the frozen source');
}
function timing(record, window) {
  assert.equal(record.success, true, 'A failed action cannot qualify');
  assert(!record.error && !record.preparationError, 'Action contains an error');
  assert([record.startedAt, record.endedAt, record.durationMs].every(finite), 'Action lacks real timestamps');
  proof.duration(record.durationMs, record.startedAt, record.endedAt, 'Action');
  if (window) proof.interval(record.startedAt, record.endedAt, window, 'Action');
  return record.durationMs;
}
function actionGroup(records, label, requireFeedback = false, window) {
  assert(records.length >= LIMITS.repetitions, label + ' has fewer than 30 attempts');
  const starts = new Set(), feedbackIdentities = new Set();
  const durations = records.map(record => {
    const duration = timing(record, window);
    assert(!starts.has(record.startedAt), label + ' repeats an action timestamp'); starts.add(record.startedAt);
    if (requireFeedback) {
      proof.uiTiming(record, window, label);
      for (const row of proof.uiFeedback(record)) {
        const key = row.interaction + ':' + row.at;
        assert(!feedbackIdentities.has(key), label + ' repeats a feedback event'); feedbackIdentities.add(key);
      }
    }
    return duration;
  });
  assert(p95(durations) <= LIMITS.p95Ms && durations.every(value => value <= LIMITS.maximumMs), label + ' exceeds its latency budget');
  const feedback = records.flatMap(proof.uiFeedback).map(row => row.durationMs);
  assert(!requireFeedback || feedback.length > 0, label + ' has no feedback samples');
  assert(feedback.every(value => finite(value) && value >= 0), 'Invalid feedback timing');
  if (feedback.length) assert(p95(feedback) <= LIMITS.feedbackMs, label + ' exceeds 100 ms feedback');
  for (const interaction of ['input', 'click']) {
    const values = records.flatMap(proof.uiFeedback).filter(row => row.interaction === interaction).map(row => row.durationMs);
    if (values.length) assert(p95(values) <= LIMITS.feedbackMs, label + ' exceeds 100 ms ' + interaction + ' feedback');
  }
}
function validatePerformance(report, samples, source, scenarios, tier) {
  assert.equal(report.kind, 'real-electron-ui-performance');
  assert.equal(report.qualification, 'performance-run-awaiting-all-gates');
  assert.equal(report.timingProtocol, proof.UI_TIMING_PROTOCOL, 'Formal performance requires the current trusted-click timing protocol');
  assert.equal(report.fixtureOrders, tier); assert.equal(report.phase, 'all');
  assert(Number.isSafeInteger(report.iterations) && report.iterations >= LIMITS.repetitions);
  assert.equal(report.corePerformancePassed, true);
  assert.deepEqual([...report.scenarios].sort(), [...scenarios].sort());
  boundSources(report.sourceHashesBefore, report.sourceHashesAfter, source);
  const window = executionDates(report, source);
  proof.fixtureIdentity(report.fixtureIdentity);
  assert.equal(report.fixtureManifestSha256, report.fixtureIdentity.manifestSha256);
  assert(Number(report.fixtureIdentity.orderCount) >= tier && proof.sha256(report.independentSqlSha256),
    'Performance fixture has no matching independent initial SQL identity');
  noErrors(report, ['errors']);
  // SQL telemetry is added after the raw action JSONL was recorded. That one
  // derived field may enrich the report; no raw field may be removed/changed.
  assert.equal(samples.length, report.samples?.length, 'The report omitted raw action samples');
  samples.forEach((row, index) => {
    const enriched = report.samples[index], raw = { ...enriched };
    if (!Object.hasOwn(row, 'sql')) delete raw.sql;
    assert.deepEqual(row, raw, 'The report omitted or changed raw action samples');
    if (enriched.sql) for (const key of ['calls', 'returnedRows', 'changes', 'durationMs'])
      assert(finite(enriched.sql[key]) && enriched.sql[key] >= 0, 'Invalid trace-derived SQL timing/counts');
  });
  assert.equal(samples.length, report.iterations * scenarios.length * 2, 'Performance run did not complete its declared repetitions');
  assert(Array.isArray(report.sessions) && report.sessions.length >= LIMITS.repetitions, 'Normal startup samples are missing');
  const sessions = new Map();
  let previous;
  for (const session of report.sessions) {
    assert(Number.isSafeInteger(session.id) && session.id > 0 && !sessions.has(session.id), 'Invalid/duplicate application session');
    proof.interval(session.openedAt, session.closedAt, window, 'Application session');
    assert(finite(session.shutdownMs) && session.shutdownMs >= 0 && session.shutdownMs <= session.closedAt - session.openedAt,
      'Application did not exit cleanly');
    const startup = session.startup;
    assert(finite(startup?.startedAt) && finite(startup.durationMs) && startup.durationMs > 0
      && startup.durationMs <= LIMITS.startupMs, 'Normal startup exceeded 8 s or lacks a real timestamp');
    proof.interval(startup.startedAt, startup.startedAt + startup.durationMs,
      { start: session.openedAt, end: session.closedAt - session.shutdownMs }, 'Application startup');
    if (previous) assert(session.openedAt >= previous.closedAt, 'Application sessions overlap instead of a normal clean exit');
    sessions.set(session.id, session); previous = session;
    noErrors(session, ['memoryErrors', 'pageErrors']);
  }
  const identities = new Set(), priorActions = new Map();
  for (const sample of samples) {
    assert(['cold', 'warm'].includes(sample.phase) && scenarios.includes(sample.scenario), 'Unexpected performance scenario');
    const key = [sample.phase, sample.scenario, sample.repetition].join(':');
    assert(!identities.has(key), 'Repeated performance sample identity'); identities.add(key);
    assert(sessions.has(sample.sessionId) && Number.isSafeInteger(sample.repetition) && sample.repetition > 0
      && sample.repetition <= report.iterations, 'Performance sample is outside its declared process/repetition');
    const session = sessions.get(sample.sessionId);
    const ready = { start: session.startup.startedAt + session.startup.durationMs, end: session.closedAt - session.shutdownMs };
    proof.interval(sample.startedAt, sample.endedAt, ready, 'UI action');
    proof.uiTiming(sample, ready);
    const previousAction = priorActions.get(sample.sessionId);
    if (previousAction) assert(sample.preparationStartedAt >= previousAction.driverEndedAt,
      'Serial UI actions overlap or reuse an earlier preparation/driver interval');
    priorActions.set(sample.sessionId, sample);
    proof.correctness(sample);
  }
  for (const phase of ['cold', 'warm']) for (const scenario of scenarios) {
    const group = samples.filter(row => row.phase === phase && row.scenario === scenario);
    assert.equal(group.length, report.iterations);
    actionGroup(group, tier + '/' + phase + '/' + scenario, true, window);
  }
  const coldSessions = samples.filter(row => row.phase === 'cold').map(row => row.sessionId);
  assert.equal(new Set(coldSessions).size, coldSessions.length, 'Cold actions must use separate application processes');
  assert.equal(new Set(samples.filter(row => row.phase === 'warm').map(row => row.sessionId)).size, 1, 'Warm actions must use one live application process');
  for (const id of coldSessions) assert(report.sessions.some(row => row.id !== id && row.closedAt <= sessions.get(id).openedAt),
    'Cold startup has no preceding normal application exit');
  const traceIds = new Set();
  assert(report.traces?.length === report.sessions.length && report.traces.every(row => {
    if (traceIds.has(row.sessionId) || !sessions.has(row.sessionId)) return false; traceIds.add(row.sessionId);
    return !row.missing && !row.overflow && Number.isSafeInteger(row.spans) && row.spans > 0;
  }), 'SQL telemetry is incomplete');
}
function validateSql(report, tier, source, performance) {
  assert.equal(report.kind, 'independent-sql-fixture-checks');
  assert.equal(report.passed, true); assert(!report.error);
  executionDates(report, source);
  const count = proof.integer(report.orderCount, 'SQL order count', BigInt(tier));
  assert.equal(report.checkerSha256, source.files['scripts/scale-fixture-verify.js']);
  const identity = proof.fixtureIdentity(report.fixtureIdentity);
  assert.equal(report.manifestSha256After, identity.manifestSha256); assert(proof.sha256(report.manifestSha256Before));
  assert.equal(proof.integer(identity.orderCount, 'SQL fixture identity count'), count);
  assert.equal(report.identity?.ledger_generation, identity.ledgerGeneration);
  assert.equal(Number(report.identity.amount_format_version), 2);
  assert([17,18,19].includes(Number(report.identity.relational_schema_version)), 'Invalid compatibility schema marker');
  assert.equal(proof.integer(report.sealedSchemaVersion,'Authoritative sealed SQL schema version'),19n,'Sealed SQL schema is not the schema-19 release target');
  assert.equal(report.quickCheck, 'ok'); assert.equal(report.foreignKeyViolations, 0);
  assert(Array.isArray(report.checks) && new Set(report.checks.map(row => row.name)).size === report.checks.length, 'SQL checks repeat an identity');
  for (const name of SQL_CHECKS) assert(report.checks.some(row => row.name === name && proof.integer(row.violations, name) === 0n), 'Independent SQL check missing: ' + name);
  function distribution(rows, key, minimumRows) {
    const canonical = row => key === 'itemCount' ? proof.integer(row[key], 'SQL items per order', 1n).toString() : String(row[key]);
    assert(Array.isArray(rows) && rows.length >= minimumRows && new Set(rows.map(canonical)).size === rows.length, 'SQL distribution is incomplete');
    assert.equal(rows.reduce((sum, row) => sum + proof.integer(row.orders, 'SQL distribution orders', 1n), 0n), count,
      'SQL distribution does not describe the checked fixture');
  }
  distribution(report.distribution, 'year', 3);
  assert(report.distribution.every(row => /^\d{4}$/.test(row.year)));
  distribution(report.itemCountDistribution, 'itemCount', 2);
  assert(report.itemCountDistribution.every(row => proof.integer(row.itemCount, 'SQL items per order', 1n) > 0n));
  proof.integer(report.longPaymentCount, 'SQL long payment count', 1024n);
  distribution(report.byCurrency, 'currency', 2);
  assert.deepEqual(report.byCurrency.map(row => row.currency).sort(), ['NGN', 'USD']);
  for (const row of report.byCurrency) {
    for (const field of ['quantity', 'orderMinor', 'paidMinor', 'arrearsMinor', 'financiallyEffective', 'financialOrderMinor'])
      proof.integer(row[field], 'SQL currency/' + field);
    assert(BigInt(row.financiallyEffective) <= BigInt(row.orders) && BigInt(row.financialOrderMinor) <= BigInt(row.orderMinor));
  }
  if (performance) {
    assert.equal(report.manifestPath, performance.fixture, 'SQL belongs to a different fixture manifest');
    assert.equal(report.databaseFile, performance.databaseFile, 'SQL belongs to a different database');
    assert.deepEqual(identity, performance.fixtureIdentity, 'Independent SQL and initial UI fixture identity differ');
    assert(Date.parse(report.completedAt) <= Date.parse(performance.startedAt), 'Initial SQL verification finished after UI measurement began');
  }
}
function validateRegression(report, source, planned) {
  assert.equal(report.kind, 'frozen-full-regression'); assert.equal(report.format, 1);
  assert.equal(report.partial, false); assert.equal(report.fromStep, null); assert.equal(report.passed, true); assert(!report.error);
  assertSource(report.sourceBefore, source); assertSource(report.sourceAfter, source);
  const window = executionDates(report, source);
  assert.deepEqual(report.planned, planned, 'Regression plan differs from the current full runner');
  assert.equal(report.steps.length, planned.length, 'A regression step was skipped');
  report.steps.forEach((step, index) => {
    assert.equal(step.name, planned[index].name); assert.deepEqual(step.args, planned[index].args);
    assert.equal(step.exitCode, 0); assert.equal(step.passed, true); assert(!step.error);
    const start = Date.parse(step.startedAt), end = Date.parse(step.completedAt);
    proof.interval(start, end, window, 'Regression step ' + step.name);
    proof.duration(step.durationMs, start, end, 'Regression step ' + step.name);
    if (step.startedAtEpoch !== undefined) assert.equal(step.startedAtEpoch, start, 'Regression step epoch differs from its timestamp');
    if (index) assert(start >= Date.parse(report.steps[index - 1].completedAt), 'Regression steps overlap or are reordered');
  });
}
function validateReview(report, source) {
  assert.equal(report.kind, 'complete-release-review'); assert.equal(report.sourceSha256, source.sha256);
  assert.equal(report.openFindings?.length, 0, 'Unresolved review findings remain');
  const files = new Map();
  for (const row of report.files || []) { assert(!files.has(row.file), 'Duplicate reviewed file'); files.set(row.file, row); }
  assert.deepEqual([...files.keys()].sort(), Object.keys(source.files).sort(), 'Full file review inventory is incomplete');
  for (const [name, sha256] of Object.entries(source.files)) {
    const row = files.get(name);
    assert.equal(row.sha256, sha256, 'Stale file review: ' + name);
    assert(['reviewed', 'dependency-verified', 'asset-verified'].includes(row.status), 'Partial file review: ' + name);
    assert(row.reviewer && row.entryPoints?.length && row.rules?.length && row.evidence?.length, 'Review lacks scope/evidence: ' + name);
    assert.equal(row.openFindings?.length, 0, 'Open file finding: ' + name);
    if (row.repaired === true) assert(row.independentReviewer && row.independentReviewer !== row.reviewer && row.regressions?.length, 'Repaired code requires independent verification: ' + name);
  }
}
function evidenceReader(indexPath) {
  const directory = fs.realpathSync(path.dirname(indexPath)), cache = new Map(), aliases = new Map();
  const identity = file => { const s = fs.statSync(file, { bigint: true }); return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'); };
  function resolve(ref) {
    assert(ref && typeof ref.path === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256), 'Evidence must contain a path and SHA-256');
    assert(!path.isAbsolute(ref.path) && !path.win32.isAbsolute(ref.path) && !ref.path.split(/[\\/]/).includes('..'), 'Evidence paths must stay inside their bundle');
    const file = fs.realpathSync(path.resolve(directory, ref.path)), relative = path.relative(directory, file);
    assert(relative && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative), 'Evidence resolves outside its bundle');
    assert(fs.statSync(file).isFile(), 'Evidence is not a file');
    const before = identity(file), known = cache.get(file);
    if (!known) cache.set(file, { sha256: hashFile(file), identity: before });
    assert.equal(cache.get(file).identity, identity(file), 'Evidence changed during validation: ' + ref.path);
    assert.equal(cache.get(file).sha256, ref.sha256, 'Evidence file changed: ' + ref.path);
    aliases.set(path.resolve(directory, ref.path), file);
    return file;
  }
  function json(ref) {
    const file = resolve(ref); assert(fs.statSync(file).size <= 32 * 1024 ** 2, 'Evidence JSON is too large');
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  }
  async function lines(ref, visit) {
    const input = fs.createReadStream(resolve(ref), { encoding: 'utf8' });
    let count = 0, pending = '';
    const line = async value => {
      assert(Buffer.byteLength(value) <= 8 * 1024 ** 2, 'Evidence row is too large');
      if (value.trim()) { await visit(JSON.parse(value)); count++; }
    };
    try {
      for await (const chunk of input) {
        pending += chunk;
        let end;
        while ((end = pending.indexOf('\n')) >= 0) { await line(pending.slice(0, end)); pending = pending.slice(end + 1); }
        assert(Buffer.byteLength(pending) <= 8 * 1024 ** 2, 'Evidence row is too large');
      }
      await line(pending);
    } finally { input.destroy(); }
    return count;
  }
  async function all(ref) { const rows = []; await lines(ref, row => { assert(rows.length < 1000000, 'Too many action samples'); rows.push(row); }); return rows; }
  function assertCurrent() {
    for (const [alias, file] of aliases) assert.equal(fs.realpathSync(alias), file, 'Evidence path changed during validation');
    for (const [file, record] of cache) assert.equal(identity(file), record.identity, 'Evidence changed during validation');
  }
  return { resolve, json, lines, all, assertCurrent };
}
async function validateMemory(reader, reference, { sessions, start, end, stability = false, window } = {}) {
  const complete = [], bySession = new Map(), roots = new Map(), previousAt = new Map();
  const sessionMap = new Map((sessions || []).map(row => [row.id, row]));
  let count = 0, lastMobile;
  function peak(value) {
    for (const field of ['workingSetBytes', 'privateBytes']) if (finite(value?.[field]))
      assert(value[field] <= LIMITS.processBytes, 'Application memory exceeds 2 GiB');
  }
  function processSample(value, identity, bounds) {
    assert.equal(value.source, 'windows-descendant-processes');
    assert(typeof value.complete === 'boolean' && finite(value.at), 'Invalid process memory timestamp/completeness');
    if (bounds) proof.interval(value.at, value.at, bounds, 'Process memory sample');
    assert(Array.isArray(value.rows) && value.rows.length && Number.isSafeInteger(value.rootPid) && value.rootPid > 0,
      'Process memory must contain actual live process rows');
    const ids = new Set(); let ws = 0, privateBytes = 0, root;
    for (const row of value.rows) {
      assert(Number.isSafeInteger(row.Id) && row.Id > 0 && !ids.has(row.Id)
        && typeof row.StartTimeTicks === 'string' && /^[1-9]\d*$/.test(row.StartTimeTicks), 'Invalid/repeated process identity');
      ids.add(row.Id);
      for (const field of ['WorkingSet64', 'PrivateMemorySize64']) assert(Number.isSafeInteger(row[field]) && row[field] >= 0, 'Invalid raw process bytes');
      ws += row.WorkingSet64; privateBytes += row.PrivateMemorySize64;
      if (row.Id === value.rootPid) root = row;
    }
    assert(root && Number.isSafeInteger(ws) && Number.isSafeInteger(privateBytes) && ws > 0 && privateBytes > 0,
      'Complete process memory lacks the live root/positive aggregate');
    assert.equal(value.workingSetBytes, ws, 'Working set aggregate differs from actual process rows');
    assert.equal(value.privateBytes, privateBytes, 'Private byte aggregate differs from actual process rows');
    const rootKey = value.rootPid + ':' + root.StartTimeTicks;
    if (roots.has(identity)) assert.equal(rootKey, roots.get(identity), 'Memory telemetry changed its application process identity');
    else roots.set(identity, rootKey);
    if (previousAt.has(identity)) assert(value.at > previousAt.get(identity), 'Memory samples repeat or move backwards');
    previousAt.set(identity, value.at); peak(value);
  }
  await reader.lines(reference, row => {
    count++; assert(count <= 10000000, 'Too many process memory samples');
    if (!stability) {
      const session = sessionMap.get(row.sessionId); assert(session, 'Memory references an unknown application session');
      processSample(row, row.sessionId, { start: session.openedAt, end: session.closedAt });
      if (row.complete) {
        const values = bySession.get(row.sessionId) || []; values.push(row.at); bySession.set(row.sessionId, values);
      }
      return;
    }
    if (row.mobile) { processSample(row.mobile, 'mobile', window); lastMobile = row.mobile; }
    if (row.desktop) processSample(row.desktop, 'desktop', window);
    const value = row.combined;
    if (!value) return;
    assert.equal(value.source, 'combined-application-processes');
    peak(value); assert(typeof value.complete === 'boolean' && finite(value.at), 'Invalid combined memory record');
    if (window) proof.interval(value.at, value.at, window, 'Combined process memory');
    if (!value.complete) return;
    assert(row.desktop?.complete === true && lastMobile?.complete === true, 'Combined memory lacks actual complete desktop/mobile samples');
    assert.equal(value.at, row.desktop.at); assert.equal(value.mobileSampleAt, lastMobile.at);
    assert.equal(value.desktopComplete, true); assert.equal(value.mobileComplete, true);
    const age = Math.abs(row.desktop.at - lastMobile.at);
    assert(age <= 15000 && value.mobileAgeMs === age && value.mobileFresh === true, 'Combined memory uses stale mobile telemetry');
    for (const field of ['workingSetBytes', 'privateBytes']) assert.equal(value[field], row.desktop[field] + lastMobile[field],
      'Combined memory aggregate differs from the actual application processes');
    if (value.at >= start && value.at <= end) complete.push({ at: value.at, ws: value.workingSetBytes, private: value.privateBytes });
  });
  assert(count > 0, 'Memory telemetry is empty');
  function continuous(times, from, to) {
    assert(finite(from) && finite(to) && to >= from && times.length > 0 && times[0] >= from && times.at(-1) <= to
      && times[0] - from <= LIMITS.memoryGapMs && to - times.at(-1) <= LIMITS.memoryGapMs, 'Memory coverage misses a workload boundary');
    for (let index = 1; index < times.length; index++) assert(times[index] > times[index - 1]
      && times[index] - times[index - 1] <= LIMITS.memoryGapMs, 'Memory sampling gap exceeds 30 s');
  }
  if (!stability) {
    assert(sessionMap.size === sessions?.length && sessionMap.size > 0, 'Memory sessions are missing or repeated');
    for (const session of sessions) continuous(bySession.get(session.id) || [], session.openedAt, session.closedAt);
    return;
  }
  continuous(complete.map(row => row.at), start, end);
  const first = complete.filter(row => row.at >= start + 20 * 60000 && row.at <= start + 50 * 60000);
  const last = complete.filter(row => row.at >= end - 30 * 60000);
  for (const rows of [first, last]) assert(rows.length >= 30 && rows.at(-1).at - rows[0].at >= 30 * 60000 - LIMITS.memoryGapMs, 'Steady-state memory window is incomplete');
  for (const field of ['ws', 'private']) assert(BigInt(median(last.map(row => row[field]))) * 10n <= BigInt(median(first.map(row => row[field]))) * 11n, 'Steady-state memory growth exceeds 10%');
}
async function validateStability(reader, entry, source, scenarios) {
  const report = reader.json(entry.report), files = entry.files || {};
  assert.equal(report.kind, 'real-ui-mixed-stability'); assert.equal(report.qualification, 'formal-stability-awaiting-gates');
  assert.equal(report.timingProtocol, proof.UI_TIMING_PROTOCOL, 'Formal stability requires the current trusted-click timing protocol');
  const window = executionDates(report, source);
  assert.equal(report.fixtureOrders, 200000); assert(Number(report.initialOrderCount) >= 200000);
  boundSources(report.sourceHashesBefore, report.sourceHashesAfter, source);
  const start = report.mixedStartedAtEpoch, end = report.mixedEndedAtEpoch;
  assert(finite(start) && finite(end) && end - start >= LIMITS.hours * 3600000 && report.durationMs === end - start, 'Eight actual workload hours are required');
  proof.interval(start, end, window, 'Mixed stability workload');
  if (report.mixedStartedAt) assert(Math.abs(Date.parse(report.mixedStartedAt) - start) <= 1);
  if (report.mixedEndedAt) assert(Math.abs(Date.parse(report.mixedEndedAt) - end) <= 1);
  assert(report.requestedDurationMs >= LIMITS.hours * 3600000 && report.durationMs >= report.requestedDurationMs);
  proof.fixtureIdentity(report.fixtureIdentity); assert.equal(Number(report.fixtureIdentity.orderCount), Number(report.initialOrderCount));
  assert.equal(report.fixtureManifestSha256, report.fixtureIdentity.manifestSha256);
  assert.equal(report.independentSqlSha256, entry.sql?.sha256, 'Stability must reference its actual initial SQL verification');
  validateSql(reader.json(entry.sql), 200000, source, report);
  noErrors(report, ['errors', 'pageErrors', 'consoleErrors', 'desktopPageErrors', 'memorySamplerErrors']);
  assert(!report.interrupted && report.startup?.durationMs > 0 && report.startup.durationMs <= LIMITS.startupMs);
  proof.interval(report.startup.startedAt, report.startup.startedAt + report.startup.durationMs, { start: window.start, end: start }, 'Stability startup');
  const clients = report.mobileClients;
  assert(clients?.length === 3 && new Set(clients.map(row => row.id)).size === 3
    && new Set(clients.map(row => row.loginType + ':' + row.actorId)).size === 3, 'Three independent authenticated mobile actors are required');
  assert(clients.every(row => ['customer', 'salesRep'].includes(row.loginType) && Number.isSafeInteger(row.actorId) && row.actorId > 0
    && Number.isSafeInteger(row.customerId) && row.customerId > 0 && typeof row.account === 'string' && row.account.trim()));
  assert(clients.every(row => row.reads > 0 && row.writes > 0 && row.logins >= 8) && report.desktopRelogins >= 7 && report.expectedRejections > 0);
  const desktop = await reader.all(files.samples), requests = await reader.all(files['mobile-requests']), mobile = await reader.all(files['mobile-ui']);
  const writers = await reader.all(files['writer-spans']), progress = await reader.all(files['backup-progress']);
  const events = await reader.all(files.events);
  const mixed = { start, end }, identities = new Set(), priorActions = new Map();
  for (const [surface, rows] of [['desktop', desktop], ['mobile', mobile]]) for (const row of rows) {
    assert(Number.isSafeInteger(row.cycle) && row.cycle > 0, 'Stability action lacks a real cycle identity');
    const id = [surface, row.scenario, row.cycle].join(':'); assert(!identities.has(id), 'Repeated stability action identity'); identities.add(id);
    assert(surface === 'desktop' ? scenarios.includes(row.scenario) : ['mobile-ui-list', 'mobile-ui-detail'].includes(row.scenario),
      'Unexpected stability scenario');
    timing(row, mixed); proof.uiTiming(row, mixed, 'Stability ' + surface + ' UI action'); proof.correctness(row);
    const previousAction = priorActions.get(surface);
    if (previousAction) assert(row.preparationStartedAt >= previousAction.driverEndedAt,
      'Serial stability ' + surface + ' UI actions overlap or reuse an earlier preparation/driver interval');
    priorActions.set(surface, row);
  }
  for (const name of scenarios) actionGroup(desktop.filter(row => row.scenario === name), 'stability/desktop/' + name, true, mixed);
  for (const name of ['list', 'detail']) actionGroup(mobile.filter(row => row.scenario === 'mobile-ui-' + name), 'stability/mobile/' + name, true, mixed);
  const requestIdentities = new Set(), clientMap = new Map(clients.map(row => [row.id, row]));
  for (const row of requests) {
    const client = clientMap.get(row.client); assert(client, 'Request references an unknown authenticated client');
    const id = [row.client, row.kind, row.startedAt].join(':'); assert(!requestIdentities.has(id), 'Repeated stability request identity'); requestIdentities.add(id);
    timing(row, window); assert.equal(row.actorType, client.loginType);
    assert(Number.isSafeInteger(row.bytes) && row.bytes > 0 && typeof row.route === 'string'
      && ['GET', 'POST'].includes(row.method), 'Mobile request lacks actual transport evidence');
    if (row.ordinary) {
      assert.equal(row.status, 200); assert(row.startedAt <= end && row.endedAt <= end + LIMITS.maximumMs,
        'Ordinary mobile request is outside the mixed workload/drain window');
      proof.correctness(row, client);
    } else if (row.kind === 'login') {
      assert.equal(row.status, 200); assert.equal(row.correctness?.actorId, client.actorId);
      assert.equal(row.correctness?.loginType, client.loginType);
    }
  }
  for (const client of clients) for (const name of ['orders-list', 'catalog', 'order-create', 'order-replay', 'order-detail']) {
    actionGroup(requests.filter(row => row.ordinary && row.client === client.id && row.kind === name), 'stability/' + client.id + '/' + name);
  }
  function coverage(rows, label) {
    const sorted = rows.map(row => ({ start: row.startedAt, end: Math.min(end, row.endedAt) })).sort((a, b) => a.start - b.start);
    assert(sorted.length && sorted[0].start - start <= LIMITS.workloadGapMs && end - sorted.at(-1).end <= LIMITS.workloadGapMs,
      label + ' does not span the actual eight-hour workload');
    let coveredUntil = start;
    for (const row of sorted) {
      assert(row.start - coveredUntil <= LIMITS.workloadGapMs, label + ' has an idle workload evidence gap');
      coveredUntil = Math.max(coveredUntil, row.end);
    }
  }
  coverage(desktop, 'Desktop actions'); coverage(mobile, 'Rendered mobile actions');
  for (const client of clients) {
    const own = requests.filter(row => row.client === client.id);
    assert.equal(client.reads, own.filter(row => row.kind === 'orders-list' && row.ordinary).length, 'Client read count differs from its raw requests');
    assert.equal(client.writes, own.filter(row => row.kind === 'order-create' && row.ordinary).length, 'Client write count differs from its raw requests');
    assert.equal(client.logins, own.filter(row => row.kind === 'login').length, 'Client login count differs from actual login responses');
    coverage(own.filter(row => row.ordinary && row.kind === 'orders-list' && row.startedAt >= start), client.id + ' reads');
    coverage(own.filter(row => row.ordinary && row.kind === 'order-create' && row.startedAt >= start), client.id + ' writes');
    for (const row of own.filter(row => row.kind === 'order-replay' && row.ordinary))
      assert(own.some(created => created.kind === 'order-create' && created.startedAt < row.startedAt
        && created.correctness.orderNo === row.correctness.originalOrderNo), 'Mobile replay has no actual original collection-free order');
  }
  const logouts = events.filter(row => row.kind === 'desktop-logout-read-rejected');
  const relogins = events.filter(row => row.kind === 'desktop-login-ready');
  const revocations = events.filter(row => row.kind === 'old-mobile-token-rejected');
  for (const row of [...logouts, ...relogins, ...revocations]) proof.interval(row.at, row.at, mixed, 'Authentication event');
  assert.equal(report.desktopRelogins, relogins.length, 'Desktop relogin count differs from actual ready events');
  assert.equal(logouts.length, relogins.length, 'Desktop relogins lack actual protected-read rejections');
  assert.equal(new Set(relogins.map(row => row.relogin)).size, relogins.length, 'Repeated desktop relogin identity');
  relogins.forEach((row, index) => {
    assert.equal(row.relogin, index + 1);
    assert(row.at >= logouts[index].at && (!index || logouts[index].at > relogins[index - 1].at),
      'Desktop login-ready event does not follow its actual logout');
    assert(proof.expectedAuthenticationRejection(logouts[index]), 'Desktop logout was not rejected for authentication');
  });
  for (const client of clients) {
    const rows = revocations.filter(row => row.client === client.id), raw = requests.filter(row => row.client === client.id && row.kind === 'revoked-token-check');
    assert.equal(rows.length, client.logins - 1, 'Mobile renewals lack actual revoked-token rejections');
    assert.equal(raw.length, rows.length);
    rows.forEach((row, index) => assert([401, 403].includes(row.status) && raw[index].status === row.status
      && row.at >= raw[index].endedAt, 'Mobile revoked-token event differs from its actual HTTP response'));
  }
  assert.equal(report.expectedRejections, logouts.length + revocations.length, 'Authentication rejection count differs from raw execution evidence');
  const feedback = await reader.all(files.feedback);
  const feedbackKeys = new Map();
  const feedbackKey = (surface, row) => [surface, row.interaction, row.at].join(':');
  const rawFeedback = row => Object.fromEntries(['at', 'interaction', 'trusted', 'targetId', 'targetKind', 'durationMs'].map(key => [key, row[key]]));
  for (const row of feedback) {
    assert(['desktop', 'mobile'].includes(row.source)); proof.feedback([row], window, 'Stability', { trusted: true });
    const key = feedbackKey(row.source, row);
    assert(!feedbackKeys.has(key), 'Repeated stability feedback sample'); feedbackKeys.set(key, rawFeedback(row));
  }
  for (const [surface, rows] of [['desktop', desktop], ['mobile', mobile]]) for (const row of rows) for (const sample of proof.uiFeedback(row))
    assert.deepEqual(feedbackKeys.get(feedbackKey(surface, sample)), rawFeedback(sample),
      'Action/preparation feedback differs from its raw surface observations');
  for (const surface of ['desktop', 'mobile']) for (const interaction of ['input', 'click']) {
    const times = feedback.filter(row => row.source === surface && row.interaction === interaction).map(row => row.durationMs);
    assert(times.length && times.every(value => finite(value) && value >= 0) && p95(times) <= LIMITS.feedbackMs, 'Input/click feedback exceeds budget');
  }
  assert.equal(report.backup?.verification?.passed, true); assert.equal(report.backup?.result?.verified, true);
  assert.equal(report.backup.result.skipped, false); assert(!(report.backup.result.warnings || []).length);
  assert.equal(report.backup.verification.quickCheck, 'ok'); assert.equal(report.backup.verification.foreignKeyViolations, 0);
  assert(report.backup.verification.orderCount >= 200000 && report.backup.verification.bytes > 0 && /^[a-f0-9]{64}$/.test(report.backup.verification.sha256));
  assert(report.concurrency?.copyWindows?.length === 1, 'One identifiable explicit full backup is required');
  const copy = report.concurrency.copyWindows[0];
  proof.interval(copy.startedAt, copy.endedAt, mixed, 'Full backup copy');
  assert(typeof copy.taskId === 'string' && copy.taskId && report.backup.requestedAt <= copy.startedAt && report.backup.endedAt >= copy.endedAt,
    'Copy window is outside the actual requested complete backup');
  for (const row of progress) {
    proof.interval(row.at, row.at, window, 'Backup producer progress');
    assert.equal(row.method, 'createAutomaticDatabaseBackup'); assert(!row.failed, 'Backup producer reported failure');
  }
  const copyStart = progress.find(row => row.taskId === copy.taskId && row.phase === 'copying-database' && row.phaseStarted === true);
  const copyEnd = progress.find(row => row.taskId === copy.taskId && row.phase === 'copying-database' && row.phaseComplete === true && Number(row.remainingPages) === 0);
  assert(copyStart && copyEnd && Number.isFinite(copyStart.producerAt) && Number.isFinite(copyEnd.producerAt)
    && copy.startedAt === copyStart.producerAt && copy.endedAt === copyEnd.producerAt && copy.endedAt > copy.startedAt, 'Backup overlap lacks actual producer timestamps');
  for (const boundary of [copyStart, copyEnd]) {
    proof.interval(boundary.producerAt, boundary.producerAt, window, 'Native backup producer boundary');
    assert(boundary.at >= boundary.producerAt, 'Native backup callback precedes its producer');
  }
  assert(progress.some(row => row.taskId === copy.taskId && row.completed === true && row.at >= copy.endedAt
    && row.at <= window.end), 'The overlapping explicit backup lacks its actual completion callback');
  const writerIds = new Set();
  for (const writer of writers) {
    proof.interval(writer.startedAt, writer.endedAt, window, 'Database writer span');
    assert(writer.endedAt > writer.startedAt && Number.isSafeInteger(writer.sqlChanges) && writer.sqlChanges > 0
      && writer.requestId !== undefined && typeof writer.source === 'string', 'Writer lacks actual mutation telemetry');
    const id = [writer.source, writer.requestId, writer.method, writer.startedAt].join(':');
    assert(!writerIds.has(id), 'Repeated database writer span'); writerIds.add(id);
    if (writer.desktopBusiness) assert(writer.method === 'mutateActionInDatabase' ? writer.action?.startsWith('desktop-') :
      ['mutateDesktopOrderCreateInDatabase', 'mutateDesktopOrderSaveInDatabase', 'mutateDesktopOrderDeleteInDatabase',
        'mutateDesktopOrderRestoreInDatabase', 'mutateOrderPaymentInDatabase', 'mutateCustomerCommissionInDatabase',
        'mutateCustomerFundsInDatabase', 'mutateFinanceInDatabase'].includes(writer.method), 'Desktop writer flag does not describe a business mutation');
  }
  for (const client of clients) assert(writers.some(writer => writer.desktopBusiness && desktop.some(action => writer.startedAt >= action.startedAt && writer.endedAt <= action.endedAt)
    && requests.some(request => request.success && request.ordinary && request.client === client.id
      && Math.min(copy.endedAt, writer.endedAt, request.endedAt) > Math.max(copy.startedAt, writer.startedAt, request.startedAt))), 'Missing simultaneous desktop writer/backup/mobile request for ' + client.id);
  await validateMemory(reader, files.memory, { start, end, stability: true, window });
  assert.equal(report.stabilityAcceptancePassed, true);
  assert(report.gates && Object.values(report.gates).every(value => value === true), 'A stability gate failed');
  const boundary = reader.json(entry.crossMonth);
  assert.equal(entry.crossMonth.sha256, report.crossMonth?.sha256);
  assert.equal(boundary.kind, 'controlled-business-boundary-evidence-index'); assert.equal(boundary.passed, true);
  for (const name of ['src/store.js', 'src/store/customer-commission.js', 'src/shared/customer-commission.js', 'src/shared/mobile-order.js', 'src/store/monthly-return.js', 'src/store/return-funds.js']) {
    assert.equal(boundary.sourceHashes?.[name], source.files[name], 'Boundary check uses a different source');
  }
  for (const [name, sha] of Object.entries(boundary.sourceHashes || {})) assert.equal(sha, source.files[name]);
  assert(boundary.checks?.some(row => row.boundary === 'cross-month' && row.independent && row.passed));
  assert(report.observedBusinessDates?.length > 1 || boundary.checks.some(row => row.boundary === 'cross-day' && row.independent && row.passed), 'Cross-day behavior has not been verified');
  for (const check of boundary.checks) {
    assert(check.passed === true && check.independent === true);
    const ref = { path: path.posix.normalize(path.posix.join(path.posix.dirname(entry.crossMonth.path.replaceAll('\\', '/')), check.evidencePath.replaceAll('\\', '/'))), sha256: check.sha256 };
    proof.boundaryProof(reader.json(ref), source, check.boundary);
  }
  return report;
}
function validateStage(reader, reference, source, kind, checks, { artifacts = [], requiredArtifacts = artifacts, minimumStartedAt } = {}) {
  const report = reader.json(reference);
  assert.equal(report.kind, kind); assert.equal(report.sourceSha256, source.sha256); assert.equal(report.passed, true);
  const window = executionDates(report, source);
  if (minimumStartedAt !== undefined) assert(window.start >= minimumStartedAt, 'Release stage ran before its prerequisite completed');
  const artifactMap = new Map(artifacts.map(row => [proof.artifactKey(row), row]));
  assert(artifactMap.size && report.artifacts?.length, 'Stage has no verified installer identities');
  const declared = report.artifacts.map(proof.artifactKey);
  assert.equal(new Set(declared).size, declared.length, 'Repeated stage artifact identity');
  for (const key of declared) assert(artifactMap.has(key), 'Stage summary belongs to a different installer');
  for (const artifact of requiredArtifacts) assert(declared.includes(proof.artifactKey(artifact)), 'Stage omitted a required installer');
  for (const name of checks) {
    const rows = report.checks?.filter(row => row.name === name);
    assert(rows?.length && rows.every(row => row.passed === true && row.execution === 'actual' && row.evidence?.length), 'Missing actual stage check: ' + name);
    const covered = new Set(), evidenceIdentities = new Set();
    for (const row of rows) for (const ref of row.evidence) {
      assert(!evidenceIdentities.has(ref.sha256), 'A repeated stage execution cannot provide new coverage'); evidenceIdentities.add(ref.sha256);
      const execution = reader.json(ref);
      for (const key of proof.stageProof(execution, { source, stage: kind, name, window, artifacts: artifactMap })) covered.add(key);
      for (const attachment of execution.attachments || []) reader.resolve(attachment);
    }
    for (const artifact of requiredArtifacts) assert(covered.has(proof.artifactKey(artifact)), 'Raw stage check omitted the actual installer: ' + name);
  }
  return report;
}
async function validateReleaseEvidence({ indexPath, repository = path.resolve(__dirname, '..'), phase = 'internal', version, installer } = {}) {
  if (!indexPath) throw Object.assign(new Error('缺少冻结源码、完整回归、10万/20万性能、八小时稳定性及安装发布证据索引。'), { code: 'RELEASE_EVIDENCE_REQUIRED' });
  assert(['internal', 'stable'].includes(phase));
  const absolute = path.resolve(indexPath), reader = evidenceReader(absolute);
  const indexHash = hashFile(absolute);
  assert(fs.statSync(absolute).size <= 1024 ** 2, 'Release index is too large');
  const index = JSON.parse(fs.readFileSync(absolute, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(index.kind, 'release-evidence-index'); assert.equal(index.format, 1);
  const source = reader.json(index.source); assertSource(source, captureSource(repository));
  const review = reader.json(index.review); validateReview(review, source);
  for (const row of review.files) for (const ref of row.evidence) reader.resolve(ref);
  const planned = JSON.parse(execFileSync(process.execPath, [path.join(repository, 'scripts/run-all-tests.js'), '--list'], { cwd: repository, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 ** 2 }));
  const regression = reader.json(index.regression); executionDates(regression, source); validateRegression(regression, source, planned);
  const commands = (index.commands || []).map(ref => ({ ref, report: reader.json(ref) }));
  assert.equal(commands.length, COMMANDS.length, 'Release command inventory is incomplete or contains extra executions');
  assert.equal(new Set(commands.map(row => row.report.commandId)).size, commands.length, 'Release commands repeat an identity');
  for (const id of COMMANDS) {
    const entry = commands.find(row => row.report.commandId === id), report = entry?.report;
    assert(report && report.kind === 'release-command-result' && report.exitCode === 0 && report.durationMs > 0 && report.passed === true, 'Missing command: ' + id);
    const commandWindow = executionDates(report, source);
    assert(finite(report.durationMs) && report.durationMs > 0 && report.durationMs <= commandWindow.end - commandWindow.start + 1,
      'Command duration cannot fit its actual execution window');
    assert.deepEqual(report.command, require('./record-release-command').COMMANDS[id]);
    assertSource(report.sourceBefore, source); assertSource(report.sourceAfter, source);
    reader.resolve({ ...report.log, path: path.posix.join(path.posix.dirname(entry.ref.path.replaceAll('\\', '/')), report.log.path) });
  }
  const scenarios = require(path.join(repository, 'scripts/fixtures/scale-scenario-names.cjs')).SCENARIOS;
  assert.equal(index.performance?.length, 2);
  for (const tier of [100000, 200000]) {
    const entry = index.performance.find(row => row.tier === tier); assert(entry, 'Missing scale tier');
    const report = reader.json(entry.report), samples = await reader.all(entry.samples);
    executionDates(report, source); validatePerformance(report, samples, source, scenarios, tier);
    assert.equal(report.independentSqlSha256, entry.sql?.sha256, 'Performance must reference its actual initial SQL verification');
    const sql = reader.json(entry.sql); validateSql(sql, tier, source, report);
    await validateMemory(reader, entry.memory, { sessions: report.sessions });
  }
  await validateStability(reader, index.stability, source, scenarios);
  const artifacts = [];
  for (const entry of index.artifacts || []) {
    const file = reader.resolve(entry.file), record = reader.json(entry.contract);
    assertSource(record.sourceSnapshot, source); normalizeDataContract(record.dataContract);
    assert.equal(record.formatVersion, 1); assert.equal(record.fileSize, fs.statSync(file).size);
    assert.equal(record.sha512, hashFile(file, 'sha512', 'base64'));
    assert.equal(path.basename(file), `BusinessManager-Setup-${record.version}.exe`);
    const manifestPath = reader.resolve(entry.manifest);
    assert(fs.statSync(manifestPath).size <= MAX_UPDATE_MANIFEST_BYTES, 'Release manifest exceeds its transport limit');
    const manifest = fs.readFileSync(manifestPath);
    assertUpdateManifest(manifest, { version: record.version, installerName: path.basename(file), sha512: record.sha512, fileSize: record.fileSize });
    artifacts.push({ ...record, file });
  }
  assert(artifacts.length && new Set(artifacts.map(row => row.version)).size === artifacts.length);
  const artifact = artifacts.find(row => row.version === version); assert(artifact, 'Release artifact/version has no verified evidence');
  if (installer) {
    assert.equal(installer.sha512, artifact.sha512); assert.equal(installer.fileSize, artifact.fileSize);
    assert.deepEqual(normalizeDataContract(installer.dataContract), artifact.dataContract);
  }
  const installations = validateStage(reader, index.installations, source, 'actual-install-upgrade-evidence',
    ['schema17', 'schema18', 'schema19', 'fresh-install', 'failed-upgrade-recovery'], { artifacts });
  for (const build of artifacts) assert(installations.artifacts?.some(row => row.version === build.version && row.sha512 === build.sha512), 'Installer was not tested at this exact hash');
  const staging = validateStage(reader, index.staging, source, 'staging-compatibility-evidence',
    ['d1-backup', 'migrations', 'legacy-client', 'v2-client', 'authorization', 'backup-restore', 'admin-site'], { artifacts });
  const production = validateStage(reader, index.production, source, 'production-compatibility-evidence',
    ['d1-backup', 'migrations', 'legacy-client', 'v2-client', 'health'], { artifacts, minimumStartedAt: Date.parse(staging.completedAt) });
  if (phase === 'stable') {
    const internal = validateStage(reader, index.internal, source, 'internal-release-acceptance',
      ['full-download', 'actual-install', 'actual-upgrade', 'actual-restore', 'signature-metadata', 'site-service-health'],
      { artifacts, requiredArtifacts: [artifact], minimumStartedAt: Date.parse(production.completedAt) });
    assert(internal.artifacts?.some(row => row.version === version && row.sha512 === artifact.sha512 && row.fileSize === artifact.fileSize), 'Stable must reuse the tested internal artifact');
  }
  // Recheck after reading evidence; a concurrent edit cannot pass on an earlier snapshot.
  reader.assertCurrent(); assert.equal(hashFile(absolute), indexHash, 'Release evidence index changed during validation');
  assertSource(source, captureSource(repository));
  return { sourceSha256: source.sha256, version, sha512: artifact.sha512, fileSize: artifact.fileSize, phase };
}
module.exports = { LIMITS, COMMANDS, SQL_CHECKS, executionDates, validatePerformance, validateSql, validateRegression, validateReview, validateMemory,
  validateStability, validateStage, validateReleaseEvidence, evidenceReader };
if (require.main === module) {
  const arg = name => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3);
  validateReleaseEvidence({ indexPath: arg('index') || process.env.BUSINESS_MANAGER_RELEASE_EVIDENCE,
    phase: arg('phase') || 'internal', version: arg('version') || process.env.BUSINESS_MANAGER_RELEASE_VERSION || require('../package.json').version })
    .then(result => console.log('RELEASE_EVIDENCE_PASS ' + JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
