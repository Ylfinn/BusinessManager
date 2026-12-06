'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Writable } = require('node:stream');
const backup = require('../src/store/business-backup');
const native = require('../src/store/backup-native');

function loadImplementation(file) {
  if (!file) return require('../src/store/backup-stream');
  const sourcePath = require.resolve('../src/store/backup-stream');
  const loaded = new Module(sourcePath, module);
  loaded.filename = sourcePath; loaded.paths = Module._nodeModulePaths(path.dirname(sourcePath));
  loaded._compile(fs.readFileSync(path.resolve(file), 'utf8'), sourcePath);
  return loaded.exports;
}

function filesUnder(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [{ path: file, bytes: fs.statSync(file).size }];
  });
}

async function observeCapture(stream, options) {
  const originals = { createWriteStream: fs.createWriteStream, linkSync: fs.linkSync };
  const writes = [], publications = [];
  fs.createWriteStream = function(file, ...args) {
    writes.push(path.resolve(file)); return originals.createWriteStream.call(this, file, ...args);
  };
  fs.linkSync = function(source, target, ...args) {
    if (path.resolve(target) === path.resolve(options.outputPath)) {
      assert.equal(fs.existsSync(target), false, 'The final pathname must stay absent until publication.');
      const files = filesUnder(path.dirname(source));
      // sourceCopyPath can intentionally live alongside the parts directory.
      if (options.sourceCopyPath && !files.some(row => row.path === path.resolve(options.sourceCopyPath))) {
        files.push({ path: path.resolve(options.sourceCopyPath), bytes: fs.statSync(options.sourceCopyPath).size });
      }
      publications.push({ files, temporaryBytes: files.reduce((total, row) => total + row.bytes, 0), fileSha256: native.hashFile(source) });
    }
    return originals.linkSync.call(this, source, target, ...args);
  };
  try { return { result: await stream.captureSnapshotFile(options), writes, publications }; }
  finally { Object.assign(fs, originals); }
}

function removeFixture(root) {
  const resolved = path.resolve(root);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('business-manager-money-v2-runtime-')) throw new Error('Unexpected test cleanup path.');
  fs.rmSync(resolved, { recursive: true, force: true });
}

