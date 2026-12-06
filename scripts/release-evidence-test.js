'use strict';
// Entirely offline synthetic consistency tests. The temporary repository,
// SQLite claims, installer bytes, review and stage executions are NOT real
// acceptance evidence. No application, installer or publisher is launched.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const crypto = require('node:crypto'), vm = require('node:vm'), Module = require('node:module');
const { execFileSync } = require('node:child_process');
const sourceApi = require('./release-source-snapshot'), gate = require('./release-evidence');
const implementationFiles = ['release-evidence.js', 'release-evidence-proofs.js', 'release-evidence-test.js',
  'release-source-snapshot.js', 'scale-fixture-verify.js', 'scale-ui-stability.js', 'scale-ui-acceptance.js',
  'fixtures/scale-electron-ui.cjs', 'fixtures/scale-ui-scenarios.cjs'];
const implementationHashes = () => Object.fromEntries(implementationFiles.map(name => [name, sourceApi.hashFile(path.join(__dirname, name))]));
const implementationHashesBefore = implementationHashes();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-release-evidence-unit-'));
const repository = path.join(root, 'synthetic-repository'); fs.mkdirSync(repository);
execFileSync('git', ['init', '--quiet', repository], { windowsHide: true });
function writeSource(name, value) {
  const file = path.join(repository, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); return file;
}
const clone = value => JSON.parse(JSON.stringify(value)), hour = 3600000, now = Date.now(), first = now - 25 * hour;
const iso = at => new Date(at).toISOString(), digest = (value, algorithm = 'sha256', encoding = 'hex') =>
  crypto.createHash(algorithm).update(value).digest(encoding);
const scenarios = require('./fixtures/scale-scenario-names.cjs').SCENARIOS;
const plan = [{ name: 'unit-first', args: ['scripts/unit-first.js'], timeoutMs: 5000 },
  { name: 'unit-second', args: ['scripts/unit-second.js'], timeoutMs: 5000 }];
writeSource('scripts/run-all-tests.js', 'console.log(' + JSON.stringify(JSON.stringify(plan)) + ');\n');
writeSource('scripts/fixtures/scale-scenario-names.cjs', 'exports.SCENARIOS=' + JSON.stringify(scenarios) + ';\n');
const boundarySources = ['src/store.js', 'src/store/customer-commission.js', 'src/shared/customer-commission.js',
  'src/shared/mobile-order.js', 'src/store/monthly-return.js', 'src/store/return-funds.js'];
for (const file of [...boundarySources, 'src/main.js', 'scripts/scale-fixture-verify.js']) writeSource(file, '// Synthetic source only; no business execution.\n');
for (const file of ['scripts/order-pricing-installed-upgrade-test.js', 'scripts/audit26-installed-upgrade-test.js',
  'scripts/audit26-upgrade-runtime-test.cjs', 'scripts/money-backup-restore-test.js']) writeSource(file, '// Synthetic comparator identity only; never executed.\n');
writeSource('src/generated/runtime.js', 'module.exports=2;');
writeSource('vendor/runtime/package-lock.json', '{"lockfileVersion":3}');
writeSource('build/generated/config.json', '{}'); writeSource('.gitignore', 'secrets/\n'); writeSource('secrets/local.json', 'unit private value');
const source = sourceApi.captureSource(repository); source.createdAt = iso(first - hour);
assert(source.files['src/generated/runtime.js']); assert(!source.files['build/generated/config.json']);
assert(!Object.keys(source.files).some(name => name.startsWith('secrets/')));
writeSource('vendor/runtime/package-lock.json', '{"lockfileVersion":2}');
assert.throws(() => sourceApi.assertSource(source, sourceApi.captureSource(repository)), /冻结/);
writeSource('vendor/runtime/package-lock.json', '{"lockfileVersion":3}');
const added = writeSource('src/new-runtime.js', 'module.exports=3;');
assert.throws(() => sourceApi.assertSource(source, sourceApi.captureSource(repository)), /冻结/); fs.unlinkSync(added);
assert.throws(() => sourceApi.fingerprint({ '../escape': 'a'.repeat(64) }));
sourceApi.assertSource(source, sourceApi.captureSource(repository));
const version = '9.9.9', installerBytes = 'MZ synthetic unit bytes, never an executable installer';
const installerSha = digest(installerBytes, 'sha512', 'base64');
const contract = require('../src/shared/update-data-contract').contractForMode('v2');
const artifact = { version, sha512: installerSha, fileSize: Buffer.byteLength(installerBytes), dataContract: contract };
const number = index => 'SO-20261106-' + String(index).padStart(5, '0');
function uiSampleTiming(name, startedAt, durationMs = 50) {
  const unit = Math.min(1, durationMs / 50);
  const target = ['pending-first-page', 'orders-hot-first-page', 'customer-arrears'].includes(name) ? ['refresh', 'refreshBtn']
    : ['pending-last-page', 'orders-hot-last-page'].includes(name) ? ['pagination', '']
    : ['order-create', 'historical-order-edit', 'linked-return'].includes(name) ? ['save', 'modalSave']
    : ['order-payment', 'zero-collection'].includes(name) ? ['collection', 'confirmCollection']
    : ['order-detail', 'long-payment-detail'].includes(name) ? ['detail', '']
    : name === 'daily-sales-hot-day' ? ['query', ''] : name === 'mobile-ui-list' ? ['mobile-list', 'refreshOrders']
    : name === 'mobile-ui-detail' ? ['mobile-detail', ''] : null;
  assert(target, 'Missing synthetic UI target for ' + name);
  const initialClick = { at: startedAt, interaction: 'click', trusted: true, targetKind: target[0], targetId: target[1] };
  const feedback = [{ ...initialClick, durationMs: 10 * unit }];
  if (['order-create', 'historical-order-edit', 'linked-return', 'order-payment', 'zero-collection'].includes(name))
    feedback.push({ at: startedAt + 20 * unit, interaction: 'click', trusted: true, targetKind: 'other', targetId: 'appDialogOk', durationMs: 10 * unit });
  if (['order-payment', 'zero-collection'].includes(name))
    feedback.push({ at: startedAt + 35 * unit, interaction: 'click', trusted: true, targetKind: 'other', targetId: 'appDialogCancel', durationMs: 10 * unit });
  return { startedAt, endedAt: startedAt + durationMs, durationMs, initialClick, paintAt: startedAt + durationMs,
    driverStartedAt: startedAt - 5 * unit, driverEndedAt: startedAt + durationMs + 5 * unit, driverDurationMs: durationMs + 10 * unit,
    preparationStartedAt: startedAt - 40 * unit, preparationEndedAt: startedAt - 10 * unit, preparationMs: 30 * unit,
    preparationFeedback: [{ at: startedAt - 30 * unit, interaction: 'input', trusted: true, targetKind: 'other', targetId: '', durationMs: 10 * unit }],
    feedback, displayBefore: { visibility: 'visible', focused: true }, displayAfter: { visibility: 'visible', focused: true } };
}
function retimeUiSample(row, at, durationMs = row.durationMs) { Object.assign(row, uiSampleTiming(row.scenario, at, durationMs)); }
function shiftUiSample(row, delta) {
  for (const key of ['startedAt', 'endedAt', 'paintAt', 'driverStartedAt', 'driverEndedAt', 'preparationStartedAt', 'preparationEndedAt']) row[key] += delta;
  row.initialClick.at += delta;
  for (const sample of [...row.preparationFeedback, ...row.feedback]) sample.at += delta;
}
function checked(name, index = 1) {
  const no = number(index);
  if (['pending-first-page', 'pending-last-page', 'orders-hot-first-page', 'orders-hot-last-page'].includes(name)) {
    const total = 91, page = name.endsWith('last-page') ? 4 : 1;
    return { page, total, orderNumbers: Array.from({ length: page === 4 ? 1 : 30 }, (_v, i) => number(i + 1)),
      ...(name.startsWith('orders-hot-') ? { hotDay: '2026-11-06' } : {}) };
  }
  if (['order-detail', 'long-payment-detail'].includes(name)) return { orderNo: no, itemCount: 5, paymentCount: name === 'long-payment-detail' ? 1024 : 2 };
  if (name === 'order-create') return { orderId: index, orderNo: no, orderMinor: 2000, quantity: 2 };
  if (['order-payment', 'zero-collection'].includes(name)) return { orderNo: no, amountMinor: name === 'zero-collection' ? 0 : 10000, paymentCount: 3 };
  if (name === 'historical-order-edit') return { orderNo: no, quantity: 6 };
  if (name === 'linked-return') return { sourceOrderNo: no, return_no: 'RT-20261106-' + String(index).padStart(5, '0'), quantity: 1, deduction_amount: 1000 };
  if (name === 'daily-sales-hot-day') return { hotDay: '2026-11-06',
    currencies: ['NGN', 'USD'].map(currency => ({ currency, quantity: 50, orderMinor: 100000, payableMinor: 90000, arrearsMinor: 30000, paidMinor: 40000 })) };
  if (name === 'customer-arrears') return { customer: 'Synthetic customer', checkedFirstPageCurrencies: 1,
    totals: ['NGN', 'USD'].map(currency => ({ currency, amount: 30000 })) };
  throw Error('Missing unit scenario ' + name);
}
function processMemory(at, pid = 10, bytes = 1000000) {
  return { source: 'windows-descendant-processes', complete: true, at, rootPid: pid,
    workingSetBytes: bytes, privateBytes: bytes, rows: [{ Id: pid, StartTimeTicks: '63800000000000' + pid,
      WorkingSet64: bytes, PrivateMemorySize64: bytes }] };
}
function mixedMemory(start, end) {
  const rows = [];
  for (let at = start; at <= end; at += 30000) {
    const mobile = processMemory(at, 20, 500000), desktop = processMemory(at, 10, 500000);
    rows.push({ source: 'mobile-browser-processes', mobile }, { desktop, combined: { source: 'combined-application-processes',
      complete: true, at, workingSetBytes: 1000000, privateBytes: 1000000, desktopComplete: true, mobileComplete: true,
      mobileSampleAt: at, mobileAgeMs: 0, mobileFresh: true } });
  }
  return rows;
}
function sqlReport(tier, tag, at, count = tier) {
  const a = Math.floor(count / 4), b = Math.floor(count / 2);
  const identity = { manifestSha256: digest('synthetic-manifest-' + tag), databaseSha256: digest('synthetic-database-' + tag),
    databaseBytes: 1024, walBytes: 0, walSha256: null, ledgerGeneration: 'unit-ledger-' + tier, orderCount: count };
  return { kind: 'independent-sql-fixture-checks', format: 1, passed: true, startedAt: iso(at), completedAt: iso(at + 1000),
    manifestPath: 'C:/synthetic-unit/fixture-' + tier + '.json', databaseFile: 'C:/synthetic-unit/ledger-' + tier + '.sqlite',
    checkerSha256: source.files['scripts/scale-fixture-verify.js'], manifestSha256Before: digest('manifest-before-' + tag),
    manifestSha256After: identity.manifestSha256, fixtureIdentity: identity,
    identity: { amount_format_version: '2', relational_schema_version: '17', ledger_generation: identity.ledgerGeneration }, sealedSchemaVersion:'19',
    quickCheck: 'ok', foreignKeyViolations: 0, orderCount: count, checks: gate.SQL_CHECKS.map(name => ({ name, violations: '0' })),
    sql: gate.SQL_CHECKS.map(name => ({ name, sql: 'SELECT COUNT(*) FROM synthetic_unit_only', durationMs: 1, returnedRows: 1 })),
    distribution: [{ year: '2019', orders: a }, { year: '2021', orders: a }, { year: '2026', orders: count - 2 * a }],
    itemCountDistribution: [{ itemCount: 2, orders: b }, { itemCount: 5, orders: count - b }], longPaymentCount: 1024,
    byCurrency: ['NGN', 'USD'].map((currency, i) => ({ currency, orders: i ? count - b : b, quantity: 5 * (i ? count - b : b),
      orderMinor: (i ? count - b : b) * 1000, paidMinor: 1000, arrearsMinor: 2000,
      financiallyEffective: a, financialOrderMinor: a * 1000 })) };
}
function performance(tier, at) {
  const sql = sqlReport(tier, 'ui-' + tier, at - 2000), sessions = [], samples = [], memory = [];
  let next = at + 100, id = 0;
  function open() {
    const row = { id: ++id, openedAt: next, closedAt: next + 2000, shutdownMs: 100,
      startup: { startedAt: next + 10, durationMs: 1000 }, memoryErrors: [], pageErrors: [] };
    sessions.push(row); next = row.closedAt + 100; return row;
  }
  open();
  for (const name of scenarios) for (let repetition = 1; repetition <= 30; repetition++) {
    const session = open(), startedAt = session.openedAt + 1500;
    samples.push({ scenario: name, phase: 'cold', repetition, sessionId: session.id, ...uiSampleTiming(name, startedAt),
      success: true, correctness: checked(name, samples.length + 1) });
  }
  const warm = open(); let position = 0;
  for (let repetition = 1; repetition <= 30; repetition++) for (const name of scenarios) {
    const startedAt = warm.openedAt + 1500 + position++ * 100;
    samples.push({ scenario: name, phase: 'warm', repetition, sessionId: warm.id, ...uiSampleTiming(name, startedAt),
      success: true, correctness: checked(name, samples.length + 1) });
  }
  warm.closedAt = samples.at(-1).endedAt + 200;
  for (const session of sessions) {
    for (let time = session.openedAt + 100; time < session.closedAt - 50; time += 1000)
      memory.push({ sessionId: session.id, ...processMemory(time, session.id + 100) });
    memory.push({ sessionId: session.id, ...processMemory(session.closedAt - 50, session.id + 100) });
  }
  const report = { kind: 'real-electron-ui-performance', qualification: 'performance-run-awaiting-all-gates', timingProtocol: 'trusted-click-paint-v2',
    startedAt: iso(at), completedAt: iso(warm.closedAt + 100), fixtureOrders: tier, fixture: sql.manifestPath,
    databaseFile: sql.databaseFile, fixtureManifestSha256: sql.fixtureIdentity.manifestSha256, fixtureIdentity: clone(sql.fixtureIdentity),
    phase: 'all', iterations: 30, scenarios, sourceHashesBefore: source.files, sourceHashesAfter: source.files,
    errors: [], samples: clone(samples), sessions, traces: sessions.map(row => ({ sessionId: row.id, spans: 1 })), corePerformancePassed: true };
  report.samples[0].sql = { calls: 1, returnedRows: 30, changes: 0, durationMs: 10 };
  return { report, sql, samples, memory };
}
const stageChecks = {
  installations: ['schema17', 'schema18', 'schema19', 'fresh-install', 'failed-upgrade-recovery'],
  staging: ['d1-backup', 'migrations', 'legacy-client', 'v2-client', 'authorization', 'backup-restore', 'admin-site'],
  production: ['d1-backup', 'migrations', 'legacy-client', 'v2-client', 'health'],
  internal: ['full-download', 'actual-install', 'actual-upgrade', 'actual-restore', 'signature-metadata', 'site-service-health']
};
const stageKinds = { installations: 'actual-install-upgrade-evidence', staging: 'staging-compatibility-evidence',
  production: 'production-compatibility-evidence', internal: 'internal-release-acceptance' };
