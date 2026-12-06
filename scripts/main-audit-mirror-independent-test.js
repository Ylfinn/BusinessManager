'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const crypto = require('node:crypto'), assert = require('node:assert/strict');
const cache = require('../src/runtime-state-cache');
const deltaHelpers = require('../src/mutation-delta');
const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };
const sourcePath = path.resolve(option('--source') || path.join(__dirname, '../src/main.js'));
const sourceBytes = fs.readFileSync(sourcePath), source = sourceBytes.toString('utf8');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const report = { kind: 'main-audit-mirror-independent-regression', sourcePath, sourceSha256: hash(sourceBytes),
  helperSha256: hash(fs.readFileSync(path.join(__dirname, '../src/runtime-state-cache.js'))),
  deltaHelperSha256: hash(fs.readFileSync(path.join(__dirname, '../src/mutation-delta.js'))),
  guiOpened: false, databaseOpened: false, checks: [] };
const context = { currentState: null, currentRevision: 7, runtimeStateCache: cache, runtimeMutationDeltaStates: new WeakMap(),
  activeMutationAuditLogBeforeIds: null, createMutationDelta: deltaHelpers.createMutationDelta,
  clone: value => JSON.parse(JSON.stringify(value)) };
vm.createContext(context);
for (const expression of [/const BOOTSTRAP_STATE_ARRAYS = [^\n]+/, /const REQUIRED_STATE_ARRAYS = \[[^]*?\];/, /const BACKUP_OPTIONAL_ARRAYS = [^\n]+/]) {
  const match = source.match(expression); assert(match, 'Missing actual main state-array declaration'); vm.runInContext(match[0], context);
}
for (const name of ['stateRowIdentity','rememberRuntimeMutationRows','boundStateRows','mergeStateRows','applyDatabaseMutationState','bootstrapStateWithRevision','mutationDelta','mergeSecurityAuditRow']) {
  const match = source.match(new RegExp('function ' + name + '\\([^]*?\\n\\}'));
  assert(match, 'Missing actual main helper ' + name); vm.runInContext(match[0], context, { filename: sourcePath + ':' + name });
}
const emptyState = () => ({ __runtimeOnly: true, __counts: { auditLog: 200000, orders: 200000 }, settings: { ledgerGeneration: 'offline-audit-ledger' },
  orders: [{ id: 1, orderNo: 'AUDIT-OFFLINE-1', customer: 'Offline customer', items: [] }], customers: [], goods: [], auditLog: [] });
