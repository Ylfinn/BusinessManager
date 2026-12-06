const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const snapshot = path.resolve(__dirname, '..');
const os = require('os');
const { _electron: electron } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-order-boundaries-'));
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
    await page.evaluate(async()=>{
      const catalog=await window.desktopAPI.queryDatabaseList({module:'goodsMaintain',page:1,pageSize:50});
      const selected=catalog.rows.find(g=>Number(g.price)>0);
      const goods=(await window.desktopAPI.queryDatabaseDetail({module:'goodsMaintain',rowId:selected.id})).row;
      const customer=(await window.desktopAPI.queryDatabaseList({module:'customerManage',page:1,pageSize:30})).rows[0];
      await mutateDesktopGoodsSave({...goods,stock:1000,originalPrice:1000,price:1000,discount:1});
      window.__fixture={goodsId:goods.id,customer:customer.name,salesRep:customer.salesRep||state.data.salesReps[0].name};
      for(let n=0;n<31;n++)await mutateDesktopOrderCreate({customer:__fixture.customer,salesRep:__fixture.salesRep,items:[{goodsId:goods.id,quantity:1}]});
      await setActive('orderMoney');return render();
    });
    const read=()=>page.evaluate(()=>({total:state.tableVisiblePageInfo.total,page:state.tableVisiblePageInfo.page,rows:state.tableVisibleRows.length,input:dom.stats.querySelector('.order-money-search')?.value,error:dom.stats.classList.contains('database-query-error')}));
    const submit=async value=>{await page.locator('.order-money-search').fill(value);await page.locator('.order-money-search-apply').click();await page.waitForTimeout(150);};
    await page.locator('.order-money-search').waitFor();
    await submit('00002');
    assert.equal((await read()).total,1,'Plain leading-zero order suffix must not become a broad amount search');
    await page.locator('.order-money-search-reset').click();
    await page.waitForFunction(()=>state.tableVisiblePageInfo.total===31);
    await page.evaluate(async()=>{
      const last=await window.desktopAPI.queryDatabaseList({module:'orderMoney',page:2,pageSize:30});
      openIslandEventTarget({type:'mobile-order-created',orderNo:last.rows[0].orderNo});
    });
    await page.waitForTimeout(250);
    assert.equal((await read()).total,31);
    assert.equal((await read()).input,'');
    assert.equal(await page.locator('#appDialogBackdrop:not(.hidden)').count(),0,'Notification for another page must not report a missing order');
    await page.locator('.table-pagination').getByRole('button',{name:'2',exact:true}).click();
    await page.waitForFunction(()=>state.tableVisiblePageInfo.page===2);
    await page.evaluate(async()=>{const row=state.tableVisibleRows[0];await mutateOrderPayment({orderNo:row.orderNo,collection:true,source:'订单收款',method:'现金',parts:{cashAmount:0}});return renderTableAndStats();});
    assert.deepEqual(await read(),{total:30,page:1,rows:30,input:'',error:false},'Last-page collection must return to an existing page');
    await page.evaluate(async()=>{await mutateDesktopOrderCreate({customer:__fixture.customer,salesRep:__fixture.salesRep,items:[{goodsId:__fixture.goodsId,quantity:1}]});state.pagination.orderMoney.page=2;return render();});
    await page.evaluate(async()=>{const row=state.tableVisibleRows[0];await mutateDesktopOrderDelete({id:row.id,orderNo:row.orderNo,reason:'pagination regression'});return renderTableAndStats();});
    assert.equal((await read()).page,1);assert.equal((await read()).rows,30);
    const zero=await page.evaluate(async()=>{const g=(await window.desktopAPI.queryDatabaseDetail({module:'goodsMaintain',rowId:__fixture.goodsId})).row;await mutateDesktopGoodsSave({...g,originalPrice:0,price:0,discount:1});const r=await mutateDesktopOrderCreate({customer:__fixture.customer,salesRep:__fixture.salesRep,items:[{goodsId:g.id,quantity:1}]});await render();return r.result.order||r.result;});
    await submit(zero.orderNo);
    assert.equal((await read()).total,1,'Zero-amount uncollected order must remain visible');
    assert.equal((await page.evaluate(no=>window.desktopAPI.queryDatabaseList({module:'orderManage',filters:{orderNo:no}}),zero.orderNo)).total,0);
    await page.locator('#tableBody').getByRole('button',{name:'收款',exact:true}).click();
    await page.locator('#confirmCollection').click();
    await page.locator('#appDialogOk').click();
    await page.locator('#modalBackdrop.hidden').waitFor({state:'attached'});
    if(await page.locator('#appDialogBackdrop:not(.hidden)').count())await page.locator('#appDialogOk').click();
    await page.locator('#printPreviewBackdrop').waitFor({state:'visible'});
    await page.locator('#printPreviewCancel').click();
    await page.locator('.order-money-search-reset').click();
    await page.waitForFunction(()=>state.tableVisiblePageInfo.total===30);
    const processed=await page.evaluate(no=>window.desktopAPI.queryDatabaseDetail({module:'orders',businessNo:no}),zero.orderNo);
    assert.equal(processed.row.collectionProcessed,true);assert.equal(processed.row.paidAmount,0);
    assert.equal((await page.evaluate(no=>window.desktopAPI.queryDatabaseList({module:'orderManage',filters:{orderNo:no}}),zero.orderNo)).total,1);
    await desktop.evaluate(({ipcMain})=>{
      const original=ipcMain._invokeHandlers.get('db:query-list');globalThis.__staleGate=null;
      ipcMain.removeHandler('db:query-list');ipcMain.handle('db:query-list',async(e,o)=>{const result=await original(e,o);if(o.module==='orderMoney'&&o.filters?.search==='QZX-LATE-FAIL'){await new Promise(resolve=>globalThis.__staleGate=resolve);throw Error('Injected obsolete query failure');}return result;});
    });
    await submit('QZX-LATE-FAIL');
    for(let i=0;i<100&&!await desktop.evaluate(()=>!!globalThis.__staleGate);i++)await page.waitForTimeout(20);
    assert(await desktop.evaluate(()=>!!globalThis.__staleGate));
    await page.locator('.order-money-search-reset').click();
    await page.waitForFunction(()=>state.tableVisiblePageInfo.total===30);
    await desktop.evaluate(()=>globalThis.__staleGate());await page.waitForTimeout(150);
    assert.equal((await read()).error,false);assert.equal((await read()).rows,30);
    for(const width of [1440,960]){await page.setViewportSize({width,height:800});await page.waitForTimeout(350);await page.screenshot({path:path.join(runRoot,'toolbar-'+width+'.png')});assert(await page.locator('.order-money-search-apply').isVisible());assert(await page.locator('.order-money-search-reset').isVisible());}
    assert.deepEqual(errors,[]);console.log('ORDER_MONEY_BOUNDARIES_PASS',runRoot);
  } finally {await desktop.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
