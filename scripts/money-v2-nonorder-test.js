const assert=require('node:assert/strict');
const native=process.argv.includes('--native'),legacy=process.argv.includes('--legacy');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
 let legacySample;
 const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native,beforeMigration:legacy?async store=>{
   const act=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin'});
   const c=await act('desktop-goods-category-save',{name:'Legacy samples'});await act('desktop-sales-rep-save',{name:'Rep',baseSalary:0,commissionRate:0});
   await act('desktop-customer-save',{name:'Buyer',salesRep:'Rep'});const g=await act('desktop-goods-save',{categoryId:c.id,name:'Sample',size:'8',color:'NATURE',originalPrice:12,stock:10});
   legacySample=await act('desktop-sample-save',{customer:'Buyer',salesRep:'Rep',owner:'admin',items:[{goodsId:g.id,quantity:2,unitPrice:12}]});
   const unconfirmed=require('../src/store/money-migration').planMoneyMigration(await store.queryBusinessBackupSnapshot(),{confirmSingleCurrencyLegacy:true});
   assert.equal(unconfirmed.canConvert,false,'missing historical sample currency must still require explicit evidence');
   return {currencyResolutions:{[`sample_record:${legacySample.row.id}`]:'USD'}};
 }:null});
 const s=f.store,act=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
 if(legacy){const row=JSON.parse(f.readTable('sample_record')[0].payload_json);assert.equal(row.currencyCode,'USD');assert.equal(row.items[0].unitPrice,1200);assert.equal(row.items[0].amount,2400);assert.equal(f.readTable('sample_record_item')[0].amount,2400);console.log('MONEY_V2_SAMPLE_MIGRATION_PASS',native?'native':'sqljs',f.root);return;}
 const category=await act('desktop-goods-category-save',{name:'Non-order'});await act('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
 await act('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
 const goods=await act('desktop-goods-save',{categoryId:category.id,name:'Sample',size:'8',color:'NATURE',originalPrice:'12.34',stock:10});
 const saved=await act('desktop-sample-save',{customer:'Buyer',salesRep:'Rep',owner:'admin',items:[{goodsId:goods.id,quantity:2,unitPrice:'12.34'}]});
 let sample=JSON.parse(f.readTable('sample_record')[0].payload_json);
 assert.equal(sample.items[0].amount,2468);assert.equal(sample.currencyCode,'USD');assert.equal(f.readTable('goods')[0].stock,8);
 const config=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
 await assert.rejects(act('desktop-system-record-save',{...config,entity:'configs',value:'NGN'}),{code:'BUSINESS_CURRENCY_LOCKED'});
 require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(f.file,'NGN');
 await act('desktop-sample-save',{id:sample.id,sampleNo:sample.sampleNo,customer:'Buyer',salesRep:'Rep',owner:'admin',items:[{goodsId:goods.id,quantity:1,unitPrice:'12.34'}]});
 sample=JSON.parse(f.readTable('sample_record')[0].payload_json);assert.equal(sample.items[0].amount,1234);assert.equal(sample.currencyCode,'USD');
 await assert.rejects(act('desktop-sample-save',{customer:'Buyer',salesRep:'Rep',owner:'admin',items:[{goodsId:goods.id,quantity:1}]}),{code:'GOODS_CURRENCY_CONFIGURATION_REQUIRED'});
 await act('desktop-sample-delete',{id:sample.id,sampleNo:sample.sampleNo});assert.equal(f.readTable('goods')[0].stock,10);
 await act('desktop-inventory-save',{isRestock:true,asDraft:true,owner:'admin',items:[{goodsId:goods.id,quantity:3,boxNo:'Box A'}]});
 const inventory=JSON.parse(f.readTable('inventory_move')[0].payload_json);assert.equal(inventory.currencyCode,'NGN');assert.equal(f.readTable('goods')[0].stock,10);
 await act('desktop-inventory-submit',{id:inventory.id,orderNo:inventory.orderNo});assert.equal(f.readTable('goods')[0].stock,13);
 const backup=await s.queryBusinessBackupSnapshot();await s.importStateAndAiSnapshot(null,null,null,backup.snapshot);
 assert.equal(f.readTable('goods')[0].stock,13);console.log('MONEY_V2_NONORDER_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
