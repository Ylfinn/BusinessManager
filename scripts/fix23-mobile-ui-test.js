const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const assert = require('assert/strict');
const snapshot = path.resolve(process.env.FIX23_REPOSITORY || path.join(__dirname, '..'));
const os = require('os');
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix23-mobile-ui-'));
for (const dir of ['data', 'roaming', 'local', 'temp', 'chrome']) fs.mkdirSync(path.join(runRoot, dir), { recursive: true });
Object.assign(process.env, {
  BUSINESS_MANAGER_USER_DATA: path.join(runRoot, 'data'), BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '1',
  APPDATA: path.join(runRoot, 'roaming'), LOCALAPPDATA: path.join(runRoot, 'local'), TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp')
});
delete process.env.NODE_V8_COVERAGE;
const originalLoad = Module._load;
Module._load = function(name, parent, main) {
  if (name === 'electron') return { app: { getPath: () => path.join(runRoot, 'data'), isPackaged: false } };
  return originalLoad.call(this, name, parent, main);
};
const store = require(path.join(snapshot, 'src/store'));
const { createMobileServer } = require(path.join(snapshot, 'src/mobile-server'));
const { hashPassword } = require(path.join(snapshot, 'src/shared/mobile-order'));
const { chromium } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
const sourceFiles = ['src/mobile/mobile.js', 'src/shared/mobile-goods-order.js', 'src/store.js', 'src/mobile-server.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(snapshot, file))).digest('hex')]));
const beforeHashes = hashes();
const results = [], errors = [], requests = [];
const record = (id, data) => { results.push({ id, ...data }); console.log(JSON.stringify(results.at(-1))); };
let mobile, context, page, data;
async function shot(name) { await page.screenshot({ path: path.join(runRoot, name + '.png') }); }
async function freshLogin(url, type = 'salesRep', account = '审计业务员') {
  await page.goto(url);
  await page.locator('#confirmCompanyEntry, #loginForm').first().waitFor();
  if (await page.locator('#confirmCompanyEntry').isVisible()) await page.locator('#confirmCompanyEntry').click();
  await page.locator('[data-role="' + type + '"]').click();
  await page.locator('[name="account"]').fill(account);
  await page.locator('[name="password"]').fill('123456');
  await page.locator('#loginForm [type="submit"]').click();
  await page.locator('.app-shell').waitFor();
  if (await page.locator('#confirmOk').isVisible()) await page.locator('#confirmOk').click();
  await page.locator('[data-add="31001"]').waitFor();
}
(async () => {
  data = await store.loadState();
  data.settings.initialAdminSetupRequired = false;
  data.settings.mobileLedgerIdentity = 'frontend-audit-' + crypto.randomUUID();
  data.configs.find(row => row.code === 'company_name').value = '前端审计隔离公司';
  for (const key of ['orders', 'returns', 'sampleRecords', 'inventoryMoves', 'financialAdjustments', 'stockHistory', 'auditLog', 'goodsPriceHistory', 'orderTrash']) data[key] = [];
  data.goodsCategories = [{ id: 30001, parentId: 0, name: 'ZZZ优先分类', priority: 1, discount: 1 }, { id: 30002, parentId: 0, name: 'AAA后置分类', priority: 2, discount: 1 }];
  data.goods = [
    { id: 31001, categoryId: 30001, name: '审计商品甲', color: '蓝', size: '40', price: 1000, originalPrice: 1000, discount: 1, stock: 100, warn: 5, status: '启用', priority: 1 },
    { id: 31002, categoryId: 30002, name: '审计商品乙', color: '蓝', size: '40', price: 1000, originalPrice: 1000, discount: 1, stock: 100, warn: 5, status: '启用', priority: 1 }
  ];
  data.salesReps = [{ id: 32001, name: '审计业务员', mobileEnabled: true, mobilePasswordHash: hashPassword('123456'), commissionRate: 0.05 }];
  data.customers = ['客户Alpha', '客户Beta'].map((name, index) => ({ id: 33001 + index, name, phone: '', address: '', salesRep: '审计业务员', commissionRate: 0.05, returnBalance: 0, commissionBalance: 0, mobileEnabled: true, mobilePasswordHash: hashPassword('123456') }));
  data.orders = [{ id: 34001, orderNo: 'AUDIT-OLD-ORDER', date: '2026-09-13 10:00:00', customer: '客户Beta', salesRep: '审计业务员', quantity: 2,
    orderAmount: 2000, payableAmount: 2000, paidAmount: 0, arrearsAmount: 2000, status: '待付款', stockDeducted: true,
    items: [{ goodsId: 31001, itemName: 'ZZZ优先分类 审计商品甲', size: '40', color: '蓝', unitPrice: 1000, quantity: 2, amount: 2000 }], paymentRecords: [] }];
  await store.saveState(data, { fixtureReset: true }); data = await store.loadState();
  mobile = createMobileServer({ getState: () => data, securityRoot: path.join(runRoot, 'mobile-security'), installationId: 'frontend-audit-installation',
    listenHost: '127.0.0.1', listenPort: 0, appVersion: '0.1.21-audit', queryDatabaseList: store.queryDatabaseList, queryDatabaseDetail: store.queryDatabaseDetail,
    mutateState: async (action,_callback,context) => { const result=action==='mobile-order' ? await store.mutateMobileOrderCreateInDatabase(context.actor,context.payload,context.identity) : await store.mutateMobileOrderDeleteInDatabase(context.actor,context.orderNo,context.identity);data=await store.loadState();return result; }, saveState: async () => { throw new Error('Mobile writes are disabled in this probe'); } });
  const status = await mobile.start();
  const identity = mobile.identity();
  const url = 'https://127.0.0.1:' + status.port + '/mobile/?' + new URLSearchParams({ receiver: identity.receiverId, ledger: identity.ledgerIdentity, v: '4' });
  context = await chromium.launchPersistentContext(path.join(runRoot, 'chrome'), { headless: true, executablePath, ignoreHTTPSErrors: true, reducedMotion: 'reduce', viewport: { width: 1280, height: 820 },
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'] });
  await context.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(target.protocol)) return route.continue();
    return route.abort('blockedbyclient');
  });
  page = context.pages()[0]; page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().includes('/mobile/')) requests.push({ method: request.method(), url: request.url() }); });
  await freshLogin(url);

  const catalogOrder = await page.locator('.goods-list [data-mobile-row]').evaluateAll(nodes => nodes.map(node => node.dataset.mobileRow));
  await page.locator('[data-add="31001"]').click();
  await page.locator('[data-add="31002"]').click();
  const cartOrder = await page.locator('.catalog-cart .cart-line').evaluateAll(nodes => nodes.map(node => node.dataset.mobileRow));
  const catalogResponse = await page.evaluate(async () => {
    const binding = JSON.parse(localStorage.getItem('businessManagerMobileBinding'));
    const key = 'businessManagerMobileSession:' + binding.receiverId + ':' + binding.ledgerIdentity;
    const session = JSON.parse(sessionStorage.getItem(key));
    return (await fetch('/mobile/catalog/goods?page=1&pageSize=30', { headers: { Authorization: 'Bearer ' + session.token, 'X-Mobile-Receiver-Id': binding.receiverId, 'X-Mobile-Ledger-Id': binding.ledgerIdentity, 'X-Mobile-Client-Version': '4' } })).json();
  });
  assert.deepEqual(catalogOrder.map(x=>x.split(':')[1]),cartOrder.map(x=>x.split(':')[1]));
  record('sqlite-catalog-missing-cart-sort-metadata', { reproduced: JSON.stringify(catalogOrder.map(x => x.split(':')[1])) !== JSON.stringify(cartOrder.map(x => x.split(':')[1])), catalogOrder, cartOrder, apiGoods: catalogResponse.goods });
  await shot('sqlite-catalog-and-cart-order');

  await page.locator('#openCustomerPicker').click();
  await page.locator('[data-customer-select="客户Beta"]').click();
  await page.locator('.customer-picker-sheet').waitFor({ state: 'detached' });
  const selectedBefore = await page.locator('.customer-picker-value').innerText();
  await page.locator('#refreshCatalog').click();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.customer-picker-value').innerText(),'客户Beta');
  const selectedAfter = await page.locator('.customer-picker-value').innerText();
  const disabledAfterRefresh = await page.locator('#submitOrder').isDisabled();
  await page.locator('.bottom-nav [data-view="customers"]').click();
  await page.locator('#customerSearch').waitFor();
  await page.locator('.bottom-nav [data-view="cart"]').click();
  await page.locator('.content[data-view="cart"]').waitFor();
  record('catalog-refresh-replaces-selected-customer', { reproduced: selectedBefore === '客户Beta' && disabledAfterRefresh && await page.locator('.customer-picker-value').innerText() === '客户Alpha', selectedBefore, selectedAfterRefresh: selectedAfter, disabledAfterRefresh, selectedAfterCustomersAndCart: await page.locator('.customer-picker-value').innerText() });
  assert.equal(await page.locator('.customer-picker-value').innerText(),'客户Beta');
  await shot('customer-retained-after-catalog-refresh');

  await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith('businessManagerMobileCart:') && !key.endsWith(':customer')) localStorage.removeItem(key); });
  await page.reload(); await page.locator('[data-add="31001"]').waitFor();
  await page.locator('.bottom-nav [data-view="orders"]').click();
  await page.locator('[data-buy-again="AUDIT-OLD-ORDER"]').waitFor();
  data.goods.find(row => row.id === 31001).price = 3000;
  data.goods.find(row => row.id === 31001).originalPrice = 3000;
  await store.saveState(data, { fixtureReset: true }); data = await store.loadState();
  await page.locator('[data-buy-again="AUDIT-OLD-ORDER"]').click();
  await page.locator('#confirmOk').click();
  await page.locator('.content[data-view="cart"] [data-qty="31001"]').waitFor();
  const priceResult = {
    quantity: await page.locator('[data-qty="31001"]').inputValue(),
    lineTotal: await page.locator('.cart-line .line-total').innerText(),
    checkoutTotal: await page.locator('.cart-total-stats > strong').innerText(),
    displayedPrices: await page.locator('.cart-line .line-meta').innerText(),
    databasePrice: data.goods.find(row => row.id === 31001).price
  };
  assert.equal(priceResult.lineTotal,priceResult.checkoutTotal);assert(priceResult.checkoutTotal.includes('6,000'));
  record('repurchase-total-uses-stale-catalog-price', { reproduced: priceResult.lineTotal !== priceResult.checkoutTotal, ...priceResult });
  await page.locator('#submitOrder').click();await page.locator('.confirm-backdrop').waitFor();
  record('repurchase-confirmation-price', { text: await page.locator('.confirm-backdrop').innerText() });
  await shot('repurchase-consistent-total');
  const submitted=[];page.on('request',request=>{if(request.method()==='POST' && new URL(request.url()).pathname==='/mobile/orders')submitted.push(request.postDataJSON());});
  await store.mutateActionInDatabase('desktop-goods-save',{...data.goods.find(row=>row.id===31001),price:4000,originalPrice:4000,actor:'fixture'});data=await store.loadState();
  const count=data.orders.length;
  await page.locator('#confirmOk').click();await page.locator('[data-confirm-submission]').waitFor();
  assert.equal(data.orders.length,count);assert.equal(await page.locator('.customer-picker-value').innerText(),'客户Beta');
  await page.locator('[data-confirm-submission]').click();await page.locator('.confirm-backdrop').waitFor();
  assert((await page.locator('.confirm-backdrop').innerText()).includes('8,000'));
  await shot('price-change-reconfirmation');
  await page.locator('#confirmOk').click();await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view==='orders');
  assert.equal(data.orders.length,count+1);assert.equal(submitted.length,2);assert.equal(submitted[0].clientOrderId,submitted[1].clientOrderId);
  const savedOrder=data.orders.find(row=>row.clientOrderId===submitted[1].clientOrderId);
  assert.equal(savedOrder.customerId,33002);assert.equal(savedOrder.items[0].unitPrice,4000);

  // Browser plugin not available. The repository's Playwright runner exercises
  // the rendered mobile flow against a disposable HTTPS server and real SQLite.
  async function replaceDraft(goodsId, quantity) {
    await page.evaluate(({goodsId,quantity}) => {
      const pendingKey=Object.keys(localStorage).find(key=>key.startsWith('businessManagerMobileSubmission:'));
      if(pendingKey) throw new Error('Cannot replace a draft while a request is pending');
      const cartKey=Object.keys(localStorage).find(key=>key.startsWith('businessManagerMobileCart:') && !key.endsWith(':customer'));
      localStorage.setItem(cartKey,JSON.stringify([{goodsId,quantity},
        {goodsId:39999,quantity:0,snapshot:{goodsId:39999,name:'Unavailable retained draft',price:1000,stock:0,active:false}}]));
      localStorage.setItem(cartKey+':customer',JSON.stringify({id:33002,name:'客户Beta'}));
    },{goodsId,quantity});
    await page.reload();await page.locator('.app-shell').waitFor();
    await page.locator('.bottom-nav [data-view="cart"]').click();
    await page.locator('[data-qty="'+goodsId+'"]').waitFor();
  }
  async function draftFromStorage() {
    return page.evaluate(()=>{
      const key=Object.keys(localStorage).find(key=>key.startsWith('businessManagerMobileCart:') && !key.endsWith(':customer'));
      return {cart:JSON.parse(localStorage.getItem(key)),customer:JSON.parse(localStorage.getItem(key+':customer'))};
    });
  }
  await replaceDraft(31001,2);
  let failBeforeSend=true;
  const dropBeforeSend=async route=>{
    if(route.request().method()==='POST' && failBeforeSend) {failBeforeSend=false;return route.abort('failed');}
    return route.continue();
  };
  await page.route('**/mobile/orders',dropBeforeSend);
  const pendingCount=data.orders.length;
  await page.locator('#submitOrder').click();await page.locator('#confirmOk').click();
  await page.locator('[data-confirm-submission]').waitFor();
  assert.equal(data.orders.length,pendingCount,'Network failure before arrival must not create an order');
  const pendingOriginal=submitted.at(-1);
  await page.locator('#openCustomerPicker').click();await page.locator('[data-customer-select="客户Alpha"]').click();
  await page.locator('[data-qty="31001"]').fill('3');await page.locator('[data-qty="31001"]').blur();
  const postCount=submitted.length;
  await page.locator('#submitOrder').click();await page.locator('.confirm-backdrop').waitFor();
  const retryText=await page.locator('.confirm-backdrop').innerText();
  assert(retryText.includes('客户Beta') && retryText.includes('8,000') && retryText.includes('确认重试原订单'));
  assert.equal(submitted.length,postCount,'Changing customer must show the original order before retrying it');
  assert.equal(data.orders.length,pendingCount);
  await shot('pending-original-customer-explicit-retry');
  await page.locator('#confirmCancel').click();assert.equal(data.orders.length,pendingCount);
  await page.locator('#submitOrder').click();await page.locator('#confirmOk').click();
  await page.locator('[data-confirm-submission]').waitFor({state:'detached'});
  assert.equal(data.orders.length,pendingCount+1);
  assert.equal(submitted.at(-1).clientOrderId,pendingOriginal.clientOrderId);
  const retried=data.orders.find(row=>row.clientOrderId===pendingOriginal.clientOrderId);
  assert.equal(retried.customerId,33002);assert.equal(retried.items[0].quantity,2);
  const laterDraft=await draftFromStorage();
  assert.equal(laterDraft.customer.id,33001);assert.equal(laterDraft.cart.find(row=>row.goodsId===31001).quantity,3);
  assert.equal(laterDraft.cart.find(row=>row.goodsId===39999).quantity,0);
  assert.equal(await page.locator('.customer-picker-value').innerText(),'客户Alpha');
  await page.unroute('**/mobile/orders',dropBeforeSend);
  record('pending-customer-change-explicit-retry',{originalCustomer:retried.customerId,originalQuantity:retried.items[0].quantity,laterDraft});

  await replaceDraft(31002,1);
  let loseResponse=true;
  const dropResponse=async route=>{
    if(route.request().method()==='POST' && loseResponse) {loseResponse=false;await route.fetch();return route.abort('failed');}
    return route.continue();
  };
  await page.route('**/mobile/orders',dropResponse);
  const beforeLostResponse=data.orders.length;
  await page.locator('#submitOrder').click();await page.locator('#confirmOk').click();
  await page.locator('[data-confirm-submission]').waitFor();
  assert.equal(data.orders.length,beforeLostResponse+1);
  const lostRequest=submitted.at(-1),lostPostCount=submitted.length;
  await store.mutateActionInDatabase('desktop-goods-save',{...data.goods.find(row=>row.id===31002),price:1500,originalPrice:1500,actor:'fixture'});data=await store.loadState();
  await page.locator('#openCustomerPicker').click();await page.locator('[data-customer-select="客户Alpha"]').click();
  await page.locator('[data-qty="31002"]').fill('3');await page.locator('[data-qty="31002"]').blur();
  await page.evaluate(()=>{
    const key=Object.keys(localStorage).find(key=>key.startsWith('businessManagerMobileSubmission:'));
    const pending=JSON.parse(localStorage.getItem(key));pending.requiresReconfirmation=true;localStorage.setItem(key,JSON.stringify(pending));
  });
  await page.reload();await page.locator('[data-confirm-submission]').waitFor();
  await page.locator('[data-confirm-submission]').click();
  await page.locator('[data-confirm-submission]').waitFor({state:'detached'});
  assert.equal(await page.locator('.confirm-backdrop').count(),0,'A committed receipt wins over repricing and a reconfirmation flag');
  assert.equal(submitted.length,lostPostCount,'A found receipt must not POST again');
  assert.equal(data.orders.length,beforeLostResponse+1);
  assert.equal(data.orders.find(row=>row.clientOrderId===lostRequest.clientOrderId).items[0].unitPrice,1000);
  const recoveredDraft=await draftFromStorage();
  assert.equal(recoveredDraft.customer.id,33001);assert.equal(recoveredDraft.cart.find(row=>row.goodsId===31002).quantity,3);
  assert.equal(recoveredDraft.cart.find(row=>row.goodsId===39999).quantity,0);
  await shot('receipt-recovery-keeps-later-draft');
  await page.unroute('**/mobile/orders',dropResponse);
  record('receipt-before-quote-and-draft',{savedOrderNo:data.orders.find(row=>row.clientOrderId===lostRequest.clientOrderId).orderNo,recoveredDraft});

  await replaceDraft(31002,1);
  await page.locator('#submitOrder').click();await page.locator('#confirmOk').click();
  await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view==='orders');
  const remainder=await draftFromStorage();
  assert.deepEqual(remainder.cart.map(row=>[row.goodsId,row.quantity]),[[39999,0]],'Successful checkout must retain unavailable rows that were not submitted');
  await page.setViewportSize({width:390,height:844});await page.locator('.bottom-nav [data-view="catalog"]').click();await page.locator('.goods-list').waitFor();await shot('mobile-portrait-catalog');
  assert.deepEqual(errors,[]);console.log('FIX23_MOBILE_UI_PASS');
})().catch(error => { console.error(error.stack || error); errors.push(error.stack || String(error)); process.exitCode = 1; }).finally(async () => {
  let closed = false;
  if (context) {
    try { await context.close(); closed = true; }
    catch (error) { errors.push(String(error)); }
  }
  if (mobile) { try { await mobile.stop(); } catch (error) { errors.push(String(error)); } }
  if (store.disposeStore) { try { await store.disposeStore(); } catch (error) { errors.push(String(error)); } }
  const afterHashes = hashes();
  const unchanged = sourceFiles.every(file => beforeHashes[file] === afterHashes[file]);
  const passed = closed && unchanged && errors.length === 0 && !process.exitCode;
  if (!passed) process.exitCode = 1;
  const output = { runRoot, results, errors, requests, beforeHashes, afterHashes, unchanged, closed, passed };
  fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ resultFile: path.join(runRoot, 'results.json'), findings: results.length, errors, unchanged, closed, passed }));
});