const audit = id => ({ id, action: 'order-payment', summary: 'Recorded zero collection ' + id, detail: { note: 'x'.repeat(8000) + id } });
const failures = [];
function check(name, action) {
  try { const detail = action(); report.checks.push({ name, passed: true, detail }); }
  catch (error) { report.checks.push({ name, passed: false, error: error.message }); failures.push(name + ': ' + error.message); }
}
function assertBounded(rows) {
  assert(rows.length <= cache.MAX_ROWS, 'Audit mirror exceeded row limit: ' + rows.length);
  const bytes = cache.estimateBytes(rows);
  assert(bytes <= cache.MAX_BYTES, 'Audit mirror exceeded byte limit: ' + bytes);
  return { rows: rows.length, estimatedBytes: bytes };
}
check('Repeated committed payment-shaped results stay bounded and each immediate audit delta is complete', () => {
  context.currentState = emptyState();
  for (let id = 1; id <= 700; id++) {
    const result = { orderNo: 'AUDIT-OFFLINE-1', order: context.currentState.orders[0], customers: [], auditRows: [audit(id)], auditLogIds: [id] };
    context.activeMutationAuditLogBeforeIds = deltaHelpers.auditLogIdSet(context.currentState.auditLog);
    context.applyDatabaseMutationState('order-payment', result);
    const delta = context.mutationDelta('order-payment', result);
    assert.equal(delta.auditLog.prepend.length, 1);
    assert.equal(delta.auditLog.prepend[0].id, id);
    assert.equal(context.runtimeMutationDeltaStates.has(result), false, 'Immediate delta source must be released');
  }
  const detail = assertBounded(context.currentState.auditLog);
  const bootstrap = context.bootstrapStateWithRevision();
  assertBounded(bootstrap.auditLog);
  assert.equal(bootstrap.counts.auditLog, 200000, 'Cache size must not replace authoritative SQL count');
  assert.equal(bootstrap.counts.orders, 200000);
  return { ...detail, authoritativeAuditCount: bootstrap.counts.auditLog };
});
for (const mode of ['payment','patch-array','patch-upsert','patch-append']) check('Oversized immediate audit batch is complete: ' + mode, () => {
  context.currentState = emptyState();
  const rows = Array.from({ length: 400 }, (_, index) => audit(1000 + index));
  const original = hash(Buffer.from(JSON.stringify(rows)));
  const result = { orderNo: 'AUDIT-OFFLINE-1', order: context.currentState.orders[0], customers: [], auditLogIds: rows.map(row => row.id) };
  if (mode === 'payment') result.auditRows = rows;
  else result.__statePatch = { [mode === 'patch-array' ? 'arrays' : mode === 'patch-upsert' ? 'upsert' : 'appendOnly']: { auditLog: rows } };
  context.activeMutationAuditLogBeforeIds = new Set();
  context.applyDatabaseMutationState('order-payment', result);
  const detail = assertBounded(context.currentState.auditLog);
  const delta = context.mutationDelta('order-payment', result);
  assert.equal(delta.auditLog.prepend.length, 400, 'Eviction must not truncate the committed batch reply');
  assert.deepEqual(new Set(delta.auditLog.prepend.map(row => row.id)), new Set(rows.map(row => row.id)));
  assert(delta.auditLog.prepend.every(row => row.detail.note.length >= 8004), 'Audit detail must stay complete in immediate reply');
  assert.equal(hash(Buffer.from(JSON.stringify(rows))), original, 'Bounding must not mutate authoritative result rows');
  assert.equal(context.runtimeMutationDeltaStates.has(result), false);
  return { ...detail, completeImmediateDeltaRows: delta.auditLog.prepend.length };
});
check('Security denial/recovery audit rows use bounded merge and preserve update identity', () => {
  context.currentState = emptyState();
  for (let id = 1; id <= 400; id++) context.mergeSecurityAuditRow({ ...audit(id), action: 'authorization-change-denied' });
  const retained = context.currentState.auditLog[0], changed = { ...retained, summary: 'Updated security audit' };
  context.mergeSecurityAuditRow(changed);
  assert.equal(context.currentState.auditLog.filter(row => row.id === retained.id).length, 1);
  assert.equal(context.currentState.auditLog.find(row => row.id === retained.id).summary, changed.summary);
  return assertBounded(context.currentState.auditLog);
});
check('A full compatibility/import state retains every audit row', () => {
  context.currentState = { ...emptyState(), __runtimeOnly: false };
  const rows = Array.from({ length: 400 }, (_, index) => audit(index + 1));
  context.mergeStateRows('auditLog', rows, { prependNew: true });
  assert.equal(context.currentState.auditLog.length, 400);
  assert.equal(context.currentState.auditLog[0].detail.note.length, rows.at(-1).detail.note.length);
  return { rows: context.currentState.auditLog.length, compatibilityStatePreserved: true };
});
report.passed = failures.length === 0;
report.completedAt = new Date().toISOString();
if (option('--report')) fs.writeFileSync(path.resolve(option('--report')), JSON.stringify(report, null, 2) + '\n');
console.log(report.passed ? 'MAIN_AUDIT_MIRROR_INDEPENDENT_PASS' : 'MAIN_AUDIT_MIRROR_INDEPENDENT_FAIL', report.sourceSha256, report.checks.length);
for (const failure of failures) console.error(failure);
if (failures.length) process.exitCode = 1;
