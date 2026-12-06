'use strict';
// Independent sequence checks for the 100k/200k review. In-memory, no real ledger.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const commission = require('../src/store/customer-commission');
const { businessDate, businessPeriod, nextNaturalMonth } = require('../src/shared/customer-commission');

function makeDb() {
  const raw = new DatabaseSync(':memory:');
  const statement = sql => {
    const query = raw.prepare(sql);
    query.setAllowUnknownNamedParameters(true);
    return query;
  };
  const db = {
    run(sql, params = {}) { if (Object.keys(params).length) statement(sql).run(params); else raw.exec(sql); },
    exec(sql, params = {}) {
      const query = statement(sql), found = query.all(params), columns = query.columns().map(row => row.name);
      return found.length ? [{ columns, values: found.map(row => columns.map(column => row[column])) }] : [];
    },
    function: raw.function.bind(raw), aggregate: raw.aggregate.bind(raw), close: raw.close.bind(raw)
  };
  require('../src/store/money-sql').registerMoneySql(db, 'native');
  db.run(fs.readFileSync(path.join(__dirname, '../database/schema-v2.sql'), 'utf8'));
  db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2'),('commission_business_time_zone','UTC')");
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

const today = businessDate(new Date(), 'UTC');
const next = nextNaturalMonth(businessPeriod(new Date(), 'UTC'));
const later = nextNaturalMonth(nextNaturalMonth(next)) + '-01';
const early = next + '-01';
function rule(db, name, percent) {
  const saved = action(db, 'desktop-commission-rule-save', {
    name, type: 'order_tier', currencyCode: 'USD', businessTimeZone: 'UTC', basis: 'actual_payment',
    tierAlgorithm: 'volume', fulfillmentType: 'monthly', tiers: [{ minAmount: 0, maxAmount: null, ratePercent: percent }]
  });
  action(db, 'desktop-commission-rule-publish', { versionId: saved.versionId, effectiveFrom: today, reason: 'Independent schedule check' });
  return saved;
}
function assign(db, saved, details = {}) {
  return action(db, 'desktop-commission-assignment-save', {
    versionId: saved.versionId, scopeType: 'company', effectiveFrom: today, reason: 'Independent schedule check', ...details
  });
}

const results = [];
function outOfOrderGroups(reverse) {
  const { db, all } = makeDb();
  try {
    const company = rule(db, 'Company 1%', 1), grouped = rule(db, 'Early group 10%', 10);
    assign(db, company);
    const first = action(db, 'desktop-commission-group-save', { name: 'Early group' });
    const second = action(db, 'desktop-commission-group-save', { name: 'Later group with no override' });
    assign(db, grouped, { scopeType: 'group', groupId: first.groupId });
    const schedules = [{ groupId: first.groupId, effectiveFrom: early }, { groupId: second.groupId, effectiveFrom: later }];
    if (reverse) schedules.reverse();
    for (const schedule of schedules) action(db, 'desktop-commission-group-member-save', {
      ...schedule, customerId: 1, businessTimeZone: 'UTC', reason: 'Schedule a later group, then fill an earlier month'
    });
    const selected = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: later });
    const memberships = all('SELECT group_id,effective_from,effective_to FROM customer_commission_group_member WHERE customer_id=1 ORDER BY effective_from');
    return { insertionOrder: reverse ? 'later-then-earlier' : 'chronological', expectedVersionId: company.versionId,
      actualVersionId: selected.versionId, actualRule: selected.version.name, memberships };
  } finally { db.close(); }
}
function repeatedSameDayReplacement() {
  const { db, all } = makeDb();
  try {
    const company = rule(db, 'Company fallback', 1);
    assign(db, company);
    const versions = [rule(db, 'Customer first', 2), rule(db, 'Customer second', 3), rule(db, 'Customer third', 4)];
    let current;
    for (const saved of versions) current = assign(db, saved, { scopeType: 'customer', customerId: 1, replaceSameEffective: true });
    const beforeTermination = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: today });
    action(db, 'desktop-commission-assignment-end', { assignmentId: current.assignmentId, effectiveTo: today,
      businessTimeZone: 'UTC', reason: 'End current customer override and use the company rule' });
    const selected = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: today });
    return { expectedVersionId: company.versionId, beforeTerminationVersionId: beforeTermination.versionId,
      actualVersionId: selected.versionId, actualRule: selected.version.name,
      assignments: all("SELECT id,rule_version_id,effective_from,effective_to FROM commission_rule_assignment WHERE scope_type='customer' ORDER BY id") };
  } finally { db.close(); }
}

