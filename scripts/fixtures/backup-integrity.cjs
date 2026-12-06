const assert = require("node:assert/strict");
const { checksum } = require("../../src/store/business-backup");

function signSnapshot(snapshot) {
  for (const module of Object.values(snapshot.modules)) {
    module.counts = Object.fromEntries(Object.entries(module.tables).map(([table, rows]) => [table, rows.length]));
    module.checksum = checksum(module.tables);
  }
  const { checksum: discarded, ...content } = snapshot;
  snapshot.checksum = checksum(content);
  return snapshot;
}
async function rejectsResignedBackup(store, original, change, expected) {
  const snapshot = structuredClone(original);
  change(snapshot, snapshot.modules.business.tables);
  signSnapshot(snapshot);
  const contents = snapshot => {
    const {checksum: exportedChecksum,aiAsOf: retentionReadTime,...businessContents}=snapshot;
    return checksum(businessContents);
  };
  const before = contents((await store.queryBusinessBackupSnapshot()).snapshot);
  await assert.rejects(store.queryBusinessBackupInfo(snapshot), expected);
  await assert.rejects(store.importStateAndAiSnapshot(null, null, null, snapshot), expected);
  assert.equal(contents((await store.queryBusinessBackupSnapshot()).snapshot), before, "invalid backup never changes the ledger");
}
module.exports = { rejectsResignedBackup, signSnapshot };
