'use strict';

// Run against the repository by default. External candidate validation can pass
// helper, actual GUI-test source, and optional evidence paths as arguments 2-4.
// This suite launches no application. Its virtual clock tests the real helper's
// deadlines with injected process events; it is not evidence of actual shutdown.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

const helperFile = path.resolve(process.argv[2] || path.join(__dirname, 'test-paths.js'));
const tailFile = path.resolve(process.argv[3] || path.join(__dirname, 'common-colors-test.js'));
const evidenceFile = process.argv[4] ? path.resolve(process.argv[4]) : null;
const launcherFile = path.resolve(process.argv[5] || path.join(__dirname, 'update-launcher-test.js'));
const launcherBytes = fs.readFileSync(launcherFile);
const launcherSource = launcherBytes.toString('utf8');
const helperBytes = fs.readFileSync(helperFile);
const tailBytes = fs.readFileSync(tailFile);
const helperSource = helperBytes.toString('utf8');
const tailSource = tailBytes.toString('utf8');
const { finalizeTestResources, closeTestApplication } = require(helperFile);
assert.equal(typeof finalizeTestResources, 'function');
assert.equal(typeof closeTestApplication, 'function');

const checks = [];
const failed = code => Object.assign(new Error(code), { code });
const outcome = promise => Promise.resolve(promise).then(
  value => ({ resolved: true, value }), value => ({ resolved: false, value }));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
