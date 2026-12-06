'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const resourceHelpers = require('./test-paths');

const sourcePath = path.join(__dirname, 'experience-workspace-test.js');
const source = fs.readFileSync(sourcePath);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const ownedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-experience-startup-control-'));
const events = [];
let server, response, launchCalls = 0, fixtureCalls = 0, removed = false;
const controlledError = new Error('Controlled Electron launch rejection before GUI');
const deadline = setTimeout(() => { console.error('EXPERIENCE_STARTUP_CLEANUP_TIMEOUT'); process.exit(1); }, 30000);
const runtime = {
  __dirname, process: { env: { BUSINESS_MANAGER_EXPERIENCE_SCREENSHOTS: path.join(ownedRoot, 'shots') }, exitCode: 0 },
  console: { log() {}, error(error) { events.push({ event: 'caught-launch-error', message: String(error) }); } },
  require(name) {
    if (name === 'assert/strict') return assert;
    if (name === 'fs') return fs;
    if (name === 'path') return path;
    if (name === 'os') return { tmpdir: () => ownedRoot };
    if (name === 'http') return { createServer(handler) {
      server = http.createServer(handler);
      server.on('listening', () => events.push({ event: 'listening', port: server.address().port }));
      server.on('close', () => events.push({ event: 'closed' }));
      return server;
    } };
    if (name.endsWith('/playwright')) return { _electron: { async launch() {
      launchCalls++;
      response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/models');
      assert.equal(response.status, 200);
      response = await response.json();
      throw controlledError;
    } } };
    if (name.endsWith('/electron')) return 'unused-controlled-electron';
    if (name === './fixtures/complete-ui-fixture.cjs') return { async completeFixtureState() {
      fixtureCalls++;
      throw new Error('Fixture must not be read before Electron is available');
    } };
    if (name === './test-paths') return { ...resourceHelpers, removeDir(target) {
      const absolute = path.resolve(target);
      assert(absolute.startsWith(ownedRoot + path.sep), 'Remove only the explicitly owned startup fixture');
      assert(!fs.lstatSync(absolute).isSymbolicLink());
      fs.rmSync(absolute, { recursive: true, force: true });
      removed = true;
    } };
    throw new Error('Unexpected startup dependency: ' + name);
  }
};

(async () => {
  try {
    await vm.runInNewContext(source.toString('utf8'), runtime, { filename: sourcePath });
    assert.equal(launchCalls, 1);
    assert.equal(fixtureCalls, 0, 'Launch failure must not read or replace a business fixture');
    assert.deepEqual(response, { data: [{ id: 'experience-model' }] });
    assert.equal(runtime.process.exitCode, 1, 'The controlled launch failure remains a failed script outcome');
    assert.equal(server.listening, false);
    assert.equal(server.address(), null);
    assert(events.some(row => row.event === 'closed'));
    assert.equal(removed, false, 'Launch failure must preserve its owned fixture for diagnosis');
    const preservedFixtures = fs.readdirSync(ownedRoot).filter(name => name.startsWith('business-manager-experience-test-'));
    assert.equal(preservedFixtures.length, 1, 'The actual startup fixture remains available after failure');
    assert(events.some(row => row.event === 'caught-launch-error' && row.message.includes(controlledError.message)),
      'The actual launch error must reach the script error handler');
    assert.equal(hash(fs.readFileSync(sourcePath)), hash(source));
    fs.writeFileSync(path.join(ownedRoot, 'result.json'), JSON.stringify({ passed: true, guiStarted: false,
      sourceSha256: hash(source), actualLoopbackProvider: true, response, events, providerClosed: true,
      fixtureReads: fixtureCalls, fixtureRemoved: removed, preservedFixtures,
      helperSha256: hash(fs.readFileSync(path.join(__dirname, 'test-paths.js'))) }, null, 2) + '\n');
    console.log('EXPERIENCE_STARTUP_CLEANUP_PASS ' + ownedRoot);
  } finally {
    clearTimeout(deadline);
    if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
