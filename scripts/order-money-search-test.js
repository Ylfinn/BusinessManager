const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const snapshot = path.resolve(__dirname, '..');
const os = require('os');
const { _electron: electron } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-order-search-'));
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
    await desktop.evaluate(({ipcMain})=>{
      const orig=ipcMain._invokeHandlers.get('db:query-list');
      globalThis.__probeQueries=[];
      ipcMain.removeHandler('db:query-list');
      ipcMain.handle('db:query-list',async(e,o)=>{const r=await orig(e,o);if(o.module==='orderMoney')globalThis.__probeQueries.push({options:o,total:r.total,count:r.rows?.length});return r});
    });
    const created=await page.evaluate(async()=>{
      const catalog=await window.desktopAPI.queryDatabaseList({module:'goodsMaintain',page:1,pageSize:50});
      const goods=catalog.rows.find(g=>Number(g.stock)>3&&Number(g.price)>0);
      const customer=(await window.desktopAPI.queryDatabaseList({module:'customerManage',page:1,pageSize:30})).rows[0];
      return mutateDesktopOrderCreate({customer:customer.name,salesRep:customer.salesRep||state.data.salesReps[0].name,items:[{goodsId:goods.id,quantity:1}]});
    });
    console.log('CREATED',Boolean(created));
    await openModule('orderMoney');
    await page.locator('.order-money-search').waitFor();
    assert(await page.locator('#stats').getByText('待收款订单数', { exact: true }).count());
    assert(await page.locator('#stats').getByText('待收款金额', { exact: true }).count());

    const read = () => page.evaluate(() => ({ rows: state.tableVisibleRows.length, total: state.tableVisiblePageInfo.total, filters: state.filters.orderMoney, draft: state.filterDrafts.orderMoney, search: state.orderMoneyQuickSearch }));
    const submit = async value => {
      await page.locator('.order-money-search').fill(value);
      await page.locator('.order-money-search-apply').click();
      await page.waitForTimeout(150);
    };
    const queryCount = await desktop.evaluate(() => globalThis.__probeQueries.length);
    await page.locator('.order-money-search').fill('NO-MATCH');
    await page.waitForTimeout(250);
    assert.equal((await read()).total, 1, 'Typing must not filter');
    assert.equal(await desktop.evaluate(() => globalThis.__probeQueries.length), queryCount, 'Typing must not query');
    await submit('NO-MATCH');
    assert.equal((await read()).total, 0);
    await page.locator('.order-money-search').fill('Grace');
    await page.locator('.order-money-search').press('Enter');
    await page.waitForTimeout(150);
    assert.equal((await read()).total, 0, 'Only the Search button applies a draft');
    await page.locator('.order-money-search-reset').click();
    await page.waitForFunction(() => state.tableVisiblePageInfo?.total === 1);
    assert.equal((await read()).search, '');
    await page.evaluate(() => {
      state.filters.orderMoney = { '请输入内容': 'MISSING-OLD' };
      state.filterDrafts.orderMoney = { ...state.filters.orderMoney };
      return render();
    });
    assert.equal((await read()).total, 0);
    await submit('1');
    assert.equal((await read()).total, 1);
    assert.equal(Object.hasOwn((await read()).filters, '请输入内容'), false);
    await page.evaluate(() => { setModuleSearchValue(moduleById('orderMoney'), 'MISSING-NOTIFICATION'); return render(); });
    assert.equal((await read()).total, 1, 'Notification must not silently apply a filter');
    await submit('NO-MATCH');
    await openModule('customerManage');
    await openModule('orderMoney');
    await page.waitForFunction(() => state.tableVisiblePageInfo?.total === 1);
    assert.equal((await read()).search, '', 'Reentering shows all pending orders');
    const order = await page.evaluate(() => state.tableVisibleRows[0]);
    const cases = [
      ['G', 1],
      ['j', 0],
      ['0', 1],
      [order.customer, 1],
      [order.customer.toUpperCase(), 1],
      [order.customer.slice(0, 2), 1],
      [order.orderNo, 1],
      [order.orderNo.slice(-5), 1],
      [String(order.payableAmount), 1],
      [Number(order.payableAmount).toLocaleString('en-US'), 1],
      ['₦ ' + Number(order.payableAmount).toLocaleString('en-US'), 1],
      ['\u200b', 1],
      [order.items[0].itemName || order.items[0].goodsName, 1],
      ['collectionProcessed', 0],
      ['goodsId', 0],
      ['orderNo', 0],
      ['%', 0],
      ['_', 0],
      ['ZZ-NOT-A-CUSTOMER', 0],
      ['', 1]
    ];
    for (const [keyword, expected] of cases) {
      assert.equal(typeof keyword, 'string');
      await submit(keyword);
      const result = await read();
      assert.equal(result.total, expected, `Unexpected matches for ${JSON.stringify(keyword)}`);
      assert.equal(result.rows, expected);
      console.log(JSON.stringify({ keyword, total: result.total }));
    }
    assert.equal(errors.length, 0, errors.join('\n'));
    await submit('NO-MATCH');
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('auth:session-expired', { message: 'Isolated session expiry check' }));
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('admin123');
    await page.locator('#loginForm button[type=submit]').click();
    await page.locator('#loginOverlay').waitFor({ state: 'detached' });
    await page.waitForFunction(() => state.tableVisiblePageInfo?.total === 1 && state.orderMoneyQuickSearch === '');
    assert.equal((await desktop.evaluate(()=>globalThis.__probeQueries)).at(-1).options.filters.search, undefined);
    console.log('ERRORS',JSON.stringify(errors));
    await screenshot('empty-search');
    console.log('EVIDENCE',runRoot);
  } finally { await desktop.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
