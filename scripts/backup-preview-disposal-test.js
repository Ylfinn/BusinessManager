'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const native = require('../src/store/backup-native'), audit = require('../src/store/audit-payload');
let fixture, exported, prepared;
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ schemaVersion: 19 });
  const db = native.openNativeDatabase(fixture.file);
  try {
    const id = Number(native.scalar(db, 'SELECT COALESCE(MAX(id),0)+1 FROM audit_log'));
    const before = { note: 'A'.repeat(70000) }, record = { id, createdAt: '2026-10-14 12:00:00', actor: 'admin', action: 'preview-disposal-fixture',
      entityType: 'fixture', entityId: id, summary: '索引描述符清理测试', before, beforeJson: JSON.stringify(before) };
    db.native.prepare('INSERT INTO audit_log(id,created_at,actor,action,entity_type,entity_id,summary,payload_json) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, record.createdAt, record.actor, record.action, record.entityType, id, record.summary, audit.auditPayloadJson(record));
  } finally { db.close(); }
  exported = await fixture.store.queryBusinessBackupFile();
  const saved = { openSync: fs.openSync, closeSync: fs.closeSync }, descriptors = new Map(), closedSources = [];
  fs.openSync = (file, ...args) => {
    const descriptor = saved.openSync(file, ...args);
    if (path.basename(String(file)) === 'backup.json' && args[0] === 'r') descriptors.set(descriptor, String(file));
    return descriptor;
  };
  fs.closeSync = descriptor => { const result = saved.closeSync(descriptor); if (descriptors.has(descriptor)) { closedSources.push(descriptors.get(descriptor)); descriptors.delete(descriptor); } return result; };
  try { prepared = await fixture.store.prepareBusinessBackupFile({ backup: exported }); }
  finally { Object.assign(fs, saved); }
  assert.equal(descriptors.size, 0, 'A completed preview descriptor cannot keep its source file open.');
  assert(closedSources.includes(prepared.backup.path), 'The assertion must observe the actual span-backed preview source descriptor.');
  const index = native.openImmutableDatabase(prepared.indexPath);
  try {
    const information = JSON.parse(index.native.prepare('SELECT metadata_json FROM backup_index_state WHERE id=1').get().metadata_json);
    assert(information.sourceSpans.count >= 2, 'The preview must exercise actual source spans for both portable audit forms.');
  } finally { index.close(); }
  const directory = prepared.workDirectory;
  fixture.store.disposeBusinessBackupWork(prepared); prepared = null;
  assert.equal(fs.existsSync(directory), false, 'Preview disposal must remove the whole owned directory after closing its descriptors.');
  assert(fs.existsSync(exported.path), 'Disposing the preview cannot remove its original exported backup.');
  console.log('BACKUP_PREVIEW_DISPOSAL_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  for (const work of [prepared, exported]) if (work) fixture.store.disposeBusinessBackupWork(work);
  if (fixture) require('./backup-stream-replay-test').removeFixture(fixture.root);
});
