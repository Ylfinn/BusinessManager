'use strict';
// Only historical replacement fixtures use this complete SQL backup read.
// Normal application startup and mutations continue to use bounded state.
async function completeFixtureState(application, page, expectedRoot, expectedPrefix) {
  const before = await page.evaluate(() => window.desktopAPI.getSession());
  if (!before?.authenticated) throw new Error('Fixture replacement requires an authenticated test user');
  const data = await application.evaluate(async ({ app }, options) => {
    const require = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const fs = require('node:fs'), path = require('node:path');
    const root = fs.realpathSync(path.resolve(options.expectedRoot));
    const actual = fs.realpathSync(path.resolve(process.env.BUSINESS_MANAGER_USER_DATA || ''));
    const prefix = options.expectedPrefix;
    if (process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES !== '1' || actual !== root
        || typeof prefix !== 'string' || !/^(?:\.test-user-data-|business-manager-)/.test(prefix)
        || ![path.basename(root), path.basename(path.dirname(root))].some(name => name.startsWith(prefix))) {
      throw new Error('A dedicated small UI-test database is required');
    }
    const store = require(path.join(app.getAppPath(), 'src/store/desktop-store.js'));
    const runtime = await store.queryRuntimeState();
    for (const key of ['orders', 'customers', 'goods']) {
      if (!Number.isSafeInteger(runtime.__counts?.[key]) || runtime.__counts[key] > 500) {
        throw new Error('UI-test fixture unexpectedly exceeds its small data bound');
      }
    }
    const backup = await store.queryBusinessBackupSnapshot();
    const value = backup?.snapshot?.data;
    if (!value || ['orders', 'customers', 'goods'].some(key => !Array.isArray(value[key]) || value[key].length > 500)) {
      throw new Error('Complete small SQL fixture snapshot unavailable');
    }
    return value;
  }, { expectedRoot, expectedPrefix });
  const after = await page.evaluate(() => window.desktopAPI.getSession());
  if (!after?.authenticated || after.user?.username !== before.user?.username
      || !Number.isSafeInteger(after.revision) || after.revision !== before.revision) {
    throw new Error('Test session or revision changed while preparing the complete fixture');
  }
  return { ...data, __revision: after.revision };
}
module.exports = { completeFixtureState };
