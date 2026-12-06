// Run with the installed candidate's Electron in Node mode. Tests packaged
// shared write-entry fencing only; renderer role authorization is separate.
'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const Module = require('node:module'), crypto = require('node:crypto');
const [application, data, output] = process.argv.slice(2);
if (![application, data, output].every(x => x && path.isAbsolute(x))) throw Error('Absolute isolated fixture paths are required.');
const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(data));
const first = relative.split(path.sep)[0];
if (relative.startsWith('..') || path.isAbsolute(relative) || !first.startsWith('business-manager-money-install-')) {
  throw Error('Only isolated installation data is allowed.');
}
const root = path.join(fs.realpathSync(os.tmpdir()), first);
for (const name of [application, path.dirname(output)]) {
  const owned = path.relative(root, fs.realpathSync(name));
  if (owned.startsWith('..') || path.isAbsolute(owned)) throw Error('Probe paths must share the same isolated installation.');
}
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: data, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0',
  BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_UPDATE_PENDING: '1' });
delete process.env.BUSINESS_MANAGER_RELEASE_CONFIG;
// The actual installed executable already supplies this immutable property.
// Verify it instead of trying to override Electron's read-only resourcesPath.
if (!process.resourcesPath || path.relative(fs.realpathSync(process.resourcesPath), fs.realpathSync(path.join(application, 'resources'))) !== '') {
  throw Error('Probe must run with the installed candidate executable.');
}
const original = Module._load;
Module._load = function (name, ...args) {
  return name === 'electron' ? { app: { getPath: () => data, isPackaged: true } } : original.call(this, name, ...args);
};
const store = require(path.join(application, 'resources/app.asar/src/store.js'));
const hash = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(data, 'business-manager.sqlite'))).digest('hex');
(async () => {
  const before = hash(), results = [];
  const writes = Object.entries(store).filter(([name, value]) => typeof value === 'function'
    && (/^mutate/.test(name) || ['saveState', 'importStateAndAiSnapshot'].includes(name)));
  for (const [name, fn] of writes) {
    try { await fn({}, {}); results.push({ name, rejected: false }); }
    catch (error) { results.push({ name, rejected: error.code === 'UPDATE_COMMIT_REQUIRED', code: error.code, error: error.message }); }
  }
  const after = hash(), passed = results.length >= 12 && results.every(x => x.rejected) && before === after;
  fs.writeFileSync(output, JSON.stringify({ passed, application, fixtureBypass: false, moneyBypass: false,
    scope: 'packaged shared write-entry fence; not renderer role authorization', beforeHash: before, afterHash: after, results }, null, 2));
  console.log('PACKAGED_FENCE_' + (passed ? 'PASS' : 'FAIL') + ' ' + results.length);
  if (!passed) process.exitCode = 1;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
