'use strict';

// Real desktop UI + independent HTTPS sessions + a rendered mobile page.
// Only the coordinator should start the formal >=8-hour/200k run.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), https = require('node:https');
const { DatabaseSync } = require('node:sqlite');
const ui = require('./fixtures/scale-electron-ui.cjs');
const scenarios = require('./fixtures/scale-ui-scenarios.cjs');
const repository = path.resolve(__dirname, '..');
const MiB = 1024 ** 2, MINUTE = 60000;
const POLICY = Object.freeze({ orderTier: 200000, minimumHours: 8, cadenceMs: MINUTE, mobileReadIntervalMs: 4000,
  warmupMinutes: 20, windowMinutes: 30, minimumWindowSamples: 30, maximumMemoryGapMs: 30000,
  authRenewalMs: 60 * MINUTE, mobileClients: 3, mobilePageSize: 30, maximumResponseBytes: 16 * MiB,
  p95Ms: 2000, maximumMs: 5000, startupMs: 8000, feedbackP95Ms: 100, processBytes: 2 * 1024 ** 3,
  minimumRepetitions: 30, stableGrowthRatio: 0.10 });
const json = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
const errorValue = error => ({ code: error?.code, message: error?.message || String(error), stack: error?.stack });
const { expectedAuthenticationRejection } = require('./release-evidence-proofs');
function maximumKnownMemoryPeak(peak) {
  return Math.max(0,...Object.values(peak).filter(value => Number.isFinite(value)));
}
const maximum = values => values.length ? values.reduce((result, value) => Math.max(result, value), -Infinity) : null;
const hashFile = file => { const hash = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buffer = Buffer.allocUnsafe(MiB);
  try { let bytes; while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes)); }
  finally { fs.closeSync(fd); } return hash.digest('hex'); };
const inDirectory = (file, directory) => { const relative = path.relative(path.resolve(directory), path.resolve(file)); return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative); };

function parseOptions(argv) {
  const options = {};
  for (const arg of argv) {
    if (arg === '--sanity') { options.sanity = true; continue; }
    const match = /^--(fixture|output-root|hours|minutes|cross-month-evidence)=(.+)$/.exec(arg);
    assert(match, 'Unsupported option; formal runs do not permit skip/threshold/GC overrides: ' + arg);
    assert(options[match[1]] === undefined, 'Repeated option ' + match[1]); options[match[1]] = match[2];
  }
  assert(options.fixture, 'Required: --fixture=<verified fixture.json>');
  if (options.sanity) {
    assert(options.hours === undefined, '--sanity uses --minutes, never an acceptance duration');
    options.minutes = Number(options.minutes ?? 2);
    assert(Number.isFinite(options.minutes) && options.minutes >= 2 && options.minutes <= 10, 'Sanity duration must be 2..10 minutes');
  } else {
    assert(options.minutes === undefined, 'Formal runs require --hours>=8');
    options.hours = Number(options.hours ?? POLICY.minimumHours);
    assert(Number.isFinite(options.hours) && options.hours >= POLICY.minimumHours, 'Formal stability requires at least eight hours');
    assert(options['cross-month-evidence'], 'Formal runs require an existing independent controlled cross-month evidence index');
  }
  options.durationMs = (options.sanity ? options.minutes : options.hours * 60) * MINUTE;
  return options;
}

function sourceHashes() {
  return require('./release-source-snapshot').captureSource(repository).files;
}

function readSql(file, query, values = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(query).all(...values).map(row => ({ ...row })); }
  finally { db.close(); }
}

function tableFingerprints(file, output) {
  const db = new DatabaseSync(file, { readOnly: true }), report = { startedAt: new Date().toISOString(), databaseFile: file, tables: [] };
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN');
    report.quickCheck = db.prepare('PRAGMA quick_check').all();
    report.foreignKeyCheck = db.prepare('PRAGMA foreign_key_check').all();
    assert(report.quickCheck.length === 1 && Object.values(report.quickCheck[0])[0] === 'ok');
    assert.equal(report.foreignKeyCheck.length, 0);
    for (const table of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      const quote = value => '"' + value.replaceAll('"', '""') + '"';
      const columns = db.prepare('PRAGMA table_info(' + quote(table.name) + ')').all();
      const order = /WITHOUT\s+ROWID/i.test(table.sql) ? columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => quote(column.name)).join(',') : 'rowid';
      assert(order, 'A table fingerprint needs a stable persisted order');
      const query = db.prepare('SELECT * FROM ' + quote(table.name) + ' ORDER BY ' + order); query.setReadBigInts(true);
      const hash = crypto.createHash('sha256'); let count = 0;
      for (const row of query.iterate()) { hash.update(json(row) + '\n'); count++; }
      report.tables.push({ table: table.name, rows: count, sha256: hash.digest('hex') });
      fs.writeFileSync(output, json({ ...report, complete: false }) + '\n');
    }
    db.exec('COMMIT'); report.complete = true;
  } finally { db.close(); report.completedAt = new Date().toISOString(); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n'); }
  return report;
}

function overlap(a, b, c) {
  const start = Math.max(a.startedAt, b.startedAt, c.startedAt), end = Math.min(a.endedAt, b.endedAt, c.endedAt);
  return end > start ? { startedAt: start, endedAt: end, durationMs: end - start } : null;
}
function isDesktopMutation(event) {
  if (event.method === 'mutateActionInDatabase') return event.action?.startsWith('desktop-') === true;
  return ['mutateDesktopOrderCreateInDatabase', 'mutateDesktopOrderSaveInDatabase', 'mutateDesktopOrderDeleteInDatabase',
    'mutateDesktopOrderRestoreInDatabase', 'mutateOrderPaymentInDatabase', 'mutateCustomerCommissionInDatabase',
    'mutateCustomerFundsInDatabase', 'mutateFinanceInDatabase'].includes(event.method);
}
function combineMemorySamples(desktop, mobile, apiDriverRssBytes = null) {
  const validBytes = value => Number.isSafeInteger(value) && value > 0;
  const mobileAgeMs = Number.isFinite(desktop?.at) && Number.isFinite(mobile?.at) ? Math.abs(desktop.at - mobile.at) : null;
  const fresh = mobileAgeMs !== null && mobileAgeMs <= 15000;
  const sum = field => fresh && validBytes(desktop?.[field]) && validBytes(mobile?.[field]) ? desktop[field] + mobile[field] : null;
  const workingSetBytes = sum('workingSetBytes'), privateBytes = sum('privateBytes');
  return { at: desktop?.at, source: 'combined-application-processes',
    complete: desktop?.complete === true && mobile?.complete === true && fresh
      && desktop.source === 'windows-descendant-processes' && mobile.source === 'windows-descendant-processes'
      && Number.isSafeInteger(workingSetBytes) && Number.isSafeInteger(privateBytes),
    workingSetBytes, privateBytes, desktopComplete: desktop?.complete === true, mobileComplete: mobile?.complete === true,
    mobileSampleAt: mobile?.at ?? null, mobileAgeMs, mobileFresh: fresh, apiDriverRssBytes };
}
function memoryWindow(samples, start, end) {
  const selected = samples.filter(row => row.at >= start && row.at <= end && row.complete === true);
  const gaps = selected.slice(1).map((row, index) => row.at - selected[index].at);
  return { startedAt: start, endedAt: end, samples: selected.length,
    workingSetMedian: ui.percentile(selected.map(row => row.workingSetBytes), 0.5),
    privateMedian: ui.percentile(selected.map(row => row.privateBytes), 0.5),
    observedSpanMs: selected.length ? selected.at(-1).at - selected[0].at : 0,
    maximumGapMs: maximum(gaps) };
}
function growthMetrics(samples, start, end, sanity = false) {
  const warmup = sanity ? 0 : POLICY.warmupMinutes * MINUTE;
  const width = sanity ? Math.min(30 * 1000, (end - start) / 4) : POLICY.windowMinutes * MINUTE;
  const first = memoryWindow(samples, start + warmup, start + warmup + width), last = memoryWindow(samples, end - width, end);
  const growth = (before, after) => Number.isFinite(before) && before > 0 && Number.isFinite(after) ? after / before - 1 : null;
  const workingSetGrowth = growth(first.workingSetMedian, last.workingSetMedian), privateGrowth = growth(first.privateMedian, last.privateMedian);
  const withinTenPercent = (before, after) => Number.isSafeInteger(before) && before > 0 && Number.isSafeInteger(after)
    && BigInt(after) * 10n <= BigInt(before) * 11n;
  const adequate = [first, last].every(window => window.samples >= POLICY.minimumWindowSamples && window.observedSpanMs >= width - POLICY.maximumMemoryGapMs
    && window.maximumGapMs !== null && window.maximumGapMs <= POLICY.maximumMemoryGapMs);
  const trendRows = samples.filter(row => row.at >= start + warmup && row.at <= end && row.complete);
  const slope = field => {
    const n = trendRows.length; if (n < 2) return null;
    const xMean = trendRows.reduce((sum, row) => sum + (row.at - start) / 3600000, 0) / n;
    const yMean = trendRows.reduce((sum, row) => sum + row[field], 0) / n;
    let numerator = 0, denominator = 0;
    for (const row of trendRows) { const x = (row.at - start) / 3600000 - xMean; numerator += x * (row[field] - yMean); denominator += x * x; }
    return denominator ? numerator / denominator : null;
  };
  return { warmupMinutes: warmup / MINUTE, windowMinutes: width / MINUTE, first, last, workingSetGrowth, privateGrowth,
    workingSetBytesPerHour: slope('workingSetBytes'), privateBytesPerHour: slope('privateBytes'), adequate,
    passed: !sanity && adequate && workingSetGrowth !== null && privateGrowth !== null
      && withinTenPercent(first.workingSetMedian, last.workingSetMedian) && withinTenPercent(first.privateMedian, last.privateMedian) };
}

