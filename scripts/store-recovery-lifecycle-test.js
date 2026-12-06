'use strict';
const { createSuite, assert } = require('./fixtures/store-recovery-controls');

async function interruptedRecovery(control, timing) {
  await control.start(); await control.startWrite(); control.revoke(); await control.waitUnknown();
  let closePromise = timing === 'before-recovery' ? control.hookClosePromise : null;
  if (timing === 'during-startup') {
    control.releaseMutation(); await control.bounded(control.gates.startup.promise);
    assert.equal(control.model.pools[1].status().state, 'starting');
    closePromise = control.close('during-replacement-startup');
  } else if (timing === 'held-drain') closePromise = control.close('during-held-recovery-drain');
  const readPromises = [control.read(10), control.read(11), control.read(1, true)];
  await control.pause(); assert.equal(control.model.authReads.length, 0);
  control.releaseMutation(); control.releaseStartup();
  const write = await control.writeResult(), reads = await control.bounded(Promise.all(readPromises));
  const closed = closePromise ? await control.bounded(closePromise) : null;
  control.facts.write = write; control.facts.reads = reads; control.facts.closed = closed;
  assert.equal(write.ok, false); assert.equal(write.error.outcome, 'unknown');
  assert(write.error.operationId, 'Interrupted recovery must retain the original ticket id.');
  assert.equal(control.model.executions, 1); assert.equal(control.model.tickets.size, 1);
  assert.equal(control.model.receipts.size, control.options.commit ? 1 : 0);
  assert(reads.every(read => !read.ok), 'No queued read may be admitted after close or failed startup.');
  assert.equal(control.model.authReads.length, 0); assert.equal(control.model.recovered.length, 0);
  if (timing === 'failed-startup') {
    assert.equal(control.facade.storeWorkerStatus().state, 'failed'); assert.equal(control.model.pools.length, 2);
    assert.equal(reads[0].error.code, 'CONTROL_RECOVERY_START_FAILED'); assert.equal(reads[1].error.code, 'CONTROL_RECOVERY_START_FAILED');
    assert.equal(reads[0].error.outcome, 'not-committed', 'Wrapping the uncertain writer must not mutate the shared read failure.');
    assert.equal(write.error.cause.code, reads[0].error.code); assert.notEqual(write.rawError, reads[0].rawError);
    assert.equal(reads[0].rawError, reads[1].rawError, 'Concurrent new reads must share one recovery failure.');
  } else {
    assert.equal(closed.ok, true); assert.equal(closed.value.closed, true);
    assert.equal(control.facade.storeWorkerStatus().state, 'closed', 'Recovery must not resurrect workers behind explicit close.');
    assert.equal(control.model.pools.length, timing === 'during-startup' ? 2 : 1);
  }
  const laterRead = await control.bounded(control.read(12)); control.facts.laterRead = laterRead;
  assert.equal(laterRead.ok, false); assert.equal(laterRead.error.code, 'DATABASE_MAINTENANCE_BUSY');
}

