const assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),Module=require("node:module"),{spawnSync}=require("node:child_process");
const native=process.argv.includes("--native"), selected=process.argv.find(arg=>arg.startsWith("--case="))?.slice(7);
if(native&&!process.versions.electron){const r=spawnSync(require("../vendor/test-runner/node_modules/electron"),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},windowsHide:true,stdio:"inherit"});process.exit(r.status??1);}
if(!selected){for(const name of [...["disabled","product_monthly","monthly_tier","order_tier_instant","monthly_tier_instant","advanced"].map(mode=>`setup:${mode}`),"lifecycle","backup"]){const r=spawnSync(process.execPath,[__filename,`--case=${name}`,...(native?["--native"]:[])],{env:process.env,windowsHide:true,stdio:"inherit"});if(r.status!==0)process.exit(r.status??1);}process.exit(0);}
const root=fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-ngn-business-"));
process.env.BUSINESS_MANAGER_USER_DATA=root;process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES="1";process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE=native?"0":"1";
const originalLoad=Module._load;Module._load=function(name,...args){return name==="electron"?{app:{getPath:()=>root}}:originalLoad.call(this,name,...args);};
const store=require("../src/store"),shared=require("../src/shared/mobile-order");
const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:"admin"});
const backup=async()=> (await store.queryBusinessBackupSnapshot()).snapshot;
(async()=>{
 let state=await store.loadState();
 if(selected.startsWith("setup")){
  await action("desktop-onboarding-start",{mode:"new"});
  const draft=await store.mutateCustomerCommissionInDatabase("desktop-commission-preset-apply",{mode:selected.split(":")[1]||"disabled",actor:"admin"});
  const category=await action("desktop-goods-category-save",{name:"NGN test"});
  const goods=await action("desktop-goods-save",{name:"Product",categoryId:category.id,size:"8",color:"NATURE",originalPrice:1000,discount:1,stock:5});
  await action("desktop-sales-rep-save",{name:"Seller",commissionRate:0,baseSalary:0});await action("desktop-customer-save",{name:"Customer",salesRep:"Seller"});
  const returned={customer:"Customer",salesRep:"Seller",priceOverrideReason:"核对首次配置前的无原单退货",items:[{goodsId:goods.id,quantity:1,unitPrice:1000}]};
  const before=await backup();await assert.rejects(action("desktop-return-save",returned),{code:"COMMISSION_SETUP_REQUIRED"});assert.deepEqual((await backup()).modules,before.modules);
  // Reproduce a pre-fix standalone return through the legacy in-memory mutator
  // in the explicitly isolated fixture API; the production entry above rejects it.
  state=await store.loadState();shared.applyDesktopReturnSaveMutation(state,returned);await store.saveState(state,{fixtureReset:true});
  const legacy=await backup();
  const preview=await store.mutateHistoryRepairInDatabase("desktop-history-repair-preview",{issueKey:"commission-setup:1",historyRepairAuthorized:true,actor:"admin"});
  assert.equal(preview.canApply,true,JSON.stringify(preview));assert.equal(preview.proposal.versionId,draft.versionId);
  const result=await store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{previewId:preview.previewId,evidenceHash:preview.evidenceHash,historyRepairAuthorized:true,actor:"admin"});
  assert(fs.existsSync(result.backupPath));
  const after=await backup();assert.deepEqual(after.modules.business.tables.return_order,legacy.modules.business.tables.return_order);
  assert.deepEqual(after.modules.business.tables.goods,legacy.modules.business.tables.goods);
  await store.mutateDesktopOrderCreateInDatabase({customer:"Customer",salesRep:"Seller",items:[{goodsId:goods.id,quantity:1}]});
 }else{
  const customer=state.customers[0],goods=state.goods[0],rep=state.salesReps[0];
  await action("desktop-goods-save",{...goods,originalPrice:1000,price:1000,discount:1,stock:100});
  const order=(await store.mutateDesktopOrderCreateInDatabase({customer:customer.name,salesRep:rep.name,items:[{goodsId:goods.id,quantity:1}]})).order;
  if(selected==="lifecycle"){
   await store.mutateDesktopOrderSaveInDatabase({...order,items:order.items.map(item=>({...item,quantity:2,amount:2000}))});
   state=await store.loadState();const before=await backup();
   await assert.rejects(store.mutateMobileOrderDeleteInDatabase({type:"customer",id:customer.id,name:customer.name},order.orderNo,{receiverId:"ngn-test",ledgerIdentity:state.settings.mobileLedgerIdentity}),/后续操作/);
   assert.deepEqual((await backup()).modules,before.modules);
   await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,parts:{cashAmount:2000},collection:true,method:"现金"});
   await store.mutateDesktopOrderDeleteInDatabase({orderNo:order.orderNo,reason:"regression"});
   const period=require("../src/shared/customer-commission").businessPeriod(new Date(),"Africa/Lagos");
   const stats=()=>store.queryDatabaseStats({module:"salesRepStats",filters:{period},page:1,pageSize:100});
   const prior=(await stats()).rows.find(row=>row.salesRep===rep.name||row.name===rep.name);
   await action("desktop-sales-rep-save",{...rep,name:rep.name+" renamed"});const next=(await stats()).rows.find(row=>row.salesRep===rep.name+" renamed"||row.name===rep.name+" renamed");
   assert(prior&&next);for(const key of Object.keys(prior).filter(key=>typeof prior[key]==="number"))assert.equal(next[key],prior[key],key);
  }else{
   await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,parts:{cashAmount:1000},collection:true,method:"现金"});
   state=await store.loadState();const row=state.orders.find(row=>row.orderNo===order.orderNo);
   // Recorded v0.1.3 output: NGN1000 at0.15% yields raw1.5, posted0.
   row.paymentRecords[0].allocations[0].commissionAmount=1.5;
   await store.saveState(state,{fixtureReset:true});const saved=await backup();
   assert(saved.modules.business.tables.order_payment_item_allocation.some(row=>row.commission_amount===1.5));
   await store.importStateAndAiSnapshot(saved.data,saved.ai,null,saved);
   assert.deepEqual((await backup()).modules.business.tables.order_payment_item_allocation,saved.modules.business.tables.order_payment_item_allocation);
  }
 }
 console.log(`NGN_BUSINESS_PASS ${selected} ${native?"native":"sqljs"}`);
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>console.log(`Evidence: ${root}`));
