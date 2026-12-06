'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { withTimeout, closeTestApplication } = require('./test-paths');
const sources = Object.fromEntries(['onboarding-test.js', 'mobile-display-matrix-test.js', 'cloud-desktop-gate-test.js', 'audit26-upgrade-runtime-test.cjs']
  .map(name => [name, fs.readFileSync(path.join(__dirname, name), 'utf8')]));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const hashes = Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, digest(source)]));
function extract(file, name) {
  const match = sources[file].match(new RegExp('^(?:async )?function ' + name + '\\([^]*?\\n\\}', 'm'));
  assert(match, 'Missing actual test helper ' + name); return match[0];
}
const outputIndex = process.argv.indexOf('--output');
const output = outputIndex < 0 ? fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-body-validation-'))
  : path.resolve(process.argv[outputIndex + 1]);
fs.mkdirSync(output, { recursive: true });
const cases = [], children = new Set();
let parseJavaScript, parserEvidence;
const check = async (id, action) => { await action(); cases.push({ id, passed: true }); };
const assertCondition = (condition, message) => { assert(condition, message); };
function onboardingPage(displayed, payments, returns = [], options = {}) {
  const currencyMoney = value => '$ ' + Number(value).toFixed(2);
  const field = { firstChild: { textContent: options.label || '当前佣金 ' }, querySelector: () => options.missingStrong ? null : { textContent: displayed } };
  const fields = options.missingField ? [] : options.duplicate ? [field, field] : [field];
  const ctx = vm.createContext({ document: { querySelector: () => ({ querySelectorAll: () => fields }) },
    onboardingSandboxOrder: () => options.noOrder ? null : ({ orderNo: 'ORDER', paymentRecords: payments.map(commission => ({ commission })) }),
    state: { data: { returns: returns.map(commission => ({ commission })) } },
    paymentCustomerCommissionAmount: row => row.commission, returnCustomerCommissionAmount: row => row.commission, currencyMoney,
    assert: assertCondition, page: { evaluate: async (fn, expected) => fn(expected) } });
  vm.runInContext(extract('onboarding-test.js', 'assertAdvancedCommission'), ctx);
  return expected => ctx.assertAdvancedCommission(ctx.page, expected, 'ORDER');
}
const matrixSource = sources['mobile-display-matrix-test.js'];
const matrixLiteral = matrixSource.match(/const MATRIX = (\[[^]*?\n\]);/)[1];
const viewsLiteral = matrixSource.match(/const EXPECTED_VIEWS = (\[[^\n]*\]);/)[1];
function matrixRuntime(navCount = 1) {
  let clicks = 0;
  const ctx = vm.createContext({ assert: assertCondition, waitForVisualIdle: async () => {},
    page: { locator: () => ({ count: async () => navCount, click: async () => { clicks++; } }), waitForFunction: async () => {} } });
  vm.runInContext(`const MATRIX = ${matrixLiteral}; const EXPECTED_VIEWS = ${viewsLiteral};\n`
    + extract('mobile-display-matrix-test.js', 'openView') + '\n' + extract('mobile-display-matrix-test.js', 'assertMatrixCoverage')
    + '\nthis.expectedRows = MATRIX.flatMap(viewport => EXPECTED_VIEWS.map(view => ({viewport: viewport.label,view})));', ctx);
  return { ctx, clicks: () => clicks, open: view => ctx.openView(ctx.page, view), coverage: rows => ctx.assertMatrixCoverage(rows), rows: Array.from(ctx.expectedRows) };
}
function cloudRuntime(timeoutMs = 1500) {
  const timeouts = [];
  let launchedApplication;
  const shared = require('./test-paths');
  const scopedHelpers = { ...shared,
    withTimeout: (promise, ms) => { timeouts.push(ms); return withTimeout(promise, Math.min(ms, timeoutMs)); } };
  const ctx = vm.createContext({ require: name => name === './test-paths' ? scopedHelpers : require(name),
    electron: { launch: async () => launchedApplication } });
  const source = sources['cloud-desktop-gate-test.js'], end = source.indexOf('function requireFromVendor(');
  assert(end > 0, 'Actual gate ownership prefix is required');
  vm.runInContext(source.slice(0, end) + '\nthis.launchOwned=launchOwnedGateApplication;this.closeSuspended=closeSuspendedApplication;', ctx);
  return { close: async app => { launchedApplication = app; const owned = await ctx.launchOwned({}); await ctx.closeSuspended(owned); }, timeouts };
}
function upgradeSyntax(source) {
  const declarations = [], calls = [];
  const visit = (node, parents = []) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') declarations.push({ node, parents });
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') calls.push({ node, parents });
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => { if (child?.type) visit(child, [...parents, node]); });
      else if (value?.type) visit(value, [...parents, node]);
    }
  };
  visit(parseJavaScript(source, { ecmaVersion: 'latest', sourceType: 'script' }));
  return { declarations, calls };
}
function upgradeRuntime() {
  const source = sources['audit26-upgrade-runtime-test.cjs'], syntax = upgradeSyntax(source);
  const definitions = syntax.declarations.filter(row => row.node.id.name === 'connect');
  assert.equal(definitions.length, 1, 'Expected one actual connect declaration');
  const declaration = definitions[0].parents.at(-1), page = { url: () => 'file:///renderer/index.html', setDefaultTimeout: ms => assert.equal(ms, 20000) };
  const browser = { contexts: () => [{ pages: () => [page] }] };
  const ctx = vm.createContext({ fs, setTimeout, clearTimeout, port: 12345, browser: null,
    chromium: { connectOverCDP: async () => browser }, fetch: async () => ({ json: async () => ({ webSocketDebuggerUrl: 'ws://isolated' }) }) });
  const reader = source.match(/^const read=[^\n]+/m); assert(reader, 'Actual owner JSON reader required');
  vm.runInContext(reader[0] + '\n' + extract('audit26-upgrade-runtime-test.cjs', 'assertOwnerResultHealthy') + '\n'
    + extract('audit26-upgrade-runtime-test.cjs', 'wait') + '\n' + source.slice(declaration.start, declaration.end) + '\nthis.actualConnect=connect;', ctx);
  return { ctx, page, browser, connect: owner => ctx.actualConnect(owner) };
}
function validateUpgradeOwnerBindings(source) {
  const { declarations, calls } = upgradeSyntax(source), definitions = declarations.filter(row => row.node.id.name === 'connect');
  assert.equal(definitions.length, 1);
  const connect = definitions[0].node.init;
  assert.equal(connect.type, 'ArrowFunctionExpression'); assert.equal(connect.params.length, 1); assert.equal(connect.params[0].name, 'owner');
  assert.equal(connect.body.type, 'CallExpression'); assert.equal(connect.body.callee.name, 'wait');
  const callback = connect.body.arguments[0], guard = callback.body.body[0];
  assert.equal(callback.type, 'ArrowFunctionExpression'); assert.equal(callback.async, true);
  assert.equal(guard.type, 'ExpressionStatement'); assert.equal(guard.expression.callee?.name, 'assertOwnerResultHealthy');
  assert.equal(guard.expression.arguments.length, 1); assert.equal(guard.expression.arguments[0].name, 'owner');
  const connectCalls = calls.filter(row => row.node.callee.name === 'connect'), expected = { first: 'owner1', retried: 'owner-json-retry', next: 'owner2', restarted: 'owner-after-explicit-restore' };
  assert.equal(connectCalls.length, 4);
  assert.deepEqual(connectCalls.map(row => row.node.arguments[0]?.name).sort(), Object.keys(expected).sort());
  for (const call of connectCalls) {
    assert.equal(call.node.arguments.length, 1); assert.equal(call.parents.at(-1).type, 'AwaitExpression');
    const functions = call.parents.filter(node => ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type));
    assert.equal(functions.at(-1)?.id?.name, 'runCase', 'Connections must execute in the original runCase, not an unused function');
    const owner = call.node.arguments[0].name; let binding;
    for (const block of call.parents.filter(node => node.type === 'BlockStatement').reverse()) {
      const matching = declarations.filter(row => row.node.id.name === owner && row.parents.at(-2) === block && row.node.start < call.node.start);
      if (matching.length) { assert.equal(matching.length, 1); binding = matching[0].node.init; break; }
    }
    assert(binding, 'Connection owner must come from its original lexical block');
    assert.equal(binding.type, 'CallExpression'); assert.equal(binding.callee.name, 'startOwner'); assert.equal(binding.arguments[0].value, expected[owner]);
  }
}
function childApplication(code, alive = false, closeError = null) {
  const child = spawn(process.execPath, ['-e', alive ? 'setInterval(()=>{},1000)' : `process.exit(${code})`], { stdio: 'ignore', windowsHide: true });
  children.add(child); let closes = 0;
  child.once('exit', () => children.delete(child));
  return { child, closes: () => closes, process: () => child, close: async () => { closes++; if (closeError) throw closeError; } };
}
async function reap(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await withTimeout(exited, 3000);
}
let harnessError = null;
withTimeout((async () => {
  const parserDirectory = path.join(__dirname, '../cloud/site/node_modules/vitest/dist/chunks');
  const parserNames = fs.readdirSync(parserDirectory).filter(name => /^acorn\..+\.js$/.test(name));
  assert.equal(parserNames.length, 1, 'The installed test runner must provide one JavaScript parser');
  const parserPath = path.join(parserDirectory, parserNames[0]);
  parseJavaScript = (await import(pathToFileURL(parserPath).href)).p;
  assert.equal(typeof parseJavaScript, 'function');
  parserEvidence = { path: parserPath, sha256: digest(fs.readFileSync(parserPath)) };
  for (const [expected, incorrect] of [[2.5, 12.5], [5, 15], [0, 10]]) {
    const payments = expected === 2.5 ? [2.5] : [2.5, 2.5], returns = expected === 0 ? [5] : [];
    await check('onboarding-exact-' + expected, async () => { await onboardingPage('$ ' + expected.toFixed(2), payments, returns)(expected); });
    await check('onboarding-rejects-substring-' + incorrect, async () => { await assert.rejects(onboardingPage('$ ' + incorrect.toFixed(2), payments, returns)(expected)); });
    await check('onboarding-rejects-wrong-snapshot-' + incorrect, async () => { await assert.rejects(onboardingPage('$ ' + expected.toFixed(2), [incorrect], returns)(expected)); });
  }
  for (const options of [{ missingField: true }, { duplicate: true }, { missingStrong: true }, { label: '累计收款' }]) {
    await check('onboarding-rejects-field-' + Object.keys(options)[0], async () => { await assert.rejects(onboardingPage('$ 5.00', [2.5, 2.5], [], options)(5)); });
  }
  await check('onboarding-rejects-rewritten-first-payment-at-equal-total', async () => {
    await assert.rejects(onboardingPage('$ 5.00', [1, 4])(5));
    await assert.rejects(onboardingPage('$ 0.00', [1, 4], [5])(0));
  });
  await check('onboarding-rejects-missing-order-and-empty-zero-ledger', async () => {
    await assert.rejects(onboardingPage('$ 0.00', [], [], { noOrder: true })(0));
  });
  for (const view of JSON.parse(viewsLiteral)) await check('matrix-required-nav-' + view, async () => {
    const h = matrixRuntime(); await h.open(view); assert.equal(h.clicks(), 1);
  });
  for (const count of [0, 2]) await check('matrix-rejects-nav-count-' + count, async () => {
    const h = matrixRuntime(count); await assert.rejects(h.open('cart')); assert.equal(h.clicks(), 0);
  });
  await check('matrix-complete-95-unique-measurements', async () => { const h = matrixRuntime(); assert.equal(h.rows.length, 95); h.coverage(h.rows); });
  for (const change of ['missing', 'duplicate', 'unexpected']) await check('matrix-rejects-' + change + '-coverage', async () => {
    const h = matrixRuntime(), rows = h.rows.slice();
    if (change === 'missing') rows.splice(0, 1);
    if (change === 'duplicate') rows[0] = rows[1];
    if (change === 'unexpected') rows[0] = { viewport: 'other', view: 'catalog' };
    assert.throws(() => h.coverage(rows));
  });
  await check('cloud-normal-main-exit-closes-before-restart', async () => {
    const app = childApplication(0), h = cloudRuntime(); await h.close(app);
    assert.equal(app.child.exitCode, 0); assert.equal(app.closes(), 1); assert.deepEqual(h.timeouts, [15000]);
  });
  await check('cloud-nonzero-main-exit-blocks-restart', async () => {
    const app = childApplication(17), h = cloudRuntime(); await assert.rejects(h.close(app));
    assert.equal(app.child.exitCode, 17); assert.equal(app.closes(), 0); assert.equal(app.child.listenerCount('exit'), 0);
  });
  await check('cloud-live-main-blocks-restart-and-removes-listener', async () => {
    const app = childApplication(0, true), h = cloudRuntime(80);
    try { await assert.rejects(h.close(app), error => error.code === 'TEST_CLEANUP_TIMEOUT');
      assert.equal(app.child.exitCode, null); assert.equal(app.closes(), 0); assert.equal(app.child.listenerCount('exit'), 1);
    } finally { await reap(app.child); }
  });
  await check('cloud-missing-main-handle-blocks-restart', async () => { await assert.rejects(cloudRuntime().close({ process: () => null })); });
  await check('cloud-close-failure-blocks-restart', async () => {
    const app = childApplication(0, false, new Error('CLOSE_REJECTED'));
    await assert.rejects(cloudRuntime().close(app), /CLOSE_REJECTED/); assert.equal(app.closes(), 1);
  });
  async function executeValidationCalls(bodySources) {
    function calls(source, names) {
      const found = [], bindings = {}, ast = parseJavaScript(source, { ecmaVersion: 'latest', sourceType: 'script' });
      if (!Array.isArray(names)) names = [names];
      function visit(node, parents = []) {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && names.includes(node.callee.name)) found.push({ node, parents });
        if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') (bindings[node.id.name] ||= []).push({ node, parents });
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(child => { if (child?.type) visit(child, [...parents, node]); });
          else if (value?.type) visit(value, [...parents, node]);
        }
      }
      visit(ast); found.bindings = bindings; return found;
    }
    function declarationBlock(found, name) {
      assert.equal(found.bindings[name]?.length, 1, 'Expected one original ' + name + ' declaration');
      const block = found.bindings[name][0].parents.at(-2);
      assert.equal(block.type, 'BlockStatement'); return block;
    }
    function directStatement(call, awaited, blockOwner) {
      const parents = call.parents, offset = awaited ? 2 : 1;
      if (awaited) assert.equal(parents.at(-1).type, 'AwaitExpression');
      const statement = parents.at(-offset), block = parents.at(-offset - 1), owner = parents.at(-offset - 2);
      assert.equal(statement.type, 'ExpressionStatement'); assert.equal(block.type, 'BlockStatement'); assert.equal(owner.type, blockOwner);
      return { statement, block, owner };
    }
    const onboarding = bodySources['onboarding-test.js'];
    const start = onboarding.indexOf('const advancedOrderNo = '), end = onboarding.indexOf('const advancedAfter = ', start);
    assert(start >= 0 && end > start);
    const allCommissionCalls = calls(onboarding, 'assertAdvancedCommission');
    const commissionBlock = declarationBlock(allCommissionCalls, 'advancedOrderNo');
    const commissionNodes = allCommissionCalls.filter(call => call.node.start > start && call.node.end < end);
    assert.equal(commissionNodes.length, 3);
    const commissionLines = commissionNodes.map(call => { const { statement, block } = directStatement(call, true, 'TryStatement');
      assert.equal(block, commissionBlock, 'Commission validation must execute in the original order scope'); return onboarding.slice(statement.start, statement.end); });
    const commissionCalls = [];
    await vm.runInNewContext('(async()=>{\n' + commissionLines.join('\n') + '\n})()', {
      page: {}, advancedOrderNo: 'ORDER', assertAdvancedCommission: async (_page, amount, orderNo) => commissionCalls.push([amount, orderNo]) });
    assert.deepEqual(commissionCalls, [[2.5, 'ORDER'], [5, 'ORDER'], [0, 'ORDER']]);
    const matrix = bodySources['mobile-display-matrix-test.js'];
    const allMatrixCalls = calls(matrix, ['openView', 'assertMatrixCoverage']);
    const matrixBlock = declarationBlock(allMatrixCalls, 'results');
    const navCall = allMatrixCalls.filter(call => call.node.callee.name === 'openView' && call.node.arguments[1]?.name === 'view');
    assert.equal(navCall.length, 1);
    const { owner: loopNode } = directStatement(navCall[0], true, 'ForOfStatement');
    assert.equal(loopNode.right.name, 'EXPECTED_VIEWS');
    const loopIndex = navCall[0].parents.indexOf(loopNode), viewportBlock = navCall[0].parents[loopIndex - 1], viewportLoop = navCall[0].parents[loopIndex - 2];
    assert.equal(viewportBlock.type, 'BlockStatement'); assert.equal(viewportLoop.type, 'ForOfStatement');
    assert.equal(viewportLoop.right.name, 'MATRIX'); assert.equal(navCall[0].parents[loopIndex - 3], matrixBlock);
    const loop = matrix.slice(loopNode.start, loopNode.end);
    const coverageNodes = allMatrixCalls.filter(call => call.node.callee.name === 'assertMatrixCoverage' && call.node.arguments[0]?.name === 'results');
    assert.equal(coverageNodes.length, 1);
    const coverageLines = coverageNodes.map(call => { const { statement, block } = directStatement(call, false, 'TryStatement');
      assert.equal(block, matrixBlock, 'Coverage validation must execute in the original results scope'); return matrix.slice(statement.start, statement.end); });
    const matrixCalls = [], h = matrixRuntime(); let coverageCalls = 0;
    for (const viewport of vm.runInNewContext('(' + matrixLiteral + ')')) await vm.runInNewContext('(async()=>{\n' + loop + '\n})()', {
      EXPECTED_VIEWS: JSON.parse(viewsLiteral), viewport, screenshotDir: '', results: h.rows.slice(0, 0), page: {},
      openView: async (_page, view) => matrixCalls.push(`${viewport.label}:${view}`), renderedMetrics: async () => ({}), assertRendered() {} });
    assert.equal(matrixCalls.length, 95); assert.equal(new Set(matrixCalls).size, 95);
    await vm.runInNewContext('(async()=>{\n' + coverageLines.join('\n') + '\n})()', {
      results: h.rows, assertMatrixCoverage: rows => { coverageCalls++; h.coverage(rows); } });
    assert.equal(coverageCalls, 1);
    const cloud = bodySources['cloud-desktop-gate-test.js'];
    const suspendedCalls = calls(cloud, 'closeSuspendedApplication'); assert.equal(suspendedCalls.length, 1);
    const { statement, block } = directStatement(suspendedCalls[0], true, 'TryStatement');
    assert.equal(block, declarationBlock(suspendedCalls, 'runtimeClosed'), 'Shutdown validation must execute in the original runtime scope');
    const closeIndex = block.body.indexOf(statement), previous = block.body[closeIndex - 1], next = block.body[closeIndex + 1];
    assert.equal(previous.expression?.type, 'AwaitExpression'); assert.equal(previous.expression.argument.name, 'runtimeClosed');
    assert.equal(next.expression?.type, 'AssignmentExpression'); assert.equal(next.expression.left.name, 'app'); assert.equal(next.expression.right.value, null);
    const closeCalls = [], app = {};
    const context = { app, runtimeClosed: Promise.resolve(), closeSuspendedApplication: async value => closeCalls.push(value) };
    await vm.runInNewContext('(async()=>{\n' + cloud.slice(previous.start, next.end) + '\n})()', context);
    assert.deepEqual(closeCalls, [app]); assert.equal(context.app, null);
  }
  await check('actual-test-bodies-execute-validators', async () => { await executeValidationCalls(sources); });
  await check('commented-validator-calls-cannot-certify-coverage', async () => {
    const disabled = { ...sources };
    disabled['onboarding-test.js'] = disabled['onboarding-test.js'].replace(/^(\s*)(await assertAdvancedCommission\(page,[^\n]*)/gm, '$1// $2');
    disabled['mobile-display-matrix-test.js'] = disabled['mobile-display-matrix-test.js']
      .replace(/^(\s*)(await openView\(page, view\);)/gm, '$1// $2')
      .replace(/^(\s*)(assertMatrixCoverage\(results\);)/gm, '$1// $2');
    await assert.rejects(executeValidationCalls(disabled));
    await assert.rejects(executeValidationCalls({ ...sources, 'mobile-display-matrix-test.js': disabled['mobile-display-matrix-test.js'] }));
    const cloudDisabled = sources['cloud-desktop-gate-test.js'].replace(/^(\s*)(await closeSuspendedApplication\(app\);)/gm, '$1// $2');
    await assert.rejects(executeValidationCalls({ ...sources, 'cloud-desktop-gate-test.js': cloudDisabled }));
  });
  for (const mode of ['block-comment', 'template-string']) await check(mode + '-validator-text-cannot-certify-coverage', async () => {
    const wrap = value => mode === 'block-comment' ? '/*\n' + value + '\n*/' : 'const unused = `\n' + value + '\n`;';
    const onboardingDisabled = sources['onboarding-test.js'].replace(/^(\s*)(await assertAdvancedCommission\(page,[^\n]*)/gm, (_all, spaces, call) => spaces + wrap(call));
    const matrixDisabled = matrixSource.replace(/^(\s*)(assertMatrixCoverage\(results\);)/gm, (_all, spaces, call) => spaces + wrap(call));
    await assert.rejects(executeValidationCalls({ ...sources, 'onboarding-test.js': onboardingDisabled }));
    await assert.rejects(executeValidationCalls({ ...sources, 'mobile-display-matrix-test.js': matrixDisabled }));
  });
  await check('unused-function-validator-calls-cannot-certify-coverage', async () => {
    let index = 0;
    const wrap = call => `async function unused${index++}() { try { ${call} } finally {} }`;
    const onboardingDisabled = sources['onboarding-test.js'].replace(/^(\s*)(await assertAdvancedCommission\(page,[^\n]*)/gm, (_all, spaces, call) => spaces + wrap(call));
    const matrixDisabled = matrixSource.replace(/^(\s*)(assertMatrixCoverage\(results\);)/gm, (_all, spaces, call) => spaces + wrap(call));
    await assert.rejects(executeValidationCalls({ ...sources, 'onboarding-test.js': onboardingDisabled }));
    await assert.rejects(executeValidationCalls({ ...sources, 'mobile-display-matrix-test.js': matrixDisabled }));
  });
  await check('upgrade-owner-fatal-preserves-code-path-and-stops-wait', async () => {
    const h = upgradeRuntime(), file = path.join(output, 'owner-failed.json'), owner = { output: file };
    const result = { ok: false, error: 'Original committed-marker read failed', code: 'UPDATE_COMMIT_MARKER_READ_FAILED' };
    fs.writeFileSync(file, JSON.stringify(result)); let attempts = 0;
    await assert.rejects(h.ctx.wait(() => { attempts++; return h.ctx.assertOwnerResultHealthy(owner); }, 500), error => {
      assert.equal(error.audit26OwnerFatal, true); assert.equal(error.message, result.error); assert.equal(error.code, result.code);
      assert.equal(error.ownerResultPath, file); assert.equal(JSON.stringify(error.ownerResult), JSON.stringify(result)); return true;
    });
    assert.equal(attempts, 1, 'Explicit owner rejection must stop immediately');
  });
  await check('upgrade-missing-split-and-complete-owner-results-remain-distinct', async () => {
    const h = upgradeRuntime(), file = path.join(output, 'owner-split.json'), owner = { output: file, proc: { exitCode: null } };
    assert.equal(h.ctx.assertOwnerResultHealthy(owner), null);
    fs.writeFileSync(file, '{'); assert.equal(h.ctx.assertOwnerResultHealthy(owner), null);
    fs.writeFileSync(file, JSON.stringify({ ok: true, result: { ok: true } })); assert.equal(h.ctx.assertOwnerResultHealthy(owner).ok, true);
    fs.writeFileSync(file, JSON.stringify({ ok: false, error: 'Owner original failure' }));
    assert.throws(() => h.ctx.assertOwnerResultHealthy(owner), error => error.audit26OwnerFatal && error.message === 'Owner original failure' && error.ownerResultPath === file);
    fs.writeFileSync(file, JSON.stringify({ ok: 'true' })); assert.throws(() => h.ctx.assertOwnerResultHealthy(owner), error => error.code === 'AUDIT26_OWNER_RESULT_INVALID');
  });
  await check('upgrade-connect-retains-fetch-errors-and-waits-for-real-page', async () => {
    const file = path.join(output, 'owner-connect.json'), owner = { output: file, proc: { exitCode: null } };
    const short = h => { const wait = h.ctx.wait; h.ctx.wait = check => wait(check, 30); };
    const failed = upgradeRuntime(); short(failed); let fetches = 0;
    fs.writeFileSync(file, JSON.stringify({ ok: false, error: 'OWNER_FATAL_FIRST', code: 'OWNER_CODE' }));
    failed.ctx.fetch = async () => { fetches++; throw Error('FETCH_MUST_NOT_RUN'); };
    await assert.rejects(failed.connect(owner), error => error.audit26OwnerFatal && error.message === 'OWNER_FATAL_FIRST' && error.code === 'OWNER_CODE'); assert.equal(fetches, 0);
    fs.writeFileSync(file, '{'); const ordinary = upgradeRuntime(); short(ordinary); const fetchError = Error('FETCH_CONNECTION_FAILURE');
    ordinary.ctx.fetch = async () => { throw fetchError; }; await assert.rejects(ordinary.connect(owner), error => error === fetchError);
    const pending = upgradeRuntime(); short(pending); pending.ctx.chromium = { connectOverCDP: async () => ({ contexts: () => [{ pages: () => [] }] }) };
    await assert.rejects(pending.connect(owner), /Timed out waiting/);
    const delayed = upgradeRuntime(); const wait = delayed.ctx.wait; delayed.ctx.wait = check => wait(check, 500); let requests = 0;
    delayed.ctx.fetch = async () => { if (++requests === 1) throw fetchError; return { json: async () => ({ webSocketDebuggerUrl: 'ws://isolated' }) }; };
    const completeOwner = setTimeout(() => fs.writeFileSync(file, JSON.stringify({ ok: true, result: { ok: true } })), 20);
    try { assert.equal(await delayed.connect(owner), delayed.page); assert.equal(requests, 2); } finally { clearTimeout(completeOwner); }
  });
  await check('upgrade-all-four-connections-bind-correct-original-owners', async () => {
    const source = sources['audit26-upgrade-runtime-test.cjs']; validateUpgradeOwnerBindings(source);
    assert.throws(() => validateUpgradeOwnerBindings(source.replace('connect(retried)', 'connect(first)')));
    assert.throws(() => validateUpgradeOwnerBindings(source.replace('connect(next)', 'connect()')));
    assert.throws(() => validateUpgradeOwnerBindings(source.replace('assertOwnerResultHealthy(owner);', '/* assertOwnerResultHealthy(owner); */')));
    assert.throws(() => validateUpgradeOwnerBindings(source.replace('assertOwnerResultHealthy(owner);', 'function unusedOwnerCheck() { assertOwnerResultHealthy(owner); }')));
  });
})(), 30000).catch(error => { harnessError = error?.stack || String(error); process.exitCode = 1; }).finally(async () => {
  for (const child of children) { try { await reap(child); } catch (error) { harnessError ||= error.stack; process.exitCode = 1; } }
  const after = Object.fromEntries(Object.keys(sources).map(name => [name, digest(fs.readFileSync(path.join(__dirname, name), 'utf8'))]));
  const sourceFrozen = Object.keys(hashes).every(name => hashes[name] === after[name]), complete = cases.length === 40 && !harnessError;
  if (!complete || !sourceFrozen) process.exitCode = 1;
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ hashes, after, parserEvidence, complete, sourceFrozen, cases, harnessError,
    qualification: 'Actual test helper functions in isolated DOM/navigation models and real Node child processes; no GUI, Electron or business database certification.' }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ output, cases: cases.length, complete, sourceFrozen, harnessError }));
});