function legacyOverlapAndReadOnlySnapshots() {
  const { db, all } = makeDb();
  try {
    const company = rule(db, 'Company 1%', 1), oldGroup = rule(db, 'Historical group 10%', 10);
    assign(db, company);
    const first = action(db, 'desktop-commission-group-save', { name: 'Historical group' });
    const second = action(db, 'desktop-commission-group-save', { name: 'Latest group without a rule' });
    assign(db, oldGroup, { scopeType: 'group', groupId: first.groupId });
    for (const schedule of [{ groupId: first.groupId, effectiveFrom: early }, { groupId: second.groupId, effectiveFrom: later }]) {
      action(db, 'desktop-commission-group-member-save', { ...schedule, customerId: 1, businessTimeZone: 'UTC', reason: 'Historical fixture' });
    }
    // Exactly the persisted shape produced before the fix, with the latest
    // membership later removed. No repair of stored history is permitted.
    const ended = nextNaturalMonth(later.slice(0, 7)) + '-01';
    db.run('UPDATE customer_commission_group_member SET effective_to=NULL WHERE group_id=$id', { $id: first.groupId });
    db.run('UPDATE customer_commission_group_member SET effective_to=$end WHERE group_id=$id', { $id: second.groupId, $end: ended });
    const before = JSON.stringify(all('SELECT * FROM customer_commission_group_member ORDER BY id'));
    const frozenRule = commission.commissionRuleVersionFromDb(db, oldGroup.versionId);
    const frozenJson = JSON.stringify(frozenRule);
    const earlySelection = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: early });
    const lateSelection = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: later });
    const endedSelection = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: ended });
    const filters = at => ({ at, businessTimeZone: 'UTC', currencyCode: 'USD' });
    const lateCustomer = commission.queryCustomerCommissionList(db, 'commissionCustomers', { filters: filters(later) }).rows[0];
    const endedCustomer = commission.queryCustomerCommissionList(db, 'commissionCustomers', { filters: filters(ended) }).rows[0];
    const lateMembers = commission.queryCustomerCommissionList(db, 'commissionGroupMembers', { filters: { ...filters(later), mode: 'current' } }).rows;
    const endedMembers = commission.queryCustomerCommissionList(db, 'commissionGroupMembers', { filters: { ...filters(ended), mode: 'current' } }).rows;
    const groupCounts = commission.queryCustomerCommissionList(db, 'commissionGroups', { filters: filters(later) }).rows.map(row => [row.id, row.memberCount]);
    const after = JSON.stringify(all('SELECT * FROM customer_commission_group_member ORDER BY id'));
    return { earlyVersionId: earlySelection.versionId, lateVersionId: lateSelection.versionId,
      endedVersionId: endedSelection.versionId, expectedCompanyVersionId: company.versionId,
      lateGroupId: lateCustomer.currentGroupId, endedGroupId: endedCustomer.currentGroupId,
      lateMemberIds: lateMembers.map(row => row.groupId), endedMemberIds: endedMembers.map(row => row.groupId), groupCounts,
      storedRowsUnchanged: before === after, frozenRuleUnchanged: frozenJson === JSON.stringify(frozenRule),
      passed: earlySelection.versionId === oldGroup.versionId && lateSelection.versionId === company.versionId
        && endedSelection.versionId === company.versionId && lateCustomer.currentGroupId === second.groupId
        && endedCustomer.currentGroupId === null && lateMembers.length === 1 && lateMembers[0].groupId === second.groupId
        && endedMembers.length === 0 && groupCounts.find(row => row[0] === first.groupId)[1] === 0
        && groupCounts.find(row => row[0] === second.groupId)[1] === 1 && before === after && frozenJson === JSON.stringify(frozenRule) };
  } finally { db.close(); }
}

function mutationBoundaryChecks() {
  const { db, all } = makeDb();
  try {
    const first = action(db, 'desktop-commission-group-save', { name: 'First group' });
    const second = action(db, 'desktop-commission-group-save', { name: 'Second group' });
    action(db, 'desktop-commission-group-member-save', { groupId: first.groupId, customerId: 1,
      effectiveFrom: early, businessTimeZone: 'UTC', reason: 'Initial membership' });
    const baseline = JSON.stringify(all('SELECT * FROM customer_commission_group_member ORDER BY id'));
    let scopeCode, conflictCode, rollbackMessage;
    try { action(db, 'desktop-commission-group-member-save', { groupId: second.groupId, customerId: 1,
      effectiveFrom: later, businessTimeZone: 'UTC', scopeSalesReps: ['Not this rep'], reason: 'Outside trusted scope' }); }
    catch (error) { scopeCode = error.code; }
    try { action(db, 'desktop-commission-group-member-save', { groupId: second.groupId, customerId: 1,
      effectiveFrom: early, businessTimeZone: 'UTC', reason: 'Duplicate month' }); }
    catch (error) { conflictCode = error.code; }
    db.run("CREATE TRIGGER scale200k_abort_schedule_audit BEFORE INSERT ON audit_log WHEN NEW.action='客户佣金分组成员预约' BEGIN SELECT RAISE(ABORT,'scale200k injected audit failure'); END");
    try { action(db, 'desktop-commission-group-member-save', { groupId: second.groupId, customerId: 1,
      effectiveFrom: later, businessTimeZone: 'UTC', reason: 'Fail after interval update and child insertion' }); }
    catch (error) { rollbackMessage = error.message; }
    const unchanged = baseline === JSON.stringify(all('SELECT * FROM customer_commission_group_member ORDER BY id'));
    return { scopeCode, conflictCode, rollbackMessage, storedRowsUnchanged: unchanged,
      passed: scopeCode === 'COMMISSION_DATA_SCOPE_FORBIDDEN' && conflictCode === 'COMMISSION_ASSIGNMENT_CONFLICT'
        && /scale200k injected audit failure/.test(rollbackMessage) && unchanged };
  } finally { db.close(); }
}

