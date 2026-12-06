'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function exercise(name, options = {}) {
  const file = path.join(__dirname, name + '-test.js');
  const bytes = fs.readFileSync(file);
  const match = bytes.toString('utf8').match(/\.finally\((async \(\) => \{[\s\S]*\})\);\s*$/);
  assert(match, 'Read the actual test finalizer without executing its GUI body');
  const reports = [];
  const context = {
    desktop: options.notStarted ? undefined : { async close() { if (options.closeFailure) throw new Error('Controlled close failure'); } },
    context: options.notStarted ? undefined : { async close() { if (options.closeFailure) throw new Error('Controlled close failure'); } },
    mobile: { async stop() { if (options.mobileStopFailure) throw new Error('Controlled mobile stop failure'); } },
    store: { async disposeStore() { if (options.storeDisposeFailure) throw new Error('Controlled store disposal failure'); } }, requests: [],
    hashSources: () => ({ file: options.drift ? 'changed' : 'same' }),
    hashes: () => ({ file: options.drift ? 'changed' : 'same' }),
    beforeHashes: { file: 'same' }, sourceFiles: ['file'], results: [],
    checks: [{ passed: !options.failedCheck }], errors: options.runtimeError ? ['Controlled runtime error'] : [],
    runRoot: 'owned-finalization-fixture', process: { exitCode: options.bodyFailure ? 1 : 0 }, path,
    fs: { writeFileSync(_file, value) { reports.push(JSON.parse(value)); } }, console: { log() {} }
  };
  await vm.runInNewContext('(' + match[1] + ')', context)();
  assert.equal(reports.length, 1, 'Exactly one outcome report follows resource closure');
  const expected = !Object.values(options).some(Boolean);
  assert.equal(reports[0].passed, expected);
  assert.equal(context.process.exitCode, expected ? 0 : 1);
  assert.equal(reports[0].unchanged, !options.drift);
  assert.equal(reports[0].closed, !options.closeFailure && !options.notStarted);
  assert.equal(hash(fs.readFileSync(file)), hash(bytes), 'The focused test must not edit the checked GUI script');
}

(async () => {
  let count = 0;
  for (const name of ['fix23-desktop', 'fix23-workspace', 'fix23-mobile-ui']) {
    const cases = [{}, { drift: true }, { closeFailure: true }, { notStarted: true }, { runtimeError: true }, { bodyFailure: true }];
    if (name === 'fix23-workspace') cases.push({ failedCheck: true });
    if (name === 'fix23-mobile-ui') cases.push({ mobileStopFailure: true }, { storeDisposeFailure: true });
    for (const options of cases) { await exercise(name, options); count++; }
  }
  console.log('FIX23_EVIDENCE_FINALIZATION_PASS ' + count);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
