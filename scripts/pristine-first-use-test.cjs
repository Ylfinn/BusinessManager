'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require('./test-paths');
const { _electron: electron } = require('../vendor/test-runner/node_modules/playwright');
const executablePath = require('../vendor/test-runner/node_modules/electron');
const cwd = path.resolve(__dirname, '..');
const root = uniqueTestDir('test-pristine-first-use');
const profile = uniqueTestDir('test-pristine-first-use-chrome');
const screenshots = process.env.BUSINESS_MANAGER_FIRST_USE_SCREENSHOT_DIR || '';
const credentials = { username: 'first-use-admin', password: 'FirstUseTest123', securityQuestion: '您最难忘的一位老师姓名？', securityAnswer: '隔离测试答案' };
const businessKeys = ['customers', 'salesReps', 'goodsCategories', 'goods', 'orders', 'returns', 'sampleRecords', 'inventoryMoves', 'financialAdjustments', 'goodsPriceHistory', 'stockHistory', 'devices'];
const demoNames = /Grace Beauty|Grace Hair|Natural Wave|Purple Lace|Front Desk Pad|李多鱼/;
const diagnostics = {};
let application, failure;
async function launch() {
  application = await electron.launch({ executablePath, cwd,
    args: ['--disable-gpu', `--user-data-dir=${profile}`, cwd],
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_DISABLE_GPU: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0' }
  });
  const page = await application.firstWindow();
  page.setDefaultTimeout(20000);
  await page.locator('#loginForm').waitFor({ state: 'visible' });
  return page;
}
async function login(page) {
  await page.locator('#loginUsername').fill(credentials.username);
  await page.locator('#loginPassword').fill(credentials.password);
  await page.locator('#loginForm button[type="submit"]').click();
  await page.locator('#onboardingOverlay').waitFor({ state: 'visible' });
}
async function formalState(page, label) {
  const result = await page.evaluate(async () => {
    const data = await window.desktopAPI.bootstrapDatabase();
    const lists = {};
    for (const module of ['customerManage', 'goodsMaintain', 'orderMoney']) {
      lists[module] = await window.desktopAPI.queryDatabaseList({ module, page: 1, pageSize: 20 });
    }
    return { data, lists };
  });
  for (const key of businessKeys) {
    assert.equal(result.data.counts?.[key] ?? result.data[key]?.length ?? 0, 0, `${label}: ${key} must be empty`);
  }
  for (const [module, list] of Object.entries(result.lists)) assert.equal(list.total, 0, `${label}: ${module} must query zero authoritative rows`);
  assert.equal(demoNames.test(JSON.stringify(result)), false, `${label}: demonstration identities must not reach formal bootstrap or lists`);
  assert.equal(result.data.users[0].nickname, '管理员');
  return result.data;
}
async function screenshot(page, name) {
  if (!screenshots) return;
  fs.mkdirSync(screenshots, { recursive: true });
  await page.screenshot({ path: path.join(screenshots, name), fullPage: true });
}
(async () => {
  try {
    let page = await launch();
    assert.equal((await page.evaluate(() => window.desktopAPI.getAuthBootstrap())).setupRequired, true, 'A real first launch must require administrator setup');
    await page.evaluate(async payload => { await window.desktopAPI.setupInitialAdmin(payload); }, credentials);
    await page.reload();
    await login(page);
    const before = await formalState(page, 'first authenticated launch');
    assert.equal(before.configs.find(row => row.code === 'company_name').value, '');
    await screenshot(page, 'first-use-empty-ledger.png');
    await page.evaluate(() => enterOnboardingSandbox({ experienceOnly: true, scenario: 'advanced-commission' }));
    await page.locator('#onboardingSandboxChrome').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => state.data.customers.length > 0 && state.data.goods.length > 0), true, 'The test must actually expose sample customers and goods in the isolated exercise');
    await formalState(page, 'while the isolated exercise contains samples');
    await page.evaluate(() => exitOnboardingSandbox());
    await page.locator('#onboardingOverlay').waitFor({ state: 'visible' });
    await formalState(page, 'after leaving the isolated exercise');
    assert.equal(await page.evaluate(() => state.onboardingSandbox === null && state.data.customers.length === 0 && state.data.goods.length === 0), true, 'Exercise data must also disappear from the renderer');
    await page.locator('[data-onboarding-mode="new"]').click();
    await page.waitForFunction(() => document.querySelector('#onboardingCompanyForm') || document.querySelector('#appDialogBackdrop:not(.hidden)'));
    if (await page.locator('#appDialogBackdrop:not(.hidden)').isVisible().catch(() => false)) await page.locator('#appDialogOk').click();
    await page.locator('#onboardingCompanyForm').waitFor({ state: 'visible' });
    const selected = await formalState(page, 'after selecting new data');
    assert.equal(selected.onboarding.startMode, 'new');
    await screenshot(page, 'first-use-new-selected.png');
    await closeTestApplication(application);
    application = null;
    page = await launch();
    await login(page);
    const restarted = await formalState(page, 'after a real application restart');
    assert.equal(restarted.onboarding.startMode, 'new');
    await screenshot(page, 'first-use-restarted-empty-ledger.png');
  } catch (error) { failure = error; throw error; }
  finally {
    await finalizeTestResources({ error: failure, diagnostics,
      close: [() => application ? closeTestApplication(application) : undefined],
      cleanup: () => { removeDir(root); removeDir(profile); }
    });
  }
  console.log('PRISTINE_FIRST_USE_PASS');
})().catch(error => { console.error(error.stack, '\nEvidence:', root, profile); process.exitCode = 1; });
