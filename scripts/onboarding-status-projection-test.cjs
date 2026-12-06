'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm'), assert = require('node:assert/strict');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-onboarding-status-'));
const file = path.join(root, 'fixture.sqlite');
const source = fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8');
const start = source.indexOf('async function queryOnboardingState('), end = source.indexOf('\nfunction restoreOnboardingStateInDb(', start);
assert(start >= 0 && end > start);
let fullReads = 0, statusReads = 0, opens = 0, closes = 0, count = 0, failRead = false, unavailable = false;
const handles = [];
const readStatus = db => native.scalar(db, 'SELECT status FROM app_onboarding WHERE id = 1', {}, 'pending') || 'pending';
const context = vm.createContext({
  text: value => String(value ?? ''),
  openSqliteDatabase: async () => {
    if (unavailable) return null;
    const db = native.openNativeDatabase(file, { readonly: true });
    const close = db.close.bind(db); opens++; handles.push(db.native);
    db.close = () => { closes++; close(); };
    return { db };
  },
  dbScalar: (db, sql, params, fallback) => {
    statusReads++; assert.equal(sql, 'SELECT status FROM app_onboarding WHERE id = 1');
    if (failRead) throw Error('forced SQLite read failure');
    return native.scalar(db, sql, params, fallback);
  },
  // Existing full projection is deliberately distinct. The new status path
  // must never enter readiness/step loading; the default must still enter it.
  onboardingStateFromDb: db => {
    fullReads++;
    if (failRead) throw Error('forced SQLite read failure');
    return { status: readStatus(db), requiredReadiness: { ready: false }, steps: { company: 'draft' } };
  }
});
vm.runInContext(source.slice(start, end), context);
(async () => {
  let fixture;
  try {
    fixture = native.openNativeDatabase(file);
    fixture.run('CREATE TABLE app_onboarding(id INTEGER PRIMARY KEY,status TEXT);');
    for (const status of ['pending', 'in_progress', 'completed', null]) {
      fixture.run('DELETE FROM app_onboarding');
      if (status !== null) fixture.run('INSERT INTO app_onboarding(id,status) VALUES(1,?)', [status]);
      for (const options of [undefined, {}, null, { statusOnly: false }, { statusOnly: 'true' }, { statusOnly: true }]) {
        const before = { fullReads, statusReads, opens, closes };
        const result = await context.queryOnboardingState(options);
        assert.equal(result.status, status ?? 'pending', 'Every call observes the latest persisted gate');
        const narrow = options?.statusOnly === true;
        assert.equal(fullReads - before.fullReads, narrow ? 0 : 1);
        assert.equal(statusReads - before.statusReads, narrow ? 1 : 0);
        assert.equal('requiredReadiness' in result, !narrow);
        assert.equal('steps' in result, !narrow);
        assert.equal(opens - before.opens, 1); assert.equal(closes - before.closes, 1);
        assert.equal(handles.at(-1).open, false); count++;
      }
    }
    failRead = true;
    for (const options of [undefined, { statusOnly: true }]) {
      await assert.rejects(context.queryOnboardingState(options), /forced SQLite read failure/);
      assert.equal(opens, closes, 'Failed reads release the connection'); count++;
    }
    failRead = false; unavailable = true;
    await assert.rejects(context.queryOnboardingState({ statusOnly: true }), /SQLite store is unavailable/); count++;
    const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
    const match = main.match(/const onboarding = await performanceTrace\.measureAsync\('mutationOnboardingMs',[^;]+;/);
    assert(match, 'Actual main-process mutation gate exists');
    const calls = [];
    const gate = vm.createContext({ performanceTrace: { measureAsync: (_name, fn) => fn() }, queryOnboardingState: async options => { calls.push(options); return { status: 'completed' }; } });
    await vm.runInContext('(async () => {' + match[0] + ' return onboarding; })()', gate);
    assert.equal(calls.length, 1); assert.equal(calls[0]?.statusOnly, true); count++;
    console.log('ONBOARDING_STATUS_PROJECTION_PASS (' + count + ' gate, freshness and connection controls)');
  } finally { fixture?.close(); }
})().catch(error => { console.error(root, error.stack); process.exitCode = 1; });
