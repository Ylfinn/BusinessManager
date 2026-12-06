'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const vm=require('node:vm');
function findRepository() {
  let directory=__dirname;
  while(!fs.existsSync(path.join(directory,'src/renderer/app.js'))) {
    const parent=path.dirname(directory);if(parent===directory)throw Error('Repository not found');directory=parent;
  }
  return directory;
}
const repository=findRepository();
if(!process.versions.electron){
  const child=require('node:child_process').spawnSync(require(path.join(repository,'vendor/test-runner/node_modules/electron')),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:60000});
  if(child.error)console.error(child.error.stack||child.error);process.exit(child.status??1);
}
const lifecycle=require(path.join(repository,'scripts/store-source-fixture.cjs'));
const {DatabaseSync}=require('node:sqlite');
for(let index=2;index<process.argv.length;index++)if(process.argv[index]==='--report'&&process.argv[index+1]){process.argv.splice(index,2,'--report='+path.resolve(process.argv[index+1]));break;}
const faultArg=process.argv.find(arg=>arg.startsWith('--fault='));
const fault=faultArg?faultArg.slice(8):'';
if(fault&&!['missing-completion'].includes(fault))throw Error('Unsupported focused-test fault: '+fault);
process.on('uncaughtException',error=>lifecycle.failEarly(error,'renderer-return-credit-currency-setup'));
const index={returnNo:''};
const sourceArg=process.argv.indexOf('--source'),storeArg=process.argv.indexOf('--store-source');
if(sourceArg>=0&&!process.argv[sourceArg+1])throw Error('--source requires a path');
if(storeArg>=0&&!process.argv[storeArg+1])throw Error('--store-source requires a path');
const sources=[['subject',sourceArg>=0?path.resolve(process.argv[sourceArg+1]):path.join(repository,'src/renderer/app.js')]];
const sourceInfo=file=>{const bytes=fs.readFileSync(file),source=bytes.toString('utf8');return {source,sourcePath:file,sourceSha256:crypto.createHash('sha256').update(bytes).digest('hex'),extract(name){const match=source.match(new RegExp('(?:async )?function '+name+'\\([^]*?\\n\\}'));if(!match)throw Error('Missing '+name);return match[0];}};};
const report={kind:'authoritative-native-return-credit-currency-focused-controls',task:'/root/return_currency_ui_validation',acceptance:false,
  browser:false,notes:'Focused actual renderer callbacks with structural DOM and normal native V2 Store data. Credit controls stop immediately after the credit guard; price controls reach cancelled risk confirmation. These controls do not claim GUI acceptance.',
  startedAt:new Date().toISOString(),cases:[],sources:sources.map(([name,file])=>({name,...sourceInfo(file),source:undefined,extract:undefined}))};
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-return-currency-controls-'));
const dataRoot=path.join(root,'data');
fs.mkdirSync(dataRoot);
const database=path.join(dataRoot,'business-manager.sqlite');
report.root=root;report.database=database;
report.name='renderer-return-credit-currency';report.directory=root;report.fault=fault;report.assertionsCompleted=false;
report.runtime={electron:process.versions.electron,node:process.versions.node,modules:process.versions.modules};
const dataContract=require(path.join(repository,'src/shared/update-data-contract')).contractForMode('v2');
const releaseConfig=path.join(root,'local-release.json');
fs.writeFileSync(releaseConfig,JSON.stringify({dataContract,cloud:{required:false,apiBaseUrl:'',dashboardEnabled:false},updates:{enabled:false}}));
Object.assign(process.env,{BUSINESS_MANAGER_USER_DATA:dataRoot,BUSINESS_MANAGER_RELEASE_CONFIG:releaseConfig,BUSINESS_MANAGER_NEW_LEDGER_V2:'1',
  BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0',BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'});
const selectedStore=storeArg>=0?path.resolve(process.argv[storeArg+1]):path.join(repository,'src/store.js');
report.storeSource={path:selectedStore,sha256:crypto.createHash('sha256').update(fs.readFileSync(selectedStore)).digest('hex')};
const localVariantAdapter=path.join(__dirname,'renderer-return-credit-store-adapter.final-v2.cjs');
const variantAdapter=fs.existsSync(localVariantAdapter)?localVariantAdapter:path.join(repository,'scripts/fixtures/renderer-return-credit-store-adapter.cjs');
const sourceFiles=['src/main.js','src/store.js','src/renderer/app.js','src/renderer/order-pricing.js','src/renderer/money-api.js','src/shared/money.js','src/shared/money-wire.js','src/shared/goods-name.js','src/shared/mobile-order.js','src/shared/update-data-contract.js','src/store/new-money-ledger.js','src/store/money-format.js','src/store/sqlite-driver.js','src/store/worker-pool.js','src/store/worker-adapter.js','src/store/worker-runtime.js','src/store/runtime-environment.js','src/store/rpc-protocol.js','src/store/return-accounts.js','src/store/money-runtime.js','database/schema.sql','package.json'];
const fixtureDependencies=[__filename,variantAdapter,selectedStore,sources[0][1],path.join(repository,'scripts/fixtures/scale-native-ledger.cjs'),path.join(repository,'scripts/fixtures/renderer-review-runtime.cjs'),path.join(repository,'scripts/fixtures/renderer-review-source.cjs'),path.join(repository,'scripts/fixtures/renderer-review-dom.cjs'),path.join(repository,'src/shared/goods-size.js'),path.join(repository,'vendor/native-sqlite/node_modules/better-sqlite3/package.json'),path.join(repository,'vendor/native-sqlite/node_modules/better-sqlite3/build/Release/better_sqlite3.node'),path.join(repository,'vendor/test-runner/node_modules/electron/package.json')];
const stability=lifecycle.captureStability(sourceFiles,fixtureDependencies);
const createPool=()=>require(path.join(repository,'src/store/worker-pool')).createStoreWorkerPool({adapterModule:variantAdapter,
  environment:{dataRoot,appPath:repository,isPackaged:false,version:require(path.join(repository,'package.json')).version,dataContract,reviewStoreSourcePath:selectedStore},requestTimeoutMs:60000,startupTimeoutMs:60000});