async function flushMicrotasks() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}
async function check(name, body) {
  try { await body(); checks.push({ name, passed: true }); }
  catch (error) {
    checks.push({ name, passed: false, error: { message: error?.message || String(error), stack: error?.stack } });
  }
}
function assertRejected(result, expected) {
  assert.equal(result.resolved, false, 'A resource failure must reject, including falsy thrown values.');
  assert.equal(result.value, expected, 'Finalization must preserve the original rejection identity.');
}
function fakeMain(exitCode = null, signalCode = null) {
  const main = new EventEmitter();
  main.exitCode = exitCode;
  main.signalCode = signalCode;
  main.finish = (code, signal = null) => {
    main.exitCode = code;
    main.signalCode = signal;
    main.emit('exit', code, signal);
  };
  return main;
}
function clockHelpers() {
  let nextId = 0;
  const pending = new Map(), scheduled = [];
  const clock = {
    pending, scheduled,
    setTimeout(callback, delay) {
      const id = ++nextId;
      scheduled.push(delay);
      pending.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    fire() {
      assert(pending.size > 0, 'The real helper must have scheduled a deadline.');
      const [id, timer] = pending.entries().next().value;
      pending.delete(id);
      timer.callback();
      return timer.delay;
    }
  };
  const module = { exports: {} };
  vm.runInNewContext(helperSource, {
    module, exports: module.exports, require: createRequire(helperFile),
    __dirname: path.dirname(helperFile), __filename: helperFile, process,
    SharedArrayBuffer, Atomics,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout
  }, { filename: helperFile });
  return { clock, ...module.exports };
}

async function helperChecks() {
  await check('normal synchronous closers run in order before one cleanup', async () => {
    const events = [], evidence = { passed: true };
    const result = await finalizeTestResources({ evidence,
      close: [() => events.push('first'), () => events.push('second')],
      cleanup: () => events.push('cleanup') });
    assert.equal(result, undefined);
    assert.deepEqual(events, ['first', 'second', 'cleanup']);
    assert.equal(evidence.passed, true);
  });
  await check('asynchronous closer and cleanup completion are awaited without overlap', async () => {
    const closing = deferred(), cleaning = deferred(), events = [];
    let settled = false;
    const result = outcome(finalizeTestResources({
      close: [async () => { events.push('first-start'); await closing.promise; events.push('first-end'); },
        () => events.push('second')],
      cleanup: async () => { events.push('cleanup-start'); await cleaning.promise; events.push('cleanup-end'); }
    }));
    result.then(() => { settled = true; });
    await flushMicrotasks();
    assert.deepEqual(events, ['first-start']); assert.equal(settled, false);
    closing.resolve(); await flushMicrotasks();
    assert.deepEqual(events, ['first-start', 'first-end', 'second', 'cleanup-start']);
    assert.equal(settled, false);
    cleaning.resolve(); assert.equal((await result).resolved, true);
    assert.deepEqual(events, ['first-start', 'first-end', 'second', 'cleanup-start', 'cleanup-end']);
  });
  await check('primary failure survives multiple close failures and preserves existing evidence', async () => {
    const primary = failed('BODY_FAILED'), first = failed('CLOSE_FIRST'), second = failed('CLOSE_SECOND');
    const originalEvidence = { message: 'the original body failure', code: primary.code };
    const evidence = { passed: true, error: originalEvidence }, events = [];
    const result = await outcome(finalizeTestResources({ error: primary, evidence,
      close: [() => { events.push(1); throw first; }, async () => { events.push(2); throw second; }, () => events.push(3)],
      cleanup: () => events.push('cleanup') }));
    assertRejected(result, primary); assert.deepEqual(events, [1, 2, 3]);
    assert.equal(primary.closeErrors[0], first); assert.equal(primary.closeErrors[1], second);
    assert.equal(primary.closeError, first); assert.equal(evidence.error, originalEvidence);
    assert.equal(evidence.passed, false);
    assert.deepEqual(evidence.closeErrors.map(error => error.code), ['CLOSE_FIRST', 'CLOSE_SECOND']);
  });
  for (const count of [1, 3]) await check(`without a primary failure ${count} close error(s) remain raw and cleanup is skipped`, async () => {
    const errors = Array.from({ length: count }, (_, index) => failed(`CLOSE_${index}`));
    const events = [], evidence = { passed: true };
    const result = await outcome(finalizeTestResources({ evidence,
      close: [...errors.map((error, index) => () => { events.push(index); throw error; }), () => events.push('last')],
      cleanup: () => events.push('cleanup') }));
    assertRejected(result, errors[0]);
    assert.deepEqual(events, [...errors.map((_, index) => index), 'last']);
    assert.equal(errors[0].closeErrors.length, count);
    errors.forEach((error, index) => assert.equal(errors[0].closeErrors[index], error));
    assert.equal(errors[0].closeError, errors[0]); assert.equal(evidence.passed, false);
    assert.equal(evidence.closeErrors.length, count);
  });
  await check('first close Error retains every mixed raw later rejection without a primary failure', async () => {
    const first = failed('FIRST_CLOSE'), values = [first, undefined, null, false, Symbol('later')];
    const evidence = { passed: true }; let cleaned = false;
    const result = await outcome(finalizeTestResources({ evidence,
      close: values.map(value => () => { throw value; }), cleanup: () => { cleaned = true; } }));
    assertRejected(result, first); assert.equal(cleaned, false); assert.equal(evidence.passed, false);
    assert.equal(first.closeErrors.length, values.length);
    values.forEach((value, index) => assert.equal(first.closeErrors[index], value));
    assert.equal(evidence.closeErrors.length, values.length);
  });
  for (const value of [undefined, null, false, 0, '', 'raw close failure', Symbol('close'), 0n]) {
    await check(`non-Error close rejection preserves ${typeof value}:${String(value)}`, async () => {
      let laterClosed = false, cleaned = false;
      const evidence = { passed: true };
      const result = await outcome(finalizeTestResources({ evidence,
        close: [() => { throw value; }, () => { laterClosed = true; }], cleanup: () => { cleaned = true; } }));
      assertRejected(result, value); assert.equal(laterClosed, true); assert.equal(cleaned, false);
      assert.equal(evidence.passed, false); assert.equal(evidence.closeErrors.length, 1);
    });
  }
  for (const primary of [false, 0, '', 'raw primary', Symbol('primary')]) {
    await check(`non-null primitive primary preserves ${typeof primary}:${String(primary)}`, async () => {
      const secondary = failed('CLOSE_SECONDARY'), evidence = { passed: true };
      let closed = false, cleaned = false;
      const result = await outcome(finalizeTestResources({ error: primary, evidence,
        close: [() => { closed = true; throw secondary; }], cleanup: () => { cleaned = true; } }));
      assertRejected(result, primary); assert.equal(closed, true); assert.equal(cleaned, false);
      assert.equal(evidence.passed, false); assert.equal(evidence.closeErrors[0].code, secondary.code);
    });
  }
  await check('undefined primary uses the documented default no-error state', async () => {
    assert.equal((await outcome(finalizeTestResources({ error: undefined }))).resolved, true);
    assert.equal((await outcome(finalizeTestResources())).resolved, true);
  });
  await check('frozen primary Error cannot be replaced by diagnostic attachment failure', async () => {
    const primary = Object.freeze(failed('FROZEN_BODY')), evidence = { passed: true };
    const result = await outcome(finalizeTestResources({ error: primary, evidence,
      close: [() => { throw failed('CLOSE_FAILURE'); }] }));
    assertRejected(result, primary); assert.equal(evidence.passed, false);
    assert.equal(evidence.closeErrors[0].code, 'CLOSE_FAILURE');
  });
  for (const property of ['closeErrors', 'closeError']) for (const bodyFailure of [true, false]) {
    await check(`throwing ${property} setter preserves ${bodyFailure ? 'body' : 'first close'} rejection and evidence`, async () => {
      const primary = failed('BODY_WITH_SETTER'), first = failed('CLOSE_WITH_SETTER'), second = failed('CLOSE_TWO');
      const expected = bodyFailure ? primary : first;
      Object.defineProperty(expected, property, { set() { throw failed('DIAGNOSTIC_SETTER_FAILED'); } });
      const evidence = { passed: true }; let cleaned = false;
      const result = await outcome(finalizeTestResources({ error: bodyFailure ? primary : null, evidence,
        close: [() => { throw first; }, () => { throw second; }], cleanup: () => { cleaned = true; } }));
      assertRejected(result, expected); assert.equal(cleaned, false); assert.equal(evidence.passed, false);
      assert.deepEqual(evidence.closeErrors.map(error => error.code), [first.code, second.code]);
    });
  }
  for (const asynchronous of [false, true]) await check(`${asynchronous ? 'asynchronous' : 'synchronous'} cleanup failure rejects and prevents success`, async () => {
    const cleanupError = failed('CLEANUP_FAILED'), evidence = { passed: true }, events = [];
    const cleanup = asynchronous ? async () => { events.push('cleanup'); await Promise.resolve(); throw cleanupError; }
      : () => { events.push('cleanup'); throw cleanupError; };
    const result = await outcome(finalizeTestResources({ evidence, close: [() => events.push('close')], cleanup })
      .then(() => { events.push('PASS'); }));
    assertRejected(result, cleanupError); assert.deepEqual(events, ['close', 'cleanup']);
    assert.equal(evidence.passed, false); assert.equal(evidence.error.message, cleanupError.message);
  });
  await check('a primary failure skips failing cleanup and keeps its identity', async () => {
    const primary = failed('BODY_BEFORE_CLEANUP'), evidence = { passed: true };
    let cleaned = false;
    const result = await outcome(finalizeTestResources({ error: primary, evidence, close: [() => {}],
      cleanup: () => { cleaned = true; throw failed('MUST_NOT_RUN'); } }));
    assertRejected(result, primary); assert.equal(cleaned, false); assert.equal(evidence.passed, false);
  });
}

async function applicationChecks() {
  await check('real helper accepts an already exited normal Main only after app close', async () => {
    const main = fakeMain(0), events = [];
    await closeTestApplication({ process: () => main, close: async () => events.push('app-close') });
    assert.deepEqual(events, ['app-close']);
  });
  await check('real helper waits for asynchronous Main exit after app close resolves', async () => {
    const main = fakeMain(), close = deferred(); let settled = false;
    const result = outcome(closeTestApplication({ process: () => main, close: () => close.promise }));
    result.then(() => { settled = true; });
    await flushMicrotasks(); assert.equal(settled, false); assert.equal(main.listenerCount('exit'), 0);
    close.resolve(); await flushMicrotasks();
    assert.equal(settled, false); assert.equal(main.listenerCount('exit'), 1);
    main.finish(0); assert.equal((await result).resolved, true);
  });
  for (const [exitCode, signalCode] of [[1, null], [0, 'SIGTERM'], [null, 'SIGKILL']]) {
    await check(`app close success cannot pass Main exit ${exitCode}/${signalCode}`, async () => {
      const result = await outcome(closeTestApplication({ process: () => fakeMain(exitCode, signalCode), close: async () => {} }));
      assert.equal(result.resolved, false); assert.equal(result.value.code, 'TEST_MAIN_EXIT');
      assert.equal(result.value.exitCode, exitCode); assert.equal(result.value.signalCode, signalCode);
    });
  }
  await check('app close rejection is not hidden by an already normal Main exit', async () => {
    const failure = failed('APP_CLOSE_FAILED');
    const result = await outcome(closeTestApplication({ process: () => fakeMain(0), close: async () => { throw failure; } }));
    assertRejected(result, failure);
  });
  await check('virtual clock proves the real 15000ms application-close deadline', async () => {
    const helper = clockHelpers(), main = fakeMain();
    const result = outcome(helper.closeTestApplication({ process: () => main, close: () => new Promise(() => {}) }));
    await flushMicrotasks(); assert.deepEqual(helper.clock.scheduled, [15000]);
    assert.equal(helper.clock.fire(), 15000);
    const failure = await result; assert.equal(failure.resolved, false);
    assert.equal(failure.value.code, 'TEST_CLEANUP_TIMEOUT');
    assert.equal(main.listenerCount('exit'), 0); assert.equal(helper.clock.pending.size, 0);
  });
  await check('virtual clock proves an independent 15000ms Main-exit deadline', async () => {
    const helper = clockHelpers(), main = fakeMain();
    const result = outcome(helper.closeTestApplication({ process: () => main, close: async () => {} }));
    await flushMicrotasks(); assert.deepEqual(helper.clock.scheduled, [15000, 15000]);
    assert.equal(main.listenerCount('exit'), 1); assert.equal(helper.clock.pending.size, 1);
    assert.equal(helper.clock.fire(), 15000);
    const failure = await result; assert.equal(failure.resolved, false);
    assert.equal(failure.value.code, 'TEST_CLEANUP_TIMEOUT'); assert.equal(helper.clock.pending.size, 0);
  });
  await check('virtual clock verifies both successful close deadlines are cleared', async () => {
    const helper = clockHelpers(), main = fakeMain();
    const result = outcome(helper.closeTestApplication({ process: () => main, close: async () => {} }));
    await flushMicrotasks(); main.finish(0);
    assert.equal((await result).resolved, true);
    assert.deepEqual(helper.clock.scheduled, [15000, 15000]); assert.equal(helper.clock.pending.size, 0);
  });
}

function actualTail() {
  const matches = [...tailSource.matchAll(/  \} catch \(error\) \{\r?\n    primaryError = error;/g)];
  assert(matches.length > 0, 'The actual integration test must have a primary-error finalization tail.');
  const tail = tailSource.slice(matches.at(-1).index);
  assert(tail.includes('await finalizeTestResources({'), 'Use the actual finalizer call.');
  assert(tail.includes('closeTestApplication(app)'), 'Use the actual application-close integration.');
  assert(tail.includes('closeErrors'), 'The actual failure handler must print all close diagnostics.');
  return tail;
}
async function tailCheck(name, options = {}) {
  await check(`exact actual GUI-test tail: ${name}`, async () => {
    const helper = clockHelpers(), main = fakeMain();
    const observation = { logs: [], errors: [], exits: [], removed: [], finalization: [] };
    const hasCloseError = Object.prototype.hasOwnProperty.call(options, 'closeError');
    const context = {
      resourceDiagnostics: {},
      injectedBodyFailed: options.bodyFailed || false, injectedBodyError: options.bodyError,
      app: {
        process: () => main,
        close: async () => {
          if (hasCloseError) throw options.closeError;
          if (options.closeStall) return new Promise(() => {});
          if (!options.exitStall) main.finish(options.exitCode ?? 0, options.signalCode ?? null);
        }
      },
      closeTestApplication: helper.closeTestApplication,
      finalizeTestResources: async arguments_ => {
        const result = await outcome(helper.finalizeTestResources(arguments_));
        observation.finalization.push(result);
        if (!result.resolved) throw result.value;
        return result.value;
      },
      userData: 'controlled-user', chromeData: 'controlled-chrome',
      removeDir: directory => {
        observation.removed.push(directory);
        if (options.cleanupError) throw options.cleanupError;
      },
      console: { log: (...values) => observation.logs.push(values), error: error => observation.errors.push(error) },
      process: { exit: code => observation.exits.push(code), exitCode: 0 }
    };
    const execution = outcome(vm.runInNewContext(
      '(async () => { let primaryError = null, primaryFailed = false, successArgs = null; try {' +
      ' if (injectedBodyFailed) throw injectedBodyError; successArgs = ["CONTROLLED_BODY_TEST_PASS"];\n' + actualTail(),
      context, { filename: tailFile }));
    await flushMicrotasks();
    if (options.closeStall || options.exitStall || hasCloseError) {
      // A rejecting application close never emits our controlled Main exit. The
      // single application closer returns its rejection before an exit wait.
      if (!hasCloseError) helper.clock.fire();
    }
    const executionResult = await execution;
    assert.equal(executionResult.resolved, true, 'The outer catch must report even null/undefined errors and explicitly fail.');
    const shouldPass = !options.bodyFailed && !hasCloseError && !options.closeStall && !options.exitStall
      && !options.exitCode && !options.signalCode && !options.cleanupError;
    assert.equal(observation.logs.some(values => values.some(value => String(value).includes('_TEST_PASS'))), shouldPass);
    assert.deepEqual(observation.exits, shouldPass ? [] : [1]);
    assert.equal(observation.removed.length, options.cleanupError ? 1 : shouldPass ? 2 : 0);
    assert.equal(observation.finalization.length, 1);
    assert.equal(observation.finalization[0].resolved, shouldPass);
    if (options.bodyFailed) {
      assert.equal(observation.finalization[0].value, options.bodyError);
      assert.equal(observation.errors[0], options.bodyError?.stack || options.bodyError);
    }
    if (hasCloseError && options.bodyFailed && options.bodyError instanceof Error) {
      assert.equal(options.bodyError.closeErrors[0], options.closeError);
      assert(observation.errors.includes(options.closeError?.stack || options.closeError), 'Every raw close failure must be reported.');
    }
    if (options.cleanupError) assert.equal(observation.finalization[0].value, options.cleanupError);
    assert.equal(helper.clock.pending.size, 0, 'Controlled timer callbacks must not leak.');
  });
}
async function integrationChecks() {
  await tailCheck('normal completion publishes PASS after cleanup');
  await tailCheck('primary failure keeps fixtures and its original error', { bodyFailed: true, bodyError: failed('BODY_FAILED') });
  for (const bodyError of [null, undefined]) await tailCheck('raw primary failure retains ' + String(bodyError), {bodyFailed: true, bodyError});
  await tailCheck('application close rejection cannot publish PASS', { closeError: failed('APP_CLOSE_FAILED') });
  await tailCheck('primary and application close failures both remain reported', {
    bodyFailed: true, bodyError: failed('BODY_AND_CLOSE'), closeError: failed('APP_CLOSE_FAILED') });
  await tailCheck('null application close rejection is reported without diagnostic replacement', { closeError: null });
  await tailCheck('undefined application close rejection is reported without diagnostic replacement', { closeError: undefined });
  await tailCheck('application close timeout cannot publish PASS', { closeStall: true });
  await tailCheck('Main exit timeout cannot publish PASS', { exitStall: true });
  await tailCheck('nonzero Main exit cannot publish PASS', { exitCode: 1 });
  await tailCheck('signal Main exit cannot publish PASS', { signalCode: 'SIGTERM' });
  await tailCheck('cleanup rejection cannot publish PASS', { cleanupError: failed('CLEANUP_FAILED') });
}

let parseLauncherJavaScript, launcherParserEvidence;
function launcherBindingNames(node) {
  if (!node) return [];
  if (node.type === 'Identifier') return [node.name];
  if (node.type === 'RestElement') return launcherBindingNames(node.argument);
  if (node.type === 'AssignmentPattern') return launcherBindingNames(node.left);
  if (node.type === 'ArrayPattern') return node.elements.flatMap(launcherBindingNames);
  if (node.type === 'ObjectPattern') return node.properties.flatMap(property => launcherBindingNames(property.type === 'RestElement' ? property.argument : property.value));
  return [];
}
function assertLauncherTailBinding(start) {
  const ast = parseLauncherJavaScript(launcherSource, { ecmaVersion: 'latest', sourceType: 'script' });
  const named = name => ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === name);
  const mains = named('main'), helpers = named('describeTestFailure');
  assert.equal(mains.length, 1); assert.equal(mains[0].async, true);
  assert.equal(helpers.length, 1); assert.equal(helpers[0].start, start);
  assert(mains[0].end < helpers[0].start);
  const finalCalls = ast.body.filter(node => node.type === 'ExpressionStatement' &&
    node.expression.type === 'CallExpression' && node.expression.callee.type === 'MemberExpression' &&
    node.expression.callee.property.name === 'finally');
  assert.equal(finalCalls.length, 1);
  const finalCall = finalCalls[0].expression, caught = finalCall.callee.object;
  assert.equal(caught.type, 'CallExpression'); assert.equal(caught.callee.type, 'MemberExpression');
  assert.equal(caught.callee.property.name, 'catch');
  const called = caught.callee.object;
  assert.equal(called.type, 'CallExpression'); assert.equal(called.callee.type, 'Identifier');
  assert.equal(called.callee.name, 'main'); assert.equal(called.arguments.length, 0);
  assert.equal(caught.arguments.length, 1); assert.equal(finalCall.arguments.length, 1);
  const finalizer = finalCall.arguments[0];
  assert.equal(finalizer.type, 'ArrowFunctionExpression'); assert.equal(finalizer.async, true);
  assert(finalCalls[0].start > helpers[0].end);
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') {
      const target = node.left || node.argument;
      assert(!launcherBindingNames(target).includes('main'), 'The original main binding cannot be overwritten.');
    }
    if (node.type === 'VariableDeclarator') assert(!launcherBindingNames(node.id).includes('main'), 'Main cannot be redeclared.');
    if (node.type === 'FunctionDeclaration' && node !== mains[0]) assert(node.id?.name !== 'main', 'Main cannot be shadowed.');
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) assert(!node.params.flatMap(launcherBindingNames).includes('main'), 'Main parameter cannot be shadowed.');
    if (node.type === 'CatchClause') assert(!launcherBindingNames(node.param).includes('main'), 'Main catch cannot be shadowed.');
    if (['ForInStatement', 'ForOfStatement'].includes(node.type)) assert(!launcherBindingNames(node.left).includes('main'), 'Main loop cannot overwrite its binding.');
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
      node.callee.object.type === 'Identifier' && node.callee.object.name === 'console' && node.callee.property.name === 'log' &&
      node.arguments.some(argument => argument.type === 'Literal' && argument.value === 'UPDATE_LAUNCHER_TEST_PASS')) {
      assert(node.start > finalizer.start && node.end < finalizer.end, 'PASS must belong to the actual finalizer.');
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(ast);
}

