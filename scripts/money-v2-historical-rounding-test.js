const assert=require('node:assert/strict');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  let goodsId,categoryId;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native,beforeMigration:async store=>{
    const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
    categoryId=(await action('desktop-goods-category-save',{name:'Historical price'})).id;
    await action('desktop-sales-rep-save',{name:'Rep',baseSalary:0,commissionRate:0.1});
    await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep'});
    goodsId=(await action('desktop-goods-save',{categoryId,name:'Old',size:'8',color:'NATURE',originalPrice:51,stock:10})).id;
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId,quantity:1}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:51,collection:true,actor:'admin'});
    const backup=await store.queryBusinessBackupSnapshot();
    return {currencyResolutions:Object.fromEntries(backup.snapshot.modules.business.tables.sales_rep_salary_history.map(row=>[`sales_rep_salary_history:${row.id}`,'USD']))};
  }});
  const {store}=f;
  const before=await store.queryDatabaseStats({module:'salesRepStats',filters:{currencyCode:'USD'}});
  assert.equal(before.rows[0].commissionAmount,500,'legacy 5.1 USD commission keeps its 5 USD posting policy after storage conversion');
  const goods=await store.mutateActionInDatabase('desktop-goods-save',{categoryId,name:'New',size:'10',color:'NATURE',originalPrice:'0.50',stock:10,actor:'admin'});
  const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:1}],actor:'admin'})).order;
  await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:'0.50',collection:true,actor:'admin'});
  const after=await store.queryDatabaseStats({module:'salesRepStats',filters:{currencyCode:'USD'}});
  assert.equal(after.rows[0].commissionAmount,505,'new 0.05 USD commission cannot reprice the historical 5 USD');
  console.log('MONEY_V2_HISTORICAL_ROUNDING_PASS');console.log('Evidence: '+f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