let pool=createPool();
const operation={context:{system:true},actorKey:'system:owned-return-control-author',expectedRevision:null};
const actor={actor:'admin',actorUsername:'admin',actorId:1};
const call=(method,args=[])=>pool.call(method,args,operation);
const action=(name,payload={})=>call('mutateActionInDatabase',[name,{...payload,...actor}]);
async function historicalCurrency(config,value){
  try{await action('desktop-system-record-save',{...config,entity:'configs',value});}
  catch(error){
    if(error.code!=='BUSINESS_CURRENCY_LOCKED')throw error;
    const before=readonlySql(),closed=await pool.close();
    assert.equal(closed.closed,true);assert.equal(closed.acknowledged.length,3);assert.deepEqual(closed.unknownOperations,[]);
    require(path.join(repository,'scripts/fixtures/scale-native-ledger.cjs')).setHistoricalFixtureCurrency(database,value);
    pool=createPool();await pool.start();await verifyNative();
    const after=readonlySql();
    for(const key of ['returns','items','numbers','payments','foreignKeys'])assert.deepEqual(after[key],before[key],'Historical context must preserve '+key);
    assert.deepEqual(after.goods.map(row=>[row.id,row.stock]),before.goods.map(row=>[row.id,row.stock]));
    (report.historicalCurrencyContexts||=[]).push({currency:value,normalSwitchRejected:true,closedWorkers:closed.acknowledged.length,historyPreserved:true});
  }
}
const plain=value=>JSON.parse(JSON.stringify(value));
function readonlySql(){const db=new DatabaseSync(database,{readOnly:true});try{return {
  returns:db.prepare('SELECT id,return_no,money_currency_code,deduction_amount,quantity,payload_json FROM return_order ORDER BY id').all().map(row=>({...row})),
  accounts:db.prepare('SELECT customer_id,currency_code,available_balance FROM customer_return_account ORDER BY customer_id,currency_code').all().map(row=>({...row})),
  goods:db.prepare('SELECT id,price,stock FROM goods ORDER BY id').all().map(row=>({...row})),
  items:db.prepare('SELECT return_id,line_index,goods_id,unit_price,quantity,amount,payload_json FROM return_order_item ORDER BY return_id,line_index').all().map(row=>({...row})),
  numbers:db.prepare('SELECT counter_key,prefix,max_no FROM business_no_counter ORDER BY counter_key').all().map(row=>({...row})),
  revision:db.prepare('SELECT revision FROM dashboard_revision WHERE id=1').get().revision,
  payments:db.prepare('SELECT COUNT(*) AS count FROM order_payment').get().count,
  foreignKeys:db.prepare('PRAGMA foreign_key_check').all()};}finally{db.close();}}
async function frame(){const values=await Promise.all([
  call('queryDatabaseList',[{module:'customerManage',filters:{exactCustomer:'Buyer'},page:1,pageSize:1}]),
  call('queryDatabaseList',[{module:'customerManage',filters:{exactCustomer:'Buyer',currencyCode:'USD'},page:1,pageSize:1}]),
  call('queryDatabaseDetail',[{module:'returns',businessNo:index.returnNo}]),
  call('queryDatabaseDetail',[{module:'goodsMaintain',rowId:1}]),
  call('queryDatabaseList',[{module:'returnService',page:1,pageSize:20}])]);
  return {defaultCustomer:values[0].rows[0],usdCustomer:values[1].rows[0],row:values[2].row,goods:values[3].row,returns:values[4].rows,engine:values[0].engine,sql:readonlySql()};}
