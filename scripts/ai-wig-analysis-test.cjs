'use strict';
const assert=require('node:assert/strict');
if(!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
 const native=!process.argv.includes('--builtin'),f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),store=f.store;
 const actor={actor:'admin',actorId:1},action=(name,payload)=>store.mutateActionInDatabase(name,{...actor,...payload});
 const category=await action('desktop-goods-category-save',{name:'raw stw'});
 await action('desktop-sales-rep-save',{name:'Test rep',baseSalary:'0',commissionRate:0});await action('desktop-customer-save',{name:'Test buyer',salesRep:'Test rep'});
 const goods=[];
 for(const [size,color,qty]of [['18','NATURE',2],['20','NATURE',3],['20','613',4]]){
  const item=await action('desktop-goods-save',{categoryId:category.id,name:'raw stw',size,color,originalPrice:'1000',stock:50,warn:60});goods.push(item);
  const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Test buyer',items:[{goodsId:item.id,quantity:qty}]})).order;
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'0',collection:true});
 }
 const ai=require('../src/ai-context'),state=await store.queryRuntimeState(),base={state,session:{access:{admin:true,dataScope:'all'}},can:()=>true,queryList:store.queryDatabaseList,queryStats:store.queryDatabaseStats};
 const family=await ai.buildAiBusinessBundle({...base,question:'本月 raw stw 假发卖得怎么样？'});
 assert.equal(family.context.modules.merchandisingStats.result.rows.length,3,'family must include all lengths and colors');
 assert.equal(family.queryState.filters.merchandisingStats.goodsId,undefined,'no arbitrary SKU');
 const dimensions=await ai.buildAiBusinessBundle({...base,question:'本月 raw stw 20英寸 NATURE 卖了多少？'});
 assert.equal(dimensions.context.modules.merchandisingStats.result.rows.length,1);assert.equal(dimensions.queryState.filters.merchandisingStats.size,'20');assert.equal(dimensions.queryState.filters.merchandisingStats.color,'NATURE');
 assert.equal(dimensions.context.modules.merchandisingStats.result.rows[0].name,'raw stw');
 const genericDimensions=await ai.buildAiBusinessBundle({...base,question:'本月20英寸NATURE销量是多少？'});assert.equal(genericDimensions.context.modules.merchandisingStats.result.rows.length,1);assert.equal(genericDimensions.queryState.filters.merchandisingStats.color,'NATURE');assert.equal(genericDimensions.queryState.filters.merchandisingStats.goodsId,undefined,'a color-only hint must not choose a catalog item');
 const genericStock=await ai.buildAiBusinessBundle({...base,question:'NATURE当前库存还有多少？'});assert.equal(genericStock.queryState.filters.inventorySituation.color,'NATURE');assert.equal(genericStock.context.modules.inventorySituation.result.summary.stock,95);
 const groupedUiStock=await store.queryDatabaseStats({module:'inventorySituation',filters:{color:'NATURE'}});assert.equal(groupedUiStock.summary.stock,141,'normal inventory table keeps its existing color-presence grouping');
 const follow=await ai.buildAiBusinessBundle({...base,question:'还有多少库存？',previousQueryState:dimensions.queryState});
 assert.equal(follow.queryState.filters.inventorySituation.product,'raw stw');assert.equal(follow.queryState.filters.inventorySituation.size,'20');assert.equal(follow.queryState.filters.inventorySituation.color,'NATURE');
 assert.equal(follow.context.modules.inventorySituation.result.summary.stock,47,'AI exact color stock excludes the other colors in the same row');
 const nextSize=await ai.buildAiBusinessBundle({...base,question:'18英寸销量呢？',previousQueryState:dimensions.queryState});
 assert.equal(nextSize.queryState.filters.merchandisingStats.goodsId,undefined,'new dimension must clear old SKU');assert.equal(nextSize.queryState.filters.merchandisingStats.size,'18');assert.equal(nextSize.context.modules.merchandisingStats.result.rows.length,1);
 const reset=await ai.buildAiBusinessBundle({...base,question:'本月全部商品销量是多少？',previousQueryState:dimensions.queryState});assert.equal(reset.queryState.filters.merchandisingStats.product,undefined);assert.equal(reset.context.modules.merchandisingStats.result.rows.length,3);
 // Desktop creation does not expose a SKU field. Supply a historical/import
 // hint at that boundary, then keep the actual native statistics query.
 const sku=await ai.buildAiBusinessBundle({...base,question:'本月 WIG-20-613 销量是多少？',queryList:async options=>options.module==='aiEntityHints'
  ? {rows:[{kind:'goods',...goods[2],categoryName:'raw stw',sku:'WIG-20-613'}],total:1,complete:true}
  : store.queryDatabaseList(options)});assert.equal(sku.context.modules.merchandisingStats.result.rows.length,1);assert.equal(sku.queryState.filters.merchandisingStats.goodsId,goods[2].id);
 // A different family does have both missing dimensions and paid sales.
 // An empty global catalog would not expose accidental scope widening.
 const unrelatedCategory=await action('desktop-goods-category-save',{name:'straight'});
 for(const color of ['NATURE','999']){const item=await action('desktop-goods-save',{categoryId:unrelatedCategory.id,name:'straight',size:'22',color,originalPrice:'1000',stock:50,warn:60});const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Test buyer',items:[{goodsId:item.id,quantity:1}]})).order;await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'0',collection:true});}
 const missingSize=await ai.buildAiBusinessBundle({...base,question:'本月 raw stw 22英寸销量是多少？'});assert.equal(missingSize.context.modules.merchandisingStats.result.rows.length,0,'an absent dimension must never widen to other families');assert.equal(missingSize.queryState.filters.merchandisingStats.product,'raw stw');
 const missingColor=await ai.buildAiBusinessBundle({...base,question:'本月 raw stw 色号999销量是多少？'});assert.equal(missingColor.context.modules.merchandisingStats.result.rows.length,0,'an unknown explicit color must never widen to other families');assert.equal(missingColor.queryState.filters.merchandisingStats.product,'raw stw');
 const missingStock=await ai.buildAiBusinessBundle({...base,question:'raw stw 22英寸库存还有多少？'});assert.equal(missingStock.context.modules.inventorySituation.result.rows.length,0);assert.equal(missingStock.queryState.filters.inventorySituation.product,'raw stw');
 const customColorStock=await ai.buildAiBusinessBundle({...base,question:'色号999当前库存还有多少？'});assert.equal(customColorStock.context.modules.inventorySituation.result.summary.stock,49,'explicit catalog colors are included even outside the display dictionary');
 const parser=require('../src/shared/ai-product-question');assert.deepEqual(parser.productDimensions('本月20英寸销量',['20','613']),{size:'20'});assert.deepEqual(parser.productDimensions('20英寸 色号613',['613']),{size:'20',color:'613'});
 const ambiguous=await ai.buildAiBusinessBundle({...base,question:'18英寸和20英寸库存是多少？'});assert(Object.values(ambiguous.context.modules).every(row=>row.unavailable));
 const restricted=await ai.buildAiBusinessBundle({...base,question:'raw stw销量',session:{access:{admin:false,dataScope:'selected',salesReps:['Other'],dataPolicy:'summary'}}});assert.equal(restricted.context.modules.merchandisingStats.result.returnedRows,0);assert(!JSON.stringify(restricted.context).includes('Test buyer'));
 let restockReads=0;
 const resolveRestock=async productFilters=>{restockReads++;return {...await store.queryDatabaseList({module:'aiRestock',page:1,pageSize:50,filters:{...productFilters,months:['2026-08','2026-09','2026-10']}}),productFilters};};
 const restock=await ai.buildAiBusinessBundle({...base,question:'这些假发需要补货吗？',previousQueryState:dimensions.queryState,restockRecommendations:resolveRestock});
 assert.equal(restock.context.modules.restockRecommendations.result.rows.length,1);assert.equal(restock.queryState.filters.restockRecommendations.size,'20');assert.equal(restock.queryState.filters.restockRecommendations.color,'NATURE');
 assert.match(ai.formatTrustedFactBlock(restock.facts),/长度（英寸）：20/);assert.match(ai.formatTrustedFactBlock(restock.facts),/色号：NATURE/);
 await ai.buildAiBusinessBundle({...base,question:'18英寸和20英寸补货建议',restockRecommendations:resolveRestock});assert.equal(restockReads,1,'ambiguous product question must not load a company-wide restock list');
 const missingRestock=await ai.buildAiBusinessBundle({...base,question:'raw stw 22英寸补货建议',restockRecommendations:resolveRestock});assert.equal(missingRestock.context.modules.restockRecommendations.result.rows.length,0);assert.equal(missingRestock.queryState.filters.restockRecommendations.product,'raw stw');
 const otherCategory=await action('desktop-goods-category-save',{name:'Other'}),other=await action('desktop-goods-save',{categoryId:otherCategory.id,name:'special',size:'20',color:'NATURE',originalPrice:'1000',stock:0,warn:10});
 const otherName=require('../src/shared/goods-name').fullGoodsDisplayName({goodsCategories:[{id:otherCategory.id,name:'Other'}]},{categoryId:otherCategory.id,name:'special'});
 const scopedRestock=await resolveRestock({product:otherName});assert.equal(scopedRestock.rows.length,1);assert.equal(scopedRestock.rows[0].goodsId,other.id);
 await action('desktop-goods-save',{categoryId:otherCategory.id,name:'special',size:'24',color:'NATURE',originalPrice:'1000',stock:0});
 const zeroStock=await ai.buildAiBusinessBundle({...base,question:'24英寸NATURE当前库存还有多少？'});assert.equal(zeroStock.context.modules.inventorySituation.result.rows.length,1);assert.equal(zeroStock.context.modules.inventorySituation.result.summary.stock,0,'a real zero-stock specification must remain present');
 console.log('AI_WIG_ANALYSIS_PASS',native?'native':'builtin',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
