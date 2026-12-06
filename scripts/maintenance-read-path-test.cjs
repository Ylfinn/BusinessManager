'use strict';
const assert = require('node:assert/strict'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), Module = require('node:module');
if (process.argv.includes('--native') && !process.versions.electron) {
  const r = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(r.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
let fs; try { fs = require('original-fs'); } catch { fs = require('node:fs'); }
const originalPath = path.resolve(__dirname, '../src/shared/maintenance-journal.js');
const sourcePath = process.env.BUSINESS_MANAGER_MAINTENANCE_SOURCE || originalPath;
let journal;
if (sourcePath === originalPath) journal = require(originalPath);
else {
  const compiled = new Module(originalPath, module); compiled.filename = originalPath;
  compiled.paths = Module._nodeModulePaths(path.dirname(originalPath));
  compiled._compile(fs.readFileSync(sourcePath, 'utf8'), originalPath); journal = compiled.exports;
}
const native = require('../src/store/backup-native');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-maintenance-read-path-'));
const checks = [];
const check = (name, fn) => { fn(); checks.push(name); };
function fixture(name) {
  const dir = path.join(root, name); fs.mkdirSync(dir);
  const file = path.join(dir, 'business-manager.sqlite'), db = native.openNativeDatabase(file);
  try { db.run('CREATE TABLE preserved_business(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO preserved_business VALUES(1,\'原始业务\')'); } finally { db.close(); }
  return file;
}
const blocked = (file) => assert.throws(() => journal.assertCanOpen(file), { code: 'DATABASE_MAINTENANCE_RECOVERY_REQUIRED' });
function operation(file, kind = 'restore') {
  return journal.prepareOperation(file, { id: crypto.randomUUID(), kind, sourceHash: '0'.repeat(64), candidateHash: '1'.repeat(64) });
}
const originalLstat = fs.lstatSync;
try {
  check('valid primary without journal', () => journal.assertCanOpen(fixture('fresh')));
  check('unseen absent primary remains a fresh installation', () => journal.assertCanOpen(path.join(root, 'unseen.sqlite')));
  check('truncated primary rejected on the next request', () => { const file = fixture('truncated'); journal.assertCanOpen(file); fs.writeFileSync(file, Buffer.alloc(0)); blocked(file); });
  check('invalid header rejected on the next request', () => { const file = fixture('header'); journal.assertCanOpen(file); const bytes = fs.readFileSync(file); bytes.fill(88, 0, 16); fs.writeFileSync(file, bytes); blocked(file); });
  check('previously seen missing primary is rejected', () => { const file = fixture('missing'); journal.recordPresence(file); fs.renameSync(file, file + '.preserved'); blocked(file); });
  for (const kind of ['restore', 'migration']) check('new pending ' + kind + ' is read on the next request', () => { const file = fixture(kind); journal.assertCanOpen(file); operation(file, kind); blocked(file); });
  check('pending update retains the existing admission rule', () => { const file = fixture('update'); operation(file, 'update'); journal.assertCanOpen(file); });
  check('terminal recovery retains the existing admission rule', () => { const file = fixture('terminal'), record = operation(file); journal.transition(file, record.id, 'restored'); journal.assertCanOpen(file); });
  check('another ledger pending record cannot block this ledger', () => {
    const file = fixture('foreign'), other = path.join(path.dirname(file), 'other.sqlite'); fs.copyFileSync(file, other); operation(other);
    journal.assertCanOpen(file); blocked(other);
  });
  for (const mode of ['malformed-json', 'mismatched-id']) check('corrupt journal ' + mode + ' is rejected', () => {
    const file = fixture(mode), record = operation(file, 'update'), db = native.openNativeDatabase(journal.journalPath(file));
    try { db.run('UPDATE maintenance_operation SET record_json=$json WHERE id=$id', { $id: record.id, $json: mode === 'malformed-json' ? '{' : JSON.stringify({ ...record, id: 'different-id' }) }); } finally { db.close(); }
    blocked(file);
  });
  for (const endpoint of ['primary', 'journal']) check('injected linked ' + endpoint + ' is rejected', () => {
    const file = fixture('linked-' + endpoint); journal.recordPresence(file);
    const target = endpoint === 'primary' ? file : journal.journalPath(file);
    fs.lstatSync = function (value, ...args) { if (path.resolve(String(value)) === target) return { isSymbolicLink: () => true }; return originalLstat.call(this, value, ...args); };
    try { blocked(file); } finally { fs.lstatSync = originalLstat; }
  });
  check('actual directory junction or symbolic link is rejected', () => {
    const file = fixture('real-link'), link = path.join(root, 'linked-directory');
    fs.symlinkSync(path.dirname(file), link, process.platform === 'win32' ? 'junction' : 'dir'); blocked(path.join(link, path.basename(file)));
  });
  check('one primary and one journal validation per empty-journal read', () => {
    const file = fixture('traversal'); journal.recordPresence(file);
    const visits = new Map();
    fs.lstatSync = function (value, ...args) { const key = path.resolve(String(value)); visits.set(key, (visits.get(key) || 0) + 1); return originalLstat.call(this, value, ...args); };
    try { journal.assertCanOpen(file); } finally { fs.lstatSync = originalLstat; }
    assert.equal(visits.get(file), 1, 'Primary endpoint must still be validated');
    assert.equal(visits.get(journal.journalPath(file)), 1, 'Journal endpoint must still be validated');
    assert([...visits.values()].every(value => value <= 2), 'Shared ancestors must not be revalidated more than once for each endpoint');
  });
  const canonicalFile = fixture('canonical'), canonicalDir = path.dirname(canonicalFile), realFile = fs.realpathSync.native(canonicalFile), realDir = fs.realpathSync.native(canonicalDir);
  for (const [name, value, expected] of [
    ['existing file', canonicalFile, realFile],
    ['existing directory', canonicalDir, realDir],
    ['filesystem root', path.parse(canonicalFile).root, path.parse(canonicalFile).root],
    ['missing leaf', path.join(canonicalDir, 'new.sqlite'), path.join(realDir, 'new.sqlite')],
    ['nested missing suffix', path.join(canonicalDir, 'missing', 'nested', 'new.sqlite'), path.join(realDir, 'missing', 'nested', 'new.sqlite')],
    ['normalized dot segments', path.join(canonicalDir, 'unused', '..', path.basename(canonicalFile)), realFile],
    ['case or trailing separator alias', process.platform === 'win32' ? canonicalFile.toUpperCase() : canonicalDir + path.sep, process.platform === 'win32' ? realFile : realDir]
  ]) check('canonical path preserves ' + name, () => assert.equal(journal.safePath(value), expected));
  check('one native canonicalization after checking every ancestor', () => {
    const originalRealpath = fs.realpathSync.native, visits = new Set(); let canonicalizations = 0;
    fs.realpathSync.native = function (...args) { canonicalizations++; return originalRealpath.apply(this, args); };
    fs.lstatSync = function (value, ...args) { visits.add(path.resolve(String(value))); return originalLstat.call(this, value, ...args); };
    try { assert.equal(journal.safePath(canonicalFile), realFile); } finally { fs.realpathSync.native = originalRealpath; fs.lstatSync = originalLstat; }
    let prefix = path.parse(canonicalFile).root;
    for (const part of canonicalFile.slice(prefix.length).split(path.sep).filter(Boolean)) { prefix = path.join(prefix, part); assert(visits.has(prefix), 'Every existing ancestor must still be checked'); }
    assert.equal(canonicalizations, 1, 'Avoid opening every ancestor again for native canonicalization');
  });
  check('existing ancestors use one metadata lookup without existence probes', () => {
    const originalExists = fs.existsSync, visits = new Map(); let probes = 0;
    fs.existsSync = function (...args) { probes++; return originalExists.apply(this, args); };
    fs.lstatSync = function (value, ...args) { const key = path.resolve(String(value)); visits.set(key, (visits.get(key) || 0) + 1); return originalLstat.call(this, value, ...args); };
    try { assert.equal(journal.safePath(canonicalFile), realFile); } finally { fs.existsSync = originalExists; fs.lstatSync = originalLstat; }
    assert.equal(probes, 0, 'A metadata result supplies both existence and link status');
    let prefix = path.parse(canonicalFile).root;
    for (const part of canonicalFile.slice(prefix.length).split(path.sep).filter(Boolean)) { prefix = path.join(prefix, part); assert.equal(visits.get(prefix), 1); }
  });
  check('metadata errors fail closed instead of becoming missing paths', () => {
    fs.lstatSync = function (value, ...args) { if (path.resolve(String(value)) === canonicalFile) throw Object.assign(Error('denied metadata'), { code: 'EACCES' }); return originalLstat.call(this, value, ...args); };
    try { assert.throws(() => journal.safePath(canonicalFile), { code: 'EACCES' }); } finally { fs.lstatSync = originalLstat; }
  });
  check('dangling file link metadata is rejected even when existence is false', () => {
    const link = path.join(canonicalDir, 'dangling-link.sqlite'), originalExists = fs.existsSync;
    // File symlink creation needs unavailable Windows privileges. Inject the
    // exact dangling-link metadata; real directory junctions are checked below.
    fs.existsSync = function (value, ...args) { return path.resolve(String(value)) === link ? false : originalExists.call(this, value, ...args); };
    fs.lstatSync = function (value, ...args) { return path.resolve(String(value)) === link ? { isSymbolicLink: () => true } : originalLstat.call(this, value, ...args); };
    try { assert.throws(() => journal.safePath(link), { code: 'DATABASE_MAINTENANCE_RECOVERY_REQUIRED' }); }
    finally { fs.existsSync = originalExists; fs.lstatSync = originalLstat; }
  });
  check('dangling directory junction is rejected', () => {
    const target = path.join(root, 'deleted-junction-target'), link = path.join(root, 'dangling-junction');
    fs.mkdirSync(target); fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); fs.rmdirSync(target);
    assert.throws(() => journal.safePath(path.join(link, 'new.sqlite')), { code: 'DATABASE_MAINTENANCE_RECOVERY_REQUIRED' });
  });
  check('path below an existing file preserves the existing missing suffix rule', () => {
    assert.equal(journal.safePath(path.join(canonicalFile, 'missing.sqlite')), path.join(realFile, 'missing.sqlite'));
  });
  check('write admission reads the primary and journal paths once per call', () => {
    const file = fixture('write-single-read'); journal.recordPresence(file); const journalFile = journal.journalPath(file);
    const visits = new Map(); fs.lstatSync = function (value, ...args) { const key = path.resolve(String(value)); visits.set(key, (visits.get(key) || 0) + 1); return originalLstat.call(this, value, ...args); };
    try { journal.assertBusinessWritesAllowed(file); } finally { fs.lstatSync = originalLstat; }
    assert.equal(visits.get(file), 1); assert.equal(visits.get(journalFile), 1);
  });
  check('write admission sees the next pending update without cached evidence', () => {
    const file = fixture('write-new-pending'); journal.assertBusinessWritesAllowed(file); const record = operation(file, 'update');
    assert.throws(() => journal.assertBusinessWritesAllowed(file), { code: 'UPDATE_COMMIT_REQUIRED' });
    journal.transition(file, record.id, 'restored'); journal.assertBusinessWritesAllowed(file);
  });
  check('write admission still blocks a restored journal with a truncated primary', () => {
    const file = fixture('write-truncated'), record = operation(file, 'update'); journal.transition(file, record.id, 'restored');
    fs.writeFileSync(file, Buffer.alloc(0)); assert.throws(() => journal.assertBusinessWritesAllowed(file), { code: 'DATABASE_MAINTENANCE_RECOVERY_REQUIRED' });
  });
  console.log('MAINTENANCE_READ_PATH_PASS ' + checks.length + ' ' + root);
} finally {
  fs.lstatSync = originalLstat;
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ checks, sourcePath, engine: process.argv.includes('--native') ? 'native' : 'builtin', passed: checks.length === 32 }, null, 2));
}
