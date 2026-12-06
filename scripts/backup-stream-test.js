const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const backup = require('../src/store/business-backup');
const streaming = require('../src/store/backup-stream');
const native = require('../src/store/backup-native');
(async () => {
  for (const value of [null, { z: [undefined, '中文😀\\"', 1.25], a: { b: true, a: null } }, [1, 2, { a: 'value' }]]) {
    assert.equal(backup.checksum(value), crypto.createHash('sha256').update(backup.canonicalJson(value)).digest('hex'), 'Incremental hashing must retain the existing canonical checksum contract.');
  }
  for (const schemaVersion of [18, 19]) {
    const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', schemaVersion });
    const original = await fixture.store.queryBusinessBackupSnapshot();
    const outputPath = path.join(fixture.root, 'streamed.json'), copyPath = path.join(fixture.root, 'source-copy.sqlite');
    const result = await backup.captureSnapshotFile({ databasePath: fixture.file, sourceCopyPath: copyPath, outputPath,
      dataSource: original.snapshot.data, aiAsOf: original.snapshot.aiAsOf, validateRows: true });
    const parsed = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    assert.deepEqual(parsed, original, 'Streaming must preserve the established ' + original.schemaVersion + '/' + original.snapshot.version + ' backup envelope.');
    assert.equal(result.snapshotChecksum, original.snapshot.checksum);
    assert.equal(result.sourceDatabaseHash, native.hashFile(copyPath));
    assert.equal(result.fileSha256, native.hashFile(outputPath));
    assert(!Object.keys(result.counts).some(name => native.nonBusinessSnapshotTables().has(name)));
    const index = await backup.openSnapshotFile(outputPath, { workDirectory: fixture.root });
    const source = native.openNativeDatabase(copyPath, { readonly: true });
    try { assert.equal((await backup.verifySnapshotFile(index, source, { workDirectory: fixture.root })).requiresRelationalValidation, false); }
    finally { source.close(); index.close({ remove: true }); }
    if (schemaVersion === 19) {
      const physical = native.openNativeDatabase(copyPath, { readonly: true });
      const checkPreview = async (data, name) => {
        const captured = await backup.captureSnapshotFile({ db: physical, outputPath: path.join(fixture.root, name + '.json'), dataSource: data, aiAsOf: original.snapshot.aiAsOf });
        const preview = await backup.openSnapshotFile(captured.path, { workDirectory: fixture.root });
        try { await assert.rejects(backup.verifySnapshotFile(preview, physical, { workDirectory: fixture.root }), /预览/); }
        finally { preview.close({ remove: true }); }
      };
      try {
        const changedUser = structuredClone(original.snapshot.data); changedUser.users[0].role = 'forged-preview-role';
        await checkPreview(changedUser, 'changed-user-preview');
        const missingUsers = structuredClone(original.snapshot.data); delete missingUsers.users;
        await checkPreview(missingUsers, 'missing-users-preview');
        const extraOrder = structuredClone(original.snapshot.data); extraOrder.orders.push({ id: 987654321 });
        await checkPreview(extraOrder, 'extra-order-preview');
        const changedConfig = structuredClone(original.snapshot.data); changedConfig.configs.reverse();
        assert(changedConfig.configs.length > 1); await checkPreview(changedConfig, 'reordered-config-preview');
        const metadata = { app:'测试公司', companyName:'测试公司原名', companyPhone:'123\n456', companyPhones:['123','456'] };
        let contextSeen = false;
        const branded = await backup.captureSnapshotFile({ db:physical, outputPath:path.join(fixture.root, 'branded.json'), dataSource:original.snapshot.data,
          aiAsOf:original.snapshot.aiAsOf, metadataSource: context => { contextSeen = context.db === physical; return metadata; } });
        assert(contextSeen); assert.deepEqual(branded.metadata, metadata);
        assert.deepEqual(JSON.parse(fs.readFileSync(branded.path,'utf8')), { ...metadata, ...original });
        assert.throws(() => streaming.exportMetadata({ schemaVersion:99 }), /不支持/);
        assert.throws(() => streaming.exportMetadata({ companyPhones:[12] }), /格式/);
        let arrived = 0, release;
        const gate = new Promise(resolve => { release = resolve; });
        const sharedTarget = path.join(fixture.root,'concurrent-export.json');
        const attempts = await Promise.allSettled(['first','second'].map(app => backup.captureSnapshotFile({ db:physical, outputPath:sharedTarget,
          aiAsOf:original.snapshot.aiAsOf, metadata:{app}, dataSource:async () => { if (++arrived === 2) release(); await gate; return original.snapshot.data; } })));
        const winner = attempts.findIndex(result => result.status === 'fulfilled'), loser = attempts.find(result => result.status === 'rejected');
        assert.equal(attempts.filter(result => result.status === 'fulfilled').length,1);
        assert.equal(loser.reason.code,'EEXIST'); assert.equal(native.hashFile(sharedTarget),attempts[winner].value.fileSha256);
        assert.equal(JSON.parse(fs.readFileSync(sharedTarget,'utf8')).app,['first','second'][winner]);
      } finally { physical.close(); }
    }
    const db = native.openNativeDatabase(copyPath);
    try {
      db.run('CREATE TABLE isolated_without_rowid(a INTEGER,b TEXT,PRIMARY KEY(a,b)) WITHOUT ROWID; INSERT INTO isolated_without_rowid VALUES(2,\'乙\'),(1,\'甲\')');
      const fingerprint = native.tableFingerprint(db, 'isolated_without_rowid');
      assert.equal(fingerprint.count, 2);
      assert.equal(fingerprint.checksum, backup.checksum([{ a: 1, b: '甲' }, { a: 2, b: '乙' }]));
    } finally { db.close(); }
    const lazyPath = path.join(fixture.root, 'lazy.json'); let produced = 0;
    const text = '中文\\"\n😀';
    const lazy = streaming.arraySource(function* () { for (let id = 0; id < 10000; id++) { produced++; yield { id, text }; } });
    await streaming.writeCanonicalFile({ rows: lazy }, lazyPath);
    assert.equal(produced, 10000);
    const lazyRows = JSON.parse(fs.readFileSync(lazyPath, 'utf8')).rows;
    assert.equal(lazyRows.length, 10000); assert.equal(lazyRows[9999].text, text);
    await assert.rejects(() => backup.captureSnapshotFile({ databasePath: fixture.file, outputPath, dataSource: {} }), /目标已存在/);
  }
  console.log('BACKUP_STREAM_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
