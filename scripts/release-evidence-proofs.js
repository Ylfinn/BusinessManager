'use strict';
// Pure checks shared by the release gate and its offline unit fixtures. These
// checks establish consistency; they do not turn synthetic tests into approval.
const assert = require('node:assert/strict');
const finite = value => typeof value === 'number' && Number.isFinite(value);
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const textValue = value => typeof value === 'string' && value.trim().length > 0;
const orderNumber = value => typeof value === 'string' && /^SO-\d{8}-\d{5}$/.test(value);
const UI_TIMING_PROTOCOL = 'trusted-click-paint-v2';
function expectedAuthenticationRejection(value) {
  if (!value || value.unexpectedlySucceeded) return false;
  const codes = ['AUTH_REQUIRED','SESSION_EXPIRED'];
  if (value.code) return codes.includes(value.code);
  let message = String(value.message || '').split(/\r?\n/,1)[0];
  message = message.replace(/^page\.evaluate:\s*/, '').replace(/^Error:\s*/, '');
  message = message.replace(/^Error invoking remote method ['"]app:get-state['"]:\s*/, '').replace(/^Error:\s*/, '');
  return /^(?:AUTH_REQUIRED|SESSION_EXPIRED)(?::|$)/.test(message);
}
const UI_CLICK_TARGETS = Object.freeze({
  'pending-first-page': ['refresh', 'refreshBtn'], 'pending-last-page': ['pagination', ''],
  'orders-hot-first-page': ['refresh', 'refreshBtn'], 'orders-hot-last-page': ['pagination', ''],
  'order-detail': ['detail', ''], 'long-payment-detail': ['detail', ''],
  'order-create': ['save', 'modalSave'], 'historical-order-edit': ['save', 'modalSave'], 'linked-return': ['save', 'modalSave'],
  'order-payment': ['collection', 'confirmCollection'], 'zero-collection': ['collection', 'confirmCollection'],
  'daily-sales-hot-day': ['query', ''], 'customer-arrears': ['refresh', 'refreshBtn'],
  'mobile-ui-list': ['mobile-list', 'refreshOrders'], 'mobile-ui-detail': ['mobile-detail', '']
});
const UI_FORM_SCENARIOS = new Set(['order-create', 'order-payment', 'zero-collection', 'historical-order-edit', 'linked-return']);
const UI_TARGET_IDS = new Set(['', 'refreshBtn', 'modalSave', 'confirmCollection', 'appDialogOk', 'appDialogCancel',
  'appDialogClose', 'appDialogTertiary', 'refreshOrders', 'backOrders']);
const UI_TARGET_KINDS = new Set(['refresh', 'pagination', 'save', 'collection', 'detail', 'query', 'other',
  'mobile-list', 'mobile-detail', 'mobile-control']);
function integer(value, label, minimum = 0n) {
  assert((typeof value === 'number' && Number.isSafeInteger(value)) ||
    (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)), label + ' must be an exact integer');
  const result = BigInt(value); assert(result >= minimum, label + ' is below its minimum'); return result;
}
function executionWindow(report, source) {
  const start = Date.parse(report.startedAt), end = Date.parse(report.completedAt), frozen = Date.parse(source.createdAt);
  assert([start, end, frozen].every(Number.isFinite) && start >= frozen && end >= start && end <= Date.now() + 1000,
    'Execution must finish after the source freeze and cannot claim a future completion');
  return { start, end };
}
function interval(start, end, window, label) {
  assert(finite(start) && finite(end) && end >= start, label + ' has invalid timestamps');
  // ISO strings round a monotonic epoch to milliseconds.
  assert(start >= window.start - 1 && end <= window.end + 1, label + ' is outside its execution window');
}
function duration(value, start, end, label) {
  assert(finite(value) && value > 0 && Math.abs(value - (end - start)) <= 1, label + ' duration differs from its timestamps');
}
function fixtureIdentity(value) {
  assert(value && sha256(value.manifestSha256) && sha256(value.databaseSha256), 'Fixture requires actual manifest/database hashes');
  integer(value.databaseBytes, 'Fixture database bytes', 1n);
  integer(value.orderCount, 'Fixture order count', 1n);
  assert(textValue(value.ledgerGeneration), 'Fixture ledger generation is missing');
  integer(value.walBytes, 'Fixture WAL bytes');
  assert(value.walBytes === 0 ? value.walSha256 === null : sha256(value.walSha256), 'Fixture WAL hash/size is incomplete');
  return value;
}
function trustedUiObservation(row, label) {
  assert(row && row.trusted === true && UI_TARGET_IDS.has(row.targetId) && UI_TARGET_KINDS.has(row.targetKind),
    label + ' lacks trusted static UI metadata');
}
function feedback(rows, window, label, { trusted = false } = {}) {
  assert(Array.isArray(rows), label + ' feedback must be an array');
  const identities = new Set();
  for (const row of rows) {
    assert(['input', 'click'].includes(row.interaction) && finite(row.at) && finite(row.durationMs) && row.durationMs >= 0,
      label + ' has invalid feedback evidence');
    if (trusted) {
      trustedUiObservation(row, label + ' feedback');
      assert(Object.keys(row).every(key => ['at', 'interaction', 'trusted', 'targetId', 'targetKind', 'durationMs', 'source', 'measuredAction'].includes(key)),
        label + ' feedback must contain static metadata only');
      if (Object.hasOwn(row, 'measuredAction')) assert(typeof row.measuredAction === 'boolean', label + ' has invalid measured-action feedback metadata');
    }
    interval(row.at, row.at + row.durationMs, window, label + ' feedback');
    const key = row.interaction + ':' + row.at;
    assert(!identities.has(key), label + ' repeats a feedback event'); identities.add(key);
  }
}
function uiFeedback(record) { return [...(record.preparationFeedback || []), ...(record.feedback || [])]; }
function uiTiming(record, window, label = 'UI action') {
  const click = record.initialClick, expected = UI_CLICK_TARGETS[record.scenario];
  assert(expected && click && click.interaction === 'click' && finite(click.at), label + ' lacks its initiating click');
  trustedUiObservation(click, label + ' initiating click');
  assert.deepEqual(Object.keys(click).sort(), ['at', 'interaction', 'trusted', 'targetId', 'targetKind'].sort(),
    label + ' initiating click must contain static metadata only');
  assert.equal(click.targetKind, expected[0], label + ' initiating click targets the wrong control');
  assert.equal(click.targetId, expected[1], label + ' initiating click targets the wrong control');
  assert.equal(record.startedAt, click.at, label + ' must start at its trusted initiating click');
  assert(finite(record.paintAt), label + ' lacks its following renderer paint');
  assert.equal(record.endedAt, record.paintAt, label + ' must end at its following renderer paint');
  duration(record.driverDurationMs, record.driverStartedAt, record.driverEndedAt, label + ' driver');
  duration(record.preparationMs, record.preparationStartedAt, record.preparationEndedAt, label + ' preparation');
  if (window) {
    interval(record.driverStartedAt, record.driverEndedAt, window, label + ' driver');
    interval(record.preparationStartedAt, record.preparationEndedAt, window, label + ' preparation');
  }
  assert(record.preparationEndedAt <= record.driverStartedAt, label + ' preparation overlaps its measured driver action');
  interval(record.startedAt, record.endedAt, { start: record.driverStartedAt, end: record.driverEndedAt }, label + ' click-to-paint');
  for (const display of [record.displayBefore, record.displayAfter])
    assert(display?.visibility === 'visible' && display.focused === true, label + ' must retain the active visible UI');
  feedback(record.preparationFeedback, { start: record.preparationStartedAt, end: record.preparationEndedAt }, label + ' preparation', { trusted: true });
  feedback(record.feedback, { start: record.startedAt, end: record.endedAt }, label, { trusted: true });
  const clicks = record.feedback.filter(row => row.interaction === 'click');
  assert(clicks.length && Math.min(...clicks.map(row => row.at)) === click.at,
    label + ' initiating click is missing or is not the first observed click');
  const first = clicks.find(row => row.at === click.at);
  for (const key of ['interaction', 'trusted', 'targetId', 'targetKind']) assert.equal(first[key], click[key],
    label + ' initiating click differs from its raw feedback event');
  if (UI_FORM_SCENARIOS.has(record.scenario)) assert(record.preparationFeedback.some(row => row.interaction === 'input'),
    label + ' omits form preparation input feedback');
}
function currencies(rows, fields, label) {
  assert(Array.isArray(rows) && rows.length === 2 && new Set(rows.map(row => row.currency)).size === 2
    && rows.every(row => ['NGN', 'USD'].includes(row.currency)), label + ' must retain both currencies');
  for (const row of rows) for (const field of fields) integer(row[field], label + '/' + field);
}
function correctness(record, client) {
  const value = record.correctness;
  assert(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length,
    'An independently checked quantitative UI result is required');
  const name = record.scenario || record.kind;
  const no = (field = 'orderNo') => assert(orderNumber(value[field]), name + ' lacks a checked order identity');
  const positive = field => integer(value[field], name + '/' + field, 1n);
  if (['pending-first-page', 'pending-last-page', 'orders-hot-first-page', 'orders-hot-last-page'].includes(name)) {
    assert(Number.isSafeInteger(value.page) && value.page > 0 && Number.isSafeInteger(value.total) && value.total > 30);
    const expectedPage = name.endsWith('first-page') ? 1 : Math.ceil(value.total / 30);
    assert.equal(value.page, expectedPage, 'Checked UI page differs from its independently counted total');
    assert(Array.isArray(value.orderNumbers) && value.orderNumbers.length === Math.min(30, value.total - (value.page - 1) * 30)
      && value.orderNumbers.every(orderNumber) && new Set(value.orderNumbers).size === value.orderNumbers.length,
    'Checked page rows do not match its total/page');
    if (name.startsWith('orders-hot-')) assert(/^\d{4}-\d{2}-\d{2}$/.test(value.hotDay));
  } else if (['order-detail', 'long-payment-detail'].includes(name) && !client) {
    no(); positive('itemCount'); integer(value.paymentCount, name + '/paymentCount');
    if (name === 'long-payment-detail') assert(BigInt(value.paymentCount) >= 1024n, 'Long payment history was not checked');
  } else if (name === 'order-create' && !client) {
    no(); positive('orderId'); positive('orderMinor'); assert.equal(value.quantity, 2);
  } else if (['order-payment', 'zero-collection'].includes(name)) {
    no(); positive('paymentCount'); integer(value.amountMinor, name + '/amountMinor');
    assert(name === 'zero-collection' ? BigInt(value.amountMinor) === 0n : BigInt(value.amountMinor) > 0n,
      'Collection result does not match its scenario');
  } else if (name === 'historical-order-edit') {
    no(); positive('quantity');
  } else if (name === 'linked-return') {
    no('sourceOrderNo'); assert(typeof value.return_no === 'string' && /^RT-\d{8}-\d{5}$/.test(value.return_no));
    assert.equal(value.quantity, 1); positive('deduction_amount');
  } else if (name === 'daily-sales-hot-day') {
    assert(/^\d{4}-\d{2}-\d{2}$/.test(value.hotDay));
    currencies(value.currencies, ['quantity', 'orderMinor', 'payableMinor', 'arrearsMinor', 'paidMinor'], name);
  } else if (name === 'customer-arrears') {
    assert(textValue(value.customer) && Number.isSafeInteger(value.checkedFirstPageCurrencies) && value.checkedFirstPageCurrencies > 0
      && value.checkedFirstPageCurrencies <= 2);
    currencies(value.totals, ['amount'], name);
  } else if (name === 'mobile-ui-list') {
    assert(Number.isSafeInteger(value.rows) && value.rows > 0 && value.rows <= 150 && Number.isSafeInteger(value.total) && value.total >= value.rows);
    assert.equal(record.rows, value.rows); assert.equal(record.total, value.total);
    assert(value.orderNumbers?.length === value.rows && value.orderNumbers.every(orderNumber)
      && new Set(value.orderNumbers).size === value.rows);
  } else if (name === 'mobile-ui-detail') {
    no(); assert.equal(record.orderNo, value.orderNo); positive('itemCount'); positive('quantity');
  } else if (name === 'orders-list' && client) {
    assert(Number.isSafeInteger(value.rows) && value.rows >= 0 && value.rows <= 30 && Number.isSafeInteger(value.page) && value.page > 0);
    assert.equal(value.ownerAndCurrencyCheckedWithSql, true); assert.equal(value.summaryOnly, true);
  } else if (name === 'catalog' && client) {
    positive('goodsId'); assert.equal(value.currencyCode, 'NGN'); assert(/^\d+\.\d{2}$/.test(value.confirmedPrice));
  } else if (name === 'order-create' && client) {
    no(); positive('id'); assert.equal(value.customer_id, client.customerId); assert.equal(value.financial_effective, 0);
    assert.equal(value.quantity, 1); positive('order_amount'); assert.equal(value.paid_amount, 0); assert.equal(value.money_currency_code, 'NGN');
  } else if (name === 'order-replay' && client) {
    no('originalOrderNo');
  } else if (name === 'order-detail' && client) {
    no(); assert.equal(value.ownerAndAmountChecked, true); assert.equal(value.fullItems, 1);
  } else {
    assert.fail('Unsupported correctness scenario: ' + name);
  }
}
function artifactKey(value) {
  assert(textValue(value?.version) && typeof value.sha512 === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(value.sha512),
    'Stage artifact identity is invalid');
  integer(value.fileSize, 'Stage artifact bytes', 1n);
  return [value.version, value.sha512, value.fileSize].join(':');
}
function ledger(value, schema) {
  assert(value?.origin === 'actual-installed-ledger' && textValue(value.applicationVersion) && sha256(value.sha256),
    'Upgrade source must be an actual installed ledger with its original application/hash');
  integer(value.bytes, 'Upgrade source bytes', 1n); integer(value.businessRows, 'Upgrade source business rows', 1n);
  assert([17, 18, 19].includes(value.schemaVersion) && (schema === undefined || value.schemaVersion === schema),
    'Upgrade source schema does not match its matrix row');
}
function backup(value) {
  assert(sha256(value?.sha256), 'Actual backup hash is missing');
  integer(value.bytes, 'Actual backup bytes', 1n); integer(value.businessRows, 'Actual backup rows', 1n);
  assert(sha256(value.verifiedSha256) && value.verifiedSha256 === value.sha256, 'Backup full-file hash verification differs from its input');
  assert.equal(integer(value.verifiedBytes, 'Verified backup bytes', 1n), integer(value.bytes, 'Actual backup bytes', 1n),
    'Backup complete byte count differs from its input');
}
const BUSINESS_DOMAINS = Object.freeze(['orders', 'payments', 'funds', 'stock', 'snapshots']);
const BUSINESS_COMPARATORS = Object.freeze({
  'scripts/order-pricing-installed-upgrade-test.js': ['original-field-projection'],
  'scripts/audit26-installed-upgrade-test.js': ['original-field-projection', 'major-to-minor'],
  'scripts/audit26-upgrade-runtime-test.cjs': ['original-field-projection'],
  'scripts/money-backup-restore-test.js': ['original-field-projection', 'major-to-minor']
});
function businessComparison(value, source) {
  const comparator = value?.comparator;
  assert(comparator && Object.hasOwn(BUSINESS_COMPARATORS, comparator.path) && BUSINESS_COMPARATORS[comparator.path].includes(comparator.method)
    && sha256(comparator.sha256) && Object.hasOwn(source.files, comparator.path) && comparator.sha256 === source.files[comparator.path],
  'Business comparison must use the frozen existing upgrade/restore differential');
  assert(value.expected && value.actual, 'Expected/actual normalized business summaries are missing');
  let count = 0n;
  for (const name of BUSINESS_DOMAINS) {
    const expected = value.expected[name], actual = value.actual[name];
    assert(expected && actual && sha256(expected.sha256) && sha256(actual.sha256), 'Business comparison omits ' + name);
    const rows = integer(expected.count, 'Expected business/' + name);
    assert.equal(integer(actual.count, 'Actual business/' + name), rows, 'Business row count changed in ' + name);
    assert.equal(actual.sha256, expected.sha256, 'Normalized business values changed in ' + name);
    count += rows;
  }
  assert(count > 0n, 'Empty tables cannot establish business preservation');
}
function restoreSemantics(observed, source) {
  businessComparison(observed.businessComparison, source);
  const generations = observed.generations;
  for (const name of ['ledger', 'mobile']) {
    const value = generations?.[name];
    assert(value && (value.before === null || textValue(value.before)) && textValue(value.after) && value.after !== value.before,
      'Restore did not rotate the ' + name + ' generation');
    assert(value.backup === null || (textValue(value.backup) && value.after !== value.backup),
      'Restore reused the backup ' + name + ' generation');
  }
  const credentials = observed.localCredentials;
  assert(credentials && Array.isArray(credentials.fields)
    && ['security_question', 'security_answer_hash', 'recovery_code_hash'].every(name => credentials.fields.includes(name)),
  'Restore credential comparison must include the actual local recovery values');
  assert(sha256(credentials.expected?.sha256) && credentials.actual?.sha256 === credentials.expected.sha256,
    'Restore changed local recovery credentials');
  assert.equal(integer(credentials.actual.count, 'Restored local recovery rows'), integer(credentials.expected.count, 'Expected local recovery rows'),
    'Restore changed the local recovery record count');
  integer(credentials.backupRows, 'Backup local recovery rows');
  assert(['business-json', 'sqlite'].includes(observed.backup.format), 'Restore input format is missing');
  if (observed.backup.format === 'business-json') assert.equal(BigInt(credentials.backupRows), 0n, 'Business JSON contains local recovery credentials');
  function highWater(value, label, key, field) {
    assert(value && ['before', 'backup', 'after'].every(name => Array.isArray(value[name])), label + ' high-water evidence is missing');
    const after = new Map();
    for (const row of value.after) {
      const id = key(row); assert(textValue(id) && !after.has(id), 'Repeated ' + label + ' high-water identity');
      after.set(id, integer(row[field], label + ' after high-water'));
    }
    for (const name of ['before', 'backup']) {
      const identities = new Set();
      for (const row of value[name]) {
        const id = key(row); assert(textValue(id) && !identities.has(id), 'Repeated ' + label + ' source high-water identity'); identities.add(id);
        const before = integer(row[field], label + ' source high-water');
        assert(after.has(id) && after.get(id) >= before, 'Restore decreased or lost ' + label + ' high-water');
      }
    }
  }
  highWater(observed.numberCounters, 'business number', row => {
    assert(textValue(row.prefix) && /^\d{4}-\d{2}-\d{2}$/.test(row.businessDate), 'Business counter ownership is missing');
    return row.prefix + ':' + row.businessDate;
  }, 'maxNo');
  highWater(observed.sequences, 'autoincrement', row => row.name, 'seq');
  if (observed.installationIdentity) {
    assert(Object.hasOwn(observed.installationIdentity, 'before') && Object.hasOwn(observed.installationIdentity, 'after')
      && (observed.installationIdentity.before === null || textValue(observed.installationIdentity.before)), 'Local installation identity evidence is incomplete');
    assert.equal(observed.installationIdentity.after, observed.installationIdentity.before, 'Restore changed local installation identity');
  }
  if (observed.restoreAudit) {
    const audit = observed.restoreAudit;
    assert(integer(audit.afterRows, 'Restore audit rows') >= integer(audit.backupRows, 'Backup audit rows') + integer(audit.matchingRestoreRows, 'Actual restore audit rows', 1n),
      'Restore audit evidence lost source rows or its actual restore event');
  }
  // Physical pages, generation/commit markers, audits and local recovery data
  // may change intentionally. Their output hash is diagnostic, not a business
  // equivalence check.
  if (observed.restoredSha256 !== undefined) assert(sha256(observed.restoredSha256), 'Invalid restored-file diagnostic hash');
}
function requests(rows, rejected = false) {
  assert(Array.isArray(rows) && rows.length, 'Actual service responses are missing');
  for (const row of rows) {
    assert(/^https?:\/\//.test(row.url) && Number.isInteger(row.status) && row.status === row.expectedStatus,
      'Actual service response differs from the expected status');
    integer(row.bytes, 'Service response bytes', 1n);
  }
  assert(rows.some(row => row.status === 200), 'A successful service response is required');
  if (rejected) assert(rows.some(row => [401, 403].includes(row.status)), 'Authorization rejection was not exercised');
}
function checkedAssertions(rows, label) {
  assert(Array.isArray(rows) && rows.length && new Set(rows.map(row => row.name)).size === rows.length,
    label + ' lacks distinct expected/observed assertions');
  let quantitative = false;
  for (const row of rows) {
    assert(textValue(row.name) && Object.hasOwn(row, 'expected') && Object.hasOwn(row, 'actual') && row.actual !== null,
      label + ' assertion lacks expected/observed results');
    assert.deepEqual(row.actual, row.expected, label + ' expected/observed result differs: ' + row.name);
    if (typeof row.actual === 'number') { assert(finite(row.actual)); quantitative = true; }
    if (typeof row.actual === 'string') { assert(textValue(row.actual)); quantitative = true; }
    if (row.actual && typeof row.actual === 'object') { assert(Object.keys(row.actual).length); quantitative = true; }
  }
  assert(quantitative, 'A passed boolean cannot replace quantitative ' + label.toLowerCase() + ' evidence');
}
function boundaryProof(value, source, boundary) {
  assert.equal(value.kind, 'controlled-business-boundary-execution'); assert.equal(value.format, 1);
  assert.equal(value.boundary, boundary); assert.equal(value.sourceSha256, source.sha256);
  assert.equal(value.independent, true); assert.equal(value.passed, true); assert(!value.error);
  const run = executionWindow(value, source); duration(value.durationMs, run.start, run.end, 'Boundary execution');
  integer(value.checkedBusinessRows, 'Boundary checked business rows', 1n);
  const dates = value.businessDates;
  const validDate = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(date + 'T00:00:00Z')) && new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
  assert(dates && validDate(dates.before) && validDate(dates.after) && dates.after > dates.before,
    'Boundary execution lacks actual before/after business dates');
  assert(['cross-day', 'cross-month'].includes(boundary));
  if (boundary === 'cross-month') assert(dates.before.slice(0, 7) !== dates.after.slice(0, 7), 'Cross-month evidence did not cross a month');
  checkedAssertions(value.assertions, 'Boundary');
}
function stageProof(value, { source, stage, name, window, artifacts }) {
  assert.equal(value.kind, 'actual-release-stage-check'); assert.equal(value.format, 1);
  assert.equal(value.stage, stage); assert.equal(value.name, name); assert.equal(value.execution, 'actual');
  assert.equal(value.sourceSha256, source.sha256); assert.equal(value.passed, true); assert(!value.error);
  const run = executionWindow(value, source); interval(run.start, run.end, window, 'Stage check ' + name);
  duration(value.durationMs, run.start, run.end, 'Stage check ' + name);
  assert(value.producer && textValue(value.producer.tool) && value.producer.exitCode === 0, 'Stage check lacks a successful actual producer');
  assert(value.artifacts?.length, 'Stage check has no tested artifact');
  const keys = value.artifacts.map(artifactKey); assert.equal(new Set(keys).size, keys.length, 'Duplicate stage artifact');
  for (const key of keys) assert(artifacts.has(key), 'Raw stage check belongs to a different installer hash/size');
  checkedAssertions(value.assertions, 'Stage');
  const observed = value.observations; assert(observed && typeof observed === 'object', 'Stage observations are missing');
  if (/^schema(?:17|18|19)$/.test(name) || name === 'actual-upgrade') ledger(observed.sourceDatabase, name.startsWith('schema') ? Number(name.slice(6)) : undefined);
  if (/^schema/.test(name) || ['fresh-install', 'actual-install', 'actual-upgrade'].includes(name)) {
    assert.equal(value.producer.kind, 'windows-installer');
    assert(Number.isSafeInteger(observed.installerExitCode) && observed.installerExitCode >= 0, 'Actual installer exit code is missing');
    assert(['installed', 'compatibility-protected'].includes(observed.outcome), 'Installer outcome is missing');
    for (const key of keys) {
      const artifact = artifacts.get(key);
      if (observed.outcome === 'installed') {
        assert.equal(observed.installerExitCode, 0);
        assert.deepEqual(observed.dataContract, artifact.dataContract, 'Installed contract differs from the tested artifact');
      }
      else assert(observed.sourceDatabase && artifact.dataContract.schemaVersion < observed.sourceDatabase.schemaVersion
        && textValue(observed.protectionCode), 'Compatibility rejection did not protect a newer actual ledger');
    }
    if (observed.sourceDatabase) {
      businessComparison(observed.businessComparison, source);
    }
  } else if (name === 'failed-upgrade-recovery') {
    assert.equal(value.producer.kind, 'windows-installer'); ledger(observed.sourceDatabase);
    assert(textValue(observed.failureCode) && observed.restoredLedgerSha256 === observed.sourceDatabase.sha256,
      'Failed upgrade recovery did not restore the actual original ledger');
  } else if (name === 'full-download') {
    for (const key of keys) {
      const artifact = artifacts.get(key); assert.equal(observed.downloadedSha512, artifact.sha512);
      assert.equal(observed.downloadedBytes, artifact.fileSize);
    }
  } else if (['d1-backup', 'backup-restore', 'actual-restore'].includes(name)) {
    backup(observed.backup);
    if (name !== 'd1-backup') restoreSemantics(observed, source);
    else assert(textValue(observed.databaseId), 'D1 backup must identify the actual database');
  } else if (name === 'migrations') {
    assert(Array.isArray(observed.beforeMigrations) && Array.isArray(observed.afterMigrations) && observed.afterMigrations.length
      && new Set(observed.afterMigrations).size === observed.afterMigrations.length
      && observed.beforeMigrations.every(id => observed.afterMigrations.includes(id)), 'Migration inventory is missing or regressed');
    assert.equal(observed.foreignKeyViolations, 0);
  } else if (name === 'signature-metadata') {
    assert(sha256(observed.payloadSha256) && observed.signatureVerified === true, 'Actual signed metadata was not verified');
    assert(keys.includes(artifactKey(observed.metadata)), 'Signed metadata refers to a different artifact');
  } else {
    requests(observed.requests, name === 'authorization');
    if (['legacy-client', 'v2-client'].includes(name)) assert.equal(observed.amountFormatVersion, name === 'legacy-client' ? 1 : 2);
  }
  return keys;
}
module.exports = { finite, sha256, integer, executionWindow, interval, duration, fixtureIdentity, feedback, uiTiming, uiFeedback,
  UI_TIMING_PROTOCOL, correctness, artifactKey, stageProof, boundaryProof, expectedAuthenticationRejection };
