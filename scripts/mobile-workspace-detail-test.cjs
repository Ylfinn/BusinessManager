'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { withTimeout, finalizeTestResources, closeTestApplication, stopTestProcessTree } = require(path.join(path.resolve(process.env.BUSINESS_MANAGER_WORKSPACE_DETAIL_REPOSITORY || path.join(__dirname, '..')), 'scripts/test-paths.js'));
const repository = path.resolve(process.env.BUSINESS_MANAGER_WORKSPACE_DETAIL_REPOSITORY || path.join(__dirname, '..'));
const argument = (name, fallback) => { const index = process.argv.indexOf(name); return path.resolve(index >= 0 ? process.argv[index + 1] : fallback); };
const workspacePath = argument('--workspace', path.join(repository, 'scripts/mobile-workspace-test.js'));
const mobilePath = argument('--mobile-source', path.join(repository, 'src/mobile/mobile.js'));
const previewPath = argument('--preview-source', path.join(repository, 'scripts/interface-preview.js'));
const evidence = argument('--output', fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-workspace-detail-validation-')));
fs.mkdirSync(evidence, { recursive: true });
const mobileBytes = fs.readFileSync(mobilePath);
const candidateBytes = fs.readFileSync(workspacePath);
const previewBytes = fs.readFileSync(previewPath);
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const mobile = mobileBytes.toString('utf8');
const candidate = candidateBytes.toString('utf8');
function block(source, start, end) {
  const at = source.indexOf(start), until = source.indexOf(end, at + start.length);
  assert(at >= 0 && until > at, 'Actual source block must be unique and present: ' + start);
  assert.equal(source.lastIndexOf(start), at);
  return source.slice(at, until);
}
let helper;
const implementation = block(mobile, '  function nextMobileRequestId(key) {', '  const icons =')
  + block(mobile, '  function customerById(value) {', '  function ordersForCustomer(')
  + block(mobile, '  function renderCustomers() {', '  function refreshCustomerList(')
  + block(mobile, '  function renderCustomerDetail(customer) {', '  function filteredOrders(');
const extracted = [{ name: 'request/customer/handler/render blocks', sourceSha256: hash(mobileBytes), extractedSha256: hash(implementation) }];
const cases = [];
const activeTimers = new Set();
let parserEvidence;
const schedule = (fn, ms) => { const timer = setTimeout(() => { activeTimers.delete(timer); fn(); }, ms); activeTimers.add(timer); return timer; };

function fixture(options = {}) {
  const row = { id: 12002, name: '第二客户', phone: '', recentOrders: [] };
  const state = { view: 'customers', customers: [row], orderDetail: null, selectedCustomerDetailId: 0,
    selectedCustomerDetail: '', selectedCustomerRecord: null, customerServerPaged: false };
  const record = { requests: [], renderCalls: 0, clicks: 0, waitedLayout: false, responseWaitRegisteredBeforeClick: false, errors: [], historyPushes: 0, heading: null, selected: null, html: '' };
  let detailResolve, detailReject, responseWaiter;
  const detailButton = { dataset: { customerId: String(options.buttonId ?? row.id), customerDetail: row.name } };
  const root = { querySelectorAll(selector) { if (selector === '[data-order-customer-id]') return []; assert.equal(selector, '[data-customer-detail]'); return [detailButton]; } };
  const document = { documentElement: { dataset: { mobileLayout: options.layout || 'landscape' } }, querySelector(selector) {
    if (selector === '.content') return { dataset: { view: state.view } };
    if (selector === '.customer-card.is-selected') return record.selected;
    if (selector === '.detail-pane .detail-card h2') return record.heading;
    throw Error('Unexpected DOM query: ' + selector);
  } };
  const context = { state, app: root, sessionEpoch: 1, mobileRequestIds: {}, Number, encodeURIComponent,
    text: x => x == null ? '' : String(x), escapeHtml: x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;'),
    t: x => x, localLabel: x => x, money: x => String(x ?? 0), currencyMoney: x => String(x ?? 0), currencyMoneyFor: x => String(x ?? 0),
    sampleQuantityText: x => String(x), icon: () => '', canViewCustomers: () => true, canViewOrders: () => false,
    canOrder: () => true, filteredCustomers: () => state.customers, isLandscape: () => document.documentElement.dataset.mobileLayout === 'landscape',
    renderSearchBox: () => '', mobileWindowPrevious: () => '', mobileWindowNextLabel: () => '', renderMe: () => '', renderOrderDetail: () => '',
    setError: e => record.errors.push(e.message || String(e)), pushMobileHistory: () => record.historyPushes++,
    api(url) { record.requests.push(url); return new Promise((yes, no) => { detailResolve = yes; detailReject = no; }); },
    render() {
      record.renderCalls++;
      record.html = context.renderCustomers();
      const heading = /<aside class="detail-pane"[^]*?<h2>([^<]*)<\/h2>/.exec(record.html);
      record.heading = heading && !options.suppressHeading ? { textContent: options.headingName ?? heading[1] } : null;
      const selected = /<article class="customer-card is-selected" data-mobile-row="([^"]+)"/.exec(record.html);
      record.selected = selected ? { dataset: { mobileRow: selected[1] } } : null;
    },
  };
  vm.createContext(context);
  vm.runInContext(implementation, context);
  context.bindCustomerResultEvents(root);

  function boundedPoll(check, label) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      function poll() {
        try { if (check()) { resolve(true); return; } } catch (e) { reject(e); return; }
        if (Date.now() - started >= 70) { const e = Error('MODEL_TIMEOUT: ' + label); e.code = 'MODEL_TIMEOUT'; reject(e); return; }
        schedule(poll, 2);
      }
      poll();
    });
  }
  const response = {
    url: () => 'http://127.0.0.1/mobile/customers?customerId=' + (options.responseId ?? row.id) + '&page=1&pageSize=' + (options.pageSize ?? 1),
    request: () => ({ method: () => 'GET' }), ok: () => options.responseOk !== false,
    json: async () => ({ customers: options.payloadCustomers ?? [row] }),
  };
  const page = {
    locator(selector) {
      if (selector === '[data-customer-detail]') return { first: () => ({
        getAttribute: async name => name === 'data-customer-id' ? detailButton.dataset.customerId : detailButton.dataset.customerDetail,
        click: async () => {
          record.clicks++;
          record.waitedLayout = document.documentElement.dataset.mobileLayout === 'landscape';
          record.responseWaitRegisteredBeforeClick = !!responseWaiter;
          // Browser click dispatches the actual async handler and does not await its returned Promise.
          record.handlerWork = detailButton.onclick();
          if (options.onClick) options.onClick(context, record);
          if (!options.pending) schedule(() => {
            if (responseWaiter?.predicate(response)) responseWaiter.resolve(response);
            detailResolve({ customers: options.payloadCustomers ?? [row] });
          }, options.delay ?? 10);
        },
      }) };
      if (selector === '.detail-pane .detail-card h2') return {
        isVisible: async () => !!record.heading && options.hiddenHeading !== true,
        waitFor: async ({ state: visible }) => { assert.equal(visible, 'visible'); await boundedPoll(() => !!record.heading && options.hiddenHeading !== true, 'visible heading'); },
        innerText: async () => { assert(record.heading); return record.heading.textContent; },
      };
      throw Error('Unexpected locator: ' + selector);
    },
    waitForFunction: async (fn, args) => boundedPoll(() => vm.runInNewContext('(' + fn.toString() + ')(args)', { document, args }), 'DOM predicate'),
    waitForResponse: predicate => new Promise((resolve, reject) => {
      responseWaiter = { predicate, resolve };
      schedule(() => reject(Object.assign(Error('MODEL_TIMEOUT: customer response'), { code: 'MODEL_TIMEOUT' })), 75);
    }),
  };
  const helperContext = { assert, URL, Number, page };
  vm.createContext(helperContext); vm.runInContext(helper, helperContext);
  return { row, state, context, document, record, page, run: () => helperContext.openCustomerDetail(page),
    resolve: value => detailResolve(value), reject: value => detailReject(value), response };
}
async function check(name, work) { const details = await work(); cases.push({ name, passed: true, details }); }

