'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const files = require('../src/store/money-migration-task-files');

const sourceModule = path.resolve(__dirname, '../src/store/money-migration-task-files.js');
const resultArgument = process.argv.find(value => value.startsWith('--result='));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-file-cancellation-independent-'));
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const inputs = { small: path.join(root, 'small.bin'), multi: path.join(root, 'multi.bin') };
fs.writeFileSync(inputs.small, Buffer.alloc(64 * 1024, 7));
fs.writeFileSync(inputs.multi, Buffer.alloc(2 * 1024 * 1024 + 64 * 1024, 11));
const originalHashes = Object.fromEntries(Object.entries(inputs).map(([name, file]) => [name, hash(file)]));
const evidence = {
  kind: 'independent-small-file-cancellation-regression',
  startedAt: new Date().toISOString(),
  sourceModule,
  sourceSha256: hash(sourceModule),
  testSha256: hash(__filename),
  root,
  realLedgerUsed: false,
  guiUsed: false,
  productionCommitExercised: false,
  checks: []
};

async function check(name, body) {
  const observation = { name };
  try {
    await body(observation);
    observation.passed = true;
  } catch (error) {
    observation.passed = false;
    observation.error = { name: error.name, code: error.code, message: error.message };
  }
  evidence.checks.push(observation);
}

async function canceled(kind, phase, observation) {
  const source = phase === 'middle' ? inputs.multi : inputs.small;
  const controller = new AbortController();
  const progress = [];
  const destination = path.join(root, kind + '-' + phase + '.bin');
  if (phase === 'initial') controller.abort();
  const options = {
    signal: controller.signal,
    onProgress(value) {
      progress.push({ bytes: value.bytes, totalBytes: value.totalBytes });
      if (phase === 'middle' && value.bytes > 0 && value.bytes < value.totalBytes
          || phase === 'final' && value.bytes === value.totalBytes) controller.abort();
    }
  };
  await assert.rejects(async () => {
    try {
      if (kind === 'hash') await files.hashFileChecked(source, options);
      else await files.copyFileChecked(source, destination, { ...options, expectedHash: hash(source) });
    } finally {
      observation.signalAborted = controller.signal.aborted;
      observation.progress = progress;
      observation.destinationExists = fs.existsSync(destination);
    }
  }, error => error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
  assert.equal(controller.signal.aborted, true);
  if (phase === 'initial') assert.equal(progress.length, 0);
  if (phase === 'middle') assert(progress.some(value => value.bytes > 0 && value.bytes < value.totalBytes));
  if (phase === 'final') assert(progress.some(value => value.bytes === value.totalBytes));
  if (kind === 'copy') assert.equal(fs.existsSync(destination), false, 'A canceled copy must remove only its own incomplete destination');
  for (const [name, file] of Object.entries(inputs)) assert.equal(hash(file), originalHashes[name], name + ' source remains unchanged');
}

(async () => {
  await check('hash-success-preserves-input', async observation => {
    const result = await files.hashFileChecked(inputs.small);
    assert.equal(result.fileBytes, 64 * 1024);
    assert.equal(result.fileSha256, originalHashes.small);
    assert.equal(hash(inputs.small), originalHashes.small);
    observation.fileBytes = result.fileBytes;
  });
  for (const phase of ['initial', 'middle', 'final']) await check('hash-cancel-' + phase, observation => canceled('hash', phase, observation));
  await check('copy-success-preserves-both-hashes', async observation => {
    const destination = path.join(root, 'copy-success.bin');
    const result = await files.copyFileChecked(inputs.small, destination, { expectedHash: originalHashes.small });
    assert.equal(result.fileBytes, 64 * 1024);
    assert.equal(result.fileSha256, originalHashes.small);
    assert.equal(hash(destination), originalHashes.small);
    assert.equal(hash(inputs.small), originalHashes.small);
    observation.fileBytes = result.fileBytes;
  });
  for (const phase of ['initial', 'middle', 'final']) await check('copy-cancel-' + phase + '-cleans-destination', observation => canceled('copy', phase, observation));
  evidence.sourceUnchanged = evidence.sourceSha256 === hash(sourceModule);
  evidence.inputsUnchanged = Object.entries(inputs).every(([name, file]) => originalHashes[name] === hash(file));
  evidence.passed = evidence.checks.every(value => value.passed) && evidence.sourceUnchanged && evidence.inputsUnchanged;
  evidence.completedAt = new Date().toISOString();
  const resultPath = resultArgument ? path.resolve(resultArgument.slice('--result='.length)) : path.join(root, 'result.json');
  fs.writeFileSync(resultPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(evidence.passed ? 'FINANCIAL_FILE_CANCELLATION_INDEPENDENT_PASS' : 'FINANCIAL_FILE_CANCELLATION_INDEPENDENT_FAIL');
  console.log(JSON.stringify({ resultPath, passed: evidence.checks.filter(value => value.passed).length, total: evidence.checks.length,
    failed: evidence.checks.filter(value => !value.passed).map(value => value.name), sourceSha256: evidence.sourceSha256 }));
  if (!evidence.passed) process.exitCode = 1;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
