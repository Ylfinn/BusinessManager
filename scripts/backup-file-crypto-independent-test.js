'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto');
const codec = require('../src/store/backup-file-crypto');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-backup-crypto-review-'));
const directory = require('./test-evidence-path').validationPath('business');
fs.mkdirSync(directory, { recursive: true });
const evidencePath = path.join(directory, 'backup-crypto-independent-' + Date.now().toString(36) + '.json');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sourceFile = path.resolve(__dirname, '../src/store/backup-file-crypto.js');
const evidence = { startedAt: new Date().toISOString(), root, sourceHashBefore: hash(sourceFile), observations: [] };
function save() { evidence.sourceHashAfter = hash(sourceFile); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
const partials = () => fs.readdirSync(root).filter(name => name.includes('.partial-'));
(async () => {
  try {
    const first = path.join(root, 'a.json'), second = path.join(root, 'b.json');
    fs.writeFileSync(first, JSON.stringify({ name: '独立备份甲', padding: 'a'.repeat(2 * 1024 * 1024) }));
    fs.writeFileSync(second, JSON.stringify({ name: '独立备份乙', padding: 'b'.repeat(2 * 1024 * 1024) }));
    const plainHash = hash(first), encrypted = path.join(root, 'encrypted.bmbackup'), roundtrip = path.join(root, 'roundtrip.json');
    const sealed = await codec.encryptBackupFile(first, encrypted, 'independent-password');
    const opened = await codec.decryptBackupFile(encrypted, roundtrip, 'independent-password');
    assert.equal(hash(roundtrip), plainHash); assert.equal(opened.fileSha256, plainHash); assert.equal(sealed.fileSha256, hash(encrypted));
    assert.deepEqual(partials(), []);
    evidence.observations.push({ stage: 'encrypted-roundtrip', plainHash, encryptedHash: sealed.fileSha256, bytes: opened.fileBytes }); save();
    const wrong = path.join(root, 'wrong.json');
    await assert.rejects(codec.decryptBackupFile(encrypted, wrong, 'incorrect-password'), error => error.code === 'BACKUP_PASSWORD_INVALID');
    assert(!fs.existsSync(wrong)); assert.deepEqual(partials(), []);
    const corrupt = path.join(root, 'corrupt.bmbackup'); fs.copyFileSync(encrypted, corrupt);
    const descriptor = fs.openSync(corrupt, 'r+');
    try { const byte = Buffer.alloc(1); fs.readSync(descriptor, byte, 0, 1, fs.statSync(corrupt).size - 100); byte[0] ^= 1; fs.writeSync(descriptor, byte, 0, 1, fs.statSync(corrupt).size - 100); }
    finally { fs.closeSync(descriptor); }
    await assert.rejects(codec.decryptBackupFile(corrupt, wrong, 'independent-password'), error => error.code === 'BACKUP_PASSWORD_INVALID');
    assert(!fs.existsSync(wrong)); assert.deepEqual(partials(), []);
    evidence.observations.push({ stage: 'wrong-password-and-tampered-ciphertext-cleanup' }); save();
    const cancelledPath = path.join(root, 'cancelled.json'), controller = new AbortController();
    await assert.rejects(codec.copyBackupFile(first, cancelledPath, { signal: controller.signal, onProgress() { controller.abort(); } }), error => error.name === 'AbortError');
    assert(!fs.existsSync(cancelledPath)); assert.deepEqual(partials(), []);
    const guardedPath = path.join(root, 'guarded.json'); let checks = 0;
    await assert.rejects(codec.copyBackupFile(first, guardedPath, { assertCurrent() { if (++checks >= 3) throw Object.assign(Error('Revoked review session'), { code: 'SESSION_EXPIRED' }); } }), error => error.code === 'SESSION_EXPIRED');
    assert(!fs.existsSync(guardedPath)); assert.deepEqual(partials(), []);
    const mismatch = path.join(root, 'mismatch.json');
    await assert.rejects(codec.copyBackupFile(first, mismatch, { expectedOutputHash: '0'.repeat(64) }), error => error.code === 'BACKUP_SOURCE_CHANGED');
    assert(!fs.existsSync(mismatch)); assert.deepEqual(partials(), []);
    evidence.observations.push({ stage: 'cancellation-guard-and-checksum-rejection-cleanup' }); save();
    const raced = path.join(root, 'same-second-export.json');
    const results = await Promise.allSettled([codec.copyBackupFile(first, raced), codec.copyBackupFile(second, raced)]);
    const accepted = results.filter(result => result.status === 'fulfilled');
    evidence.observations.push({ stage: 'concurrent-export-publication', actualHash: hash(raced), results: results.map(result => result.status === 'fulfilled'
      ? { status: result.status, ...result.value } : { status: result.status, code: result.reason.code, message: result.reason.message }) }); save();
    assert.equal(accepted.length, 1, 'Concurrent exports must not both report success while one silently replaces the other target');
    assert.equal(accepted[0].value.fileSha256, hash(raced)); assert.deepEqual(partials(), []);
    const existingHash = hash(raced);
    await assert.rejects(codec.copyBackupFile(second, raced), error => error.code === 'BACKUP_TARGET_EXISTS');
    assert.equal(hash(raced), existingHash);
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root); }
  console.log('BACKUP_CRYPTO_INDEPENDENT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
