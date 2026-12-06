'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const helper = require('./store-source-fixture.cjs');
  const stability = helper.captureStability(['src/store.js', 'src/store/automatic-backup-state.js']);
  const fixture = await require('./facade-worker-fixture.cjs').createFixture({ engine: 'builtin' });
  const { invoke, rows } = fixture;
  const record = { name: 'fix28-backup-snapshot', engine: 'builtin', directory: fixture.directory, assertionsCompleted: false };
  let failure;
  try {
    await fixture.mutate('desktop-sales-rep-save', { name: 'Snapshot rep', baseSalary: '0', commissionRate: 0 });
    await fixture.mutate('desktop-customer-save', { name: 'A_ONLY', salesRep: 'Snapshot rep' });
    const original = (await invoke('queryBusinessBackupSnapshot')).snapshot;
    await fixture.mutate('desktop-customer-save', { name: 'B_ONLY', salesRep: 'Snapshot rep' });
    const second = (await invoke('queryBusinessBackupSnapshot')).snapshot;
    await invoke('importStateAndAiSnapshot', null, null, null, original);
    const first = await invoke('createAutomaticDatabaseBackup', 'fix28-A', { force: true });
    await invoke('importStateAndAiSnapshot', null, null, null, second);
    const generation = rows("SELECT value FROM app_meta WHERE key='ledger_generation'")[0].value;
    const next = await invoke('createAutomaticDatabaseBackup', 'fix28-B');
    assert.notEqual(next.path, first.path);
    assert.equal(next.identity.ledgerGeneration, generation);
    const database = new (require('node:sqlite').DatabaseSync)(next.path, { readOnly: true });
    try {
      assert.equal(database.prepare("SELECT value FROM app_meta WHERE key='ledger_generation'").get().value, generation);
      assert.deepEqual(database.prepare('SELECT name FROM customer ORDER BY id').all().map(row => row.name), ['A_ONLY', 'B_ONLY']);
    } finally { database.close(); }
    const reused = await invoke('createAutomaticDatabaseBackup', 'fix28-B-again');
    assert.equal(reused.path, next.path);
    assert.equal(reused.skipped, true);
    const snapshot = await invoke('queryCloudDashboardSnapshot', { kind: 'bootstrap' });
    assert.equal(snapshot.ledgerGeneration, generation);
    assert.equal(snapshot.localRevision, await invoke('queryDashboardRevision'));
    const summary = await invoke('queryCloudDashboardSnapshot', { kind: 'summary' });
    assert.equal(summary.ledgerGeneration, generation);
    assert.equal(summary.localRevision, await invoke('queryDashboardRevision'));
    assert(Object.keys(summary.data).length > 0);
    assert(!Object.values(summary.data).some(value => value.source === 'unavailable'), JSON.stringify(summary.data));
    record.assertionsCompleted = true;
  } catch (error) {
    failure = error;
  } finally {
    await helper.finalize(record, failure, () => fixture.close(), stability);
  }
  if (!record.passed) throw failure || new Error('Backup snapshot verification did not complete');
  console.log('FIX28_BACKUP_SNAPSHOT_PASS');
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
