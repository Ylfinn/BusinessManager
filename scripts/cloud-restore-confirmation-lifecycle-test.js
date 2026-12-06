const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { createCloudService } = require('../src/cloud-service');
const { createCloudBackupService } = require('../src/cloud-backup');
const journal = require('../src/shared/maintenance-journal');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-restore-confirmation-'));
const storageKey = crypto.randomBytes(32);
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(value) {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', storageKey, iv);
    return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  },
  decryptString(value) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', storageKey, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(-16));
    return Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]).toString('utf8');
  }
};
const originalFetch = global.fetch;
let allowComplete = false, downloads = 0, renewals = 0, completions = 0, replacements = 0;
const token = crypto.randomBytes(48).toString('base64url'), claimId = crypto.randomUUID();
const claimLimitAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
const plain = Buffer.from('verified isolated restore payload');
function makeService(directory = root, encryption = safeStorage, replace = async () => {
  replacements += 1;
  const cloud = createCloudService({ userDataPath: directory, safeStorage: encryption });
  assert.equal(cloud.readRestoreConfirmations()[0].localState, 'awaiting-local-commit', 'Persist encrypted recovery intent before invoking the database replacement.');
  return { restored: true, operationId: 'fixture-operation', path: path.join(directory, 'business-manager.sqlite') };
}) {
  const cloud = createCloudService({ userDataPath: directory, safeStorage: encryption });
  return { cloud, service: createCloudBackupService({ cloudService: cloud, userDataPath: directory, restoreRenewIntervalMs: 5, restoreDatabaseFile: replace }) };
}
global.fetch = async (input, options = {}) => {
  const url = new URL(input), headers = new Headers(options.headers);
  assert.equal(headers.get('authorization'), 'Bearer ' + token);
  assert(!url.toString().includes(token), 'V3 credentials must stay out of URLs.');
  if (url.pathname.endsWith('/download')) {
    downloads += 1;
    let sent = false;
    return new Response(new ReadableStream({ async pull(controller) {
      if (sent) { controller.close(); return; }
      sent = true; await new Promise(resolve => setTimeout(resolve, 25)); controller.enqueue(plain);
    } }), { headers: { 'x-backup-original-bytes': String(plain.length), 'x-restore-claim-id': claimId,
      'x-restore-claim-expires-at': new Date(Date.now() + 10 * 60 * 1000).toISOString(), 'x-restore-claim-limit-at': claimLimitAt } });
  }
  assert.equal(headers.get('x-restore-claim-id'), claimId);
  if (url.pathname.endsWith('/renew')) {
    renewals += 1;
    const body = JSON.parse(options.body);
    return Response.json({ ok: true, claimLimitAt, claimExpiresAt: new Date(Date.now() + (body.phase === 'installing' ? 2 * 60 * 60 * 1000 : 10 * 60 * 1000)).toISOString() });
  }
  assert(url.pathname.endsWith('/complete'));
  completions += 1;
  return allowComplete ? Response.json({ ok: true }) : Response.json({ ok: false, error: { code: 'TEMPORARILY_UNAVAILABLE', message: 'Isolated temporary failure.' } }, { status: 503 });
};
(async () => {
  const packageFile = path.join(root, 'fixture.bmrestore');
  fs.writeFileSync(packageFile, JSON.stringify({ format: 'BMRESTORE-V3', apiBaseUrl: 'https://isolated.invalid', token, backupId: 'fixture-backup' }));
  const first = makeService();
  const result = await first.service.restorePackage(packageFile);
  assert.equal(result.restored, true); assert.equal(result.restoreConfirmation.status, 'pending');
  assert.equal(replacements, 1); assert.equal(downloads, 1); assert.equal(completions, 3); assert(renewals >= 2);
  const secureFile = path.join(root, 'cloud-restore.secure.json');
  assert(fs.existsSync(secureFile));
  assert(!fs.readFileSync(secureFile, 'utf8').includes(token), 'Pending credentials must be encrypted.');
  assert(!JSON.stringify(first.service.status()).includes(token));
  assert(!JSON.stringify(first.service.status()).includes(claimId));
  const originalRecord = first.cloud.readRestoreConfirmations()[0];
  const restarted = makeService(root, safeStorage, () => { throw new Error('Retry must not replace the database.'); });
  assert.equal(restarted.service.pendingRestoreConfirmations().length, 1);
  allowComplete = true;
  const confirmed = await restarted.service.retryRestoreConfirmation(result.restoreConfirmation.id);
  assert.equal(confirmed.status, 'confirmed'); assert.equal(replacements, 1); assert.equal(downloads, 1);
  assert.equal(makeService().service.pendingRestoreConfirmations().length, 0);
  const prepared = { ...originalRecord, id: crypto.randomUUID(), reason: 'isolated-commit-window', localState: 'awaiting-local-commit' };
  restarted.cloud.writeRestoreConfirmations([prepared]);
  const beforeProof = completions;
  await assert.rejects(() => restarted.service.retryRestoreConfirmation(prepared.id), { code: 'CLOUD_RESTORE_COMMIT_UNCONFIRMED' });
  assert.equal(completions, beforeProof, 'A crash before local commit must not consume the cloud ticket.');
  const operation = journal.prepareOperation(prepared.databasePath, { id: 'isolated-committed-restore', kind: 'restore', reason: prepared.reason,
    sourceHash: 'a'.repeat(64), candidateHash: 'b'.repeat(64) });
  journal.transition(prepared.databasePath, operation.id, 'health-pending');
  journal.transition(prepared.databasePath, operation.id, 'committed');
  assert.equal((await makeService().service.retryRestoreConfirmation(prepared.id)).status, 'confirmed', 'A crash after the durable local commit can finish without replaying the restore.');
  assert.equal(downloads, 1); assert.equal(replacements, 1);
  const unavailableRoot = path.join(root, 'unavailable'); fs.mkdirSync(unavailableRoot);
  let unsafeReplacement = false;
  const unavailable = makeService(unavailableRoot, { isEncryptionAvailable: () => false }, () => { unsafeReplacement = true; });
  await assert.rejects(() => unavailable.service.restorePackage(packageFile));
  assert.equal(unsafeReplacement, false, 'Fail before replacement when pending credentials cannot be stored safely.');
  console.log('CLOUD_RESTORE_CONFIRMATION_LIFECYCLE_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  global.fetch = originalFetch; fs.rmSync(root, { recursive: true, force: true });
});
