'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createAiBusinessQueryService } = require('../src/ai-business-query');
const { uniqueTestDir } = require('./test-paths');
const root = uniqueTestDir('ai-reminder-stage-delivery'); fs.mkdirSync(root, { recursive: true });
const source = path.join(__dirname, '../src/ai-business-query.js');
const evidence = { startedAt: new Date().toISOString(), sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
  kind: 'author-production-service-controlled-writer-boundaries', observations: [] };
const foreign = ['other-run-1','other-run-2','other-run-3'];
const active = new Set(foreign), calls = [], attempts = new Map();
let mode = 'success', valid = true;
const error = (code, outcome) => Object.assign(new Error(code), { code, outcome });
const service = createAiBusinessQueryService({
  readSourceSnapshot: async () => ({ generation: 'stage-delivery-ledger', sourceRevision: 7 }),
  assertCurrent: () => { if (!valid) throw error('SESSION_EXPIRED', 'not-committed'); },
  queryList: async options => ({ rows: [], total: 0, page: options.page, pageSize: options.pageSize, pageCount: 1 }),
  queryStats: async options => ({ rows: [], total: 0, page: options.page, pageSize: options.pageSize, pageCount: 1 }),
  mutateStore: async (action, payload) => {
    assert(['reminder-run-stage','reminder-run-complete','reminder-run-cancel'].includes(action));
    assert.match(payload.runId, /^[a-f0-9-]{36}$/i);
    calls.push({ action, runId: payload.runId });
    if (action === 'reminder-run-cancel') {
      // Mirrors the existing private main-process cleanup path, which can
      // release this service-generated id after its originating session ends.
      active.delete(payload.runId); return { cancelled: true };
    }
    if (!valid) throw error('SESSION_EXPIRED', 'not-committed');
    if (action === 'reminder-run-complete') { assert(active.delete(payload.runId)); return { completed: true, freshRows: [] }; }
    const attempt = (attempts.get(payload.runId) || 0) + 1; attempts.set(payload.runId, attempt);
    if (mode === 'not-committed' && attempt === 1) throw error('STAGE_ROLLED_BACK', 'not-committed');
    if (!active.has(payload.runId)) { assert(active.size < 4, 'An orphaned prior run must not consume the last evaluation slot'); active.add(payload.runId); }
    if (mode === 'committed-session-revoked' && attempt === 1) { valid = false; throw error('SESSION_EXPIRED', 'committed'); }
    if (mode === 'later-stage-failed' && attempt === 2) throw error('LATER_STAGE_FAILED', 'not-committed');
    return { staged: true };
  }
});
(async () => {
  try {
    for (const [nextMode, code] of [['not-committed','STAGE_ROLLED_BACK'],['later-stage-failed','LATER_STAGE_FAILED'],
      ...Array.from({ length: 4 }, () => ['committed-session-revoked','SESSION_EXPIRED'])]) {
      mode = nextMode; valid = true; const first = calls.length;
      await assert.rejects(service.runReminders(), { code });
      const runCalls = calls.slice(first), runId = runCalls[0].runId;
      assert(runCalls.some(call => call.action === 'reminder-run-cancel' && call.runId === runId));
      assert.deepEqual([...active], foreign, 'Cleanup must release only its generated run id and preserve other assessments');
      evidence.observations.push({ mode, runCalls, activeRuns: [...active] });
    }
    mode = 'success'; valid = true; const first = calls.length;
    const result = await service.runReminders();
    assert.equal(result.complete, true); assert.equal(result.completed, true);
    const runCalls = calls.slice(first);
    assert(runCalls.some(call => call.action === 'reminder-run-complete'));
    assert(!runCalls.some(call => call.action === 'reminder-run-cancel'));
    assert.deepEqual([...active], foreign);
    evidence.observations.push({ mode, runCalls, activeRuns: [...active] }); evidence.passed = true;
    console.log('AI_REMINDER_STAGE_DELIVERY_TEST_PASS');
  } catch (error) { evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; throw error; }
  finally { evidence.completedAt = new Date().toISOString(); fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(root, 'evidence.json')); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
