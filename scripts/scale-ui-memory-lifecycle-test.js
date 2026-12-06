'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const sourcePath = path.join(__dirname, 'fixtures/scale-electron-ui.cjs');
const source = fs.readFileSync(sourcePath, 'utf8'), localRequire = createRequire(sourcePath);

async function check(failureStage) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-memory-lifecycle-'));
  const calls = [], failure = new Error('Expected startup failure: ' + failureStage);
  const locator = { async fill() {}, async click() {}, async waitFor() {}, first() { return this; } };
  const page = { setDefaultTimeout() {}, on() {}, locator() { return locator; }, async waitForFunction() {},
    async screenshot() { calls.push('screenshot'); }, async evaluate() { return { enabled: true }; } };
  const application = { process() { return { pid: 4242 }; }, async firstWindow() { if (failureStage === 'first-window') throw failure; return page; },
    async evaluate() { if (failureStage === 'desktop-path') throw failure; }, async close() { calls.push('application-close'); } };
  const memory = { errors: [], ready() {
    const ready = failureStage === 'memory-ready' ? Promise.reject(failure) : Promise.resolve(); ready.catch(() => {}); return ready;
  }, async stop() { calls.push('memory-stop'); } };
  const exports = {};
  const context = { module: { exports }, exports, __dirname: path.dirname(sourcePath), process, performance, setInterval, clearInterval, setTimeout,
    require(name) {
      if (name === './windows-process-memory.cjs') return { startWindowsProcessTreeSampling() { calls.push('memory-start'); if (failureStage === 'memory-start') throw failure; return memory; } };
      if (name.includes('/playwright')) return { _electron: { async launch() { calls.push('application-launch'); return application; } } };
      if (name.includes('/electron')) return 'test-no-electron-launch';
      return localRequire(name);
    } };
  vm.runInNewContext(source, context, { filename: sourcePath });
  try {
    await assert.rejects(context.module.exports.launchSession({ root, dataRoot: root, credentials: { username: 'test', password: 'fixture' } }, root), error => error === failure);
    assert.equal(calls.filter(call => call === 'application-close').length, 1, 'Every post-launch failure closes the application');
    assert.equal(calls.filter(call => call === 'memory-stop').length, failureStage === 'memory-start' ? 0 : 1, 'Every created monitor is stopped');
    if (failureStage !== 'memory-start') assert(calls.indexOf('memory-stop') < calls.indexOf('application-close'));
    return { failureStage, calls };
  } finally {
    fs.unlinkSync(path.join(root, 'local-release.json'));
    for (const name of ['chrome', 'desktop', 'performance']) fs.rmdirSync(path.join(root, name));
    fs.rmdirSync(root);
  }
}

(async () => {
  const cases = [];
  for (const stage of ['memory-start', 'first-window', 'desktop-path', 'memory-ready']) cases.push(await check(stage));
  console.log(JSON.stringify({ passed: true, cases }));
})().catch(error => { console.error(error); process.exitCode = 1; });
