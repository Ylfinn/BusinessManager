'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCloudBackupService } = require('../src/cloud-backup');
const journal = require('../src/shared/maintenance-journal');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-cloud-postcommit-'));
const originalFetch = global.fetch;
const originalRm = fs.rmSync;
const source = path.join(__dirname, '../src/cloud-backup.js');
const hash = () => crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
const sourceHashBefore = hash();
const cases = [];

async function scenario(name, options = {}) {
  const directory = path.join(root, String(cases.length));
  fs.mkdirSync(directory);
  const installedPath = path.join(directory, 'business-manager.sqlite');
  const packagePath = path.join(directory, 'fixture.bmrestore');
  const plain = Buffer.from('isolated restore has committed');
  const claimId = crypto.randomUUID();
  const claimLimitAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  let vault = [], replacements = 0, downloads = 0, completes = 0, cleanupFaults = 0, writes = 0;
  const observations = [];
  const admission = { contextToken: {}, taskId: crypto.randomUUID(), method: 'restoreDatabaseFileFromBackup', actorKey: 'desktop:1', sourceGeneration: 'original' };
  const continuation = {};
  let allowComplete = !options.confirmationFails;
  const response = () => new Response(plain, { headers: {
    'x-backup-original-bytes': String(plain.length + (options.shortDownload ? 1 : 0)),
    'x-restore-claim-id': claimId,
    'x-restore-claim-expires-at': new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    'x-restore-claim-limit-at': claimLimitAt
  } });
  const cloud = { device: { installId: 'isolated-device' }, status: () => ({ active: true }),
    hasFeature: () => true, request: async () => { downloads += 1; return response(); } };
  const confirmationStore = { read: () => vault, write: entries => {
    writes += 1;
    if (options.confirmationSaveFails && writes === 2) throw Object.assign(new Error('Isolated postcommit vault write failure'), { code: 'ENOSPC' });
    vault = entries;
  } };
  const serviceOptions = {
    cloudService: cloud, userDataPath: directory, getDatabasePath: () => installedPath, confirmationStore,
    restoreDatabaseFile: async (file, guard) => {
      const proof = await guard.beforeReplace?.(admission);
      if (options.ownedContinuation) assert.equal(proof, continuation, 'Cloud adapter must preserve the private owner continuation result.');
      if (options.restoreFails) throw Object.assign(new Error('Isolated precommit validation failure'), { code: 'RESTORE_VALIDATION_FAILED', outcome: 'not-committed' });
      replacements += 1;
      assert.deepEqual(fs.readFileSync(file), plain);
      fs.copyFileSync(file, installedPath);
      // The durable journal is the independent evidence used by confirmation-
      // only retry when the final encrypted-vault write has failed.
      const operationId = crypto.randomUUID();
      if (!options.unknownUnproved) {
        journal.prepareOperation(installedPath, { id: operationId, kind: 'restore', reason: guard.reason,
          sourceHash: 'a'.repeat(64), candidateHash: 'b'.repeat(64) });
        journal.transition(installedPath, operationId, 'health-pending');
        journal.transition(installedPath, operationId, 'committed');
      }
      const result = { restored: true, path: installedPath, operationId };
      if (options.committedError) throw Object.assign(new Error('Isolated worker restart failure after commit'), { code: 'TEST_POST_COMMIT_RESTART_FAILED', outcome: 'committed', committedResult: result });
      if (options.unknownError || options.untaggedError) throw Object.assign(new Error('Isolated lost restore response'), {
        code: 'TEST_RESTORE_RESPONSE_LOST', operationId, ...(options.unknownError ? { outcome: 'unknown' } : {}) });
      return result;
    }
  };
  const service = createCloudBackupService(serviceOptions);
  global.fetch = async input => {
    const endpoint = new URL(input).pathname;
    if (endpoint.endsWith('/download')) { downloads += 1; return response(); }
    if (endpoint.endsWith('/renew')) return Response.json({ ok: true, claimLimitAt,
      claimExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });
    assert(endpoint.endsWith('/complete'));
    completes += 1;
    return allowComplete ? Response.json({ ok: true })
      : Response.json({ ok: false, error: { code: 'ISOLATED_CONFIRMATION_UNAVAILABLE', message: 'Isolated confirmation outage' } }, { status: 503 });
  };
  fs.rmSync = (file, settings) => {
    if (options.cleanupFails && path.dirname(String(file)) === path.join(directory, 'cloud-backup-temp')
      && path.basename(String(file)).startsWith('restore-')) {
      cleanupFaults += 1;
      throw Object.assign(new Error('Isolated Windows file lock'), { code: 'EBUSY' });
    }
    return originalRm(file, settings);
  };
  fs.writeFileSync(packagePath, JSON.stringify({ format: 'BMRESTORE-V3', apiBaseUrl: 'https://isolated.invalid', token: 'isolated-token', backupId: 'isolated-backup' }));
  let result, failure;
  const guard = { ...(options.ownedContinuation ? { beforeReplace(incoming) { assert.equal(incoming, admission); return continuation; } } : {}), afterReplace(observation) {
    assert.equal(completes, 0, 'Notify the main process before remote confirmation.');
    observations.push({ outcome: observation.outcome, operationId: observation.result?.operationId || observation.error?.operationId });
    if (options.observerFails) throw Object.assign(new Error('Isolated session invalidation failure'), { code: 'TEST_OBSERVER_FAILED' });
  } };
  try { result = options.direct ? await service.restore('isolated-backup', guard) : await service.restorePackage(packagePath, guard); }
  catch (error) { failure = error; }
  finally { fs.rmSync = originalRm; }

  assert.equal(cleanupFaults, options.cleanupFails ? 1 : 0);
  if (options.unknownError || options.untaggedError) {
    assert.equal(failure?.code, 'TEST_RESTORE_RESPONSE_LOST'); assert.equal(failure.outcome, 'unknown');
    assert.equal(replacements, 1); assert.equal(completes, 0);
    assert.deepEqual(observations.map(value => value.outcome), ['unknown']);
    assert.equal(vault.length, options.direct ? 0 : 1);
    if (!options.direct) {
      assert.equal(vault[0].localState, 'awaiting-local-commit');
      assert.equal(failure.restoreConfirmation.localState, 'awaiting-local-commit');
      assert(!failure.restoreConfirmation.message.includes('账本已恢复'), 'Do not claim commit while it is unknown.');
      const restarted = createCloudBackupService({ ...serviceOptions, restoreDatabaseFile: () => { throw new Error('Confirmation retry must never repeat restore.'); } });
      allowComplete = true;
      if (options.unknownUnproved) {
        await assert.rejects(() => restarted.retryRestoreConfirmation(failure.restoreConfirmation.id), { code: 'CLOUD_RESTORE_COMMIT_UNCONFIRMED' });
        assert.equal(completes, 0); assert.equal(vault.length, 1);
      } else {
        assert.equal((await restarted.retryRestoreConfirmation(failure.restoreConfirmation.id)).status, 'confirmed');
        assert.equal(completes, 1); assert.equal(vault.length, 0);
      }
      assert.equal(downloads, 1); assert.equal(replacements, 1);
    }
  } else if (options.observerFails) {
    assert.equal(failure?.code, 'TEST_OBSERVER_FAILED'); assert.equal(failure.outcome, 'committed');
    assert.equal(failure.committedResult.restored, true); assert.equal(failure.committedResult.path, installedPath);
    assert.deepEqual(observations.map(value => value.outcome), ['committed']); assert.equal(completes, 0);
    if (!options.direct) {
      assert.equal(vault.length, 1); assert.equal(vault[0].localState, 'restored');
      assert.equal((await service.retryRestoreConfirmation(failure.committedResult.restoreConfirmation.id)).status, 'confirmed');
    }
  } else if (options.restoreFails || options.shortDownload) {
    assert.equal(failure?.code, options.shortDownload ? 'CLOUD_BACKUP_SIZE_MISMATCH' : 'RESTORE_VALIDATION_FAILED');
    assert.equal(failure?.cleanupWarning?.causeCode, options.cleanupFails ? 'EBUSY' : undefined);
    assert.equal(replacements, 0); assert.equal(completes, 0); assert.equal(vault.length, 0);
    assert.equal(fs.existsSync(installedPath), false);
    assert.equal(observations.length, 0);
  } else {
    assert.equal(failure, undefined);
    assert.equal(result.restored, true);
    assert.deepEqual(fs.readFileSync(installedPath), plain);
    assert.equal(result.cleanupWarning?.causeCode, options.cleanupFails ? 'EBUSY' : undefined);
    assert.equal(result.cleanupWarning?.code, options.cleanupFails ? 'CLOUD_RESTORE_TEMP_CLEANUP_PENDING' : undefined);
    assert.equal(replacements, 1);
    assert.deepEqual(observations.map(value => value.outcome), ['committed']);
    assert.equal(result.postCommitWarning?.code, options.committedError ? 'TEST_POST_COMMIT_RESTART_FAILED' : undefined);
    if (options.direct) {
      assert.equal(result.restoreConfirmation, undefined);
      assert.equal(completes, 0); assert.equal(vault.length, 0);
    } else if (options.confirmationFails || options.confirmationSaveFails) {
      assert.equal(result.restoreConfirmation.status, 'pending');
      assert.equal(completes, options.confirmationSaveFails ? 0 : 3);
      assert.equal(vault.length, 1);
      assert.equal(vault[0].localState, options.confirmationSaveFails ? 'awaiting-local-commit' : 'restored');
      allowComplete = true;
      const retry = await service.retryRestoreConfirmation(result.restoreConfirmation.id);
      assert.equal(retry.status, 'confirmed');
      assert.equal(vault.length, 0);
      assert.equal(downloads, 1, 'Retry must only confirm; no second download.');
      assert.equal(replacements, 1, 'Retry must never replace the committed ledger again.');
    } else {
      assert.equal(result.restoreConfirmation.status, 'confirmed');
      assert.equal(completes, 1); assert.equal(vault.length, 0);
    }
  }
  cases.push({ name, passed: true, downloads, replacements, completes, cleanupFaults,
    pendingAfterRetry: vault.length, failureCode: failure?.code || null, outcome: failure?.outcome || 'committed', observations,
    cleanupCode: (result || failure)?.cleanupWarning?.causeCode || null });
}

