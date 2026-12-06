'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const engine = process.argv.find(value => value.startsWith('--engine='))?.slice(9) || 'builtin';
assert(['builtin', 'native', 'sqljs'].includes(engine), 'Unsupported test engine');
if (engine === 'native' && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),
    [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
let SQL;
const commission = require('../src/store/customer-commission');
const { businessDate, businessPeriod, nextNaturalMonth } = require('../src/shared/customer-commission');

const today = businessDate(new Date(), 'UTC');
const early = nextNaturalMonth(businessPeriod(new Date(), 'UTC')) + '-01';
const later = nextNaturalMonth(nextNaturalMonth(early.slice(0, 7))) + '-01';
const ended = nextNaturalMonth(later.slice(0, 7)) + '-01';

function makeDb(format = 2) {
  const raw = engine === 'sqljs' ? new SQL.Database()
    : engine === 'native' ? new (require('../vendor/native-sqlite/node_modules/better-sqlite3'))(':memory:')
      : new DatabaseSync(':memory:');
  const statement = sql => {
    if (engine === 'sqljs') return {
      all(params = {}) { const query = raw.prepare(sql); try { query.bind(params); const result = []; while (query.step()) result.push(query.getAsObject()); return result; } finally { query.free(); } },
      columns() { const query = raw.prepare(sql); try { return query.getColumnNames().map(name => ({ name })); } finally { query.free(); } }
    };
    const query = raw.prepare(sql);
    if (engine === 'native') {
      const bind = params => Object.fromEntries(Object.entries(params).map(([key, value]) => [key.replace(/^[$:@]/, ''), value]));
      return { run: (params = {}) => query.run(bind(params)), all: (params = {}) => query.all(bind(params)), columns: () => query.columns() };
    }
    query.setAllowUnknownNamedParameters?.(true);
    return query;
  };
  const db = {
    run(sql, params = {}) { if (engine === 'sqljs') { if (Object.keys(params).length) raw.run(sql, params); else raw.run(sql); } else if (Object.keys(params).length) statement(sql).run(params); else raw.exec(sql); },
    exec(sql, params = {}) {
      const query = statement(sql), found = query.all(params), columns = query.columns().map(row => row.name);
      return found.length ? [{ columns, values: found.map(row => columns.map(column => row[column])) }] : [];
    },
    ...(engine === 'sqljs' ? { create_function: raw.create_function.bind(raw), create_aggregate: raw.create_aggregate.bind(raw) }
      : { function: raw.function.bind(raw), aggregate: raw.aggregate.bind(raw) }), close: raw.close.bind(raw)
  };
  require('../src/store/money-sql').registerMoneySql(db, engine === 'sqljs' ? 'sqljs' : 'native');
  db.run(fs.readFileSync(path.join(__dirname, format === 2 ? '../database/schema-v2.sql' : '../database/schema.sql'), 'utf8'));
  db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version',$format),('commission_business_time_zone','UTC')", { $format: String(format) });
  db.run("INSERT INTO system_config(code,value,payload_json) VALUES('currency_code','USD','{}')");
  db.run("INSERT INTO customer(id,name,name_key,sales_rep,sales_rep_key,payload_json) VALUES(1,'Schedule buyer','schedule buyer','Review rep','review rep','{}')");
  return { db, all: (sql, params = {}) => statement(sql).all(params) };
}

function action(db, name, payload) {
  db.run('BEGIN IMMEDIATE');
  try {
    const result = commission.mutateCustomerCommission(db, name, { actorUsername: 'review', ...payload });
    db.run('COMMIT');
    return result;
  } catch (error) { db.run('ROLLBACK'); throw error; }
}
function rule(db, name, percent, currencyCode = 'USD') {
  const saved = action(db, 'desktop-commission-rule-save', {
    name, type: 'order_tier', currencyCode, businessTimeZone: 'UTC', basis: 'actual_payment',
    tierAlgorithm: 'volume', fulfillmentType: 'monthly', tiers: [{ minAmount: 0, maxAmount: null, ratePercent: percent }]
  });
  action(db, 'desktop-commission-rule-publish', { versionId: saved.versionId, effectiveFrom: today, reason: 'Assignment regression' });
  return saved;
}
function assign(db, saved, details = {}) {
  return action(db, 'desktop-commission-assignment-save', {
    versionId: saved.versionId, scopeType: 'company', effectiveFrom: today, reason: 'Assignment regression', ...details
  });
}
function select(db, customerId, at, currencyCode = 'USD') {
  return commission.resolveActiveRuleForCustomer(db, { customerId, at, currencyCode })?.versionId ?? null;
}
function list(db, module, at, filters = {}) {
  return commission.queryCustomerCommissionList(db, module, { page: 1, pageSize: 100, filters: { at, businessTimeZone: 'UTC', ...filters } });
}
function addCustomer(db, id, name, salesRep = 'Review rep') {
  db.run('INSERT INTO customer(id,name,name_key,sales_rep,sales_rep_key,payload_json) VALUES($id,$name,$name,$rep,$rep,\'{}\')', { $id: id, $name: name, $rep: salesRep });
}

function scheduledRules(scopeType, reverse, format = 2) {
  const { db, all } = makeDb(format);
  try {
    const fallback = rule(db, 'Company fallback', 1), first = rule(db, 'Earlier override', 10), last = rule(db, 'Later override', 20);
    assign(db, fallback);
    const details = { scopeType };
    if (scopeType === 'customer') details.customerId = 1;
    if (scopeType === 'group') {
      details.groupId = action(db, 'desktop-commission-group-save', { name: 'Scheduled group' }).groupId;
      action(db, 'desktop-commission-group-member-save', { groupId: details.groupId, customerId: 1, effectiveFrom: early, businessTimeZone: 'UTC', reason: 'Join scheduled group' });
    }
    const appointments = [{ saved: first, from: early }, { saved: last, from: later }];
    if (reverse) appointments.reverse();
    const assigned = new Map();
    for (const appointment of appointments) assigned.set(appointment.saved.versionId,
      assign(db, appointment.saved, { ...details, effectiveFrom: appointment.from }));
    const storedEarly = all('SELECT effective_to FROM commission_rule_assignment WHERE id=$id', { $id: assigned.get(first.versionId).assignmentId })[0];
    assert.equal(storedEarly.effective_to, later, 'A new earlier appointment must end at the already scheduled later appointment');
    assert.equal(select(db, 1, early), first.versionId);
    assert.equal(select(db, 1, later), last.versionId);
    if (scopeType !== 'company') {
      action(db, 'desktop-commission-assignment-end', { assignmentId: assigned.get(last.versionId).assignmentId, effectiveTo: ended, businessTimeZone: 'UTC', reason: 'Use fallback after the override ends' });
      assert.equal(select(db, 1, ended), fallback.versionId, 'Ending the later appointment must not revive an older override');
    }
    return { scopeType, insertion: reverse ? 'later-first' : 'chronological', format };
  } finally { db.close(); }
}

function legacyScheduleReadsAndMerge() {
  const { db, all } = makeDb();
  try {
    addCustomer(db, 2, 'Merge target');
    const fallback = rule(db, 'Company fallback', 1), first = rule(db, 'Legacy early override', 10), last = rule(db, 'Legacy later override', 20);
    assign(db, fallback);
    const firstAssignment = assign(db, first, { scopeType: 'customer', customerId: 1, effectiveFrom: early });
    const lastAssignment = assign(db, last, { scopeType: 'customer', customerId: 1, effectiveFrom: later });
    action(db, 'desktop-commission-assignment-end', { assignmentId: lastAssignment.assignmentId, effectiveTo: ended, businessTimeZone: 'UTC', reason: 'End later override' });
    db.run('UPDATE commission_rule_assignment SET effective_to=NULL WHERE id=$id', { $id: firstAssignment.assignmentId });
    const savedRows = JSON.stringify(all('SELECT * FROM commission_rule_assignment ORDER BY id'));
    const savedVersions = JSON.stringify(all('SELECT * FROM commission_rule_version ORDER BY id'));
    assert.equal(select(db, 1, early), first.versionId);
    assert.equal(select(db, 1, later), last.versionId);
    assert.equal(select(db, 1, ended), fallback.versionId, 'Legacy overlapping intervals must resolve to the declared fallback');
    const active = list(db, 'commissionAssignments', ended, { status: 'active' });
    assert.equal(active.total, 1);
    assert.equal(active.rows[0].scopeType, 'company');
    assert.equal(active.summary.activeCount, 1);
    assert.equal(active.summary.historyCount, 2);
    const history = list(db, 'commissionAssignments', ended, { status: 'history' });
    assert.equal(history.rows.find(row => row.id === firstAssignment.assignmentId).effectiveTo, later);
    const versions = list(db, 'commissionRuleVersions', ended, { ruleId: first.ruleId });
    assert.equal(versions.rows[0].currentAssignmentCount, 0);
    assert.equal(JSON.stringify(all('SELECT * FROM commission_rule_assignment ORDER BY id')), savedRows, 'Schedule reads must not modify historical assignments');
    assert.equal(JSON.stringify(all('SELECT * FROM commission_rule_version ORDER BY id')), savedVersions);
    action(db, 'desktop-commission-customer-merge', { sourceCustomerId: 1, targetCustomerId: 2, actorId: 1, businessTimeZone: 'UTC', reason: 'Preserve effective source schedule' });
    assert.equal(select(db, 2, early), first.versionId);
    assert.equal(select(db, 2, later), last.versionId, 'Customer merge must retain the later appointment');
    assert.equal(select(db, 2, ended), fallback.versionId);
    assert.equal(JSON.stringify(all('SELECT * FROM commission_rule_version ORDER BY id')), savedVersions, 'Merge must preserve rule snapshots');
    return { target: all("SELECT rule_version_id,effective_from,effective_to FROM commission_rule_assignment WHERE customer_id=2 ORDER BY effective_from,id") };
  } finally { db.close(); }
}

function mergeTargetIntervals() {
  const { db, all } = makeDb();
  try {
    addCustomer(db, 2, 'Target with existing rules');
    const source = rule(db, 'Source override', 5), first = rule(db, 'Target early override', 10), last = rule(db, 'Target later override', 20);
    assign(db, source, { scopeType: 'customer', customerId: 1 });
    const firstAssignment = assign(db, first, { scopeType: 'customer', customerId: 2, effectiveFrom: early });
    const lastAssignment = assign(db, last, { scopeType: 'customer', customerId: 2, effectiveFrom: later });
    action(db, 'desktop-commission-assignment-end', { assignmentId: lastAssignment.assignmentId, effectiveTo: ended, businessTimeZone: 'UTC', reason: 'Target override expires' });
    db.run('UPDATE commission_rule_assignment SET effective_to=NULL WHERE id=$id', { $id: firstAssignment.assignmentId });
    action(db, 'desktop-commission-customer-merge', { sourceCustomerId: 1, targetCustomerId: 2, actorId: 1, businessTimeZone: 'UTC', reason: 'Keep target precedence and fill genuine gaps' });
    assert.equal(select(db, 2, today), source.versionId);
    assert.equal(select(db, 2, early), first.versionId);
    assert.equal(select(db, 2, later), last.versionId);
    assert.equal(select(db, 2, ended), source.versionId, 'An obsolete open target interval must not suppress the source rule after the target override expires');
    return { target: all("SELECT rule_version_id,effective_from,effective_to FROM commission_rule_assignment WHERE customer_id=2 ORDER BY effective_from,id") };
  } finally { db.close(); }
}

function currencyIsolation() {
  const { db, all } = makeDb();
  try {
    addCustomer(db, 2, 'Currency merge target');
    const usd = rule(db, 'USD override', 5), ngn = rule(db, 'NGN override', 10, 'NGN');
    const ngnAssignment = assign(db, ngn, { scopeType: 'customer', customerId: 1, effectiveFrom: later });
    const usdAssignment = assign(db, usd, { scopeType: 'customer', customerId: 1, effectiveFrom: early });
    assert.equal(all('SELECT effective_to FROM commission_rule_assignment WHERE id=$id', { $id: usdAssignment.assignmentId })[0].effective_to, null);
    for (const customerId of [1, 2]) {
      if (customerId === 2) action(db, 'desktop-commission-customer-merge', { sourceCustomerId: 1, targetCustomerId: 2, actorId: 1, businessTimeZone: 'UTC', reason: 'Keep independent currency schedules' });
      assert.equal(select(db, customerId, later, 'USD'), usd.versionId);
      assert.equal(select(db, customerId, later, 'NGN'), ngn.versionId);
    }
    return { usdAssignmentId: usdAssignment.assignmentId, ngnAssignmentId: ngnAssignment.assignmentId };
  } finally { db.close(); }
}

function trustedReadScope() {
  const { db } = makeDb();
  try {
    addCustomer(db, 2, 'Outside buyer', 'Other rep');
    addCustomer(db, 3, 'Another authorized buyer');
    const company = rule(db, 'Company rule', 1), groupRule = rule(db, 'Group rule', 2), personal = rule(db, 'Personal rule', 3);
    assign(db, company);
    const groupId = action(db, 'desktop-commission-group-save', { name: 'Shared group metadata' }).groupId;
    assign(db, groupRule, { scopeType: 'group', groupId });
    for (const customerId of [1, 2]) {
      assign(db, personal, { scopeType: 'customer', customerId, effectiveFrom: early });
      action(db, 'desktop-commission-group-member-save', { customerId, groupId, effectiveFrom: early, businessTimeZone: 'UTC', reason: 'Membership count scope' });
    }
    const filters = { __scopeSalesReps: [' REVIEW REP ', 'Review rep'] };
    const scoped = list(db, 'commissionAssignments', early, filters);
    assert.deepEqual(scoped.rows.filter(row => row.scopeType === 'customer').map(row => row.customerId), [1]);
    assert.equal(scoped.total, 3);
    assert.equal(scoped.summary.activeCount, 3);
    assert.equal(scoped.rows.find(row => row.scopeType === 'company').affectedCustomerCount, 2);
    assert.equal(scoped.rows.find(row => row.scopeType === 'group').affectedCustomerCount, 1);
    assert.equal(list(db, 'commissionAssignments', early).total, 4);
    assert.equal(list(db, 'commissionAssignments', early, { ...filters, customerId: 2 }).total, 0);
    assert.equal(list(db, 'commissionAssignments', early, { ...filters, search: 'Outside buyer' }).total, 0);
    assert.equal(list(db, 'commissionGroups', today, filters).rows[0].pendingJoinCount, 1);
    assert.equal(list(db, 'commissionGroups', early, filters).rows[0].memberCount, 1);
    const version = list(db, 'commissionRuleVersions', early, { ...filters, ruleId: personal.ruleId }).rows[0];
    assert.equal(version.assignmentCount, 1);
    assert.equal(version.currentAssignmentCount, 1);
    for (const scope of [[], 'Review rep']) {
      const denied = list(db, 'commissionAssignments', early, { __scopeSalesReps: scope });
      assert.equal(denied.total, 2, 'Shared configuration metadata remains available');
      assert(denied.rows.every(row => row.scopeType !== 'customer' && row.affectedCustomerCount === 0));
      assert.equal(denied.summary.activeCount, 2);
      assert.equal(list(db, 'commissionGroups', early, { __scopeSalesReps: scope }).rows[0].memberCount, 0);
    }
    return { scopedTotal: scoped.total, scopedActiveCount: scoped.summary.activeCount };
  } finally { db.close(); }
}

function rollbackAssignment() {
  const { db, all } = makeDb();
  try {
    const first = rule(db, 'Earlier assignment', 1), last = rule(db, 'Later assignment', 2);
    assign(db, last, { scopeType: 'customer', customerId: 1, effectiveFrom: later });
    const baseline = JSON.stringify(all('SELECT * FROM commission_rule_assignment ORDER BY id'));
    db.run("CREATE TRIGGER assignment_audit_fault BEFORE INSERT ON audit_log WHEN NEW.action='客户佣金规则分配' BEGIN SELECT RAISE(ABORT,'assignment audit fault'); END");
    assert.throws(() => assign(db, first, { scopeType: 'customer', customerId: 1, effectiveFrom: early }), /assignment audit fault/);
    assert.equal(JSON.stringify(all('SELECT * FROM commission_rule_assignment ORDER BY id')), baseline);
    return { assignmentRowsUnchanged: true };
  } finally { db.close(); }
}

function cancelFutureAssignment(legacyOverlap) {
  const { db, all } = makeDb();
  try {
    const fallback = rule(db, 'Cancellation fallback', 1), first = rule(db, 'Earlier appointment', 2), last = rule(db, 'Cancelled appointment', 3);
    assign(db, fallback);
    const a = assign(db, first, { scopeType: 'customer', customerId: 1, effectiveFrom: early });
    const b = assign(db, last, { scopeType: 'customer', customerId: 1, effectiveFrom: later });
    if (legacyOverlap) db.run('UPDATE commission_rule_assignment SET effective_to=NULL WHERE id=$id', { $id: a.assignmentId });
    const cancelled = action(db, 'desktop-commission-assignment-end', { assignmentId: b.assignmentId, effectiveTo: today, businessTimeZone: 'UTC', reason: 'Cancel before its future start' });
    assert.equal(cancelled.canceledBeforeStart, true);
    assert.equal(cancelled.effectiveTo, later);
    assert.equal(select(db, 1, early), first.versionId);
    assert.equal(select(db, 1, later), fallback.versionId, 'Cancelling a future appointment must not revive its predecessor after that boundary');
    assert.equal(list(db, 'commissionAssignments', today, { status: 'pending', scopeType: 'customer' }).total, 1);
    assert.equal(all('SELECT effective_from,effective_to FROM commission_rule_assignment WHERE id=$id', { $id: b.assignmentId })[0].effective_to, later);
    return { legacyOverlap, cancelledBeforeStart: true };
  } finally { db.close(); }
}

function replaceSameDayRepeatedly() {
  const { db, all } = makeDb();
  try {
    const fallback = rule(db, 'Same-day fallback', 1);
    assign(db, fallback);
    let last;
    for (let index = 0; index < 3; index++) {
      const saved = rule(db, 'Same-day replacement ' + index, index + 2);
      last = assign(db, saved, { scopeType: 'customer', customerId: 1, effectiveFrom: early, replaceSameEffective: true });
      assert.equal(select(db, 1, early), saved.versionId);
      assert.equal(all("SELECT COUNT(*) count FROM commission_rule_assignment WHERE scope_type='customer' AND (effective_to IS NULL OR effective_to>effective_from)")[0].count, 1);
    }
    action(db, 'desktop-commission-assignment-end', { assignmentId: last.assignmentId, effectiveTo: today, businessTimeZone: 'UTC', reason: 'Cancel the latest replacement' });
    assert.equal(select(db, 1, early), fallback.versionId);
    assert.equal(list(db, 'commissionAssignments', early, { status: 'active', scopeType: 'customer' }).total, 0);
    return { replacements: 3, endedUsesFallback: true };
  } finally { db.close(); }
}

function resolveQueryPlan() {
  const { db, all } = makeDb();
  try {
    const version = rule(db, 'Planned personal rule', 2);
    assign(db, version, { scopeType: 'customer', customerId: 1 });
    const execute = db.exec, plans = [];
    db.exec = (sql, params) => {
      if (sql.includes('a.id AS assignment_id')) plans.push(all('EXPLAIN QUERY PLAN ' + sql, params));
      return execute(sql, params);
    };
    assert.equal(select(db, 1, today), version.versionId);
    db.exec = execute;
    const samples = [];
    for (let index = 0; index < 30; index++) {
      const start = performance.now();
      assert.equal(select(db, 1, today), version.versionId);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return { plans, warmSamples: samples.length, medianMs: samples[15], p95Ms: samples[28],
      limitation: 'Single-customer in-memory query-plan diagnostic; no scale or GUI performance acceptance.' };
  } finally { db.close(); }
}

function runTests(metadata = {}) {
  const cases = [];
  for (const scope of ['company', 'group', 'customer']) {
    for (const reverse of [false, true]) cases.push([`${scope}-${reverse ? 'later-first' : 'chronological'}`, () => scheduledRules(scope, reverse)]);
  }
  cases.push(['legacy-format-later-first', () => scheduledRules('customer', true, 1)],
    ['legacy-overlap-reads-and-source-merge', legacyScheduleReadsAndMerge], ['legacy-target-merge-precedence', mergeTargetIntervals],
    ['currency-isolation', currencyIsolation], ['trusted-read-scope-and-counts', trustedReadScope], ['audit-rollback', rollbackAssignment],
    ['future-cancellation', () => cancelFutureAssignment(false)], ['legacy-future-cancellation', () => cancelFutureAssignment(true)],
    ['same-day-repeated-replacement', replaceSameDayRepeatedly], ['resolve-query-plan-diagnostic', resolveQueryPlan]);
  const startedAt = new Date().toISOString(), results = [];
  for (const [id, run] of cases) {
    try { results.push({ id, passed: true, evidence: run() }); }
    catch (error) { results.push({ id, passed: false, error: { code: error.code, message: error.message, stack: error.stack } }); }
  }
  const hashes = Object.fromEntries(['src/store/customer-commission.js', 'src/shared/customer-commission.js', 'src/store/money-sql.js', 'database/schema-v2.sql', 'database/schema.sql']
    .map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
  const evidence = { kind: 'small-in-memory-rule-assignment-regression', startedAt, completedAt: new Date().toISOString(),
    runtime: process.version, engine: (engine === 'builtin' ? 'node:sqlite' : engine === 'native' ? 'better-sqlite3' : 'sqljs') + ' memory only', today, early, later, ended, hashes,
    limitations: ['Direct production module exports; no worker, authenticated IPC, GUI or scale acceptance.'], ...metadata, results };
  const directory = require('./test-evidence-path').validationPath('reviews');
  fs.mkdirSync(directory, { recursive: true });
  const output = path.join(directory, 'commission-assignment-' + Date.now().toString(36) + '.json');
  fs.writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n');
  return { output, ...evidence };
}

module.exports = { runTests };
if (require.main === module) {
  const run = () => {
    const report = runTests();
    console.log(JSON.stringify({ output: report.output, engine: report.engine, results: report.results }, null, 2));
    assert(report.results.every(result => result.passed), 'Rule assignment regression failed; see evidence JSON');
  };
  if (engine === 'sqljs') require('../vendor/sqljs/node_modules/sql.js')().then(value => { SQL = value; run(); })
    .catch(error => { console.error(error.stack); process.exitCode = 1; });
  else run();
}
