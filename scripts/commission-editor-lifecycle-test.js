const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const snapshot = path.resolve(__dirname, '..');
const os = require('os');
const { _electron: electron } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-commission-lifecycle-'));
const errors = [];
let desktop, page;
async function openModule(id) {
  await page.evaluate(id => setActive(id), id);
  await page.waitForFunction(id => state.activeModuleId === id, id);
}
async function screenshot(name) { await page.screenshot({ path: path.join(runRoot, name + '.png') }); }
(async () => {
  fs.writeFileSync(path.join(runRoot,'release-config.json'),JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false,feedUrl:'',metadataUrl:''}}));
  for (const dir of ['temp', 'roaming', 'local']) fs.mkdirSync(path.join(runRoot, dir), { recursive: true });
  desktop = await electron.launch({ executablePath, cwd: runRoot,
    args: ['--disable-gpu', '--disable-gpu-sandbox', '--disable-gpu-compositing', '--in-process-gpu', '--user-data-dir=' + path.join(runRoot, 'chrome'), path.join(snapshot, 'scripts/fix23-electron-entry.cjs')],
    env: { ...process.env, NODE_V8_COVERAGE: '', FRONTEND_AUDIT_SNAPSHOT: snapshot, FRONTEND_AUDIT_RUN_ROOT: runRoot,
      BUSINESS_MANAGER_USER_DATA: path.join(runRoot, 'data'), BUSINESS_MANAGER_DISABLE_GPU: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1',
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: process.argv.includes('--sqljs') ? '1' : '0',
      BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: path.join(runRoot, 'release-config.json'),
      BUSINESS_MANAGER_EXPORT_DIR: path.join(runRoot, 'downloads'), APPDATA: path.join(runRoot, 'roaming'), LOCALAPPDATA: path.join(runRoot, 'local'),
      TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp') }
  });
  page = await desktop.firstWindow(); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#loginUsername').fill('admin');
  await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  try {
    for (let pass = 0; pass < 2; pass++) {
      await page.evaluate(() => openCommissionRuleEditor());
      await page.locator('[data-tier-section]').waitFor({ state: 'attached' });
      await page.evaluate(() => {
        closeModal();
        openModal('Lifecycle regression', [], {});
        const input = document.createElement('input');
        input.dataset.key = 'commissionRate';
        dom.modalBody.appendChild(input);
        document.getElementById('modalSave').disabled = false;
      });
      await page.locator('[data-key="commissionRate"]').fill('5');
      await page.locator('[data-key="commissionRate"]').dispatchEvent('change');
      await page.waitForTimeout(350);
      assert.deepEqual(errors, [], 'Closed commission editor must not process another dialog input');
      assert.equal(await page.locator('#modalSave').isEnabled(), true, 'Old preview must not disable another dialog save');
      await page.evaluate(() => closeModal());
    }
    console.log('COMMISSION_EDITOR_LIFECYCLE_PASS');
  } finally { await desktop.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });