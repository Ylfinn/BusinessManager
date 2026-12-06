'use strict';
// Display-only row access for an already verified, local money-review task.
// This is deliberately separate from openSnapshotIndex: import, candidate
// creation and restore must still validate the whole source and every module.
const fs = require('node:fs'), path = require('node:path');
const native = require('./backup-native'), backup = require('./business-backup'), spans = require('./backup-source-spans');
const journal = require('../shared/maintenance-journal');
const MAX_FILE_BYTES = 32 * 1024 ** 3, MAX_RECORD_BYTES = 32 * 1024 ** 2;
const verifiedIndexes = new Map(), MAX_CACHED_INDEX_IDENTITIES = 8;
const fail = message => { throw Object.assign(new Error(message), { code: 'MONEY_MIGRATION_TASK_INVALID', status: 409 }); };
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function stamp(stat) {
  if (!stat.isFile()) fail('迁移来源索引必须是普通文件。');
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs };
}
const same = (first, second) => first && second && ['dev', 'ino', 'size', 'mtime', 'ctime'].every(key => first[key] === second[key]);

function openLocalBackupReviewIndex(task) {
  const directory = journal.safePath(path.resolve(task.dir)), record = task.record;
  const indexPath = journal.safePath(path.join(directory, 'source.index.sqlite')), sourcePath = journal.safePath(path.join(directory, 'source.json'));
  if (!validHash(record?.sourceIndexHash) || !validHash(record?.sourceBackup?.fileSha256) || !validHash(record?.sourceBackup?.snapshotChecksum)) fail('迁移核对缺少已验证的文件哈希。');
  let descriptor = null, db = null, source = null, closed = false;
  const close = () => {
    if (closed) return; closed = true;
    try { db?.close(); } finally { try { source?.close(); } finally { if (descriptor !== null) fs.closeSync(descriptor); } }
  };
  try {
    for (const suffix of ['-wal', '-journal']) if (fs.existsSync(indexPath + suffix) && fs.statSync(indexPath + suffix).size) fail('迁移来源索引仍有未关闭日志。');
    descriptor = fs.openSync(indexPath, 'r');
    const before = stamp(fs.fstatSync(descriptor, { bigint: true }));
    const assertIndex = () => {
      if (closed || !same(before, stamp(fs.fstatSync(descriptor, { bigint: true })))
        || !same(before, stamp(fs.statSync(indexPath, { bigint: true })))) fail('迁移来源索引在核对期间已改变。');
    };
    const cached = verifiedIndexes.get(indexPath);
    // Hash each immutable index once per exact OS identity. Later pages retain
    // no open files and only compare this bounded identity cache, avoiding a
    // whole-history scan on every page. A changed ctime also invalidates it.
    if (!cached || cached.hash !== record.sourceIndexHash || !same(cached.stamp, before)) {
      if (before.size <= 0 || before.size > BigInt(MAX_FILE_BYTES)
        || spans.hashDescriptor(descriptor, Number(before.size)) !== record.sourceIndexHash) fail('迁移来源索引哈希已改变。');
      assertIndex();
      verifiedIndexes.delete(indexPath); verifiedIndexes.set(indexPath, { hash: record.sourceIndexHash, stamp: before });
      while (verifiedIndexes.size > MAX_CACHED_INDEX_IDENTITIES) verifiedIndexes.delete(verifiedIndexes.keys().next().value);
    }
    db = native.openImmutableDatabase(indexPath); assertIndex();
    const infoRow = db.native.prepare('SELECT metadata_json FROM backup_index_state WHERE id=1').get();
    const information = infoRow && JSON.parse(infoRow.metadata_json);
    if (!information || information.fileSha256 !== record.sourceBackup.fileSha256 || information.snapshotChecksum !== record.sourceBackup.snapshotChecksum
      || path.resolve(information.sourcePath) !== sourcePath) fail('迁移核对索引与原备份不一致。');
    const groups = Object.fromEntries(Object.entries(backup.tableGroups(Object.keys(record.sourceBackup.counts || {}))).flatMap(([group, tables]) => tables.map(table => [table, group])));
    const node = db.native.prepare('SELECT kind,row_count FROM backup_json_node WHERE path=?');
    const rows = db.native.prepare('SELECT * FROM backup_json_array WHERE path=? AND position>=? AND position<? ORDER BY position');
    return { close,
      page(pointer, { offset = 0, limit = 100 } = {}) {
        assertIndex();
        const match = /^\/snapshot\/modules\/(business|commission|finance)\/tables\/([a-z_][a-z0-9_]*)$/.exec(pointer);
        if (!match || groups[match[2]] !== match[1] || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) fail('迁移核对只允许读取本地已验证表的指定页。');
        const meta = node.get(pointer), total = record.sourceBackup.counts[match[2]];
        if (meta?.kind !== 'array' || !Number.isSafeInteger(total) || total < 0 || meta.row_count !== total) fail('迁移核对表记录数不一致。');
        const result = rows.all(pointer, offset, offset + limit).map(row => {
          if (!spans.hasSourceSpan(row)) return JSON.parse(row.value_json);
          if (information.sourceSpans?.version !== 1) fail('迁移核对索引格式无效。');
          // Row hashes prove only this displayed range. Deliberately avoid a
          // whole-source claim; full opens verify the source hash separately.
          source ||= spans.createSourceReader(sourcePath, { fileBytes: information.fileBytes, maxFileBytes: MAX_FILE_BYTES,
            maxRecordBytes: MAX_RECORD_BYTES, canonicalJson: backup.canonicalJson });
          return JSON.parse(source.readCanonical(row));
        });
        assertIndex(); return { rows: result, total, offset, limit };
      }
    };
  } catch (error) { try { close(); } catch {} throw error; }
}

module.exports = { openLocalBackupReviewIndex };