async function launcherFinalizationCheck(name, options = {}) {
  await check('exact launcher finalization: ' + name, async () => {
    const start = launcherSource.indexOf('function describeTestFailure(error) {');
    assert(start > 0, 'Use the actual launcher failure and cleanup tail.');
    assertLauncherTailBinding(start);
    const observation = { events: [], errors: [], removals: 0, delays: [], record: null, retained: true };
    const controlledRoot = path.join(require('node:os').tmpdir(), 'controlled-launcher-finalization');
    const context = {
      assert, path, os: { tmpdir: () => require('node:os').tmpdir() }, root: controlledRoot,
      bodyFailed: options.bodyFailed === true, bodyError: options.bodyError,
      process: { exitCode: 0 },
      console: {
        log: (...values) => { observation.events.push(values.join(' ')); },
        error: (...values) => { observation.errors.push(values); }
      },
      fs: {
        rmSync: (file, flags) => {
          assert.equal(file, controlledRoot); assert.equal(flags.recursive, true); assert.equal(flags.force, true);
          observation.removals += 1; observation.events.push('cleanup');
          if (observation.removals <= (options.cleanupFailures || 0)) throw failed('EBUSY');
          observation.retained = false;
        },
        writeFileSync: (file, bytes) => {
          assert.equal(file, path.join(controlledRoot, 'failed-test.json'));
          if (options.evidenceError) throw failed('EVIDENCE_WRITE_FAILED');
          observation.record = JSON.parse(bytes);
        }
      },
      setTimeout: (callback, delay) => { observation.delays.push(delay); callback(); return 1; }
    };
    const actual = 'let testSucceeded = false, testFailure = null, testCleanupFailure = null;\n' +
      'async function main() { if (bodyFailed) throw bodyError; testSucceeded = true; }\n' + launcherSource.slice(start);
    const execution = await outcome(vm.runInNewContext(actual, context, { filename: launcherFile, timeout: 1000 }));
    assert.equal(execution.resolved, true, 'The actual tail must report failures without an unhandled rejection.');
    const passed = !options.bodyFailed && (options.cleanupFailures || 0) < 10;
    assert.equal(context.process.exitCode, passed ? 0 : 1);
    assert.equal(observation.events.includes('UPDATE_LAUNCHER_TEST_PASS'), passed);
    assert.equal(observation.retained, !passed);
    assert.equal(observation.removals, options.bodyFailed ? 0 : Math.min((options.cleanupFailures || 0) + 1, 10));
    assert.equal(observation.delays.length, options.bodyFailed ? 0 : Math.min(options.cleanupFailures || 0, 9));
    assert(observation.delays.every(delay => delay === 250));
    if (passed) {
      assert.equal(observation.events.at(-1), 'UPDATE_LAUNCHER_TEST_PASS');
      assert.equal(observation.events.at(-2), 'cleanup'); assert.equal(observation.record, null);
    } else {
      assert(observation.errors.some(values => values[0] === 'UPDATE_LAUNCHER_FAILED_FIXTURE' && values[1] === controlledRoot));
      if (options.evidenceError) {
        assert.equal(observation.record, null);
        assert(observation.errors.some(values => values[0] === 'UPDATE_LAUNCHER_FAILURE_EVIDENCE_ERROR'));
      } else {
        assert.equal(observation.record.passed, false);
        if (options.bodyFailed) {
          assert.equal(observation.record.error.message, options.bodyError?.message ?? String(options.bodyError));
          assert.equal(observation.record.error.code, options.bodyError?.code);
          assert.equal(observation.record.error.stack, options.bodyError?.stack);
          assert.equal(observation.record.cleanupError, null);
        } else {
          assert.equal(observation.record.error, null); assert.equal(observation.record.cleanupError.code, 'EBUSY');
        }
      }
    }
  });
}
async function launcherFinalizationChecks() {
  const parserDirectory = path.join(path.dirname(helperFile), '../cloud/site/node_modules/vitest/dist/chunks');
  const parserNames = fs.readdirSync(parserDirectory).filter(name => /^acorn\..+\.js$/.test(name));
  assert.equal(parserNames.length, 1);
  const parserPath = path.join(parserDirectory, parserNames[0]), parserBytes = fs.readFileSync(parserPath);
  parseLauncherJavaScript = (await import(require('node:url').pathToFileURL(parserPath).href)).p;
  assert.equal(typeof parseLauncherJavaScript, 'function');
  launcherParserEvidence = { path: parserPath, sha256: crypto.createHash('sha256').update(parserBytes).digest('hex') };
  await launcherFinalizationCheck('PASS follows successful cleanup');
  await launcherFinalizationCheck('retry success publishes one PASS after cleanup', { cleanupFailures: 2 });
  await launcherFinalizationCheck('ten cleanup failures retain evidence without PASS', { cleanupFailures: 10 });
  await launcherFinalizationCheck('body failure retains its original diagnostics', { bodyFailed: true, bodyError: failed('BODY_FAILED') });
  for (const bodyError of [0, null, undefined]) await launcherFinalizationCheck('raw body failure ' + String(bodyError), { bodyFailed: true, bodyError });
  await launcherFinalizationCheck('evidence write error still reports fixture and fails', { cleanupFailures: 10, evidenceError: true });
}

