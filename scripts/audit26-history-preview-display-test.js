'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const selected = process.argv.find(arg => arg.startsWith('--case='))?.slice(7);
if (!selected) {
  for (const code of ['NGN', 'XOF']) {
    const child = spawnSync(process.execPath, [__filename, `--case=${code}`], { env: process.env, stdio: 'inherit', windowsHide: true });
    if (child.status !== 0) process.exit(child.status ?? 1);
  }
  process.exit(0);
}
const cases = {
  NGN: { current: 'XOF', opening: 3000, minor: 300000, reasonAmount: '3000.00', display: '3,000' },
  XOF: { current: 'NGN', opening: 1234, minor: 1234, reasonAmount: '1234', display: '1,234' }
};
const expected = cases[selected]; assert(expected);
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { checksum } = require('../src/store/business-backup');
let app, fixture, customerId;
const evidence = { historicalCurrency: selected, currentCurrency: expected.current, expected };
function sign(snapshot) {
  for (const module of Object.values(snapshot.modules)) {
    module.counts = Object.fromEntries(Object.entries(module.tables).map(([name, rows]) => [name, rows.length]));
    module.checksum = checksum(module.tables);
  }
  const { checksum: previous, ...content } = snapshot; snapshot.checksum = checksum(content);
}
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({
    currency: selected, completeOnboarding: true, beforeMigration: async store => {
      const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
      await action('desktop-sales-rep-save', { name: 'Historical preview rep', baseSalary: 0, commissionRate: 0 });
      customerId = (await action('desktop-customer-save', { name: 'Historical preview buyer', salesRep: 'Historical preview rep', returnBalance: 0, commissionBalance: 0 })).id;
      // Provision a documented synthetic V1 opening through the full-backup
      // adapter; SQL, payload, presentation and all checksums agree.
      const backup = await store.queryBusinessBackupSnapshot();
      const customer = backup.snapshot.modules.business.tables.customer.find(row => row.id === customerId);
      customer.return_balance = expected.opening;
      customer.payload_json = JSON.stringify({ ...JSON.parse(customer.payload_json), returnBalance: expected.opening });
      backup.snapshot.data.customers.find(row => row.id === customerId).returnBalance = expected.opening;
      sign(backup.snapshot);
      await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
      return { currencyResolutions: { [`customer:${customerId}`]: selected } };
    }
  });
  const config = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
  if (config.value !== expected.current) {
    await assert.rejects(fixture.store.mutateActionInDatabase('desktop-system-record-save', { ...config, entity: 'configs', value: expected.current, actor: 'admin', actorId: 1 }), { code: 'BUSINESS_CURRENCY_LOCKED' });
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(fixture.file, expected.current);
  }
  const releaseConfig = path.join(fixture.root, 'preview-release.json');
  fs.writeFileSync(releaseConfig, JSON.stringify({ cloud: { required: false, apiBaseUrl: '' }, updates: { enabled: false } }));
  const project = path.resolve(__dirname, '..');
  app = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: project,
    args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs')], env: { ...process.env,
      FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: fixture.root, BUSINESS_MANAGER_USER_DATA: fixture.root,
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_V2_RUNTIME_TEST: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '1',
      BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: releaseConfig } });
  const page = await app.firstWindow(); page.setDefaultTimeout(20000);
  const pageErrors = []; page.on('pageerror', error => pageErrors.push(error.message));
  await page.locator('#loginUsername').fill('admin'); await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => currencyCode()), expected.current);
  const incompatible = await page.evaluate(async ({ customerId, code }) => {
    const b = await nativeDesktopAPI.bootstrapDatabase();
    return (await nativeDesktopAPI.mutateDatabase({ action: 'desktop-history-repair-preview',
      payload: { issueKey: `return-currency:${customerId}`, openingCurrencyCode: code },
      meta: { baseRevision: b.__revision, moneyProtocolVersion: 2 } })).result;
  }, { customerId, code: expected.current });
  assert.equal(incompatible.canApply, false, 'A migrated opening cannot be relabelled with the current company currency');
  assert.match(incompatible.reason, /迁移确认/);
  await page.evaluate(async () => { const bootstrap = await desktopAPI.bootstrapDatabase(); state.data.__revision = bootstrap.__revision; });
  await page.evaluate(() => openHistoryRepairWorkbench());
  const selector = `[data-repair-preview="return-currency:${customerId}"]`;
  await page.locator(selector).waitFor();
  await page.evaluate(({ selector, code }) => {
    const select = document.querySelector(selector).__returnOpeningCurrency;
    select.value = code; select.dispatchEvent(new Event('change', { bubbles: true }));
  }, { selector, code: selected });
  await page.locator(selector).click(); await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();
  await page.locator('#appDialogMessage').waitFor({ state: 'visible' });
  await page.waitForFunction(() => Boolean(document.querySelector('#appDialogMessage')?.innerText.trim()) && !document.querySelector('#appDialogOk')?.disabled);
  evidence.dialog = await page.locator('#appDialogBackdrop').innerText();
  evidence.screenshot = path.join(fixture.root, 'historical-preview.png');
  await page.screenshot({ path: evidence.screenshot });
  assert(evidence.dialog.includes(`期初退货余额 ${expected.reasonAmount} 确认为 ${selected}`), 'The explanation must use major units of the historical currency');
  assert(evidence.dialog.includes(`退款余额：${expected.display} → ${expected.display}`), 'Before/after must use the proposal currency, independent of the current company currency');
  assert.deepEqual(pageErrors, []);
  // Cancel: neither the preview nor the currency switch may apply the repair.
  await page.locator('#appDialogCancel').click();
  await page.locator('[data-repair-history]').click();
  await page.locator('[data-repair-record]').first().click();
  await page.waitForFunction(()=>document.querySelector('[data-repair-evidence] pre')?.textContent.includes('原金额单位：货币最小单位'));
  assert.match(await page.locator('[data-repair-evidence] pre').innerText(),/以下保留原文，不按当前公司币种换算/);
  await page.screenshot({path:path.join(fixture.root,'historical-original-record.png')});
  await app.close(); app = null;
  const customer = fixture.readTable('customer').find(row => row.id === customerId);
  assert.equal(customer.return_balance, expected.minor);
  assert(!fixture.readTable('historical_repair').some(row => row.status === 'applied'));
  evidence.passed = true;
  console.log('AUDIT26_HISTORY_PREVIEW_DISPLAY_PASS ' + selected);
})().catch(error => { evidence.passed = false; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(async () => {
    await app?.close().catch(() => {});
    if (fixture) { fs.writeFileSync(path.join(fixture.root, 'history-preview-display-result.json'), JSON.stringify(evidence, null, 2)); console.log('Evidence: ' + fixture.root); }
  });
