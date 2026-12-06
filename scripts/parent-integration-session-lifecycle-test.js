'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { invokePage, successfulPage, loginPage, assertPageRequiresLogin, withCleanup } = require('./fixtures/independent-parent-integration-client.cjs');

// Portable regression for the test client's lifecycle; the parent integration
// suite separately exercises these calls through actual authenticated Electron
// IPC and a real SQLite replacement transaction.
function fixture() {
  const sessions = new Map(), pages = [];
  const users = { admin: { username: 'admin', password: 'admin123' }, operator: { username: 'operator', password: 'operator123' } };
  const denied = () => Object.assign(new Error('AUTH_REQUIRED: Please log in.'), { code: 'AUTH_REQUIRED' });
  function page() {
    const key = Symbol('window'), calls = [], authentication = [];
    const current = () => { const user = sessions.get(key); if (!user) throw denied(); return user; };
    const api = {
      login(value) {
        calls.push('login');
        const user = users[value.username];
        if (!user || value.password !== user.password) throw denied();
        sessions.set(key, user); authentication.push(user.username);
        return { authenticated: true, user: { username: user.username } };
      },
      getSession() { calls.push('session'); const user = sessions.get(key); return user ? { authenticated: true, user: { username: user.username } } : { authenticated: false }; },
      bootstrapDatabase() { calls.push('bootstrap'); current(); return { __revision: 7 }; },
      queryDatabaseList() { calls.push('query'); const user = current(); return { rows: user.username === 'operator' ? [{ name: 'Allowed Buyer' }] : [{ name: 'Allowed Buyer' }, { name: 'Other Buyer' }] }; },
      mutateDatabase() { calls.push('mutate'); if (current().username !== 'admin') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' }); return { saved: true }; },
      logout() { calls.push('logout'); sessions.delete(key); return { authenticated: false }; },
      committedFailure() { throw Object.assign(new Error('RESTORE_COMMITTED_RELOAD_REQUIRED'), { code: 'RESTORE_COMMITTED_RELOAD_REQUIRED', outcome: 'committed' }); }
    };
    const target = { calls, authentication, evaluate: async (callback, value) => vm.runInNewContext('(' + callback.toString() + ')', { window: { desktopAPI: api } })(value) };
    pages.push(target); return target;
  }
  return { page, replaceLedger() { sessions.clear(); }, pages };
}

async function sessionExpiryAndScope() {
  const f = fixture(), administrator = f.page(), operator = f.page();
  await loginPage(administrator);
  await loginPage(operator, 'operator', 'operator123');
  await assert.rejects(() => assertPageRequiresLogin(operator), /Ledger replacement must expire/);
  assert.deepEqual((await successfulPage(operator, 'queryDatabaseList')).rows.map(row => row.name), ['Allowed Buyer']);
  f.replaceLedger();
  await assertPageRequiresLogin(administrator);
  await assertPageRequiresLogin(operator);
  assert.deepEqual(administrator.authentication, ['admin'], 'Expiry assertions must not silently relogin an administrator.');
  assert.deepEqual(operator.authentication, ['operator'], 'Expiry assertions must not silently relogin the restoring operator.');
  await loginPage(operator, 'operator', 'operator123');
  assert.deepEqual((await successfulPage(operator, 'queryDatabaseList')).rows.map(row => row.name), ['Allowed Buyer'], 'Scope remains restricted after explicit relogin.');
  await assert.rejects(() => successfulPage(administrator, 'mutateDatabase', {}), /AUTH_REQUIRED/, 'An expired administrator anchor cannot change permissions.');
  await loginPage(administrator);
  assert.equal((await successfulPage(administrator, 'mutateDatabase', {})).saved, true);
  assert.deepEqual(administrator.calls.slice(-4), ['login', 'session', 'bootstrap', 'mutate'], 'Admin preparation precedes the revocation mutation.');
  const committed = await invokePage(operator, 'committedFailure');
  assert.equal(committed.ok, false); assert.equal(committed.code, 'RESTORE_COMMITTED_RELOAD_REQUIRED'); assert.equal(committed.outcome, 'committed');
}

async function delayedTransportFailure() {
  const unhandled = [], listener = error => unhandled.push(error);
  process.on('unhandledRejection', listener);
  try {
    let reject;
    const original = new Promise((_, fail) => { reject = fail; });
    const pending = invokePage({ evaluate: () => original }, 'exportData', {});
    assert.equal(pending, original, 'Transport observation must return the original rejecting promise.');
    const closed = new Error('Target page, context or browser has been closed');
    reject(closed); await nextTurn();
    assert.equal(unhandled.length, 0, 'Cleanup-triggered page closure must not crash the runner before the original failure is saved.');
    await assert.rejects(pending, error => error === closed, 'Awaiting the invocation must still expose the original transport error.');
  } finally { process.off('unhandledRejection', listener); }
}

async function cleanupPreservesFailure() {
  const primary = new Error('Administrator session expired before revocation'), secondary = new Error('Permission restoration also failed');
  await assert.rejects(() => withCleanup(async () => { throw primary; }, async () => { throw secondary; }), error => error === primary && error.cleanupError === secondary);
  await assert.rejects(() => withCleanup(async () => 'passed', async () => { throw secondary; }), error => error === secondary, 'A standalone cleanup failure must still fail the check.');
  let cleaned = false;
  assert.equal(await withCleanup(async () => 42, async () => { cleaned = true; }), 42);
  assert.equal(cleaned, true);
}

(async () => {
  await sessionExpiryAndScope();
  await delayedTransportFailure();
  await cleanupPreservesFailure();
  console.log('PARENT_INTEGRATION_SESSION_LIFECYCLE_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
