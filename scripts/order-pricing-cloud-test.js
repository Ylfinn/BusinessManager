const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Miniflare}=require('./miniflare-test-runtime');
const {unstable_splitSqlQuery:split}=require('../cloud/worker/node_modules/wrangler');
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN'}),{store}=f,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const category=await action('desktop-goods-category-save',{name:'Cloud negotiated goods'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'200',stock:100,customerCommissionRate:0});
  const input={...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:3}],pricing:{order:{kind:'amount',value:'100'}}};
  const price=(await store.queryDatabaseDetail({module:'orderPricingPreview',...input})).row;
  const order=(await store.mutateDesktopOrderCreateInDatabase({...input,reason:'Cloud net value',operationId:'cloud-pricing-create-001',expectedDatabaseRevision:price.databaseRevision,previewFingerprint:price.previewFingerprint})).order;
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'300',collection:true});
  let remotePricing=false,calls=0;
  const sync=new(require('../src/cloud-dashboard-sync').CloudDashboardSync)({queryDatabaseBootstrap:store.queryDatabaseBootstrap,queryLedgerGeneration:store.queryLedgerGeneration,
    cloudService:{config:{apiBaseUrl:'https://isolated.invalid'},secure:{account:{id:'a'},accessToken:'isolated'},request:async()=>{calls++;return {moneyCapabilities:{amountFormatVersions:[1,2],orderPricingVersions:remotePricing?[1,2]:[1]}};}}});
  await assert.rejects(sync.assertMoneyCompatibility(),{code:'DASHBOARD_PRICING_UPGRADE_REQUIRED'});
  remotePricing=true;await sync.assertMoneyCompatibility();await sync.assertMoneyCompatibility();assert.equal(calls,2,'valid capability is reused on idle rounds');
  const source=await store.createDashboardSalesProjection({referenceDate:new Date().toISOString().slice(0,10)});
  assert.equal(source.manifest.orderPricingVersion,2);
  const month=source.manifest.scopes.find(row=>row.kind==='month');assert.equal(month.summary.orderAmount,'500.00');assert.equal(month.summary.paidAmount,'300.00');
  const mf=new Miniflare({modules:true,modulesRules:[{type:'ESModule',include:['**/*.js','**/*.mjs']}],scriptPath:path.resolve('cloud/worker/src/__pricing-test.js'),
    script:`import {syncSalesProjection,querySalesProjection} from './dashboard-sales.js';
      import {supportsOrderPricing} from './dashboard-money.js';
      export default {async fetch(request,env){try{const url=new URL(request.url);if(url.pathname==='/capability')return Response.json({supported:await supportsOrderPricing(env)});
        const value=request.method==='POST'?await syncSalesProjection(env,request.headers.get('x-account')||'a',await request.json(),env.DB.prepare('INSERT INTO nonce(id) VALUES(?)').bind(crypto.randomUUID()),'',2,2)
          :await querySalesProjection(env,request.headers.get('x-account')||'a',url.pathname.slice(1),url.searchParams);
        return Response.json(value);}catch(error){return Response.json({error:error.code||error.message},{status:error.status||500});}}};`,
    compatibilityDate:'2026-07-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB']});
  try{
    const db=await mf.getD1Database('DB');
    await db.batch([db.prepare('CREATE TABLE account(id TEXT PRIMARY KEY)'),db.prepare('CREATE TABLE nonce(id TEXT PRIMARY KEY)'),db.prepare('CREATE TABLE dashboard_tenant(account_id TEXT PRIMARY KEY)'),db.prepare("INSERT INTO account VALUES('a'),('b')")]);
    for(const file of ['0013_dashboard_sales_projection.sql','0020_dashboard_money_v2.sql'])for(const sql of split(fs.readFileSync(path.join('cloud/worker/migrations',file),'utf8')))await db.prepare(sql).run();
    assert.equal((await (await mf.dispatchFetch('http://localhost/capability')).json()).supported,false);
    const uploadId='sp-'+source.manifest.hash;
    const call=async body=>{const response=await mf.dispatchFetch('http://localhost/',{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}});return {status:response.status,data:await response.json()};};
    assert.equal((await call({op:'begin',uploadId,manifest:source.manifest})).data.error,'DASHBOARD_PRICING_UPGRADE_REQUIRED');
    for(const sql of split(fs.readFileSync('cloud/worker/migrations/0024_dashboard_order_pricing.sql','utf8')))await db.prepare(sql).run();
    assert.equal((await (await mf.dispatchFetch('http://localhost/capability')).json()).supported,true);
    const corrupt=structuredClone(source.manifest);delete corrupt.orderPricingVersion;
    assert.notEqual((await call({op:'begin',uploadId,manifest:corrupt})).status,200,'pricing capability participates in the signed manifest hash');
    assert.equal((await call({op:'begin',uploadId,manifest:source.manifest})).status,200);
    assert.equal((await call({op:'commit',uploadId})).data.error,'DASHBOARD_SALES_INCOMPLETE');
    for(const scope of source.manifest.scopes)for(let index=0;index<scope.chunkHashes.length;index++)assert.equal((await call({op:'chunks',uploadId,chunks:[{scopeKey:scope.key,chunkIndex:index,rows:source.readChunk(scope.key,index)}]})).status,200);
    assert.equal((await call({op:'commit',uploadId})).status,200);
    assert.equal((await call({op:'commit',uploadId})).data.duplicate,true);
    const result=await (await mf.dispatchFetch('http://localhost/salesRanking?periodMode=total&currencyCode=NGN')).json();
    assert.equal(result.data.rows[0].salesAmount,'500.00');
    assert.equal((await db.prepare("SELECT sales_amount_minor FROM dashboard_sales_item_period WHERE account_id='a' AND scope_key LIKE 'month:%'").first()).sales_amount_minor,50000);
    assert.equal((await db.prepare("SELECT order_pricing_version FROM dashboard_sales_projection_state WHERE account_id='a'").first()).order_pricing_version,2);
    assert.equal(await (await mf.dispatchFetch('http://localhost/salesRanking?periodMode=total&currencyCode=NGN',{headers:{'x-account':'b'}})).json(),null);
    console.log('ORDER_PRICING_CLOUD_PASS',f.root);
  }finally{source.close();await mf.dispose();}
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
