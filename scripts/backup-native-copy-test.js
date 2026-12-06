'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const native = require('../src/store/backup-native');
if (process.argv.includes('--native') && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, windowsHide:true, stdio:'inherit'
  }); process.exit(run.status ?? 1);
}
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-native-copy-test-'));
  const source = path.join(root,'source.sqlite'), destination = path.join(root,'canceled.sqlite');
  const db = native.openNativeDatabase(source);
  try {
    db.run('CREATE TABLE copy_probe(id INTEGER PRIMARY KEY,payload BLOB NOT NULL)');
    db.run('BEGIN; WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<6000) INSERT INTO copy_probe SELECT id,zeroblob(2048) FROM n; COMMIT');
  } finally { db.close(); }
  const sourceHash = native.hashFile(source), controller = new AbortController();
  let duringCopy = false;
  await assert.rejects(native.copyDatabaseConsistent(source,destination,{ expectedHash:sourceHash, signal:controller.signal,
    onProgress:value => {
      if (value.remainingPages > 0 && value.remainingPages < value.totalPages) { duringCopy = true; controller.abort(); }
    }
  }), error => error.name === 'AbortError' || error.code === 'ABORT_ERR');
  assert(duringCopy,'Cancellation must occur after pages have copied, not only before backup starts.');
  assert.equal(native.hashFile(source),sourceHash,'Interrupted backup preserves the source bytes.');
  assert(!fs.existsSync(destination),'Interrupted copies must not look like reusable sealed artifacts.');
  const completed = await native.copyDatabaseConsistent(source,path.join(root,'complete.sqlite'),{expectedHash:sourceHash});
  const check = native.openNativeDatabase(completed.path,{readonly:true});
  try { assert.equal(native.scalar(check,'SELECT COUNT(*) FROM copy_probe'),6000); }
  finally { check.close(); }
  const walSource = native.openNativeDatabase(source);
  try { walSource.native.pragma('journal_mode=WAL'); }
  finally { walSource.close(); }
  const walCopy = await native.copyDatabaseConsistent(source,path.join(root,'wal-copy.sqlite'),{expectedHash:native.hashFile(source)});
  for (const suffix of ['-wal','-shm','-journal']) assert(!fs.existsSync(walCopy.path+suffix),'Verification must clean its '+suffix+' sidecar.');
  fs.writeFileSync(walCopy.path+'-wal','');fs.writeFileSync(walCopy.path+'-shm','readonly index');
  native.cleanupVerifiedBackupSidecars(walCopy.path);
  assert.equal(native.hashFile(walCopy.path),walCopy.fileSha256);
  fs.writeFileSync(walCopy.path+'-journal','pending transaction');
  await assert.rejects(async()=>native.cleanupVerifiedBackupSidecars(walCopy.path),{code:'BACKUP_COPY_LOGS_REMAIN'});
  assert.equal(fs.readFileSync(walCopy.path+'-journal','utf8'),'pending transaction','Nonempty journal evidence must never be blindly deleted.');
  const boundaries = [];
  for (const targetLength of [229, 250, 259, 280, 340]) {
    let parent = path.join(root, '中文备份-' + targetLength);
    while (parent.length + 85 < targetLength) parent = path.join(parent, '中文目录'.repeat(16));
    const destinationPath = path.join(parent, '备'.repeat(targetLength - parent.length - 8) + '.sqlite');
    assert.equal(destinationPath.length, targetLength);
    const copy = await native.copyDatabaseConsistent(source, destinationPath);
    const verify = native.openNativeDatabase(copy.path, { readonly: true });
    try {
      assert.equal(native.scalar(verify, 'SELECT COUNT(*) FROM copy_probe'), 6000);
      assert.equal(native.scalar(verify, 'PRAGMA integrity_check'), 'ok');
    } finally { verify.close(); }
    await assert.rejects(() => native.copyDatabaseConsistent(source, destinationPath), /新的独立文件/);
    assert.equal(native.hashFile(destinationPath), copy.fileSha256);
    boundaries.push({ pathLength: destinationPath.length, sha256: copy.fileSha256, passed: true });
  }
  console.log(JSON.stringify({ native: Boolean(process.versions.electron), boundaries }));
  console.log('BACKUP_NATIVE_COPY_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode=1; });
