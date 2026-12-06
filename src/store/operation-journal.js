'use strict';
// Small local admission tickets survive a main-process crash. Business results
// and commit truth remain in SQLite's atomic local_mutation_receipt table.
const fs = require('node:fs');
const path = require('node:path');
const journal = require('../shared/maintenance-journal');

function createOperationJournal(dataRoot) {
  const directory = path.join(dataRoot, '.database-operations');
  const file = id => {
    if (!/^[a-f0-9-]{36}$/i.test(String(id))) throw new Error('Invalid local operation ticket identity.');
    return journal.safePath(path.join(directory, id + '.json'));
  };
  return {
    prepare(value) {
      journal.safePath(directory);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const target = file(value.id), temporary = target + '.partial';
      const descriptor = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ version: 1, id: value.id, method: value.method,
          actorKey: value.actorKey, generation: value.generation, fingerprint: value.fingerprint,
          appVersion: value.appVersion, createdAt: new Date().toISOString() }), 'utf8');
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      fs.renameSync(temporary, target);
    },
    finish(id) { const target = file(id); if (fs.existsSync(target)) fs.unlinkSync(target); },
    pending() {
      journal.safePath(directory);
      if (!fs.existsSync(directory)) return [];
      const names = fs.readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name));
      if (names.length > 4096) throw new Error('本机待核对操作过多，请保留证据后进行维护检查。');
      return names.map(name => {
        const target = file(name.slice(0, -5));
        if (fs.statSync(target).size > 8192) throw new Error('本机操作核对记录超过安全大小。');
        const value = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (value.version !== 1 || value.id + '.json' !== name || typeof value.method !== 'string'
            || typeof value.actorKey !== 'string' || typeof value.generation !== 'string'
            || !/^[a-f0-9]{64}$/.test(value.fingerprint)) throw new Error('本机操作核对记录无效，请保留文件进行检查。');
        return value;
      });
    }
  };
}
module.exports = { createOperationJournal };
