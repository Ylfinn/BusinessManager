'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const scriptRoot=path.basename(__dirname).toLowerCase()==='scripts'?__dirname:path.join(process.cwd(),'scripts');
const source=require(path.join(scriptRoot,'fixtures/renderer-review-source.cjs'))(),runtime=require(path.join(scriptRoot,'fixtures/renderer-review-runtime.cjs'));
const output=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-editor-init-owner-'));
const report={sourcePath:source.sourcePath,sourceSha256:source.sourceSha256,testSha256:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),checks:[],
  limitations:['Actual generic editor, initialization prefix, modal/value and goods-load helpers run in the existing structural DOM.','The order initializer deliberately stops after its first actual openModal call. Full form, browser, main IPC, native database and performance acceptance remain separate.']};
const suiteWatchdog=setTimeout(()=>{report.passed=false;report.watchdogError='Independent renderer suite watchdog expired';fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');process.exit(1);},45000);
async function check(name,run){try{report.checks.push({name,passed:true,evidence:await run()});}catch(error){report.checks.push({name,passed:false,error:error.stack});}}
function row(no,id,deferred){return {id,orderNo:no,currencyCode:'NGN',date:'2026-01-01 12:00:00',customer:'Buyer',salesRep:'Rep',detailsDeferred:deferred,
  items:[{goodsId:id,itemName:'Historic '+no,size:'8',color:'NATURE',unitPrice:1000,quantity:1,amount:1000}],remark:'Original '+no};}
async function run(entry,sequence){
  const context=runtime(source,{currency:'NGN',data:{__revision:9,settings:{amountFormatVersion:2,ledgerGeneration:'editor-ledger'},
    goods:entry==='generic'?[{id:101},{id:202}]:[],salesReps:[{name:'Rep'}]}});
  const requests=[];Object.assign(context,{dialogGoodsIdsLoadPromises:new Map(),uniqueValues:values=>[...new Set(values)],runtimeDataCount:()=>2,
    queryDialogGoods:filters=>new Promise(resolve=>requests.push({kind:'goods',key:filters.goodsIds,resolve})),
    customerForEditor:async name=>({name,salesRep:'Rep'}),firstCustomerForEditor:async()=>({name:'Buyer',salesRep:'Rep'}),
    customerComboOptionsForEditor:async name=>[{value:name,label:name}],mergeDocumentDetailRow:(before,after)=>({...before,...after})});
  context.window.desktopAPI.queryDatabaseDetail=request=>new Promise(resolve=>requests.push({kind:'detail',key:request.businessNo,resolve}));
  context.loadFunctions('ensureDialogGoodsForItemsLoaded','ensureLineEditorGoodsLoaded','openEditor');
  const initializer=source.extract('openOrderEditor'),boundary=initializer.indexOf('  const orderEditorOwner=state.modal;');
  assert(boundary>0,'The real order initializer boundary must be identified');vm.runInContext(initializer.slice(0,boundary)+'\n}',context);
  const mod={id:'orderMoney',entity:'orders'},call=(no,id)=>entry==='generic'?context.openEditor(mod,row(no,id,true)):context.openOrderEditor(mod,row(no,id,false));
  const first=call('A',101);assert.equal(requests.length,1);
  if(sequence==='newer-form'){
    context.openModal('NEW DRAFT',[{key:'remark',label:'备注',type:'textarea'}],{remark:'Unsaved new-order content'});
    assert.equal(context.modalValue().remark,'Unsaved new-order content');
  }
  if(sequence==='navigate')context.applicationRenderSequence++;
  if(sequence==='reordered'){
    const second=call('B',202);assert.equal(requests.length,2);
    requests[1].resolve(entry==='generic'?{row:row('B',202,false)}:{rows:[{id:202}]});await second;assert.equal(context.modalValue().orderNo,'B');
  }
  const confirmationsBefore=context.confirmations.length;
  requests[0].resolve(entry==='generic'?{row:row('A',101,false)}:{rows:[{id:101}]});await first;
  const title=context.dom.modalTitle.textContent,values=JSON.parse(JSON.stringify(context.modalValue()));
  if(sequence==='normal')assert.equal(values.orderNo,'A');
  if(sequence==='newer-form'){assert.equal(title,'NEW DRAFT');assert.equal(values.remark,'Unsaved new-order content');}
  if(sequence==='reordered')assert.equal(values.orderNo,'B');
  if(sequence==='navigate')assert.equal(context.state.modal,null);
  assert.equal(context.confirmations.length,confirmationsBefore,'No discard prompt should be necessary for rejecting an obsolete initializer');
  return {title,values,requests:requests.map(({kind,key})=>({kind,key}))};
}
(async()=>{
  for(const entry of ['direct','generic'])for(const sequence of ['normal','newer-form','reordered','navigate'])await check(entry+' order initialization '+sequence,()=>run(entry,sequence));
  report.passed=report.checks.every(row=>row.passed);fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({evidence:output,sourceSha256:report.sourceSha256,checks:report.checks.map(({name,passed})=>({name,passed}))},null,2));
  assert(report.passed,'Renderer editor initialization owner regression failed');console.log('RENDERER_EDITOR_INIT_OWNER_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(suiteWatchdog));
