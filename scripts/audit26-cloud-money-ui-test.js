const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),out=fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'business-manager-audit26-cloud-money-ui-'));
const {chromium}=require(path.join(root,'vendor/test-runner/node_modules/playwright'));
(async()=>{
const build=require('node:child_process').spawnSync(process.platform==='win32'?'npm.cmd':'npm',['run','build'],{cwd:path.join(root,'cloud/dashboard'),shell:process.platform==='win32',windowsHide:true,stdio:'inherit'});
require('node:assert/strict').equal(build.status,0,'UI validation requires a build from the current source');
const {dashboardSnapshotQuery}=await import('file:///'+root+'/cloud/worker/src/dashboard-query.js');
const {createHarness,browserExecutable}=require(path.join(root,'scripts/cloud-dashboard-ui-test'));
const h=createHarness(dashboardSnapshotQuery,{amountFormatVersion:2});
h.dataOverrides.set('goodsManage',{module:'goodsManage',amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'USD',summary:{total:2},total:2,rows:[
{id:901,name:'precise maximum',displayName:'precise maximum',size:'10',color:'A',stock:1,warn:0,price:'90071992547409.91',currencyCode:'USD'},
{id:902,name:'ordinary cents',displayName:'ordinary cents',size:'12',color:'A',stock:3,warn:0,price:'12.34',currencyCode:'USD'}]});
await new Promise(r=>h.server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,executablePath:browserExecutable()}),page=await browser.newPage({viewport:{width:1280,height:900}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
try{await page.goto('http://127.0.0.1:'+h.server.address().port);await page.locator('#username').fill('owner');await page.locator('#password').fill('Strong-pass-123');await page.locator('[data-login]').click();await page.locator('.app-shell').waitFor();await page.locator('[data-nav=inventory]').first().click();await page.locator('[data-goods-id="901"]').waitFor();
const rows=await page.locator('.table-wrap tbody').innerText();await page.screenshot({path:path.join(out,'cloud-inventory-precision.png'),fullPage:true});
require('node:assert/strict')((await page.locator('[data-goods-id="902"]').innerText()).includes('37.02'),'12.34 × 3 must display 37.02');
const result={inputPrice:'90071992547409.91',inputStock:1,expectedValue:'90,071,992,547,409.91',actual:rows,errors};fs.writeFileSync(path.join(out,'cloud-inventory-precision-result.json'),JSON.stringify(result,null,2));require('node:assert/strict')(rows.includes(result.expectedValue),rows);require('node:assert/strict').deepEqual(errors,[]);console.log('AUDIT26_CLOUD_MONEY_UI_PASS',out);}
finally{await browser.close();await new Promise(r=>h.server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1});
