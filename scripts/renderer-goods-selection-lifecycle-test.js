'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const scriptRoot=path.basename(__dirname).toLowerCase()==='scripts'?__dirname:path.join(process.cwd(),'scripts');
const projectRoot=path.dirname(scriptRoot),source=require(path.join(scriptRoot,'fixtures/renderer-review-source.cjs'))();
const runtime=require(path.join(scriptRoot,'fixtures/renderer-review-runtime.cjs')),backend=require(path.join(projectRoot,'src/shared/mobile-order.js'));
const output=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-goods-selection-'));
const report={sourcePath:source.sourcePath,sourceSha256:source.sourceSha256,testSha256:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),checks:[],
  limitations:['Actual renderer handlers run in the existing structural DOM with controlled list replies.','Backend mutation controls use in-memory data only; no browser, native database transaction, trusted main authorization or scale acceptance.']};
const suiteWatchdog=setTimeout(()=>{report.passed=false;report.watchdogError='Independent renderer suite watchdog expired';fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');process.exit(1);},45000);
async function check(name,run){try{report.checks.push({name,passed:true,evidence:await run()});}catch(error){report.checks.push({name,passed:false,error:error.stack});}}
function dataFixture(){
  const data={settings:{},configs:[],goodsCategories:[{id:1,name:'A',parentId:0},{id:2,name:'B',parentId:0}],goods:[
    {id:101,categoryId:1,name:'A one',size:'8',color:'NATURE',stock:10,warn:3,originalPrice:1000,price:1000,discount:1},
    {id:102,categoryId:1,name:'A two',size:'10',color:'NATURE',stock:10,warn:3,originalPrice:1000,price:1000,discount:1},
    {id:201,categoryId:2,name:'B one',size:'8',color:'NATURE',stock:10,warn:3,originalPrice:1000,price:1000,discount:1}],
    orders:[{id:1,orderNo:'HIST-1',customer:'Buyer',items:[{goodsId:101,itemName:'Historical name',unitPrice:650,originalPrice:900,quantity:2,amount:1300,customerCommissionRate:0.17,customerCommissionRateSnapshot:0.17}],
      payments:[{id:1,amount:0,cashAmount:0,customerCommissionRateSnapshot:0.17,salesCommissionRateSnapshot:0.08}]}]};
  backend.applyDesktopGoodsBatchUpdateMutation(data,{goodsIds:[101,102,201],field:'warn',adjustment:{value:3},actor:'admin'});return data;
}
function history(data){return JSON.stringify(data.orders.map(row=>({items:row.items,payments:row.payments})));}
async function selection(caller,sequence){
  const context=runtime(source,{currency:'NGN'}),data=dataFixture(),beforeHistory=history(data);let release;
  context.state.data.__revision=9;context.state.data.settings.ledgerGeneration='selection-ledger';
  Object.assign(context.state,{goodsMaintainSelectedCategoryId:1,goodsMaintainSelectedIds:new Set(),goodsMaintainSelectionEpoch:0,categoryExpandedIds:new Set()});
  Object.assign(context,{goodsMaintainCategoryGoodsIdCache:new Map(),goodsMaintainCategorySelectionCache:null,
    goodsMaintainCategorySelectionState:()=>({total:2,checked:false,indeterminate:false}),categoryChildren:()=>data.goodsCategories,
    categoryDescendantIds:id=>new Set([Number(id)]),resetTablePagination(){},renderActions(){},renderTableAndStats(){},updateGoodsMaintainBatchActionState(){},
    ensureGoodsMaintainSelection:()=>context.state.goodsMaintainSelectedCategoryId,categoryPath:id=>String(id),setTableColumns(){},tableRowNumber:(_,index)=>index+1});
  let activeModule='goodsMaintain';context.currentModule=()=>({id:activeModule});
  const requests=[];context.window.desktopAPI.mutateDatabase=()=>{};
  context.window.desktopAPI.queryDatabaseList=request=>{requests.push(request);return new Promise(resolve=>{release=resolve;});};
  const names=['queryAllDatabaseListRows','goodsMaintainCategoryGoodsIds','setGoodsMaintainCategorySelected','goodsMaintainBatchTargets','goodsMaintainTreeNode','goodsMaintainButton','renderGoodsMaintainCategoryTable'];
  if(source.source.includes('function clearGoodsMaintainSelection('))names.push('clearGoodsMaintainSelection');
  context.loadFunctions(...names);
  const selectedSnippet=source.extract('renderGoodsMaintainProductRow').match(/checkbox\.onchange = \(\) => \{\r?\n\s+if \(checkbox\.checked\) state\.goodsMaintainSelectedIds\.add\(Number\(row\.id\)\);[\s\S]*?\r?\n\s+\};/)[0];
  vm.runInContext('function selectExistingGoodsId(id){const row={id};const checkbox={checked:true};'+selectedSnippet+'return checkbox.onchange();}',context);
  const treeHost=context.document.createElement('div');context.document.body.append(treeHost);
  context.dom.tableHead=context.document.createElement('thead');context.dom.tableBody=context.document.createElement('tbody');context.document.body.append(context.dom.tableHead,context.dom.tableBody);
  const a={id:1,displayName:'A',level:0,hasChildren:false,goodsCount:2};let checkbox,oldNode;
  if(caller==='tree'){
    oldNode=context.goodsMaintainTreeNode(a);treeHost.append(oldNode);checkbox=oldNode.children.find(node=>node.type==='checkbox');
  }else{
    context.renderGoodsMaintainCategoryTable({id:'goodsMaintain'},[a]);oldNode=context.dom.tableBody.children.find(node=>String(node.tagName).toLowerCase()==='tr');checkbox=oldNode.children[0].children[0];
  }
  assert(oldNode.isConnected);checkbox.checked=true;const pending=checkbox.onchange({stopPropagation(){}});
  assert.equal(requests.length,1);assert.equal(requests[0].module,'goodsMaintain');assert.equal(requests[0].filters.categoryIds,'1');assert.equal(requests[0].idsOnly,true);
  if(sequence.startsWith('A-to-B')){
    const b=context.goodsMaintainTreeNode({id:2,displayName:'B',level:0,hasChildren:false});treeHost.append(b);b.ondblclick({preventDefault(){},stopPropagation(){}});
    assert.equal(context.state.goodsMaintainSelectedIds.size,0);
    if(sequence==='A-to-B-after-render'){treeHost.innerHTML='';context.dom.tableBody.innerHTML='';}
    if(sequence==='A-to-B-to-A'){
      const fresh=context.goodsMaintainTreeNode(a);treeHost.append(fresh);fresh.ondblclick({preventDefault(){},stopPropagation(){}});
    }
    if(sequence==='A-to-B-preserve-B')context.selectExistingGoodsId(201);
  }else if(sequence==='disposed-control')oldNode.remove();
  else if(sequence==='module-switch')activeModule='customerManage';
  else if(sequence==='revision-change')context.state.data.__revision++;
  const connectedBeforeReply=oldNode.isConnected;
  release({rows:[{id:101},{id:102}],total:2,page:1,pageSize:500,pageCount:1});
  let errorCode=null;try{await pending;}catch(error){errorCode=error.code||error.message;}
  const selected=[...context.state.goodsMaintainSelectedIds];
  if(sequence==='normal')assert.deepEqual(selected,[101,102]);
  else if(sequence==='revision-change'){assert.equal(errorCode,'RENDERER_DATABASE_CONTEXT_CHANGED');assert.deepEqual(selected,[]);}
  else assert.deepEqual(selected,sequence==='A-to-B-preserve-B'?[201]:[]);
  const targets=context.goodsMaintainBatchTargets().map(row=>row.id);assert.deepEqual([...targets],selected);
  if(targets.length)backend.applyDesktopGoodsBatchUpdateMutation(data,{goodsIds:targets,field:'price',adjustment:{priceMode:'multiplier',value:1.1},actor:'admin'});
  assert.equal(history(data),beforeHistory,'catalog updates preserve historical item/payment snapshots');
  if(sequence==='A-to-B-preserve-B')assert.deepEqual(data.goods.map(row=>[row.id,row.price]),[[101,1000],[102,1000],[201,1100]]);
  return {selected,batchTargets:[...targets],connectedBeforeReply,errorCode,historicalSnapshotsPreserved:true};
}
(async()=>{
  for(const caller of ['tree','category-table'])for(const sequence of ['normal','A-to-B-before-render','A-to-B-after-render','A-to-B-to-A','A-to-B-preserve-B','disposed-control','module-switch','revision-change']){
    await check(caller+' selection '+sequence,()=>selection(caller,sequence));
  }
  for(const input of [{stockWarn:0,discount:0},{stockWarn:25,discount:0.8},{}])await check('category application preserves '+JSON.stringify(input),async()=>{
    const data=dataFixture(),beforeHistory=history(data),context=runtime(source,{currency:'NGN',data});
    context.categoryDescendantIds=()=>new Set([1]);context.categoryPath=()=> 'A';context.currentModule=()=>({id:'goodsMaintain'});
    context.window.desktopAPI.mutateDatabase=()=>{};
    context.mutateDesktopGoodsCategoryApply=async payload=>backend.applyDesktopGoodsCategoryApplyMutation(data,{...payload,actor:'admin'});
    context.loadFunctions('openCategoryGoodsApplyDialog');context.openCategoryGoodsApplyDialog({id:1,name:'A',goodsCount:2,...input});
    const values=context.modalValue();assert.equal(Number(values.warn),input.stockWarn??100);assert.equal(Number(values.discount),input.discount??1);
    await context.state.modal.onSave(values);
    assert(data.goods.filter(row=>row.categoryId===1).every(row=>row.warn===(input.stockWarn??100)&&row.discount===(input.discount??1)));
    assert.equal(history(data),beforeHistory);return {values,historicalSnapshotsPreserved:true};
  });
  report.passed=report.checks.every(row=>row.passed);fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({evidence:output,sourceSha256:report.sourceSha256,checks:report.checks.map(({name,passed})=>({name,passed}))},null,2));
  assert(report.passed,'Renderer goods selection regression failed');console.log('RENDERER_GOODS_SELECTION_LIFECYCLE_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(suiteWatchdog));
