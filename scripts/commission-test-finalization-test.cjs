'use strict';
// Exercise the actual two test finalizers without starting workers or a GUI.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const resourceHelpers = require('./test-paths');
const { withTimeout } = resourceHelpers;
const calibrationPath = path.join(__dirname, 'commission-calibration-independent-test.js');
const concurrencyPath = path.join(__dirname, 'customer-commission-concurrency-electron-test.js');
const calibration = fs.readFileSync(calibrationPath, 'utf8');
const concurrency = fs.readFileSync(concurrencyPath, 'utf8');
function finalizer(source, parse) {
  const matches = [];
  const visit = node => {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (node.type === 'TryStatement' && node.finalizer && node.handler?.body.body.some(statement => {
      const assignment = statement.expression;
      return assignment?.type === 'AssignmentExpression' && assignment.left?.name === 'primaryError'
        && assignment.right?.name === node.handler.param?.name;
    })) matches.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value?.type) visit(value);
    }
  };
  visit(parse(source, { ecmaVersion: 'latest', sourceType: 'script' }));
  assert.equal(matches.length, 1, 'One actual primary-error finalizer must be present');
  return '} ' + source.slice(matches[0].handler.start);
}
let calibrationTail, concurrencyTail;
const checks = [];
async function check(name, run) { await run(); checks.push(name); }
function failure(code) { return Object.assign(new Error(code), { code }); }
async function calibrationRun(options = {}) {
  const { bodyError, closeError, closeStall } = options;
  const bodyFailed = Object.hasOwn(options, 'bodyError'), closeFailed = Object.hasOwn(options, 'closeError');
  const state = { evidence: {}, exits: [], logs: [], errors: [], saved: [], closeCalls: [], deadlines: [], diagnostics: {} };
  const context = { evidence: state.evidence, bodyError, evidencePath: 'isolated-evidence', root: 'isolated-owned-root',
    bodyFailed, resourceDiagnostics: state.diagnostics, finalizeTestResources: resourceHelpers.finalizeTestResources,
    withTimeout: (promise, ms) => { state.deadlines.push(ms); return withTimeout(promise, 5); },
    pool: { close: async options => { state.closeCalls.push(options); if (closeFailed) throw closeError; if (closeStall) await new Promise(() => {}); } },
    save: () => state.saved.push(structuredClone(state.evidence)),
    console: { log: (...args) => state.logs.push(args), error: value => state.errors.push(value) },
    process: { exitCode: 0 } };
  await vm.runInNewContext('(async () => { let primaryError, primaryFailed = false; try { if (bodyFailed) throw bodyError; evidence.passed = true;\n' + calibrationTail, context);
  state.exitCode = context.process.exitCode;
  assert.equal(state.closeCalls.length, 1);
  assert.equal(state.closeCalls[0].timeoutMs, 15000);
  assert.equal(state.saved.length, 1);
  assert.deepEqual(state.deadlines, [15000]);
  return state;
}
async function concurrencyRun(options = {}) {
  const { bodyError, closeError, closeStall, exitCode = 0, exitStall } = options;
  const bodyFailed = Object.hasOwn(options, 'bodyError'), closeFailed = Object.hasOwn(options, 'closeError');
  const state = { logs: [], errors: [], exits: [], removed: [], deadlines: [], diagnostics: {} };
  const mainProcess = Object.assign(new EventEmitter(), { exitCode: exitStall ? null : exitCode, signalCode: null });
  const controlledTimeout = (promise, ms) => { state.deadlines.push(ms); return withTimeout(promise, 5); };
  const actualCloseApplication = vm.runInNewContext('(' + resourceHelpers.closeTestApplication.toString() + ')', { recordLifecycle: () => {}, withTimeout: controlledTimeout });
  const context = { bodyError, bodyFailed, mainProcess, assert,
    resourceDiagnostics: state.diagnostics, finalizeTestResources: resourceHelpers.finalizeTestResources,
    closeTestApplication: actualCloseApplication,
    app: { process: () => mainProcess, close: async () => { if (closeFailed) throw closeError; if (closeStall) await new Promise(() => {}); } },
    // Keep the actual withTimeout implementation; compress only the isolated
    // timer while retaining and asserting the production finalizer deadline.
    withTimeout: controlledTimeout,
    removeDir: value => state.removed.push(value), userData: 'owned-user-data', chromeData: 'owned-chrome-data',
    console: { log: (...args) => state.logs.push(args), error: value => state.errors.push(value) },
    process: { exit: code => state.exits.push(code) } };
  await vm.runInNewContext('(async () => { let primaryError, primaryFailed = false; try { if (bodyFailed) throw bodyError;\n' + concurrencyTail, context);
  assert(state.deadlines.length >= 1 && state.deadlines.every(ms => ms === 15000));
  assert.equal(mainProcess.listenerCount('exit'), 0, 'Exit listeners must be removed after success or timeout');
  return state;
}
function noConcurrencyPass(state) {
  assert.deepEqual(state.exits, [1]);
  assert.equal(state.logs.length, 0);
  assert.deepEqual(state.removed, [], 'Failed or unverified shutdown must retain its owned fixture');
}
withTimeout((async () => {
  const parserDirectory = path.join(__dirname, '../cloud/site/node_modules/vitest/dist/chunks');
  const parserNames = fs.readdirSync(parserDirectory).filter(name => /^acorn\..+\.js$/.test(name));
  assert.equal(parserNames.length, 1, 'One installed JavaScript parser is required');
  const parse = (await import(pathToFileURL(path.join(parserDirectory, parserNames[0])).href)).p;
  calibrationTail = finalizer(calibration, parse);
  concurrencyTail = finalizer(concurrency, parse);
  await check('finalizer extraction accepts Windows line endings and alternate indentation', async () => {
    for (const source of [calibration, concurrency]) {
      const formatted = source.replace(/\r?\n/g, '\r\n').replace(/ {2}/g, '\t');
      const normalize = value => value.replace(/\r\n/g, '\n').replace(/\t/g, '  ');
      assert.equal(normalize(finalizer(formatted, parse)), normalize(finalizer(source, parse)));
    }
  });
  await check('calibration closes before successful PASS', async () => {
    const state = await calibrationRun();
    assert.equal(state.exitCode, 0); assert.equal(state.saved[0].passed, true);
    assert(state.logs.some(args => args[0] === 'COMMISSION_CALIBRATION_INDEPENDENT_PASS'));
  });
  await check('calibration close rejection clears PASS and exits unsuccessfully', async () => {
    const state = await calibrationRun({ closeError: failure('DB_RPC_CLOSE_TIMEOUT') });
    assert.equal(state.exitCode, 1); assert.equal(state.saved[0].passed, false);
    assert.equal(state.saved[0].closeError.code, 'DB_RPC_CLOSE_TIMEOUT');
    assert(!state.logs.some(args => args[0] === 'COMMISSION_CALIBRATION_INDEPENDENT_PASS'));
  });
  for (const withCloseError of [false, true]) await check('calibration retains primary business failure' + (withCloseError ? ' and secondary close error' : ''), async () => {
    const primary = failure('BUSINESS_ASSERTION_FAILED');
    const state = await calibrationRun({ bodyError: primary, ...(withCloseError ? { closeError: failure('DB_RPC_CLOSE_TIMEOUT') } : {}) });
    assert.equal(state.exitCode, 1); assert.equal(state.saved[0].passed, false);
    assert.equal(state.saved[0].error.code, primary.code); assert.equal(state.errors[0], primary.stack);
    if (withCloseError) assert.equal(state.saved[0].closeError.code, 'DB_RPC_CLOSE_TIMEOUT');
    assert(!state.logs.some(args => args[0] === 'COMMISSION_CALIBRATION_INDEPENDENT_PASS'));
  });
  await check('concurrency publishes PASS after normal exit and cleanup', async () => {
    const state = await concurrencyRun();
    assert.deepEqual(state.exits, []); assert.deepEqual(state.removed, ['owned-user-data', 'owned-chrome-data']);
    assert.equal(state.logs[0][0], 'CUSTOMER_COMMISSION_CONCURRENCY_ELECTRON_TEST_PASS');
  });
  for (const [name, options] of [
    ['close rejection', { closeError: failure('TEST_CLOSE_FAILED') }],
    ['close stall', { closeStall: true }],
    ['missing main exit', { exitStall: true }],
    ['abnormal main exit', { exitCode: 1 }]
  ]) await check('concurrency rejects ' + name + ' without PASS or deletion', async () => noConcurrencyPass(await concurrencyRun(options)));
  for (const withCloseError of [false, true]) await check('concurrency retains primary failure' + (withCloseError ? ' and secondary close error' : ''), async () => {
    const primary = failure('BUSINESS_ASSERTION_FAILED'), secondary = withCloseError ? failure('TEST_CLOSE_FAILED') : undefined;
    const state = await concurrencyRun({ bodyError: primary, ...(withCloseError ? { closeError: secondary } : {}) });
    noConcurrencyPass(state); assert.equal(state.errors[0], primary.stack);
    if (secondary) assert.equal(state.errors[1], secondary.stack);
  });
  await check('calibration close stall fails without PASS', async () => {
    const state = await calibrationRun({ closeStall: true });
    assert.equal(state.exitCode, 1); assert.equal(state.saved[0].passed, false);
    assert.equal(state.saved[0].closeError.code, 'TEST_CLEANUP_TIMEOUT');
    assert(!state.logs.some(args => args[0] === 'COMMISSION_CALIBRATION_INDEPENDENT_PASS'));
  });
  for (const primitive of [undefined, null, false, 0, '']) {
    await check('calibration rejects raw close value ' + String(primitive), async () => {
      const state = await calibrationRun({ closeError: primitive });
      assert.equal(state.exitCode, 1); assert.equal(state.saved[0].passed, false);
      assert.equal(state.errors[0], primitive); assert.deepEqual(state.diagnostics.closeErrors, [primitive]);
      assert(!state.logs.some(args => args[0] === 'COMMISSION_CALIBRATION_INDEPENDENT_PASS'));
    });
    await check('concurrency rejects raw close value ' + String(primitive), async () => {
      const state = await concurrencyRun({ closeError: primitive }); noConcurrencyPass(state);
      assert.equal(state.errors[0], primitive); assert.deepEqual(state.diagnostics.closeErrors, [primitive]);
    });
    for (const [name, execute] of [['calibration', calibrationRun], ['concurrency', concurrencyRun]]) {
      await check(name + ' retains raw primary value ' + String(primitive), async () => {
        const secondary = failure('SECONDARY_CLOSE'), state = await execute({ bodyError: primitive, closeError: secondary });
        assert.equal(state.errors[0], primitive); assert.equal(state.errors[1], secondary.stack);
        assert.equal(state.diagnostics.closeErrors[0], secondary);
        if (name === 'concurrency') noConcurrencyPass(state);
        else { assert.equal(state.exitCode, 1); assert.equal(state.saved[0].passed, false); }
      });
    }
  }
  assert.equal(fs.readFileSync(calibrationPath, 'utf8'), calibration);
  assert.equal(fs.readFileSync(concurrencyPath, 'utf8'), concurrency);
  console.log(JSON.stringify({ kind: 'actual-commission-test-finalizer-controls', passed: true, checks,
    sourceSha256: { calibration: crypto.createHash('sha256').update(calibration).digest('hex'),
      concurrency: crypto.createHash('sha256').update(concurrency).digest('hex') },
    qualification: 'Actual finalizer source in isolated VM; injected closure outcomes, no GUI, worker, ledger, performance or release execution.' }));
})(), 30000).catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
