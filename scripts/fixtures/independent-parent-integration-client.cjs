'use strict';
const assert = require('node:assert/strict');

function invokePage(page, name, value) {
  const pending = page.evaluate(async ({ name, value }) => {
    try { return { ok: true, value: await window.desktopAPI[name](value) }; }
    catch (error) { return { ok: false, code: error.code, message: error.message, outcome: error.outcome }; }
  }, { name, value });
  // A separate interleaved assertion can fail before this invocation is awaited.
  // Observe transport rejection immediately, but return the original promise so
  // an eventual await still throws the original page/window failure.
  pending.catch(() => {});
  return pending;
}

async function successfulPage(page, name, value) {
  const result = await invokePage(page, name, value);
  assert(result.ok, name + ': ' + JSON.stringify(result));
  return result.value;
}

async function loginPage(page, username = 'admin', password = 'admin123') {
  const loggedIn = await successfulPage(page, 'login', { username, password });
  const session = await successfulPage(page, 'getSession');
  assert.equal(session.authenticated, true, 'Explicit login must establish a main-process session.');
  assert.equal(session.user?.username, username, 'The window must authenticate as the requested fixture user.');
  await successfulPage(page, 'bootstrapDatabase');
  return loggedIn;
}

async function assertPageRequiresLogin(page) {
  const session = await successfulPage(page, 'getSession');
  assert.equal(session.authenticated, false, 'Ledger replacement must expire the old window session.');
  const query = await invokePage(page, 'queryDatabaseList', { module: 'customerManage', page: 1, pageSize: 100 });
  assert.equal(query.ok, false, 'An expired session must not read business rows.');
  assert.match(query.code || query.message || '', /\bAUTH_REQUIRED\b/);
  return { session, query };
}

async function withCleanup(run, cleanup) {
  let result, primary;
  try { result = await run(); }
  catch (error) { primary = error; }
  try { await cleanup(); }
  catch (error) {
    if (!primary) throw error;
    primary.cleanupError = error;
  }
  if (primary) throw primary;
  return result;
}

module.exports = { invokePage, successfulPage, loginPage, assertPageRequiresLogin, withCleanup };
