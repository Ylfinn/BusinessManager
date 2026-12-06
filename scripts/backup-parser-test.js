const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const backup = require('../src/store/business-backup'), streaming = require('../src/store/backup-stream');
const native = require('../src/store/backup-native');
(async () => {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', schemaVersion: 18 });
  const original = await fixture.store.queryBusinessBackupSnapshot();
  original.snapshot.data.parserRows = Array.from({ length: 10001 }, (_, id) => ({ id, label: '中文😀\\"\n' + id }));
  const { checksum, ...content } = original.snapshot; original.snapshot.checksum = backup.checksum(content);
  const file = path.join(fixture.root, 'stream-input.json'); fs.writeFileSync(file, JSON.stringify(original, null, 2));
  const index = await backup.openSnapshotFile(file, { expectedHash: native.hashFile(file), workDirectory: fixture.root });
  try {
    assert.equal(index.information.schemaVersion, 9); assert.equal(index.information.snapshotVersion, 3);
    assert.equal(index.information.snapshotChecksum, original.snapshot.checksum);
    assert.equal(index.count('/snapshot/data/parserRows'), 10001);
    assert.deepEqual(index.page('/snapshot/data/parserRows', { offset: 9998, limit: 3 }).rows, original.snapshot.data.parserRows.slice(9998));
    assert.throws(() => index.read('/snapshot/data/parserRows', { maxBytes: 10 }), { code: 'BACKUP_SECTION_REQUIRES_STREAM' });
    const output = path.join(fixture.root, 'indexed-data.json');
    await streaming.writeCanonicalFile(index.toSource('/snapshot/data'), output);
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), original.snapshot.data);
  } finally { index.close(); }
  const reopened = backup.openSnapshotIndex(index.indexPath, { expectedHash: native.hashFile(file), expectedSnapshotChecksum: original.snapshot.checksum });
  assert.equal(reopened.count('/snapshot/data/parserRows'), 10001); reopened.close({ remove: true });
  const canonical = JSON.stringify(original);
  const invalid = [
    canonical.slice(0, -1),
    canonical.replace('"schemaVersion":9', '"schemaVersion":9,"schemaVersion":9'),
    canonical.replace('中文', '改字'),
    canonical + '{}'
  ];
  for (let index = 0; index < invalid.length; index++) {
    const invalidPath = path.join(fixture.root, 'invalid-' + index + '.json'); fs.writeFileSync(invalidPath, invalid[index]);
    await assert.rejects(() => backup.openSnapshotFile(invalidPath, { workDirectory: fixture.root }));
  }
  const malformedUtf8 = path.join(fixture.root, 'invalid-utf8.json');
  fs.writeFileSync(malformedUtf8, Buffer.concat([Buffer.from('{"value":"'), Buffer.from([0xff]), Buffer.from('"}') ]));
  await assert.rejects(() => backup.openSnapshotFile(malformedUtf8, { allowLegacy: true, workDirectory: fixture.root }));
  assert.equal(fs.readdirSync(fixture.root).filter(name => name.startsWith('.backup-index-')).length, 0, 'Failed parses must remove their private indexes.');
  console.log('BACKUP_PARSER_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
