'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto');
const codec = require('../src/store/backup-file-crypto');
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-file-crypto-'));
  const source = path.join(root, 'plain.json'), encrypted = path.join(root, 'encrypted.bmbackup'), decoded = path.join(root, 'decoded.json');
  const chunk = Buffer.from('订单历史保持原样。'.repeat(2048)), file = fs.openSync(source, 'wx');
  const expected = crypto.createHash('sha256');
  try { for (let index = 0; index < 400; index++) { fs.writeSync(file, chunk); expected.update(chunk); } }
  finally { fs.closeSync(file); }
  let encryptionBytes = 0, decryptionBytes = 0;
  await codec.encryptBackupFile(source, encrypted, 'isolated-test-password', { onProgress: value => { assert(value.bytes > encryptionBytes); encryptionBytes = value.bytes; } });
  assert.equal(codec.inspectBackupFile(encrypted).plaintextBytes, fs.statSync(source).size);
  await codec.decryptBackupFile(encrypted, decoded, 'isolated-test-password', { onProgress: value => { assert(value.bytes > decryptionBytes); decryptionBytes = value.bytes; } });
  const actual = crypto.createHash('sha256'); for await (const part of fs.createReadStream(decoded)) actual.update(part);
  assert.equal(actual.digest('hex'), expected.digest('hex'));
  assert.equal(encryptionBytes, decryptionBytes);
  const wrong = path.join(root, 'wrong.json');
  await assert.rejects(codec.decryptBackupFile(encrypted, wrong, 'incorrect-password'), error => error.code === 'BACKUP_PASSWORD_INVALID');
  assert.equal(fs.existsSync(wrong), false);
  const controller = new AbortController(), cancelled = path.join(root, 'cancelled.bmbackup');
  await assert.rejects(codec.encryptBackupFile(source, cancelled, 'isolated-test-password', {
    signal: controller.signal, onProgress: () => controller.abort()
  }), error => error.name === 'AbortError');
  assert.equal(fs.existsSync(cancelled), false);
  assert.equal(fs.readdirSync(root).some(name => name.includes('.partial-')), false);
  await assert.rejects(codec.encryptBackupFile(source, encrypted, 'isolated-test-password'), error => error.code === 'BACKUP_TARGET_EXISTS');
  console.log('BACKUP_FILE_CRYPTO_PASS', { fileBytes: decryptionBytes, root });
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
