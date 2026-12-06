'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const business = require('../src/ai-business'), { createAiBusinessQueryService } = require('../src/ai-business-query');
const now = new Date(2026, 9, 12, 12), months = business.monthlyGoodsSales({}, now).months;
const goods = [
  {id:1,name:'First',categoryId:1,size:'8',color:'NATURE',stock:5,warn:2},
  {id:2,name:'Empty',categoryId:1,size:'10',color:'BLACK',stock:0,warn:0},
  {id:3,name:'Enough',categoryId:1,size:'12',color:'NATURE',stock:100,warn:5},
  {id:4,name:'Safety',categoryId:1,size:'14',color:'NATURE',stock:2,warn:20},
  {id:5,name:'Rounding',categoryId:1,size:'16',color:'NATURE',stock:1,warn:0}
];
const quantities = [[10,20,30],[0,0,0],[1,1,1],[0,2,0],[1,4,3]], pending = [0,0,0,3,0];
const state = { settings:{amountFormatVersion:2}, configs:[{code:'currency_code',value:'USD'}], goodsCategories:[{id:1,name:'Category'}], goods,
  orders: months.map((month, index) => ({ id:index+1, customer:'Buyer',customerId:1,salesRep:'Rep',currencyCode:'USD',financialEffective:true,
    accountingDate:month+'-01',arrearsAmount:1000,items:goods.map((row,j)=>({goodsId:row.id,quantity:quantities[j][index]})) })),
  returns:[{items:[{goodsId:1,quantity:999}]}],
  inventoryMoves:[{status:'草稿',type:'补货入库',items:[{goodsId:4,quantity:3}]},{status:'draft',type:'out',items:[{goodsId:1,quantity:1000}]},
    {status:'draft',type:'in',deletedAt:'2026-01-01',items:[{goodsId:1,quantity:1000}]}] };
state.orders.push({financialEffective:false,accountingDate:months[2]+'-01',items:[{goodsId:1,quantity:1000}]},
  {financialEffective:true,deletedAt:'2026-10-01',accountingDate:months[2]+'-01',items:[{goodsId:1,quantity:1000}]});
