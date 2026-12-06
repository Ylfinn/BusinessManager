'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const native = require('../src/store/backup-native');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency:'USD', schemaVersion:18 });
  const source = await f.store.captureMoneyMigrationSource();
  const tasksRoot = path.join(f.root,'session-tasks');
  const tasks = require('../src/store/money-migration-tasks').createMoneyMigrationTasks(tasksRoot);
  let task = await tasks.create(source,{ actorId:1, assertContext:() => {} });
  task = await tasks.build(task.taskId,{ taskRevision:task.taskRevision, assertContext:() => {} });
  const originalHash = native.hashFile(f.file);
  for (const kind of ['logout','idle-expiry','absolute-expiry']) {
    let now = Date.now(), release, entered, failed;
    const reached = new Promise((resolve,reject) => { entered = resolve; failed = reject; });
    const gate = new Promise(resolve => { release = resolve; });
    const store = { ...f.store, captureMoneyMigrationSource:async options => {
      const captured = await f.store.captureMoneyMigrationSource(options); entered(); await gate; return captured;
    } };
    const controller = await require('../src/money-maintenance-controller').createMoneyMaintenanceController({
      tasksRoot, databasePath:f.file, taskId:task.taskId, store, clock:() => now,
      checkLauncher:async () => {}, acknowledge:async () => { throw new Error('An expired session must not request activation.'); }
    });
    try {
      await controller.login({ username:'admin', password:'admin123' });
      if (kind === 'absolute-expiry') {
        // Refresh activity through 7 h 44 min. The remaining 17 min is below the
        // idle timeout, so only the absolute eight-hour limit can stop this run.
        for (let tick=0; tick<16; tick++) { now += 29*60*1000; await controller.status(); }
      }
      const installing = controller.install(); installing.catch(failed); await reached;
      if (kind === 'logout') controller.logout();
      else now += (kind === 'idle-expiry' ? 31 : 17)*60*1000;
      release();
      await assert.rejects(installing, { code:'MONEY_MAINTENANCE_AUTH_REQUIRED' }, kind);
      assert.equal(native.hashFile(f.file),originalHash,kind + ' preserves the installed original');
      assert(!fs.existsSync(path.join(tasksRoot,task.taskId,'replacement.json')),kind + ' must not publish a prepared replacement');
    } finally { release(); controller.close(); }
  }
  console.log('MONEY_MAINTENANCE_SESSION_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode=1; });
