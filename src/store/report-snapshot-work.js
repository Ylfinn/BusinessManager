'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const journal = require('../shared/maintenance-journal');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SNAPSHOT_FILES = new Set(['report.sqlite', 'report.sqlite-wal', 'report.sqlite-shm', 'report.sqlite-journal']);

function resolveReportSnapshotDirectory(dataRoot, supplied) {
  const parent = journal.safePath(path.resolve(dataRoot, '.report-snapshots'));
  if (supplied !== undefined && (typeof supplied !== 'string' || !path.isAbsolute(supplied))) {
    throw new Error('报表快照工作目录必须使用可信绝对路径。');
  }
  const directory = journal.safePath(supplied || path.join(parent, crypto.randomUUID()));
  if (!UUID.test(path.basename(directory)) || journal.databaseKey(path.dirname(directory)) !== journal.databaseKey(parent)) {
    throw new Error('报表快照工作目录不在允许范围。');
  }
  return directory;
}

function createReportSnapshotDirectory(dataRoot, supplied) {
  const directory = resolveReportSnapshotDirectory(dataRoot, supplied);
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  // The caller owns a new UUID directory, never an existing export or ledger.
  fs.mkdirSync(directory, { mode: 0o700 });
  return directory;
}

function disposeReportSnapshotDirectory(dataRoot, supplied) {
  const directory = resolveReportSnapshotDirectory(dataRoot, supplied);
  if (!fs.existsSync(directory)) return;
  const names = fs.readdirSync(directory);
  for (const name of names) {
    const file = path.join(directory, name);
    journal.safePath(file);
    if (!SNAPSHOT_FILES.has(name) || !fs.lstatSync(file).isFile()) throw new Error('报表快照目录包含未识别文件，已保留供核对。');
  }
  for (const name of names) fs.unlinkSync(journal.safePath(path.join(directory, name)));
  fs.rmdirSync(directory);
}

module.exports = { resolveReportSnapshotDirectory, createReportSnapshotDirectory, disposeReportSnapshotDirectory };
