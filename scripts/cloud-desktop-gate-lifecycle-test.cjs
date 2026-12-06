'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), vm = require('node:vm');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const helpers = require('./test-paths.js');
const sourceFile = path.join(__dirname, 'cloud-desktop-gate-test.js');
const bytes = fs.readFileSync(sourceFile), hash = value => crypto.createHash('sha256').update(value).digest('hex');
const sourceSha256 = hash(bytes), source = bytes.toString('utf8');
const selfSha256 = hash(fs.readFileSync(__filename)), helperFile = path.join(__dirname, 'test-paths.js'), helperSha256 = hash(fs.readFileSync(helperFile));
const prefixEnd = source.indexOf('function requireFromVendor('); assert(prefixEnd > 0);
const prefix = source.slice(0, prefixEnd);
const results = [], children = new Set();
let parserEvidence, deadlineFailed = false;
function ownerBindings(text, parse) {
  const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
  const expression = ast.body.at(-1).expression;
  assert.equal(expression.callee.property?.name, 'catch');
  const immediateCall = expression.callee.object, owner = immediateCall.callee;
  assert.equal(immediateCall.type, 'CallExpression'); assert.equal(owner.type, 'ArrowFunctionExpression');
  assert(owner.async); assert.equal(owner.params.length, 0);
  const resource = owner.body.body.find(node => node.type === 'TryStatement');
  assert(resource?.handler && resource.finalizer);
  const launches = resource.block.body.filter(node => node.type === 'ExpressionStatement'
    && node.expression.type === 'AssignmentExpression' && node.expression.operator === '=' && node.expression.right.type === 'AwaitExpression'
    && node.expression.right.argument.callee?.type === 'Identifier' && node.expression.right.argument.callee.name === 'launchOwnedGateApplication');
  assert.deepEqual(launches.map(node => node.expression.left.name), ['app', 'limitedApp', 'app']);
  const ownedHelpers = ['launchOwnedGateApplication', 'closeOwnedGateApplication', 'closeSuspendedApplication'];
  for (const name of ownedHelpers) {
    const definitions = ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === name);
    assert.equal(definitions.length, 1); assert(definitions[0].async);
  }
  const protectedNames = new Set([...ownedHelpers, 'finalizeTestResources', 'closeTestApplication', 'withTimeout']);
  const bindingNames = node => !node ? [] : node.type === 'Identifier' ? [node.name]
    : node.type === 'ObjectPattern' ? node.properties.flatMap(property => bindingNames(property.value || property.argument))
    : node.type === 'ArrayPattern' ? node.elements.flatMap(bindingNames)
    : node.type === 'AssignmentPattern' ? bindingNames(node.left)
    : node.type === 'RestElement' ? bindingNames(node.argument) : [];
  const helperImport = ast.body.flatMap(node => node.type === 'VariableDeclaration' ? node.declarations : [])
    .filter(node => node.init?.callee?.name === 'require' && node.init.arguments[0]?.value === './test-paths');
  assert.equal(helperImport.length, 1);
  for (const name of ['finalizeTestResources', 'closeTestApplication', 'withTimeout']) assert(bindingNames(helperImport[0].id).includes(name));
  const calls = [];
  function visit(node, functionOwner = null) {
    if (!node?.type) return;
    const isFunction = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);
    if (isFunction) functionOwner = node;
    assert(!(node.type === 'ReturnStatement' && functionOwner === owner), 'Actual gate owner cannot return before completing its workflow');
    if (node.type === 'VariableDeclarator' && node !== helperImport[0]) assert(!bindingNames(node.id).some(name => protectedNames.has(name)), 'Gate helpers cannot be shadowed');
    if (isFunction) {
      assert(!(node.type === 'FunctionDeclaration' && protectedNames.has(node.id?.name) && !ast.body.includes(node)), 'Gate helpers must bind to the top-level definitions');
      assert(!node.params.flatMap(bindingNames).some(name => protectedNames.has(name)), 'Gate helper parameters cannot shadow the bindings');
    }
    if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') assert(!bindingNames(node.left || node.argument).some(name => protectedNames.has(name)), 'Gate helpers cannot be overwritten');
    if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') assert(!bindingNames(node.left).some(name => protectedNames.has(name)), 'Loop targets cannot overwrite gate helpers');
    if (node.type === 'CatchClause') assert(!bindingNames(node.param).some(name => protectedNames.has(name)), 'Catch parameters cannot shadow gate helpers');
    if (node.type === 'CallExpression') calls.push(node);
    for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(child => visit(child, functionOwner)); else if (value?.type) visit(value, functionOwner);
  }
  visit(ast);
  assert.equal(calls.filter(node => node.callee.name === 'launchOwnedGateApplication').length, 3);
  assert.equal(calls.filter(node => node.callee.object?.name === 'electron' && node.callee.property?.name === 'launch').length, 1);
  const suspended = resource.block.body.filter(node => node.expression?.type === 'AwaitExpression'
    && node.expression.argument.callee?.name === 'closeSuspendedApplication');
  assert.equal(suspended.length, 1); assert.equal(suspended[0].expression.argument.arguments[0]?.name, 'app');
  const finalizers = resource.finalizer.body.filter(node => node.expression?.type === 'AwaitExpression'
    && node.expression.argument.callee?.name === 'finalizeTestResources');
  assert.equal(finalizers.length, 1);
  const options = finalizers[0].expression.argument.arguments[0]; assert.equal(options.type, 'ObjectExpression');
  const close = options.properties.find(node => node.key.name === 'close')?.value;
  assert.equal(close?.type, 'ArrayExpression'); assert.equal(close.elements.length, 3);
  for (const [index, name] of ['limitedApp', 'app'].entries()) {
    const callback = close.elements[index]; assert.equal(callback.type, 'ArrowFunctionExpression'); assert.equal(callback.params.length, 0);
    assert.equal(callback.body.type, 'ConditionalExpression'); assert.equal(callback.body.test.name, name);
    assert.equal(callback.body.consequent.callee?.name, 'closeOwnedGateApplication');
    assert.equal(callback.body.consequent.arguments[0]?.name, name);
  }
  return launches;
}
function subject(nextApplication) {
  const context = { require: name => name === './test-paths' ? helpers : require(name),
    electron: { async launch() { return nextApplication(); } }, module: { exports: {} } };
  vm.runInNewContext(prefix + '\nmodule.exports={launchOwnedGateApplication,closeOwnedGateApplication,closeSuspendedApplication,resourceDiagnostics};', context, { filename: sourceFile });
  return context.module.exports;
}
function modeledApplication(main, { captureError, closeError, pendingClose = false } = {}) {
  let captures = 0, closes = 0;
  return { process() { captures++; if (captures > 1) throw new TypeError('Disposed Playwright adapter must not be read again'); if (captureError !== undefined) throw captureError; return main; },
    async close() { closes++; if (closeError !== undefined) throw closeError; if (pendingClose) return new Promise(() => {}); },
    counts() { return { captures, closes }; } };
}
function exitedMain(exitCode = 0, signalCode = null) { return Object.assign(new EventEmitter(), { exitCode, signalCode }); }
async function rejectsSame(action, expected) {
  let rejected = false;
  try { await action(); } catch (error) { rejected = true; assert.equal(error, expected); }
  assert(rejected, 'Expected exact original rejection');
}
async function control(name, action) { assert(!deadlineFailed); await action(); assert(!deadlineFailed); results.push({ name, passed: true }); console.log(JSON.stringify(results.at(-1))); }
async function realMain(script) {
  const child = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }); children.add(child);
  const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (exitCode, signal) => resolve({ exitCode, signal })); });
  return { child, done };
}
helpers.withTimeout((async () => {
  let primaryError, primaryFailed = false;
  try {
    const parserDirectory = path.join(__dirname, '../cloud/site/node_modules/vitest/dist/chunks');
    const parserNames = fs.readdirSync(parserDirectory).filter(name => /^acorn\..+\.js$/.test(name)); assert.equal(parserNames.length, 1);
    const parserFile = path.join(parserDirectory, parserNames[0]);
    parserEvidence = { path: parserFile, sha256: hash(fs.readFileSync(parserFile)), implementationReviewed: false };
    const parse = (await import(pathToFileURL(parserFile).href)).p;
    await control('Actual invoked gate body binds all launch and final close owners', async () => {
      const launches = ownerBindings(source, parse), statement = launches[0];
      const wrap = (opening, closing) => source.slice(0, statement.start) + opening + source.slice(statement.start, statement.end) + closing + source.slice(statement.end);
      for (const variant of [source.replaceAll('await launchOwnedGateApplication({', 'await electron.launch({'),
        source.replaceAll('closeOwnedGateApplication(limitedApp)', 'closeTestApplication(limitedApp)'),
        source.replaceAll('closeOwnedGateApplication(app) :', 'closeTestApplication(app) :'),
        wrap('if(false){', '}'), wrap('const unusedLaunch=async()=>{', '};'), wrap('/*', '*/'),
        source.slice(0, statement.start) + 'return;\n' + source.slice(statement.start),
        source.slice(0, statement.start) + 'const closeOwnedGateApplication=async()=>{};\n' + source.slice(statement.start),
        source.slice(0, statement.start) + 'const launchOwnedGateApplication=async()=>{};\n' + source.slice(statement.start),
        source.slice(0, statement.start) + 'for(closeOwnedGateApplication of [async()=>{}]){}\n' + source.slice(statement.start),
        source.slice(0, statement.start) + 'for(closeOwnedGateApplication in {one:1}){}\n' + source.slice(statement.start),
        source.slice(0, statement.start) + source.slice(statement.start).replace('app = await', 'app += await')]) {
        assert.throws(() => ownerBindings(variant, parse));
      }
    });
    await control('Real already-exited Main closes without touching disposed adapter', async () => {
      const actual = await realMain('setTimeout(() => process.exit(0), 100);');
      const application = modeledApplication(actual.child), api = subject(() => application);
      assert.equal(await api.launchOwnedGateApplication({}), application);
      const exit = await actual.done; assert.equal(exit.exitCode, 0); assert.equal(exit.signal, null);
      await api.closeSuspendedApplication(application);
      assert.deepEqual(application.counts(), { captures: 1, closes: 1 }); assert.equal(actual.child.listenerCount('exit'), 0);
    });
    await control('Real delayed Main must exit before suspended API close', async () => {
      const actual = await realMain('setTimeout(() => process.exit(0), 150);');
      const application = modeledApplication(actual.child), api = subject(() => application);
      await api.launchOwnedGateApplication({}); await api.closeSuspendedApplication(application); await actual.done;
      assert.deepEqual(application.counts(), { captures: 1, closes: 1 }); assert.equal(actual.child.exitCode, 0); assert.equal(actual.child.listenerCount('exit'), 0);
    });
    await control('Real ordinary close uses captured Main and checks natural exit', async () => {
      const actual = await realMain('setTimeout(() => process.exit(0), 100);');
      const application = modeledApplication(actual.child), api = subject(() => application);
      await api.launchOwnedGateApplication({}); await api.closeOwnedGateApplication(application); await actual.done;
      assert.deepEqual(application.counts(), { captures: 1, closes: 1 }); assert.equal(actual.child.exitCode, 0); assert.equal(actual.child.listenerCount('exit'), 0);
    });
    await control('Suspended nonzero Main rejects before restart close', async () => {
      const actual = await realMain('process.exit(7);'), application = modeledApplication(actual.child), api = subject(() => application);
      await api.launchOwnedGateApplication({}); await actual.done;
      await assert.rejects(api.closeSuspendedApplication(application), /exit normally/);
      assert.equal(application.counts().closes, 0);
    });
    await control('Ordinary nonzero Main fails shared native exit check', async () => {
      const application = modeledApplication(exitedMain(7)), api = subject(() => application); await api.launchOwnedGateApplication({});
      await assert.rejects(api.closeOwnedGateApplication(application), error => error.code === 'TEST_MAIN_EXIT' && error.exitCode === 7);
    });
    await control('Signal termination cannot count as suspended success', async () => {
      const application = modeledApplication(exitedMain(0, 'SIGTERM')), api = subject(() => application); await api.launchOwnedGateApplication({});
      await assert.rejects(api.closeSuspendedApplication(application), /exit by signal/); assert.equal(application.counts().closes, 0);
    });
    await control('Ownerless close refuses to infer a process handle', async () => {
      const application = modeledApplication(exitedMain()), api = subject(() => application);
      await assert.rejects(api.closeOwnedGateApplication(application), /captured main process/); assert.equal(application.counts().captures, 0);
    });
    await control('Missing launch handle still closes created application and fails', async () => {
      const application = modeledApplication(null), api = subject(() => application);
      await assert.rejects(api.launchOwnedGateApplication({}), /owned main process/); assert.equal(application.counts().closes, 1);
    });
    await control('Launch capture error remains primary when API close also fails', async () => {
      const primary = new Error('capture failed'), secondary = new Error('capture cleanup failed');
      const application = modeledApplication(null, { captureError: primary, closeError: secondary }), api = subject(() => application);
      await rejectsSame(() => api.launchOwnedGateApplication({}), primary);
      assert.equal(api.resourceDiagnostics.closeErrors.at(-1), secondary); assert.equal(application.counts().closes, 1);
    });
    await control('Null launch failure remains a failed exact primary', async () => {
      const application = modeledApplication(null, { captureError: null }), api = subject(() => application);
      await rejectsSame(() => api.launchOwnedGateApplication({}), null); assert.equal(application.counts().closes, 1);
    });
    await control('Suspended API close error remains primary and listener is removed', async () => {
      const primary = new Error('API close failed'), main = exitedMain(), application = modeledApplication(main, { closeError: primary }), api = subject(() => application);
      await api.launchOwnedGateApplication({}); await rejectsSame(() => api.closeSuspendedApplication(application), primary); assert.equal(main.listenerCount('exit'), 0);
    });
    await control('Real fifteen-second API close deadline rejects a pending close', async () => {
      const application = modeledApplication(exitedMain(), { pendingClose: true }), api = subject(() => application); await api.launchOwnedGateApplication({});
      const started = performance.now(); await assert.rejects(api.closeSuspendedApplication(application), error => error.code === 'TEST_CLEANUP_TIMEOUT');
      const durationMs = performance.now() - started; assert(durationMs >= 14900 && durationMs < 20000); results.push({ timing: 'actual-15000ms', durationMs });
    });
    assert.equal(hash(fs.readFileSync(sourceFile)), sourceSha256, 'Subject changed after source capture');
    assert.equal(hash(fs.readFileSync(__filename)), selfSha256, 'Focused test changed after capture');
    assert.equal(hash(fs.readFileSync(helperFile)), helperSha256, 'Shared closer changed after capture');
    assert.equal(hash(fs.readFileSync(parserEvidence.path)), parserEvidence.sha256, 'Installed parser changed after capture');
  } catch (error) { primaryError = error; primaryFailed = true; throw error; }
  finally {
    const closeErrors = [];
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      try { await helpers.stopTestProcessTree(child); } catch (error) { closeErrors.push(error); }
    }
    if (!primaryFailed && closeErrors.length) throw closeErrors[0];
    if (primaryFailed && closeErrors.length) console.error({ primaryError, closeErrors });
  }
  assert(!deadlineFailed); assert.equal(results.filter(row => row.passed).length, 13);
  console.log(JSON.stringify({ sourceSha256, controls: results.filter(row => row.passed).length, actualChildProcesses: children.size, parserEvidence, qualification: 'Actual invoked body AST bindings, root subject prefix, shared closer and real Node child handles; no Worker/GUI/cloud business run' }));
  console.log('CLOUD_DESKTOP_GATE_LIFECYCLE_TEST_PASS');
})(), 45000).catch(async error => {
  deadlineFailed = true; process.exitCode = 1; console.error(error?.stack || error);
  for (const child of children) if (child.exitCode === null && child.signalCode === null) {
    try { await helpers.stopTestProcessTree(child); } catch (closeError) { console.error(closeError?.stack || closeError); }
  }
});
