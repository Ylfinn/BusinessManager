const assert=require('node:assert/strict'),https=require('node:https'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
let server,browser,page,evidenceRoot;
(async()=>{
 const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native});const s=f.store;
 evidenceRoot=f.root;
 const act=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
 const category=await act('desktop-goods-category-save',{name:'Mobile V2'});
 await act('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
 const customer=await act('desktop-customer-save',{name:'Mobile buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
 const goods=await act('desktop-goods-save',{categoryId:category.id,name:'Decimal',size:'8',color:'NATURE',originalPrice:'12.34',stock:20});
 let data=await s.loadState();
 await s.persistStartupSecurityInDatabase(data.users,data.users,false);data=await s.loadState();
 server=require('../src/mobile-server').createMobileServer({getState:()=>data,securityRoot:path.join(f.root,'mobile-security'),installationId:'v2-mobile-test',listenHost:'127.0.0.1',listenPort:0,
   queryDatabaseList:s.queryDatabaseList,queryDatabaseDetail:s.queryDatabaseDetail,
   mutateState:async(action,_callback,context)=>{const result=action==='mobile-order'?await s.mutateMobileOrderCreateInDatabase(context.actor,context.payload,context.identity):await s.mutateMobileOrderDeleteInDatabase(context.actor,context.orderNo,context.identity);data=await s.loadState();return result;}});
 let status=await server.start();let token='',identity={};
 const request=(route,{method='GET',body,moneyVersion='2'}={})=>new Promise((resolve,reject)=>{
   const headers={'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})};
   if(identity.receiverId)Object.assign(headers,{'x-mobile-receiver-id':identity.receiverId,'x-mobile-ledger-id':identity.ledgerIdentity});
   if(moneyVersion)headers['x-mobile-money-format']=moneyVersion;
   const req=https.request({hostname:'127.0.0.1',port:status.port,path:route,method,headers,rejectUnauthorized:false},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>{try{resolve({status:res.statusCode,body:JSON.parse(text)});}catch(error){reject(error);}});});
   req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
 });
 const config=await request('/mobile/public-config');assert.equal(config.status,200);identity={receiverId:config.body.receiverId,ledgerIdentity:config.body.ledgerIdentity};
 assert.equal(config.body.amountFormatVersion,2);assert.equal(config.body.currency.moneyStep,'0.01');
 const login=await request('/mobile/auth/login',{method:'POST',body:{...identity,clientVersion:4,loginType:'customer',account:'Mobile buyer',password:'123456'}});
 assert.equal(login.status,200,JSON.stringify(login.body));token=login.body.token;
 const historicalNgn = async () => {
   const currency=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
   if(currency.value==='NGN')return;
   await assert.rejects(act('desktop-system-record-save',{...currency,entity:'configs',value:'NGN'}),{code:'BUSINESS_CURRENCY_LOCKED'});
   server.stop();
   require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(f.file,'NGN');data=await s.loadState();
   status=await server.start();token='';
   const current=await request('/mobile/public-config');assert.equal(current.status,200);identity={receiverId:current.body.receiverId,ledgerIdentity:current.body.ledgerIdentity};
   const signedIn=await request('/mobile/auth/login',{method:'POST',body:{...identity,clientVersion:4,loginType:'customer',account:'Mobile buyer',password:'123456'}});
   assert.equal(signedIn.status,200,JSON.stringify(signedIn.body));token=signedIn.body.token;
 };
 const old=await request('/mobile/catalog/goods',{moneyVersion:null});assert.equal(old.status,426);
 const catalog=await request('/mobile/catalog/goods');assert.equal(catalog.status,200,JSON.stringify(catalog.body));assert.equal(catalog.body.goods[0].price,'12.34');
 const body={...identity,submissionProtocol:4,amountFormatVersion:2,clientOrderId:'decimal-order',customerId:customer.id,confirmedCurrency:'USD',confirmedTotal:'37.02',items:[{goodsId:goods.id,quantity:3,confirmedUnitPrice:'12.34'}]};
 const created=await request('/mobile/orders',{method:'POST',body});assert.equal(created.status,200,JSON.stringify(created.body));
 assert.equal(created.body.order.orderAmount,'37.02');assert.equal(f.readTable('sales_order')[0].order_amount,3702);assert.equal(f.readTable('goods')[0].stock,17);
 const repeated=await request('/mobile/orders',{method:'POST',body});assert.equal(repeated.status,200,JSON.stringify(repeated.body));assert.equal(f.readTable('sales_order').length,1);
 const noProtocol=await request('/mobile/orders',{method:'POST',body:{...body,clientOrderId:'old-format',amountFormatVersion:undefined}});assert.equal(noProtocol.status,426);assert.equal(f.readTable('goods')[0].stock,17);
 const invalid=await request('/mobile/orders',{method:'POST',body:{...body,clientOrderId:'bad-precision',confirmedTotal:'37.021'}});assert.notEqual(invalid.status,200);assert.equal(f.readTable('sales_order').length,1);
 const deleted=await request('/mobile/orders/'+created.body.order.orderNo,{method:'DELETE'});assert.equal(deleted.status,200,JSON.stringify(deleted.body));
 if(f.readTable('goods')[0].stock!==20)console.log('STOCK_EVIDENCE',f.root,JSON.stringify({response:deleted.body,rows:(await s.queryDatabaseList({module:'goodsManage'})).rows.map(row=>({id:row.id,stock:row.stock}))}));
 assert.equal(f.readTable('goods')[0].stock,20);
 if(process.argv.includes('--ui')) {
   // Browser plugin not available: use the existing local Playwright/Chrome
   // runtime against this isolated HTTPS server only.
   const fs=require('node:fs'),{chromium}=require('../vendor/test-runner/node_modules/playwright');
   const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
   if(!executablePath)throw new Error('TEST_ENVIRONMENT: no installed browser for mobile UI verification');
   browser=await chromium.launch({headless:true,executablePath});
   const context=await browser.newContext({ignoreHTTPSErrors:true,locale:'zh-CN',reducedMotion:'reduce',viewport:{width:1180,height:820}});
   await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
   page=await context.newPage();page.setDefaultTimeout(15000);const errors=[],submissions=[];
   page.on('pageerror',error=>errors.push(error.message));
   page.on('request',request=>{if(request.method()==='POST' && new URL(request.url()).pathname==='/mobile/orders')submissions.push(request.postDataJSON());});
   await page.goto(`https://127.0.0.1:${status.port}/mobile/`);
   await page.locator('#confirmCompanyEntry').click();
   await page.locator('input[name=account]').fill('Mobile buyer');await page.locator('input[name=password]').fill('123456');
   await page.locator('#loginForm button[type=submit]').click();await page.locator('.app-shell').waitFor();
   await page.locator(`[data-add='${goods.id}']`).click();
   await page.locator('#submitOrder').click();await page.locator('#confirmOk').click();
   await page.waitForFunction(()=>document.querySelector('.order-card')?.innerText.includes('12.34'));
   assert.equal(submissions[0].confirmedTotal,'12.34');assert.equal(submissions[0].items[0].confirmedUnitPrice,'12.34');
   const config=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
   await historicalNgn();
   await page.goto(`https://127.0.0.1:${status.port}/mobile/`);
   if(await page.locator('#confirmCompanyEntry').isVisible())await page.locator('#confirmCompanyEntry').click();
   await page.locator('#loginForm').waitFor({state:'visible'});
   await page.locator('input[name=account]').fill('Mobile buyer');await page.locator('input[name=password]').fill('123456');
   await page.locator('#loginForm button[type=submit]').click();await page.locator('.app-shell').waitFor();await page.locator('button[data-view=orders]').click();
   await page.waitForFunction(()=>document.querySelector('.order-card')?.innerText.includes('$ 12.34'));
   await page.setViewportSize({width:390,height:844});
   await page.screenshot({path:path.join(f.root,'mobile-usd-order.png')});
   assert.deepEqual(errors,[]);console.log('MONEY_V2_MOBILE_UI_PASS');
 }
 const currencyConfig=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
 if(currencyConfig.value!=='NGN')await historicalNgn();
 const other=await act('desktop-customer-save',{name:'Other buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
 await s.mutateFinanceInDatabase('desktop-finance-account-save',{name:'Naira bank',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01',actorId:1});
 await s.mutateFinanceInDatabase('desktop-finance-link-toggle',{enabled:1,actorId:1});
 const accountId=f.readTable('finance_account').find(row=>row.currency==='NGN').id;
 for(const [id,amount] of [[customer.id,'12050'],[other.id,'250']])await s.mutateCustomerFundsInDatabase('desktop-customer-funds-receive',{
   actorId:1,customerId:id,accountId,amount,requestId:`mobile-read-funds-${id}`,ledgerGeneration:f.readTable('app_meta').find(row=>row.key==='ledger_generation').value,
   expectedLedgerRevision:f.readTable('dashboard_revision')[0].revision});
 data=await s.loadState();
 const ownFunds=await request('/mobile/customer-funds?customerId='+other.id);
 assert.equal(ownFunds.status,200,JSON.stringify(ownFunds.body));assert.equal(ownFunds.body.customer.id,customer.id);
 assert.equal(ownFunds.body.summary.prepayment,'12050');assert.equal(ownFunds.body.readOnly,true);assert.equal(ownFunds.body.accounts,undefined);
 const forbiddenWrite=await request('/mobile/customer-funds',{method:'POST',body:{amount:'12050',customerId:customer.id}});assert.equal(forbiddenWrite.status,404);
 if(page) {
   await page.locator('button[data-view=me]').click();await page.locator('#customerFundsBtn').click();
   await page.waitForFunction(()=>document.querySelector('#customerFundsPanel')?.innerText.includes('12,050'));
   assert(await page.locator('#customerFundsBtn').evaluate(node=>node.getBoundingClientRect().height<90),'funds shortcut must not wrap its text into a vertical column');
   assert.match(await page.locator('#customerFundsPanel').innerText(),/仅供查看|View only/);
   assert.equal(await page.locator('#customerFundsPanel input').count(),0);
   await page.locator('#customerFundsPanel').scrollIntoViewIfNeeded();
   await page.screenshot({path:path.join(f.root,'mobile-funds-readonly.png')});
 }
 console.log('MONEY_V2_MOBILE_PASS',native?'native':'sqljs',f.root);
})().catch(async error=>{console.error(error.stack);if(page){console.error(await page.locator('body').innerText());await page.screenshot({path:path.join(evidenceRoot,'mobile-failed.png')});}process.exitCode=1;}).finally(async()=>{await browser?.close();await server?.stop();});