const inputs = goods.map((row,index)=>({...row,goodsId:row.id,currentStock:row.stock,safetyStock:row.warn,monthQuantities:quantities[index],pendingDraft:pending[index]}));
const expectedRecommendations = business.generateRestockRecommendations(state,now);
assert.equal(expectedRecommendations.find(row=>row.goodsId===1).recommendedQuantity,43);
assert.equal(expectedRecommendations.find(row=>row.goodsId===4).recommendedQuantity,17);
assert.equal(expectedRecommendations.find(row=>row.goodsId===5).recommendedQuantity,5);
function harness({ incomplete=false, changed=false, failStage=false, empty=false }={}) {
  let revision=7, stages=0, reads=0; const events=[], staged=new Map(), active=new Map([['existing-risk',{fingerprint:'existing-risk'}]]);
  const byId = new Map(expectedRecommendations.map(row=>[row.goodsId,row]));
  const query=async request=>{
    reads++; assert(request.pageSize<=200); assert.equal(request.pagePolicy,'strict');
    let rows=request.module==='aiRestock' ? inputs.filter(row=> !empty && (request.filters.view==='risks' ? row.currentStock<=row.safetyStock||byId.has(row.goodsId) : byId.has(row.goodsId)))
      .sort((a,b)=>(byId.get(b.goodsId)?.recommendedQuantity||0)-(byId.get(a.goodsId)?.recommendedQuantity||0))
      : empty ? [] : [{sourceCustomerId:1,name:'Buyer',salesRep:'Rep',currencyCode:'USD',arrearsAmount:3000,oldestDate:months[0]+'-01',orderCount:3,amountFormatVersion:2}];
    if(request.filters.goodsIds)rows=rows.filter(row=>request.filters.goodsIds.includes(row.goodsId));
    const total=rows.length;
    rows=rows.slice((request.page-1)*request.pageSize,request.page*request.pageSize);
    if(incomplete&&request.page===2)rows=rows.slice(1);
    if(changed&&reads===2)revision++;
    return {rows,total,page:request.page,pageSize:request.pageSize,pageCount:Math.max(1,Math.ceil(total/request.pageSize))};
  };
  const service=createAiBusinessQueryService({queryList:query,queryStats:query,state:{...state,__runtimeOnly:true,goods:[],orders:[],inventoryMoves:[]},
    readSourceSnapshot:async()=>({sourceRevision:revision,generation:'fixture-generation'}),
    mutateStore:async(action,payload)=>{
      events.push({action,rows:payload.rows?.length});
      if(action==='reminder-run-stage'){
        if(failStage&&++stages===2)throw Error('injected stage failure');
        for(const row of payload.rows)staged.set(row.fingerprint,row);return {staged:true};
      }
      if(action==='reminder-run-complete'){assert.equal(payload.sourceRevision,revision);active.clear();for(const [key,row]of staged)active.set(key,row);return {committed:true};}
      if(action==='reminder-run-cancel'){staged.clear();return {cancelled:true};}
      throw Error(action);
    }});
  return {service,events,active};
}
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-ai-paged-query-'));
  const normal=harness(), collected=[];
  for await(const page of normal.service.restockPages({now,pageSize:2}))collected.push(...page.rows);
  assert.deepEqual(collected,expectedRecommendations);
  const reminderResult=await normal.service.runReminders({now,pageSize:2,sampleLimit:2});
  const expectedReminders=[...business.arrearsReminders(state,now),...business.inventoryReminders(state,now)];
  assert.equal(reminderResult.detectedCount,expectedReminders.length);assert.equal(reminderResult.rows.length,2);
  assert.deepEqual([...normal.active.values()].sort((a,b)=>a.fingerprint.localeCompare(b.fingerprint)),expectedReminders.sort((a,b)=>a.fingerprint.localeCompare(b.fingerprint)));
  assert(normal.events.filter(row=>row.action==='reminder-run-stage').every(row=>row.rows<=2));
  for(const mode of ['incomplete','changed','failStage']){
    const test=harness({[mode]:true});await assert.rejects(test.service.runReminders({now,pageSize:2}));
    assert(test.active.has('existing-risk'));assert(!test.events.some(row=>row.action==='reminder-run-complete'));
    assert(test.events.some(row=>row.action==='reminder-run-cancel'));
  }
  const exported=await harness().service.exportRestock({outputRoot:root,now});
  const XLSX=require('../vendor/ai-runtime/node_modules/@e965/xlsx'),book=XLSX.readFile(exported.path);
  const rows=XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]);
  assert.equal(rows.length,expectedRecommendations.length);assert.deepEqual(rows.map(row=>row.建议补货),expectedRecommendations.map(row=>row.recommendedQuantity));
  await assert.rejects(harness({empty:true}).service.exportRestock({outputRoot:root,now}),error=>error.code==='AI_RESTOCK_EMPTY');
  assert(!fs.readdirSync(path.join(root,'AI补货建议')).some(name=>name.endsWith('.partial')));
  assert.throws(()=>business.generateRestockRecommendations({__runtimeOnly:true}),error=>error.code==='AI_PAGED_QUERY_REQUIRED');
  await assert.rejects(business.persistReminderRun({__runtimeOnly:true},()=>{throw Error('must not mutate');}),error=>error.code==='AI_PAGED_QUERY_REQUIRED');
  const catalog=Array.from({length:24},(_,index)=>({id:index+1,categoryId:1,name:index<3?'Shared':`Item ${index}`,sku:index<3?'DUPLICATE':index===8?'UNIQUE':'',size:String(index%3*2+8),color:index%2?'BLACK':'NATURE'}));
  const documentRows=[
    {line:1,sku:'DUPLICATE',quantity:1},{line:2,sku:'DUPLICATE',name:'Shared',size:'10',color:'BLACK',quantity:2},
    {line:3,name:'Category Item 5',size:'12',color:'BLACK',quantity:3},{line:4,name:'Shared',rawText:'Shared 8 NATURE',quantity:4},
    {line:5,name:'unknown item',quantity:5},{line:6,sku:'UNIQUE',quantity:6},{line:7,sku:'---',name:'nothing',quantity:'0.5'}
  ];
  const matched=business.matchDocumentRows(documentRows,catalog,state);
  for(const size of [1,2,7,200]){
    const matcher=business.createPagedDocumentMatcher(documentRows,state);
    for(let start=0;start<catalog.length;start+=size)matcher.addPage(catalog.slice(start,start+size));
    assert.deepEqual(matcher.finish(),matched,'Catalog page boundaries must not change unique/ambiguous matching or fuzzy ranking');
  }
  console.log('AI_BUSINESS_QUERY_PASS (paged oracle, staged assessment, incomplete/revision/failure safety, streamed workbook)',root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
