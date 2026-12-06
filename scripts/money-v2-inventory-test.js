const assert=require('node:assert/strict');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
 const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native}),s=f.store;
 const act=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
 const category=await act('desktop-goods-category-save',{name:'Valuation'});
 const usd=await act('desktop-goods-save',{categoryId:category.id,name:'Dollar',size:'8',color:'NATURE',originalPrice:'12.34',stock:3,warn:5});
 const config=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
 await act('desktop-system-record-save',{...config,entity:'configs',value:'NGN'});
 await act('desktop-goods-save',{categoryId:category.id,name:'Naira',size:'10',color:'NATURE',originalPrice:'1000',stock:2,warn:5});
 const wire=require('../src/shared/money-wire');
 for(const module of ['inventorySituation','inventoryWarn']) {
   const result=await s.queryDatabaseStats({module,page:999,pageSize:20});
   assert.equal(result.page,1);assert.equal(result.summary.value,null);assert.equal(result.summary.stock,5);
   assert.deepEqual(result.summary.byCurrency.map(row=>[row.currencyCode,row.value]),[['NGN',200000],['USD',3702]]);
   const encoded=wire.envelope(result,'NGN');assert.equal(encoded.summary.byCurrency.find(row=>row.currencyCode==='USD').value,'37.02');
   if(module==='inventorySituation'){assert.equal(encoded.rows.find(row=>row.currencyCode==='USD').stockByColor.NATURE,3);assert.equal(encoded.rows.find(row=>row.currencyCode==='USD').value,'37.02');}
 }
 const encodedMap=wire.envelope({currencyCode:'USD',amountFields:['value'],value:1234,stockByColor:{amount:3,price:4},warnByColor:{amount:5}},'NGN');
 assert.equal(encodedMap.value,'12.34');assert.deepEqual(encodedMap.stockByColor,{amount:3,price:4});
 for(const module of ['inventorySituation','inventoryWarn']) {
   const empty=await s.queryDatabaseStats({module,filters:{product:'No matching goods'},page:1,pageSize:20});
   assert.equal(empty.total,0);assert.equal(empty.rows.length,0);assert.equal(empty.summary.stock,0);
 }
 const ai=require('../src/ai-context');
 const bundle=await ai.buildAiBusinessBundle({question:'库存价值',requestedScope:{module:'inventorySituation'},state:await s.loadState(),session:{access:{admin:true,dataScope:'all'}},queryList:s.queryDatabaseList,queryStats:s.queryDatabaseStats,can:()=>true});
 assert.match(ai.formatTrustedFactBlock(bundle.facts),/USD 37\.02/);
 const dictionary=f.readTable('dictionary').find(row=>row.code==='wig_color');
 for(const color of ['__proto__','currencyCode']) {
   await act('desktop-dictionary-item-save',{dictId:dictionary.id,name:color,code:color});
   await act('desktop-goods-save',{categoryId:category.id,name:'Special color',size:'12',color,originalPrice:'1000',stock:3,warn:5});
 }
 const colored=await s.queryDatabaseStats({module:'inventorySituation',page:1,pageSize:20});
 const special=colored.rows.find(row=>row.name.includes('Special color'));
 assert.equal(special.stockByColor.__proto__,3);assert.equal(special.stockByColor.currencyCode,3);assert.equal(special.currencyCode,'NGN');
 assert.equal(wire.envelope(colored,'NGN').rows.find(row=>row.name.includes('Special color')).stockByColor.__proto__,3);
 const old=JSON.parse(f.readTable('goods').find(row=>row.id===usd.id).payload_json);
 await act('desktop-system-record-save',{...config,entity:'configs',value:'USD'});
 await act('desktop-goods-save',{...old,originalPrice:'45035996273704.96',price:'45035996273704.96',stock:3});
 await assert.rejects(s.queryDatabaseStats({module:'inventorySituation',page:1,pageSize:20}),/范围|无损|SQL function|user-defined/);
 console.log('MONEY_V2_INVENTORY_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
