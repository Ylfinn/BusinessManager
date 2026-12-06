'use strict';

// Uses the actual launcher client with controlled ChildProcess stream events.
// No executable is launched and no database or business file is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname, '..');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
async function flush() { for (let i = 0; i < 8; i += 1) await Promise.resolve(); }

function fixture(source, options = {}) {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  let kills = 0; child.kill = () => { kills += 1; };
  const timers = [], spawns = [], module = { exports: {} };
  const context = { module, process: { pid: 77, env: { FIXTURE_ENV: 'retained' } },
    setTimeout(callback, ms) { const timer = { callback, ms, active: true }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.active = false; },
    require(name) {
      if (name === 'node:fs') return { existsSync: () => options.filesExist !== false,
        readFileSync: () => JSON.stringify({ moneyMigrationProtocol: options.manifestProtocol ?? 3 }) };
      if (name === 'node:path') return path;
      if (name === 'node:child_process') return { spawn(...args) { spawns.push(args); return child; } };
      if (name === './shared/installed-launcher') return { installedLauncherProtocol: () => options.installedProtocol ?? 3,
        installedLauncherSchemaVersion: () => options.schema ?? 19 };
      throw new Error(`Unexpected production dependency: ${name}`);
    }
  };
  vm.runInNewContext(source, context);
  const directory = path.join(root, 'scripts', 'fixtures', 'money-launcher-offline');
  const executable = path.join(directory, 'launcher.exe'), script = path.join(directory, 'launcher.js');
  const api = module.exports.createMoneyLauncherClient({ executable, script,
    manifestPath: path.join(directory, 'manifest.json'), development: options.development !== false });
  const request = { taskDirectory: path.join(directory, 'task'), databasePath: path.join(directory, 'ledger.sqlite'),
    taskId: '12345678-1234-1234-1234-123456789012' };
  const ack = { protocolVersion: 3, taskId: request.taskId, generation: 'fixture-ledger', nonce: 'fixture-nonce',
    databaseHash: 'a'.repeat(64), ownerPid: 77, acknowledgedAt: '2026-11-07T00:00:00.000Z' };
  const payload = overrides => JSON.stringify({ ok: true, acknowledgement: { ...ack, ...overrides } });
  function begin() {
    const observation = { settled: false, result: undefined, error: undefined };
    observation.promise = api.acknowledge(request).then(result => { observation.settled = true; observation.result = result; }, error => { observation.settled = true; observation.error = error; });
    return observation;
  }
  const data = value => child.stdout.emit('data', Buffer.from(value));
  const close = code => { child.emit('exit', code); child.emit('close', code); };
  return { api, request, ack, payload, begin, data, close, child, timers, spawns, executable, script, kills: () => kills };
}

async function runMoneyLauncherStdio(options = {}) {
  const sourceFile = path.resolve(options.sourceFile || path.join(root, 'src', 'money-launcher-client.js'));
  const source = options.source ?? fs.readFileSync(sourceFile, 'utf8'), cases = [];
  async function test(name, callback) {
    const record = { name, passed: false }; cases.push(record);
    try { await callback(record); record.passed = true; } catch (error) { record.error = error.message; }
  }
  const create = values => fixture(source, values);
  await test('valid acknowledgement after exit and before close is accepted', async record => {
    const h = create(), observation = h.begin(); h.child.emit('exit', 0); await flush();
    record.settledAtExit = observation.settled;
    const value = h.payload(), split = Math.floor(value.length / 2);
    h.data(value.slice(0, split)); h.data(value.slice(split)); h.child.emit('close', 0); await observation.promise;
    record.returnedTaskId = observation.result?.taskId || null; record.errorMessage = observation.error?.message || null;
    assert.equal(record.settledAtExit, false); assert.equal(record.returnedTaskId, h.request.taskId); assert.equal(record.errorMessage, null);
    assert.equal(h.timers[0].active, false);
  });
  await test('complete acknowledgement before exit remains accepted at close', async record => {
    const h = create(), observation = h.begin(); h.data(h.payload()); h.close(0); await observation.promise;
    record.returnedTaskId = observation.result?.taskId; assert.equal(record.returnedTaskId, h.request.taskId);
    const [executable, args, spawnOptions] = h.spawns[0];
    assert.equal(executable, h.executable); assert.equal(args[0], h.script); assert.equal(args[1], '--money-commit');
    assert.equal(args.at(-1), '77'); assert.equal(spawnOptions.windowsHide, true);
    assert.equal(spawnOptions.env.ELECTRON_RUN_AS_NODE, '1'); assert.equal(spawnOptions.env.FIXTURE_ENV, 'retained');
  });
  for (const [name, override] of [['owner PID', { ownerPid: 78 }], ['task identity', { taskId: 'different-task' }], ['protocol', { protocolVersion: 2 }]]) {
    await test(`wrong ${name} cannot supply an acknowledgement`, async record => {
      const h = create(), observation = h.begin(); h.data(h.payload(override)); h.close(0); await observation.promise;
      record.rejected = observation.error?.message || null; assert.match(record.rejected, /身份不一致/); assert.equal(observation.result, undefined);
    });
  }
  await test('negative acknowledgement is rejected', async record => {
    const h = create(), observation = h.begin(); h.data(JSON.stringify({ ok: false, acknowledgement: h.ack })); h.close(0); await observation.promise;
    record.rejected = observation.error?.message || null; assert.match(record.rejected, /身份不一致/);
  });
  await test('nonzero process close rejects even a complete acknowledgement', async record => {
    const h = create(), observation = h.begin(); h.data(h.payload()); h.close(1); await observation.promise;
    record.rejected = observation.error?.message || null; assert.match(record.rejected, /未确认/); assert.equal(h.timers[0].active, false);
  });
  await test('invalid JSON at close remains a verification failure', async record => {
    const h = create(), observation = h.begin(); h.data('{invalid'); h.close(0); await observation.promise;
    record.rejected = observation.error?.message || null; assert.match(record.rejected, /响应无法验证/);
  });
  for (const [index, reply] of [null, [], 0, false, 'ok', {}, { ok: true, acknowledgement: null }, { ok: true, acknowledgement: [] }].entries()) {
    await test('invalid reply object shape ' + index + ' rejects without uncaught exception', async record => {
      const h = create(), observation = h.begin(); h.data(JSON.stringify(reply));
      assert.doesNotThrow(() => h.close(0)); await observation.promise;
      record.rejected = observation.error?.message || null; assert.match(record.rejected, /响应无法验证/); assert.equal(observation.result, undefined);
    });
  }
  await test('the 65536 character output boundary remains accepted', async record => {
    const h = create(), observation = h.begin(), value = h.payload(); h.data(value + ' '.repeat(65536 - value.length)); h.close(0); await observation.promise;
    record.returnedTaskId = observation.result?.taskId; assert.equal(record.returnedTaskId, h.request.taskId); assert.equal(h.kills(), 0);
  });
  await test('output above the cap rejects once and kills the child', async record => {
    const h = create(), observation = h.begin(); h.data(' '.repeat(65537)); await observation.promise;
    h.close(0); await flush();
    record.rejected = observation.error?.message || null; record.killCalls = h.kills();
    assert.match(record.rejected, /异常响应/); assert.equal(record.killCalls, 1); assert.equal(observation.result, undefined); assert.equal(h.timers[0].active, false);
  });
  await test('45000ms timeout rejects once and ignores a later valid acknowledgement', async record => {
    const h = create(), observation = h.begin(); assert.equal(h.timers[0].ms, 45000); h.timers[0].callback(); await observation.promise;
    h.data(h.payload()); h.close(0); await flush(); record.rejected = observation.error?.message || null; record.killCalls = h.kills();
    assert.match(record.rejected, /超时/); assert.equal(record.killCalls, 1); assert.equal(observation.result, undefined); assert.equal(h.timers[0].active, false);
  });
  await test('spawn errors cannot be replaced by a subsequent close', async record => {
    const h = create(), observation = h.begin(); h.child.emit('error', new Error('fixture-spawn-failure')); await observation.promise;
    h.data(h.payload()); h.close(0); await flush(); record.rejected = observation.error?.message || null;
    assert.equal(record.rejected, 'fixture-spawn-failure'); assert.equal(observation.result, undefined); assert.equal(h.timers[0].active, false);
  });
  await test('stderr chunks do not become stdout acknowledgements', async record => {
    const h = create(), observation = h.begin(); for (let i = 0; i < 16; i += 1) h.child.stderr.emit('data', Buffer.from('fixture-warning'.repeat(80)));
    h.data(h.payload()); h.close(0); await observation.promise; record.returnedTaskId = observation.result?.taskId; assert.equal(record.returnedTaskId, h.request.taskId);
  });
  await test('missing launcher files remain blocked before spawn', async record => {
    const h = create({ filesExist: false }); assert.throws(() => h.api.check(), { code: 'MONEY_BRIDGE_REQUIRED' }); record.spawnCalls = h.spawns.length; assert.equal(record.spawnCalls, 0);
  });
  for (const values of [{ manifestProtocol: 2 }, { installedProtocol: 2 }, { schema: 18 }]) {
    await test(`installed bridge fence rejects ${Object.keys(values)[0]}`, async record => {
      const h = create({ development: false, ...values });
      assert.throws(() => h.api.check(), { code: values.schema ? 'UPDATE_PRICING_TRANSITION_REQUIRED' : 'MONEY_BRIDGE_REQUIRED' });
      record.spawnCalls = h.spawns.length; assert.equal(record.spawnCalls, 0);
    });
  }
  return { kind: 'portable-money-launcher-stdio-regression', completedAt: new Date().toISOString(),
    sourceSha256: sha256(source), passed: cases.every(value => value.passed), cases,
    limitations: ['ChildProcess events, filesystem checks and timers are controlled fixtures.',
      'No actual launcher process, financial activation, database or GUI is exercised; integration and overall acceptance remain separate.'],
    realSubprocessSpawned: false, guiOpened: false, databaseOpened: false, productionEdited: false, acceptanceComplete: false };
}

module.exports = { runMoneyLauncherStdio, fixture };
if (require.main === module) {
  const value = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  runMoneyLauncherStdio({ sourceFile: value('source') }).then(result => {
    const report = value('report');
    if (report) { const output = path.resolve(report); fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' }); }
    console.log(JSON.stringify({ kind: result.kind, passed: result.passed, cases: result.cases.length, failed: result.cases.filter(item => !item.passed), sourceSha256: result.sourceSha256 }));
    if (!result.passed) process.exitCode = 1;
  }).catch(error => { console.error(error.stack); process.exitCode = 1; });
}