function validateCrossMonth(indexFile, hashes, sanity) {
  if (!indexFile) return { passed: false, reason: 'No controlled cross-month evidence in sanity mode' };
  const file = path.resolve(indexFile), value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.kind, 'controlled-business-boundary-evidence-index');
  assert.equal(value.passed, true);
  const required = ['src/store.js', 'src/store/customer-commission.js', 'src/shared/customer-commission.js', 'src/shared/mobile-order.js', 'src/store/monthly-return.js', 'src/store/return-funds.js'];
  for (const source of required) assert.equal(value.sourceHashes?.[source], hashes[source], 'Cross-month evidence belongs to a different source revision: ' + source);
  const checks = (value.checks || []).filter(check => check.boundary === 'cross-month');
  assert(checks.length && checks.every(check => check.passed === true && check.independent === true), 'An independent cross-month check is required');
  const sourceSha256 = require('./release-source-snapshot').fingerprint(hashes);
  for (const check of sanity ? checks : value.checks) {
    const evidenceFile = path.resolve(path.dirname(file), check.evidencePath);
    assert.equal(hashFile(evidenceFile), check.sha256, 'Cross-month evidence file changed');
    const execution = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'));
    assert.equal(execution.passed, true, 'Referenced cross-month execution did not pass');
    if (!sanity) {
      // The driver has the current source hashes, not the release index's
      // original freeze timestamp. Reject wrong content/source before an 8h
      // run; the final release gate also checks against that original freeze.
      require('./release-evidence-proofs').boundaryProof(execution,
        { sha256: sourceSha256, createdAt: execution.startedAt }, check.boundary);
    }
  }
  return { passed: true, file, sha256: hashFile(file), checks, sanity };
}

function summarizeGroups(groups, sanity) {
  return [...groups].map(([name, group]) => {
    const durations = group.times, feedback = group.feedback;
    return { name, attempts: group.attempts, successes: group.successes, p95Ms: ui.percentile(durations), maxMs: maximum(durations),
      feedback: { samples: feedback.length, p95Ms: ui.percentile(feedback), maxMs: maximum(feedback) },
      passed: !sanity && group.attempts >= POLICY.minimumRepetitions && group.successes === group.attempts
        && durations.length === group.attempts && ui.percentile(durations) <= POLICY.p95Ms && maximum(durations) <= POLICY.maximumMs
        && (!feedback.length || ui.percentile(feedback) <= POLICY.feedbackP95Ms) };
  });
}

