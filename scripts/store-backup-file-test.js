'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD' });
  const normal = await f.store.queryBusinessBackupSnapshot();
  let progress = 0;
  const file = await f.store.queryBusinessBackupFile({ onProgress: () => progress++ });
  try {
    assert.equal(file.amountFormatVersion, 2); assert.equal(file.schemaVersion, 10);
    const index = await require('../src/store/business-backup').openSnapshotFile(file.path, { workDirectory: file.workDirectory });
    try {
      for (const [key] of require('../src/store/relational-array-sources')) {
        assert.equal(index.checksum('/snapshot/data/' + key), require('../src/store/business-backup').checksum(normal.snapshot.data[key]), key);
      }
      assert.deepEqual(index.read('/snapshot/meta'), normal.snapshot.meta);
    } finally { index.close({ remove: true }); }
    assert(progress > 0);
    const destination = path.join(f.root, 'verified-export.bmbackup');
    const exported = await f.store.queryBusinessBackupFile({ destinationPath: destination, encrypted: true, password: 'independent-file-password' });
    assert.equal(exported.verified, true); assert.equal(exported.encrypted, true);
    const restored = await require('../src/store/backup-file-crypto').decryptBackupFile(destination, path.join(f.root, 'decoded-export.json'), 'independent-file-password');
    const read = await require('../src/store/business-backup').openSnapshotFile(restored.path, { workDirectory: f.root });
    try { assert.equal(read.information.schemaVersion, 10); } finally { read.close({ remove: true }); }
    console.log('STORE_BACKUP_FILE_PASS', f.root);
  } finally { f.store.disposeBusinessBackupWork(file); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
