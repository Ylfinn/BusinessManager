const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('../vendor/test-runner/node_modules/playwright');
(async()=>{
  const {dashboardSnapshotQuery}=await import('../cloud/worker/src/dashboard-query.js');
  const {createHarness,browserExecutable}=require('./cloud-dashboard-ui-test');
  const harness=createHarness(dashboardSnapshotQuery,{amountFormatVersion:2});
  harness.dataOverrides.set('customerAccounts',{amountFormatVersion:2,amountEncoding:'decimal',currencyCode:null,summary:{total:2},total:2,rows:[
    {id:1,name:'USD customer',salesRep:'Rep',currencyCode:'USD',orderCount:1,todayPurchaseAmount:'12.34',monthPurchaseAmount:'12.34',yearPurchaseAmount:'90071992547409.91',totalPurchaseAmount:'90071992547409.91',arrearsAmount:'0.00'},
    {id:2,name:'NGN customer',salesRep:'Rep',currencyCode:'NGN',orderCount:1,todayPurchaseAmount:'150.00',monthPurchaseAmount:'150.00',yearPurchaseAmount:'150.00',totalPurchaseAmount:'150.00',arrearsAmount:'0.00'}]});
  await new Promise(resolve=>harness.server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true,executablePath:browserExecutable()}),page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  try{
    await page.goto(`http://127.0.0.1:${harness.server.address().port}`);await page.locator('#username').fill('owner');await page.locator('#password').fill('Strong-pass-123');await page.locator('[data-login]').click();
    await page.locator('.app-shell').waitFor();await page.locator('[data-nav=customers]').first().click();
    await page.waitForFunction(()=>document.querySelector('.content')?.textContent.includes('90,071,992,547,409.91'));
    assert((await page.locator('.content').innerText()).includes('12.34'));assert(!(await page.locator('.content').innerText()).includes('NGN customer'));
    await page.locator('[data-money-currency]').selectOption('NGN');await page.waitForFunction(()=>document.querySelector('.content')?.textContent.includes('NGN customer'));
    assert(!(await page.locator('.content').innerText()).includes('USD customer'));assert(harness.queryRequests.some(row=>row.module==='customerAccounts'&&row.currencyCode==='NGN'));
    harness.controls.queryDelayMs=300;await page.locator('[data-money-currency]').selectOption('USD');await page.locator('[data-money-currency]').selectOption('NGN');
    await page.waitForTimeout(800);assert.equal(await page.locator('[data-money-currency]').inputValue(),'NGN');assert((await page.locator('.content').innerText()).includes('NGN customer'));
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-cloud-money-ui-'));await page.screenshot({path:path.join(root,'currency-filter.png'),fullPage:true});
    assert.deepEqual(errors,[]);console.log('CLOUD_MONEY_UI_PASS',root);
  }catch(error){console.error(await page.locator('body').innerText());console.error(errors,harness.unexpectedRequests);throw error;}finally{await browser.close();await new Promise(resolve=>harness.server.close(resolve));}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