async function run({ implementation = null, reportPath = null } = {}) {
  const implementationPath = path.resolve(implementation || require.resolve('../src/store/backup-stream'));
  const implementationSha256 = native.hashFile(implementationPath);
  const stream = loadImplementation(implementation), cases = [];
  let fixture, physical, legacy;
  const record = async (name, test) => {
    const began = Date.now();
    try { const evidence = await test(); cases.push({ name, passed: true, durationMs: Date.now() - began, ...evidence }); }
    catch (error) { cases.push({ name, passed: false, durationMs: Date.now() - began, error: error.stack }); }
  };
  const options = (name, extra = {}) => ({ db: physical, outputPath: path.join(fixture.root, name + '.json'),
    dataSource: context => fixture.store.createBackupDataSource(context).data, aiAsOf: '2026-10-15T02:00:00.000Z', validateRows: true, ...extra });
  const assertNoParts = () => assert.deepEqual(fs.readdirSync(fixture.root).filter(name => name.startsWith('.backup-parts-')), []);
  const removeParts = file => {
    const resolved = path.resolve(file);
    assert.equal(path.dirname(resolved), path.resolve(fixture.root)); assert(path.basename(resolved).startsWith('.backup-parts-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  };
  const rejectWithoutPublication = async (name, extra, check) => {
    const captureOptions = options(name, extra);
    await assert.rejects(stream.captureSnapshotFile(captureOptions), check);
    assert.equal(fs.existsSync(captureOptions.outputPath), false); assertNoParts();
  };
  const originals = { createWriteStream: fs.createWriteStream, fsyncSync: fs.fsyncSync, rmSync: fs.rmSync };
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ schemaVersion: 19,
      beforeMigration: async store => {
        const original = await store.queryBusinessBackupSnapshot();
        const file = path.join(path.dirname(store.getSqliteStorePath()), 'replay-legacy.sqlite');
        fs.copyFileSync(store.getSqliteStorePath(), file); legacy = { original, file }; return {};
      }
    });
    const original = await fixture.store.queryBusinessBackupSnapshot();
    physical = native.openNativeDatabase(fixture.file, { readonly: true });
    await record('V2 replays preserve canonical JSON, counts, integrity and one atomic publication', async () => {
      const tableReads = {};
      const traced = { ...physical, iterate(sql, params) {
        const table = /^SELECT \* FROM "([^"]+)" ORDER BY /.exec(sql)?.[1];
        if (table) tableReads[table] = (tableReads[table] || 0) + 1;
        return physical.iterate(sql, params);
      } };
      const observation = await observeCapture(stream, options('v2-replay', { db: traced, aiAsOf: original.snapshot.aiAsOf }));
      assert.deepEqual(JSON.parse(fs.readFileSync(observation.result.path, 'utf8')), original);
      assert.deepEqual(observation.writes.map(file => path.basename(file)), ['result.json']);
      assert.equal(observation.publications.length, 1);
      assert.equal(observation.publications[0].fileSha256, observation.result.fileSha256);
      for (const [table, count] of Object.entries(observation.result.counts)) {
        assert.equal(count, native.scalar(physical, 'SELECT count(*) FROM ' + native.quoted(table)));
        assert.equal(tableReads[table], 3, table + ' must be checked on both replays.');
      }
      const index = await backup.openSnapshotFile(observation.result.path, { workDirectory: fixture.root });
      try { assert.equal((await backup.verifySnapshotFile(index, physical, { workDirectory: fixture.root })).requiresRelationalValidation, false); }
      finally { index.close({ remove: true }); }
      assertNoParts(); return { fileBytes: observation.result.fileBytes, fileSha256: observation.result.fileSha256 };
    });

    await record('V1 keeps the one-pass normalized projection path', async () => {
      const db = native.openNativeDatabase(legacy.file, { readonly: true });
      let passes = 0;
      try {
        const observation = await observeCapture(stream, options('legacy-one-pass', { db, validateRows: false, aiAsOf: legacy.original.snapshot.aiAsOf,
          dataSource: context => {
            const data = { ...legacy.original.snapshot.data };
            const users = data.users;
            const once = (function* () { passes++; yield* users; })();
            data.users = context.arraySource(() => once);
            return data;
          }
        }));
        assert.equal(passes, 1);
        assert.deepEqual(JSON.parse(fs.readFileSync(observation.result.path, 'utf8')), legacy.original);
        const expected = [...Object.keys(legacy.original.snapshot.modules).map(name => name + '-tables.json'), 'data.json', 'ai.json', 'result.json'].sort();
        assert.deepEqual(observation.writes.map(file => path.basename(file)).sort(), expected); assertNoParts();
      } finally { db.close(); }
    });

    await record('V2 detects equal-count business data changes before publication', async () => {
      let pass = 0;
      await rejectWithoutPublication('changed-data', { dataSource: context => ({ ...original.snapshot.data,
        users: context.arraySource(function* () { pass++; for (const row of original.snapshot.data.users) yield { ...row, role: pass === 1 ? 'admin' : 'other' }; })
      }) }, error => error.code === 'BACKUP_SOURCE_CHANGED');
      assert.equal(pass, 2);
    });

    await record('V2 rejects one-shot data iterators', async () => {
      await rejectWithoutPublication('one-shot-data', { dataSource: context => {
        const iterator = original.snapshot.data.users[Symbol.iterator]();
        return { ...original.snapshot.data, users: context.arraySource(() => iterator) };
      } }, error => error.code === 'BACKUP_SOURCE_CHANGED');
    });

    for (const change of ['content', 'count']) await record('V2 detects table ' + change + ' changes across replays', async () => {
      let pass = 0;
      const changing = { ...physical, iterate(sql, params) {
        const rows = physical.iterate(sql, params);
        if (!sql.startsWith('SELECT * FROM "system_config" ORDER BY ')) return rows;
        const current = ++pass;
        return (function* () { let first = true; for (const row of rows) {
          if (first && current > 1) {
            first = false;
            if (change === 'count') continue;
            yield { ...row, value: String(row.value || '') + 'changed' }; continue;
          }
          first = false; yield row;
        } })();
      } };
      await rejectWithoutPublication('changed-table-' + change, { db: changing }, error => error.code === 'BACKUP_SOURCE_CHANGED');
      assert.equal(pass, 2);
    });

    await record('AI secret filtering is stable and does not affect business keys', async () => {
      let pass = 0;
      const result = await stream.captureSnapshotFile(options('ai-filter-scope', {
        dataSource: { ...original.snapshot.data, businessNote: { password: 'preserved business value' } },
        aiSource: context => ({ providers: context.arraySource(function* () {
          pass++; yield { id: 'provider', api_key: 'removed-' + pass, nested: { authorization: 'removed-' + pass, title: '保留中文' } };
        }) })
      }));
      const parsed = JSON.parse(fs.readFileSync(result.path, 'utf8'));
      assert.deepEqual(parsed.snapshot.ai, { providers: [{ id: 'provider', nested: { title: '保留中文' } }] });
      assert.equal(parsed.snapshot.data.businessNote.password, 'preserved business value'); assert.equal(pass, 2); assertNoParts();
    });

    await record('V2 detects retained AI content changes across replays', async () => {
      let pass = 0;
      await rejectWithoutPublication('changed-ai', { aiSource: context => ({ providers: context.arraySource(function* () { yield { id: 'provider', title: ++pass }; }) }) },
        error => error.code === 'BACKUP_SOURCE_CHANGED');
    });

    await record('Hashing yields for asynchronous cancellation with bounded production', async () => {
      const controller = new AbortController(), reason = new Error('cancelled while hashing'); let produced = 0;
      const value = stream.arraySource(function* () { for (let id = 0; id < 4096; id++) { produced++; yield { id, text: 'x'.repeat(2048) }; } });
      setImmediate(() => controller.abort(reason));
      await assert.rejects(stream.hashCanonicalValue(value, { signal: controller.signal }), error => error === reason);
      assert(produced < 4096, 'Cancellation must not wait for the entire iterator.'); return { producedRows: produced, availableRows: 4096 };
    });

    await record('Cancellation after fsync prevents publication', async () => {
      const controller = new AbortController(), reason = new Error('cancelled before publication');
      let finalStarted = false;
      fs.createWriteStream = function(file, ...args) {
        if (path.basename(file) === 'result.json') finalStarted = true;
        return originals.createWriteStream.call(this, file, ...args);
      };
      fs.fsyncSync = function(...args) { const result = originals.fsyncSync.apply(this, args); if (finalStarted) controller.abort(reason); return result; };
      try { await rejectWithoutPublication('cancel-before-publish', { signal: controller.signal }, error => error === reason); }
      finally { fs.fsyncSync = originals.fsyncSync; fs.createWriteStream = originals.createWriteStream; }
    });

    await record('A final write failure never publishes or retains a partial result', async () => {
      const reason = Object.assign(new Error('simulated output disk full'), { code: 'ENOSPC' });
      fs.createWriteStream = function(file, ...args) {
        return path.basename(file) === 'result.json' ? new Writable({ write(_chunk, _encoding, callback) { callback(reason); } }) : originals.createWriteStream.call(this, file, ...args);
      };
      try { await rejectWithoutPublication('write-failure', {}, error => error === reason); }
      finally { fs.createWriteStream = originals.createWriteStream; }
    });

    await record('Postpublication cleanup failure preserves success and exposes its warning', async () => {
      let leftover;
      fs.rmSync = function(file, ...args) {
        if (path.basename(file).startsWith('.backup-parts-')) { leftover = file; throw Object.assign(new Error('simulated cleanup busy'), { code: 'EBUSY' }); }
        return originals.rmSync.call(this, file, ...args);
      };
      try {
        const result = await stream.captureSnapshotFile(options('cleanup-warning'));
        assert.equal(native.hashFile(result.path), result.fileSha256); assert.match(result.warnings.join('\n'), /simulated cleanup busy/);
      } finally { fs.rmSync = originals.rmSync; if (leftover) removeParts(leftover); }
      assertNoParts();
    });

    await record('Cleanup failure does not replace the original export failure', async () => {
      const reason = Object.assign(new Error('original simulated disk full'), { code: 'ENOSPC' }); let leftover;
      fs.createWriteStream = function(file, ...args) {
        return path.basename(file) === 'result.json' ? new Writable({ write(_chunk, _encoding, callback) { callback(reason); } }) : originals.createWriteStream.call(this, file, ...args);
      };
      fs.rmSync = function(file, ...args) {
        if (path.basename(file).startsWith('.backup-parts-')) { leftover = file; throw new Error('second cleanup failure'); }
        return originals.rmSync.call(this, file, ...args);
      };
      try {
        const captureOptions = options('failure-with-cleanup');
        await assert.rejects(stream.captureSnapshotFile(captureOptions), error => error === reason && error.cleanupWarnings?.some(message => message.includes('second cleanup failure')));
        assert.equal(fs.existsSync(captureOptions.outputPath), false);
      } finally {
        fs.createWriteStream = originals.createWriteStream; fs.rmSync = originals.rmSync;
        if (leftover) removeParts(leftover);
      }
      assertNoParts();
    });
  } finally {
    Object.assign(fs, originals); physical?.close(); if (fixture) removeFixture(fixture.root);
    if (reportPath) { fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify({
      implementation: implementationPath, implementationSha256, sourceUnchanged: native.hashFile(implementationPath) === implementationSha256,
      testSha256: native.hashFile(__filename), generatedAt: new Date().toISOString(), cases,
      passed: cases.filter(row => row.passed).length, failed: cases.filter(row => !row.passed).length
    }, null, 2) + '\n'); }
  }
  assert.equal(native.hashFile(implementationPath), implementationSha256, 'The tested implementation changed during the run.');
  assert(cases.length === 13 && cases.every(row => row.passed), cases.filter(row => !row.passed).map(row => row.name + '\n' + row.error).join('\n\n'));
  console.log('BACKUP_STREAM_REPLAY_TEST_PASS ' + cases.length);
  return cases;
}

module.exports = { loadImplementation, filesUnder, observeCapture, removeFixture, run };
if (require.main === module) run({ implementation: process.argv.find(arg => arg.startsWith('--implementation='))?.slice(17),
  reportPath: process.argv.find(arg => arg.startsWith('--report='))?.slice(9)
}).catch(error => { console.error(error.stack); process.exitCode = 1; });