const marker='FOCUSED_CREDIT_GUARD_PASSED';
function contextFor(info,data,{full=false}={}) {
  const runtime=require(path.join(repository,'scripts/fixtures/renderer-review-runtime.cjs'))(info,{currency:'NGN',data:{
    settings:{amountFormatVersion:2,commissionSetup:{status:'confirmed'}},customers:[plain(data.defaultCustomer)],goods:[plain(data.goods)],salesReps:[{name:'Rep'}],returns:[plain(data.row)],orders:[]}});
  runtime.state.fullDataLoaded=full;
  runtime.requests=[];runtime.dbDeleteRequests=[];runtime.deleteConfirmations=[];runtime.creditBoundary=[];
  runtime.sameCustomerName=(left,right)=>String(left??'').trim().toLowerCase()===String(right??'').trim().toLowerCase();
  runtime.financePaymentContext=async()=>({enabled:false,accounts:[]});
  runtime.window.desktopAPI.queryDatabaseList=async request=>{runtime.requests.push(plain(request));return call('queryDatabaseList',[plain(request)]);};
  runtime.window.desktopAPI.queryDatabaseDetail=request=>call('queryDatabaseDetail',[plain(request)]);
  runtime.window.desktopAPI.queryDatabaseDeleteBlock=async request=>{runtime.dbDeleteRequests.push(plain(request));return call('queryReturnDeleteBlockReason',[plain(request)]);};
  runtime.window.desktopAPI.mutateDatabase=async()=>{throw Error('No focused renderer control may mutate business data');};
  runtime.customerIsMerged=row=>Boolean(row.mergedIntoCustomerId);
  runtime.uniqueValues=rows=>[...new Set(rows)];
  runtime.customerComboOptionsForEditor=async name=>[name,'Other Buyer'];
  runtime.datePicker=(_module,_label,options={})=>{const node=runtime.document.createElement('input');node.type='date';node.dataset.key=options.dataKey;node.value=options.value||'';return node;};
  runtime.attachCustomerComboDatabaseSuggestions=()=>{};
  runtime.Option=function Option(label,value){const node=runtime.document.createElement('option');node.textContent=label;node.value=value;return node;};
  runtime.ensureLineEditorGoodsLoaded=async()=>true;
  runtime.financialOrders=()=>[];runtime.compareOrderByDateAsc=()=>0;
  runtime.orderListUsesSummary=()=>false;
  runtime.sourceOrderForReturn=()=>null;
  runtime.bindCustomerSalesRep=()=>{};runtime.sortedOrderLineItems=rows=>rows;
  runtime.createGoodsLineEditor=items=>({node:runtime.document.createElement('div'),ready:async()=>{},validatePositiveQuantities:()=>'',
    getItems:()=>plain(items),refreshProducts(){},refreshPrices(){}});
  runtime.formatDateTime=value=>String(value??'');
  runtime.attachSourceOrderForReturn=(record,source)=>{if(source)record.currencyCode=source.currencyCode;};
  runtime.applyReturnSourceOrderPricing=()=>{};runtime.ensureReturnCommissionSnapshot=()=>{};
  runtime.validateOnboardingSandboxReturnItems=()=>'';runtime.duplicateUniqueField=()=>'';
  runtime.validateReturnAgainstSourceWithDatabase=async()=>'';
  runtime.returnStockMutationBlockReason=(previous,next)=>{runtime.creditBoundary.push({previous:plain(previous),next:plain(next)});return marker;};
  runtime.returnBatchStockDeleteBlockReason=()=>'';
  runtime.afterAppConfirm=async(message,options)=>{runtime.deleteConfirmations.push({message,options});return false;};
  runtime.deleteRowLabel=row=>row.returnNo||row.name||String(row.id);
  runtime.databaseDeleteBlockEntity=mod=>mod.entity==='returns'?'returns':'';
  runtime.orderHasFinancialActivity=()=>false;
  runtime.loadFunctions('customersByName','customerAccountBalance','customerByExactName','queryCustomerByExactName','customerForEditor',
    'returnCreditMutationBlockReason','openReturnEditor','deleteRowBlockReason','batchDeleteBlockReason','databaseDeleteBlockPayload',
    'formatDatabaseDeleteBlockReason','databaseDeleteBlockReason','databaseBatchDeleteBlockReason','deleteRowDetailFromDatabase','deleteRow');
  return runtime;
}
async function runCase(name,expected,fn){const outcomes={};for(const [variant,file]of sources){try{const value=await fn(sourceInfo(file),variant);outcomes[variant]={passed:true,value:plain(value)};}catch(error){outcomes[variant]={passed:false,error:error.message,stack:error.stack};}}
  report.cases.push({name,expected,outcomes});
  console.log(JSON.stringify({case:name,current:outcomes.current?.passed,subject:outcomes.subject.passed}));}
async function editorControl(info,data,{customer='Buyer',expectedPass=false,expectedUsed=null}={}){
  const runtime=contextFor(info,data);await runtime.openReturnEditor({id:'returnService',entity:'returns'},plain(data.row));
  await runtime.state.modal.onSave({sourceOrderNo:'',customer,salesRep:'Rep',priceOverrideReason:'核对历史退货来源'});
  if(expectedPass){assert.equal(runtime.creditBoundary.length,1,'An untouched return must pass its actual Save credit guard');assert(runtime.notices.includes(marker));}
  else{assert.equal(runtime.creditBoundary.length,0,'The original spent return must stop before the next save stage');assert(runtime.notices.some(row=>row.includes('不能修改')));if(expectedUsed!==null)assert(runtime.notices.some(row=>row.includes('USD '+expectedUsed)),'Spent amount must be shown in the historical return currency');}
  return {requests:runtime.requests,notices:runtime.notices,passedCreditBoundary:runtime.creditBoundary.length};
}
async function deleteControl(info,data,{used=false,batch=false}={}) {
  const runtime=contextFor(info,data);runtime.returnStockMutationBlockReason=()=>'';
  const mod={id:'returnService',entity:'returns'};
  if(batch){runtime.batchDeleteRowsForModule=()=>data.returns;runtime.afterAppConfirm=async(message,options)=>{runtime.deleteConfirmations.push({message,options});return false;};
    runtime.dbPagedTableEnabled=()=>true;runtime.dbStatsTableEnabled=()=>false;runtime.loadFunctions('batchDeleteCurrentRows');await runtime.batchDeleteCurrentRows(mod);}
  else await runtime.deleteRow(mod,plain(data.row));
  assert.equal(runtime.dbDeleteRequests.length,1,'Deletion must reach the official per-currency database guard instead of using the default renderer balance');
  assert.equal(runtime.deleteConfirmations.length,used?0:1,used?'Used credit must prevent deletion confirmation':'Untouched credit must reach deletion confirmation');
  if(used)assert(runtime.notices.some(value=>value.includes('退货余额')||value.includes('不能删除')||value.includes('批量删除已取消')));
  return {requests:runtime.dbDeleteRequests,notices:runtime.notices,confirmationCount:runtime.deleteConfirmations.length};
}

