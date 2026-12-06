'use strict';
const { createSuite, assert } = require('./fixtures/store-recovery-controls');

(async () => {
  const suite = createSuite('store-recovery-auth');
  for (const actor of ['ai-system', 'desktop-authority']) for (const commit of [false, true]) {
    await suite.test(actor + (commit ? '-committed' : '-precommit'), { commit }, async control => {
      await control.start(); await control.startWrite(actor); control.revoke();
      if (actor === 'ai-system') assert.equal(control.model.pools[0].status().unknownOperations.length, 0,
        'System assessment cancellation must come from its captured guard, not a matching desktop session generation.');
      await control.waitUnknown();
      assert.equal(control.model.pools[0].status().state, 'closing');
      let newReadSettled = false;
      const newReadPromise = control.read(10); newReadPromise.then(() => { newReadSettled = true; });
      const staleReadPromise = control.read(1, true);
      await control.pause();
      assert.equal(control.model.authReads.length, 0, 'No auth read may enter old connections while recovery is held.');
      assert.equal(newReadSettled, false, 'A new auth read must wait for the held recovery.');
      control.releaseMutation();
      const write = await control.writeResult(), newRead = await control.bounded(newReadPromise), staleRead = await control.bounded(staleReadPromise);
      control.facts.write = write; control.facts.newRead = newRead; control.facts.staleRead = staleRead;
      assert.equal(write.ok, false, 'The revoked original caller must never receive success.');
      assert.equal(write.error.outcome, commit ? 'committed' : 'not-committed');
      if (!commit) assert.equal(write.error.code, 'DB_OPERATION_NOT_COMMITTED');
      assert.equal(newRead.ok, true); assert.equal(newRead.value.userId, 10);
      assert.equal(staleRead.ok, false); assert.equal(staleRead.error.code, 'AUTH_REQUIRED');
      assert.equal(control.model.authReads.length, 1); assert.equal(control.model.executions, 1);
      assert.equal(control.model.tickets.size, 0); assert.equal(control.model.recovered.length, 1);
      assert.equal(control.model.recovered[0].committed, commit); assert.equal(control.model.undelivered.length, commit ? 1 : 0);
      assert.equal(control.model.pools.length, 2);
      assert(control.model.workers.filter(worker => worker.poolOrdinal === 0).every(worker => worker.exited), 'Old workers must exit before replacement admission.');
      const closed = await control.bounded(control.close('after-recovery'));
      assert.equal(closed.ok, true); assert.equal(closed.value.closed, true); assert.equal(closed.value.acknowledged.length, 3);
      const laterRead = await control.bounded(control.read(11)); control.facts.laterRead = laterRead;
      assert.equal(laterRead.ok, false); assert.equal(laterRead.error.code, 'DATABASE_MAINTENANCE_BUSY');
      assert.equal(control.model.pools.length, 2, 'Explicit close must not trigger a restart.');
    });
  }
  suite.finish(__filename);
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
