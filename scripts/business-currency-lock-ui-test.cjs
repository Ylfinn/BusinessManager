'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const source = require('./release-source-snapshot'), { withTimeout } = require('./test-paths');
const repository = path.resolve(__dirname, '..');
const ui = require('./fixtures/scale-electron-ui.cjs');
let fixture, pool, application, page, bodyError;
const report = { kind: 'real-main-business-currency-lock', startedAt: new Date().toISOString(), checks: [],
  qualification: 'Small isolated actual Main/Electron/native SQLite, real config UI and authenticated IPC. No scale, eight-hour or release acceptance.', sourceBefore: source.captureSource(repository) };
const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
const save = () => fs.writeFileSync(path.join(fixture.root, 'currency-ui-result.json'), JSON.stringify(report, null, 2) + '\n');
function read(sql) { const db = new DatabaseSync(fixture.file, { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } }
async function mutate(action, payload) {
  return page.evaluate(async ({ action, payload }) => {
    const state = await window.desktopAPI.getAppState();
    return window.desktopAPI.mutateDatabase({ action, payload, meta: { baseRevision: state.__revision } });
  }, { action, payload });
}
async function openCurrency() {
  await ui.navigate(page, 'configManage');
  const row = page.locator('#tableBody tr').filter({ has: page.getByText('货币代码', { exact: true }) });
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#modalBody .currency-config-control').waitFor({ state: 'visible' });
}
(async () => {
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-currency-main-'));
    fixture = { root, file: path.join(root, 'business-manager.sqlite') };
    Object.assign(process.env, { BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_USER_DATA: root,
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0' });
    const preparation = require('./fixtures/scale-native-ledger.cjs'); pool = preparation.newPool(root); await pool.start();
    const { call, action: act, commission } = preparation.calls(pool);
    report.root = fixture.root;
    const runtime = await call('queryRuntimeState'), hashPassword = require('../src/shared/mobile-order').hashPassword;
    await call('setupInitialAdminSecurityInDatabase', [{ user: { ...runtime.users[0], username: 'currency-admin', password: hashPassword('CurrencyFixture123!'), mustChangePassword: false },
      settings: { ...runtime.settings, initialAdminSetupRequired: false }, securityQuestion: 'Isolated currency fixture?', securityAnswerHash: hashPassword('fixture-only'),
      recoveryCodeHash: hashPassword('fixture-only-recovery'), audit: { actor: 'admin', action: 'initial-admin-setup', entityType: 'users', entityId: 1, summary: 'Currency lock fixture' } }]);
    await act('desktop-onboarding-start', { mode: 'new' });
    const config = runtime.configs.find(row => row.code === 'currency_code');
    await act('desktop-system-record-save', { ...config, entity: 'configs', value: 'USD' });
    const company = runtime.configs.find(row => row.code === 'company_name');
    await act('desktop-system-record-save', { ...company, entity: 'configs', value: 'Currency UI Company' });
    const draft = await commission('desktop-commission-preset-apply', { mode: 'disabled' });
    await commission('desktop-commission-setup-confirm', { versionId: draft.versionId, confirmed: true });
    await act('desktop-onboarding-progress', { stepId: 'company', status: 'completed' });
    await act('desktop-onboarding-complete', { teachingSkipped: true });
    const category = await act('desktop-goods-category-save', { name: 'Currency UI' });
    await act('desktop-sales-rep-save', { name: 'Currency UI Rep', baseSalary: '0', commissionRate: 0 });
    await act('desktop-customer-save', { name: 'Currency UI Buyer', salesRep: 'Currency UI Rep' });
    const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Currency UI Item', size: '8', color: 'NATURE', originalPrice: '12.34', stock: 100 });
    await act('desktop-sales-rep-save', { name: 'Outside Rep', baseSalary: '0', commissionRate: 0 });
    const duplicate = await act('desktop-customer-save', { name: 'Scoped Duplicate', salesRep: 'Currency UI Rep' });
    await pool.close(); pool = null;
    const legacy = new DatabaseSync(fixture.file);
    try {
      const original = legacy.prepare('SELECT * FROM customer WHERE id=?').get(duplicate.id);
      const duplicateId = legacy.prepare('SELECT MAX(id) AS id FROM customer').get().id + 1;
      const row = { ...original, id: duplicateId, name: 'scoped duplicate', sales_rep: 'Outside Rep', sales_rep_key: 'outside rep',
        payload_json: JSON.stringify({ ...JSON.parse(original.payload_json), id: duplicateId, name: 'scoped duplicate', salesRep: 'Outside Rep' }) };
      const columns = Object.keys(row);
      legacy.prepare('INSERT INTO customer(' + columns.join(',') + ') VALUES(' + columns.map(column => '$' + column).join(',') + ')').run(row);
      assert.deepEqual(legacy.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { legacy.close(); }
    const appRoot = path.join(fixture.root, 'app'); fs.mkdirSync(appRoot);
    const pkg = require('../package.json'); fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, main: 'bootstrap.cjs' }));
    for (const name of ['src', 'vendor', 'database', 'build']) fs.symlinkSync(path.join(repository, name), path.join(appRoot, name), 'junction');
    fs.writeFileSync(path.join(appRoot, 'bootstrap.cjs'), 'require(' + JSON.stringify(path.join(repository, 'src/main.js')) + ');\n');
    const release = path.join(fixture.root, 'release.json'); fs.writeFileSync(release, JSON.stringify({ cloud: { required: false, apiBaseUrl: '', dashboardEnabled: false }, updates: { enabled: false } }));
    const env = { ...process.env, BUSINESS_MANAGER_USER_DATA: fixture.root, BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0',
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
      BUSINESS_MANAGER_RELEASE_CONFIG: release, APPDATA: path.join(fixture.root, 'roaming'), LOCALAPPDATA: path.join(fixture.root, 'local') };
    delete env.ELECTRON_RUN_AS_NODE;
    save();
    application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), args: ['--disable-gpu', '--user-data-dir=' + path.join(fixture.root, 'chrome'), appRoot], cwd: repository, env, timeout: 30000 });
    page = await application.firstWindow(); page.setDefaultTimeout(15000);
    report.pageErrors = []; page.on('pageerror', error => report.pageErrors.push(error.message));
    await page.locator('#loginUsername').fill('currency-admin'); await page.locator('#loginPassword').fill('CurrencyFixture123!');
    await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached', timeout: 15000 });
    await openCurrency();
    const selector = page.locator('#modalBody .currency-config-select .smart-select-trigger');
    assert.equal(await selector.isDisabled(), false);
    assert((await page.locator('#modalBody .currency-config-control').innerText()).includes('第一笔正式业务'));
    report.checks.push('The actual initialized config screen permits currency correction');
    await page.screenshot({ path: path.join(fixture.root, 'currency-unlocked.png') }); await ui.closeModal(page);
    const created = await mutate('desktop-order-create', { customer: 'Currency UI Buyer', items: [{ goodsId: goods.id, quantity: 1 }] });
    assert(created.result.orderNo || created.result.order?.orderNo);
    const orders = read('SELECT order_amount,financial_effective FROM sales_order');
    assert.equal(orders.length, 1); assert.equal(orders[0].order_amount, 1234); assert.equal(orders[0].financial_effective, 0);
    report.checks.push('Authenticated Main creates one unpaid USD 12.34 order');
    await openCurrency(); assert.equal(await selector.isDisabled(), true);
    assert((await page.locator('#modalBody .currency-config-control').innerText()).includes('已锁定'));
    report.checks.push('The config dialog immediately disables currency after the first real order');
    await page.screenshot({ path: path.join(fixture.root, 'currency-locked.png') }); await ui.closeModal(page);
    const savedConfig = JSON.parse(read("SELECT payload_json FROM system_config WHERE code='currency_code'")[0].payload_json);
    const before = read('SELECT * FROM sales_order');
    await assert.rejects(mutate('desktop-system-record-save', { ...savedConfig, entity: 'configs', value: 'CNY' }), /经营币种已锁定/);
    assert.deepEqual(read('SELECT * FROM sales_order'), before); assert.equal(read("SELECT value FROM system_config WHERE code='currency_code'")[0].value, 'USD');
    report.checks.push('Forged authenticated IPC cannot relabel the order or company currency');
    const role = await mutate('desktop-role-save', { name: 'Delete scoped reader', code: 'delete_scoped_reader', scope: '指定销售代表',
      dataScopeSalesReps: ['Currency UI Rep'], permissions: ['customerManage'] });
    await mutate('desktop-user-save', { nickname: 'Delete scoped reader', username: 'delete-reader', password: 'DeleteScopeFixture123!', roleId: role.result.id, status: '启用' });
    await page.locator('#userAccountMenuTrigger').click(); await page.locator('#logoutBtn').click(); await page.locator('#loginOverlay').waitFor({ state: 'visible' });
    await page.locator('#loginUsername').fill('delete-reader'); await page.locator('#loginPassword').fill('DeleteScopeFixture123!');
    await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
    const beforeDelete = read('SELECT * FROM customer ORDER BY id');
    await assert.rejects(mutate('desktop-customer-delete', { id: duplicate.id, actorId: 1, actor: 'admin', scopeSalesReps: ['Currency UI Rep', 'Outside Rep'] }), /销售代表数据范围/);
    assert.deepEqual(read('SELECT * FROM customer ORDER BY id'), beforeDelete);
    report.checks.push('Actual scoped login cannot delete an outside same-name customer using an ID-only forged mutation');
    await assert.rejects(page.evaluate(id => window.desktopAPI.queryDatabaseDeleteBlock({ target: 'customers', id, scopeSalesReps: ['Currency UI Rep', 'Outside Rep'] }), duplicate.id), /销售代表数据范围/);
    assert.deepEqual(read('SELECT * FROM customer ORDER BY id'), beforeDelete);
    report.checks.push('Actual trusted deletion preflight rejects forged scope and preserves every customer row');
    assert.deepEqual(report.pageErrors, []); report.assertionsCompleted = true;
  } catch (error) { bodyError = error; report.error = { message: error.message, stack: error.stack }; if (page) await page.screenshot({ path: path.join(fixture.root, 'currency-failure.png') }).catch(() => {}); }
  finally {
    await pool?.close().catch(error => { report.preparationCloseError = error.stack; });
    try { if (application) { await withTimeout(application.close(), 30000); report.closed = true; } }
    catch (error) { report.closeError = error.stack; application?.process()?.kill(); }
    report.sourceAfter = source.captureSource(repository); report.sourceStable = report.sourceBefore.sha256 === report.sourceAfter.sha256;
    report.completedAt = new Date().toISOString(); report.passed = report.assertionsCompleted === true && !bodyError && report.closed && !report.closeError && report.sourceStable;
    if (fixture) save(); console.log(JSON.stringify({ root: fixture?.root, passed: report.passed, checks: report.checks.length, error: report.error?.message, closeError: report.closeError })); if (!report.passed) process.exitCode = 1;
  }
})();
