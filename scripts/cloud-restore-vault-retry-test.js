'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { createCloudService } = require('../src/cloud-service');
const baseline = process.argv.includes('--capture-baseline');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-vault-retry-'));
const source = path.join(__dirname, '../src/cloud-service.js');
const key = crypto.randomBytes(32);
let available = true;
const safeStorage = { isEncryptionAvailable: () => available,
  encryptString(value) { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]); },
  decryptString(value) { const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12)); decipher.setAuthTag(value.subarray(-16));
    return Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]).toString('utf8'); }
};
const entries = [{ id: 'isolated-task', backupId: 'isolated-backup', token: 'isolated-confirmation-only-token', localState: 'restored' }];
const results = [];
try {
  const service = createCloudService({ userDataPath: root, safeStorage });
  service.writeRestoreConfirmations(entries);
  available = false;
  assert.throws(() => service.readRestoreConfirmations(), { code: 'CLOUD_RESTORE_STORAGE_UNAVAILABLE' });
  available = true;
  let error, retried;
  try { retried = service.readRestoreConfirmations(); } catch (failure) { error = failure; }
  if (baseline) assert.equal(error?.code, 'CLOUD_RESTORE_STORAGE_UNAVAILABLE');
  else { assert.equal(error, undefined); assert.deepEqual(retried, entries); }
  results.push({ kind: 'temporary-secure-storage-unavailable', retryError: error?.code || null, recovered: !!retried });
  if (!baseline) {
    const originalRead = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file) === path.join(root, 'cloud-restore.secure.json')) throw Object.assign(new Error('Isolated transient file lock'), { code: 'EACCES' });
      return originalRead(file, ...args);
    };
    try { assert.throws(() => service.readRestoreConfirmations(), { code: 'CLOUD_RESTORE_STORAGE_UNAVAILABLE' }); }
    finally { fs.readFileSync = originalRead; }
    assert.deepEqual(service.readRestoreConfirmations(), entries);
    results.push({ kind: 'temporary-file-read-failure', recovered: true });
  }
  const report = { id: 'CR200K-05', at: new Date().toISOString(), baseline, passed: !baseline,
    source: 'src/cloud-service.js', sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'), results };
  const reportArg = process.argv.indexOf('--report');
  if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify(report, null, 2) + '\n');
  console.log(baseline ? 'CLOUD_RESTORE_VAULT_RETRY_BASELINE' : 'CLOUD_RESTORE_VAULT_RETRY_TEST_PASS');
} finally {
  key.fill(0);
  const resolved = fs.realpathSync(root);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('business-manager-vault-retry-'));
  fs.rmSync(resolved, { recursive: true, force: true });
}
