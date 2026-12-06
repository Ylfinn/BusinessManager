'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), { verifyBackupIntegrity } = require('../src/store/backup-integrity-process');
const { createStoreWorkerPool } = require('../src/store/worker-pool');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-backup-cancel-'));
const source = path.join(root, 'source.sqlite'), destination = path.join(root, 'private-copy.sqlite');
const db = native.openNativeDatabase(source);
db.run('CREATE TABLE reference(id INTEGER PRIMARY KEY); CREATE TABLE items(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES reference(id)); INSERT INTO reference VALUES(1); INSERT INTO items VALUES(1,1);'); db.close();
const sourceHash = native.hashFile(source), evidence = { root, engine: process.argv.includes('--native') ? 'native' : 'builtin', cases: [] };
let pool, background, writer;
const waitFor = async check => { const deadline = Date.now() + 10000; while (!check()) { if (Date.now() > deadline) throw new Error('Barrier timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
(async () => {
  try {
    const verified = await verifyBackupIntegrity(source); assert(verified.exited && verified.quickCheck === 'ok');
    const invalid = path.join(root, 'invalid.sqlite'); fs.copyFileSync(source, invalid);
    const bad = native.openNativeDatabase(invalid); bad.native.pragma('foreign_keys=OFF'); bad.run('INSERT INTO items VALUES(2,999)'); bad.close();
    await assert.rejects(verifyBackupIntegrity(invalid), error => error.code === 'BACKUP_FOREIGN_KEY_FAILED' && error.verifierExited === true, 'A real FK failure remains a failure, not cancellation or success');
    evidence.cases.push({ name: 'valid-and-real-invalid-child-results', verified });

    pool = createStoreWorkerPool({ adapterModule: path.join(__dirname, 'fixtures/store-backup-cancel-adapter.cjs'), environment: { root, source, destination }, requestTimeoutMs: 10000 });
    await pool.start();
    background = pool.call('createAutomaticDatabaseBackup', [], { background: true, workerId: 'reader:1', timeoutMs: 30000 }); background.catch(() => {});
    await waitFor(() => fs.existsSync(path.join(root, 'verification-started')));
    writer = pool.call('mutateActionInDatabase', ['held-test-write']); writer.catch(() => {});
    await waitFor(() => fs.existsSync(path.join(root, 'writer-started')));
    const started = performance.now(); let closed = false;
    const closing = pool.close({ cancelReads: true, timeoutMs: 10000 }).then(value => { closed = true; return value; });
    await assert.rejects(background, error => error.code === 'DB_RPC_CANCELLED');
    await waitFor(() => fs.existsSync(path.join(root, 'verifier-closed')));
    await waitFor(() => !fs.existsSync(destination));
    assert.equal(closed, false, 'Read cancellation cannot claim drained while an admitted writer is still active');
    assert.equal(fs.existsSync(path.join(root, 'writer-committed')), false);
    const cancellationMs = performance.now() - started;
    assert(cancellationMs < 3000, 'A single long native read in the verifier is interruptible through the OS process boundary');
    assert.equal(native.hashFile(source), sourceHash, 'Cancelling verification leaves the source unchanged');
    fs.writeFileSync(path.join(root, 'release-writer'), 'release');
    assert.equal((await writer).committed, true);
    const result = await closing; assert(result.closed && result.acknowledged.length === 3);
    assert(fs.existsSync(path.join(root, 'writer-committed')));
    evidence.cases.push({ name: 'cancel-native-verifier-and-drain-writer', cancellationMs, acknowledged: result.acknowledged, sourceHash });

    const hashInput = path.join(root, 'hash.bin');
    fs.writeFileSync(hashInput, Buffer.alloc(16 * 1024 * 1024, 0x57));
    assert.equal(await native.hashFileStreaming(hashInput), crypto.createHash('sha256').update(fs.readFileSync(hashInput)).digest('hex'));
    const controller = new AbortController();
    const hashing = native.hashFileStreaming(hashInput, { signal: controller.signal });
    setImmediate(() => controller.abort());
    await assert.rejects(hashing, error => error.name === 'AbortError' || error.code === 'ABORT_ERR');
    fs.unlinkSync(hashInput);
    evidence.cases.push({ name: 'streaming-hash-exact-and-cancellable' });
    evidence.passed = true; console.log('BACKUP_INTEGRITY_CANCEL_PASS', JSON.stringify({ root, engine: evidence.engine, cases: evidence.cases.length }));
  } catch (error) { evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; console.error(error.stack); process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(root, 'release-writer'), 'release');
    await pool?.close({ cancelReads: true, timeoutMs: 10000 }).catch(() => {}); await Promise.allSettled([background, writer]);
    fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(root, 'evidence.json'));
  }
})();
