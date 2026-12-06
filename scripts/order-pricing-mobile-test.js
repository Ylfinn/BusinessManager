const assert=require('node:assert/strict'),fs=require('node:fs'),https=require('node:https'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
let server,browser;
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),{store}=f,admin={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...admin});
  const category=await action('desktop-goods-category-save',{name:'Mobile price'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  const customer=await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'200',stock:100,customerCommissionRate:0});
  let state=await store.loadState();await store.persistStartupSecurityInDatabase(state.users,state.users,false);state=await store.loadState();
  server=require('../src/mobile-server').createMobileServer({getState:()=>state,securityRoot:path.join(f.root,'mobile-security'),installationId:'pricing-mobile-test',listenHost:'127.0.0.1',listenPort:0,
    queryDatabaseList:store.queryDatabaseList,queryDatabaseDetail:store.queryDatabaseDetail,
    mutateState:async(name,_callback,context)=>{const result=name==='mobile-order'?await store.mutateMobileOrderCreateInDatabase(context.actor,context.payload,context.identity):await store.mutateMobileOrderDeleteInDatabase(context.actor,context.orderNo,context.identity);state=await store.loadState();return result;}});
  const status=await server.start();let token='',identity={};
  const request=(route,{method='GET',body}={})=>new Promise((resolve,reject)=>{
    const headers={'content-type':'application/json','x-mobile-money-format':'2',...(token?{authorization:'Bearer '+token}:{}),
      ...(identity.receiverId?{'x-mobile-receiver-id':identity.receiverId,'x-mobile-ledger-id':identity.ledgerIdentity}:{})};
    const req=https.request({hostname:'127.0.0.1',port:status.port,path:route,method,headers,rejectUnauthorized:false},response=>{let body='';response.on('data',chunk=>body+=chunk);response.on('end',()=>resolve({status:response.statusCode,data:JSON.parse(body)}));});req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  const config=(await request('/mobile/public-config')).data;identity={receiverId:config.receiverId,ledgerIdentity:config.ledgerIdentity};
  const login=await request('/mobile/auth/login',{method:'POST',body:{...identity,clientVersion:4,loginType:'customer',account:'Buyer',password:'123456'}});assert.equal(login.status,200);token=login.data.token;
  const body={...identity,submissionProtocol:4,amountFormatVersion:2,clientOrderId:'priced-mobile-original',customerId:customer.id,confirmedCurrency:'NGN',confirmedTotal:'600',items:[{goodsId:goods.id,quantity:3,confirmedUnitPrice:'200'}]};
  const created=await request('/mobile/orders',{method:'POST',body});assert.equal(created.status,200,JSON.stringify(created));const orderNo=created.data.order.orderNo;
  const pricing={order:{kind:'amount',value:'100'}},preview=(await store.queryDatabaseDetail({...admin,module:'orderPricingPreview',businessNo:orderNo,pricing})).row;
  await store.mutateOrderPricingInDatabase({...admin,orderNo,pricing,operationId:'mobile-pricing-admin-001',reason:'Agreed price by administrator',previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision});
  // Deliberately keep getState's old order view: the final DELETE transaction
  // must discover the new price audit even when the mobile page has not refreshed.
  const before=f.readTable('goods')[0].stock;
  assert.equal((await request('/mobile/orders/'+orderNo,{method:'DELETE'})).status,409);
  assert.equal(f.readTable('goods')[0].stock,before);
  const detail=(await request('/mobile/orders/'+orderNo)).data.order;
  assert.equal(detail.orderAmount,'500.00');assert.equal(detail.items[0].unitPrice,'200.00');
  assert.equal(detail.items[0].linePriceAmount,'600.00');assert.equal(detail.items[0].orderDiscountAllocated,'100.00');assert.equal(detail.items[0].amount,'500.00');
  const forged=await request('/mobile/orders',{method:'POST',body:{...body,clientOrderId:'forged-price',confirmedTotal:'500',pricing}});
  assert.notEqual(forged.status,200);assert.equal(f.readTable('sales_order').length,1);
  state=await store.loadState();
  if(process.argv.includes('--ui')) {
    const {chromium}=require('../vendor/test-runner/node_modules/playwright');
    const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
    if(!executablePath)throw new Error('TEST_ENVIRONMENT: browser missing');
    browser=await chromium.launch({headless:true,executablePath});const page=await browser.newPage({ignoreHTTPSErrors:true,viewport:{width:390,height:844},locale:'zh-CN'}),errors=[];
    page.on('pageerror',error=>errors.push(error.message));await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
    await page.goto(`https://127.0.0.1:${status.port}/mobile/`);await page.locator('#confirmCompanyEntry').click();
    await page.locator('input[name=account]').fill('Buyer');await page.locator('input[name=password]').fill('123456');await page.locator('#loginForm button[type=submit]').click();await page.locator('.app-shell').waitFor();
    await page.locator('button[data-view=orders]').click();await page.locator(`[data-detail="${orderNo}"]`).click();
    await page.locator('.detail-items').waitFor();const text=await page.locator('.detail-items').innerText();assert.match(text,/600/);assert.match(text,/100/);assert.match(text,/500/);
    await page.screenshot({path:path.join(f.root,'mobile-pricing.png')});assert.deepEqual(errors,[]);
  }
  console.log('ORDER_PRICING_MOBILE_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;}).finally(async()=>{await browser?.close();await server?.stop();});