(async () => {
  await scenario('direct-normal-success', { direct: true });
  await scenario('direct-success-with-EBUSY', { direct: true, cleanupFails: true });
  await scenario('package-normal-success');
  await scenario('package-success-with-EBUSY', { cleanupFails: true });
  await scenario('package-EBUSY-and-confirmation-outage', { cleanupFails: true, confirmationFails: true });
  await scenario('package-EBUSY-and-postcommit-vault-failure', { cleanupFails: true, confirmationSaveFails: true });
  await scenario('package-precommit-failure', { restoreFails: true });
  await scenario('package-precommit-failure-with-EBUSY', { restoreFails: true, cleanupFails: true });
  await scenario('direct-precommit-failure-with-EBUSY', { direct: true, restoreFails: true, cleanupFails: true });
  await scenario('package-incomplete-download-with-EBUSY', { shortDownload: true, cleanupFails: true });
  await scenario('direct-committed-worker-restart-failure', { direct: true, committedError: true });
  await scenario('package-committed-worker-restart-failure', { committedError: true });
  await scenario('package-committed-restart-cleanup-confirmation-failures', { committedError: true, cleanupFails: true, confirmationFails: true });
  await scenario('direct-unknown-worker-outcome', { direct: true, unknownError: true });
  await scenario('package-unknown-reconciled-after-restart', { unknownError: true });
  await scenario('package-unknown-retains-unproved-claim', { unknownError: true, unknownUnproved: true });
  await scenario('package-untagged-post-replacement-error', { untaggedError: true });
  await scenario('package-committed-observer-failure', { observerFails: true });
  await scenario('direct-committed-observer-failure', { direct: true, observerFails: true });
  await scenario('package-owned-maintenance-continuation', { ownedContinuation: true });
  await scenario('direct-owned-maintenance-continuation', { direct: true, ownedContinuation: true });
  const sourceHashAfter = hash();
  assert.equal(sourceHashAfter, sourceHashBefore, 'Source changed while the regression was running.');
  const report = { generatedAt: new Date().toISOString(), source: 'src/cloud-backup.js', sourceHashBefore, sourceHashAfter, passed: true, cases };
  const reportArg = process.argv.indexOf('--report');
  if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify(report, null, 2) + '\n');
  console.log(`CLOUD_RESTORE_POSTCOMMIT_TEST_PASS ${cases.length} cases`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  global.fetch = originalFetch;
  fs.rmSync = originalRm;
  const resolved = fs.realpathSync(root);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('business-manager-cloud-postcommit-'));
  originalRm(resolved, { recursive: true, force: true });
});
