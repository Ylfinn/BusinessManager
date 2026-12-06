const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert/strict');
const root=path.resolve(__dirname,'..');
const {_electron:electron}=require('../vendor/test-runner/node_modules/playwright');
const executablePath=require('../vendor/test-runner/node_modules/electron');
const runRoot=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-fix23-ipc-'));
function businessRows() {
  const db=new (require('node:sqlite').DatabaseSync)(path.join(runRoot,'data','business-manager.sqlite'),{readOnly:true});
  try {
    const tables={goods:'goods',orders:'sales_order',returns:'return_order',customers:'customer',
      stockHistory:'stock_history',auditLog:'audit_log',payments:'order_payment',orderItems:'sales_order_item',
      returnItems:'return_order_item',commissionLedger:'customer_commission_ledger',numberCounters:'business_no_counter'};
    const result=Object.fromEntries(Object.entries(tables).map(([name,table])=>[name,db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
    result.__revision=db.prepare('SELECT revision FROM dashboard_revision WHERE id=1').get().revision;
    return result;
  } finally { db.close(); }
}
let app;
(async()=>{
  const config=path.join(runRoot,'release-config.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  app=await electron.launch({executablePath,cwd:root,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],env:{...process.env,
    FRONTEND_AUDIT_SNAPSHOT:root,FRONTEND_AUDIT_RUN_ROOT:runRoot,FIX23_MOCK_AI:'1',BUSINESS_MANAGER_USER_DATA:path.join(runRoot,'data'),
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config}});
  const page=await app.firstWindow();page.setDefaultTimeout(15000);
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  const fixture=await page.evaluate(async()=>{
    const api=window.desktopAPI;
    const mutate=async(action,payload)=>{const current=await api.getAppState();const result=await api.mutateDatabase({action,payload,meta:{baseRevision:current.__revision}});return result.result || result;};
    const goods=(await api.queryDatabaseList({module:'goodsMaintain',page:1,pageSize:1})).rows[0];
    if(!goods?.id || !goods.categoryId) throw new Error('IPC fixture requires a persisted catalog item');
    await mutate('desktop-goods-save',{...goods,price:1000,originalPrice:1000,discount:1,stock:100});
    for(const rep of ['FIX23 A','FIX23 B']){await mutate('desktop-sales-rep-save',{name:rep,commissionRate:0});await mutate('desktop-customer-save',{name:rep,salesRep:rep});}
    const orders=[];
    for(const [rep,quantity] of [['FIX23 A',2],['FIX23 B',1],['FIX23 A',1]]){
      const result=await mutate('desktop-order-create',{customer:rep,salesRep:rep,items:[{goodsId:goods.id,quantity}]});
      await mutate('order-payment',{orderNo:result.order.orderNo,parts:{cashAmount:0},collection:true,allowZero:true,method:'现金'});orders.push(result.order);
    }
    const deleted=orders[2];await mutate('desktop-order-delete',{orderNo:deleted.orderNo,reason:'B03 IPC fixture'});
    const first=(await api.queryDatabaseDetail({module:'orders',businessNo:orders[0].orderNo})).row;
    return {deleted,goodsId:goods.id,month:orderAccountingDate(first).slice(0,7)};
  });
  const beforeRejectedReturn=businessRows();
  const rejected=await page.evaluate(async({deleted,goodsId})=>{
    const api=desktopAPI,current=await api.getAppState();
    try{await api.mutateDatabase({action:'desktop-return-save',payload:{customer:deleted.customer,salesRep:deleted.salesRep,sourceOrderNo:deleted.orderNo,
      items:[{goodsId,sourceOrderLineId:deleted.items[0].lineId,quantity:1,unitPrice:1000}]},meta:{baseRevision:current.__revision}});return '';}
    catch(error){return error.message;}
  },fixture);
  assert.match(rejected,/删除|有效/);
  const afterRejectedReturn=businessRows();
  for(const key of ['goods','orders','returns','customers','stockHistory','auditLog','__revision',
    'payments','orderItems','returnItems','commissionLedger','numberCounters']) assert.deepEqual(afterRejectedReturn[key],beforeRejectedReturn[key],'B03 zero writes '+key);
  const hashRows=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  fs.writeFileSync(path.join(runRoot,'sql-rollback-evidence.json'),JSON.stringify({
    kind:'independent-sql-ipc-return-rollback',qualification:'small-isolated-invariant-test-not-scale-acceptance',passed:true,
    rejected,checkedAt:new Date().toISOString(),tables:Object.keys(beforeRejectedReturn).map(key=>({
      key,beforeRows:Array.isArray(beforeRejectedReturn[key])?beforeRejectedReturn[key].length:undefined,
      afterRows:Array.isArray(afterRejectedReturn[key])?afterRejectedReturn[key].length:undefined,
      beforeSha256:hashRows(beforeRejectedReturn[key]),afterSha256:hashRows(afterRejectedReturn[key])})),
    revision:{before:beforeRejectedReturn.__revision,after:afterRejectedReturn.__revision}
  },null,2)+'\n');
  await page.evaluate(()=>openCommissionPayableSettlement({id:0,payableNo:'TEST-RECOVERY-PREVIEW',customerName:'抵偿核对示例',period:'2026-06',currencyCode:'NGN',grossEarned:50000,grossDeferred:50000,recoveryOffset:50000,remainingRecovery:0,netPayable:0}));
  assert.match(await page.locator('.commission-settlement-breakdown').innerText(),/本次抵偿/);
  assert.equal(await page.locator('.commission-settlement-breakdown > div').count(),5);
  await page.screenshot({path:path.join(runRoot,'settlement-offset-preview.png')});
  await page.locator('#modalCancel').click();
  await app.evaluate(({dialog},runRoot)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:pathJoin(runRoot,'matrix.xls')});function pathJoin(a,b){return a+'/'+b;}},runRoot);
  const exported=await page.evaluate(async()=>{
    state.data=await desktopAPI.getAppState();
    const definition=reportDefinitions().find(row=>row.id==='inventorySituationReport');
    const sheet=reportWorkbookQuerySheet(definition);
    const combined=await desktopAPI.exportReportWorkbookFromDatabase({querySheets:[sheet,{...sheet,name:'第二份库存矩阵'}]});
    let denied='';try{await desktopAPI.exportReportWorkbookFromDatabase({querySheets:[{...sheet,columns:[{key:'(SELECT password FROM app_user)',label:'forbidden'}]}]});}catch(error){denied=error.message;}
    return {combined,denied,keys:sheet.columns.map(c=>c.key)};
  });
  assert(exported.combined.path && fs.existsSync(exported.combined.path));assert.match(exported.denied,/不支持|INVALID/);assert(exported.keys.includes('total'));
  const XLSX=require('../vendor/ai-runtime/node_modules/@e965/xlsx'),book=XLSX.readFile(exported.combined.path);assert.equal(book.SheetNames.length,2);
  for(const name of book.SheetNames){
    const cells=XLSX.utils.sheet_to_json(book.Sheets[name],{header:1});
    assert(JSON.stringify(cells).includes('总数'));assert(JSON.stringify(cells).includes('NATURE'));
    const header=cells.find(row=>row.includes('商品名称') && row.includes('币种'));
    assert(header,'Current catalog valuation must keep the trusted catalog currency');
    const currencyIndex=header.indexOf('币种'),valueIndex=header.indexOf('总价值');
    const values=cells.slice(cells.indexOf(header)+1).filter(row=>typeof row[valueIndex]==='number');
    assert(values.length>0);assert(values.every(row=>row[currencyIndex]==='NGN'));
  }
  await app.evaluate(()=>globalThis.__fix23Store.mutateAiStore('provider-upsert',{provider:{id:'fixture',name:'Fixture',protocol:'openai-chat',baseUrl:'https://fixture.example/v1',enabled:true,businessDataPolicy:'summary'}}));
  const conversation=await page.evaluate(()=>desktopAPI.ai.startChat({message:'原始问题',useBusinessContext:false,defaultModelUniqueId:'fixture::model'}));
  const sourceId=await app.evaluate(async(_,{root,conversationId})=>{
    const store=globalThis.__fix23Store;
    const {id}=await store.mutateAiStore('message-append',{conversationId,role:'user',content:{text:'分析旧附件',attachments:[{name:'旧文件.csv',text:'ORIGINAL_ATTACHMENT_EVIDENCE'}]},actor:'test'});
    await store.mutateAiStore('message-append',{conversationId,role:'assistant',content:{text:'原回答'},actor:'test'});
    await store.mutateAiStore('message-append',{conversationId,role:'user',content:{text:'LATER_QUESTION_MUST_NOT_REPLAY'},actor:'test'});return id;
  },{root,conversationId:conversation.conversationId});
  const beforeMessages=await page.evaluate(id=>desktopAPI.ai.getChatHistory({conversationId:id}),conversation.conversationId);
  await page.evaluate(({conversationId,sourceId})=>desktopAPI.ai.startChat({conversationId,sourceUserMessageId:sourceId,message:'CLIENT_FORGED_HISTORY',attachmentIds:['UNSENT_DRAFT'],useBusinessContext:false,defaultModelUniqueId:'fixture::model'}),{conversationId:conversation.conversationId,sourceId});
  const replay=await app.evaluate(()=>globalThis.__fix23AiCalls.at(-1).messages);
  assert(JSON.stringify(replay).includes('ORIGINAL_ATTACHMENT_EVIDENCE'));assert(!/LATER_QUESTION|CLIENT_FORGED_HISTORY|UNSENT_DRAFT/.test(JSON.stringify(replay)));
  const afterMessages=await page.evaluate(id=>desktopAPI.ai.getChatHistory({conversationId:id}),conversation.conversationId);
  assert.equal(afterMessages.length,beforeMessages.length+1);assert.equal(afterMessages.at(-1).content.sourceUserMessageId,sourceId);
  await page.evaluate(async()=>{
    const api=desktopAPI;
    await mutateDesktopRoleSave({name:'限定销售统计',code:'fix23_scope',scope:'指定销售代表',dataScopeSalesReps:['FIX23 A'],permissions:['merchandisingStats','reportStats']});
    await mutateDesktopRoleSave({name:'仅AI',code:'fix23_ai',scope:'全部',permissions:['aiAssistant']});
    const roles=(await api.getAppState()).roles;
    const scoped=roles.find(row=>row.code==='fix23_scope'),ai=roles.find(row=>row.code==='fix23_ai');
    if(!scoped?.id || !ai?.id) throw new Error('IPC fixture roles were not persisted');
    await mutateDesktopUserSave({username:'fix23_scope',nickname:'test',roleId:scoped.id,role:scoped.name,password:'test123456',status:'启用'});
    await mutateDesktopUserSave({username:'fix23_ai',nickname:'test',roleId:ai.id,role:ai.name,password:'test123456',status:'启用'});
    await api.logout();await api.login({username:'fix23_scope',password:'test123456'});
  });
  // The scope oracle covers the whole fixture history, including an adjustment
  // recorded after midnight; its net amount remains exactly 2000.
  const stats=await page.evaluate(()=>desktopAPI.queryDatabaseStats({module:'merchandisingStats',page:1,pageSize:30,filters:{__scopeSalesReps:['FIX23 B']}}));
  assert.equal(stats.summary.orderAmount,2000);assert.equal(stats.rows.reduce((s,r)=>s+r.salesAmount,0),2000);
  await app.evaluate(async({BrowserWindow,dialog},root)=>{
    globalThis.__fix23Admin=new BrowserWindow({show:false,webPreferences:{preload:root+'/src/preload.js',contextIsolation:true,nodeIntegration:false}});
    await globalThis.__fix23Admin.loadFile(root+'/src/renderer/index.html');
    await globalThis.__fix23Admin.webContents.executeJavaScript("window.desktopAPI.login({username:'admin',password:'admin123'})");
    dialog.showSaveDialog=async()=>new Promise(resolve=>{globalThis.__fix23ExportDialog=resolve;});
  },root);
  await page.evaluate(()=>{window.__fix23PendingExport=desktopAPI.exportReportWorkbookFromDatabase({querySheets:[{name:'scope',query:{kind:'stats',module:'merchandisingStats',filters:{period:'2026-09'}},columns:[{key:'name',label:'商品'},{key:'salesAmount',label:'金额'}]}]}).then(value=>({value}),error=>({error:error.message}));});
  for(let i=0;i<100;i++){if(await app.evaluate(()=>Boolean(globalThis.__fix23ExportDialog)))break;await new Promise(resolve=>setTimeout(resolve,20));}
  await app.evaluate(async()=>globalThis.__fix23Admin.webContents.executeJavaScript(`(async()=>{const data=await desktopAPI.getAppState();const role=data.roles.find(row=>row.code==='fix23_scope');return desktopAPI.mutateDatabase({action:'desktop-role-save',payload:{...role,scope:'none',dataScopeSalesReps:['FIX23 A']},meta:{baseRevision:data.__revision}});})()`));
  const revokedPath=path.join(runRoot,'revoked.xls');
  await app.evaluate((_,filePath)=>globalThis.__fix23ExportDialog({canceled:false,filePath}),revokedPath);
  const pending=await page.evaluate(()=>window.__fix23PendingExport);assert(pending.error);assert(!fs.existsSync(revokedPath),'revoked access must not publish a file');
  await page.evaluate(()=>desktopAPI.login({username:'fix23_scope',password:'test123456'}));
  const none=await page.evaluate(()=>desktopAPI.queryDatabaseStats({module:'merchandisingStats',page:1,pageSize:30,filters:{__scopeSalesReps:['FIX23 A']}}));assert.equal(none.total,0);assert.equal(none.summary.orderAmount,0);
  const hidden=await page.evaluate(async({conversationId,sourceId})=>{
    await desktopAPI.logout();await desktopAPI.login({username:'fix23_ai',password:'test123456'});
    let dedicated='',foreign='';try{await desktopAPI.queryDatabaseList({module:'financialAdjustments',page:1,pageSize:10});}catch(error){dedicated=error.message;}
    try{await desktopAPI.ai.startChat({conversationId,sourceUserMessageId:sourceId,defaultModelUniqueId:'fixture::model'});}catch(error){foreign=error.message;}
    return {dedicated,foreign,data:await desktopAPI.getAppState(),bootstrap:await desktopAPI.bootstrapDatabase()};
  },{conversationId:conversation.conversationId,sourceId});
  assert(hidden.dedicated);assert(hidden.foreign);assert.deepEqual(hidden.data.financialAdjustments,[]);assert.equal(hidden.bootstrap.counts?.financialAdjustments,undefined);
  console.log('FIX23_IPC_PASS B03 B04 B11 B15 B19 '+runRoot);
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{if(app)await app.close();});