function lifecycleContext(resourceSource, { timeoutCap = 80, files = { one: 'original' }, writeFails = false } = {}) {
  const calls = [], localTimers = new Set();
  const actualTimeout = (promise, ms) => withTimeout(promise, Math.min(ms, timeoutCap));
  const ctx = {
    assert, Promise, Error, Object, AggregateError, console: { error: (...args) => calls.push(['error', String(args[0])]) },
    withTimeout: actualTimeout, finalizeTestResources,
    sourceFiles: Object.keys(files), sourceBefore: Object.fromEntries(Object.entries(files).map(([file, value]) => [file, hash(value)])),
    sourceDigest: file => hash(files[file]), fs: { writeFileSync: () => { if (writeFails) throw Error('RECEIPT_WRITE_FAILURE'); calls.push(['receipt']); } },
    path, shots: 'isolated-shots', calls,
  };
  vm.createContext(ctx); vm.runInContext(resourceSource, ctx);
  return { ctx, calls, files, schedule: (fn, ms) => { const timer = schedule(fn, ms); localTimers.add(timer); return timer; } };
}

let deadlineTimer;
const deadline = new Promise((_, reject) => { deadlineTimer = setTimeout(() => reject(Object.assign(Error('Workspace detail validator exceeded 30000 ms'), { code: 'WORKSPACE_DETAIL_VALIDATOR_TIMEOUT' })), 30000); });
Promise.race([(async () => {
  await Promise.resolve();
  const parserDirectory = path.join(repository, 'cloud/site/node_modules/vitest/dist/chunks');
  const parserNames = fs.readdirSync(parserDirectory).filter(name => /^acorn\..+\.js$/.test(name));
  assert.equal(parserNames.length, 1, 'One installed JavaScript parser is required');
  const parserPath = path.join(parserDirectory, parserNames[0]);
  const parse = (await import(pathToFileURL(parserPath).href)).p;
  parserEvidence = { path: parserPath, sha256: hash(fs.readFileSync(parserPath)), implementationReviewed: false };
  const ast = parse(candidate, { ecmaVersion: 'latest', sourceType: 'script' });
  const declarations = ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === 'openCustomerDetail');
  assert.equal(declarations.length, 1, 'The actual workspace body must have one top-level detail helper');
  assert(declarations[0].async, 'The actual detail helper must be async');
  const calls = [];
  function visit(node, parents = []) {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'openCustomerDetail') calls.push({ node, parents });
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => { if (child?.type) visit(child, [...parents, node]); });
      else if (value?.type) visit(value, [...parents, node]);
    }
  }
  visit(ast);
  assert.equal(calls.length, 1, 'The workspace body must actually call detail validation once');
  const call = calls[0], parents = call.parents;
  assert.equal(call.node.arguments[0]?.name, 'page');
  assert.equal(parents.at(-1).type, 'AwaitExpression');
  assert.equal(parents.at(-2).type, 'ExpressionStatement');
  assert.equal(parents.at(-3).type, 'BlockStatement');
  const actorLoop = parents.at(-4);
  assert.equal(actorLoop.type, 'ForOfStatement', 'Detail validation must execute directly in the original actor loop');
  assert.equal(actorLoop.left.declarations[0].id.type, 'ArrayPattern');
  assert.deepEqual(actorLoop.left.declarations[0].id.elements.map(node => node.name), ['type', 'account']);
  assert.equal(actorLoop.right.type, 'ArrayExpression');
  assert.deepEqual(actorLoop.right.elements.map(node => node.elements.map(item => item.value)), [['salesRep', '示例业务员'], ['user', 'preview-reader']]);
  const actorBody = parents.at(-5), resourceBody = parents.at(-6), resourceCall = parents.at(-7);
  assert.equal(actorBody.type, 'BlockStatement');
  assert.equal(resourceBody.type, 'ArrowFunctionExpression');
  assert(resourceBody.async);
  assert.equal(resourceCall.type, 'CallExpression');
  assert.equal(resourceCall.callee.name, 'runWorkspaceResources');
  assert.equal(resourceCall.arguments[0], resourceBody);
  assert.equal(resourceBody.params[0].name, 'own');
  assert.equal(parents.at(-8).type, 'AwaitExpression');
  const resourceStatement = parents.at(-9);
  assert.equal(resourceStatement.type, 'ExpressionStatement');
  const owner = parents.at(-10);
  assert.equal(owner.type, 'BlockStatement');
  const functionOwner = parents.at(-11), immediateCall = parents.at(-12);
  assert.equal(functionOwner.type, 'ArrowFunctionExpression');
  assert(functionOwner.async);
  assert.equal(functionOwner.params.length, 0, 'Original invoked workspace function has no parameters');
  assert.equal(immediateCall.type, 'CallExpression');
  assert.equal(immediateCall.callee, functionOwner, 'The actor loop must execute in the actual invoked workspace body');
  assert.equal(immediateCall.arguments.length, 0);
  assert.equal(parents.length, 16, 'Workspace validator call must be rooted in the original top-level invocation');
  const catchMember = parents[3], catchCall = parents[2], topStatement = parents[1];
  assert.equal(parents[0].type, 'Program');
  assert.equal(topStatement.type, 'ExpressionStatement');
  assert.equal(topStatement.expression, catchCall);
  assert.equal(catchCall.type, 'CallExpression');
  assert.equal(catchCall.callee, catchMember);
  assert.equal(catchMember.type, 'MemberExpression');
  assert.equal(catchMember.object, immediateCall);
  assert.equal(catchMember.computed, false);
  assert.equal(catchMember.property.name, 'catch');
  assert.equal(catchCall.arguments.length, 1);
  assert.equal(catchCall.arguments[0].type, 'ArrowFunctionExpression');
  // This is a narrow source contract, not a general control-flow proof: reject
  // inserted abrupt exits in the three original directly executed body scopes.
  function rejectAbruptBefore(statements, target, label) {
    const index = target ? statements.indexOf(target) : statements.length;
    assert(index >= 0, label + ' must contain its original target');
    const visitPrior = statement => {
      if (!statement?.type) return;
      if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(statement.type)) return;
      assert(!['ReturnStatement', 'ThrowStatement', 'ContinueStatement', 'BreakStatement'].includes(statement.type),
        label + ' cannot skip required detail validation through an abrupt exit');
      for (const value of Object.values(statement)) {
        if (Array.isArray(value)) value.forEach(visitPrior);
        else if (value?.type) visitPrior(value);
      }
    };
    statements.slice(0, index).forEach(visitPrior);
  }
  rejectAbruptBefore(parents.at(-3).body, parents.at(-2), 'Original actor block');
  rejectAbruptBefore(actorBody.body, actorLoop, 'Original owned resource body');
  rejectAbruptBefore(owner.body, resourceStatement, 'Original invoked workspace body');
  const resourceDeclarations = ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === 'runWorkspaceResources');
  assert.equal(resourceDeclarations.length, 1, 'Resource owner must be the actual top-level helper');
  const resourceSource = candidate.slice(resourceDeclarations[0].start, resourceDeclarations[0].end);
  assert(resourceSource.includes('body(own)'), 'Actual owner must invoke the original callback');
  assert(resourceSource.includes('await finalizeTestResources'), 'Actual owner must await shared resource finalization');
  const requiredBindings = new Set(['runWorkspaceResources', 'openCustomerDetail', 'verifyCompanyBrowserIsolation', 'saveWorkspaceReceipt']);
  function bindingIdentifiers(pattern) {
    if (!pattern) return [];
    if (pattern.type === 'Identifier') return [pattern.name];
    if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap(property => bindingIdentifiers(property.type === 'RestElement' ? property.argument : property.value));
    if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingIdentifiers);
    if (pattern.type === 'RestElement') return bindingIdentifiers(pattern.argument);
    if (pattern.type === 'AssignmentPattern') return bindingIdentifiers(pattern.left);
    return [];
  }
  const rejectBindingPattern = pattern => { for (const name of bindingIdentifiers(pattern)) assert(!requiredBindings.has(name), 'Required helper binding cannot be shadowed or reassigned'); };
  function rejectShadow(node) {
    if (!node?.type) return;
    if (node.type === 'VariableDeclarator') rejectBindingPattern(node.id);
    if (node.type === 'AssignmentExpression') rejectBindingPattern(node.left);
    if (['ForOfStatement', 'ForInStatement'].includes(node.type) && node.left.type !== 'VariableDeclaration') rejectBindingPattern(node.left);
    if (node.type === 'UpdateExpression') rejectBindingPattern(node.argument);
    if (node.type === 'CatchClause') rejectBindingPattern(node.param);
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id) assert(!requiredBindings.has(node.id.name), 'Required helper declaration cannot be shadowed');
      node.params.forEach(rejectBindingPattern);
    }
    for (const value of Object.values(node)) { if (Array.isArray(value)) value.forEach(rejectShadow); else if (value?.type) rejectShadow(value); }
  }
  rejectShadow(owner);
  for (const topLevel of ast.body) {
    if (topLevel.type === 'FunctionDeclaration' && requiredBindings.has(topLevel.id?.name)) {
      topLevel.params.forEach(rejectBindingPattern);
      rejectShadow(topLevel.body);
    } else rejectShadow(topLevel);
  }
  const isolationDeclarations = ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === 'verifyCompanyBrowserIsolation');
  assert.equal(isolationDeclarations.length, 1);
  rejectShadow(isolationDeclarations[0].body);
  const isolationSource = candidate.slice(isolationDeclarations[0].start, isolationDeclarations[0].end);
  const lifecycleReceipt = owner.body.find(statement => candidate.slice(statement.start, statement.end) === 'saveWorkspaceReceipt();');
  const lifecyclePass = owner.body.find(statement => candidate.slice(statement.start, statement.end) === 'console.log("MOBILE_WORKSPACE_TEST_PASS " + shots);');
  assert(lifecycleReceipt && lifecyclePass, 'Actual receipt and PASS statements must remain in the invoked body');
  assert(owner.body.indexOf(resourceStatement) < owner.body.indexOf(lifecycleReceipt));
  assert(owner.body.indexOf(lifecycleReceipt) < owner.body.indexOf(lifecyclePass));
  const receiptDeclarations = ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === 'saveWorkspaceReceipt');
  assert.equal(receiptDeclarations.length, 1);
  const receiptSource = candidate.slice(receiptDeclarations[0].start, receiptDeclarations[0].end);
  const identityDeclarations = ast.body.filter(statement => statement.type === 'VariableDeclaration' && statement.declarations.some(declaration => ['sourceFiles', 'sourceDigest', 'sourceBefore'].includes(declaration.id.name)));
  assert.equal(identityDeclarations.length, 3, 'Actual source identity declarations must remain at Program level');
  const identitySource = identityDeclarations.map(statement => candidate.slice(statement.start, statement.end)).join('\n');
  const identityFiles = ['test', 'src/mobile/mobile.js', 'src/mobile/mobile.css', 'src/mobile/workspace.css',
    'src/mobile-server.js', 'src/shared/mobile-order.js', 'src/store/order-list-summary.js', 'scripts/test-paths.js', 'scripts/interface-preview.js'];
  await check('actual-source-identity-includes-preview-producer', async () => {
    const files = Object.fromEntries(identityFiles.map(file => [file, 'before']));
    const context = { __filename: 'test', __dirname: 'scripts', path: path.posix, crypto, fs: { readFileSync: file => files[file] }, assert };
    vm.createContext(context); vm.runInContext(identitySource + '\nthis.identityFiles = sourceFiles;', context);
    assert.deepEqual(Array.from(context.identityFiles), Object.keys(files), 'The actual receipt must bind the preview, styles, server and shared business sources');
    return { sourceFiles: Array.from(context.identityFiles) };
  });
  const browserDeclaration = actorBody.body.find(statement => statement.type === 'VariableDeclaration' && statement.declarations.some(declaration => declaration.id.name === 'browserServer'));
  assert(browserDeclaration, 'Actual browser-server ownership is required');
  const browserOwn = browserDeclaration.declarations[0].init.argument;
  assert.equal(browserOwn.callee.name, 'own');
  assert.equal(browserOwn.arguments[0].value, 'browser server');
  const browserAcquisition = browserOwn.arguments[1], browserCloser = browserOwn.arguments[2];
  assert.equal(browserAcquisition.body.callee.object.name, 'chromium');
  assert.equal(browserAcquisition.body.callee.property.name, 'launchServer');
  const launchOptions = Object.fromEntries(browserAcquisition.body.arguments[0].properties.map(property => [property.key.name, property.value.value ?? property.value.name]));
  assert.equal(launchOptions.host, '127.0.0.1'); assert.equal(launchOptions.timeout, 30000); assert.equal(launchOptions.headless, true);
  assert.equal(browserOwn.arguments[3].properties[0].value.value, 50000);
  const browserCloserSource = candidate.slice(browserCloser.start, browserCloser.end);
  helper = candidate.slice(declarations[0].start, declarations[0].end);
  extracted.push({ name: 'openCustomerDetail', sourceSha256: hash(candidateBytes), extractedSha256: hash(helper), byteRange: [declarations[0].start, declarations[0].end], invokedAt: call.node.start });
  await check('actual-click-dispatch-old-immediate-assert-fails-before-deferred-response', async () => {
    const f = fixture({ pending: true }); await f.page.locator('[data-customer-detail]').first().click();
    const immediate = await f.page.locator('.detail-pane .detail-card h2').isVisible();
    assert.equal(immediate, false); assert.throws(() => assert(immediate));
    f.resolve({ customers: [f.row] }); await f.record.handlerWork;
    assert.equal(await f.page.locator('.detail-pane .detail-card h2').isVisible(), true);
    assert.equal(f.state.selectedCustomerDetailId, 12002);
    return { oldImmediateVisible: immediate, afterResponseVisible: true, requested: f.record.requests, renderCalls: f.record.renderCalls };
  });
  await check('actual-helper-awaits-specific-response-and-correct-id-name', async () => {
    const f = fixture(); await f.run(); await f.record.handlerWork;
    assert(f.record.responseWaitRegisteredBeforeClick); assert(f.record.waitedLayout);
    assert.equal(f.state.selectedCustomerDetailId, 12002); assert.equal(f.record.heading.textContent, '第二客户');
    return { registeredBeforeClick: true, requested: f.record.requests, selectedId: f.state.selectedCustomerDetailId, heading: f.record.heading.textContent };
  });
  await check('actual-helper-waits-for-layout-before-click', async () => {
    const f = fixture({ layout: 'portrait' }); const work = f.run();
    schedule(() => { f.document.documentElement.dataset.mobileLayout = 'landscape'; }, 8);
    assert.equal(f.record.clicks, 0); await work; assert(f.record.waitedLayout); return { clickedOnlyAfterLandscape: true };
  });
  for (const [name, options] of [
    ['missing detail heading', { suppressHeading: true }],
    ['wrong customer heading', { headingName: '其它范围客户' }],
    ['hidden heading', { hiddenHeading: true }],
    ['unrelated customer response', { responseId: 12003 }],
    ['unrelated page size response', { pageSize: 30 }],
    ['pending customer response', { pending: true }],
  ]) await check('actual-helper-rejects-' + name, async () => {
    const f = fixture(options); await assert.rejects(f.run(), e => e.code === 'MODEL_TIMEOUT');
    if (options.pending) { f.resolve({ customers: [f.row] }); await f.record.handlerWork; }
    else await f.record.handlerWork;
    return { rejected: true, timeoutBoundary: '70/75 ms isolated facade; production Playwright default remains unchanged' };
  });
  await check('actual-helper-rejects-non-ok-response', async () => { const f = fixture({ responseOk: false }); await assert.rejects(f.run(), /must succeed/); await f.record.handlerWork; return { rejected: true }; });
  await check('actual-helper-rejects-missing-selected-id-payload', async () => { const f = fixture({ payloadCustomers: [{ id: 12003, name: '其它范围客户' }] }); await assert.rejects(f.run(), /selected customer ID/); await f.record.handlerWork; assert.equal(f.state.selectedCustomerDetailId, 0); return { rejected: true }; });
  await check('actual-helper-rejects-invalid-id-before-request', async () => { const f = fixture({ buttonId: 0 }); await assert.rejects(f.run(), /identify a customer/); assert.equal(f.record.clicks, 0); assert.equal(f.record.requests.length, 0); return { requestCount: 0 }; });
  for (const [name, invalidate] of [
    ['session changed', f => f.context.sessionEpoch++],
    ['page changed', f => { f.state.view = 'me'; }],
    ['new detail request', f => f.context.nextMobileRequestId('customerDetail')],
    ['selection changed', f => { f.state.selectedCustomerDetailId = 12001; }],
  ]) await check('actual-handler-ignores-late-success-after-' + name, async () => {
    const f = fixture({ pending: true }); await f.page.locator('[data-customer-detail]').first().click();
    invalidate(f); f.resolve({ customers: [f.row] }); await f.record.handlerWork;
    assert.equal(f.record.renderCalls, 0); assert.equal(f.record.historyPushes, 0); assert.equal(f.record.errors.length, 0);
    return { rendered: false, historyPushed: false, errors: 0 };
  });
  await check('actual-resource-owner-closes-all-in-reverse-before-receipt-pass', async () => {
    const h = lifecycleContext(resourceSource + '\n' + receiptSource);
    await h.ctx.runWorkspaceResources(async own => { for (const name of ['preview', 'browser', 'context']) await own(name, async () => ({ name }), async r => h.calls.push(['close', r.name])); });
    h.ctx.saveWorkspaceReceipt(); h.calls.push(['PASS']);
    assert.deepEqual(h.calls, [['close', 'context'], ['close', 'browser'], ['close', 'preview'], ['receipt'], ['PASS']]); return { calls: h.calls };
  });
  for (const primary of [Error('PRIMARY'), null, undefined, false, 0]) await check('actual-resource-owner-preserves-primary-' + String(primary?.message ?? primary), async () => {
    const h = lifecycleContext(resourceSource); let observed, rejected = false;
    try { await h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); throw primary; }); }
    catch (error) { observed = error; rejected = true; }
    assert(rejected); assert.equal(observed, primary); assert.deepEqual(h.calls, [['preview']]); return { rejected: true, primaryPreserved: true };
  });
  for (const failing of ['context', 'browser', 'preview']) await check('actual-resource-owner-attempts-all-after-' + failing + '-close-failure', async () => {
    const h = lifecycleContext(resourceSource), primary = Error('PRIMARY'); let observed;
    try { await h.ctx.runWorkspaceResources(async own => { for (const name of ['preview', 'browser', 'context']) await own(name, async () => ({}), async () => { h.calls.push([name]); if (name === failing) throw Error('CLOSE_' + name); }); throw primary; }); } catch (error) { observed = error; }
    assert.equal(observed, primary); assert.deepEqual(h.calls, [['context'], ['browser'], ['preview']]); assert.equal(observed.closeErrors.length, 1); return { calls: h.calls, closeErrors: observed.closeErrors.map(e => e.message) };
  });
  await check('actual-resource-owner-retains-multiple-close-errors', async () => {
    const h = lifecycleContext(resourceSource), primary = Error('PRIMARY'); let observed;
    try { await h.ctx.runWorkspaceResources(async own => { for (const name of ['preview', 'browser']) await own(name, async () => ({}), async () => { h.calls.push([name]); throw Error('CLOSE_' + name); }); throw primary; }); } catch (error) { observed = error; }
    assert.equal(observed, primary); assert.equal(observed.closeErrors.length, 2); assert.deepEqual(h.calls, [['browser'], ['preview']]); return { closeErrors: observed.closeErrors.map(e => e.message) };
  });
  await check('actual-resource-owner-startup-failure-closes-prior-preview', async () => {
    const h = lifecycleContext(resourceSource), primary = Error('BROWSER_LAUNCH'); let observed;
    try { await h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); await own('browser', async () => { throw primary; }, async () => h.calls.push(['must-not-close-missing'])); }); } catch (error) { observed = error; }
    assert.equal(observed, primary); assert.deepEqual(h.calls, [['preview']]); return { primaryPreserved: true, closedPreview: true };
  });
  await check('actual-resource-owner-missing-resource-fails-and-closes-prior', async () => {
    const h = lifecycleContext(resourceSource); await assert.rejects(h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); await own('browser', async () => null, async () => {}); }), e => e.code === 'WORKSPACE_RESOURCE_MISSING');
    assert.deepEqual(h.calls, [['preview']]); return { missingResourceRejected: true };
  });
  await check('actual-resource-owner-pending-body-times-out-and-closes-prior', async () => {
    const h = lifecycleContext(resourceSource, { timeoutCap: 25 }); await assert.rejects(h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); await new Promise(() => {}); }), e => e.code === 'TEST_CLEANUP_TIMEOUT');
    assert.deepEqual(h.calls, [['preview']]); return { timedOut: true, closedPreview: true };
  });
  await check('actual-resource-owner-pending-close-times-out-and-continues', async () => {
    const h = lifecycleContext(resourceSource, { timeoutCap: 25 }); await assert.rejects(h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); await own('pending context', async () => ({}), async () => { h.calls.push(['context']); return new Promise(() => {}); }); }), e => e.code === 'TEST_CLEANUP_TIMEOUT');
    assert.deepEqual(h.calls, [['context'], ['preview']]); return { timedOut: true, attemptedAll: true };
  });
  await check('actual-resource-owner-pending-acquisition-times-out-and-reaps-late-handle', async () => {
    const h = lifecycleContext(resourceSource, { timeoutCap: 15 }); let resolve, observed;
    try { await h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); await own('late context', () => new Promise(yes => { resolve = yes; }), async () => h.calls.push(['late'])); }); } catch (e) { observed = e; }
    assert.equal(observed.code, 'TEST_CLEANUP_TIMEOUT'); assert.deepEqual(h.calls, [['preview']]); resolve({}); await new Promise(yes => schedule(yes, 5)); assert.deepEqual(h.calls, [['preview'], ['late']]); return { timedOut: true, lateHandleClosed: true };
  });
  await check('actual-resource-owner-capture-failure-is-diagnostic-and-closes-all', async () => {
    const h = lifecycleContext(resourceSource), primary = Error('PRIMARY'); let observed;
    try { await h.ctx.runWorkspaceResources(async own => { await own('preview', async () => ({}), async () => h.calls.push(['preview'])); throw primary; }, { captureFailure: async () => { h.calls.push(['capture']); throw Error('SCREENSHOT'); } }); } catch (e) { observed = e; }
    assert.equal(observed, primary); assert.deepEqual(h.calls, [['capture'], ['preview']]); assert.equal(observed.closeErrors[0].message, 'SCREENSHOT'); return { primaryPreserved: true, screenshotRecorded: true };
  });
  for (const drift of identityFiles) await check('actual-receipt-rejects-post-capture-' + drift + '-drift-before-pass', async () => {
    const files = Object.fromEntries(identityFiles.map(file => [file, 'before'])), calls = [];
    const context = { __filename: 'test', __dirname: 'scripts', path: path.posix, crypto, fs: { readFileSync: file => files[file], writeFileSync: () => calls.push('receipt') }, assert, shots: 'shots', console: { log: () => calls.push('pass') } };
    vm.createContext(context); vm.runInContext(identitySource + '\n' + receiptSource, context); files[drift] = 'after';
    assert.throws(() => context.saveWorkspaceReceipt(), /source changed/); assert.deepEqual(calls, []); return { rejected: true, wroteReceipt: false, pass: false };
  });
  await check('actual-receipt-write-failure-prevents-pass', async () => { const h = lifecycleContext(resourceSource + '\n' + receiptSource, { writeFails: true }); assert.throws(() => h.ctx.saveWorkspaceReceipt(), /RECEIPT_WRITE_FAILURE/); return { pass: false }; });
  for (const mode of ['normal', 'nonzero exit', 'close failure', 'pending close', 'kill failure', 'all fallback failure']) await check('actual-browser-server-closer-' + mode, async () => {
    const calls = [], processHandle = { exitCode: mode === 'nonzero exit' ? 17 : 0, signalCode: null }, closeError = Error('BROWSER_CLOSE');
    const server = { process: () => processHandle,
      close: async () => { calls.push('close'); if (mode === 'pending close') await new Promise(() => {}); if (['close failure', 'kill failure', 'all fallback failure'].includes(mode)) throw closeError; },
      kill: async () => { calls.push('kill'); if (['kill failure', 'all fallback failure'].includes(mode)) throw Error('KILL_ERROR'); },
    };
    const sharedSource = fs.readFileSync(path.join(repository, 'scripts/test-paths.js'), 'utf8');
    const actualCloseSource = block(sharedSource, 'async function closeTestApplication(application) {', 'async function closeTestServer(');
    const ctx = { closeTestApplication: vm.runInNewContext('(' + actualCloseSource + ')', { recordLifecycle: () => {}, withTimeout: (promise, ms) => withTimeout(promise, Math.min(ms, 20)), Error }),
      withTimeout: (promise, ms) => withTimeout(promise, Math.min(ms, 20)),
      stopTestProcessTree: async () => { calls.push('stop'); if (mode === 'all fallback failure') throw Error('STOP_ERROR'); }, AggregateError, Error };
    const closer = vm.runInNewContext('(' + browserCloserSource + ')', ctx);
    if (mode === 'normal') { await closer(server); assert.deepEqual(calls, ['close']); }
    else { await assert.rejects(closer(server)); assert(calls.includes('kill')); if (mode.includes('failure') && ['kill failure', 'all fallback failure'].includes(mode)) assert(calls.includes('stop')); }
    return { mode, calls, normalExitRequiredForSuccess: true, forcedFallbackStillFails: mode !== 'normal' };
  });
  for (const mode of ['second service fails', 'context creation fails', 'page creation fails']) await check('actual-nested-ownership-' + mode, async () => {
    const h = lifecycleContext(resourceSource), primary = Error(mode); let observed;
    try { await h.ctx.runWorkspaceResources(async own => {
      await own('A', async () => ({}), async () => h.calls.push(['A']));
      await own('B', async () => { if (mode === 'second service fails') throw primary; return {}; }, async () => h.calls.push(['B']));
      const context = await own('context', async () => { if (mode === 'context creation fails') throw primary; return {}; }, async () => h.calls.push(['context']));
      if (mode === 'page creation fails') throw primary;
      assert(context);
    }); } catch (e) { observed = e; }
    assert.equal(observed, primary); assert(h.calls.some(c => c[0] === 'A')); if (mode !== 'second service fails') assert(h.calls.some(c => c[0] === 'B'));
    if (mode === 'page creation fails') assert.deepEqual(h.calls, [['context'], ['B'], ['A']]); return { primaryPreserved: true, calls: h.calls };
  });
  for (const mode of ['second service fails', 'context creation fails', 'page creation fails']) await check('actual-isolation-helper-source-' + mode, async () => {
    const h = lifecycleContext(resourceSource + '\n' + isolationSource), primary = Error(mode); let starts = 0, observed;
    h.ctx.startMobilePreview = async () => {
      const name = ++starts;
      if (name === 2 && mode === 'second service fails') throw primary;
      return { data: { configs: [{ code: 'company_name', value: '' }], goodsCategories: [] }, close: async () => h.calls.push(['preview', name]) };
    };
    const browser = { newContext: async () => { if (mode === 'context creation fails') throw primary; return { newPage: async () => { throw primary; }, close: async () => h.calls.push(['context']) }; } };
    try { await h.ctx.verifyCompanyBrowserIsolation(browser); } catch (error) { observed = error; }
    assert.equal(observed, primary);
    const expected = mode === 'second service fails' ? [['preview', 1]] : mode === 'context creation fails' ? [['preview', 2], ['preview', 1]] : [['context'], ['preview', 2], ['preview', 1]];
    assert.deepEqual(h.calls, expected); return { actualSourceExecuted: true, calls: h.calls };
  });
})(), deadline]).then(() => {
  assert.equal(cases.length, 55);
  const after = { workspace: hash(fs.readFileSync(workspacePath)), mobile: hash(fs.readFileSync(mobilePath)), preview: hash(fs.readFileSync(previewPath)) };
  const sourceFrozen = after.workspace === hash(candidateBytes) && after.mobile === hash(mobileBytes) && after.preview === hash(previewBytes);
  assert(sourceFrozen, 'Reviewed workspace/mobile source changed during validation');
  fs.writeFileSync(path.join(evidence, 'sourcebound-controls-result.json'), JSON.stringify({ completed: true, passed: true, sourceFrozen, cases, hashes: { mobile: hash(mobileBytes), candidate: hash(candidateBytes), preview: hash(previewBytes) }, after, workspacePath, mobilePath, previewPath, extracted, parserEvidence, qualification: 'Actual current customer/request/handler/render functions and actual called top-level workspace helper execute inside a bounded Playwright/DOM facade. No browser, CSS geometry, business database, complete mobile application, scale or release acceptance. The old immediate failure and delayed success are isolated source-bound observations, not a new instrumentation trace of the original natural GUI failure.' }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ passed: true, completed: true, cases: cases.length, candidateSha256: hash(candidateBytes) }));
}).catch(error => { fs.writeFileSync(path.join(evidence, 'sourcebound-controls-result.json'), JSON.stringify({ completed: false, passed: false, cases, hashes: { mobile: hash(mobileBytes), candidate: hash(candidateBytes) }, workspacePath, mobilePath, extracted, parserEvidence, error: error.stack, errorCode: error.code }, null, 2), { flag: 'wx' }); console.error(error); process.exitCode = 1; }).finally(() => { clearTimeout(deadlineTimer); for (const timer of activeTimers) clearTimeout(timer); });
