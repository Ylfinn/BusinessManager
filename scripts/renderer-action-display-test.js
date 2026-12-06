'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const scriptRoot=path.basename(__dirname).toLowerCase()==='scripts'?__dirname:path.join(process.cwd(),'scripts');
const source=require(path.join(scriptRoot,'fixtures/renderer-review-source.cjs'))();
const runtime=require(path.join(scriptRoot,'fixtures/renderer-review-runtime.cjs'));
const output=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-action-display-'));
const report={sourcePath:source.sourcePath,sourceSha256:source.sourceSha256,testSha256:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),checks:[],
  limitations:['Actual renderer functions and modal helpers run in the existing structural DOM with controlled read endpoints.','No browser, trusted main-process authorization, native database mutation, scale or stability acceptance.']};
function context(currency='NGN',protocol=2){
  const value=runtime(source,{currency});value.window.BusinessMoneyProtocol={version:protocol};value.moneyV2=()=>protocol===2;
  value.currencySymbolFor=code=>code;
  value.CURRENCY_SYMBOL_PRESETS=['NGN','USD','XOF'].map(code=>({value:code,symbol:code}));
  value.runDatabaseHealthCheck=()=>{};value.rebuildRelationalDatabaseCache=()=>{};value.exportDatabaseHealthReport=()=>{};
  vm.runInContext(source.source.match(/const money =[^]*?\n\};/)[0],value);
  value.loadFunctions('currencyMoneyFor');return value;
}
function eventContext(company,protocol=2){
  const value=context(company,protocol);const saved=new Map();
  Object.assign(value,{MOBILE_EVENT_HISTORY_KEY:'fixture-events',MOBILE_EVENT_HISTORY_LIMIT:50,MOBILE_ISLAND_DISPLAY_MS:2800,
    mobileEventHistory:[],mobileHistoryUnread:0,mobileHistoryOpen:true,mobileIslandCurrent:null,mobileIslandQueue:[],
    mobileIslandTimer:0,mobileIslandAnimationTimer:0,localStorage:{setItem:(key,text)=>saved.set(key,text)},
    clearMobileHistoryIdleTimer(){},hideIslandClock(){},scheduleIslandIdleHide(){},openIslandEventTarget(){},
    formatDateTime:text=>String(text??''),mobileIslandTimeText:()=> '12:00'});
  for(const key of ['mobileHistoryList','mobileHistoryEmpty','mobileHistoryBadge','mobileHistoryButton','mobileIsland','mobileIslandText','mobileIslandTime','mobileIslandZone']){
    value.dom[key]=value.document.createElement('div');value.document.body.appendChild(value.dom[key]);
  }
  value.loadFunctions('normalizeInventoryMoveType','inventoryMoveIsRestock','islandCurrentActorName','goodsWarningThreshold','goodsNeedsStockWarning',
    'mobileActorRoleLabel','mobileEventTypeLabel','mobileIslandDisplay','mobileHistoryRecord','mobileEventTimeText','updateMobileHistoryBadge',
    'saveMobileEventHistory','renderMobileHistory','recordIslandEvent','hideMobileIsland','showNextMobileIsland','enqueueMobileIslandEvent',
    'recordInventorySubmittedIslandEvent','recordStockWarningsForGoodsIds','recordOrderPaymentIslandEvent','recordReturnIslandEvent');
  return value;
}
const suiteWatchdog=setTimeout(()=>{report.passed=false;report.watchdogError='Independent renderer suite watchdog expired';fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');process.exit(1);},45000);
async function check(name,run){try{report.checks.push({name,passed:true,evidence:await run()});}catch(error){report.checks.push({name,passed:false,error:error.stack});}}
const codes=['NGN','USD','XOF'],expected={NGN:'1,000',USD:'12.34',XOF:'1,000'};
function accounts(protocol=2){return codes.map((currency,index)=>({id:index+1,accountId:index+1,name:currency+' cash',accountName:currency+' cash',accountType:'cash',currency,status:'active',
  balance:protocol===2?{NGN:100000,USD:1234,XOF:1000}[currency]:{NGN:1000,USD:12.34,XOF:1000}[currency]}));}
(async()=>{
  for(const company of codes)for(const protocol of [1,2])await check('1024 normalized payment rows preserve currency, amounts and bounded formatting under '+company+' protocol '+protocol,()=>{
    const value=context(company,protocol);
    const dateFormatterSource=source.source.match(/const formatDateTime =[^]*?\n\};/);
    const padSource=source.source.match(/^const pad2 =[^\r\n]+/m);
    assert(dateFormatterSource&&padSource,'Actual renderer date formatter and padding helper required');
    vm.runInContext(padSource[0],value);
    vm.runInContext(dateFormatterSource[0],value);
    assert.equal(vm.runInContext('formatDateTime("2026-11-14T23:30:45")',value),'2026-11-14 23:30:45');
    value.loadFunctions('paymentRowsForOrder');
    const other=company==='USD'?'NGN':'USD';
    const records=Array.from({length:1024},(_,index)=>({
      time:index%2?'2026-11-15 00:00:00':'2026-11-14',
      currencyCode:index%2?undefined:company.toLowerCase(),commissionCurrencyCode:index%2?other:undefined,
      amount:1000,cashAmount:index%4?800:700,returnDeduction:100,commissionDeduction:100,prepaymentDeduction:index%4?0:100,remaining:2000,
      source:index%3?'':'历史收款',method:index%5?'':'银行转账',
      customerCommissionRate:0.06,salesCommissionRate:0.07,commissionRuleSnapshot:{name:'原历史规则'}
    }));
    // Exercise the display boundary using already normalized records.
    value.normalizedOrderPaymentRecords=()=>records;
    value.paymentRecordCashAmount=record=>record.cashAmount;
    value.paymentRecordReturnDeduction=record=>record.returnDeduction;
    value.paymentRecordCommissionDeduction=record=>record.commissionDeduction;
    const beforeRecords=JSON.stringify(records),formatter=value.currencyMoneyFor;let formatterCalls=0;
    value.currencyMoneyFor=(amount,code)=>{formatterCalls++;return formatter(amount,code);};
    const rows=value.paymentRowsForOrder({currencyCode:company});
    assert.equal(rows.length,1024);
    const firstRenderFormatterCalls=formatterCalls;
    const assertRows=(actualRows,minorProtocol,updatedSymbol=false)=>{for(let index=0;index<actualRows.length;index++){
      const code=index%2?other:company,minorFormat=minorProtocol&&code!=='XOF';
      const symbol=updatedSymbol&&code===company?company+'-updated':code;
      const values=minorFormat?['10',index%4?'8':'7','1','1','20',index%4?'0':'1']:['1,000',index%4?'800':'700','100','100','2,000',index%4?'0':'100'];
      assert.deepEqual(Array.from(actualRows[index]),[
        index%2?'2026-11-15 00:00:00':'2026-11-14 00:00:00',
        symbol+' '+values[0],symbol+' '+values[1],symbol+' '+values[2],symbol+' '+values[3],
        index%3?'订单收款':'历史收款',index%5?'本地记录':'银行转账',symbol+' '+values[4],symbol+' '+values[5]
      ]);
    }};
    assertRows(rows,protocol===2);
    assert.equal(JSON.stringify(records),beforeRecords);
    assert.equal(firstRenderFormatterCalls,11,'The six monetary columns must format each distinct currency/amount pair exactly once');
    // A later render observes the current protocol instead of old display strings.
    value.moneyV2=()=>protocol!==2;
    const nextRows=value.paymentRowsForOrder({currencyCode:company});
    assert.equal(nextRows.length,1024);
    assertRows(nextRows,protocol!==2);
    const nextRenderFormatterCalls=formatterCalls-firstRenderFormatterCalls;
    assert.equal(nextRenderFormatterCalls,11,'Each rendering must use its own bounded formatting cache');
    // Configuration changes also take effect on a later render of the same protocol.
    value.CURRENCY_SYMBOL_PRESETS.find(item=>item.value===company).symbol=company+'-updated';
    const thirdRows=value.paymentRowsForOrder({currencyCode:company});
    assert.equal(thirdRows.length,1024);
    assertRows(thirdRows,protocol!==2,true);
    const thirdRenderFormatterCalls=formatterCalls-firstRenderFormatterCalls-nextRenderFormatterCalls;
    assert.equal(thirdRenderFormatterCalls,11,'A later rendering must observe current currency display configuration');
    assert.equal(JSON.stringify(records),beforeRecords);
    return {rows:rows.length,monetaryCells:rows.length*6,formatterCallsFirstRender:firstRenderFormatterCalls,formatterCallsNextRender:nextRenderFormatterCalls,formatterCallsThirdRender:thirdRenderFormatterCalls,rawSnapshotsUnchanged:true,crossRenderProtocolObserved:true,crossRenderCurrencyConfigObserved:true};
  });
  for(const code of codes)for(const protocol of [1,2])await check('health counts remain counts in '+code+' protocol '+protocol,()=>{
    const value=context(code,protocol),metrics={};value.databaseHealthStatusClass=()=> 'ok';value.databaseHealthStatusLabel=()=> '正常';value.databaseHealthIssueList=()=>({});
    value.databaseHealthMetric=(label,amount)=>{metrics[label]=String(amount);return {};};value.loadFunctions('createDatabaseHealthCard');
    for(const [orders,goods] of [[100000,1000],[200000,512],[1,0]]){
      value.state.databaseHealthReport={ok:true,engine:'fixture',schemaVersion:19,issues:[],tableCounts:{sales_order:orders,goods}};
      value.createDatabaseHealthCard();assert.equal(Number(metrics['订单'].replaceAll(',','')),orders);assert.equal(Number(metrics['商品'].replaceAll(',','')),goods);
    }
    assert.equal(vm.runInContext('money(100000,"USD")',value),protocol===2?'1,000':'100,000','monetary conversion remains unchanged');return {metrics};
  });
  for(const company of codes)for(const protocol of [1,2])await check('period and transfer rows retain currency under '+company+' protocol '+protocol,async()=>{
    const value=context(company,protocol),rows=accounts(protocol);value.loadFunctions('financePeriodAccountCaption','financePeriodSnapshotTable','renderFinanceUtilityPage');
    value.renderTaskIsCurrent=()=>true;value.financeReferenceData=async()=>({accounts:rows,settings:{enabled:false}});
    value.dom.filters=value.document.createElement('div');value.dom.stats=value.document.createElement('div');value.dom.tableWrap=value.document.createElement('div');value.dom.tableHead=value.document.createElement('thead');value.dom.tableBody=value.document.createElement('tbody');
    const detail={rows:rows.map(row=>({...row,carriedOpeningBalance:row.balance,openingAdjustment:row.balance,incomeAmount:row.balance,expenseAmount:row.balance,
      transferInAmount:row.balance,transferOutAmount:row.balance,reconciliationAdjustment:row.balance,reversalAdjustment:0,closingBalance:row.balance}))};
    const wrap=value.financePeriodSnapshotTable(detail),table=wrap.children[0],body=table.children.find(node=>String(node.tagName).toLowerCase()==='tbody');
    const cells=body.children.filter(node=>String(node.tagName).toLowerCase()==='tr').map(row=>row.children.map(node=>node.textContent));
    for(let index=0;index<codes.length;index++)assert(cells[index].slice(2).every(text=>text===expected[codes[index]]));
    await value.renderFinanceUtilityPage({id:'financeTransfer',title:'Transfer'},1,'financeTransfer');
    const cards=value.nodes.filter(node=>String(node.tagName).toLowerCase()==='article'&&node.classList.contains('finance-balance-card'));
    assert.equal(cards.length,3);for(let index=0;index<codes.length;index++)assert(cards[index].innerHTML.includes(codes[index]+' '+expected[codes[index]]));
    return {cells};
  });
  for(const company of codes)for(const currency of codes)await check('payable account labels use '+currency+' under '+company,async()=>{
    const value=context(company),row=accounts().find(item=>item.currency===currency);value.userHasPermission=()=>true;
    value.commissionQuery=async(module,filters)=>{assert.equal(module,'financeAccounts');assert.equal(filters.currency,currency);return {rows:[row]};};
    value.commissionMoney=(amount,code)=>value.currencyMoneyFor(amount,code);value.loadFunctions('openCommissionPayableSettlement');
    await value.openCommissionPayableSettlement({id:1,payableNo:'PAY-1',currencyCode:currency,customerName:'Buyer',period:'2026-01',netPayable:0});
    const label=value.state.modal.fields.find(field=>field.key==='financeAccountId').options[1].label;
    assert.equal(label,row.name+' · '+currency+' '+expected[currency]);return {label};
  });
  for(const company of codes)for(const currency of codes)await check('payment confirmation tender uses '+currency+' under '+company,()=>{
    const value=context(company),amount=accounts().find(row=>row.currency===currency).balance;
    value.COMMISSION_RULE_TYPE_LABELS={disabled:'不启用佣金'};value.financePaymentAccountLabel=()=> 'Cash';
    value.loadFunctions('orderRemainingAmount','commissionOrderRuleLock','paymentConfirmMessage');
    const order={orderNo:'SO-1',customer:'Buyer',currencyCode:currency,orderAmount:amount,payableAmount:amount,paidAmount:0,commissionRuleSnapshot:{name:'None',type:'disabled',versionNo:1}};
    const parts={cashAmount:amount,returnDeduction:0,commissionDeduction:0,total:amount};
    const text=value.paymentConfirmMessage(order,parts,[{method:'现金',currency,amount}]);
    assert(text.includes('• 现金 · Cash · '+currency+' '+expected[currency]));
    const zero=value.paymentConfirmMessage({...order,payableAmount:0,orderAmount:0},{cashAmount:0,returnDeduction:0,commissionDeduction:0,total:0},[]);
    assert(zero.includes('• 本次无客户实付'));return {bullet:text.split('\n').find(line=>line.startsWith('• '))};
  });
  for(const company of codes)await check('stock and draft confirmation quantities stay integers under '+company,async()=>{
    const value=context(company);value.runtimeDataCount=()=>1;value.normalizeInventoryMoveType=amount=>String(amount??'');
    value.state.data.goods=[{id:101,stock:100}];value.loadFunctions('inventoryMoveEditItems','inventoryMoveStockDeltas','validateInventoryMoveStock','openStockDialog','submitInventoryDraft');
    let confirmation;value.confirmRiskAction=async text=>{confirmation=text;return true;};value.openInventoryOwnerDialog=()=>{};
    value.createInventoryEntryEditor=()=>({node:value.document.createElement('div'),ready:async()=>{},hasInvalidCategory:()=>false,
      getItems:()=>[{goodsId:101,itemName:'Fixture goods',size:'8',color:'NATURE',quantity:10,boxNo:1}]});
    value.openStockDialog(1);await value.state.modal.onSave();assert.equal(Number(confirmation.split('\n').find(row=>row.startsWith('总数量：')).slice(4).replaceAll(',','')),10);
    for(const quantity of [10,-3]){
      const move={id:1,orderNo:'INV-1',type:quantity<0?'库存':'进货',remark:quantity<0?'盘点调整':'补货登记',status:'草稿',quantity,items:[{goodsId:101,quantity}]};
      value.inventoryMoveDetailFromDatabase=async()=>move;value.ensureDialogGoodsForItemsLoaded=async()=>true;value.inventoryMoveIsDraft=()=>true;
      await value.submitInventoryDraft(move);assert.equal(Number(confirmation.split('\n').find(row=>row.startsWith('总数量：')).slice(4).replaceAll(',','')),quantity);
    }
    return {countsCorrect:true};
  });
  for(const company of codes)await check('valid fractional batch commission percentages render under '+company,()=>{
    const value=context(company);value.loadFunctions('percentValueText','percentRateText','batchGoodsAdjustment','batchGoodsAdjustmentDescription');
    for(const percent of [0,5,5.5,7,99.99]){
      const adjustment=value.batchGoodsAdjustment('customerCommissionRate',{value:String(percent)});
      assert.equal(value.batchGoodsAdjustmentDescription('customerCommissionRate',adjustment),'目标佣金比例：'+percent+'%');
    }
    return {fractionalPercentagesAccepted:true};
  });
  for(const company of codes)for(const protocol of [1,2])await check('inventory event popup and history preserve counts under '+company+' protocol '+protocol,()=>{
    const value=eventContext(company,protocol),observations=[];
    for(const quantity of [0,1,10,-3,1000]){
      value.mobileIslandCurrent=null;value.mobileIslandQueue=[];
      value.recordInventorySubmittedIslandEvent({id:1,orderNo:'INV-1',type:quantity<0?'库存':'进货',remark:quantity<0?'盘点调整':'补货登记',owner:'admin',quantity});
      const expected=quantity?'商品 <strong>'+Number(quantity).toLocaleString('zh-CN')+'</strong> 件':null;
      const popup=value.dom.mobileIslandText.innerHTML,history=value.dom.mobileHistoryList.innerHTML;
      assert.equal(value.mobileEventHistory[0].quantity,quantity);
      if(expected){assert(popup.includes(expected));assert(history.includes(expected));}else assert(!popup.includes('商品 <strong>'));
      observations.push({quantity,popup});
    }
    return {observations};
  });
  for(const company of codes)for(const protocol of [1,2])await check('stock warning popup and history preserve counts under '+company+' protocol '+protocol,()=>{
    const value=eventContext(company,protocol),observations=[];value.orderLineDisplayName=goods=>goods.itemName||goods.name;
    for(const stock of [0,1,10,1000]){
      value.state.data.goods=[{id:101,itemName:'Fixture goods',stock,warn:1000,size:'8',color:'NATURE'}];value.mobileIslandCurrent=null;value.mobileIslandQueue=[];
      value.recordStockWarningsForGoodsIds([101,101]);assert.equal(value.mobileEventHistory[0].stock,stock);
      const expected='剩余 <strong>'+Number(stock).toLocaleString('zh-CN')+'</strong>';
      const popup=value.dom.mobileIslandText.innerHTML,history=value.dom.mobileHistoryList.innerHTML;
      assert(popup.includes(expected));assert(history.includes(expected));observations.push({stock,popup});
    }
    return {observations};
  });
  report.passed=report.checks.every(row=>row.passed);fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({evidence:output,sourceSha256:report.sourceSha256,checks:report.checks.map(({name,passed})=>({name,passed}))},null,2));
  assert(report.passed,'Renderer action display regression failed');console.log('RENDERER_ACTION_DISPLAY_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(suiteWatchdog));
