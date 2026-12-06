const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const backup = require('../src/store/business-backup'), native = require('../src/store/backup-native');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency:'USD', schemaVersion:18 });
  const original = await f.store.queryBusinessBackupSnapshot();
  const files = await backup.captureSnapshotFile({ databasePath:f.file, sourceCopyPath:path.join(f.root,'sealed.sqlite'), outputPath:path.join(f.root,'sealed.json'), dataSource:original.snapshot.data, aiAsOf:original.snapshot.aiAsOf });
  const originalHash = native.hashFile(files.sourceDatabasePath), read = fs.readFileSync;
  const forbidden = new Set([files.path, files.sourceDatabasePath].map(file => path.resolve(file).toLowerCase()));
  fs.readFileSync = function(file, ...args) {
    if (forbidden.has(path.resolve(String(file)).toLowerCase())) throw new Error('Sealed backup files must not be read into one buffer.');
    return read.call(this, file, ...args);
  };
  let candidate;
  try { candidate = await require('../src/store/money-candidate').prepareMoneyCandidate(files, {
    sourceDatabasePath:files.sourceDatabasePath, sourceDatabaseHash:files.sourceDatabaseHash, sourceSnapshotPath:files.path,
    sourceSnapshotHash:files.fileSha256
  }); } finally { fs.readFileSync = read; }
  assert.equal(candidate.sourceSchemaVersion,18); assert.equal(candidate.targetSchemaVersion,19);
  assert.equal(candidate.preservesLocalDatabaseState,true); assert.equal(native.hashFile(files.sourceDatabasePath),originalHash);
  assert.equal(native.hashFile(candidate.candidatePath),candidate.candidateHash);
  assert(candidate.candidateBackupPath); assert(!candidate.databaseBytes);
  const db = native.openNativeDatabase(candidate.candidatePath);
  try {
    assert.equal(native.scalar(db,'SELECT MAX(version) FROM schema_migrations'),19);
    assert.throws(() => db.run("UPDATE app_meta SET value='unsafe' WHERE key='ledger_generation'"), /MONEY_MAINTENANCE_WRITE_BLOCKED/);
  } finally { db.close(); }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => native.copyDatabaseConsistent(files.sourceDatabasePath,path.join(f.root,'canceled.sqlite'),{signal:controller.signal}));
  assert(!fs.existsSync(path.join(f.root,'canceled.sqlite')));
  console.log('PRICING_CANDIDATE_FILE_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode=1; });