async function resumedOperation(control, method, externalClose, fail) {
  await control.start();
  if (method === 'force-load') await control.startForceLoad();
  else await control.startMaintenance(method);
  assert.equal(control.facade.storeWorkerStatus().state, 'closed');
  assert(control.model.workers.every(worker => worker.exited), 'The original connections must actually close before maintenance or direct load.');
  if (externalClose) {
    const closed = await control.bounded(control.close('while-' + method + '-held'));
    control.facts.closed = closed; assert.equal(closed.ok, true); assert.equal(closed.value.closed, true);
  }
  const heldRead = await control.bounded(control.read(30)); assert.equal(heldRead.ok, false);
  control.gates.maintenanceRelease.resolve(); control.gates.directRelease.resolve();
  const work = await control.bounded(method === 'force-load' ? control.forceLoadPromise : control.maintenancePromise);
  const laterRead = await control.bounded(control.read(31));
  control.facts.operation = method; control.facts.externalClose = externalClose; control.facts.injectedFailure = fail;
  control.facts.work = work; control.facts.laterRead = laterRead;
  if (externalClose) {
    assert.equal(control.facade.storeWorkerStatus().state, 'closed', 'A maintenance/direct-load finally must not supersede a later explicit close.');
    assert.equal(laterRead.ok, false, 'An explicitly closed facade must not admit a read after maintenance/direct-load completion.');
    if (method !== 'force-load' && !fail && !work.ok && control.model.maintenanceCompletions > 0) assert.equal(work.error.outcome, 'committed', 'A completed maintenance action must retain its committed outcome.');
  } else {
    assert.equal(work.ok, !fail, 'An ordinary maintenance/direct-load completion must preserve its own result.');
    assert.equal(control.facade.storeWorkerStatus().state, 'running', 'An action may resume workers when its own close intent remains current.');
    assert.equal(laterRead.ok, true);
  }
  if (fail) assert.equal(work.ok, false);
}

async function closeAfterStartupReceipt(control) {
  await control.start(); await control.startWrite(); control.revoke(); await control.waitUnknown(); control.releaseMutation();
  await control.bounded(control.gates.recoveryClose.promise);
  assert.equal(control.model.recovered.length, 1); assert.equal(control.model.tickets.size, 0);
  assert.equal(control.model.recovered[0].committed, control.options.commit);
  const write = await control.writeResult(), closed = await control.bounded(control.hookClosePromise);
  control.facts.write = write; control.facts.closed = closed;
  assert.equal(write.ok, false); assert.equal(closed.ok, true); assert.equal(closed.value.closed, true);
  assert.equal(control.facade.storeWorkerStatus().state, 'closed'); assert.equal(control.model.executions, 1);
  const closeIndex = control.model.events.findIndex(event => event.phase === 'explicit-close-requested');
  const resultIndex = control.model.events.findIndex(event => event.phase === 'original-write-returned');
  assert(closeIndex >= 0 && resultIndex > closeIndex, 'The queued close must precede original write delivery.');
  if (control.options.commit) {
    assert.notEqual(write.error.outcome, 'not-committed', 'Close after startup receipt reconciliation must never relabel the original committed write not committed.');
    assert.equal(write.error.operationId, control.model.originalOperationId, 'The original operation id must survive a recovery receipt-read error.');
  }
  const laterRead = await control.bounded(control.read(40)); control.facts.laterRead = laterRead; assert.equal(laterRead.ok, false);
}

(async () => {
  const suite = createSuite('store-recovery-lifecycle');
  for (const timing of ['held-drain', 'before-recovery', 'during-startup', 'failed-startup']) for (const commit of [false, true]) {
    await suite.test(timing + (commit ? '-committed' : '-precommit'), { commit, closeBeforeRecovery: timing === 'before-recovery',
      holdRecoveryStartup: timing === 'during-startup', failRecoveryStartup: timing === 'failed-startup' }, control => interruptedRecovery(control, timing));
  }
  for (const commit of [false, true]) await suite.test('after-startup-receipt-close' + (commit ? '-committed' : '-precommit'),
    { commit, closeAfterStartupReceipt: true }, closeAfterStartupReceipt);
  for (const method of ['restoreDatabaseFileFromBackup', 'importStateAndAiSnapshot']) for (const externalClose of [false, true]) {
    await suite.test(method + (externalClose ? '-external-close' : '-owned-resume'), {}, control => resumedOperation(control, method, externalClose, false));
  }
  for (const fail of [false, true]) for (const externalClose of [false, true]) {
    await suite.test('force-load' + (fail ? '-failed' : '-complete') + (externalClose ? '-external-close' : '-owned-resume'),
      { allowForceLoad: true, failForceLoad: fail }, control => resumedOperation(control, 'force-load', externalClose, fail));
  }
  suite.finish(__filename);
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
