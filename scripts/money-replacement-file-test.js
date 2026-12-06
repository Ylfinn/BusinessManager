'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const backup = require('../src/store/business-backup'), native = require('../src/store/backup-native');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency:'USD', schemaVersion:18 });
  const original = await f.store.queryBusinessBackupSnapshot();
  const captured = await backup.captureSnapshotFile({ databasePath:f.file, sourceCopyPath:path.join(f.root,'source.sqlite'),
    outputPath:path.join(f.root,'source.json'), dataSource:original.snapshot.data, aiAsOf:original.snapshot.aiAsOf });
  const candidate = await require('../src/store/pricing-upgrade').preparePricingCandidate(captured,{
    sourceDatabasePath:captured.sourceDatabasePath, sourceDatabaseHash:captured.sourceDatabaseHash
  });
  const runRoot = path.join(f.root,'native-replacement'); fs.mkdirSync(runRoot);
  const databasePath = path.join(runRoot,'business-manager.sqlite'), taskDirectory = path.join(runRoot,'task'); fs.mkdirSync(taskDirectory);
  fs.copyFileSync(captured.sourceDatabasePath,databasePath);
  const originalHash = native.hashFile(databasePath), sourceRevision = await f.store.queryDashboardRevision();
  const before = fs.readFileSync, load = Module._load; let failAt = '', progressCount = 0, leased = true, revokeDuringFinalHash = false, activationCopied = false;
  fs.readFileSync = function(file,...args) {
    if (/\.sqlite(?:$|[.-])/.test(path.basename(String(file)))) throw new Error('Native maintenance must never read a complete database image.');
    return before.call(this,file,...args);
  };
  Module._load = function(request,...args) {
    if (String(request).includes('sqljs/node_modules/sql.js')) throw new Error('Native maintenance must never instantiate SQL.js.');
    return load.call(this,request,...args);
  };
  const create = () => require('../src/store/money-replacement').createMoneyReplacement({
    databasePath, taskDirectory, taskId:candidate.taskId, maxSchemaVersion:19, assertQuiescent:() => leased,
    captureCurrent:async () => ({ sourceDatabasePath:captured.sourceDatabasePath, sourceDatabaseHash:captured.sourceDatabaseHash, sourceRevision }),
    fault:stage => { if (stage === failAt) throw new Error('interruption '+stage); }, onProgress:value => {
      progressCount++;
      if (value.phase === 'preparing-maintenance-activation') activationCopied = true;
      if (revokeDuringFinalHash && activationCopied && value.phase === 'hashing-maintenance-database') leased = false;
    }
  });
  try {
    let service = create();
    assert.equal((await service.prepare(candidate)).stage,'prepared');
    assert.equal(native.hashFile(path.join(taskDirectory,'rollback-original.sqlite')),originalHash);
    assert.equal((await service.replace()).stage,'health-pending');
    const installedHash = native.hashFile(databasePath);
    const ack = require('../launcher-src/launcher').commitMoneyActivation({ taskId:candidate.taskId, databasePath, taskDirectory, ownerPid:process.pid });
    revokeDuringFinalHash = true;
    await assert.rejects(service.activate(ack,db => db.run("INSERT INTO audit_log(id,action,payload_json) VALUES(99000000,'revoked-activation','{}')")),/排他维护/);
    assert.equal(native.hashFile(databasePath),installedHash,'Revocation during the final async hash must stop activation rename.');
    leased = true; revokeDuringFinalHash = false;
    await assert.rejects(service.activate(ack,() => { throw new Error('failed audit'); }),/failed audit/);
    assert.equal(native.hashFile(databasePath),installedHash);
    const audit = db => db.run("INSERT INTO audit_log(id,action,payload_json) VALUES(99000001,'native-file-activation','{}')");
    failAt = 'after-activation-image'; await assert.rejects(service.activate(ack,audit),/interruption/);
    assert.equal(native.hashFile(databasePath),installedHash);
    failAt = 'after-activation-commit'; await assert.rejects(service.activate(ack,audit),/interruption/); failAt = '';
    service = create(); assert.equal((await service.inspect()).stage,'active');
    assert.equal((await service.activate(ack,() => { throw new Error('duplicate audit'); })).alreadyActive,true);
    await assert.rejects(service.restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});
    const active = native.openNativeDatabase(databasePath,{readonly:true});
    try {
      assert.equal(native.scalar(active,"SELECT COUNT(*) FROM audit_log WHERE action='native-file-activation'"),1);
      assert.equal(native.scalar(active,'SELECT MAX(version) FROM schema_migrations'),19);
    } finally { active.close(); }
    const rollbackRoot = path.join(runRoot,'rollback-case'); fs.mkdirSync(rollbackRoot);
    const rollbackDatabase = path.join(rollbackRoot,'business-manager.sqlite'), rollbackDirectory = path.join(rollbackRoot,'task'); fs.mkdirSync(rollbackDirectory);
    fs.copyFileSync(captured.sourceDatabasePath,rollbackDatabase);
    const restoreImage = rollbackDatabase + '.migration-' + candidate.taskId + '.restore'; let revokeRollback = false;
    const rollback = require('../src/store/money-replacement').createMoneyReplacement({
      databasePath:rollbackDatabase, taskDirectory:rollbackDirectory, taskId:candidate.taskId, maxSchemaVersion:19, assertQuiescent:() => leased,
      captureCurrent:async () => ({sourceDatabaseHash:captured.sourceDatabaseHash,sourceRevision}),
      onProgress:value => { if (revokeRollback && fs.existsSync(restoreImage) && value.phase === 'hashing-maintenance-database') leased = false; }
    });
    await rollback.prepare(candidate); await rollback.replace(); const beforeRollback = native.hashFile(rollbackDatabase);
    revokeRollback = true; await assert.rejects(rollback.restore(),/排他维护/);
    assert.equal(native.hashFile(rollbackDatabase),beforeRollback,'Revocation during the final rollback hash must stop restore rename.');
    leased = true; revokeRollback = false;
    assert.equal((await rollback.restore()).stage,'rolled-back'); assert.equal(native.hashFile(rollbackDatabase),originalHash);
    assert(progressCount > 0); assert.equal(native.hashFile(captured.sourceDatabasePath),captured.sourceDatabaseHash);
  } finally { fs.readFileSync = before; Module._load = load; }
  console.log('MONEY_REPLACEMENT_FILE_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode=1; });