async function priceControl(info,data,{price=1234,reason='核对历史退货来源'}={}) {
  const runtime=contextFor(info,data),pending=[],query=runtime.window.desktopAPI.queryDatabaseList;
  runtime.window.desktopAPI.queryDatabaseList=request=>{const work=query(request);pending.push(work);return work;};
  const names=require(path.join(repository,'src/shared/goods-name'));
  runtime.categoryGoodsName=id=>names.categoryGoodsName(runtime.state.data,id);
  runtime.goodsFullDisplayName=record=>names.canonicalGoodsDisplayName(record);runtime.loadFunctions('orderLineDisplayName');
  runtime.returnStockMutationBlockReason=()=>'';
  let normalized;runtime.validateReturnAgainstSourceWithDatabase=async record=>{normalized=plain(record);return '';};
  runtime.confirmRiskAction=async(message,options)=>{runtime.confirmations.push({message,options});return false;};
  const items=data.row.items.map(item=>({...item,unitPrice:price,manualUnitPrice:price,amount:price*item.quantity}));
  runtime.createGoodsLineEditor=()=>({node:runtime.document.createElement('div'),ready:async()=>{},validatePositiveQuantities:()=>'',getItems:()=>plain(items),refreshProducts(){},refreshPrices(){}});
  await runtime.openReturnEditor({id:'returnService',entity:'returns'},plain(data.row));
  await runtime.state.modal.onSave({sourceOrderNo:'',customer:'Buyer',salesRep:'Rep',priceOverrideReason:reason});
  for(let count=0;count<4;count++){const size=pending.length;await Promise.allSettled(pending);await new Promise(setImmediate);if(size===pending.length)break;}
  assert.equal(runtime.confirmations.length,1,'A valid USD edit must reach real risk confirmation');
  assert.equal(runtime.notices.length,0,'No false price override warning is permitted');
  assert.equal(normalized.items[0].currentUnitPrice,1234,'Current USD cents must not use NGN price rounding');
  assert.equal(normalized.items[0].unitPrice,price);assert.equal(normalized.items[0].manualUnitPrice,price);assert.equal(normalized.deductionAmount,price);
  const message=runtime.confirmations[0].message;
  assert(message.includes('进入客户退货账户（不等同现金退款）：USD '+(price===1234?'12.34':'12.35')));
  assert(!message.includes('NGN'),'The whole USD confirmation must use the document currency');
  if(price===1235)assert(message.includes('USD 12.34 → USD 12.35'),'Manual override text must use USD cents for both prices');
  return {normalized,confirmation:runtime.confirmations[0],requests:runtime.requests};
}

function deleteFormatter(info,{version=2,company='NGN'}={}) {
  const money=require(path.join(repository,'src/shared/money'));
  const names=require(path.join(repository,'src/shared/goods-name'));
  const context={state:{data:{goods:[]}},window:{BusinessMoney:money,BusinessMoneyProtocol:{version}},text:value=>String(value??''),
    currencyCode:()=>company,onboardingSandboxActive:()=>false,deleteRowLabel:row=>row.returnNo||row.name||String(row.id),
    goodsFullDisplayName:row=>names.canonicalGoodsDisplayName(row)};
  vm.createContext(context);
  for(const name of ['DEFAULT_CURRENCY_SYMBOL','DEFAULT_CURRENCY_CODE'])vm.runInContext(info.source.match(new RegExp('^const '+name+'.*$','m'))[0],context);
  vm.runInContext(info.source.match(/const CURRENCY_SYMBOL_PRESETS = \[[^]*?\n\];/)[0],context);
  vm.runInContext(info.source.match(/^function moneyV2\(\).*$/m)[0],context);
  for(const name of ['normalizeCurrencyCode','documentCurrencyCode'])vm.runInContext(info.extract(name),context);
  vm.runInContext(info.source.match(/const money =[^]*?\n\};/)[0],context);
  for(const name of ['currencySymbol','currencyMoney','currencyMoneyFor','formatDatabaseDeleteBlockReason'])vm.runInContext(info.extract(name),context);
  return context;
}
function monetaryText(message,symbol,expected){
  assert(message.includes(symbol),'Correct insufficient-account currency symbol must be shown: '+message);
  const escaped=symbol.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const match=message.match(new RegExp(escaped+'\\s*([\\d,]+(?:\\.\\d+)?)'));
  assert(match&&Number(match[1].replaceAll(',',''))===expected,'Displayed amount must retain the currency minor-unit owner: '+message);
}

