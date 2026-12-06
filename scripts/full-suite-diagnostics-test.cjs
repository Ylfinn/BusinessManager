'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { removeDir } = require('./test-paths');
const file = path.join(__dirname, 'run-all-tests.js');
const original = fs.readFileSync(file, 'utf8');
const start = original.indexOf('const steps = [');
const end = original.indexOf('\nfunction stopProcessTree(', start);
assert(start >= 0 && end > start);
const source = original.slice(0, start) + 'const steps = [["first", ["first.cjs"], 2000], ["second", ["second.cjs"], 2000], ["third", ["third.cjs"], 2000]];\n' + original.slice(end);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-suite-diagnostics-'));
const realRequire = createRequire(file);
async function probe(name, options = {}) {
  const calls = [], logs = [], errors = [], stageIds = [];
  const reportFile = path.join(root, name + '.json');
  let settle, snapshotCount = 0;
  const completed = new Promise(resolve => { settle = resolve; });
  const processFixture = {
    argv: ['node', file, '--report=' + reportFile, ...(options.args || [])],
    env: {BUSINESS_MANAGER_TEST_RUN_ID:name}, execPath: process.execPath, platform: process.platform,
    exit(code) { settle(code); }
  };
  const fixtureConsole = {
    log(message) { logs.push(String(message)); if (/TEST_(ALL|PARTIAL)_PASS/.test(message)) settle(0); },
    error(message) { errors.push(String(message)); }
  };
  vm.runInNewContext(source, {
    __dirname, process: processFixture, console: fixtureConsole, setTimeout, clearTimeout,
    require(name) {
      if (name === 'child_process') return { spawn(_command, args, configuration) {
        calls.push(args[0]);
        stageIds.push(configuration.env.BUSINESS_MANAGER_TEST_RUN_ID);
        const child = new EventEmitter();
        setImmediate(() => {
          if (options.hang === args[0]) return;
          if (options.spawnError === args[0]) child.emit('error', new Error('controlled spawn failure'));
          else child.emit('exit', (options.codes || {})[args[0]] ?? 0, null);
        });
        return child;
      } };
      if (name === './release-source-snapshot') return { captureSource() {
        snapshotCount++;
        return { sha256: options.sourceDrift && snapshotCount > 1 ? 'changed' : 'stable' };
      } };
      return realRequire(name);
    }
  });
  let watchdog;
  const code = await Promise.race([completed, new Promise((_resolve, reject) => { watchdog = setTimeout(() => reject(new Error('Runner control did not finish')), 3000); })]).finally(() => clearTimeout(watchdog));
  return { code, calls, logs, errors, stageIds, evidence: JSON.parse(fs.readFileSync(reportFile, 'utf8')) };
}
(async () => {
  const normal = await probe('normal');
  assert.equal(normal.code, 0); assert.equal(normal.evidence.passed, true); assert.equal(normal.calls.length, 3);
  assert.equal(new Set(normal.stageIds).size, 3, 'Two stages must not share a fixture directory under one review round');
  assert(normal.stageIds.every(id=>/^[a-f0-9]{16}$/.test(id)));
  const failFast = await probe('fail-fast', { codes: { 'second.cjs': 1 } });
  assert.equal(failFast.code, 1); assert.deepEqual(failFast.calls, ['first.cjs', 'second.cjs']);
  assert.equal(failFast.evidence.passed, false); assert(!failFast.logs.some(value => value.includes('TEST_ALL_PASS')));
  const diagnostics = await probe('diagnostic-failures', { args: ['--continue-on-failure'], codes: { 'first.cjs': 2, 'second.cjs': 3 } });
  assert.equal(diagnostics.code, 1); assert.equal(diagnostics.calls.length, 3);
  assert.deepEqual(diagnostics.evidence.failures.map(failure => failure.name), ['first', 'second']);
  assert.equal(diagnostics.evidence.passed, false); assert.equal(diagnostics.evidence.steps[2].passed, true);
  assert(!diagnostics.logs.some(value => /TEST_(ALL|PARTIAL)_PASS/.test(value)));
  const diagnosticPass = await probe('diagnostic-pass', { args: ['--continue-on-failure'] });
  assert.equal(diagnosticPass.code, 0); assert.equal(diagnosticPass.evidence.passed, true);
  assert(diagnosticPass.stageIds.every(id=>!normal.stageIds.includes(id)), 'Separate review rounds must not share stage directories');
  const partial = await probe('partial', { args: ['--continue-on-failure', '--from-step=second'] });
  assert.deepEqual(partial.calls, ['second.cjs', 'third.cjs']); assert.equal(partial.evidence.passed, false); assert.equal(partial.evidence.partial, true);
  const drift = await probe('source-drift', { args: ['--continue-on-failure'], sourceDrift: true });
  assert.equal(drift.code, 1); assert.equal(drift.evidence.sourceStable, false); assert.equal(drift.evidence.passed, false);
  const spawnFailure = await probe('spawn-failure', { args: ['--continue-on-failure'], spawnError: 'second.cjs' });
  assert.equal(spawnFailure.code, 1); assert.equal(spawnFailure.calls.length, 3); assert.equal(spawnFailure.evidence.failures.length, 1);
  const timeout = await probe('timeout', { args: ['--continue-on-failure'], hang: 'first.cjs' });
  assert.equal(timeout.code, 1); assert.deepEqual(timeout.calls, ['first.cjs']);
  assert.match(timeout.evidence.error, /timed out/); assert.equal(timeout.evidence.passed, false);
  const firstEvidence = JSON.parse(fs.readFileSync(path.join(root, 'normal.json'), 'utf8'));
  assert.equal(firstEvidence.passed, true);
  const immutable = await probe('normal', { args: ['--continue-on-failure'] });
  assert.equal(immutable.code, 1); assert.equal(immutable.calls.length, 0);
  assert.deepEqual(immutable.evidence, firstEvidence);
})().then(() => { removeDir(root); console.log('FULL_SUITE_DIAGNOSTICS_PASS (9 runner controls; no product or full-suite qualification)'); }).catch(error => { console.error(error.stack); process.exitCode = 1; try { removeDir(root); } catch (cleanupError) { console.error(cleanupError.stack); } });