async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv), manifestPath = path.resolve(options.fixture), fixture = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(fixture.kind, 'native-v2-scale-fixture'); assert.equal(fixture.status, 'verified');
  assert(inDirectory(fixture.dataRoot, fixture.root) && inDirectory(fixture.databaseFile, fixture.dataRoot), 'Use an isolated generator fixture, never a real ledger');
  assert(options.sanity || fixture.options.orders === POLICY.orderTier, 'Formal stability uses the verified 200,000-order tier');
  assert(options.sanity || fixture.qualification !== 'author-sanity-not-scale-gate');
  assert(options.sanity || fixture.enrichment?.status === 'completed', 'Formal fixture needs the historical-action enrichment phase');
  assert(options.sanity || process.platform === 'win32', 'Formal WS/private-byte measurements require the Windows process-tree sampler');
  assert(scenarios.SCENARIOS.includes('order-create'), 'The shared scenario set must retain the real order-create backup-overlap anchor');
  assert.equal(new Set(scenarios.SCENARIOS).size, scenarios.SCENARIOS.length, 'The scenario inventory must not contain duplicate names');
  assert(options.sanity || options.durationMs >= scenarios.SCENARIOS.length * POLICY.minimumRepetitions * POLICY.cadenceMs,
    'Increase --hours so the current complete scenario set can each receive 30 one-minute-slot samples');
  assert(fixture.sqlVerification?.evidencePath && fs.existsSync(fixture.sqlVerification.evidencePath), 'Independent fixture evidence is required');
  const verified = JSON.parse(fs.readFileSync(fixture.sqlVerification.evidencePath, 'utf8'));
  assert.equal(verified.passed, true); assert(Number(verified.orderCount) >= fixture.options.orders);
  if (!options.sanity) assert.equal(verified.checkerSha256, hashFile(path.join(repository, 'scripts/scale-fixture-verify.js')), 'Reverify the fixture with the current independent checker');
  const actualOrders = Number(readSql(fixture.databaseFile, 'SELECT COUNT(*) AS n FROM sales_order')[0].n);
  assert(actualOrders >= fixture.options.orders, 'The active fixture must not shrink below the verified tier');
  let fixtureIdentity, independentSqlSha256;
  if (!options.sanity) {
    assert.equal(verified.manifestPath, manifestPath); assert.equal(verified.databaseFile, path.resolve(fixture.databaseFile));
    fixtureIdentity = require('./scale-fixture-verify').captureFixtureIdentity(manifestPath, path.resolve(fixture.databaseFile));
    assert.deepEqual(fixtureIdentity, verified.fixtureIdentity, 'Reverify this exact initial database/WAL/manifest before the formal whole stability run');
    assert.equal(actualOrders, fixtureIdentity.orderCount);
    independentSqlSha256 = hashFile(fixture.sqlVerification.evidencePath);
  }
  const root = path.resolve(options['output-root'] || path.join(fixture.root, 'evidence', 'stability-' + Date.now().toString(36)));
  assert(!fs.existsSync(root), 'Evidence directories must be new; failed runs are preserved'); fs.mkdirSync(root, { recursive: true });
  const files = Object.fromEntries(['samples', 'memory', 'feedback', 'mobile-requests', 'mobile-ui', 'backup-progress', 'writer-spans', 'events', 'errors'].map(name => [name, path.join(root, name + '.jsonl')]));
  const append = (name, value) => fs.appendFileSync(files[name], json(value) + '\n');
  const beforeHashes = sourceHashes(), started = ui.epoch();
  const report = { format: 1, kind: 'real-ui-mixed-stability', runId: crypto.randomUUID(), qualification: options.sanity ? 'sanity-not-acceptance' : 'formal-stability-awaiting-gates',
    timingProtocol: 'trusted-click-paint-v2',
    root, fixture: manifestPath, fixtureManifestSha256: hashFile(manifestPath), fixtureOrders: fixture.options.orders, initialOrderCount: actualOrders,
    databaseFile: path.resolve(fixture.databaseFile), fixtureIdentity, independentSqlSha256,
    requestedDurationMs: options.durationMs, policy: POLICY, scenarios: [...scenarios.SCENARIOS], sourceHashesBefore: beforeHashes, files,
    startedAt: new Date().toISOString(), startedAtEpoch: started, sourceFrozen: false, overallAcceptancePassed: false,
    environment: { platform: process.platform, os: os.release(), totalMemoryBytes: os.totalmem(), cpu: os.cpus()[0]?.model,
      browserAvailability: 'absent', browserFallbackReason: 'Browser plugin not available; existing Playwright Electron harness and local installed Chromium are used.' },
    measurement: { cadence: options.sanity ? 'Sanity compactly exercises the complete exported scenario set per cycle; never acceptance.'
        : 'One desktop scenario per minute, rotating through the complete current exported set; scheduling overruns are diagnostic, not a product throughput SLO.',
      desktop: 'Renderer-captured trusted initiating click through correct DOM and renderer following-paint epoch; driver envelope/preparation feedback are retained separately; independent SQL check afterwards.',
      mobile: 'Three independent real local HTTPS authentication/keepalive sessions, plus one rendered sales mobile page. API and DOM timings are separate.',
      concurrency: 'Mobile writes occur between desktop SQL-oracle windows; reads remain concurrent. Triple overlap requires an actual desktop business writer span and a mobile request between native phaseStarted and completed-copy producer epochs; integrity, hashing, queueing and IPC delivery are excluded.',
      memory: 'Electron tree WS/private and one mobile-browser process tree are sampled separately and as a combined application footprint; API driver RSS is diagnostic only. No forced GC.',
      boundaries: 'Real UTC, Asia/Shanghai and configured business dates are recorded; cross-month behavior comes from separately hashed independent controlled evidence. No host clock edits.' },
    errors: [], expectedRejections: 0, pageErrors: [], consoleErrors: [], cycles: [], backup: null, mobileClients: [],
    memoryPeak: { desktopWorkingSetBytes: 0, desktopPrivateBytes: 0, mobileWorkingSetBytes: 0, mobilePrivateBytes: 0, combinedWorkingSetBytes: 0, combinedPrivateBytes: 0 },
    sampleCounts: {}, stage: 'preflight' };
  const save = () => { fs.writeFileSync(path.join(root, 'result.json.writing'), JSON.stringify(report, null, 2) + '\n'); fs.renameSync(path.join(root, 'result.json.writing'), path.join(root, 'result.json')); };
  const groups = new Map(), feedbackGroups = new Map(), memory = [], requests = [], writerSpans = [], desktopIntervals = [];
  let session, mobileServer, browser, mobilePage, clients = [], stop = false, stopping = false, mobileSampler, lastMobileMemory, readLoop, traceTimer, backupPromise;
  const fail = (stage, error) => { const value = { at: ui.epoch(), stage, ...errorValue(error) }; report.errors.push(value); append('errors', value); stop = true; save(); };
  const addGroup = (name, record) => { if (!groups.has(name)) groups.set(name, { attempts: 0, successes: 0, times: [], feedback: [] });
    const group = groups.get(name); group.attempts++; if (record.success) group.successes++; if (Number.isFinite(record.durationMs)) group.times.push(record.durationMs);
    group.feedback.push(...[...(record.feedback || []),...(record.preparationFeedback || [])].map(row => row.durationMs)); report.sampleCounts[name] = group.attempts; };
  const onSignal = () => { report.interrupted = true; stop = true; append('events', { at: ui.epoch(), kind: 'interrupted' }); save(); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  save();
  // Runtime functions follow. Every asynchronous path records failure before
  // propagation; retries never erase an original sample.
  function observeMemory(sample) {
    const combined = combineMemorySamples(sample, lastMobileMemory, process.memoryUsage().rss);
    // Preserve the producer sample before validating it, including root-only
    // startup samples and later incomplete snapshots. Missing values are null.
    append('memory', { desktop: sample, combined });
    memory.push(combined);
    if (sample.complete && (!sample.rows?.some(row => Number(row.Id) === sample.rootPid)
      || !(sample.workingSetBytes > 0 && sample.privateBytes > 0))) {
      fail('desktop-memory-sampling', new Error('A declared complete desktop sample lacks the live root or actual WS/private bytes'));
    }
    const peak = report.memoryPeak;
    for (const [field, value] of [['desktopWorkingSetBytes', sample.workingSetBytes], ['desktopPrivateBytes', sample.privateBytes],
      ['combinedWorkingSetBytes', combined.workingSetBytes], ['combinedPrivateBytes', combined.privateBytes]]) {
      if (Number.isFinite(value)) peak[field] = Math.max(peak[field], value);
    }
    if (!options.sanity && maximumKnownMemoryPeak(peak) > POLICY.processBytes && !stop) {
      fail('memory-peak', new Error('Combined application process WS/private exceeds 2 GiB'));
    }
  }
  function samplerErrors() {
    return [...(session?.memory.errors || []).map(error => ({ surface: 'desktop', ...error })),
      ...(mobileSampler?.errors || []).map(error => ({ surface: 'mobile', ...error }))];
  }
  async function stopMemorySamplers() {
    const samplers = [['desktop', session?.memory], ['mobile', mobileSampler]].filter(([, sampler]) => sampler);
    const results = await Promise.allSettled(samplers.map(([, sampler]) => sampler.stop()));
    report.memorySamplerStops ||= {};
    for (let index = 0; index < results.length; index++) {
      const result = results[index], surface = samplers[index][0];
      if (result.status === 'fulfilled') report.memorySamplerStops[surface] = result.value ?? null;
      else fail(surface + '-memory-stop', result.reason);
    }
  }
  const traceOffsets = new Map();
  function collectTraces() {
    if (!session) return;
    const directory = path.join(session.sessionRoot, 'performance');
    if (!fs.existsSync(directory)) return;
    for (const name of fs.readdirSync(directory).sort()) {
      if (name.endsWith('.overflow')) { report.traceOverflow = true; continue; }
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(directory, name), prior = traceOffsets.get(file) || { offset: 0, tail: '' }, size = fs.statSync(file).size;
      assert(size >= prior.offset, 'A trace file was truncated during measurement');
      const fd = fs.openSync(file, 'r'), buffer = Buffer.allocUnsafe(64 * 1024);
      try {
        while (prior.offset < size) {
          const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - prior.offset), prior.offset); if (!n) break;
          prior.offset += n; const lines = (prior.tail + buffer.subarray(0, n).toString('utf8')).split('\n'); prior.tail = lines.pop();
          for (const line of lines) if (line.trim()) {
            const event = JSON.parse(line);
            if (event.kind === 'span') report.traceSpans = (report.traceSpans || 0) + 1;
            if (event.kind !== 'span' || event.role !== 'writer' || !String(event.method).startsWith('mutate')
              || event.errorCode || !(event.sqlChanges > 0)) continue;
            const record = { startedAt: event.startedAt, endedAt: event.startedAt + event.durationMs,
              method: event.method, action: event.action, requestId: event.requestId, sqlChanges: event.sqlChanges,
              desktopBusiness: isDesktopMutation(event), source: file };
            writerSpans.push(record); append('writer-spans', record);
          }
        }
      } finally { fs.closeSync(fd); }
      assert(Buffer.byteLength(prior.tail) < MiB, 'Trace line is unexpectedly large'); traceOffsets.set(file, prior);
    }
  }
  async function drainFeedback(page, source, from, to, preparation) {
    const rows = await page.evaluate(key => { const value = window[key]; if (!value) return [];
      const rows = value.feedback.splice(0); return rows; }, source === 'desktop' ? '__scaleUiObservations' : '__stabilityUiObservations');
    for (const row of rows) {
      append('feedback', { source, ...row, measuredAction: row.at >= from && row.at <= to });
      const key = source + ':' + row.interaction;
      if (!feedbackGroups.has(key)) feedbackGroups.set(key, []);
      feedbackGroups.get(key).push(row.durationMs);
    }
    if (preparation) preparation.preparationFeedback = rows.filter(row => row.at >= preparation.preparationStartedAt && row.at <= preparation.preparationEndedAt);
    return rows.filter(row => row.at >= from && row.at <= to);
  }
  async function apiRequest(client, route, { method = 'GET', body, expected = [200], token = client.token, kind = 'orders-list', ordinary = true, verify } = {}) {
    const record = { client: client.id, actorType: client.loginType, route, method, kind, ordinary, startedAt: ui.epoch() };
    let timer;
    try {
      const result = await new Promise((resolve, reject) => {
        const req = https.request({ hostname: '127.0.0.1', port: client.port, path: route, method, rejectUnauthorized: false, agent: client.agent,
          headers: { 'Content-Type': 'application/json', ...require('../src/shared/mobile-identity').identityHeaders(client.identity), 'x-mobile-money-format': '2',
            ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, res => {
          const chunks = []; let bytes = 0;
          res.on('data', chunk => { bytes += chunk.length; if (bytes > POLICY.maximumResponseBytes) req.destroy(new Error('Mobile response exceeded the bounded test-reader capacity')); else chunks.push(chunk); });
          res.on('error', reject); res.on('end', () => {
            try { resolve({ status: res.statusCode, bytes, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); }
          });
        });
        timer = setTimeout(() => req.destroy(new Error('Mobile HTTPS request exceeded 5000 ms')), POLICY.maximumMs);
        req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
      });
      clearTimeout(timer); record.endedAt = ui.epoch(); record.durationMs = record.endedAt - record.startedAt;
      record.status = result.status; record.bytes = result.bytes;
      assert(expected.includes(result.status), 'Unexpected mobile HTTP ' + result.status + ': ' + String(result.body?.error || result.body?.code || ''));
      if (verify) record.correctness = await verify(result);
      record.success = true;
      return result;
    } catch (error) { record.success = false; record.error = errorValue(error); throw error; }
    finally {
      clearTimeout(timer); record.endedAt ||= ui.epoch(); record.durationMs ??= record.endedAt - record.startedAt;
      append('mobile-requests', record); requests.push({ client: client.id, startedAt: record.startedAt, endedAt: record.endedAt, success: record.success, ordinary });
      if (ordinary) addGroup('api:' + client.id + ':' + kind, record);
    }
  }
  async function loginClient(client, renew = false) {
    client.authenticating = true;
    try {
      while (client.busy) await ui.delay(20);
      if (renew) {
        const previous = client.token;
        await apiRequest(client, '/mobile/auth/logout', { method: 'POST', kind: 'logout', ordinary: false });
        const rejected = await apiRequest(client, '/mobile/orders?summaryOnly=1&page=1&pageSize=1', { token: previous, expected: [401, 403], kind: 'revoked-token-check', ordinary: false });
        report.expectedRejections++; append('events', { at: ui.epoch(), kind: 'old-mobile-token-rejected', client: client.id, status: rejected.status });
      }
      const result = await apiRequest(client, '/mobile/auth/login', { method: 'POST', token: '', ordinary: false, kind: 'login',
        body: { ...client.identity, clientVersion: 4, loginType: client.loginType, account: client.account, password: '123456' },
        verify(result) {
          assert(result.body.token && result.body.actor?.id === client.actorId, 'Mobile login must resolve the chosen real fixture actor');
          return { actorId: result.body.actor.id, loginType: client.loginType };
        } });
      assert(result.body.token && result.body.actor?.id === client.actorId, 'Mobile login must resolve the chosen real fixture actor');
      client.token = result.body.token; client.lastLogin = ui.epoch(); client.logins++;
    } finally { client.authenticating = false; }
  }
  async function mobileRead(client) {
    if (client.busy || client.authenticating || stopping) return;
    client.busy = true;
    try {
      const page = client.nextPage || 1;
      const result = await apiRequest(client, '/mobile/orders?summaryOnly=1&page=' + page + '&pageSize=' + POLICY.mobilePageSize, { verify(result) {
        const orders = result.body.orders; assert(Array.isArray(orders) && orders.length <= POLICY.mobilePageSize);
        const storedByNo = new Map((orders.length ? readSql(fixture.databaseFile,
          'SELECT order_no,customer_id,sales_rep,money_currency_code FROM sales_order WHERE order_no IN (' + orders.map(() => '?').join(',') + ')',
          orders.map(row => row.orderNo)) : []).map(row => [row.order_no, row]));
        for (const row of orders) {
          assert(row.detailsDeferred === true && !Object.hasOwn(row, 'items') && !Object.hasOwn(row, 'paymentRecords'), 'Mobile list must use the actual bounded summary contract');
          const stored = storedByNo.get(row.orderNo);
          assert(stored && stored.money_currency_code === row.currencyCode);
          if (client.loginType === 'customer') assert.equal(stored.customer_id, client.actorId);
          else assert.equal(String(stored.sales_rep).trim().toLowerCase(), client.account.trim().toLowerCase());
        }
        return { rows: orders.length, page, ownerAndCurrencyCheckedWithSql: true, summaryOnly: true };
      } });
      client.pageCount = Math.max(1, Math.ceil(Number(result.body.total || 0) / POLICY.mobilePageSize));
      client.nextPage = page >= client.pageCount ? 1 : page + 1; client.reads++;
    } finally { client.busy = false; }
  }
  async function mobileWrite(client, cycle) {
    while (client.busy || client.authenticating) await ui.delay(20);
    client.busy = true;
    try {
      const money = require('../src/shared/money');
      const goods = readSql(fixture.databaseFile, "SELECT id,price,money_currency_code FROM goods WHERE money_currency_code='NGN' ORDER BY id DESC LIMIT 1")[0];
      assert(goods && goods.id !== scenarios.scenarioContext(fixture, session.page).firstGoods.id, 'Mobile writes use a different SKU from desktop stock oracles');
      const decimal = money.minorToDecimal(goods.price, 'NGN');
      const catalog = await apiRequest(client, '/mobile/catalog/goods?goodsIds=' + goods.id + '&page=1&pageSize=30', { kind: 'catalog', verify(result) {
        assert.equal(result.body.goods?.length, 1); assert.equal(result.body.goods[0].id, goods.id);
        assert.equal(result.body.goods[0].price, decimal); return { goodsId: goods.id, confirmedPrice: decimal, currencyCode: 'NGN' };
      } });
      const body = { ...client.identity, submissionProtocol: 4, amountFormatVersion: 2,
        clientOrderId: 'stability-' + report.runId + '-' + client.id + '-' + cycle, customerId: client.customerId,
        confirmedCurrency: 'NGN', confirmedTotal: catalog.body.goods[0].price, items: [{ goodsId: goods.id, quantity: 1, confirmedUnitPrice: catalog.body.goods[0].price }] };
      let row;
      const created = await apiRequest(client, '/mobile/orders', { method: 'POST', body, kind: 'order-create', verify(result) {
        const no = result.body.order?.orderNo; assert(no);
        row = readSql(fixture.databaseFile, 'SELECT id,customer_id,financial_effective,quantity,order_amount,paid_amount,money_currency_code FROM sales_order WHERE order_no=?', [no])[0];
        assert(row && row.customer_id === client.customerId && row.financial_effective === 0 && row.quantity === 1
          && row.order_amount === goods.price && row.paid_amount === 0 && row.money_currency_code === 'NGN');
        return { orderNo: no, ...row };
      } });
      const no = created.body.order.orderNo;
      await apiRequest(client, '/mobile/orders', { method: 'POST', body, kind: 'order-replay', verify(result) {
        assert.equal(result.body.order?.orderNo, no, 'Mobile retry must not create a second order'); return { originalOrderNo: no };
      } });
      await apiRequest(client, '/mobile/orders/' + encodeURIComponent(no), { kind: 'order-detail', verify(result) {
        assert.equal(result.body.order?.id, row.id);
        assert.equal(result.body.order?.customer, readSql(fixture.databaseFile, 'SELECT name FROM customer WHERE id=?', [client.customerId])[0].name);
        assert.equal(result.body.order?.orderAmount, decimal); assert.equal(result.body.order?.items?.length, 1);
        return { orderNo: no, ownerAndAmountChecked: true, fullItems: 1 };
      } });
      client.lastOrderNo = no; client.writes++;
      append('events', { at: ui.epoch(), kind: 'mobile-order-sql-verified', client: client.id, orderNo: no, orderId: row.id, customerId: row.customer_id, quantity: 1, unpaid: true });
    } finally { client.busy = false; }
  }
  async function startClients() {
    const status = await session.page.evaluate(() => window.nativeDesktopAPI.getMobileStatus());
    assert(status.running && Number.isInteger(status.port), 'The actual desktop application mobile HTTPS server must be running');
    report.mobileServer = { protocol: 'https', host: '127.0.0.1', port: status.port };
    const desktopCustomer = scenarios.scenarioContext(fixture, session.page).customer.id;
    const customers = readSql(fixture.databaseFile, "SELECT id,name,sales_rep FROM customer WHERE COALESCE(mobile_enabled,1)<>0 AND id<>? ORDER BY id LIMIT 2", [desktopCustomer]);
    assert.equal(customers.length, 2, 'Need two enabled, distinct customer clients away from the desktop financial oracle');
    const rep = readSql(fixture.databaseFile, 'SELECT id,name FROM sales_representative WHERE name_key=? AND COALESCE(mobile_enabled,1)<>0', [customers[0].sales_rep.toLowerCase()])[0];
    assert(rep, 'The third client must be the enabled real representative of its target customer');
    clients = [...customers.map((row, index) => ({ id: 'customer-' + (index + 1), loginType: 'customer', actorId: row.id, customerId: row.id, account: row.name })),
      { id: 'sales-1', loginType: 'salesRep', actorId: rep.id, customerId: customers[0].id, account: rep.name }]
      .map(client => ({ ...client, port: status.port, agent: new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false }), identity: {}, reads: 0, writes: 0, logins: 0, nextPage: 1 }));
    const config = await apiRequest(clients[0], '/mobile/public-config', { ordinary: false, kind: 'public-config' });
    assert.equal(config.body.amountFormatVersion, 2);
    for (const client of clients) { client.identity = { receiverId: config.body.receiverId, ledgerIdentity: config.body.ledgerIdentity }; await loginClient(client); }
    report.mobileClients = clients.map(({ id, loginType, actorId, customerId, account }) => ({ id, loginType, actorId, customerId, account }));
    report.businessTimeZone = readSql(fixture.databaseFile, "SELECT value FROM app_meta WHERE key='commission_business_time_zone'")[0]?.value || 'Africa/Lagos';
    readLoop = (async () => {
      while (!stopping) {
        const outcomes = await Promise.allSettled(clients.map(client => mobileRead(client)));
        for (const result of outcomes) if (result.status === 'rejected' && !stopping) fail('mobile-read', result.reason);
        await ui.delay(report.backup?.active ? 200 : POLICY.mobileReadIntervalMs);
      }
    })();
  }
  async function mobileUiLogin(renew = false) {
    const client = clients[2];
    if (renew) {
      if (await mobilePage.locator('#backOrders').isVisible()) await mobilePage.locator('#backOrders').click();
      await mobilePage.locator('button[data-view="me"]').click(); await mobilePage.locator('#logoutBtn').click(); await mobilePage.locator('#confirmOk').click();
      await mobilePage.locator('#loginForm').waitFor({ state: 'visible' });
    }
    await mobilePage.waitForFunction(() => ['#confirmCompanyEntry', '#loginForm'].some(selector => {
      const element = document.querySelector(selector); return element && element.getBoundingClientRect().height > 0;
    }));
    if (await mobilePage.locator('#confirmCompanyEntry').isVisible()) await mobilePage.locator('#confirmCompanyEntry').click();
    await mobilePage.locator('#loginForm').waitFor({ state: 'visible' });
    await mobilePage.locator('[data-role="salesRep"]').click();
    await mobilePage.locator('input[name="account"]').fill(client.account);
    await mobilePage.locator('input[name="password"]').fill('123456');
    await mobilePage.locator('#loginForm button[type="submit"]').click(); await mobilePage.locator('.app-shell').waitFor({ state: 'visible' });
    report.mobileUiLogins = (report.mobileUiLogins || 0) + 1;
  }
  async function startMobileUi() {
    const { chromium } = require('../vendor/test-runner/node_modules/playwright');
    const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', chromium.executablePath()].find(file => fs.existsSync(file));
    assert(executablePath, 'An installed Chromium browser is required for the real mobile page');
    mobileServer = await chromium.launchServer({ executablePath, headless: true });
    mobileSampler = ui.startWindowsProcessTreeSampling(mobileServer.process().pid, {
      rootProcess: mobileServer.process(),
      onEvent: value => append('events', { kind: 'mobile-memory-sampler-event', event: value }),
      onSample: sample => {
        lastMobileMemory = sample;
        append('memory', { source: 'mobile-browser-processes', mobile: sample });
        if (sample.complete && (!sample.rows?.some(row => Number(row.Id) === sample.rootPid)
          || !(sample.workingSetBytes > 0 && sample.privateBytes > 0))) {
          fail('mobile-memory-sampling', new Error('A declared complete mobile sample lacks the live root or actual WS/private bytes'));
        }
        for (const [field, value] of [['mobileWorkingSetBytes', sample.workingSetBytes], ['mobilePrivateBytes', sample.privateBytes]]) {
          if (Number.isFinite(value)) report.memoryPeak[field] = Math.max(report.memoryPeak[field], value);
        }
        if (!options.sanity && maximumKnownMemoryPeak(report.memoryPeak) > POLICY.processBytes && !stop) {
          fail('memory-peak', new Error('An observed application process component exceeds 2 GiB'));
        }
      }
    });
    browser = await chromium.connect(mobileServer.wsEndpoint());
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    await context.addInitScript(() => {
      window.__stabilityUiObservations = { feedback: [] };
      for (const type of ['input', 'click']) document.addEventListener(type, event => {
        if (!event.isTrusted) return; const started = performance.now();
        const control = event.target instanceof Element ? event.target.closest('button,[data-detail]') : null;
        const targetId = ['refreshOrders','backOrders'].includes(control?.id) ? control.id : '';
        const targetKind = targetId === 'refreshOrders' ? 'mobile-list' : control?.hasAttribute('data-detail') ? 'mobile-detail' : 'mobile-control';
        const row = { at: performance.timeOrigin + started, interaction: type, trusted: true, targetId, targetKind };
        const measurement = window.__stabilityUiObservations.measurement;
        if (type === 'click' && measurement && !measurement.initialClick) measurement.initialClick = row;
        requestAnimationFrame(() => window.__stabilityUiObservations.feedback.push({ ...row, durationMs: performance.now() - started }));
      }, true);
    });
    mobilePage = await context.newPage(); mobilePage.setDefaultTimeout(POLICY.maximumMs);
    mobilePage.on('pageerror', error => { report.pageErrors.push({ source: 'mobile', message: error.message }); fail('mobile-ui-pageerror', error); });
    mobilePage.on('console', message => { if (message.type() === 'error') { const row = { at: ui.epoch(), source: 'mobile', text: message.text().slice(0, 2000), location: message.location() };
      row.expected = /\/favicon\.ico(?:\?|$)/.test(row.location?.url || '');
      report.consoleErrors.push(row); append('events', { kind: 'console-error', ...row });
      if (!row.expected) fail('mobile-ui-console', new Error(row.text)); } });
    await mobilePage.goto('https://127.0.0.1:' + report.mobileServer.port + '/mobile/');
    await mobileUiLogin(); report.mobileUi = { url: mobilePage.url(), title: await mobilePage.title(), viewport: { width: 390, height: 844 }, browser: executablePath };
    assert(await mobilePage.locator('.app-shell').innerText(), 'The mobile UI must not be blank');
    await mobileSampler.ready();
    report.memoryMonitorPids = { desktop: session.memory.monitorPid ?? null, mobile: mobileSampler.monitorPid ?? null };
    await mobilePage.screenshot({ path: path.join(root, 'mobile-start.png') });
  }
  async function mobileUiRound(cycle) {
    await mobilePage.bringToFront();
    const preparationStartedAt = ui.epoch();
    if (await mobilePage.locator('#backOrders').isVisible()) await mobilePage.locator('#backOrders').click();
    await mobilePage.locator('button[data-view="orders"]').click(); await mobilePage.locator('#refreshOrders').waitFor({ state: 'visible' });
    await ui.nextPaint(mobilePage);
    const record = { cycle, scenario: 'mobile-ui-list', preparationStartedAt, preparationEndedAt: ui.epoch() };
    record.preparationMs = record.preparationEndedAt - record.preparationStartedAt;
    record.driverStartedAt = ui.epoch(); record.startedAt = record.driverStartedAt;
    record.displayBefore = await mobilePage.evaluate(() => { window.__stabilityUiObservations.measurement = { initialClick: null }; return { visibility: document.visibilityState, focused: document.hasFocus() }; });
    try {
      const [response] = await Promise.all([mobilePage.waitForResponse(res => new URL(res.url()).pathname === '/mobile/orders' && res.request().method() === 'GET'), mobilePage.locator('#refreshOrders').click()]);
      assert.equal(response.status(), 200); const body = await response.json(); assert(Array.isArray(body.orders));
      await mobilePage.waitForFunction(numbers => numbers.every(no => [...document.querySelectorAll('.order-card')].some(row => row.getAttribute('data-mobile-row') === 'order:' + no)), body.orders.map(row => row.orderNo));
      record.paintAt = await ui.nextPaint(mobilePage); record.driverEndedAt = ui.epoch(); record.driverDurationMs = record.driverEndedAt - record.driverStartedAt;
      const observed = await mobilePage.evaluate(() => ({ initialClick: window.__stabilityUiObservations.measurement?.initialClick, paint: window.__scaleUiPaintState }));
      record.initialClick = observed.initialClick; assert(record.initialClick?.trusted && record.initialClick.targetKind === 'mobile-list');
      record.startedAt = record.initialClick.at; record.endedAt = record.paintAt; record.durationMs = record.endedAt - record.startedAt;
      record.displayAfter = { visibility: observed.paint.visibility, focused: observed.paint.focused };
      if (!options.sanity) assert(record.displayBefore.visibility === 'visible' && record.displayBefore.focused && record.displayAfter.visibility === 'visible' && record.displayAfter.focused, 'Formal mobile UI measurement requires the active visible window');
      assert(await mobilePage.locator('.order-card').count() <= 150, 'The rendered mobile list must stay bounded');
      record.success = true; record.rows = body.orders.length; record.total = body.total;
      record.correctness = { rows: body.orders.length, total: body.total, orderNumbers: body.orders.map(row => row.orderNo) };
      record.feedback = await drainFeedback(mobilePage, 'mobile', record.startedAt, record.endedAt, record);
    } catch (error) { record.error = errorValue(error); record.success = false; throw error; }
    finally { await mobilePage.evaluate(() => { window.__stabilityUiObservations.measurement = null; }).catch(() => {}); record.driverEndedAt ||= ui.epoch(); record.driverDurationMs ??= record.driverEndedAt-record.driverStartedAt; record.endedAt ||= record.driverEndedAt; record.durationMs ??= record.endedAt - record.startedAt; append('mobile-ui', record); addGroup('mobile-ui:list', record); }
    const button = mobilePage.locator('[data-detail]').first(); assert(await button.count(), 'The live mobile list needs a real order to open');
    const orderNo = await button.getAttribute('data-detail'), detail = { cycle, scenario: 'mobile-ui-detail', orderNo, preparationStartedAt: ui.epoch() };
    await mobilePage.bringToFront(); await ui.nextPaint(mobilePage);
    detail.preparationEndedAt = ui.epoch(); detail.preparationMs = detail.preparationEndedAt-detail.preparationStartedAt;
    detail.driverStartedAt = ui.epoch(); detail.startedAt = detail.driverStartedAt;
    detail.displayBefore = await mobilePage.evaluate(() => { window.__stabilityUiObservations.measurement = { initialClick: null }; return { visibility: document.visibilityState, focused: document.hasFocus() }; });
    try {
      await button.click(); await mobilePage.locator('.order-detail h2').filter({ hasText: orderNo }).waitFor({ state: 'visible' });
      detail.paintAt = await ui.nextPaint(mobilePage); detail.driverEndedAt = ui.epoch(); detail.driverDurationMs = detail.driverEndedAt-detail.driverStartedAt;
      const observed = await mobilePage.evaluate(() => ({ initialClick: window.__stabilityUiObservations.measurement?.initialClick, paint: window.__scaleUiPaintState }));
      detail.initialClick=observed.initialClick; assert(detail.initialClick?.trusted && detail.initialClick.targetKind==='mobile-detail');
      detail.startedAt=detail.initialClick.at; detail.endedAt=detail.paintAt; detail.durationMs=detail.endedAt-detail.startedAt;
      detail.displayAfter={visibility:observed.paint.visibility,focused:observed.paint.focused};
      if (!options.sanity) assert(detail.displayBefore.visibility==='visible'&&detail.displayBefore.focused&&detail.displayAfter.visibility==='visible'&&detail.displayAfter.focused,'Formal mobile detail lost the active visible window');
      const stored = readSql(fixture.databaseFile, 'SELECT quantity FROM sales_order WHERE order_no=?', [orderNo])[0]; assert(stored);
      const itemCount = await mobilePage.locator('.order-detail .detail-item').count(); assert(itemCount > 0);
      detail.correctness = { orderNo, quantity: stored.quantity, itemCount };
      detail.success = true; detail.feedback = await drainFeedback(mobilePage, 'mobile', detail.startedAt, detail.endedAt, detail);
    } catch (error) { detail.error = errorValue(error); detail.success = false; throw error; }
    finally { await mobilePage.evaluate(() => { window.__stabilityUiObservations.measurement = null; }).catch(() => {}); detail.driverEndedAt ||= ui.epoch(); detail.driverDurationMs ??=detail.driverEndedAt-detail.driverStartedAt; detail.endedAt ||= detail.driverEndedAt; detail.durationMs ??= detail.endedAt - detail.startedAt; append('mobile-ui', detail); addGroup('mobile-ui:detail', detail); }
  }
  const backupTasks = new Map();
  function automaticFiles() {
    const directory = path.join(fixture.dataRoot, 'backups', 'automatic');
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory).filter(name => /^business-manager-auto-.*\.sqlite$/.test(name)).map(name => {
      const file = path.join(directory, name), stat = fs.statSync(file); return { path: file, bytes: stat.size, mtimeMs: stat.mtimeMs };
    }).sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  async function installBackupObservers() {
    await session.page.exposeFunction('__stabilityTaskProgress', value => {
      if (value.method !== 'createAutomaticDatabaseBackup') return;
      const record = { at: ui.epoch(), ...value }; append('backup-progress', record);
      if (!backupTasks.has(value.taskId)) backupTasks.set(value.taskId, { taskId: value.taskId, firstObservedAt: record.at, progress: [] });
      const task = backupTasks.get(value.taskId); task.progress.push(record);
      // Native boundaries carry producer epochs; receipt times remain separate
      // so IPC delivery and independent integrity checks cannot enlarge copying.
      if (value.phase === 'copying-database' && value.phaseStarted === true) {
        assert(Number.isFinite(value.producerAt), 'Native copying start lacks its producer timestamp');
        task.copyStartedAt ??= value.producerAt;
      }
      if (value.phase === 'copying-database' && Number(value.totalPages) > 0) {
        task.firstPageProgressAt ??= record.at; task.copyLastProgressAt = record.at; task.totalPages = Number(value.totalPages);
        task.remainingPages = Number(value.remainingPages); task.pageSamples = (task.pageSamples || 0) + 1;
      }
      if (value.phase === 'copying-database' && value.phaseComplete === true && Number(value.remainingPages) === 0) {
        assert(Number.isFinite(value.producerAt), 'Native copying completion lacks its producer timestamp');
        task.copyEndedAt ??= value.producerAt;
      }
      if (value.phase === 'hashing-database') task.integrityEndedAt = record.at;
      if (value.completed) task.completedAt = record.at;
      if (value.failed) { task.failed = true; fail('background-backup-progress', new Error(value.message || 'Backup progress reported failure')); }
    });
    await session.page.exposeFunction('__stabilityBackupFinished', value => {
      report.backup.active = false; report.backup.endedAt = ui.epoch();
      if (value.error) { report.backup.error = value.error; fail('background-backup', Object.assign(new Error(value.error.message), { code: value.error.code })); }
      else report.backup.result = value.result;
      save();
    });
    await session.page.evaluate(() => { window.__stabilityProgressUnsubscribe = window.nativeDesktopAPI.onDatabaseTaskProgress(value => window.__stabilityTaskProgress(value)); });
  }
  async function startBackup() {
    const state = await session.page.evaluate(() => window.nativeDesktopAPI.getAutomaticBackupStatus());
    report.backup = { active: true, requestedAt: ui.epoch(), beforeStatus: state, beforeFiles: automaticFiles(), preexistingTaskIds: [...backupTasks.keys()],
      reason: 'Normal administrator automatic-backup retry; force-complete backup, original application retention unchanged' };
    save();
    await session.page.evaluate(() => {
      window.__stabilityBackupPromise = window.nativeDesktopAPI.retryAutomaticBackup().then(
        result => window.__stabilityBackupFinished({ result }),
        error => window.__stabilityBackupFinished({ error: { code: error.code, message: error.message } }));
    });
    backupPromise = true;
    const until = ui.epoch() + POLICY.maximumMs;
    while (report.backup.active && ![...backupTasks.values()].some(task => !report.backup.preexistingTaskIds.includes(task.taskId) && task.copyStartedAt) && ui.epoch() < until) await ui.delay(10);
  }
  async function desktopRelogin() {
    await ui.closeModal(session.page); await scenarios.dismissPrint(session.page);
    await session.page.locator('#userAccountMenuTrigger').click(); await session.page.locator('#logoutBtn').click();
    await session.page.locator('#loginOverlay').waitFor({ state: 'visible' });
    const unauthorized = await session.page.evaluate(async () => { try { await window.nativeDesktopAPI.getAppState(); return { unexpectedlySucceeded: true }; }
      catch (error) { return { message: error.message, code: error.code }; } });
    assert(!unauthorized.unexpectedlySucceeded, 'Desktop logout must revoke protected reads');
    assert(expectedAuthenticationRejection(unauthorized),
      'The old desktop read must fail for authentication, not an unrelated database failure');
    append('events', { at: ui.epoch(), kind: 'desktop-logout-read-rejected', ...unauthorized }); report.expectedRejections++;
    await session.page.locator('#loginUsername').fill(fixture.credentials.username);
    await session.page.locator('#loginPassword').fill(fixture.credentials.password);
    await session.page.locator('#loginForm button[type="submit"]').click();
    await session.page.locator('#loginOverlay').waitFor({ state: 'hidden', timeout: POLICY.startupMs });
    await session.page.locator('#tableBody tr').first().waitFor({ state: 'visible' });
    report.desktopRelogins = (report.desktopRelogins || 0) + 1;
    append('events', { at: ui.epoch(), kind: 'desktop-login-ready', relogin: report.desktopRelogins });
  }
  async function desktopSample(name, cycle) {
    await ui.focusSession(session);
    const context = scenarios.scenarioContext(fixture, session.page), record = { scenario: name, cycle, preparationStartedAt: ui.epoch() };
    let prepared;
    try {
      prepared = await scenarios.prepareScenario(context, name, 'stability-' + path.basename(root) + '-' + cycle + '-' + name);
      await ui.focusSession(session); await ui.nextPaint(session.page);
      record.preparationEndedAt = ui.epoch(); record.preparationMs = record.preparationEndedAt - record.preparationStartedAt;
      // Start real copying immediately before a prepared desktop write. This
      // makes useful overlap possible even when the database copies quickly.
      if (!backupPromise && name === 'order-create') await startBackup();
      record.displayBefore=await ui.focusSession(session);record.driverStartedAt=ui.epoch();record.startedAt=record.driverStartedAt;
      await session.page.evaluate(()=>{window.__scaleUiObservations.measurement={initialClick:null};});
      const verify = await scenarios.runScenario(context, name, prepared); record.paintAt=await ui.nextPaint(session.page);
      record.driverEndedAt=ui.epoch();record.driverDurationMs=record.driverEndedAt-record.driverStartedAt;
      const observed=await session.page.evaluate(()=>({initialClick:window.__scaleUiObservations.measurement?.initialClick,paint:window.__scaleUiPaintState}));
      record.initialClick=observed.initialClick;assert(record.initialClick?.trusted&&record.initialClick.interaction==='click');
      record.startedAt=record.initialClick.at;record.endedAt=record.paintAt;record.durationMs=record.endedAt-record.startedAt;
      record.displayAfter={visibility:observed.paint.visibility,focused:observed.paint.focused};
      if (!options.sanity) assert(record.displayBefore.visibility==='visible'&&record.displayBefore.focused&&record.displayAfter.visibility==='visible'&&record.displayAfter.focused,'Formal desktop UI measurement requires the active visible window');
      record.correctness = await verify(); record.success = true;
      record.feedback = await drainFeedback(session.page, 'desktop', record.startedAt, record.endedAt, record);
      desktopIntervals.push({ scenario: name, startedAt: record.startedAt, endedAt: record.endedAt });
      if (!options.sanity) assert(record.durationMs <= POLICY.maximumMs, 'Desktop action exceeded 5000 ms');
    } catch (error) {
      record.success = false; record.error = errorValue(error);
      try { record.screenshot = path.join(root, 'desktop-' + cycle + '-' + name + '-failed.png'); await session.page.screenshot({ path: record.screenshot }); } catch {}
      throw error;
    } finally {
      await session.page.evaluate(()=>{window.__scaleUiObservations.measurement=null;}).catch(()=>{});
      record.driverEndedAt ||= ui.epoch();
      if(record.driverStartedAt)record.driverDurationMs ??= record.driverEndedAt-record.driverStartedAt;
      record.endedAt ||= ui.epoch(); record.startedAt ??= record.preparationStartedAt;
      record.durationMs ??= record.endedAt - record.startedAt; record.preparationMs ??= record.endedAt - record.preparationStartedAt;
      append('samples', record); addGroup('desktop:' + name, record); save();
    }
  }
  function concurrencyEvidence() {
    const excluded = new Set(report.backup?.preexistingTaskIds || []);
    const candidates = [...backupTasks.values()].filter(task => !excluded.has(task.taskId)
      && Number.isFinite(task.copyStartedAt) && Number.isFinite(task.copyEndedAt) && task.copyEndedAt > task.copyStartedAt
      && task.copyStartedAt >= (report.backup?.requestedAt || Infinity) && task.copyEndedAt <= (report.backup?.endedAt || -Infinity)
      && task.completedAt && !task.failed);
    const rows = [], perClient = Object.fromEntries(clients.map(client => [client.id, 0]));
    for (const task of candidates) {
      if (!task.copyStartedAt || !task.copyEndedAt || task.copyEndedAt <= task.copyStartedAt) continue;
      const copy = { startedAt: task.copyStartedAt, endedAt: task.copyEndedAt };
      const writes = writerSpans.filter(span => span.desktopBusiness && span.startedAt < copy.endedAt && span.endedAt > copy.startedAt
        && desktopIntervals.some(action => span.startedAt >= action.startedAt && span.endedAt <= action.endedAt));
      const reads = requests.filter(request => request.success && request.ordinary && request.startedAt < copy.endedAt && request.endedAt > copy.startedAt);
      for (const write of writes) for (const request of reads) {
        const shared = overlap(copy, write, request); if (!shared) continue;
        perClient[request.client]++; rows.push({ taskId: task.taskId, desktopMethod: write.method, desktopAction: write.action,
          requestId: write.requestId, client: request.client, ...shared });
      }
    }
    const evidence = { passed: candidates.length === 1 && Object.values(perClient).every(count => count > 0),
      uniqueNewCompletedBackupTasks: candidates.length, perClient, intersections: rows,
      copyWindows: candidates.map(task => ({ taskId: task.taskId, startedAt: task.copyStartedAt, endedAt: task.copyEndedAt, pageSamples: task.pageSamples || 0, totalPages: task.totalPages,
        definition: 'Native copying phaseStarted through phaseComplete/remainingPages=0 producer epochs; integrity/FK checks, queueing, IPC delivery and hashing are excluded.' })),
      limitation: 'API writes were between desktop oracle windows; the verified simultaneous mobile activity is real HTTPS requests with actual desktop business writer spans during native copying. No per-page progress is invented when the driver does not emit it.' };
    fs.writeFileSync(path.join(root, 'overlap.json'), JSON.stringify(evidence, null, 2) + '\n'); return evidence;
  }
  async function verifyBackup() {
    assert(report.backup?.result?.verified === true && report.backup.result.skipped === false, 'At least one complete verified automatic backup is required');
    assert(!(report.backup.result.warnings || []).length, 'Backup warnings must be resolved, not ignored');
    const result = report.backup.result, directory = path.join(fixture.dataRoot, 'backups', 'automatic');
    assert(inDirectory(result.path, directory) && fs.existsSync(result.path));
    const state = await session.page.evaluate(() => window.nativeDesktopAPI.getAutomaticBackupStatus());
    assert(state.lastSuccessful && fs.existsSync(state.lastSuccessful.path), 'The automatic-backup success record is missing');
    const digest = hashFile(result.path);
    if (state.lastSuccessful.path === result.path) assert.equal(digest, state.lastSuccessful.fileSha256, 'Completed backup file hash changed');
    else {
      // A later ordinary daily backup can complete during an eight-hour run.
      // Verify both artifacts rather than treating normal scheduling as failure.
      assert(inDirectory(state.lastSuccessful.path, directory));
      assert.equal(hashFile(state.lastSuccessful.path), state.lastSuccessful.fileSha256);
    }
    const checks = readSql(result.path, 'PRAGMA quick_check'), foreign = readSql(result.path, 'PRAGMA foreign_key_check');
    assert(checks.length === 1 && Object.values(checks[0])[0] === 'ok'); assert.equal(foreign.length, 0);
    const count = Number(readSql(result.path, 'SELECT COUNT(*) AS n FROM sales_order')[0].n);
    assert(count >= fixture.options.orders, 'Full backup must contain the actual scale ledger');
    const retention = Number(fs.readFileSync(path.join(repository, 'src/store.js'), 'utf8').match(/const AUTOMATIC_BACKUP_RETENTION\s*=\s*(\d+)/)?.[1]);
    assert(Number.isSafeInteger(retention) && retention > 0);
    const afterFiles = automaticFiles(), union = new Map([...report.backup.beforeFiles, ...afterFiles].map(row => [row.path, row]));
    assert(afterFiles.length <= retention, 'Original automatic-backup retention must still be enforced');
    const expected = [...union.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, retention).map(row => row.path);
    assert(expected.every(file => afterFiles.some(row => row.path === file)), 'A retained backup was removed before the original policy allowed it');
    report.backup.verification = { passed: true, sha256: digest, bytes: fs.statSync(result.path).size, orderCount: count,
      quickCheck: 'ok', foreignKeyViolations: 0, retentionConfigured: retention, afterFiles, persistentStatus: state };
  }
  try {
    report.crossMonth = validateCrossMonth(options['cross-month-evidence'], beforeHashes, options.sanity);
    report.initialTables = path.join(root, 'tables-before.json'); tableFingerprints(fixture.databaseFile, report.initialTables);
    report.stage = 'launching'; save();
    session = await ui.launchSession(fixture, path.join(root, 'desktop-session'), { onMemory: observeMemory, diagnostic: options.sanity });
    report.startup = session.startup;
    session.page.on('console', message => { if (message.type() === 'error') {
      const row = { at: ui.epoch(), source: 'desktop', text: message.text().slice(0, 2000), location: message.location(), expected: false };
      report.consoleErrors.push(row); append('events', { kind: 'console-error', ...row }); fail('desktop-ui-console', new Error(row.text));
    } });
    await installBackupObservers(); await startClients(); await startMobileUi();
    await session.page.screenshot({ path: path.join(root, 'desktop-start.png') });
    report.desktopIdentity = { url: session.page.url(), title: await session.page.title() };
    report.stage = 'mixed-workload'; report.mixedStartedAtEpoch = ui.epoch(); report.mixedStartedAt = new Date(report.mixedStartedAtEpoch).toISOString(); save();
    traceTimer = setInterval(() => { try { collectTraces(); } catch (error) { fail('trace-reading', error); } }, 5000);
    const targetEnd = report.mixedStartedAtEpoch + options.durationMs;
    let lastAuth = report.mixedStartedAtEpoch, cycle = 0;
    while (!stop && ui.epoch() < targetEnd) {
      cycle++; const cycleStart = ui.epoch();
      // New mobile orders are preserved as ordinary unpaid history. They are
      // created in a gap, so no desktop count/stock oracle races those writes.
      for (const client of clients) await mobileWrite(client, cycle);
      await mobileUiRound(cycle);
      const cycleScenarios = options.sanity ? scenarios.SCENARIOS : [scenarios.SCENARIOS[(cycle - 1) % scenarios.SCENARIOS.length]];
      for (const name of cycleScenarios) { if (stop) break; await desktopSample(name, cycle); }
      if (ui.epoch() - lastAuth >= POLICY.authRenewalMs && ![...backupTasks.values()].some(task => !task.completedAt && !task.failed)) {
        for (const client of clients) await loginClient(client, true);
        await mobileUiLogin(true); await desktopRelogin(); lastAuth = ui.epoch();
      }
      const completedAt = ui.epoch(); collectTraces();
      if (samplerErrors().length) throw Object.assign(new Error('An application memory sample failed; see the preserved timestamped sampler errors'), { code: 'STABILITY_MEMORY_SAMPLING_FAILED' });
      const event = { cycle, startedAt: cycleStart, endedAt: completedAt, busyMs: completedAt - cycleStart,
        overranCadence: completedAt > cycleStart + POLICY.cadenceMs,
        realUtcDate: new Date(completedAt).toISOString().slice(0, 10),
        userDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(completedAt)),
        businessDate: new Intl.DateTimeFormat('en-CA', { timeZone: report.businessTimeZone }).format(new Date(completedAt)) };
      report.cycles.push(event); append('events', { kind: 'cycle-complete', ...event }); save();
      console.log(json({ cycle, busyMs: event.busyMs, elapsedMinutes: (completedAt - report.mixedStartedAtEpoch) / MINUTE, samples: report.sampleCounts, errors: report.errors.length }));
      while (!stop && ui.epoch() < Math.min(targetEnd, cycleStart + POLICY.cadenceMs)) await ui.delay(Math.min(1000, Math.min(targetEnd, cycleStart + POLICY.cadenceMs) - ui.epoch()));
    }
    report.mixedEndedAtEpoch = ui.epoch(); report.mixedEndedAt = new Date(report.mixedEndedAtEpoch).toISOString();
    report.stage = 'postflight-verification';
    report.postflight = { startedAtEpoch: ui.epoch(), startedAt: new Date().toISOString() };
    // Independent full-file hashing below is a postflight check. Stop new
    // requests and finish in-flight observations first, so blocking test-only
    // verification cannot inflate network timers or manufacture sampler errors.
    stopping = true; clearInterval(traceTimer);
    await readLoop;
    await stopMemorySamplers();
    report.postflight.observersStoppedAtEpoch = ui.epoch();
    collectTraces();
    await mobilePage.screenshot({ path: path.join(root, 'mobile-end.png') });
    await session.page.screenshot({ path: path.join(root, 'desktop-end.png') });
    // Give an already-running backup a bounded clean drain; an unfinished job
    // remains a failed gate, rather than extending the workload invisibly.
    const drainUntil = ui.epoch() + MINUTE;
    const backupActive = () => report.backup?.active || [...backupTasks.values()].some(task => !task.completedAt && !task.failed);
    while (backupActive() && ui.epoch() < drainUntil && !report.interrupted) await ui.delay(250);
    if (backupActive()) throw new Error('Automatic backup did not complete before the bounded drain ended');
    await verifyBackup();
    report.postflight.verificationCompletedAtEpoch = ui.epoch();
  } catch (error) {
    fail(report.stage, error); console.error(error.stack);
    if (mobilePage) { try { await mobilePage.screenshot({ path: path.join(root, 'mobile-failure.png') });
      report.mobileFailureText = (await mobilePage.locator('body').innerText()).slice(-12000); } catch (captureError) { report.mobileCaptureError = errorValue(captureError); } }
    if (session) { try { await session.page.screenshot({ path: path.join(root, 'desktop-failure.png') }); } catch {} }
  }
  finally {
    const teardownStart = ui.epoch();
    report.mixedEndedAtEpoch ||= teardownStart; report.mixedEndedAt ||= new Date(report.mixedEndedAtEpoch).toISOString();
    report.stage = 'teardown'; report.teardown = { startedAtEpoch: teardownStart, startedAt: new Date(teardownStart).toISOString() };
    stopping = true; clearInterval(traceTimer);
    // Measurement ends before teardown can destroy the evaluated Electron
    // context. Preserve every error recorded before stop; do not erase it.
    await stopMemorySamplers();
    report.teardown.observersStoppedAtEpoch = ui.epoch();
    await readLoop?.catch(error => fail('mobile-read-loop', error));
    // Close consumers before the desktop-owned HTTPS service. Otherwise a
    // normal shutdown manufactures connection-refused errors in the live page.
    await browser?.close().catch(error => fail('mobile-browser-close', error));
    await mobileServer?.close().catch(error => fail('mobile-browser-server-close', error));
    report.teardown.mobileClosedAtEpoch = ui.epoch();
    if (session) {
      try { collectTraces(); } catch (error) { fail('final-traces', error); }
      if (report.backup?.result?.verified && !report.backup.verification) {
        try { await verifyBackup(); } catch (error) { fail('backup-verification-after-other-failure', error); }
      }
      report.desktopPageErrors = session.pageErrors;
      try { await session.close(); } catch (error) { fail('desktop-close', error); }
    }
    report.memorySamplerErrors = samplerErrors();
    report.memorySamplerEvents = { desktop: session?.memory.events || [], mobile: mobileSampler?.events || [] };
    append('events', { at: ui.epoch(), kind: 'memory-samplers-final', errors: report.memorySamplerErrors, events: report.memorySamplerEvents });
    report.teardown.desktopClosedAtEpoch = ui.epoch();
    for (const client of clients) client.agent.destroy();
    report.mobileClients = clients.map(({ id, loginType, actorId, customerId, account, reads, writes, logins, pageCount }) => ({ id, loginType, actorId, customerId, account, reads, writes, logins, pageCount }));
    report.backupTasks = [...backupTasks.values()].map(({ progress, ...task }) => ({ ...task, progressSamples: progress.length }));
    report.groups = summarizeGroups(groups, options.sanity); report.concurrency = concurrencyEvidence();
    report.allFeedback = [...feedbackGroups].map(([name, values]) => ({ name, samples: values.length, p95Ms: ui.percentile(values), maxMs: maximum(values) }));
    report.durationMs = report.mixedEndedAtEpoch - (report.mixedStartedAtEpoch || report.mixedEndedAtEpoch);
    report.growth = growthMetrics(memory, report.mixedStartedAtEpoch || started, report.mixedEndedAtEpoch, options.sanity);
    report.finalTables = path.join(root, 'tables-after.json');
    try { tableFingerprints(fixture.databaseFile, report.finalTables); } catch (error) { fail('final-table-fingerprints', error); }
    report.sourceHashesAfter = sourceHashes();
    report.changedSources = [...new Set([...Object.keys(beforeHashes), ...Object.keys(report.sourceHashesAfter)])].filter(file => beforeHashes[file] !== report.sourceHashesAfter[file]);
    report.sourceFrozen = report.changedSources.length === 0;
    report.observedUserDates = [...new Set(report.cycles.map(cycle => cycle.userDate))];
    report.observedBusinessDates = [...new Set(report.cycles.map(cycle => cycle.businessDate))];
    report.crossDayObserved = report.observedBusinessDates.length > 1;
    report.functionalPassed = report.errors.length === 0 && !report.interrupted && report.cycles.length > 0 && report.durationMs >= options.durationMs
      && scenarios.SCENARIOS.every(name => groups.get('desktop:' + name)?.successes > 0)
      && ['mobile-ui:list', 'mobile-ui:detail'].every(name => groups.get(name)?.successes > 0)
      && report.mobileClients.length === POLICY.mobileClients && report.mobileClients.every(client => client.reads > 0 && client.writes > 0)
      && report.backup?.verification?.passed === true && report.mobileUiLogins > 0
      && !(report.desktopPageErrors || []).length && !report.pageErrors.length && !(report.memorySamplerErrors || []).length;
    const requiredGroups = [...scenarios.SCENARIOS.map(name => 'desktop:' + name), 'mobile-ui:list', 'mobile-ui:detail',
      ...clients.flatMap(client => ['orders-list', 'catalog', 'order-create', 'order-replay', 'order-detail'].map(name => 'api:' + client.id + ':' + name))];
    report.gates = { duration: report.durationMs >= POLICY.minimumHours * 3600000,
      sourceFrozen: report.sourceFrozen, fixture: fixture.options.orders === POLICY.orderTier && fixture.qualification !== 'author-sanity-not-scale-gate',
      perScenario: requiredGroups.every(name => report.groups.some(group => group.name === name && group.passed)) && report.groups.every(group => group.passed),
      feedback: report.groups.filter(group => group.name.startsWith('desktop:') || group.name.startsWith('mobile-ui:')).every(group => group.feedback.samples > 0 && group.feedback.p95Ms <= POLICY.feedbackP95Ms)
        && ['desktop:input', 'desktop:click', 'mobile:input', 'mobile:click'].every(name => report.allFeedback.some(group => group.name === name && group.samples > 0 && group.p95Ms <= POLICY.feedbackP95Ms)),
      memoryPeak: maximumKnownMemoryPeak(report.memoryPeak) <= POLICY.processBytes,
      memoryGrowth: report.growth.passed, authenticSessions: (report.desktopRelogins || 0) >= Math.floor(options.durationMs / POLICY.authRenewalMs) - 1
        && report.mobileClients.every(client => client.logins >= Math.floor(options.durationMs / POLICY.authRenewalMs)) && report.expectedRejections > 0,
      backup: report.backup?.verification?.passed === true, concurrency: report.concurrency.passed,
      telemetry: !report.traceOverflow && report.traceSpans > 0 && writerSpans.some(span => span.desktopBusiness),
      crossMonth: report.crossMonth?.passed === true, startup: report.startup?.withinLimit === true };
    report.stabilityAcceptancePassed = !options.sanity && report.functionalPassed && Object.values(report.gates).every(Boolean);
    report.overallAcceptancePassed = false;
    report.overallAcceptanceReason = 'Stability is one gate; independent cold/warm 30-run performance, full regressions, installation/upgrade and release evidence remain separately required.';
    report.stage = report.stabilityAcceptancePassed ? 'stability-passed' : options.sanity && report.functionalPassed ? 'sanity-completed-not-acceptance' : 'failed';
    report.teardown.completedAtEpoch = ui.epoch();
    report.completedAt = new Date().toISOString(); save();
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    console.log('SCALE_STABILITY_RESULT ' + path.join(root, 'result.json'));
    console.log(json({ functionalPassed: report.functionalPassed, stabilityAcceptancePassed: report.stabilityAcceptancePassed, sanity: Boolean(options.sanity), gates: report.gates }));
    if (!report.functionalPassed || (!options.sanity && !report.stabilityAcceptancePassed)) process.exitCode = 1;
  }
  return report;
}

module.exports = { POLICY, parseOptions, overlap, isDesktopMutation, combineMemorySamples, memoryWindow, growthMetrics, summarizeGroups, validateCrossMonth, expectedAuthenticationRejection, maximumKnownMemoryPeak, main };
if (require.main === module) main().catch(error => { console.error(error.stack); process.exitCode = 1; });
