'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
if(!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  const fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native:true});
  const store=fixture.store,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const category=await action('desktop-goods-category-save',{name:'AI Entity'});
  await action('desktop-sales-rep-save',{name:'Entity Rep',baseSalary:'0',commissionRate:0});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Entity Item',size:'8',color:'NATURE',originalPrice:'10.00',stock:100});
  for(const [index,name]of ['顾客甲','顾客乙'].entries()){
    await action('desktop-customer-save',{name,salesRep:'Entity Rep'});
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:name,items:[{goodsId:goods.id,quantity:index+1}],...actor})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:'0.00',collection:true,...actor});
  }
  const build=require('../src/ai-context').buildAiBusinessBundle,full=await store.loadState(),thin=await store.queryRuntimeState();
  const requests=[];
  const argumentsFor=state=>({question:'顾客甲客户账目总额多少',requestedScope:{module:'customerAccounts'},state,
    session:{access:{admin:true,dataScope:'all'}},can:()=>true,queryList:store.queryDatabaseList,
    queryStats:options=>{requests.push(options);return store.queryDatabaseStats(options);}});
  const before=await build(argumentsFor(full)),after=await build(argumentsFor(thin));
const directory=require('./test-evidence-path').validationPath('business');fs.mkdirSync(directory,{recursive:true});
  const evidencePath=path.join(directory,'ai-thin-context-'+Date.now().toString(36)+'.json');
  fs.writeFileSync(evidencePath,JSON.stringify({root:fixture.root,thin:{runtimeOnly:thin.__runtimeOnly,customers:thin.customers.length},before,after,requests},null,2));
  console.log('Evidence:',evidencePath);
  assert.deepEqual(after.context.modules.customerAccounts.result,before.context.modules.customerAccounts.result,'A named-customer AI question must not widen to every customer when runtime arrays are empty');
  const year=String(new Date().getFullYear());
  const annual=await build({...argumentsFor(thin),question:'销售代表统计',requestedScope:{module:'salesRepStats',filters:{startDate:year+'-01-01',endDate:year+'-12-31'}}});
  fs.writeFileSync(evidencePath,JSON.stringify({root:fixture.root,thin:{runtimeOnly:thin.__runtimeOnly,customers:thin.customers.length},before,after,annual,requests},null,2));
  assert.equal(annual.context.modules.salesRepStats.result.total,1,'Twelve monthly pages for one representative must not become twelve representatives');
  console.log('AI_THIN_CONTEXT_INDEPENDENT_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