let poolInitialized=false;
async function verifyNative(){
  const proof=(await call('queryRuntimeIdentity')).__returnCreditNativeObservation;
  assert(proof,'Worker driver evidence is required');assert.equal(proof.driver,'better-sqlite3');assert.equal(proof.primaryAvailable,true);assert.equal(proof.connectionIsPrimary,true);
  assert.equal(proof.storeSha256,report.storeSource.sha256,'The worker loaded the selected frozen Store');
  report.nativeDriverObservation=proof;report.engine=proof.driver;report.sourceSha256=report.sources[0].sourceSha256;
}
async function closeChecked(){
  report.poolClosed=await pool.close();assert.equal(report.poolClosed.closed,true,'The owned pool must report closure');
  assert.deepEqual(report.poolClosed.unknownOperations,[],'Unknown writes prohibit a passing regression');
  if(poolInitialized)assert.equal(report.poolClosed.acknowledged.length,3,'Every owned writer/reader must acknowledge closure');
}
if(fault==='missing-completion'){
  (async()=>{
    await pool.start();poolInitialized=true;await verifyNative();await closeChecked();lifecycle.assertStability(stability);
    fs.writeFileSync(path.join(root,'missing-completion-boundary.json'),JSON.stringify({fault,nativeDriver:report.nativeDriverObservation,poolClosed:report.poolClosed,assertionsCompleted:false,referencedWatchdogMs:45000},null,2)+'\n');
    console.log(JSON.stringify({fault,directory:root,closed:true,assertionsCompleted:false,waitingForReferencedWatchdog:true}));
    // All other handles are closed; the adopted referenced watchdog must reject
    // this missing outcome instead of letting an unfinished test exit(0).
  })().catch(error=>lifecycle.failEarly(error,'renderer-return-credit-missing-completion'));
}else {
let bodyError=null;

(async()=>{
  try {
    await pool.start();poolInitialized=true;await verifyNative();
    const initial=await call('queryRuntimeState');
    assert.equal(initial.settings.amountFormatVersion,2,'Use the normal V2 new-ledger initializer');
    assert.equal(initial.__counts.orders,0);assert.equal(initial.settings.initialAdminSetupRequired,true);
    await action('desktop-onboarding-start',{mode:'new'});
    const base=await call('queryRuntimeState'),baseCurrency=base.configs.find(row=>row.code==='currency_code');
    await action('desktop-system-record-save',{...base.configs.find(row=>row.code==='company_name'),entity:'configs',value:'Return Currency Regression'});
    await action('desktop-onboarding-progress',{stepId:'company',status:'completed'});
    await action('desktop-onboarding-complete',{teachingSkipped:true});
    await historicalCurrency(baseCurrency,'USD');
    let preset=await call('mutateCustomerCommissionInDatabase',['desktop-commission-preset-apply',{mode:'disabled',...actor}]);
    await call('mutateCustomerCommissionInDatabase',['desktop-commission-setup-confirm',{versionId:preset.versionId,confirmed:true,...actor}]);
    const usdCategory=await action('desktop-goods-category-save',{name:'USD return regression'});
    await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
    await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
    const usdGoods=await action('desktop-goods-save',{categoryId:usdCategory.id,name:'USD price',size:'8',color:'NATURE',originalPrice:'12.34',stock:10});
    assert.equal(usdGoods.id,1);
    index.returnNo=(await action('desktop-return-save',{customer:'Buyer',salesRep:'Rep',priceOverrideReason:'核对 USD 历史退货来源',items:[{goodsId:usdGoods.id,quantity:1,unitPrice:'12.34',size:'8',color:'NATURE'}]})).returnNo;
    await historicalCurrency(baseCurrency,'NGN');
    preset=await call('mutateCustomerCommissionInDatabase',['desktop-commission-preset-apply',{mode:'disabled',...actor}]);
    await call('mutateCustomerCommissionInDatabase',['desktop-commission-setup-confirm',{versionId:preset.versionId,confirmed:true,...actor}]);
    const first=await frame();report.unspentFrame=first;
    assert.equal(first.sql.payments,0);assert.equal(first.usdCustomer.returnBalance,1234);assert.equal(first.defaultCustomer.returnBalance,0);
    const priceBeforeSql=readonlySql();
    await runCase('Untouched USD cents and confirmation retain historical currency','Subject must pass',info=>priceControl(info,first));
    await runCase('Explicit USD override confirmation uses USD current and manual prices','Subject must pass',info=>priceControl(info,first,{price:1235,reason:'Focused USD price change control'}));
    assert.deepEqual(readonlySql(),priceBeforeSql,'Cancelled price confirmations change no business values');
    await runCase('Exact customer lookup forwards USD through thin state','Subject must pass',async info=>{const runtime=contextFor(info,first);const customer=await runtime.queryCustomerByExactName('Buyer',{currencyCode:'USD',excludeMerged:true});assert.equal(customer.returnBalance,1234);assert.equal(runtime.requests[0].filters.currencyCode,'USD');assert.equal(runtime.requests[0].filters.excludeMerged,true);return{customer,requests:runtime.requests};});
    await runCase('Explicit USD lookup remains authoritative with a populated cache','Subject must pass',async info=>{const runtime=contextFor(info,first,{full:true});const customer=await runtime.queryCustomerByExactName('Buyer',{currencyCode:'USD'});assert.equal(customer.returnBalance,1234);assert.equal(runtime.requests.length,1);return{customer,requests:runtime.requests};});
    await runCase('Untouched USD leaf credit guard ignores NGN zero account','Subject must pass',async info=>{const runtime=contextFor(info,first);const reason=runtime.returnCreditMutationBlockReason(first.row,'修改',first.usdCustomer);assert.equal(reason,'');return{reason};});
    await runCase('Saved historical USD Edit initializer passes the document currency','Subject must pass',async info=>{const runtime=contextFor(info,first);await runtime.openReturnEditor({id:'returnService',entity:'returns'},plain(first.row));assert.equal(runtime.requests[0].filters.currencyCode,'USD');return{requests:runtime.requests};});
    await runCase('Untouched USD actual Save callback passes its credit stage','Subject must pass',info=>editorControl(info,first,{expectedPass:true}));
    await runCase('Untouched USD actual Delete callback reaches official database check','Subject must pass',info=>deleteControl(info,first));
    const beforeEdit=readonlySql();
    const backend=await action('desktop-return-save',{id:first.row.id,returnNo:first.row.returnNo,currencyCode:'USD',customer:'Buyer',salesRep:'Rep',priceOverrideReason:'核对 USD 历史退货来源',
      items:first.row.items.map(item=>({goodsId:item.goodsId,quantity:item.quantity,size:item.size,color:item.color,unitPrice:'12.34',manualUnitPrice:'12.34',currentUnitPrice:'0'}))});
    const afterEdit=readonlySql();
    assert.equal(backend.row.currencyCode,'USD');assert.equal(backend.row.deductionAmount,1234);
    assert.deepEqual(afterEdit.accounts,beforeEdit.accounts);assert.deepEqual(afterEdit.goods,beforeEdit.goods);assert.deepEqual(afterEdit.numbers,beforeEdit.numbers);
    assert.deepEqual(afterEdit.items.map(row=>[row.unit_price,row.quantity,row.amount]),beforeEdit.items.map(row=>[row.unit_price,row.quantity,row.amount]));
    report.actualNativeBackendUnchangedEdit={accepted:true,row:backend.row,before:beforeEdit,after:afterEdit};
    const state=await call('queryRuntimeState');const currency=state.configs.find(row=>row.code==='currency_code');
    const category=await action('desktop-goods-category-save',{name:'NGN credit control'});
    const ngnGoods=await action('desktop-goods-save',{categoryId:category.id,name:'NGN credit',size:'10',color:'NATURE',originalPrice:'1000',stock:10});
    await action('desktop-return-save',{customer:'Buyer',salesRep:'Rep',currencyCode:'NGN',priceOverrideReason:'核对 NGN 历史退货来源',items:[{goodsId:ngnGoods.id,quantity:1,unitPrice:'1000',size:'10',color:'NATURE'}]});
    const multi=await frame();report.unspentMultiCurrencyFrame=multi;
    assert.equal(multi.defaultCustomer.returnBalance,100000);assert.equal(multi.usdCustomer.returnBalance,1234);
    await runCase('Mixed currency batch Delete callback uses separate authoritative accounts','Subject must pass',info=>deleteControl(info,multi,{batch:true}));
    await historicalCurrency(currency,'USD');
    // Normal main IPC initializes new customer balances at zero. The Store
    // fixture authoring boundary is broader; form this wallet through a real
    // return instead of using a compatibility opening-balance field.
    await action('desktop-customer-save',{name:'Other Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
    await action('desktop-return-save',{customer:'Other Buyer',salesRep:'Rep',priceOverrideReason:'核对独立客户退货来源',items:[{goodsId:1,quantity:8,unitPrice:'12.34',size:'8',color:'NATURE'}]});
    const order=(await call('mutateDesktopOrderCreateInDatabase',[{customer:'Buyer',salesRep:'Rep',currencyCode:'USD',items:[{goodsId:1,quantity:1}],...actor}])).order;
    assert.equal(order.currencyCode,'USD');
    await historicalCurrency(currency,'NGN');
    const payment=await call('mutateOrderPaymentInDatabase',[{orderNo:order.orderNo,returnDeduction:'5.00',cashAmount:'0',collection:true,method:'现金',...actor}]);
    report.realConsumption={orderNo:order.orderNo,payment:payment.payment};
    const spent=await frame();report.spentFrame=spent;
    assert.equal(spent.defaultCustomer.returnBalance,100000);assert.equal(spent.usdCustomer.returnBalance,734);assert.equal(spent.sql.payments,1);
    const usdDeleteReply=await call('queryReturnDeleteBlockReason',[{id:spent.row.id,returnNo:spent.row.returnNo}]);
    report.usdDeleteReply=usdDeleteReply;
    await runCase('Native delete getter exposes the USD insufficient account owner','Subject must pass',async()=>{assert.equal(usdDeleteReply.counts.currencyCode,'USD');assert.equal(usdDeleteReply.counts.returnCreditUsed,500);return usdDeleteReply;});
    await runCase('USD delete refusal displays actual 500 minor units as USD5','Subject must pass',async info=>{const context=deleteFormatter(info);const message=context.formatDatabaseDeleteBlockReason({entity:'returns'},spent.row,usdDeleteReply);monetaryText(message,'$',5);assert(!message.includes('₦'));return{message,reply:usdDeleteReply};});
    await runCase('Old main delete reply without currency metadata remains readable','Subject must pass',async info=>{const reply=plain(usdDeleteReply);delete reply.counts.currencyCode;delete reply.currencyCode;const message=deleteFormatter(info).formatDatabaseDeleteBlockReason({entity:'returns'},spent.row,reply);monetaryText(message,'$',5);return{message,reply};});
    await runCase('Structured currency wins over a stale text currency','Subject must pass',async info=>{const reply={...plain(usdDeleteReply),reason:'已有 NGN 500 退货余额被使用',counts:{...usdDeleteReply.counts,currencyCode:'USD'}};const message=deleteFormatter(info).formatDatabaseDeleteBlockReason({entity:'returns'},spent.row,reply);monetaryText(message,'$',5);assert(!message.includes('₦'));return{message};});
    await runCase('Legacy USD refusal preserves major-unit amount without rescaling','Subject must pass',async info=>{const reply={batch:false,returnNo:spent.row.returnNo,reason:'已有 USD 500 退货余额被使用',counts:{returnCreditUsed:500}};const message=deleteFormatter(info,{version:1}).formatDatabaseDeleteBlockReason({entity:'returns'},spent.row,reply);monetaryText(message,'$',500);return{message};});
    await runCase('Known singleton old reply can use its historical row currency','Subject must pass',async info=>{const reply={batch:false,returnNo:spent.row.returnNo,reason:'退货余额已经使用',counts:{returnCreditUsed:500}};const message=deleteFormatter(info).formatDatabaseDeleteBlockReason({entity:'returns'},spent.row,reply);monetaryText(message,'$',5);return{message};});
    await runCase('Unknown mixed or review currency preserves the backend reason','Subject must pass',async info=>{const reply={batch:true,reason:'历史退货账户的币种或流水待管理员核对',counts:{targetCount:2,currencyCode:'',returnCreditUsed:500}};const message=deleteFormatter(info).formatDatabaseDeleteBlockReason({entity:'returns'},spent.row,reply);assert.equal(message,reply.reason);return{message};});
    await runCase('Spent USD leaf guard cannot borrow abundant NGN balance','Subject must pass',async info=>{const runtime=contextFor(info,spent);const reason=runtime.returnCreditMutationBlockReason(spent.row,'修改',spent.usdCustomer);assert(reason.includes('不能修改'));assert(reason.includes('USD 5.00'));return{reason};});
    await runCase('Spent USD actual Save callback rejects using original currency','Subject must pass',info=>editorControl(info,spent,{expectedUsed:'5.00'}));
    await runCase('Changing the selected customer cannot reuse another USD wallet','Subject must pass',info=>editorControl(info,spent,{customer:'Other Buyer',expectedUsed:'5.00'}));
    await runCase('Spent USD actual Delete callback is denied by existing database guard','Subject must pass',info=>deleteControl(info,spent,{used:true}));
    await runCase('Spent mixed currency batch Delete callback reaches and obeys database guard','Subject must pass',info=>deleteControl(info,spent,{used:true,batch:true}));
    const beforeReject=readonlySql();
    let sameCustomerEditRejected,editRejected,deleteRejected;
    try{await action('desktop-return-save',{id:spent.row.id,returnNo:spent.row.returnNo,currencyCode:'USD',customer:'Buyer',salesRep:'Rep',priceOverrideReason:'核对已使用余额的原退货',items:spent.row.items.map(item=>({goodsId:item.goodsId,quantity:item.quantity,size:item.size,color:item.color,unitPrice:'12.34',manualUnitPrice:'12.34',currentUnitPrice:'0'}))});}catch(error){sameCustomerEditRejected={code:error.code,message:error.message};}
    assert(sameCustomerEditRejected,'Native backend must reject editing the original used USD return');
    assert.match(sameCustomerEditRejected.message,/已|使用|余额|抵扣/,'Rejection must identify used credit');
    try{await action('desktop-return-save',{id:spent.row.id,returnNo:spent.row.returnNo,currencyCode:'USD',customer:'Other Buyer',salesRep:'Rep',priceOverrideReason:'核对跨客户更正限制',items:spent.row.items.map(item=>({goodsId:item.goodsId,quantity:item.quantity,size:item.size,color:item.color,unitPrice:'12.34',manualUnitPrice:'12.34',currentUnitPrice:'0'}))});}catch(error){editRejected={code:error.code,message:error.message};}
    assert(editRejected,'Native backend must also reject moving a used return to another customer');
    try{await action('desktop-return-delete',{id:spent.row.id,returnNo:spent.row.returnNo});}catch(error){deleteRejected={code:error.code,message:error.message};}
    assert(deleteRejected,'Native backend must also reject deleting a used USD return');
    assert.deepEqual(readonlySql(),beforeReject,'Denied edit/delete must roll back values, revision, numbers, and accounts');
    report.actualNativeUsedGuard={sameCustomerEditRejected,editRejected,deleteRejected,businessUnchanged:true};
    await historicalCurrency(currency,'NGN');
    const ngnOrder=(await call('mutateDesktopOrderCreateInDatabase',[{customer:'Buyer',salesRep:'Rep',items:[{goodsId:ngnGoods.id,quantity:1}],...actor}])).order;
    await call('mutateOrderPaymentInDatabase',[{orderNo:ngnOrder.orderNo,returnDeduction:'500',cashAmount:'0',collection:true,...actor}]);
    const allReturns=(await call('queryDatabaseList',[{module:'returnService',page:1,pageSize:20}])).rows;
    const otherReturn=allReturns.find(row=>row.customer==='Other Buyer'),ngnReturn=allReturns.find(row=>row.customer==='Buyer'&&row.currencyCode==='NGN');
    const mixedReply=await call('queryReturnDeleteBlockReason',[{rows:[{id:otherReturn.id,returnNo:otherReturn.returnNo},{id:ngnReturn.id,returnNo:ngnReturn.returnNo}]}]);
    report.mixedDeleteReply=mixedReply;
    await runCase('Mixed batch getter identifies the actual NGN insufficient wallet','Subject must pass',async()=>{assert.equal(mixedReply.counts.currencyCode,'NGN');assert.equal(mixedReply.counts.returnCreditUsed,50000);return mixedReply;});
    await runCase('Mixed batch refusal never binds its first USD row or mixed total','Subject must pass',async info=>{const message=deleteFormatter(info,{company:'USD'}).formatDatabaseDeleteBlockReason({entity:'returns'},otherReturn,mixedReply);monetaryText(message,'₦',500);assert(!message.includes('$'));return{message,firstRowCurrency:otherReturn.currencyCode,mixedTotal:mixedReply.counts.deductionAmount};});
    await runCase('Old mixed NGN reason remains correct with extra stock text','Subject must pass',async info=>{const reply=plain(mixedReply);delete reply.counts.currencyCode;delete reply.currencyCode;reply.reason+='; 1 个商品库存不足';const message=deleteFormatter(info,{company:'USD'}).formatDatabaseDeleteBlockReason({entity:'returns'},otherReturn,reply);monetaryText(message,'₦',500);assert(!message.includes('$'));return{message};});
    await runCase('Legacy NGN refusal preserves its original major-unit amount','Subject must pass',async info=>{const reply={batch:true,reason:'已有 NGN 500 退货余额被使用',counts:{returnCreditUsed:500}};const message=deleteFormatter(info,{version:1,company:'USD'}).formatDatabaseDeleteBlockReason({entity:'returns'},otherReturn,reply);monetaryText(message,'₦',500);return{message};});
    await historicalCurrency(currency,'USD');
    const stockReturn=await action('desktop-return-save',{customer:'Other Buyer',salesRep:'Rep',priceOverrideReason:'库存不足的合法退货对照',items:[{goodsId:1,quantity:1,unitPrice:'12.34',size:'8',color:'NATURE'}]});
    const beforeSale=readonlySql();const stock=beforeSale.goods.find(row=>row.id===1).stock;
    await call('mutateDesktopOrderCreateInDatabase',[{customer:'Buyer',salesRep:'Rep',items:[{goodsId:1,quantity:stock}],...actor}]);
    await historicalCurrency(currency,'NGN');
    const stockReply=await call('queryReturnDeleteBlockReason',[{id:stockReturn.row.id,returnNo:stockReturn.returnNo}]);
    const stockSql=readonlySql();report.stockOnlyNative={reply:stockReply,sql:stockSql,return:stockReturn.row};
    assert.equal(stockSql.goods.find(row=>row.id===1).stock,0);assert.equal(stockReply.counts.returnCreditUsed,0);assert.equal(stockReply.counts.stockShortages[0].required,1);assert.equal(stockReply.counts.stockShortages[0].currentStock,0);
    await runCase('Legal sellout with untouched USD credit displays stock quantity1','Subject must pass',async info=>{const message=deleteFormatter(info).formatDatabaseDeleteBlockReason({entity:'returns'},stockReturn.row,stockReply);assert(message.includes('当前库存 0，删除需要扣回 1，'),'Quantity one must not become 0.01: '+message);assert(!message.includes('0.01'));return{message,reply:stockReply};});
    await runCase('Legacy stock quantity remains one with no currency scaling','Subject must pass',async info=>{const message=deleteFormatter(info,{version:1}).formatDatabaseDeleteBlockReason({entity:'returns'},stockReturn.row,stockReply);assert(message.includes('删除需要扣回 1，'));return{message};});
    assert.deepEqual(readonlySql(),stockSql,'All formatter/getter controls are read-only');
    assert(report.cases.every(row=>row.outcomes.subject.passed),'Renderer focused currency/price controls failed');
    assert.deepEqual(readonlySql().foreignKeys,[]);
    report.assertionsCompleted=true;
  } catch(error){bodyError=error;}
  finally{
    report.checkCount=report.cases.length;report.completedAt=new Date().toISOString();report.elapsedMs=Date.now()-Date.parse(report.startedAt);
    await lifecycle.finalize(report,bodyError,closeChecked,stability);
  }
})().catch(error=>lifecycle.failEarly(error,'renderer-return-credit-finalize'));
}
