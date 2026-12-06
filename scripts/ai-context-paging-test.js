'use strict';
const assert=require('node:assert/strict'),ai=require('../src/ai-context');
const rows=Array.from({length:50},(_,index)=>({goodsId:index+1,name:'Item '+index,months:[],currentStock:1,recommendedQuantity:1}));
const result={rows:[],total:0,page:1,pageSize:200,pageCount:1,summary:{}};
(async()=>{
  const bundle=await ai.buildAiBusinessBundle({question:'补货建议',state:{},session:{access:{admin:true,dataScope:'all'}},can:()=>true,queryStats:async()=>result,queryList:async()=>result,
    restockRecommendations:{rows,total:250,page:1,pageSize:50,pageCount:5}});
  const fact=bundle.facts.find(row=>row.module==='restockRecommendations');
  assert.equal(fact.total,250);assert.equal(fact.summary.recommendedGoodsCount,250);assert.equal(fact.summary.recommendedQuantityTotal,undefined);
  assert.equal(bundle.context.modules.restockRecommendations.result.truncated,true);
  const block=ai.formatTrustedRestockBlock({rows,total:250});assert.match(block,/共 \*\*250\*\*/);assert.match(block,/完整 250 项/);assert(!block.includes('合计 **50**'));
  assert.match(ai.formatTrustedRestockBlock({rows,total:250,summary:{recommendedQuantityTotal:10000}}),/10,000/);
  let queries=0;
  const missing=await ai.buildAiBusinessBundle({question:'顾客未授权客户账目总额多少',state:{__runtimeOnly:true},session:{access:{admin:false,dataScope:'selected',salesReps:['Own'],dataPolicy:'detail'}},can:()=>true,
    requestedScope:{module:'customerAccounts',filters:{exactCustomer:'未授权'}},queryList:async()=>({rows:[],total:0}),queryStats:async()=>{queries++;return result;}});
  assert.equal(missing.context.modules.customerAccounts.unavailable,true);assert.equal(queries,0);
  const requested=[];
  await ai.buildAiBusinessBundle({question:'Known客户账目',state:{__runtimeOnly:true},session:{access:{admin:false,dataScope:'selected',salesReps:['Own'],dataPolicy:'detail'}},can:()=>true,
    requestedScope:{module:'customerAccounts',filters:{exactCustomer:'Known',__scopeSalesReps:['Other']}},queryList:async()=>({rows:[{kind:'customer',id:1,name:'Known',salesRep:'Own'}],total:1}),
    queryStats:async options=>{requested.push(options);return result;}});
  assert(requested.length>0);assert(requested.every(row=>JSON.stringify(row.filters.__scopeSalesReps)==='["Own"]'));
  const none=await ai.buildAiBusinessBundle({question:'客户账目',state:{__runtimeOnly:true},session:{access:{admin:true}},providerPolicy:'none',can:()=>true,
    queryList:async()=>{throw Error('No business query with provider policy none');},queryStats:async()=>{throw Error('No business query with provider policy none');}});
  assert.equal(none.context,null);
  console.log('AI_CONTEXT_PAGING_PASS (partial restock facts, unknown customer, trusted scope overwrite, no-data policy)');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