// Keep a real guard for the regression harness itself: pending virtual deadlines
// must never let Node exit zero before the suite has completed its assertions.
const suiteDeadline = setTimeout(() => {
  console.error('TEST_RESOURCE_FINALIZATION_HARNESS_TIMEOUT: controlled checks did not finish.');
  process.exit(1);
}, 10000);
(async () => {
  await helperChecks();
  await applicationChecks();
  await integrationChecks();
  await launcherFinalizationChecks();
  const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
  const report = {
    kind: 'test-resource-finalization-regression',
    passed: checks.every(result => result.passed), checks,
    helperFile, helperSha256: sha256(helperBytes),
    actualTailFile: tailFile, actualTailSha256: sha256(tailBytes),
    launcherFile, launcherSha256: sha256(launcherBytes), launcherParserEvidence,
    regressionSha256: sha256(fs.readFileSync(__filename)),
    qualification: 'Actual helper functions and an exact finalization tail under injected failures; the GUI business-assertion prefix is not executed. Virtual timers assert real 15000ms deadlines; no application, real Main shutdown, database, GUI, large regression or release is executed.'
  };
  assert.equal(sha256(fs.readFileSync(launcherFile)), report.launcherSha256, 'Launcher source changed during controlled checks.');
  assert.equal(sha256(fs.readFileSync(launcherParserEvidence.path)), launcherParserEvidence.sha256, 'JavaScript parser changed during controlled checks.');
  if (evidenceFile) fs.writeFileSync(evidenceFile, JSON.stringify(report, null, 2) + '\n');
  if (!report.passed) {
    for (const result of checks.filter(item => !item.passed)) console.error(result.name, result.error.stack || result.error.message);
    process.exitCode = 1;
    return;
  }
  console.log(`TEST_RESOURCE_FINALIZATION_PASS ${checks.length} controlled checks`);
})().catch(error => { console.error(error?.stack || error); process.exitCode = 1; })
  .finally(() => clearTimeout(suiteDeadline));