function legacyOverlapMerge() {
  const { db, all } = makeDb();
  try {
    db.run("INSERT INTO customer(id,name,name_key,sales_rep,sales_rep_key,payload_json) VALUES(2,'Merge target','merge target','Review rep','review rep','{}')");
    const company = rule(db, 'Company fallback', 1), grouped = rule(db, 'Source group override', 10);
    assign(db, company);
    const first = action(db, 'desktop-commission-group-save', { name: 'Old source group' });
    const second = action(db, 'desktop-commission-group-save', { name: 'New source group without override' });
    assign(db, grouped, { scopeType: 'group', groupId: first.groupId });
    for (const schedule of [{ groupId: first.groupId, effectiveFrom: early }, { groupId: second.groupId, effectiveFrom: later }]) {
      action(db, 'desktop-commission-group-member-save', { ...schedule, customerId: 1, businessTimeZone: 'UTC', reason: 'Existing schedule before merge' });
    }
    db.run('UPDATE customer_commission_group_member SET effective_to=NULL WHERE group_id=$group', { $group: first.groupId });
    const beforeMerge = commission.resolveActiveRuleForCustomer(db, { customerId: 1, currencyCode: 'USD', at: later });
    action(db, 'desktop-commission-customer-merge', { sourceCustomerId: 1, targetCustomerId: 2,
      businessTimeZone: 'UTC', actorId: 1, reason: 'Keep future group schedules during merge' });
    const afterMerge = commission.resolveActiveRuleForCustomer(db, { customerId: 2, currencyCode: 'USD', at: later });
    return { expectedVersionId: company.versionId, beforeMergeVersionId: beforeMerge.versionId,
      afterMergeVersionId: afterMerge.versionId,
      targetMemberships: all('SELECT group_id,effective_from,effective_to FROM customer_commission_group_member WHERE customer_id=2 ORDER BY effective_from,id'),
      passed: beforeMerge.versionId === company.versionId && afterMerge.versionId === company.versionId };
  } finally { db.close(); }
}

try {
  const chronological = outOfOrderGroups(false), reversed = outOfOrderGroups(true);
  results.push({ id: 'FIN-SCHEDULE-ORDER', chronological, reversed,
    passed: chronological.actualVersionId === chronological.expectedVersionId && reversed.actualVersionId === reversed.expectedVersionId });
  const replacement = repeatedSameDayReplacement();
  results.push({ id: 'FIN-SCHEDULE-REPLACE', ...replacement, passed: replacement.actualVersionId === replacement.expectedVersionId });
  results.push({ id: 'FIN-SCHEDULE-LEGACY-READS', ...legacyOverlapAndReadOnlySnapshots() });
  results.push({ id: 'FIN-SCHEDULE-BOUNDARIES', ...mutationBoundaryChecks() });
  results.push({ id: 'FIN-SCHEDULE-LEGACY-MERGE', ...legacyOverlapMerge() });
} catch (error) {
  results.push({ id: 'HARNESS', passed: false, error: { code: error.code, message: error.message, stack: error.stack } });
}
const hashes = Object.fromEntries(['scripts/scale200k-commission-schedule-test.js', 'src/store/customer-commission.js',
  'src/shared/customer-commission.js', 'src/store/money-sql.js', 'database/schema-v2.sql'].map(file =>
  [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
const dir = require('./test-evidence-path').validationPath('reviews');
fs.mkdirSync(dir, { recursive: true });
const output = path.join(dir, 'commission-schedule-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
fs.writeFileSync(output, JSON.stringify({ createdAt: new Date().toISOString(), runtime: process.version,
  engine: 'node:sqlite (memory only)', today, early, later, hashes, results }, null, 2) + '\n');
console.log(JSON.stringify({ output, results }, null, 2));
assert(results.every(result => result.passed), 'Commission schedule invariants failed; see evidence JSON');