function businessComparison(script = 'scripts/order-pricing-installed-upgrade-test.js', method = 'original-field-projection') {
  const expected = Object.fromEntries(['orders', 'payments', 'funds', 'stock', 'snapshots'].map(name => [name, {
    count: name === 'stock' ? 2 : name === 'funds' ? 3 : name === 'payments' ? 4 : 12, sha256: digest('normalized-unit-' + name)
  }]));
  return { comparator: { path: script, method, sha256: source.files[script] }, expected, actual: clone(expected) };
}
function restoreObservation(name) {
  const format = name === 'backup-restore' ? 'business-json' : 'sqlite', sha256 = digest('synthetic-backup');
  const counter = maxNo => ({ prefix: 'SO', businessDate: '2026-11-06', maxNo });
  const sequence = seq => ({ name: 'sales_order', seq });
  return { backup: { format, sha256, verifiedSha256: sha256, bytes: 512, verifiedBytes: 512, businessRows: 12 },
    restoredSha256: digest('rewritten-restored-database'), businessComparison: businessComparison(),
    generations: { ledger: { before: 'local-current-ledger', backup: 'backup-ledger', after: 'new-restored-ledger' },
      mobile: { before: 'local-current-mobile', backup: 'backup-mobile', after: 'new-restored-mobile' } },
    localCredentials: { fields: ['security_question', 'security_answer_hash', 'recovery_code_hash'],
      expected: { count: 1, sha256: digest('local-recovery-values') }, actual: { count: 1, sha256: digest('local-recovery-values') },
      backupRows: format === 'business-json' ? 0 : 1 },
    numberCounters: { before: [counter(50)], backup: [counter(40)], after: [counter(50)] },
    sequences: { before: [sequence(50)], backup: [sequence(40)], after: [sequence(50)] },
    installationIdentity: { before: 'current-installation-operation', after: 'current-installation-operation' },
    restoreAudit: { backupRows: 4, afterRows: 5, matchingRestoreRows: 1 } };
}
function stageObservation(name) {
  const sourceDatabase = { origin: 'actual-installed-ledger', applicationVersion: '9.0.0', schemaVersion: /^schema/.test(name) ? Number(name.slice(6)) : 19,
    sha256: digest('synthetic-installed-ledger'), bytes: 512, businessRows: 12 };
  if (/^schema/.test(name) || ['fresh-install', 'actual-install', 'actual-upgrade'].includes(name)) return { installerExitCode: 0,
    outcome: 'installed', dataContract: contract, ...(/^schema/.test(name) || name === 'actual-upgrade' ?
      { sourceDatabase, businessComparison: sourceDatabase.schemaVersion === 17 ?
        businessComparison('scripts/audit26-installed-upgrade-test.js', 'major-to-minor') : businessComparison(),
      businessBeforeSha256: digest('original-physical-business-image'), businessAfterSha256: digest('upgraded-physical-business-image') } : {}) };
  if (name === 'failed-upgrade-recovery') return { sourceDatabase, failureCode: 'UNIT_INJECTED_UPGRADE_FAILURE', restoredLedgerSha256: sourceDatabase.sha256 };
  if (name === 'full-download') return { downloadedSha512: installerSha, downloadedBytes: artifact.fileSize };
  if (['backup-restore', 'actual-restore'].includes(name)) return restoreObservation(name);
  if (name === 'd1-backup') return { databaseId: 'synthetic-d1-id', backup: { sha256: digest('synthetic-backup'),
    verifiedSha256: digest('synthetic-backup'), bytes: 512, verifiedBytes: 512, businessRows: 12 } };
  if (name === 'migrations') return { beforeMigrations: ['0001'], afterMigrations: ['0001', '0002'], foreignKeyViolations: 0 };
  if (name === 'signature-metadata') return { payloadSha256: digest('synthetic-signed-payload'), signatureVerified: true, metadata: artifact };
  return { requests: [{ url: 'https://synthetic-unit.invalid/' + name, status: 200, expectedStatus: 200, bytes: 100 },
    ...(name === 'authorization' ? [{ url: 'https://synthetic-unit.invalid/protected', status: 403, expectedStatus: 403, bytes: 100 }] : [])],
    amountFormatVersion: name === 'legacy-client' ? 1 : 2 };
}
function buildModel() {
  const files = {}, ref = name => ({ path: name, sha256: '' });
  const json = (name, value) => { files[name] = { kind: 'json', value }; return ref(name); };
  const lines = (name, value) => { files[name] = { kind: 'lines', value }; return ref(name); };
  const bytes = (name, value) => { files[name] = { kind: 'bytes', value }; return ref(name); };
  const index = { format: 1, kind: 'release-evidence-index', syntheticUnitOnly: true, acceptanceEvidence: false, source: json('source.json', source) };
  const reviewRaw = json('review-raw.json', { syntheticUnitOnly: true, acceptanceEvidence: false, passed: true });
  index.review = json('review.json', { kind: 'complete-release-review', sourceSha256: source.sha256, openFindings: [],
    files: Object.entries(source.files).map(([file, sha256]) => ({ file, sha256, status: 'reviewed', reviewer: 'synthetic-unit-reviewer',
      entryPoints: ['synthetic test scope'], rules: ['synthetic test scope'], evidence: [reviewRaw], openFindings: [] })) });
  index.regression = json('regression.json', { kind: 'frozen-full-regression', format: 1, partial: false, fromStep: null, passed: true,
    startedAt: iso(first), completedAt: iso(first + 2000), sourceBefore: source, sourceAfter: source, planned: plan,
    steps: plan.map((step, i) => ({ ...step, exitCode: 0, passed: true, durationMs: 500,
      startedAt: iso(first + 100 + i * 700), completedAt: iso(first + 600 + i * 700) })) });
  index.commands = Object.entries(require('./record-release-command').COMMANDS).map(([commandId, command], i) => {
    const log = bytes('commands/' + commandId + '.log', 'Synthetic command log; no command was executed.\n');
    return json('commands/' + commandId + '.json', { kind: 'release-command-result', commandId, command, exitCode: 0, passed: true,
      startedAt: iso(first + 3000 + i * 2000), completedAt: iso(first + 5000 + i * 2000), durationMs: 1000,
      sourceBefore: source, sourceAfter: source, log: { path: commandId + '.log', sha256: digest(files[log.path].value) } });
  });
  const tiers = [performance(100000, first + 60000)];
  tiers.push(performance(200000, Date.parse(tiers[0].report.completedAt) + 60000));
  index.performance = tiers.map((tier, i) => {
    const prefix = i ? '200000' : '100000';
    return { tier: i ? 200000 : 100000, report: json(prefix + '/report.json', tier.report), samples: lines(prefix + '/samples.jsonl', tier.samples),
      memory: lines(prefix + '/memory.jsonl', tier.memory), sql: json(prefix + '/sql.json', tier.sql) };
  });
  const start = Date.parse(tiers[1].report.completedAt) + 60000, end = start + 8 * hour;
  const stabilitySql = sqlReport(200000, 'stability', start - 2000, 200120);
  const desktop = [], mobile = [], requests = [], rawFeedback = [], events = [];
  const clients = [{ id: 'customer-1', loginType: 'customer', actorId: 31, customerId: 31, account: 'unit customer one' },
    { id: 'customer-2', loginType: 'customer', actorId: 32, customerId: 32, account: 'unit customer two' },
    { id: 'sales-1', loginType: 'salesRep', actorId: 73, customerId: 31, account: 'unit representative' }];
  function request(client, kind, at, correctness, ordinary = true, status = 200) {
    const route = { login: '/mobile/auth/login', logout: '/mobile/auth/logout',
      'revoked-token-check': '/mobile/orders?summaryOnly=1&page=1&pageSize=1',
      'orders-list': '/mobile/orders?summaryOnly=1&page=1&pageSize=30',
      catalog: '/mobile/catalog/goods?goodsIds=' + correctness?.goodsId + '&page=1&pageSize=30',
      'order-create': '/mobile/orders', 'order-replay': '/mobile/orders',
      'order-detail': '/mobile/orders/' + correctness?.orderNo }[kind];
    requests.push({ client: client.id, actorType: client.loginType, kind, ordinary, route,
      method: ['order-create', 'order-replay', 'login', 'logout'].includes(kind) ? 'POST' : 'GET',
      status, bytes: 100, startedAt: at, endedAt: at + 30, durationMs: 30, success: true, ...(correctness ? { correctness } : {}) });
  }
  for (let i = 0; i < clients.length; i++) request(clients[i], 'login', start - 500 + i * 50,
    { actorId: clients[i].actorId, loginType: clients[i].loginType }, false);
  for (let cycle = 1; cycle <= 480; cycle++) {
    const time = start + (cycle - 1) * 60000, name = scenarios[(cycle - 1) % scenarios.length], startedAt = time + 2000;
    desktop.push({ cycle, scenario: name, ...uiSampleTiming(name, startedAt), success: true,
      correctness: checked(name, cycle + 1000) });
    for (let i = 0; i < clients.length; i++) {
      const client = clients[i], no = number(3000 + cycle * 3 + i);
      request(client, 'orders-list', time + (cycle === 9 ? 2010 : 1000) + i * 2,
        { rows: 1, page: 1, ownerAndCurrencyCheckedWithSql: true, summaryOnly: true });
      request(client, 'catalog', time + 1100 + i * 100, { goodsId: 91, confirmedPrice: '10.00', currencyCode: 'NGN' });
      request(client, 'order-create', time + 1140 + i * 100, { orderNo: no, id: 3000 + cycle * 3 + i, customer_id: client.customerId,
        financial_effective: 0, quantity: 1, order_amount: 1000, paid_amount: 0, money_currency_code: 'NGN' });
      request(client, 'order-replay', time + 1180 + i * 100, { originalOrderNo: no });
      request(client, 'order-detail', time + 1220 + i * 100, { orderNo: no, ownerAndAmountChecked: true, fullItems: 1 });
    }
    const no = number(3000 + cycle * 3);
    mobile.push({ cycle, scenario: 'mobile-ui-list', rows: 1, total: 150, ...uiSampleTiming('mobile-ui-list', time + 1600),
      success: true, correctness: { rows: 1, total: 150, orderNumbers: [no] } },
    { cycle, scenario: 'mobile-ui-detail', orderNo: no, ...uiSampleTiming('mobile-ui-detail', time + 1700),
      success: true, correctness: { orderNo: no, quantity: 1, itemCount: 1 } });
  }
  for (const [surface, rows] of [['desktop', desktop], ['mobile', mobile]]) for (const row of rows)
    for (const item of [...row.preparationFeedback, ...row.feedback]) rawFeedback.push({ source: surface, ...item });
  for (let renewal = 1; renewal < 8; renewal++) {
    const at = start + renewal * hour;
    events.push({ kind: 'desktop-logout-read-rejected', at, code: 'AUTH_REQUIRED' },
      { kind: 'desktop-login-ready', at: at + 1000, relogin: renewal });
    for (let i = 0; i < clients.length; i++) {
      const client = clients[i];
      request(client, 'logout', at + 100 + i * 100, null, false);
      request(client, 'revoked-token-check', at + 140 + i * 100, null, false, 401);
      request(client, 'login', at + 180 + i * 100, { actorId: client.actorId, loginType: client.loginType }, false);
      events.push({ kind: 'old-mobile-token-rejected', at: at + 175 + i * 100, client: client.id, status: 401 });
    }
  }
  const copy = { taskId: 'unit-explicit-backup', startedAt: start + 8 * 60000 + 2000, endedAt: start + 8 * 60000 + 2055 };
  const progress = [{ taskId: copy.taskId, method: 'createAutomaticDatabaseBackup', phase: 'copying-database', at: copy.startedAt + 1,
      producerAt: copy.startedAt, phaseStarted: true, totalPages: 1000, remainingPages: 1000 },
    { taskId: copy.taskId, method: 'createAutomaticDatabaseBackup', phase: 'copying-database', at: copy.endedAt + 2,
      producerAt: copy.endedAt, phaseComplete: true, totalPages: 1000, remainingPages: 0 },
    { taskId: copy.taskId, method: 'createAutomaticDatabaseBackup', phase: 'hashing-database', at: copy.endedAt + 50 },
    { taskId: copy.taskId, method: 'createAutomaticDatabaseBackup', phase: 'complete', completed: true, at: copy.endedAt + 100 }];
  const writers = [{ desktopBusiness: true, method: 'mutateActionInDatabase', action: 'desktop-order-create', requestId: 'unit-writer-1',
    sqlChanges: 3, source: 'synthetic-writer.jsonl', startedAt: copy.startedAt + 5, endedAt: copy.endedAt - 10 }];
  const boundaryChecks = ['cross-day', 'cross-month'].map(boundary => {
    const raw = { kind: 'controlled-business-boundary-execution', format: 1, boundary, independent: true,
      syntheticUnitOnly: true, acceptanceEvidence: false, passed: true, sourceSha256: source.sha256,
      startedAt: iso(start - 10000), completedAt: iso(start - 5000), durationMs: 5000, checkedBusinessRows: 12,
      businessDates: { before: '2026-01-31', after: '2026-02-01' },
      assertions: [{ name: 'conserved-business-minor', expected: 1000, actual: 1000 }] };
    json('boundary/' + boundary + '.json', raw);
    return { boundary, independent: true, passed: true, evidencePath: boundary + '.json', sha256: digest(JSON.stringify(raw) + '\n') };
  });
  const boundary = json('boundary/index.json', { kind: 'controlled-business-boundary-evidence-index', passed: true,
    sourceHashes: Object.fromEntries(boundarySources.map(name => [name, source.files[name]])),
    checks: boundaryChecks });
  const gates = Object.fromEntries(['duration', 'sourceFrozen', 'fixture', 'perScenario', 'feedback', 'memoryPeak', 'memoryGrowth',
    'authenticSessions', 'backup', 'concurrency', 'telemetry', 'crossMonth', 'startup'].map(name => [name, true]));
  const report = { kind: 'real-ui-mixed-stability', qualification: 'formal-stability-awaiting-gates', timingProtocol: 'trusted-click-paint-v2',
    startedAt: iso(start - 1000), completedAt: iso(end + 1000), mixedStartedAtEpoch: start, mixedEndedAtEpoch: end,
    durationMs: end - start, requestedDurationMs: end - start, fixtureOrders: 200000, initialOrderCount: stabilitySql.orderCount,
    fixture: stabilitySql.manifestPath, databaseFile: stabilitySql.databaseFile, fixtureIdentity: clone(stabilitySql.fixtureIdentity),
    fixtureManifestSha256: stabilitySql.fixtureIdentity.manifestSha256, sourceHashesBefore: source.files, sourceHashesAfter: source.files,
    errors: [], pageErrors: [], consoleErrors: [], desktopPageErrors: [], memorySamplerErrors: [],
    startup: { startedAt: start - 900, durationMs: 500 }, interrupted: false,
    mobileClients: clients.map(client => ({ ...client, reads: 480, writes: 480, logins: 8 })), desktopRelogins: 7, expectedRejections: 28,
    backup: { requestedAt: copy.startedAt - 100, endedAt: copy.endedAt + 200, result: { verified: true, skipped: false, warnings: [] },
      verification: { passed: true, quickCheck: 'ok', foreignKeyViolations: 0, orderCount: 200148, bytes: 1024, sha256: digest('unit-backup') } },
    concurrency: { copyWindows: [copy] }, stabilityAcceptancePassed: true, gates, observedBusinessDates: ['2026-11-06'], crossMonth: boundary };
  index.stability = { report: json('stability/report.json', report), sql: json('stability/sql.json', stabilitySql), crossMonth: boundary,
    files: { samples: lines('stability/samples.jsonl', desktop), memory: lines('stability/memory.jsonl', mixedMemory(start, end)),
      feedback: lines('stability/feedback.jsonl', rawFeedback), 'mobile-requests': lines('stability/mobile-requests.jsonl', requests),
      'mobile-ui': lines('stability/mobile-ui.jsonl', mobile), 'writer-spans': lines('stability/writer-spans.jsonl', writers),
      'backup-progress': lines('stability/backup-progress.jsonl', progress), events: lines('stability/events.jsonl', events) } };
  const filename = 'BusinessManager-Setup-' + version + '.exe';
  index.artifacts = [{ file: bytes('artifacts/' + filename, installerBytes),
    manifest: bytes('artifacts/latest.yml', 'version: ' + version + '\nfiles:\n  - url: ' + filename + '\n    sha512: ' + installerSha +
      '\n    size: ' + artifact.fileSize + '\npath: ' + filename + '\nsha512: ' + installerSha + '\n'),
    contract: json('artifacts/contract.json', { formatVersion: 1, sourceSnapshot: source, ...artifact }) }];
  for (const [i, stage] of Object.keys(stageChecks).entries()) {
    const at = end + 60000 + i * 120000, checks = [];
    stageChecks[stage].forEach((name, position) => {
      const raw = json('stages/' + stage + '/' + name + '.json', { kind: 'actual-release-stage-check', format: 1,
        syntheticUnitOnly: true, acceptanceEvidence: false, stage: stageKinds[stage], name, sourceSha256: source.sha256,
        execution: 'actual', passed: true, startedAt: iso(at + position * 2000), completedAt: iso(at + position * 2000 + 1000), durationMs: 1000,
        producer: { kind: stage === 'installations' || ['actual-install', 'actual-upgrade'].includes(name) ? 'windows-installer' : 'actual-service-check',
          tool: 'synthetic offline unit producer', exitCode: 0 }, artifacts: [artifact],
        assertions: [{ name: 'observed-unit-count', expected: 12, actual: 12 }], observations: stageObservation(name) });
      checks.push({ name, execution: 'actual', passed: true, evidence: [raw] });
    });
    index[stage] = json(stage + '.json', { kind: stageKinds[stage], sourceSha256: source.sha256, passed: true,
      startedAt: iso(at), completedAt: iso(at + 60000), checks, artifacts: [artifact] });
  }
  json('index.json', index);
  return { files, rawSync: true };
}
const reused = new Map();
function writeBundle(label, mutate) {
  const model = buildModel(); mutate?.(model); const directory = path.join(root, label); fs.mkdirSync(directory);
  const value = name => model.files[name].value;
  for (const tier of ['100000', '200000']) {
    value(tier + '/report.json').independentSqlSha256 = digest(JSON.stringify(value(tier + '/sql.json')) + '\n');
    if (model.rawSync) model.files[tier + '/samples.jsonl'].value = value(tier + '/report.json').samples.map(row => {
      const result = clone(row); delete result.sql; return result;
    });
  }
  value('stability/report.json').independentSqlSha256 = digest(JSON.stringify(value('stability/sql.json')) + '\n');
  for (const check of value('boundary/index.json').checks) check.sha256 = digest(JSON.stringify(value('boundary/' + check.evidencePath)) + '\n');
  const rendered = new Map(), busy = new Set();
  function render(name) {
    if (rendered.has(name)) return rendered.get(name);
    assert(model.files[name] && !busy.has(name), 'Unit bundle has an invalid/cyclic dependency'); busy.add(name);
    const entry = model.files[name];
    function bind(item) {
      if (!item || typeof item !== 'object') return;
      if (typeof item.path === 'string' && Object.hasOwn(item, 'sha256') && model.files[item.path]) {
        item.sha256 = digest(render(item.path)); return;
      }
      for (const child of Object.values(item)) bind(child);
    }
    if (entry.kind !== 'bytes') bind(entry.value);
    const result = Buffer.from(entry.kind === 'bytes' ? entry.value : entry.kind === 'lines' ?
      entry.value.map(row => JSON.stringify(row)).join('\n') + '\n' : JSON.stringify(entry.value) + '\n');
    busy.delete(name); rendered.set(name, result); return result;
  }
  for (const name of Object.keys(model.files)) {
    const content = render(name), file = path.join(directory, name); fs.mkdirSync(path.dirname(file), { recursive: true });
    const key = digest(content), existing = reused.get(key);
    if (existing) fs.linkSync(existing, file); else { fs.writeFileSync(file, content); reused.set(key, file); }
  }
  return { indexPath: path.join(directory, 'index.json'), model, directory };
}
const observations = [];
async function fullCase(label, mutate, expectedError) {
  const bundle = writeBundle(label, mutate), action = gate.validateReleaseEvidence({ indexPath: bundle.indexPath, repository, phase: 'stable', version,
    installer: { sha512: installerSha, fileSize: artifact.fileSize, dataContract: contract } });
  if (expectedError) {
    await assert.rejects(action, error => { assert.match(error.message, expectedError, label + ' reached an unrelated failure'); return true; });
    observations.push({ label, rejected: true, expectedError: String(expectedError), indexPath: bundle.indexPath });
  } else {
    const result = await action; assert.equal(result.version, version); assert.equal(result.sha512, installerSha); assert.equal(result.phase, 'stable');
    observations.push({ label, consistentSyntheticUnitBaseline: true, acceptanceEvidence: false, indexPath: bundle.indexPath });
  }
  return bundle;
}
const get = (model, name) => model.files[name].value;
async function promotionVersion() {
  const file = path.join(__dirname, 'promote-release-stable.js'), code = fs.readFileSync(file, 'utf8'), hostRequire = Module.createRequire(file);
  const { releaseSignaturePayload, verifyReleaseSignature } = require('../src/update-service');
  const pair = crypto.generateKeyPairSync('ed25519'), publicJwk = pair.publicKey.export({ format: 'jwk' });
  const origin = 'https://synthetic-promotion.invalid', filename = 'BusinessManager-Setup-' + version + '.exe';
  const prefix = 'releases/internal/v' + version + '/synthetic-unit', url = name => origin + '/v1/releases/files/' + encodeURIComponent(prefix + '/' + name);
  const internal = { ...artifact, channel: 'internal', platform: 'win32', arch: 'x64', notes: 'unit', minimumSupportedVersion: '',
    mandatory: false, publishedAt: iso(first), manifestUrl: url('latest.yml'), installerUrl: url(filename) };
  internal.signature = crypto.sign(null, Buffer.from(releaseSignaturePayload(internal)), pair.privateKey).toString('base64url');
  const submitted = [], env = { BUSINESS_MANAGER_RELEASE_VERSION: version, BUSINESS_MANAGER_CLOUD_API_BASE_URL: origin,
    BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL: origin, BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN: 'synthetic-only',
    BUSINESS_MANAGER_BUILD_MODE: 'v2', BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64: Buffer.from(JSON.stringify(publicJwk)).toString('base64url'),
    BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: Buffer.from(JSON.stringify(pair.privateKey.export({ format: 'jwk' }))).toString('base64url') };
  const context = { Buffer, URL, Response, ReadableStream, AbortController, setTimeout, clearTimeout, __dirname,
    process: { env, argv: ['node', file], exit(code) { throw Error('Unit promotion exited ' + code); } }, console: { log() {}, error() {} },
    require(name) {
      if (name === 'fs') return { existsSync() { return false; }, readFileSync(target) {
        assert.equal(path.resolve(target), path.resolve(__dirname, '../package.json')); return JSON.stringify({ version: '9.9.8' }); } };
      if (name === './release-evidence') return { async validateReleaseEvidence(options) { assert.equal(options.version, version); return artifact; } };
      return hostRequire(name);
    },
    async fetch(input, options = {}) {
      const address = String(input); assert.equal(new URL(address).origin, origin, 'No remote requests are permitted');
      if (options.method === 'POST') { submitted.push(JSON.parse(options.body)); return Response.json({ ok: true }); }
      if (address.includes('/v1/releases/latest?')) return Response.json({ available: true, release: internal });
      const content = address === url(filename) ? Buffer.from(installerBytes) : address === url('latest.yml') ?
        Buffer.from('version: ' + version + '\nfiles:\n  - url: ' + filename + '\n    sha512: ' + installerSha +
          '\n    size: ' + artifact.fileSize + '\npath: ' + filename + '\nsha512: ' + installerSha + '\n') : null;
      assert(content, 'Unexpected offline request'); return new Response(content, { headers: { 'content-length': String(content.length) } });
    } };
  await new vm.Script(code, { filename: file }).runInNewContext(context);
  assert.equal(submitted.length, 1); assert.equal(submitted[0].version, version);
  assert.equal(submitted[0].sha512, installerSha); assert(verifyReleaseSignature(submitted[0], publicJwk));
  observations.push({ label: 'promotion-selected-version-overrides-package', passed: true, remoteWritesPerformed: false });
}
function actualSmallSqliteIdentity() {
  const { DatabaseSync } = require('node:sqlite'), api = require('./scale-fixture-verify');
  const databaseFile = path.join(root, 'identity-unit.sqlite'), manifestPath = path.join(root, 'identity-unit.json');
  const db = new DatabaseSync(databaseFile);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO app_meta VALUES('ledger_generation','unit-native-generation'); CREATE TABLE sales_order(id INTEGER PRIMARY KEY); INSERT INTO sales_order VALUES(1),(2),(3)");
    fs.writeFileSync(manifestPath, JSON.stringify({ syntheticUnitOnly: true, options: { orders: 3 } }));
    const before = api.captureFixtureIdentity(manifestPath, databaseFile, db);
    assert.equal(before.orderCount, 3); assert.equal(before.databaseSha256, sourceApi.hashFile(databaseFile));
    assert.equal(before.manifestSha256, sourceApi.hashFile(manifestPath)); assert(before.walBytes > 0);
    assert.equal(before.walSha256, sourceApi.hashFile(databaseFile + '-wal'));
    db.exec('INSERT INTO sales_order VALUES(4)');
    fs.writeFileSync(manifestPath, JSON.stringify({ syntheticUnitOnly: true, options: { orders: 3 }, sqlVerification: { completed: true } }));
    const after = api.captureFixtureIdentity(manifestPath, databaseFile, db);
    assert.equal(after.orderCount, 4); assert.equal(after.ledgerGeneration, before.ledgerGeneration);
    assert.notEqual(after.walSha256, before.walSha256); assert.notEqual(after.manifestSha256, before.manifestSha256);
    assert.equal(after.manifestSha256, sourceApi.hashFile(manifestPath));
    observations.push({ label: 'actual-small-sqlite-and-wal-identity', passed: true, syntheticUnitOnly: true, acceptanceEvidence: false });
  } finally { db.close(); }
}
function actualCompatibilityProtection() {
  const proof = require('./release-evidence-proofs'), raw = clone(buildModel().files['stages/installations/schema19.json'].value);
  const bridge = { ...artifact, version: '9.9.6', dataContract: require('../src/shared/update-data-contract').contractForMode('bridge') };
  raw.artifacts = [bridge]; raw.observations.outcome = 'compatibility-protected';
  raw.observations.installerExitCode = 1; raw.observations.protectionCode = 'UPDATE_DOWNGRADE_PROTECTED';
  const options = { source, stage: raw.stage, name: raw.name, window: { start: Date.parse(raw.startedAt), end: Date.parse(raw.completedAt) },
    artifacts: new Map([[proof.artifactKey(bridge), bridge]]) };
  proof.stageProof(raw, options);
  observations.push({ label: 'nonzero-installer-protection-is-a-valid-matrix-outcome', passed: true,
    syntheticUnitOnly: true, acceptanceEvidence: false });
}
async function producerTimingModels() {
  // Execute the current producer's capture and paint functions in an isolated
  // event/frame model. This is source-bound offline verification, not real UI.
  const uiCode = fs.readFileSync(path.join(__dirname, 'fixtures/scale-electron-ui.cjs'), 'utf8').replaceAll('\r\n', '\n');
  const stabilityCode = fs.readFileSync(path.join(__dirname, 'scale-ui-stability.js'), 'utf8').replaceAll('\r\n', '\n');
  const proof = require('./release-evidence-proofs');
  class ElementModel {
    constructor({ button = true, id = '', label = '', paths = [], detail = false } = {}) {
      this.button = button ? this : null; this.id = id; this.textContent = label; this.paths = new Set(paths); this.detail = detail;
      this.value = 'UNIT_PRIVATE_VALUE_MUST_NOT_BE_CAPTURED';
    }
    closest(selector) { return ['button', 'button,[data-detail]'].includes(selector) ? this.button : this.paths.has(selector) ? this : null; }
    hasAttribute(name) { return name === 'data-detail' && this.detail; }
    getAttribute() { throw Error('The timing producer must not read a business attribute value'); }
  }
  function model(window = {}) {
    const frames = [], timers = [], listeners = {}, document = { visibilityState: 'visible', focused: true,
      hasFocus() { return this.focused; }, addEventListener(type, listener, capture) { assert.equal(capture, true); listeners[type] = listener; } };
    const clock = { now: 0 }, runtime = vm.createContext({ window, document, Element: ElementModel,
      LIMITS: { maximumMs: 5000 }, performance: { timeOrigin: 1000, now: () => clock.now },
      requestAnimationFrame(callback) { frames.push(callback); },
      setTimeout(callback, timeoutMs) { const timer = { callback, timeoutMs, canceled: false }; timers.push(timer); return timer; },
      clearTimeout(timer) { timer.canceled = true; } });
    return { runtime, window, document, frames, timers, listeners, clock, frame(at) { clock.now = at; assert(frames.length); frames.shift()(); } };
  }
  function observed(label) { observations.push({ label, passed: true, producerModelOnly: true, acceptanceEvidence: false }); }
  const start = uiCode.indexOf('      const capture = event => {'), end = uiCode.indexOf("      document.addEventListener('input', capture, true)", start);
  assert(start >= 0 && end > start, 'The current renderer capture source was not located');
  assert(uiCode.includes("document.addEventListener('click', capture, true)"));
  const desktop = model({ __scaleUiObservations: { feedback: [] } });
  new vm.Script(uiCode.slice(start, end) + '\nglobalThis.captureEvent = capture;').runInContext(desktop.runtime);
  const capture = desktop.runtime.captureEvent, state = desktop.window.__scaleUiObservations;
  const refresh = new ElementModel({ id: 'refreshBtn', label: '刷新' }), save = new ElementModel({ id: 'modalSave', label: '保存' });
  capture({ type: 'click', isTrusted: false, target: save }); assert.equal(desktop.frames.length, 0); assert.equal(state.feedback.length, 0);
  observed('producer-rejects-untrusted-click-before-feedback-or-measurement');
  desktop.clock.now = 5; capture({ type: 'click', isTrusted: true, target: refresh }); desktop.frame(16);
  assert.equal(state.measurement, undefined); assert.equal(state.feedback.length, 1);
  state.measurement = { initialClick: null };
  desktop.clock.now = 20; capture({ type: 'input', isTrusted: true, target: new ElementModel({ button: false }) });
  assert.equal(state.measurement.initialClick, null);
  desktop.clock.now = 25; capture({ type: 'click', isTrusted: false, target: save }); assert.equal(state.measurement.initialClick, null);
  desktop.clock.now = 30; capture({ type: 'click', isTrusted: true, target: save });
  desktop.clock.now = 31; capture({ type: 'click', isTrusted: true, target: new ElementModel({ id: 'appDialogOk', label: '确定' }) });
  assert.deepEqual(clone(state.measurement.initialClick), { at: 1030, interaction: 'click', trusted: true, targetId: 'modalSave', targetKind: 'save' });
  while (desktop.frames.length) desktop.frame(50);
  const initialFeedback = state.feedback.find(row => row.at === 1030);
  for (const key of ['at', 'interaction', 'trusted', 'targetId', 'targetKind']) assert.equal(initialFeedback[key], state.measurement.initialClick[key]);
  assert(!JSON.stringify(state.feedback).includes('UNIT_PRIVATE_VALUE'));
  observed('producer-starts-at-first-trusted-click-after-preparation-and-input');
  observed('producer-retains-first-click-through-later-confirmation');
  observed('producer-records-static-target-metadata-without-business-values');
  for (const [label, expected] of [['明细', 'detail'], ['详情', 'detail'], ['编辑', 'other'], ['收款', 'other']]) {
    state.measurement = { initialClick: null }; desktop.clock.now++;
    capture({ type: 'click', isTrusted: true, target: new ElementModel({ label, paths: ['#tableBody'] }) });
    assert.equal(state.measurement.initialClick.targetKind, expected);
  }
  observed('producer-does-not-mislabel-edit-or-payment-as-detail');
  for (const [label, expected] of [['3012', 'pagination'], ['下一页', 'other']]) {
    state.measurement = { initialClick: null }; desktop.clock.now++;
    capture({ type: 'click', isTrusted: true, target: new ElementModel({ label, paths: ['.table-pagination'] }) });
    assert.equal(state.measurement.initialClick.targetKind, expected); assert.equal(state.measurement.initialClick.targetId, '');
  }
  observed('producer-only-classifies-the-real-numeric-pagination-control');

  const mobileStart = stabilityCode.indexOf('      window.__stabilityUiObservations = { feedback: [] };');
  const mobileEnd = stabilityCode.indexOf('\n    });\n    mobilePage = await context.newPage()', mobileStart);
  assert(mobileStart >= 0 && mobileEnd > mobileStart, 'The current mobile capture source was not located');
  const mobile = model(); new vm.Script(stabilityCode.slice(mobileStart, mobileEnd)).runInContext(mobile.runtime);
  const mobileState = mobile.window.__stabilityUiObservations, mobileRefresh = new ElementModel({ id: 'refreshOrders', label: '刷新' });
  mobile.listeners.click({ type: 'click', isTrusted: false, target: mobileRefresh }); assert.equal(mobile.frames.length, 0);
  mobile.clock.now = 5; mobile.listeners.click({ type: 'click', isTrusted: true, target: new ElementModel({ id: 'backOrders', label: '返回' }) }); mobile.frame(16);
  proof.feedback(clone(mobileState.feedback), { start: 1000, end: 1020 }, 'Mobile preparation model', { trusted: true });
  mobileState.measurement = { initialClick: null };
  mobile.clock.now = 20; mobile.listeners.input({ type: 'input', isTrusted: true, target: new ElementModel({ button: false }) });
  assert.equal(mobileState.measurement.initialClick, null);
  mobile.clock.now = 30; mobile.listeners.click({ type: 'click', isTrusted: true, target: mobileRefresh });
  mobile.clock.now = 31; mobile.listeners.click({ type: 'click', isTrusted: true, target: new ElementModel({ detail: true }) });
  assert.deepEqual(clone(mobileState.measurement.initialClick), { at: 1030, interaction: 'click', trusted: true, targetId: 'refreshOrders', targetKind: 'mobile-list' });
  mobileState.measurement = { initialClick: null }; mobile.clock.now = 40;
  mobile.listeners.click({ type: 'click', isTrusted: true, target: new ElementModel({ detail: true }) });
  assert.equal(mobileState.measurement.initialClick.targetKind, 'mobile-detail'); assert.equal(mobileState.measurement.initialClick.targetId, '');
  while (mobile.frames.length) mobile.frame(50);
  assert(!JSON.stringify(mobileState.feedback).includes('UNIT_PRIVATE_VALUE'));
  observed('mobile-producer-keeps-real-back-navigation-preparation-feedback');
  observed('mobile-producer-distinguishes-refresh-detail-and-untrusted-events');
  observed('mobile-producer-checks-detail-attribute-presence-without-reading-values');

  const paintStart = uiCode.indexOf('async function nextPaint(page) {'), paintEnd = uiCode.indexOf('async function waitForBackdropHidden(', paintStart);
  assert(paintStart >= 0 && paintEnd > paintStart, 'The current following-paint producer source was not located');
  const paint = model(); new vm.Script(uiCode.slice(paintStart, paintEnd) + '\nglobalThis.renderPaint = nextPaint;').runInContext(paint.runtime);
  let completed = false; const result = paint.runtime.renderPaint({ evaluate(callback, value) { return callback(value); } });
  result.then(() => { completed = true; }); assert.equal(paint.frames.length, 1);
  paint.frame(20); await Promise.resolve(); assert.equal(completed, false); assert.equal(paint.frames.length, 1);
  paint.frame(40); assert.equal(await result, 1040);
  assert.equal(paint.timers[0].timeoutMs, 5000); assert.equal(paint.timers[0].canceled, true);
  assert.deepEqual(clone(paint.window.__scaleUiPaintState), { at: 1040, visibility: 'visible', focused: true });
  paint.document.focused = false; assert.equal(paint.window.__scaleUiPaintState.focused, true);
  observed('producer-waits-two-renderer-frames-and-returns-renderer-epoch');
  observed('producer-binds-end-visibility-and-focus-to-the-same-paint');
  const missingPaint = model(); new vm.Script(uiCode.slice(paintStart, paintEnd) + '\nglobalThis.renderPaint = nextPaint;').runInContext(missingPaint.runtime);
  const pendingPaint = missingPaint.runtime.renderPaint({ evaluate(callback, value) { return callback(value); } });
  assert.equal(missingPaint.timers[0].timeoutMs, 5000); missingPaint.timers[0].callback();
  await assert.rejects(pendingPaint, /Following visible paint was not observed before the UI deadline/);
  observed('producer-rejects-missing-visible-paint-at-the-unchanged-five-second-deadline');

  const focusStart = uiCode.indexOf('async function focusSession(session) {'), focusEnd = uiCode.indexOf('async function closeModal(', focusStart);
  assert(focusStart >= 0 && focusEnd > focusStart, 'The current measured-window focus source was not located');
  const focus = model(); new vm.Script(uiCode.slice(focusStart, focusEnd) + '\nglobalThis.focusMeasured = focusSession;').runInContext(focus.runtime);
  const called = [], makeWindow = url => ({ webContents: { getURL() { return url; } }, isMinimized() { return true; },
    restore() { called.push(url + ':restore'); }, show() { called.push(url + ':show'); }, focus() { called.push(url + ':focus'); } });
  const windows = [makeWindow('foreign-window'), makeWindow('measured-window')];
  const session = { application: { evaluate(callback, url) { return callback({ BrowserWindow: { getAllWindows() { return windows; } } }, url); } },
    page: { url() { return 'measured-window'; }, bringToFront() { called.push('measured-page:front'); }, evaluate(callback) { return callback(); } } };
  assert.deepEqual(clone(await focus.runtime.focusMeasured(session)), { visibility: 'visible', focused: true });
  assert.equal(called.length, 4); assert(called.every(value => value.startsWith('measured-')));
  session.page.url = () => 'missing-window'; await assert.rejects(focus.runtime.focusMeasured(session), /Measured application window is missing/);
  observed('producer-focuses-only-its-owned-measured-window-and-rejects-missing-window');
}
(async () => {
  const baseline = await fullCase('coherent-synthetic-only-baseline');
  await fullCase('compatibility-marker-17-retains-sealed-schema-19',model=>{
    const sql=get(model,'100000/sql.json');sql.identity.relational_schema_version='17';sql.sealedSchemaVersion='19';
  });
  await fullCase('missing-authoritative-sealed-schema-rejected',model=>{delete get(model,'100000/sql.json').sealedSchemaVersion;},/Authoritative sealed SQL schema version/);
  await fullCase('compatibility-marker-cannot-claim-sealed-schema-19',model=>{
    const sql=get(model,'100000/sql.json');sql.identity.relational_schema_version='19';sql.sealedSchemaVersion='17';
  },/Sealed SQL schema is not the schema-19 release target/);
  const boundaryDriver = require('./scale-ui-stability').validateCrossMonth;
  assert.equal(boundaryDriver(path.join(baseline.directory, 'boundary/index.json'), source.files, false).passed, true);
  observations.push({ label: 'formal-boundary-preflight-accepts-coherent-current-source', passed: true, acceptanceEvidence: false });
  await fullCase('actions-and-sessions-in-1970', model => {
    const report = get(model, '100000/report.json'), delta = report.sessions[0].openedAt - 100000;
    for (const row of report.samples) shiftUiSample(row, -delta);
    for (const row of report.sessions) { row.openedAt -= delta; row.closedAt -= delta; row.startup.startedAt -= delta; }
    get(model, '100000/memory.jsonl').forEach(row => { row.at -= delta; });
  }, /Application session is outside its execution window/);
  await fullCase('empty-correctness', model => { get(model, '100000/report.json').samples[0].correctness = {}; }, /quantitative UI result/);
  await fullCase('regression-in-1970-with-duration-mismatch', model => {
    Object.assign(get(model, 'regression.json').steps[0], { startedAt: '1970-01-01T00:00:00Z', completedAt: '1970-01-01T00:00:01Z', durationMs: .001 });
  }, /Regression step .* outside its execution window/);
  await fullCase('current-regression-duration-mismatch', model => { get(model, 'regression.json').steps[0].durationMs = .001; }, /duration differs from its timestamps/);
  await fullCase('sql-from-unrelated-fixture', model => {
    const sql = get(model, '100000/sql.json'); sql.manifestPath = 'C:/unrelated/fixture.json'; sql.databaseFile = 'C:/unrelated/database.sqlite';
    sql.identity.ledger_generation = sql.fixtureIdentity.ledgerGeneration = 'unrelated-ledger';
    sql.fixtureIdentity.databaseSha256 = digest('unrelated-db'); sql.manifestSha256After = sql.fixtureIdentity.manifestSha256 = digest('unrelated-manifest');
  }, /SQL belongs to a different fixture manifest/);
  await fullCase('sql-database-path-only-mismatch', model => { get(model, '100000/sql.json').databaseFile = 'C:/unrelated/database.sqlite'; }, /different database/);
  await fullCase('sql-generation-only-mismatch', model => {
    const sql = get(model, '100000/sql.json'); sql.identity.ledger_generation = sql.fixtureIdentity.ledgerGeneration = 'unrelated-ledger';
  }, /initial UI fixture identity differ/);
  await fullCase('sql-manifest-content-only-mismatch', model => {
    const sql = get(model, '100000/sql.json'); sql.manifestSha256After = sql.fixtureIdentity.manifestSha256 = digest('unrelated-manifest');
  }, /initial UI fixture identity differ/);
  await fullCase('sql-database-content-only-mismatch', model => { get(model, '100000/sql.json').fixtureIdentity.databaseSha256 = digest('unrelated-db'); }, /initial UI fixture identity differ/);
  await fullCase('one-second-report-claims-eight-future-hours', model => {
    const report = get(model, 'stability/report.json');
    report.startedAt = iso(now - 2000); report.completedAt = iso(now - 1000);
    report.mixedStartedAtEpoch = now + hour; report.mixedEndedAtEpoch = now + 9 * hour;
  }, /Mixed stability workload is outside its execution window/);
  await fullCase('duplicated-stability-attempts', model => {
    const rows = get(model, 'stability/samples.jsonl'), first = new Map();
    for (let i = 0; i < rows.length; i++) { const row = rows[i]; if (first.has(row.scenario)) rows[i] = clone(first.get(row.scenario)); else first.set(row.scenario, row); }
  }, /Repeated stability action identity/);
  await fullCase('duplicated-mobile-ui-attempts', model => { get(model, 'stability/mobile-ui.jsonl')[2] = clone(get(model, 'stability/mobile-ui.jsonl')[0]); }, /Repeated stability action identity/);
  await fullCase('duplicated-mobile-request-attempts', model => {
    const rows = get(model, 'stability/mobile-requests.jsonl'); rows[18] = clone(rows[3]);
  }, /Repeated stability request identity/);
  await fullCase('invented-desktop-relogin-count', model => { get(model, 'stability/report.json').desktopRelogins = 70; }, /Desktop relogin count differs/);
  await fullCase('stale-authentication-event', model => { get(model, 'stability/events.jsonl')[0].at = 100000; }, /Authentication event is outside its execution window/);
  await fullCase('wrong-authentication-code-cannot-use-quoted-prior-error',model=>{
    const row=get(model,'stability/events.jsonl').find(row=>row.kind==='desktop-logout-read-rejected');
    row.code='DB_RPC_TIMEOUT';row.message='Earlier AUTH_REQUIRED was quoted by an unrelated failure';
  },/Desktop logout was not rejected for authentication/);
  await fullCase('failed-wrong-source-wrong-artifact-stage-raw', model => {
    const raw = get(model, 'stages/staging/authorization.json'); raw.passed = false; raw.sourceSha256 = 'f'.repeat(64);
    raw.artifacts = [{ ...artifact, version: '0.0.1', sha512: digest('wrong-artifact', 'sha512', 'base64') }];
  }, /Expected values to be strictly equal/);
  await fullCase('passed-stage-wrong-source', model => { get(model, 'stages/staging/authorization.json').sourceSha256 = 'f'.repeat(64); }, /Expected values to be strictly equal/);
  await fullCase('passed-stage-wrong-artifact', model => {
    get(model, 'stages/staging/authorization.json').artifacts[0] = { ...artifact, sha512: digest('wrong-artifact', 'sha512', 'base64') };
  }, /different installer hash\/size/);
  await fullCase('passed-stage-observed-result-failed', model => { get(model, 'stages/staging/authorization.json').observations.requests[0].status = 500; }, /response differs from the expected status/);
  await fullCase('passed-stage-assertion-result-failed', model => { get(model, 'stages/staging/authorization.json').assertions[0].actual = 11; }, /Stage expected\/observed result differs/);
  await fullCase('stage-raw-boolean-only', model => {
    get(model, 'stages/staging/authorization.json').assertions = [{ name: 'passed', actual: true, expected: true }];
  }, /passed boolean cannot replace quantitative/);
  const wrongBoundary = await fullCase('boundary-index-cannot-substitute-a-passed-flag', model => {
    model.files['boundary/cross-month.json'].value = { passed: true, sourceSha256: source.sha256 };
  }, /Expected values to be strictly equal/);
  assert.throws(() => boundaryDriver(path.join(wrongBoundary.directory, 'boundary/index.json'), source.files, false));
  assert.equal(boundaryDriver(path.join(wrongBoundary.directory, 'boundary/index.json'), source.files, true).passed, true);
  observations.push({ label: 'formal-boundary-preflight-rejects-ordinary-passed-record', rejected: true, acceptanceEvidence: false },
    { label: 'legacy-sanity-boundary-record-remains-diagnostic-compatible', passed: true, acceptanceEvidence: false });
  await fullCase('cross-month-must-actually-cross-a-month', model => {
    get(model, 'boundary/cross-month.json').businessDates = { before: '2026-01-30', after: '2026-01-31' };
  }, /did not cross a month/);
  await fullCase('boundary-result-must-match-its-expectation', model => { get(model, 'boundary/cross-month.json').assertions[0].actual = 999; }, /Boundary expected\/observed result differs/);
  await fullCase('eight-hour-memory-but-thirty-second-workload', model => {
    const start = get(model, 'stability/report.json').mixedStartedAtEpoch;
    for (const name of ['stability/samples.jsonl', 'stability/mobile-ui.jsonl']) get(model, name).forEach((row, i) => {
      retimeUiSample(row, start + 1000 + i * 10, 4);
    });
    const counts = new Map();
    get(model, 'stability/mobile-requests.jsonl').forEach(row => { if (!row.ordinary) return;
      const index = counts.get(row.client) || 0; counts.set(row.client, index + 1);
      row.startedAt = start + 1000 + index * 5; row.endedAt = row.startedAt + row.durationMs;
    });
  }, /does not span the actual eight-hour workload/);
  await fullCase('cold-memory-entirely-after-process-exit', model => {
    const report = get(model, '100000/report.json'), coldIds = new Set(report.samples.filter(row => row.phase === 'cold').map(row => row.sessionId));
    const sessions = new Map(report.sessions.map(row => [row.id, row])), counts = new Map();
    get(model, '100000/memory.jsonl').forEach(row => { if (!coldIds.has(row.sessionId)) return;
      const index = counts.get(row.sessionId) || 0; counts.set(row.sessionId, index + 1); row.at = sessions.get(row.sessionId).closedAt + 1000 + index;
    });
  }, /Process memory sample is outside its execution window/);
  await fullCase('ui-action-outside-own-session', model => {
    const report = get(model, '100000/report.json'), row = report.samples[0]; shiftUiSample(row, 5000);
  }, /UI action is outside its execution window/);
  await fullCase('feedback-outside-action', model => { get(model, '100000/report.json').samples[0].feedback[0].at -= 10000; }, /feedback is outside its execution window/);
  await fullCase('slow-input-hidden-by-many-fast-clicks', model => {
    const report = get(model, '100000/report.json');
    for (const row of report.samples.filter(value => value.phase === 'cold' && value.scenario === 'pending-first-page')) {
      retimeUiSample(row, row.startedAt, 200);
      row.feedback = Array.from({ length: 40 }, (_value, index) => ({ ...row.initialClick, at: row.startedAt + index, durationMs: 10 }));
      row.feedback.push({ at: row.startedAt + 45, interaction: 'input', trusted: true, targetKind: 'other', targetId: '', durationMs: 101 });
    }
  }, /exceeds 100 ms input feedback/);
  await fullCase('numerically-identical-item-shapes-cannot-count-twice', model => {
    const sql = get(model, '100000/sql.json'); sql.itemCountDistribution[1].itemCount = String(sql.itemCountDistribution[0].itemCount);
  }, /SQL distribution is incomplete/);
  await fullCase('raw-non-sql-fields-cannot-be-enriched', model => {
    model.rawSync = false; get(model, '100000/report.json').samples[0].inventedField = true;
  }, /changed raw action samples/);
  await fullCase('29-cold-attempts', model => { get(model, '100000/report.json').samples.splice(0, 1); }, /declared repetitions/);
  await fullCase('failed-action-behind-passed-flags', model => { get(model, '100000/report.json').samples[0].success = false; }, /failed action cannot qualify/);
  await fullCase('slow-action-behind-passed-flags', model => {
    const report = get(model, '100000/report.json'), row = report.samples.at(-1), session = report.sessions.at(-1);
    retimeUiSample(row, row.startedAt, 5001); session.closedAt = row.endedAt + 200; report.completedAt = iso(session.closedAt + 100);
  }, /exceeds its latency budget/);
  await fullCase('invented-action-duration', model => { get(model, '100000/report.json').samples[0].durationMs = 1; }, /duration differs from its timestamps/);
  await fullCase('ordinary-startup-over-eight-seconds', model => { get(model, '100000/report.json').sessions[1].startup.durationMs = 8001; }, /Normal startup exceeded/);
  await fullCase('actual-schema-source-cannot-be-empty', model => { get(model, 'stages/installations/schema17.json').observations.sourceDatabase.businessRows = 0; }, /below its minimum/);
  await fullCase('restore-input-full-file-hash-must-be-verified', model => {
    get(model, 'stages/internal/actual-restore.json').observations.backup.verifiedSha256 = digest('wrong-input');
  }, /Backup full-file hash verification differs/);
  await fullCase('restore-business-values-must-match-the-backup-expectation', model => {
    get(model, 'stages/internal/actual-restore.json').observations.businessComparison.actual.funds.sha256 = digest('changed-funds');
  }, /Normalized business values changed in funds/);
  await fullCase('restore-must-rotate-the-current-ledger-generation', model => {
    const value = get(model, 'stages/internal/actual-restore.json').observations.generations.ledger; value.after = value.before;
  }, /did not rotate the ledger generation/);
  await fullCase('restore-must-not-reuse-the-backup-mobile-generation', model => {
    const value = get(model, 'stages/internal/actual-restore.json').observations.generations.mobile; value.after = value.backup;
  }, /reused the backup mobile generation/);
  await fullCase('restore-must-preserve-local-recovery-values', model => {
    get(model, 'stages/internal/actual-restore.json').observations.localCredentials.actual.sha256 = digest('imported-foreign-recovery');
  }, /changed local recovery credentials/);
  await fullCase('business-json-must-exclude-local-recovery-values', model => {
    get(model, 'stages/staging/backup-restore.json').observations.localCredentials.backupRows = 1;
  }, /Business JSON contains local recovery credentials/);
  await fullCase('restore-must-retain-current-number-high-water', model => {
    get(model, 'stages/internal/actual-restore.json').observations.numberCounters.after[0].maxNo = 40;
  }, /decreased or lost business number high-water/);
  await fullCase('restore-must-retain-current-auto-id-high-water', model => {
    get(model, 'stages/internal/actual-restore.json').observations.sequences.after[0].seq = 40;
  }, /decreased or lost autoincrement high-water/);
  await fullCase('business-differential-must-use-the-current-frozen-comparator', model => {
    get(model, 'stages/installations/schema18.json').observations.businessComparison.comparator.sha256 = 'f'.repeat(64);
  }, /must use the frozen existing upgrade\/restore differential/);
  await fullCase('failed-upgrade-physical-rollback-remains-exact', model => {
    get(model, 'stages/installations/failed-upgrade-recovery.json').observations.restoredLedgerSha256 = digest('wrong-original-physical-copy');
  }, /did not restore the actual original ledger/);
  await fullCase('staging-must-complete-before-production', model => {
    const staging = get(model, 'staging.json'); get(model, 'production.json').startedAt = staging.startedAt;
  }, /before its prerequisite completed/);
  await fullCase('installer-bytes-must-match-actual-contract', model => { model.files['artifacts/BusinessManager-Setup-9.9.9.exe'].value += 'tampered'; }, /Expected values to be strictly equal/);
  await fullCase('out-of-bundle-reference', model => { Object.assign(get(model, 'index.json').review, { path: '../outside.json', sha256: '0'.repeat(64) }); }, /paths must stay inside/);
  await fullCase('missing-release-command', model => { get(model, 'index.json').commands.pop(); }, /command inventory is incomplete/);
  await fullCase('legacy-driver-clock-performance-is-not-current-protocol', model => {
    delete get(model, '100000/report.json').timingProtocol;
  }, /current trusted-click timing protocol/);
  await fullCase('legacy-driver-clock-stability-is-not-current-protocol', model => {
    delete get(model, 'stability/report.json').timingProtocol;
  }, /current trusted-click timing protocol/);
  await fullCase('missing-trusted-initiating-click', model => {
    delete get(model, '100000/report.json').samples[0].initialClick;
  }, /lacks its initiating click/);
  await fullCase('synthetic-click-cannot-initiate-a-ui-sample', model => {
    get(model, '100000/report.json').samples[0].initialClick.trusted = false;
  }, /lacks trusted static UI metadata/);
  await fullCase('input-event-cannot-initiate-click-to-paint', model => {
    get(model, '100000/report.json').samples[0].initialClick.interaction = 'input';
  }, /lacks its initiating click/);
  await fullCase('wrong-trusted-control-cannot-initiate-a-scenario', model => {
    const row = get(model, '100000/report.json').samples[0];
    row.initialClick.targetKind = row.feedback[0].targetKind = 'save';
    row.initialClick.targetId = row.feedback[0].targetId = 'modalSave';
  }, /initiating click targets the wrong control/);
  await fullCase('business-values-cannot-be-target-identifiers', model => {
    get(model, '100000/report.json').samples[0].initialClick.targetId = number(1);
  }, /lacks trusted static UI metadata/);
  await fullCase('initial-click-cannot-contain-form-values', model => {
    get(model, '100000/report.json').samples[0].initialClick.value = 'Synthetic private form value';
  }, /static metadata only/);
  await fullCase('feedback-target-metadata-cannot-contain-form-values', model => {
    get(model, '100000/report.json').samples[0].preparationFeedback[0].value = 'Synthetic private form value';
  }, /feedback must contain static metadata only/);
  await fullCase('driver-start-cannot-replace-the-trusted-click-start', model => {
    const row = get(model, '100000/report.json').samples[0]; row.startedAt = row.driverStartedAt; row.durationMs = row.endedAt - row.startedAt;
  }, /must start at its trusted initiating click/);
  await fullCase('missing-renderer-following-paint', model => {
    delete get(model, '100000/report.json').samples[0].paintAt;
  }, /lacks its following renderer paint/);
  await fullCase('driver-end-cannot-replace-the-renderer-paint-end', model => {
    const row = get(model, '100000/report.json').samples[0]; row.endedAt = row.driverEndedAt; row.durationMs = row.endedAt - row.startedAt;
  }, /must end at its following renderer paint/);
  await fullCase('driver-duration-must-match-its-own-clock', model => {
    get(model, '100000/report.json').samples[0].driverDurationMs = 1;
  }, /driver duration differs from its timestamps/);
  await fullCase('click-cannot-precede-the-real-driver-start', model => {
    const row = get(model, '100000/report.json').samples[0]; row.driverStartedAt = row.startedAt + 20; row.driverDurationMs = row.driverEndedAt - row.driverStartedAt;
  }, /click-to-paint is outside its execution window/);
  await fullCase('paint-cannot-follow-the-real-driver-end', model => {
    const row = get(model, '100000/report.json').samples[0]; row.driverEndedAt = row.endedAt - 20; row.driverDurationMs = row.driverEndedAt - row.driverStartedAt;
  }, /click-to-paint is outside its execution window/);
  await fullCase('preparation-duration-must-match-its-own-clock', model => {
    get(model, '100000/report.json').samples[0].preparationMs = 1;
  }, /preparation duration differs from its timestamps/);
  await fullCase('preparation-must-complete-before-the-driver-action', model => {
    const row = get(model, '100000/report.json').samples[0]; row.preparationEndedAt = row.driverStartedAt + 5;
    row.preparationMs = row.preparationEndedAt - row.preparationStartedAt;
  }, /preparation overlaps its measured driver action/);
  await fullCase('preparation-must-belong-to-the-ready-process', model => {
    const row = get(model, '100000/report.json').samples[0]; row.preparationStartedAt -= 1000;
    row.preparationMs = row.preparationEndedAt - row.preparationStartedAt;
  }, /preparation is outside its execution window/);
  await fullCase('preparation-feedback-must-be-retained', model => {
    delete get(model, '100000/report.json').samples[0].preparationFeedback;
  }, /preparation feedback must be an array/);
  await fullCase('form-input-feedback-cannot-disappear-before-save', model => {
    get(model, '100000/report.json').samples.find(row => row.scenario === 'order-create').preparationFeedback = [];
  }, /omits form preparation input feedback/);
  await fullCase('initiating-click-must-have-its-raw-feedback-event', model => {
    get(model, '100000/report.json').samples[0].feedback = [];
  }, /initiating click is missing or is not the first observed click/);
  await fullCase('initiating-click-metadata-must-match-raw-feedback', model => {
    get(model, '100000/report.json').samples[0].feedback[0].targetKind = 'other';
  }, /initiating click differs from its raw feedback event/);
  await fullCase('replayed-feedback-cannot-inflate-fast-click-counts', model => {
    const row = get(model, '100000/report.json').samples[0]; row.feedback.push({ ...row.feedback[0], durationMs: 1 });
  }, /repeats a feedback event/);
  await fullCase('untrusted-feedback-cannot-count-as-ui-responsiveness', model => {
    get(model, '100000/report.json').samples[0].preparationFeedback[0].trusted = false;
  }, /lacks trusted static UI metadata/);
  await fullCase('preparation-feedback-must-finish-before-preparation-closes', model => {
    get(model, '100000/report.json').samples[0].preparationFeedback[0].durationMs = 25;
  }, /preparation feedback is outside its execution window/);
  await fullCase('click-feedback-must-finish-before-result-paint', model => {
    get(model, '100000/report.json').samples[0].feedback[0].durationMs = 51.1;
  }, /feedback is outside its execution window/);
  await fullCase('formal-ui-cannot-be-hidden-at-the-result-paint', model => {
    get(model, '100000/report.json').samples[0].displayAfter.visibility = 'hidden';
  }, /must retain the active visible UI/);
  await fullCase('formal-ui-cannot-be-unfocused-at-the-initiating-action', model => {
    get(model, '100000/report.json').samples[0].displayBefore.focused = false;
  }, /must retain the active visible UI/);
  await fullCase('serial-actions-cannot-reuse-driver-preparation-time', model => {
    const rows = get(model, '100000/report.json').samples.filter(row => row.phase === 'warm');
    rows[0].driverEndedAt += 10; rows[0].driverDurationMs = rows[0].driverEndedAt - rows[0].driverStartedAt;
  }, /Serial UI actions overlap/);
  await fullCase('stability-preparation-feedback-must-match-the-raw-surface', model => {
    get(model, 'stability/feedback.jsonl')[0].targetKind = 'refresh';
  }, /Action\/preparation feedback differs from its raw surface observations/);
  await fullCase('stability-feedback-replay-cannot-count-again-with-a-new-duration', model => {
    const rows = get(model, 'stability/feedback.jsonl'); rows.push({ ...rows[0], durationMs: 1 });
  }, /Repeated stability feedback sample/);
  await fullCase('mobile-ui-initiating-control-must-match-list-or-detail', model => {
    const row = get(model, 'stability/mobile-ui.jsonl')[0]; row.initialClick.targetKind = row.feedback[0].targetKind = 'mobile-control';
  }, /initiating click targets the wrong control/);
  await fullCase('slow-form-input-cannot-hide-behind-fast-save-clicks', model => {
    for (const row of get(model, '100000/report.json').samples.filter(value => value.phase === 'cold' && value.scenario === 'order-create')) {
      row.preparationStartedAt = row.startedAt - 350; row.preparationMs = row.preparationEndedAt - row.preparationStartedAt;
      row.preparationFeedback = [{ at: row.startedAt - 340, interaction: 'input', trusted: true, targetId: '', targetKind: 'other', durationMs: 101 }];
      row.feedback = Array.from({ length: 40 }, (_value, index) => ({ ...row.initialClick, at: row.startedAt + index, durationMs: 10 }));
    }
  }, /exceeds 100 ms input feedback/);
  await fullCase('slow-click-cannot-hide-behind-many-fast-form-inputs', model => {
    for (const row of get(model, '100000/report.json').samples.filter(value => value.phase === 'cold' && value.scenario === 'pending-first-page')) {
      retimeUiSample(row, row.startedAt, 200);
      row.preparationStartedAt = row.startedAt - 350; row.preparationMs = row.preparationEndedAt - row.preparationStartedAt;
      row.preparationFeedback = Array.from({ length: 40 }, (_value, index) => ({ at: row.startedAt - 340 + index,
        interaction: 'input', trusted: true, targetId: '', targetKind: 'other', durationMs: 10 }));
      row.feedback[0].durationMs = 101;
    }
  }, /exceeds 100 ms click feedback/);
  await fullCase('driver-automation-overhead-is-retained-outside-click-slo', model => {
    const report = get(model, '100000/report.json'), row = report.samples.at(-1), delta = 3000;
    row.startedAt += delta; row.endedAt += delta; row.paintAt += delta; row.initialClick.at += delta;
    row.feedback.forEach(sample => { sample.at += delta; });
    row.driverEndedAt += delta; row.driverDurationMs = row.driverEndedAt - row.driverStartedAt;
    report.sessions.at(-1).closedAt += delta; report.completedAt = iso(Date.parse(report.completedAt) + delta);
  });
  await fullCase('human-form-preparation-is-retained-outside-save-slo', model => {
    const report = get(model, '100000/report.json'), index = report.samples.findLastIndex(row => row.phase === 'warm' && row.scenario === 'linked-return');
    const row = report.samples[index], delta = 5000;
    row.startedAt += delta; row.endedAt += delta; row.paintAt += delta; row.initialClick.at += delta;
    row.feedback.forEach(sample => { sample.at += delta; });
    row.preparationEndedAt += delta; row.preparationMs = row.preparationEndedAt - row.preparationStartedAt;
    row.driverStartedAt += delta; row.driverEndedAt += delta;
    for (const later of report.samples.slice(index + 1)) shiftUiSample(later, delta);
    report.sessions.at(-1).closedAt += delta; report.completedAt = iso(Date.parse(report.completedAt) + delta);
  });
  const memory = mixedMemory(first, first + 8 * hour);
  function alterBytes(row, bytes) {
    row.desktop.workingSetBytes = row.desktop.privateBytes = bytes - 500000;
    row.desktop.rows[0].WorkingSet64 = row.desktop.rows[0].PrivateMemorySize64 = bytes - 500000;
    row.combined.workingSetBytes = row.combined.privateBytes = bytes;
  }
  async function memoryCase(label, change, error) {
    const rows = clone(memory); change?.(rows);
    const file = path.join(root, label + '.jsonl'); fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const reader = gate.evidenceReader(path.join(root, 'unit-index.json'));
    const action = gate.validateMemory(reader, { path: path.basename(file), sha256: sourceApi.hashFile(file) },
      { stability: true, start: first, end: first + 8 * hour, window: { start: first, end: first + 8 * hour } });
    if (error) await assert.rejects(action, error); else await action;
    observations.push({ label, rejected: Boolean(error), syntheticUnitOnly: true });
  }
  await memoryCase('complete-process-memory', null);
  await memoryCase('memory-gap', rows => rows.splice(20, 2), /gap exceeds 30 s/);
  await memoryCase('false-memory-aggregate', rows => { rows[1].combined.privateBytes = 1; }, /aggregate differs/);
  await memoryCase('memory-over-two-gib', rows => alterBytes(rows[1], 2 * 1024 ** 3 + 1), /exceeds 2 GiB/);
  await memoryCase('memory-growth-exactly-ten-percent', rows => rows.slice(-122).filter(row => row.desktop).forEach(row => alterBytes(row, 1100000)));
  await memoryCase('memory-growth-over-ten-percent', rows => rows.slice(-122).filter(row => row.desktop).forEach(row => alterBytes(row, 1100001)), /growth exceeds 10%/);
  await memoryCase('memory-outside-workload', rows => rows.forEach(row => {
    if (row.mobile) row.mobile.at += 9 * hour;
    if (row.desktop) { row.desktop.at += 9 * hour; row.combined.at += 9 * hour; row.combined.mobileSampleAt += 9 * hour; }
  }), /outside its execution window/);
  const reader = gate.evidenceReader(path.join(root, 'unit-index.json'));
  assert.throws(() => reader.resolve({ path: '../outside.json', sha256: '0'.repeat(64) }));
  const tamper = path.join(root, 'tamper.json'); fs.writeFileSync(tamper, '{}');
  const tamperRef = { path: 'tamper.json', sha256: sourceApi.hashFile(tamper) }; fs.appendFileSync(tamper, 'x');
  assert.throws(() => reader.json(tamperRef), /changed/);
  await assert.rejects(gate.validateReleaseEvidence({}), error => error.code === 'RELEASE_EVIDENCE_REQUIRED');
  const baseReview = buildModel().files['review.json'].value;
  for (const change of [value => { value.files.pop(); }, value => { value.files[0].status = 'partial'; },
    value => { value.files[0].sha256 = '0'.repeat(64); }, value => { value.files[0].repaired = true; },
    value => { value.openFindings.push('unfixed'); }]) {
    const value = clone(baseReview); change(value); assert.throws(() => gate.validateReview(value, source));
  }
  await promotionVersion(); actualSmallSqliteIdentity(); actualCompatibilityProtection(); await producerTimingModels();
  const implementationHashesAfter = implementationHashes();
  assert.deepEqual(implementationHashesAfter, implementationHashesBefore, 'Implementation changed during the offline regression');
  fs.writeFileSync(path.join(root, 'unit-results.json'), JSON.stringify({ syntheticUnitOnly: true, acceptanceEvidence: false,
    remoteWritesPerformed: false, generatedAt: new Date().toISOString(), implementationHashesBefore, implementationHashesAfter,
    implementationUnchanged: true, observations }, null, 2) + '\n');
  console.log('RELEASE_EVIDENCE_TEST_PASS', observations.length, 'synthetic unit cases; acceptance=false;', root);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
