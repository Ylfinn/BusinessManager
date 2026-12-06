'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const assert = require('node:assert/strict');
const repository = path.resolve(__dirname, '..');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// The barrier observes the real writer queue; all database work uses the
// production adapter and Store. No production method or guard is replaced.
async function createStoreWorkerAdapter(options) {
  const adapter = await require('../src/store/worker-adapter').createStoreWorkerAdapter(options);
  const log = value => fs.appendFileSync(process.env.STARTUP_SECURITY_TEST_LOG, JSON.stringify(value) + '\n');
  return { ...adapter,
    async initialize() {
      const identity = await adapter.initialize();
      log({ kind: 'initialized', role: options.role, driver: require('../src/store/sqlite-driver').nativeDriverStatus() });
      return identity;
    },
    async execute(request) {
      if (request.operation?.id === 'queued-startup' && process.env.STARTUP_SECURITY_TEST_GATE) {
        log({ kind: 'writer-held' });
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(process.env.STARTUP_SECURITY_TEST_GATE)) {
          request.assertCurrent();
          assert(Date.now() < deadline, 'The writer queue barrier was not released');
          await pause(10);
        }
      }
      return adapter.execute(request);
    }
  };
}

async function run() {
  const builtin = process.argv.includes('--builtin');
  const sourceFiles = [path.relative(repository, __filename), 'src/store.js', 'src/store/worker-adapter.js',
    'src/store/worker-runtime.js', 'src/store/worker-pool.js', 'src/shared/maintenance-journal.js',
    'scripts/audit26-upgrade-runtime-test.cjs'];
  const sourceHashes = () => Object.fromEntries(sourceFiles.map(file => [file, hash(fs.readFileSync(path.join(repository, file)))]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-startup-security-fence-'));
  const report = { root, builtin, sourceBefore: sourceHashes(), checks: [], gui: false };
  let pool;
  try {
    assert(process.versions.electron, 'The test must use the project Electron Node runtime');
    const seedRoot = path.join(root, 'seed');
    const seedEnvironment = { ...process.env, ELECTRON_RUN_AS_NODE: '1', BUSINESS_MANAGER_UPDATE_PENDING: '0' };
    delete seedEnvironment.BUSINESS_MANAGER_UPDATE_ROOT;
    delete seedEnvironment.BUSINESS_MANAGER_UPDATE_ATTEMPT;
    const seed = cp.spawnSync(process.execPath, [path.join(repository, 'scripts/audit26-upgrade-runtime-test.cjs'), '--seed', seedRoot],
      { cwd: repository, env: seedEnvironment, windowsHide: true, encoding: 'utf8', timeout: 60000 });
    save(path.join(root, 'seed-command.json'), { status: seed.status, stdout: seed.stdout, stderr: seed.stderr });
    assert.equal(seed.status, 0, seed.stderr || seed.stdout);
    const dataRoot = path.join(root, 'data'), install = path.join(root, 'install');
    const appPath = path.join(install, 'versions', '0.9.99', 'resources', 'app');
    fs.mkdirSync(dataRoot); fs.mkdirSync(appPath, { recursive: true });
    const { contractForMode } = require('../src/shared/update-data-contract');
    const contract = contractForMode('bridge');
    save(path.join(appPath, 'package.json'), { name: 'business-manager-startup-fence', version: '0.9.99', main: 'entry.cjs' });
    fs.writeFileSync(path.join(appPath, 'entry.cjs'), '// Isolated package identity for the real database workers.\n');
    save(path.join(path.dirname(appPath), 'update-data-contract.json'), contract);
    save(path.join(install, 'pending-update.json'), { layoutVersion: 1, attemptId: 'startup-fence', state: 'booting' });
    const database = path.join(dataRoot, 'business-manager.sqlite'), backup = path.join(root, 'source.sqlite');
    fs.copyFileSync(path.join(seedRoot, 'source.sqlite'), database);
    const { DatabaseSync } = require('node:sqlite');
    const passwords = require('../src/shared/mobile-order');
    const db = new DatabaseSync(database);
    try {
      db.prepare(`INSERT INTO admin_recovery(user_id,security_question,security_answer_hash,recovery_code_hash,
        recovery_code_issued_at,failed_attempts,locked_until,last_recovered_at,created_at,updated_at)
        VALUES(?,?,?,?,?,4,?,?,?,?)`).run(1, 'Private test question', passwords.hashPassword('Private test answer'),
        passwords.hashPassword('Private test recovery'), '2026-11-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
        '2026-10-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    } finally { db.close(); }
    fs.copyFileSync(database, backup);
    const backupHash = hash(fs.readFileSync(backup));
    Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_UPDATE_ROOT: install,
      BUSINESS_MANAGER_UPDATE_PENDING: '1', BUSINESS_MANAGER_UPDATE_ATTEMPT: 'startup-fence',
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: builtin ? '1' : '0',
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
      STARTUP_SECURITY_TEST_LOG: path.join(root, 'worker.jsonl') });
    const environment = { dataRoot, appPath, resourcesPath: path.dirname(appPath), isPackaged: true,
      version: '0.9.99', dataContract: contract };
    const { createStoreWorkerPool } = require('../src/store/worker-pool');
    const startPool = async () => {
      pool = createStoreWorkerPool({ adapterModule: __filename, environment });
      await pool.start();
      assert.equal(pool.status().workers.filter(worker => worker.role === 'reader').length, 2);
    };
    const quote = value => '"' + value.replaceAll('"', '""') + '"';
    const snapshot = label => {
      const connection = new DatabaseSync(database, { readOnly: true });
      try {
        const schema = connection.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
        const tables = {};
        for (const table of schema.filter(row => row.type === 'table')) {
          const keys = connection.prepare('PRAGMA table_info(' + quote(table.name) + ')').all()
            .filter(column => column.pk).sort((a, b) => a.pk - b.pk);
          const order = keys.length ? keys.map(column => quote(column.name)).join(',') : 'rowid';
          tables[table.name] = connection.prepare('SELECT * FROM ' + quote(table.name) + ' ORDER BY ' + order).all();
        }
        assert.equal(connection.prepare('PRAGMA quick_check').get().quick_check, 'ok');
        assert.deepEqual(connection.prepare('PRAGMA foreign_key_check').all(), []);
        const result = { tables, schema };
        save(path.join(root, label + '.json'), result);
        return result;
      } finally { connection.close(); }
    };
    const trusted = { context: { system: true }, actorKey: 'system' };
    await startPool();
    const state = await pool.call('queryRuntimeState', [], trusted);
    const before = snapshot('before');
    const beforeUsers = structuredClone(state.users);
    const afterUsers = beforeUsers.map(user => ({ ...user, password: passwords.hashPassword(
      String(user.password || '').trim() || (user.username === 'admin' ? 'admin123' : '123456')) }));
    const args = [beforeUsers, afterUsers, Boolean(state.settings.initialAdminSetupRequired)];
    const first = await pool.request('persistStartupSecurityInDatabase', args, { ...trusted, operationId: 'startup-security' });
    assert(first.committed && first.result.changed);
    assert.equal(first.revision, 1);
    const after = snapshot('after');
    assert.deepEqual(after.schema, before.schema);
    assert.deepEqual(Object.keys(before.tables).filter(name => JSON.stringify(before.tables[name]) !== JSON.stringify(after.tables[name])).sort(),
      ['app_meta', 'app_user', 'local_mutation_receipt']);
    for (const name of Object.keys(before.tables)) if (!['app_meta', 'app_user', 'local_mutation_receipt'].includes(name)) {
      assert.deepEqual(after.tables[name], before.tables[name], name + ' changed during startup');
    }
    const currentUsers = after.tables.app_user.map(row => JSON.parse(row.payload_json));
    for (const user of currentUsers) {
      const original = beforeUsers.find(row => row.id === user.id);
      assert(await passwords.verifyPasswordAsync(String(original.password || '').trim() || (user.username === 'admin' ? 'admin123' : '123456'), user.password));
      assert.deepEqual({ ...user, password: null }, { ...original, password: null });
    }
    assert.equal(after.tables.admin_recovery[0].failed_attempts, 4);
    const receipt = after.tables.local_mutation_receipt.find(row => row.request_id === 'startup-security');
    assert(receipt && receipt.actor_key === 'system' && receipt.method === 'persistStartupSecurityInDatabase' && receipt.mutation_revision === 1);
    report.checks.push('startup preserves credentials, all business tables and local recovery lock; one atomic receipt');
    const replay = await pool.request('persistStartupSecurityInDatabase', args, { ...trusted, operationId: 'startup-security' });
    assert(replay.replayed && replay.committed);
    assert.deepEqual(snapshot('replay'), after);
    report.checks.push('same startup operation replays without a second commit');
    const startupArgs = [currentUsers, currentUsers, Boolean(state.settings.initialAdminSetupRequired)];
    const reject = async (label, method, values, options, predicate) => {
      const prior = snapshot(label + '-before');
      await assert.rejects(pool.request(method, values, { operationId: label, ...options }), error =>
        error.outcome === 'not-committed' && predicate(error));
      assert.deepEqual(snapshot(label + '-after'), prior);
      assert.equal(pool.status().unknownOperations.length, 0);
      report.checks.push(label);
    };
    await reject('missing-system', 'persistStartupSecurityInDatabase', startupArgs,
      { context: { system: false }, actorKey: 'system' }, error => error.code === 'DB_RPC_AUTHORITY_REQUIRED');
    await reject('wrong-actor', 'persistStartupSecurityInDatabase', startupArgs,
      { context: { system: true }, actorKey: 'system:ipc' }, error => error.code === 'UPDATE_COMMIT_REQUIRED');
    const admin = currentUsers.find(user => user.id === 1);
    const role = after.tables.role.map(row => JSON.parse(row.payload_json)).find(row => row.id === admin.roleId);
    const authority = { type: 'desktop', userId: 1,
      fingerprint: require('../src/store/worker-control').authorityFingerprint(admin, role, state.settings.systemAdminRoleId) };
    await reject('desktop-authority', 'persistStartupSecurityInDatabase', startupArgs,
      { ...trusted, context: { system: true, authority } }, error => error.code === 'UPDATE_COMMIT_REQUIRED');
    await reject('other-system-method', 'saveCompatibilitySnapshot', [null], trusted, error => error.code === 'UPDATE_COMMIT_REQUIRED');
    const ordinaryArgs = ['desktop-customer-save', { name: 'Blocked customer', salesRep: 'Upgrade Rep', actor: 'admin', actorId: 1 }];
    await reject('ordinary-write', 'mutateActionInDatabase', ordinaryArgs, trusted, error => error.code === 'UPDATE_COMMIT_REQUIRED');
    const differentUsers = structuredClone(currentUsers); differentUsers[0].password = passwords.hashPassword('Different test password');
    await reject('password-change', 'persistStartupSecurityInDatabase', [currentUsers, differentUsers, startupArgs[2]], trusted,
      error => /启动认证只能/.test(error.message));
    const staleUsers = structuredClone(currentUsers); staleUsers[0].username += '-stale';
    await reject('stale-user', 'persistStartupSecurityInDatabase', [staleUsers, currentUsers, startupArgs[2]], trusted,
      error => /启动期间用户身份已变化/.test(error.message));
    await pool.close(); pool = null;
    const gate = path.join(root, 'release-writer'); process.env.STARTUP_SECURITY_TEST_GATE = gate;
    await startPool();
    const queueBefore = snapshot('queue-before');
    const startup = pool.request('persistStartupSecurityInDatabase', startupArgs, { ...trusted, operationId: 'queued-startup' });
    const deadline = Date.now() + 3000;
    while (!fs.readFileSync(process.env.STARTUP_SECURITY_TEST_LOG, 'utf8').includes('writer-held')) {
      assert(Date.now() < deadline, 'The real writer did not reach the barrier'); await pause(10);
    }
    const ordinary = pool.request('mutateActionInDatabase', ordinaryArgs, { ...trusted, operationId: 'queued-ordinary' })
      .then(value => ({ value }), error => ({ error }));
    await pause(10);
    assert.equal(pool.status().workers.find(worker => worker.role === 'writer').queued, 1);
    fs.writeFileSync(gate, 'release');
    const allowed = await startup, blocked = await ordinary;
    assert(allowed.committed && allowed.result.changed === false && allowed.revision === 2);
    assert.equal(blocked.error.code, 'UPDATE_COMMIT_REQUIRED'); assert.equal(blocked.error.outcome, 'not-committed');
    const queueAfter = snapshot('queue-after');
    for (const name of Object.keys(queueBefore.tables)) if (!['app_meta', 'local_mutation_receipt'].includes(name)) {
      assert.deepEqual(queueAfter.tables[name], queueBefore.tables[name], name + ' changed through queued business write');
    }
    assert.deepEqual(queueAfter.schema, queueBefore.schema);
    assert(!queueAfter.tables.local_mutation_receipt.some(row => row.request_id === 'queued-ordinary'));
    assert(queueAfter.tables.local_mutation_receipt.some(row => row.request_id === 'queued-startup'));
    assert.equal(pool.status().unknownOperations.length, 0);
    report.checks.push('queued ordinary write remains blocked after startup commits');
    const protocol = require('../src/store/rpc-protocol'), { Worker } = require('node:worker_threads');
    const epoch = crypto.randomUUID();
    const worker = new Worker(path.join(repository, 'src/store/worker-runtime.js'), { workerData: {
      protocolVersion: protocol.PROTOCOL_VERSION, role: 'reader', epoch, adapterModule: __filename, environment } });
    const waitMessage = predicate => new Promise((resolve, reject) => {
      const finish = (error, value) => { clearTimeout(timer); worker.off('message', listener); worker.off('error', failed); error ? reject(error) : resolve(value); };
      const listener = message => { if (predicate(message)) finish(null, message); };
      const failed = error => finish(error);
      const timer = setTimeout(() => finish(Error('Reader role control timed out')), 5000);
      worker.on('message', listener); worker.once('error', failed);
    });
    try {
      const ready = await waitMessage(message => message.type === 'ready');
      const requestId = crypto.randomUUID(), response = waitMessage(message => message.type === 'error' && message.requestId === requestId);
      worker.postMessage({ protocolVersion: protocol.PROTOCOL_VERSION, epoch, type: 'request', requestId,
        method: 'persistStartupSecurityInDatabase', args: startupArgs, ...trusted,
        expected: { generation: ready.generation, revision: ready.revision },
        operation: { id: 'reader-write', fingerprint: protocol.operationFingerprint('persistStartupSecurityInDatabase', startupArgs, 'system', ready.generation) },
        cancellationFlag: new SharedArrayBuffer(4), deadlineAt: Date.now() + 5000, maxResponseBytes: 1024 * 1024 });
      const denied = await response;
      assert.equal(denied.error.code, 'DB_RPC_ROLE_FORBIDDEN'); assert.equal(denied.error.outcome, 'not-committed');
      const closed = waitMessage(message => message.type === 'closed');
      worker.postMessage({ protocolVersion: protocol.PROTOCOL_VERSION, epoch, type: 'close' }); await closed;
    } finally { await worker.terminate(); }
    assert.deepEqual(snapshot('reader-after'), queueAfter);
    report.checks.push('real read worker rejects trusted-looking startup writes');
    await pool.close(); pool = null;
    assert.equal(hash(fs.readFileSync(backup)), backupHash);
    report.driverEvidence = fs.readFileSync(process.env.STARTUP_SECURITY_TEST_LOG, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(row => row.kind === 'initialized');
    assert(report.driverEvidence.length >= 7);
    assert(report.driverEvidence.every(row => row.driver.nativeAvailable && row.driver.driver === (builtin ? 'node:sqlite' : 'better-sqlite3')));
    report.checks.push('actual requested disk driver and unchanged source backup');
    report.passed = true;
  } catch (error) { report.passed = false; report.error = { code: error.code, outcome: error.outcome, message: error.message, stack: error.stack }; }
  finally {
    try { await pool?.close({ timeoutMs: 10000 }); } catch (error) { report.passed = false; report.closeError = error.message; }
    report.sourceAfter = sourceHashes(); report.sourceStable = JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter);
    if (!report.sourceStable) report.passed = false;
    report.completedAt = new Date().toISOString(); save(path.join(root, 'result.json'), report);
    console.log(JSON.stringify({ passed: report.passed, builtin, sourceStable: report.sourceStable, checks: report.checks,
      error: report.error, result: path.join(root, 'result.json') }));
    if (!report.passed) process.exitCode = 1;
  }
}
module.exports = { createStoreWorkerAdapter };
if (require.main === module) {
  if (process.versions.electron) run().catch(error => { console.error(error.stack); process.exitCode = 1; });
  else {
    const electron = require(path.join(repository, 'vendor/test-runner/node_modules/electron'));
    const child = cp.spawnSync(electron, [__filename, ...process.argv.slice(2)], { cwd: repository, windowsHide: true,
      encoding: 'utf8', timeout: 90000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    process.stdout.write(child.stdout || ''); process.stderr.write(child.stderr || '');
    if (child.error) console.error(child.error.message);
    process.exitCode = child.status === 0 ? 0 : 1;
  }
}
