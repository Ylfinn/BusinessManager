'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { closeTestApplication } = require('./test-paths');
let fixture, application, page, failure;
const checks = [], screens = [];

async function main() {
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
    const { store } = fixture, actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
    const action = (name, payload) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
    await action('sales-rep-save', { name: 'Preview rep', baseSalary: '0', commissionRate: 0.1 });
    const customer = await action('customer-save', { name: 'Preview buyer', salesRep: 'Preview rep' });
    const category = await action('goods-category-save', { name: 'Discounted goods' });
    const goods = await action('goods-save', { categoryId: category.id, name: 'Discounted item', size: '8', color: 'NATURE', originalPrice: '1000', stock: 20 });
    const pricing = { order: { kind: 'amount', value: '400' } }, items = [{ goodsId: goods.id, quantity: 2 }];
    const proposal = (await store.queryDatabaseDetail({ ...actor, module: 'orderPricingPreview', customer: customer.name, items, pricing })).row;
    const order = (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: customer.name, items, pricing,
      reason: 'Independent 400 discount from 2000 gross', operationId: 'fix28-discounted-ui-order',
      previewFingerprint: proposal.previewFingerprint, expectedDatabaseRevision: proposal.databaseRevision })).order;
    assert.equal(order.payableAmount, 160000);
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount: '1600', collection: true });
    await store.closeStoreWorkerConnections();
    const release = path.join(fixture.root, 'ui-release.json');
    fs.writeFileSync(release, JSON.stringify({ cloud: { required: false, apiBaseUrl: '' }, updates: { enabled: false } }));
    const project = path.resolve(__dirname, '..');
    application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: project,
      args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs')], env: { ...process.env, FRONTEND_AUDIT_SNAPSHOT: project,
        FRONTEND_AUDIT_RUN_ROOT: fixture.root, BUSINESS_MANAGER_RELEASE_CONFIG: release, BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1' } });
    page = await application.firstWindow();
    page.setDefaultTimeout(20000);
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('admin123');
    await page.locator('#loginForm button[type=submit]').click();
    await page.locator('#loginOverlay').waitFor({ state: 'detached' });
    assert(page.url().endsWith('/src/renderer/index.html'));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async no => {
      await setActive('returnService');
      await openReturnEditor(moduleById('returnService'));
      const select = document.querySelector('#modalBody [data-key="sourceOrderNo"]');
      select.value = no;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, order.orderNo);
    await page.locator('#modalBody .category-cascader-trigger').last().click();
    await page.locator('.category-cascader-option:visible').getByText('Discounted goods', { exact: true }).click();
    const quantity = page.locator('#modalBody .line-editor input[data-role="quantity"]').first();
    const amount = page.locator('#modalBody .line-editor tbody tr').first().locator('td').nth(6);
    await page.waitForFunction(() => document.querySelector('#modalBody .line-editor tbody tr')?.children[6]?.innerText.includes('800'));
    assert.match(await amount.innerText(), /\$\s*800\s*优惠分摊\s*\$\s*200/);
    await quantity.fill('2');
    await page.waitForFunction(() => document.querySelector('#modalBody .line-editor tbody tr')?.children[6]?.innerText.includes('1,600'));
    await quantity.fill('1');
    await page.waitForFunction(() => document.querySelector('#modalBody .line-editor tbody tr')?.children[6]?.innerText.includes('800'));
    const previewShot = path.join(fixture.root, 'discounted-return-preview.png');
    await page.screenshot({ path: previewShot, animations: 'disabled' }); screens.push(previewShot);
    await page.locator('#modalSave').click();
    await page.locator('#appDialogMessage').waitFor({ state: 'visible' });
    const confirmation = await page.locator('#appDialogMessage').innerText();
    assert.match(confirmation, /原始退货金额：\$\s*800(?:\.00)?(?:\n|$)/);
    const confirmationShot = path.join(fixture.root, 'discounted-return-confirmation.png');
    await page.screenshot({ path: confirmationShot, animations: 'disabled' }); screens.push(confirmationShot);
    await page.locator('#appDialogOk').click();
    await page.waitForFunction(() => !state.modal);
    const db = new (require('node:sqlite').DatabaseSync)(fixture.file, { readOnly: true });
    try {
      const saved = db.prepare('SELECT * FROM return_order').all();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].deduction_amount, 80000);
      assert.equal(db.prepare('SELECT amount FROM return_order_item').get().amount, 80000);
      assert.equal(db.prepare('SELECT available_balance FROM customer_return_account WHERE customer_id=?').get(customer.id).available_balance, 80000);
      assert.equal(db.prepare('SELECT stock FROM goods WHERE id=?').get(goods.id).stock, 19);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM order_payment').get().count, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM finance_transaction').get().count, 0);
      checks.push({ case: 'discounted-preview-confirmation-save', initial: 80000, changed: 160000, saved: 80000, confirmation });
    } finally { db.close(); }
    assert.deepEqual(errors, []);
  } catch (error) {
    failure = error;
    if (page) {
      fs.writeFileSync(path.join(fixture.root, 'return-preview-error.txt'), await page.locator('body').innerText());
      await page.screenshot({ path: path.join(fixture.root, 'return-preview-error.png'), animations: 'disabled' });
    }
  }
  finally {
    try { if (application) await closeTestApplication(application); await fixture?.store.closeStoreWorkerConnections(); }
    catch (error) { failure ||= error; }
    if (fixture) fs.writeFileSync(path.join(fixture.root, 'return-preview-ui.json'), JSON.stringify({ passed: !failure, checks, screens, error: failure?.stack }, null, 2));
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ root: fixture.root, checks, screens }));
  console.log('FIX28_RETURN_PREVIEW_UI_PASS');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
