'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { fork } = require('node:child_process');
const { startWindowsProcessTreeSampling } = require('./fixtures/windows-process-memory.cjs');
const epoch = () => performance.timeOrigin + performance.now();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = (promise, ms = 15000) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Test deadline expired')), ms); })]).finally(() => clearTimeout(timer));
};
async function waitFor(test, description, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!test()) { if (Date.now() >= deadline) throw new Error('Timed out: ' + description); await delay(30); }
  return test();
}
function rpc(target, action) {
  return timeout(new Promise((resolve, reject) => {
    const socket = net.connect(target.port, '127.0.0.1'); let body = '';
    socket.setEncoding('utf8'); socket.on('error', reject);
    socket.on('connect', () => socket.end(JSON.stringify(action) + '\n'));
    socket.on('data', chunk => { body += chunk; });
    socket.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
  }), 5000);
}

async function worker() {
  const allocations = [Buffer.alloc(16 * 1024 ** 2, 0x53)], children = [];
  const depth = Number(process.argv[3] || 0);
  setInterval(() => { for (const buffer of allocations) buffer[0] ^= 1; }, 1000);
  function spawnChild(childDepth) {
    // Detached workers survive an intermediate Windows parent's exit. Each has
    // its own test-only TCP control socket and is explicitly stopped in finally.
    const processHandle = fork(__filename, ['--memory-worker', String(childDepth)], { windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    children.push(processHandle);
    return new Promise(resolve => {
      processHandle.on('message', message => {
        if (process.connected) process.send(message);
        if (message.kind === 'worker-ready' && message.pid === processHandle.pid) resolve(message);
      });
    });
  }
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    let body = ''; socket.setEncoding('utf8'); socket.on('data', chunk => { body += chunk; });
    socket.on('end', async () => {
      try {
        const command = JSON.parse(body); let result = { pid: process.pid };
        if (command.action === 'allocate') {
          allocations.push(Buffer.alloc(command.bytes, 0x6a)); result.memory = process.memoryUsage();
        } else if (command.action === 'spawn') result = await spawnChild(0);
        else if (command.action === 'exit') { socket.end(JSON.stringify(result)); setTimeout(() => process.exit(0), 50); return; }
        else if (command.action !== 'ping') throw new Error('Unknown test command');
        socket.end(JSON.stringify(result));
      } catch (error) { socket.end(JSON.stringify({ error: error.message })); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  if (process.connected) process.send({ kind: 'worker-ready', pid: process.pid, parentPid: process.ppid, port: server.address().port });
  if (depth) await spawnChild(depth - 1);
}

async function main() {
  if (process.platform !== 'win32') { console.log('WINDOWS_PROCESS_MEMORY_SKIP_NON_WINDOWS'); return; }
  const argument = name => process.argv.find(item => item.startsWith('--' + name + '='))?.slice(name.length + 3);
  const directory = argument('output-root') ? path.resolve(argument('output-root')) : fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-memory-test-'));
  fs.mkdirSync(directory, { recursive: true });
  const rawFile = path.join(directory, 'samples.jsonl'), resultFile = path.join(directory, 'result.json');
  assert(!fs.existsSync(rawFile) && !fs.existsSync(resultFile), 'Evidence files must be new');
  const children = new Map(), monitors = [], results = { kind: 'windows-process-memory-author-test', startedAt: epoch(), cases: [], errors: [] };
  const target = fork(__filename, ['--memory-worker', '2'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  target.on('message', message => { if (message.kind === 'worker-ready') children.set(message.pid, message); });
  const log = value => fs.appendFileSync(rawFile, JSON.stringify(value) + '\n');
  try {
    await waitFor(() => children.size === 3, 'Root, child and grandchild readiness');
    const root = children.get(target.pid), child = [...children.values()].find(row => row.parentPid === target.pid);
    const grandchild = [...children.values()].find(row => row.parentPid === child.pid);
    const samples = [];
    const monitor = startWindowsProcessTreeSampling(target.pid, { rootProcess: target,
      onSample(sample) { samples.push(sample); log({ test: 'tree', sample }); }, onEvent(event) { log({ test: 'tree', event }); } });
    monitors.push(monitor);
    const ready = await monitor.ready();
    assert(ready.complete);
    await waitFor(() => samples.find(sample => sample.complete && [root, child, grandchild].every(process => sample.rows.some(row => row.Id === process.pid))), 'Full initial process tree');
    const baseline = samples.at(-1);
    assert(baseline.rows.every(row => row.Id !== monitor.monitorPid));
    assert.equal(baseline.rows.find(row => row.Id === grandchild.pid).ParentProcessId, child.pid);
    const rootTicks = baseline.rows.find(row => row.Id === root.pid).StartTimeTicks;
    await rpc(grandchild, { action: 'allocate', bytes: 64 * 1024 ** 2 });
    await rpc(child, { action: 'allocate', bytes: 32 * 1024 ** 2 });
    const grown = await waitFor(() => samples.find(sample => sample.at > baseline.at && sample.complete
      && sample.workingSetBytes - baseline.workingSetBytes >= 80 * 1024 ** 2
      && sample.privateBytes - baseline.privateBytes >= 80 * 1024 ** 2), 'Touched allocations appear in both WS and private totals');
    results.cases.push({ name: 'complete-tree-known-allocations', pids: [root.pid, child.pid, grandchild.pid], rootTicks, monitorPid: monitor.monitorPid,
      baselineWorkingSetBytes: baseline.workingSetBytes, grownWorkingSetBytes: grown.workingSetBytes,
      baselinePrivateBytes: baseline.privateBytes, grownPrivateBytes: grown.privateBytes });
    await rpc(child, { action: 'exit' });
    await waitFor(() => samples.some(sample => sample.at > grown.at && sample.complete && !sample.rows.some(row => row.Id === child.pid)
      && sample.rows.some(row => row.Id === grandchild.pid)), 'A known grandchild stays measured after its parent exits');
    const greatGrandchild = await rpc(grandchild, { action: 'spawn' }); children.set(greatGrandchild.pid, greatGrandchild);
    await waitFor(() => samples.some(sample => sample.complete && sample.rows.some(row => row.Id === greatGrandchild.pid)), 'New descendant below an orphaned known descendant');
    await delay(3600);
    const beforeStop = epoch(), summary = await monitor.stop();
    assert.equal(monitor.stop(), monitor.stop(), 'Stop is idempotent');
    assert.equal(await rpc(root, { action: 'ping' }).then(row => row.pid), root.pid, 'Normal monitor stop leaves the application root alive');
    assert.equal(await rpc(grandchild, { action: 'ping' }).then(row => row.pid), grandchild.pid);
    assert.deepEqual(monitor.errors, []);
    assert(summary.monitorReportedStop && summary.completeSampleCount > 10);
    assert(epoch() - beforeStop < 5000);
    const gaps = samples.slice(1).map(sample => sample.sampleGapMs);
    const p95Gap = [...gaps].sort((a, b) => a - b)[Math.ceil(gaps.length * .95) - 1];
    assert(gaps.every(value => value > 0));
    assert(p95Gap < 500, 'A persistent monitor must sustain approximately 200 ms sampling without per-tick shells');
    assert(samples.every(sample => sample.receivedAt === sample.at && sample.epochMethod === 'node-receipt'), 'Node supplies every epoch timestamp; raw monitor elapsed time preserves the actual sample schedule');
    assert(samples.every(sample => sample.rows.every(row => typeof row.StartTimeTicks === 'string')));
    results.cases.push({ name: 'cadence-lifecycle-orphan-discovery', samples: samples.length, p95GapMs: p95Gap,
      maxGapMs: Math.max(...gaps), stopMs: epoch() - beforeStop, events: monitor.events, errors: monitor.errors });

    const wrongIdentity = startWindowsProcessTreeSampling(root.pid, { expectedStartTimeTicks: '1', onEvent: event => log({ test: 'wrong-start', event }) });
    monitors.push(wrongIdentity);
    await assert.rejects(wrongIdentity.ready(), error => error.code === 'MEMORY_ROOT_START_MISMATCH');
    await wrongIdentity.stop();
    assert(wrongIdentity.errors.some(error => error.code === 'MEMORY_ROOT_START_MISMATCH'));
    const missing = startWindowsProcessTreeSampling(2147483647, { onEvent: event => log({ test: 'missing-root', event }) }); monitors.push(missing);
    await assert.rejects(missing.ready(), error => error.code === 'MEMORY_ROOT_NOT_FOUND');
    await missing.stop();
    results.cases.push({ name: 'bad-pid-and-start-time-rejected', errors: [...wrongIdentity.errors, ...missing.errors] });

    // Here the monitor actually is a descendant of the measured root; exclusion
    // must remove it and any console helper, not merely pass for a sibling.
    const controllerSamples = [];
    const controllerMonitor = startWindowsProcessTreeSampling(process.pid, { onSample(sample) { controllerSamples.push(sample); log({ test: 'monitor-exclusion', sample }); } });
    monitors.push(controllerMonitor); const controllerReady = await controllerMonitor.ready();
    assert(controllerReady.rows.some(row => row.Id === process.pid));
    assert(controllerReady.rows.every(row => row.Id !== controllerMonitor.monitorPid && row.ParentProcessId !== controllerMonitor.monitorPid));
    await controllerMonitor.stop(); assert.deepEqual(controllerMonitor.errors, []);
    results.cases.push({ name: 'monitor-subtree-excluded', rootPid: process.pid, monitorPid: controllerMonitor.monitorPid, rows: controllerReady.rows });

    const { startMemorySampling, LIMITS } = require('./fixtures/scale-electron-ui.cjs');
    assert.equal(LIMITS.processBytes, 2 * 1024 ** 3); assert.equal(LIMITS.stableGrowthRatio, .1);
    let evaluations = 0;
    const appMonitor = startMemorySampling({ process: () => target, evaluate() { evaluations++; throw new Error('CDP must not be invoked on Windows'); } }, sample => log({ test: 'app-wrapper', sample }));
    monitors.push(appMonitor); await appMonitor.ready();
    const osExitMonitor = startWindowsProcessTreeSampling(root.pid, { expectedStartTimeTicks: rootTicks, onEvent: event => log({ test: 'os-root-exit', event }) });
    monitors.push(osExitMonitor); await osExitMonitor.ready();
    await rpc(root, { action: 'exit' });
    await waitFor(() => appMonitor.errors.some(error => error.code === 'MEMORY_ROOT_EXITED' || error.code === 'MEMORY_ROOT_UNAVAILABLE'), 'Root exit is visible as a sampling failure');
    await waitFor(() => osExitMonitor.errors.some(error => error.code === 'MEMORY_ROOT_UNAVAILABLE'), 'OS monitor independently detects root exit without a ChildProcess listener');
    const exited = await appMonitor.stop();
    await osExitMonitor.stop();
    assert.equal(evaluations, 0, 'Windows sampling never evaluates an Electron debugger context');
    assert(exited.monitorReportedStop);
    results.cases.push({ name: 'root-exit-and-no-cdp', evaluations, errors: appMonitor.errors, osErrors: osExitMonitor.errors, summary: exited });
    results.passed = true;
  } catch (error) { results.passed = false; results.errors.push({ message: error.message, stack: error.stack }); throw error; }
  finally {
    await Promise.allSettled(monitors.map(monitor => monitor.stop()));
    for (const child of [...children.values()].reverse()) { try { await rpc(child, { action: 'exit' }); } catch {} }
    if (target.exitCode === null && target.signalCode === null) target.kill();
    results.endedAt = epoch(); fs.writeFileSync(resultFile, JSON.stringify(results, null, 2) + '\n');
    console.log(JSON.stringify({ passed: results.passed, directory, cases: results.cases.map(item => item.name), errors: results.errors }));
  }
}

(process.argv[2] === '--memory-worker' ? worker() : main()).catch(error => { console.error(error); process.exitCode = 1; });
