const assert=require('node:assert/strict');const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),s=f.store;
  const action=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  for(const name of ['Source rep','Target rep'])await action('desktop-sales-rep-save',{name,baseSalary:'0',commissionRate:0});
  const source=await action('desktop-customer-save',{name:'Source',salesRep:'Source rep',returnBalance:'0',commissionBalance:'0'});
  const target=await action('desktop-customer-save',{name:'Target',salesRep:'Target rep',returnBalance:'0',commissionBalance:'0'});
  const category=await action('desktop-goods-category-save',{name:'Merge test'}),goods=await action('desktop-goods-save',{name:'Item',categoryId:category.id,size:'8',color:'NATURE',originalPrice:'1000',stock:10});
  const order=(await s.mutateDesktopOrderCreateInDatabase({customer:'Source',items:[{goodsId:goods.id,quantity:1}],actor:'admin'})).order;
  await s.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:'0',collection:true,actor:'admin',actorId:1});
  await s.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge',{sourceCustomerId:source.id,targetCustomerId:target.id,actorId:1,actor:'admin',reason:'Verified identical customer'});
  const query=actor=>s.queryDatabaseList({module:'mobileCustomers',actor,filters:{customerId:target.id,currencyCode:'NGN'}});
  const admin=await query({type:'user',salesRepScope:null,capabilities:{canViewCustomers:true}});
  assert.equal(admin.rows[0].arrearsAmount,100000,'a merged account must include its original financially effective debt');
  assert.equal(admin.rows[0].recentOrders[0].orderNo,order.orderNo);
  const customer=await query({type:'customer',id:target.id,name:'Target'});assert.equal(customer.rows[0].arrearsAmount,100000);
  const limited=await query({type:'user',salesRepScope:['Target rep'],capabilities:{canViewCustomers:true}});
  assert.equal(limited.rows[0].arrearsAmount,0,'ownership transfer must not grant historical sales scope');assert.equal(limited.rows[0].recentOrders.length,0);
  console.log('MONEY_V2_MOBILE_MERGE_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
