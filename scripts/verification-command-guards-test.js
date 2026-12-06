'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const repository = path.resolve(__dirname, '..');
const baseline = process.argv.find(value => value.startsWith('--baseline='))?.slice(11);
const source = file => fs.readFileSync(baseline ? path.join(path.resolve(baseline), file.replaceAll('/', '_')) : path.join(repository, file), 'utf8');
const report = { kind: 'verification-guard-regression', baseline: Boolean(baseline), acceptance: false, checks: [] };
const realRequire = createRequire(path.join(repository, 'scripts/test-paths.js'));
const sandboxConsole = { log() {}, error() {}, warn() {} };
function fragment(file, start, end) {
  const code = source(file), first = code.indexOf(start), last = code.indexOf(end, first + start.length);
  assert(first >= 0 && last > first, 'Required literal test boundary: ' + file);
  return code.slice(first, last);
}
function loadTestPaths(schedule = setTimeout) {
  const module = { exports: {} };
  vm.runInNewContext(source('scripts/test-paths.js'), { require: realRequire, module, exports: module.exports,
    __dirname, process, Buffer, SharedArrayBuffer, Atomics, setTimeout:schedule, clearTimeout, console: sandboxConsole });
  if (baseline && typeof module.exports.withTimeout !== 'function') {
    module.exports.withTimeout = vm.runInNewContext(fragment('scripts/smoke-test.js', 'function withTimeout(', 'function localDate(') + '\nwithTimeout;', {
      setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 50))
    });
  }
  return module.exports;
}
async function check(name, run) {
  let timer;
  try {
    // This watchdog is independent of the subject's cleanup helper. Reverting
    // that helper must not let an unfinished assertion exit silently with zero.
    await Promise.race([Promise.resolve().then(run), new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The controlled verification probe did not finish.')), 2000);
    })]);
    report.checks.push({ name, passed: true });
  }
  catch (error) { report.checks.push({ name, passed: false, error: error.message }); }
  finally { clearTimeout(timer); }
}
const ownedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-verification-guards-'));
function disposeOwnedRoot() {
  const resolved = fs.realpathSync.native(ownedRoot), temp = fs.realpathSync.native(os.tmpdir());
  assert.equal(path.dirname(resolved), temp);
  assert(path.basename(resolved).startsWith('business-manager-verification-guards-'));
  fs.rmSync(resolved, { recursive: true, force: true });
}
function secretConfiguration(githubOverrides = {}, workerOverrides = {}, envOverrides = {}, ghFailureAt = 0) {
  const githubSecrets = { BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL: 'https://fixture.invalid',
    BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID: 'fixture-license-id', BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64: 'fixture-license-public',
    BUSINESS_MANAGER_BACKUP_KEY_ID: 'fixture-backup-id', BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64: 'fixture-backup-public',
    BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64: 'fixture-release-public', BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: 'fixture-release-private',
    CLOUDFLARE_ACCESS_CLIENT_ID: 'fixture-access-id', CLOUDFLARE_ACCESS_CLIENT_SECRET: 'fixture-access-secret', ...githubOverrides };
  const workerSecrets = { RELEASE_PUBLISH_TOKEN: 'fixture-publish-token', ...workerOverrides };
  const writes = [], exits = [];
  const fakeProcess = { argv: ['node', 'fixture'], env: { GITHUB_REPOSITORY: 'fixture/repository', ...envOverrides },
    exit(code) { exits.push(code); throw Object.assign(new Error('Fixture exit'), { exitCode: code }); } };
  let error;
  try {
    vm.runInNewContext(source('scripts/configure-github-production-secrets.js'), { __dirname, process: fakeProcess, console: sandboxConsole,
      require(name) {
        if (name === 'fs') return { existsSync: () => true, readFileSync: () => JSON.stringify({ githubSecrets, workerSecrets }) };
        if (name === 'child_process') return { spawnSync(command, args, options) {
          assert.equal(command, 'gh'); writes.push({ args: [...args], input: options.input });
          return { status: ghFailureAt && writes.length === ghFailureAt ? 2 : 0 };
        } };
        return require(name);
      }
    });
  } catch (caught) { error = caught; }
  return { writes, exits, error };
}
function nativeDispatch(result) {
  const prefix = source('scripts/audit-business-regression-test.js').split('const selected =')[0];
  let exited = null;
  try {
    vm.runInNewContext(prefix, { __dirname, __filename: path.join(__dirname, 'audit-business-regression-test.js'),
      process: { argv: ['node', 'fixture', '--engine=native'], versions: {}, env: {}, exit(code) {
        exited = code; throw Object.assign(new Error('Expected fixture exit'), { nativeFixtureExit: true });
      } }, console: sandboxConsole, require(name) {
        if (name === 'child_process') return { spawnSync: () => result };
        if (name.endsWith('vendor/test-runner/node_modules/electron') || name.endsWith('vendor\\test-runner\\node_modules\\electron')) return 'fixture-electron';
        return require(name);
      } });
  } catch (error) { if (!error.nativeFixtureExit) throw error; }
  return exited;
}
function tlsOutcome(result, code, origin = [], proxy = []) {
  const codeFragment = fragment('scripts/audit26-download-runtime-test.js', 'const entry={id,result,originRequests:', "fs.writeFileSync(path.join(work,'child-output.log')");
  return vm.runInNewContext(codeFragment + '\nentry;', { id: 'fixture-untrusted', result, code,
    current: { origin, proxy, conditional: 0 }, opts: { untrusted: true }, stderr: 'fixture stderr', assert });
}
function cleanupOutcome(file, close, timeout, primary = null) {
  assert.equal(typeof timeout, 'function', 'Cleanup deadline helper must exist before testing its caller');
  const code = source(file), first = code.lastIndexOf('  } finally {');
  assert(first >= 0, 'Missing exact cleanup boundary');
  const suffix = code.slice(first), removed = [], exits = [], logs = [], errors = [];
  const { closeTestApplication } = loadTestPaths((callback, ms, ...args) => setTimeout(callback, Math.min(ms, 15), ...args));
  return vm.runInNewContext('(async () => { let primaryError = fixturePrimary; try { if (primaryError) throw primaryError;\n' + suffix, {
    fixturePrimary: primary, app: { close }, page: null, closeTrackedPopups: async () => {}, closeTestApplication,
    withTimeout: (promise, _ms) => timeout(promise, 15),
    testUserData: 'fixture-data', testChromeUserData: 'fixture-chrome', userData: 'fixture-data', chromeData: 'fixture-chrome',
    removeDir: target => removed.push(target), process: { exit: code => exits.push(code) },
    console: { log: text => logs.push(text), error: error => errors.push(error) }
  }).then(() => ({ removed, exits, logs, errors }));
}
function productSort(assertions, changedModule, numeric = false) {
  const ids = JSON.parse(assertions.match(/const expectedGoodsOrder\s*=\s*(\[[^\]]+\])/)[1]);
  const catalog = new Map([[2011, ['Zulu Product', 'Zulu First Zulu Product', '20', 'Red']], [2012, ['Zulu Product', 'Zulu First Zulu Product', '10', 'Blue']],
    [2013, ['Zulu Product', 'Zulu First Zulu Product', '10', 'Red']], [2014, ['Zulu Product', 'Zulu First Zulu Product', '8', 'Red']],
    [2021, ['Alpha Product', 'Alpha Second Alpha Product', '8', 'NATURE']]]);
  const rows = ids.map(id => ({ name: catalog.get(id)[0], size: catalog.get(id)[2], color: catalog.get(id)[3] }));
  const inventoryRows = ids.map(id => ({ name: catalog.get(id)[1], size: catalog.get(id)[2], color: catalog.get(id)[3] }));
  const pivots = new Map();
  for (const row of inventoryRows) {
    const key = row.name + '\0' + row.size;
    if (!pivots.has(key)) pivots.set(key, { name: row.name, size: row.size, total: 0 });
    const pivot = pivots.get(key); pivot[row.color] = (pivot[row.color] || 0) + 1; pivot.total++;
  }
  const context = { assert: (condition, message) => assert(condition, message), orderedGoodsList: { rows: ids.map(id => ({ id })) },
    orderedInventoryWarn: { rows: ids.map(goodsId => ({ goodsId })) }, orderedInventorySituation: { rows: [...pivots.values()] },
    orderedMerchandising: { rows: rows.map(row => ({ ...row })) }, orderedDailyItems: { rows: rows.map(row => ({ ...row })) } };
  if (changedModule) {
    if (changedModule === 'orderedInventorySituation') {
      if (numeric) context[changedModule].rows[0].Red = 2;
      else [context[changedModule].rows[0], context[changedModule].rows[1]] = [context[changedModule].rows[1], context[changedModule].rows[0]];
    } else {
      const first = ids.indexOf(numeric ? 2014 : 2011), second = ids.indexOf(numeric ? 2013 : 2012);
      assert(first >= 0 && second >= 0, 'Numeric-size comparison requires both same-color fixture products');
      [context[changedModule].rows[first], context[changedModule].rows[second]] = [context[changedModule].rows[second], context[changedModule].rows[first]];
    }
  }
  vm.runInNewContext(assertions, context);
}
async function returnRepresentative(rows) {
  const file = 'scripts/smoke-test.js', code = source(file);
  const functionStart = code.indexOf('async function addReturn(page)');
  const last = code.indexOf('async function assertCommissionMonthlySettlementRule', functionStart);
  const oldStart = code.indexOf('  const salesRow = await page.evaluate(() => salesRepSummary()', functionStart);
  const first = oldStart >= functionStart && oldStart < last ? oldStart : code.indexOf('  const salesRowFromDb = await page.evaluate(', functionStart);
  assert(functionStart >= 0 && first >= functionStart && last > first);
  const body = code.slice(first, last).trimEnd(); assert(body.endsWith('}'), 'Representative probe must retain its complete caller body');
  return vm.runInNewContext('(async () => {' + body.slice(0, -1) + '\n})()', {
    page: { evaluate: async (fn, arg) => fn(arg) }, window: { desktopAPI: { queryDatabaseStats: async () => ({ rows }) } },
    salesRepSummary: () => [], nowDateTime: () => '2026-11-07 12:00:00'
  });
}
function runFixturePathGuard(file, data) {
  const last = file.endsWith('audit26-install-auth.cjs') ? 'app.setPath(' : 'const original=Module._load';
  const code = source(file), end = code.indexOf(last);
  assert(end > 0, 'Expected isolated fixture guard boundary');
  vm.runInNewContext(code.slice(0, end), { __dirname: path.join(__dirname, 'fixtures'), process: {
    env: { BUSINESS_MANAGER_USER_DATA: data }, argv: ['node', 'fixture', data, 'unused-fixture-key.json']
  }, require(name) {
    if (name === 'electron') return { app: {}, safeStorage: {} };
    return createRequire(path.join(repository, file))(name);
  } });
}
(async () => {
  const helper = loadTestPaths();
  assert.equal(typeof helper.withTimeout, 'function', 'Expected actual shared cleanup deadline helper');
  await check('cleanup preserves an original rejection', async () => {
    const reason = new Error('Synthetic close failure');
    await assert.rejects(helper.withTimeout(Promise.reject(reason), 20), error => error === reason);
  });
  await check('cleanup rejects an unresolved shutdown with a referenced deadline', async () => {
    await assert.rejects(helper.withTimeout(new Promise(() => {}), 15), { code: 'TEST_CLEANUP_TIMEOUT' });
  });
  await check('successful cleanup retains its result', async () => assert.equal(await helper.withTimeout(Promise.resolve('closed'), 30000), 'closed'));
  for (const file of ['scripts/smoke-test.js', 'scripts/desktop-ui-system-test.js']) {
    await check(file + ' rejects failed shutdown before deleting data', async () => {
      const result = await cleanupOutcome(file, () => Promise.reject(new Error('Synthetic shutdown failure')), helper.withTimeout);
      assert.deepEqual(result.removed, []); assert(result.exits.includes(1)); assert(!result.logs.some(text => String(text).endsWith('_PASS')));
      assert(result.errors.some(error => String(error?.message || error).includes('Synthetic shutdown failure')));
    });
    await check(file + ' rejects stalled shutdown before deleting data', async () => {
      const result = await cleanupOutcome(file, () => new Promise(() => {}), helper.withTimeout);
      assert.deepEqual(result.removed, []); assert(result.exits.includes(1));
      assert(result.errors.some(error => error?.code === 'TEST_CLEANUP_TIMEOUT' || String(error).includes('Test cleanup did not finish within')));
    });
    await check(file + ' cleans only after successful shutdown', async () => {
      const result = await cleanupOutcome(file, () => Promise.resolve(), helper.withTimeout);
      assert.deepEqual(result.removed, ['fixture-data', 'fixture-chrome']); assert(!result.exits.includes(1));
    });
  }
  await check('Windows npm fallback actually executes the intended command', async () => {
    const npmStep = vm.runInNewContext(fragment('scripts/database-final-verification.js', 'function npmStep(', 'const steps =') + '\nnpmStep;', {
      process: { platform: 'win32', execPath: process.execPath, env: {} }, fs: { existsSync: () => false }, path,
      cmd: process.env.ComSpec || 'cmd.exe'
    });
    const step = npmStep('fixture', 'audit:vendor', 5000);
    assert.deepEqual([...step.args], ['/d', '/s', '/c', 'npm.cmd run audit:vendor']);
    if (process.platform === 'win32') {
      const commandRoot = path.join(ownedRoot, 'npm-fallback'); fs.mkdirSync(commandRoot);
      const sentinel = path.join(commandRoot, 'executed.json');
      fs.writeFileSync(path.join(commandRoot, 'npm.cmd'), '@echo off\r\n"' + process.execPath.replaceAll('%', '%%') + '" "%~dp0npm-fixture.cjs" %*\r\n');
      fs.writeFileSync(path.join(commandRoot, 'npm-fixture.cjs'), "require('node:fs').writeFileSync(process.env.BUSINESS_MANAGER_NPM_GUARD_RESULT, JSON.stringify(process.argv.slice(2)));\n");
      const result = spawnSync(step.command, step.args, { cwd: commandRoot, env: { ...process.env,
        PATH: commandRoot + path.delimiter + process.env.PATH, BUSINESS_MANAGER_NPM_GUARD_RESULT: sentinel }, encoding: 'utf8', windowsHide: true, timeout: 5000 });
      assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(fs.readFileSync(sentinel, 'utf8')), ['run', 'audit:vendor']);
      report.nativeWindowsCommandExecuted = true;
    } else report.nativeWindowsCommandExecuted = false;
  });
  for (const result of [{ status: null, error: new Error('Synthetic ENOENT') }, { status: null, signal: 'SIGTERM' }, { status: 2 }]) {
    await check('native child startup/failure cannot produce exit zero: ' + (result.signal || result.status || 'spawn-error'), () => assert.equal(nativeDispatch(result), result.status ?? 1));
  }
  await check('native child actual exit zero remains success', () => assert.equal(nativeDispatch({ status: 0 }), 0));
  await check('all valid secret inputs reach the existing thirteen writes', () => {
    const result = secretConfiguration(); assert.equal(result.error, undefined); assert.equal(result.writes.length, 13);
    assert(result.writes.every(write => write.args[0] === 'secret' && write.args[1] === 'set' && typeof write.input === 'string'));
  });
  for (const name of ['BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID', 'BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64',
    'BUSINESS_MANAGER_BACKUP_KEY_ID', 'BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64', 'BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64',
    'BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64', 'CLOUDFLARE_ACCESS_CLIENT_ID', 'CLOUDFLARE_ACCESS_CLIENT_SECRET',
    'BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL']) {
    await check('missing ' + name + ' causes no remote write', () => {
      const result = secretConfiguration({ [name]: '' }); assert(result.error); assert.equal(result.writes.length, 0);
      const expected = name.startsWith('CLOUDFLARE_ACCESS_') ? /Cloudflare Access service credentials are required/
        : name === 'BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL' ? /Cloudflare release gateway URL is required/
        : new RegExp('缺少 GitHub Actions 密钥来源：' + name);
      assert.match(result.error.message, expected);
    });
  }
  await check('missing late publish token causes no remote write', () => {
    const result = secretConfiguration({}, { RELEASE_PUBLISH_TOKEN: ' ' }); assert(result.error); assert.equal(result.writes.length, 0);
    assert.match(result.error.message, /缺少 GitHub Actions 密钥来源：BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN/);
  });
  await check('a gh failure stops the authorized sequence with a failure exit', () => {
    const result = secretConfiguration({}, {}, {}, 3); assert.equal(result.writes.length, 3); assert.deepEqual(result.exits, [2]);
  });
  for (const [name, result, code, origin] of [
    ['missing child output', { ok: false, message: 'child failed before result' }, 0, []],
    ['spawn failure', { ok: false }, 'spawn-error', []], ['timeout', { ok: false }, 'timeout', []],
    ['unrelated failure', { ok: false, code: 'ENOENT', message: 'fixture file missing' }, 0, []],
    ['untrusted origin received a request', { ok: false, code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 0, [{ proxyAuthorizationPresent: false }]]
  ]) await check('TLS negative rejects ' + name, () => assert.equal(tlsOutcome(result, code, origin).passed, false));
  await check('genuine completed TLS trust rejection remains accepted', () => assert.equal(tlsOutcome({ ok: false, code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 0).passed, true));
  await check('authorization requires the expected business error', () => {
    const validate = vm.runInNewContext(fragment('scripts/authorization-hardening-electron-test.js', 'function isExpectedBusinessValidation(', '(async () =>') + '\nisExpectedBusinessValidation;');
    const codes = ['COMMISSION_PAYABLE_NOT_FOUND'], message = /佣金应付单不存在/;
    assert.equal(validate({ rejected: true, code: codes[0], message: '佣金应付单不存在。' }, codes, message), true);
    assert.equal(validate({ rejected: true, message: 'Error: 佣金应付单不存在。' }, codes, message), true);
    assert.equal(validate({ rejected: true, message: "page.evaluate: Error: Error invoking remote method 'db:mutate': Error: 佣金应付单不存在。\n    at fixture" }, codes, message), true);
    for (const code of ['SQLITE_WORKER_EXITED', 'DB_RPC_TIMEOUT', 'FORBIDDEN', 'TypeError', 'CUSTOMER_NOT_FOUND']) {
      assert.equal(validate({ rejected: true, code, message: 'Unexpected fixture failure' }, codes, message), false, code);
    }
    for (const code of ['NOT_COMMISSION_PAYABLE_NOT_FOUND', 'COMMISSION_PAYABLE_NOT_FOUND_OTHER', 'EIO']) {
      assert.equal(validate({ rejected: true, code, message: '佣金应付单不存在。' }, codes, message), false, code);
    }
    assert.equal(validate({ rejected: true, message: 'Earlier COMMISSION_PAYABLE_NOT_FOUND was quoted by an unrelated failure' }, codes, message), false);
    assert.equal(validate({ rejected: true, code: codes[0], message: 'The earlier 佣金应付单不存在。 is unrelated to this error' }, codes, message), false);
    assert.equal(validate({ rejected: false }, codes, message), false);
  });
  await check('return stats accept the expected representative and amount', () => returnRepresentative([
    { name: '李多鱼', returnsAmount: 15000, performanceAmount: 15000, commissionAmount: 1200 }
  ]));
  await check('return stats reject another representative with identical metrics', () => assert.rejects(returnRepresentative([
    { name: 'Synthetic other representative', returnsAmount: 15000, performanceAmount: 15000, commissionAmount: 1200 }
  ]), error => error.message.startsWith('Return should reduce sales rep commission base')));
  await check('return stats reject an empty response', () => assert.rejects(returnRepresentative([]), error => error.message.startsWith('Return should reduce sales rep commission base')));
  const sortAssertions = fragment('scripts/store-persistence-test.js', 'const expectedGoodsOrder =', '\n}');
  await check('complete product tuple accepts the intended category/color/size order', () => productSort(sortAssertions));
  for (const module of ['orderedInventorySituation', 'orderedMerchandising', 'orderedDailyItems']) {
    const expected = module === 'orderedInventorySituation' ? /Inventory situation rows/ : module === 'orderedMerchandising' ? /Merchandising rows/ : /Daily sales item rows/;
    await check(module + (module === 'orderedInventorySituation' ? ' rejects misplaced grouped sizes' : ' rejects same-name reversed colors'), () => assert.throws(() => productSort(sortAssertions, module), expected));
    await check(module + (module === 'orderedInventorySituation' ? ' rejects wrong color-bucket stock' : ' rejects lexical instead of numeric size'), () => assert.throws(() => productSort(sortAssertions, module, true), expected));
  }
  await check('cleanup preserves unowned names and removes only a bound ownership marker', () => {
    const root = path.join(ownedRoot, 'workspace'); fs.mkdirSync(root);
    for (const name of ['output', '.tmp-customer-backup', '.test-owned']) fs.mkdirSync(path.join(root, name));
    const userFile = path.join(root, '.tmp-customer-backup', 'synthetic-user-data.json'); fs.writeFileSync(userFile, 'Synthetic preserved content');
    const owned = path.join(root, '.test-owned');
    fs.writeFileSync(path.join(owned, '.business-manager-test-artifact.json'), JSON.stringify({ version: 1, product: 'BusinessManager',
      kind: 'test-artifact', workspaceRoot: fs.realpathSync.native(root), path: fs.realpathSync.native(owned) }));
    const removed = [], fakeProcess = { argv: ['node', 'fixture'], exitCode: 0, exit(code) { throw Object.assign(new Error('Fixture exit'), { exitCode: code }); } };
    vm.runInNewContext(source('scripts/clean-test-artifacts.js'), { process: fakeProcess, console: sandboxConsole, require(name) {
      if (name === './test-paths') return { workspaceRoot: root, removeDir(target) {
        assert.equal(path.resolve(target), owned, 'Only this newly created owned test path may be removed');
        removed.push(target); fs.rmSync(target, { recursive: true });
      } };
      return realRequire(name);
    } });
    assert.deepEqual(removed, [owned]); assert.equal(fakeProcess.exitCode, 1);
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'Synthetic preserved content'); assert(fs.existsSync(path.join(root, 'output')));
  });
  const pathRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-money-install-path-check-'));
  const normal = path.join(pathRoot, 'data'), link = path.join(pathRoot, 'linked-data');
  const outside = path.join(ownedRoot, 'outside-isolated-root'); fs.mkdirSync(normal); fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    for (const file of ['scripts/fixtures/archived-ledger-create.cjs', 'scripts/fixtures/audit26-archived-monthly-history.cjs', 'scripts/fixtures/audit26-install-auth.cjs']) {
      await check(file + ' accepts the normal isolated path', () => runFixturePathGuard(file, normal));
      await check(file + ' rejects a real junction/symlink destination', () => assert.throws(() => runFixturePathGuard(file, link), /不能经过符号链接或目录联接/));
    }
  } finally {
    if (fs.existsSync(link)) fs.unlinkSync(link);
    const resolved = fs.realpathSync.native(pathRoot);
    assert.equal(path.dirname(resolved), fs.realpathSync.native(os.tmpdir()));
    assert(path.basename(resolved).startsWith('business-manager-money-install-path-check-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
})().catch(error => { report.checks.push({ name: 'harness completed all scheduled checks', passed: false, error: error.message }); }).finally(() => {
  disposeOwnedRoot(); report.passed = report.checks.length > 0 && report.checks.every(check => check.passed);
  console.log(JSON.stringify(report, null, 2));
  if (report.passed) console.log('VERIFICATION_COMMAND_GUARDS_PASS');
  else process.exitCode = 1;
});
