'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const backup = require('../src/store/business-backup'), native = require('../src/store/backup-native');
const files = require('../src/store/money-migration-task-files');
const { createMoneyMigrationTasks } = require('../src/store/money-migration-tasks');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency:'USD', schemaVersion:18 });
  const original = await f.store.queryBusinessBackupSnapshot();
  const metadata = { app:'迁移测试公司', companyName:'迁移测试公司', companyPhone:'123', companyPhones:['123'] };
  const captured = await backup.captureSnapshotFile({ databasePath:f.file, sourceCopyPath:path.join(f.root,'sealed.sqlite'),
    outputPath:path.join(f.root,'sealed.json'), dataSource:original.snapshot.data, aiAsOf:original.snapshot.aiAsOf, metadata });
  const source = { backup:captured, sourceDatabasePath:captured.sourceDatabasePath, sourceDatabaseHash:captured.sourceDatabaseHash,
    sourceSchemaVersion:18, sourceRevision:await f.store.queryDashboardRevision(), ledgerGeneration:await f.store.queryLedgerGeneration() };
  const root = path.join(f.root,'file-tasks'); let tasks = createMoneyMigrationTasks(root), active = true;
  const assertContext = () => { if (!active) throw new Error('session expired'); };
  const readFile = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    const absolute = path.resolve(String(file));
    if (absolute.startsWith(f.root + path.sep) && /(?:\.sqlite|(?:sealed|source|candidate-[^.]+)\.json)$/i.test(absolute)) throw new Error('File-mode tasks must not read complete artifacts into the main process.');
    return readFile.call(this, file, ...args);
  };
  let task, restored;
  try {
    const phases = [];
    task = await tasks.create(source, { actorId:1, assertContext, onProgress:value => phases.push(value.phase) });
    assert(phases.includes('indexing-backup')); assert.equal(task.sourceSchemaVersion,18); assert.equal(task.targetSchemaVersion,19);
    assert.equal(task.canConvert,true); assert.equal(task.totalIssues,0); assert.equal(task.stage,'review');
    assert(Buffer.byteLength(JSON.stringify(task)) < 20000); assert(!JSON.stringify(task).includes('sourceDatabasePath'));
    const taskDir = path.join(root,task.taskId), manifestPath = path.join(taskDir,'manifest.json');
    assert.equal(JSON.parse(readFile(manifestPath,'utf8')).version,2);
    const open = fs.openSync;
    fs.openSync = function(file, ...args) {
      if (path.resolve(String(file)).startsWith(taskDir + path.sep) && path.basename(String(file)) !== 'manifest.json') throw new Error('Read/list must use only the small manifest and file metadata.');
      return open.call(this, file, ...args);
    };
    try {
      tasks = createMoneyMigrationTasks(root);
      assert.deepEqual(tasks.read(task.taskId),task); assert.equal(tasks.list()[0].stage,'review');
    } finally { fs.openSync = open; }
    await assert.rejects(tasks.saveResolutions(task.taskId, { taskRevision:task.taskRevision, resolutions:{ 'sales_order:1':'USD' }, assertContext }), /只能确认/);
    const controller = new AbortController(); let copyStarted = false;
    await assert.rejects(tasks.build(task.taskId, { taskRevision:task.taskRevision, assertContext, signal:controller.signal,
      onProgress:value => { if (value.phase === 'copying-database') { copyStarted = true; controller.abort(); } }
    }), error => error.name === 'AbortError' || error.code === 'ABORT_ERR');
    assert(copyStarted); assert.equal(tasks.read(task.taskId).stage,'review');
    assert(!fs.readdirSync(taskDir).some(name => name.startsWith('.candidate-') || name.startsWith('candidate-')));
    await assert.rejects(tasks.build(task.taskId, { taskRevision:task.taskRevision, assertContext,
      onProgress:() => { active = false; }
    }), /session expired/); active = true;
    assert.equal(tasks.read(task.taskId).taskRevision,task.taskRevision);
    await assert.rejects(tasks.build(task.taskId, { taskRevision:task.taskRevision, assertContext,
      publish:() => { throw new Error('source changed before publish'); }
    }), /source changed/);
    assert.equal(tasks.read(task.taskId).stage,'review');
    assert(!fs.readdirSync(taskDir).some(name => name.startsWith('.candidate-') || name.startsWith('candidate-')));
    task = await tasks.build(task.taskId, { taskRevision:task.taskRevision, assertContext, onProgress:value => phases.push(value.phase) });
    assert.equal(task.candidateReady,true); assert.equal(task.runtimeActivationReady,false);
    assert(phases.includes('saving-migration-backup'));
    const repeated = await tasks.build(task.taskId, { taskRevision:task.taskRevision, assertContext });
    assert.equal(repeated.taskRevision,task.taskRevision);
    const maintenance = await tasks.maintenanceTask(task.taskId);
    assert.equal(maintenance.candidate.sourceDatabaseHash,source.sourceDatabaseHash);
    assert.equal(maintenance.candidate.taskId,task.taskId); assert.equal(maintenance.candidate.targetSchemaVersion,19);
    const record = JSON.parse(readFile(manifestPath,'utf8'));
    const candidate = native.openNativeDatabase(maintenance.candidate.candidatePath);
    try { assert.throws(() => candidate.run('DELETE FROM app_user'), /MONEY_MAINTENANCE_WRITE_BLOCKED/); }
    finally { candidate.close(); }
    const descriptor = files.candidateDescriptor(taskDir,record);
    assert.deepEqual(descriptor.metadata,metadata);
    let restoreTask = await tasks.create(source, { actorId:1, assertContext,
      restoreTarget:{ revision:17, generation:'destination-test-generation', fileName:'restored-source.json' } });
    restoreTask = await tasks.build(restoreTask.taskId, { taskRevision:restoreTask.taskRevision, assertContext });
    await assert.rejects(tasks.maintenanceTask(restoreTask.taskId), /备份候选/);
    restored = await tasks.restoreSnapshot(restoreTask.taskId, { taskRevision:restoreTask.taskRevision, assertContext });
    assert.equal(restored.backup.kind,'business-backup-file'); assert.equal(restored.snapshot,undefined);
    assert.equal(restored.backup.schemaVersion,10); assert.equal(restored.backup.snapshotVersion,4); assert.equal(restored.backup.amountFormatVersion,2);
    assert.equal(restored.record.destinationGeneration,'destination-test-generation');
    const corruptFile = maintenance.candidate.candidatePath, corrupt = fs.openSync(corruptFile,'r+'), oldByte = Buffer.alloc(1), offset = fs.statSync(corruptFile).size - 1;
    try { fs.readSync(corrupt,oldByte,0,1,offset); fs.writeSync(corrupt,Buffer.from([oldByte[0]^1]),0,1,offset); } finally { fs.closeSync(corrupt); }
    // Even if cheap metadata evidence is refreshed, activation must re-hash the
    // complete artifact rather than accept the display-time cache as proof.
    record.candidateStamp = files.fileStamp(corruptFile); fs.writeFileSync(manifestPath,JSON.stringify(record));
    assert.equal(tasks.read(task.taskId).candidateReady,true);
    await assert.rejects(tasks.maintenanceTask(task.taskId), /物理副本已改变/);
    const fix = fs.openSync(corruptFile,'r+'); try { fs.writeSync(fix,oldByte,0,1,offset); } finally { fs.closeSync(fix); }
    record.candidateStamp = files.fileStamp(corruptFile); fs.writeFileSync(manifestPath,JSON.stringify(record));
    await tasks.maintenanceTask(task.taskId);
    fs.appendFileSync(path.join(taskDir,'source.json'),' ');
    assert.throws(() => tasks.read(task.taskId), /来源文件已改变/);
    assert.equal(tasks.list().find(value => value.taskId === task.taskId).stage,'invalid');
  } finally { fs.readFileSync = readFile; }
  const restoredIndex = await backup.openSnapshotFile(restored.backup.path, { workDirectory:f.root });
  const restoredDatabase = native.openNativeDatabase(restored.backup.sourceDatabasePath, { readonly:true });
  try { await backup.verifySnapshotFile(restoredIndex,restoredDatabase,{ workDirectory:f.root }); }
  finally { restoredIndex.close({ remove:true }); restoredDatabase.close(); }
  assert.equal(native.hashFile(source.sourceDatabasePath),source.sourceDatabaseHash);
  console.log('MONEY_MIGRATION_FILE_TASKS_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode=1; });
