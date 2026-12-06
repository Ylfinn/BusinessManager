'use strict';
const assert = require('node:assert/strict');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD' });
  const file = await f.store.queryBusinessBackupFile();
  let reused, rebuilt;
  try {
    reused = await f.store.prepareBusinessBackupFile({ backup: file });
    assert.equal(reused.reconstructedSource, false);
    rebuilt = await f.store.prepareBusinessBackupFile({ path: file.path });
    assert.equal(rebuilt.reconstructedSource, true);
    assert.deepEqual(rebuilt.information.counts, reused.information.counts);
    assert.equal(rebuilt.reportData.authStateDigests.users, reused.reportData.authStateDigests.users);
    const initialGeneration = (await f.store.queryRuntimeIdentity()).generation;
    await f.store.mutateActionInDatabase('desktop-sales-rep-save', { name: 'File import rep', baseSalary: '0', commissionRate: 0, actor: 'admin', actorId: 1 });
    await f.store.mutateActionInDatabase('desktop-customer-save', { name: 'Only after file backup', salesRep: 'File import rep', actor: 'admin', actorId: 1 });
    assert((await f.store.queryDatabaseList({ module: 'customerManage', filters: { search: 'Only after file backup' } })).rows.some(row => row.name === 'Only after file backup'));
    let beforeReplace = false;
    const result = await f.store.importBusinessBackupFile(rebuilt, { beforeReplace() { beforeReplace = true; },
      audit: { createdAt: new Date().toISOString(), actor: 'admin', actorId: 1, action: '文件恢复验证', entityType: 'backup', summary: 'isolated file import regression' } });
    assert(beforeReplace); assert(result.restored);
    assert.notEqual((await f.store.queryRuntimeIdentity()).generation, initialGeneration);
    assert(!(await f.store.queryDatabaseList({ module: 'customerManage', filters: { search: 'Only after file backup' } })).rows.some(row => row.name === 'Only after file backup'));
    assert.equal((await f.store.databaseHealthCheck()).ok, true);
    console.log('STORE_BACKUP_IMPORT_FILE_PASS', f.root);
  } finally {
    for (const value of [rebuilt, reused, file]) if (value) f.store.disposeBusinessBackupWork(value);
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
