'use strict';
// Browser plugin not available. Real Electron/Main/preload/IPC/SQLite exercise
// over normal business actions followed by an explicit archived-format replay.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const nativeMode=process.argv.includes('--native');
const legacySetupMode=process.argv.includes('--legacy-setup');
if(nativeMode&&!process.versions.electron){
  const result=cp.spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:180000});process.exit(result.status??1);
}
const {_electron}=require('../vendor/test-runner/node_modules/playwright'),native=require('../src/store/backup-native');
const {closeTestApplication}=require('./test-paths');
const json=JSON.stringify,project=path.resolve(__dirname,'..'),errors=[],checks=[];
let app,page,fixture,records=[],result,sourceHash,failure;
const check=name=>checks.push({name,passed:true});
function query(sql,params={}){const db=native.openNativeDatabase(fixture.file,{readonly:true});try{return native.sqlRows(db,sql,params);}finally{db.close();}}
function books(){return Object.fromEntries(['sales_order','sales_order_item','order_payment','order_payment_item_allocation','customer_commission_ledger','customer','goods','finance_transaction','stock_history','business_no_counter'].map(table=>[table,query('SELECT * FROM '+table+' ORDER BY rowid')]));}
function originalMoney(){return {payments:records.map(record=>query('SELECT id,commission_earned,commission_deferred,payload_json FROM order_payment WHERE id=$id',{$id:record.paymentId})[0]),
  allocations:records.flatMap(record=>query('SELECT id,payment_id,commission_amount,commission_earned,commission_deferred,payload_json FROM order_payment_item_allocation WHERE payment_id=$id ORDER BY id',{$id:record.paymentId})),
  ledger:records.map(record=>query('SELECT * FROM customer_commission_ledger WHERE id=$id',{$id:record.ledgerId})[0]),
  orderPaymentCopies:records.map(record=>JSON.parse(query('SELECT payload_json FROM sales_order WHERE id=$id',{$id:record.orderId})[0].payload_json).paymentRecords)};}
async function idle(){await page.waitForFunction(()=>document.querySelector('.history-repair-workspace [data-repair-results]')?.textContent.includes('待核对线索'));}
async function login(){await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});}
async function launch(){
  const config=path.join(fixture.root,'legacy-repair-release.json');fs.writeFileSync(config,json({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const env={...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:fixture.root,BUSINESS_MANAGER_USER_DATA:fixture.root,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:nativeMode?'0':'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:project,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],env});
  page=await app.firstWindow();page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push(error.message));await page.waitForLoadState('domcontentloaded');await login();
  assert.match(page.url(),/renderer\/index\.html$/);assert((await page.title()).length);check('real application identity and login');
}
async function mutate(action,payload){return page.evaluate(async request=>{const session=await desktopAPI.getSession();const reply=await desktopAPI.mutateDatabase({...request,meta:{baseRevision:session.revision}});applyDatabaseMutationResult(reply);return reply.result;},{action,payload});}
function replayLegacyEncoding(){
  const db=native.openNativeDatabase(fixture.file);
  try{
    db.run('BEGIN');
    for(const [index,record] of records.entries()){
      const payment=native.sqlRows(db,'SELECT * FROM order_payment WHERE id=$id',{$id:record.paymentId})[0],order=native.sqlRows(db,'SELECT * FROM sales_order WHERE id=$id',{$id:record.orderId})[0];
      const old=JSON.parse(payment.payload_json),orderPayload=JSON.parse(order.payload_json),raw=record.raw,header=Math.round(raw/100)*100,eventKey='legacy-payment:'+(record.paymentId+1000000);
      const allocations=old.allocations.map(allocation=>{const value={...allocation,commissionAmount:raw};for(const field of ['commissionEarned','commissionDeferred','commissionRuleVersionId','commissionCalculation'])delete value[field];return value;});
      const original={...old,allocations};for(const field of ['commissionEarned','commissionDeferred','commissionRuleVersionId','commissionPeriod','commissionEventKey','commissionCalculation'])delete original[field];
      const persisted={...original,commissionEarned:header,commissionDeferred:header,commissionRuleVersionId:payment.commission_rule_version_id,commissionPeriod:payment.commission_period,commissionEventKey:eventKey,
        allocations:allocations.map(value=>({...value,commissionRuleVersionId:payment.commission_rule_version_id,commissionEarned:raw,commissionDeferred:raw}))};
      db.run('UPDATE order_payment SET commission_event_key=$event,commission_earned=$head,commission_deferred=$head,payload_json=$payload WHERE id=$id',{$event:eventKey,$head:header,$payload:json(persisted),$id:record.paymentId});
      const child=native.sqlRows(db,'SELECT * FROM order_payment_item_allocation WHERE payment_id=$id',{$id:record.paymentId});assert.equal(child.length,1);
      db.run('UPDATE order_payment_item_allocation SET commission_amount=$raw,commission_earned=$head,commission_deferred=$head,commission_calculation_json=$calc,payload_json=$payload WHERE id=$id',
        {$raw:raw,$head:header,$calc:json({migrated:1,preserved:1}),$payload:json(persisted.allocations[0]),$id:child[0].id});
      db.run('UPDATE sales_order SET payload_json=$payload WHERE id=$id',{$payload:json({...orderPayload,paymentRecords:[persisted]}),$id:record.orderId});
      db.run("UPDATE customer_commission_ledger SET event_key=$event,event_type='legacy_payment_earned',payment_id=$old,earned_amount=$raw,deferred_amount=$raw,actor='system-migration',source_id=$source,payload_json=$payload WHERE id=$id",
        {$event:eventKey,$old:index===3?record.paymentId:record.paymentId+1000000,$raw:raw,$source:String(record.paymentId+1000000),$payload:json({migrated:true,preservedEarnedAmount:raw}),$id:record.ledgerId});
      const audit=native.sqlRows(db,"SELECT * FROM audit_log WHERE entity_no=$no AND action='订单收款' ORDER BY id DESC LIMIT 1",{$no:record.orderNo})[0];assert(audit);
      const oldAudit=JSON.parse(audit.payload_json),after={...orderPayload,paymentRecords:[original]};
      db.run('UPDATE audit_log SET created_at=$time,payload_json=$payload WHERE id=$id',{$time:payment.pay_time,$payload:json({...oldAudit,detail:{...(oldAudit.detail||{}),paymentRecord:original},after,afterJson:json(after)}),$id:audit.id});
    }
    db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','1') ON CONFLICT(key) DO UPDATE SET value='1'");
    db.run("INSERT INTO app_meta(key,value) VALUES('app_state_snapshot_dirty','1') ON CONFLICT(key) DO UPDATE SET value='1'");db.run('COMMIT');
  }catch(error){try{db.run('ROLLBACK');}catch{}throw error;}finally{db.close();}
}
function replayLegacySetup(){
  const db=native.openNativeDatabase(fixture.file);
  try{
    db.run('BEGIN');
    const settings=JSON.parse(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'",{},'{}'));
    delete settings.commissionSetup;delete settings.commissionSetupsByCurrency;
    const version=native.sqlRows(db,"SELECT v.* FROM commission_rule_version v JOIN commission_rule r ON r.id=v.rule_id WHERE r.code='legacy-product-rate-monthly' AND v.status='active' ORDER BY v.id LIMIT 1")[0];assert(version);
    // Reproduce an old book whose current default still uses the original
    // migrated rule; keep every earlier appointment and order reference.
    const assignment=native.sqlRows(db,"SELECT id FROM commission_rule_assignment WHERE scope_type='company' AND COALESCE(effective_to,'')='' ORDER BY effective_from DESC,id DESC LIMIT 1")[0];assert(assignment);
    db.run('UPDATE commission_rule_assignment SET rule_version_id=$version WHERE id=$id',{$version:version.id,$id:assignment.id});
    db.run("UPDATE app_meta SET value=$settings WHERE key='settings_json'",{$settings:json(settings)});
    db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','1') ON CONFLICT(key) DO UPDATE SET value='1'");
    db.run("INSERT INTO app_meta(key,value) VALUES('app_state_snapshot_dirty','1') ON CONFLICT(key) DO UPDATE SET value='1'");db.run('COMMIT');
  }catch(error){try{db.run('ROLLBACK');}catch{}throw error;}finally{db.close();}
}
(async()=>{
  let bytes;
  fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native:nativeMode,completeOnboarding:true,beforeMigration:async store=>{
    const actor={actor:'admin'},action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
    const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
    await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Archived collection representation',currencyCode:'NGN',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
    await action('desktop-sales-rep-save',{name:'Legacy UI representative',baseSalary:0,commissionRate:0});await action('desktop-customer-save',{name:'ALIMAT isolated UI',salesRep:'Legacy UI representative'});
    const category=await action('desktop-goods-category-save',{name:'Legacy UI hair'});
    for(const [index,price] of [19000,19000,119000,84000].entries()){
      const goods=await action('desktop-goods-save',{categoryId:category.id,size:String(20+index*2),color:'NATURE',originalPrice:price,stock:20,customerCommissionRate:0.05});
      const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'ALIMAT isolated UI',salesRep:'Legacy UI representative',items:[{goodsId:goods.id,quantity:1}]})).order;
      await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,parts:{cashAmount:price},collection:true,method:'现金'});
      const db=native.openNativeDatabase(store.getSqliteStorePath());try{const payment=native.sqlRows(db,'SELECT * FROM order_payment WHERE order_id=$id',{$id:order.id})[0],ledger=native.sqlRows(db,'SELECT id FROM customer_commission_ledger WHERE event_key=$event',{$event:payment.commission_event_key})[0];
        records.push({orderId:order.id,orderNo:order.orderNo,paymentId:payment.id,ledgerId:ledger.id,goodsId:goods.id,raw:price/20});}finally{db.close();}
      await action('desktop-goods-save',{id:goods.id,categoryId:category.id,size:String(20+index*2),color:'NATURE',originalPrice:price,stock:19,customerCommissionRate:0.09});
    }
    bytes=(await store.captureMoneyMigrationSource()).sourceDatabaseBytes;return{};
  }});
  fs.writeFileSync(fixture.file,bytes);if(legacySetupMode)replayLegacySetup();else replayLegacyEncoding();
  sourceHash=native.hashFile(fixture.file);fs.copyFileSync(fixture.file,path.join(fixture.root,'original-legacy.sqlite'));
  assert.deepEqual(records.map(record=>record.raw),[950,950,5950,4200]);
  if(!legacySetupMode)assert.equal(originalMoney().ledger.reduce((sum,row)=>sum+row.deferred_amount,0),12050);
  check(legacySetupMode?'normal scoped order/payment actions and isolated pre-confirmation legacy setup replay':'normal scoped order/payment actions and explicit verified archived-format replay');
  await launch();
  if(legacySetupMode){
    const immutable=()=>({...books(),...Object.fromEntries(['commission_rule','commission_rule_version','commission_rule_tier','commission_rule_component','commission_rule_assignment'].map(table=>[table,query('SELECT * FROM '+table+' ORDER BY rowid')]))});
    const before=immutable(),version=before.commission_rule_version.find(row=>row.status==='active'&&JSON.parse(row.snapshot_json).code==='legacy-product-rate-monthly-v1');assert(version);
    assert.equal(JSON.parse(query("SELECT value FROM app_meta WHERE key='settings_json'")[0].value).commissionSetup,undefined);
    const list=await page.evaluate(()=>desktopAPI.queryDatabaseList({module:'historicalRepairIssues',page:1,pageSize:20}));assert(list.rows.some(row=>row.issueKey==='commission-setup:1'));
    await page.evaluate(async()=>{setActive('dataManage');await openHistoryRepairWorkbench();});await idle();
    const preview=page.locator('[data-repair-preview="commission-setup:1"]');await preview.click();
    await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认沿用旧版规则');
    const message=await page.locator('#appDialogMessage').innerText();assert(message.includes('沿用已有旧版默认规则'));assert(message.includes('原规则生效日期：'+version.effective_from));assert(!/首次确认并立即启用|确认并立即启用/.test(message));
    assert.deepEqual(immutable(),before);await page.screenshot({path:path.join(fixture.root,'legacy-setup-confirm.png')});check('real legacy setup confirmation shows original effective date and carry-forward wording before any business change');
    await page.locator('#appDialogCancel').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});assert.deepEqual(immutable(),before);
    assert.equal(JSON.parse(query("SELECT value FROM app_meta WHERE key='settings_json'")[0].value).commissionSetup,undefined);check('cancel leaves historical setup unconfirmed and all rules/transactions untouched');
    await preview.click();await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认沿用旧版规则');await page.locator('#appDialogOk').click();
    await page.waitForFunction(()=>document.querySelector('#appDialogMessage')?.innerText.includes('历史修复已完成'));await page.getByRole('button',{name:'知道了',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});await idle();
    assert.equal(await page.locator('[data-repair-preview="commission-setup:1"]').count(),0);
    const settings=JSON.parse(query("SELECT value FROM app_meta WHERE key='settings_json'")[0].value);assert.equal(settings.commissionSetup.status,'confirmed');assert.equal(settings.commissionSetup.confirmedVersionId,version.id);assert.equal(settings.commissionSetup.legacyCarryForward,true);
    assert.deepEqual(immutable(),before);assert(query("SELECT id FROM historical_repair WHERE kind='commission-setup' AND status='applied'").length===1);assert(query("SELECT id FROM audit_log WHERE action='历史数据修复'").length===1);
    assert(fs.readdirSync(path.join(fixture.root,'backups','history-repair')).some(name=>name.endsWith('.sqlite')));check('explicit confirmation writes only setup/evidence/audit while original rules, assignments, amounts and dates remain identical');
    await page.locator('#modalCancel').click();await page.locator('#modalBackdrop').waitFor({state:'hidden'});await closeTestApplication(app);app=null;await launch();
    assert.equal(JSON.parse(query("SELECT value FROM app_meta WHERE key='settings_json'")[0].value).commissionSetup.confirmedVersionId,version.id);assert.deepEqual(immutable(),before);
    assert.equal((await page.evaluate(()=>desktopAPI.queryDatabaseList({module:'historicalRepairIssues',page:1,pageSize:20}))).rows.filter(row=>row.issueKey==='commission-setup:1').length,0);check('restart retains explicit legacy confirmation without rewriting history or reopening setup issue');
    assert.equal(native.hashFile(path.join(fixture.root,'original-legacy.sqlite')),sourceHash);assert.deepEqual(errors,[]);
    result={passed:true,mode:'legacy-setup',driver:nativeMode?'native':'builtin',checks,errors,ruleVersionId:version.id,originalEffectiveFrom:version.effective_from,originalSourcePreserved:true,evidence:fixture.root};return;
  }
  await page.evaluate(async()=>{await mutateDesktopRoleSave({name:'Legacy repair viewer',code:'legacy_repair_viewer',scope:'全部',permissions:['dataManage']});const role=state.data.roles.find(row=>row.code==='legacy_repair_viewer');await mutateDesktopUserSave({username:'legacy-repair-viewer',nickname:'Read only fixture',roleId:role.id,role:role.name,password:'ViewerFixture123!',status:'启用'});});
  const denied=await app.evaluate(async({BrowserWindow},input)=>{
    const window=new BrowserWindow({show:false,webPreferences:{preload:input.project+'/src/preload.js',contextIsolation:true,nodeIntegration:false}});try{
      await window.loadFile(input.project+'/src/renderer/index.html');return await window.webContents.executeJavaScript(`(async()=>{await desktopAPI.login({username:'legacy-repair-viewer',password:'ViewerFixture123!'});const failures=[];for(const request of [{action:'desktop-history-repair-preview',payload:{issueKey:'legacy-commission-backfill:${input.ledgerId}',historyRepairAuthorized:true}},{action:'desktop-history-repair-confirm',payload:{previewId:'forged',evidenceHash:'forged',historyRepairAuthorized:true,confirmAmounts:true}}]){const session=await desktopAPI.getSession();try{await desktopAPI.mutateDatabase({...request,meta:{baseRevision:session.revision}});failures.push(null);}catch(error){failures.push({code:error.code,message:error.message});}}return failures;})()`);
    }finally{window.close();}
  },{project,ledgerId:records[0].ledgerId});
  assert(denied.every(error=>error&&/管理员|FORBIDDEN/.test(error.message)));check('trusted main rejects nonadministrator preview and confirmation including forged authorization');
  const task=await page.evaluate(()=>desktopAPI.moneyMigrationCreate());assert.equal(task.stage,'review');
  const oldTasks=await page.evaluate(()=>desktopAPI.moneyMigrationList());assert(oldTasks.some(row=>row.taskId===task.taskId));
  const originalLedger=originalMoney().ledger.map(row=>({...row,payment_id:undefined})),baselineBooks=books();
  for(const bad of [{expectedSourceGeneration:'wrong-ledger',expectedSourceRevision:task.sourceRevision},{expectedSourceGeneration:task.sourceGeneration,expectedSourceRevision:task.sourceRevision+1}]){
    await assert.rejects(mutate('desktop-history-repair-preview',{issueKey:'legacy-commission-backfill:'+records[0].ledgerId,...bad}),/账本|版本|变化|来源/);
    assert.deepEqual(books(),baselineBooks);
  }
  check('wrong generation or stale source revision cannot even stage a repair preview');
  await page.evaluate(async context=>{setActive('dataManage');await openHistoryRepairWorkbench(context);},{search:records[0].orderNo,sourceRevision:task.sourceRevision,sourceGeneration:task.sourceGeneration});
  await idle();
  for(const [index,record] of records.slice(0,3).entries()){
    if(index){await page.getByRole('searchbox',{name:'搜索历史检查记录'}).fill(record.orderNo);await page.getByRole('searchbox',{name:'搜索历史检查记录'}).press('Enter');await idle();}
    const button=page.locator('[data-repair-preview="legacy-commission-backfill:'+record.ledgerId+'"]');await button.waitFor({state:'visible'});
    const beforePreview=books();await button.click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认修复旧版记录');
    await page.locator('#appDialogMessage').waitFor({state:'visible'});
    const message=await page.locator('#appDialogMessage').innerText();assert(message.includes('ALIMAT isolated UI'));assert(message.includes(record.orderNo));
    assert(message.includes('原付款时间：'));assert(message.includes('保留佣金台账原始权益'));assert(message.includes('原收款的已计佣金记录'));assert(message.includes('商品分摊第 1 行'));assert(!message.includes('确认追加补正'));
    assert(message.includes(index===2?'6,000 → 5,950':'1,000 → 950'));assert.deepEqual(books(),beforePreview);
    await page.screenshot({path:path.join(fixture.root,'legacy-repair-confirm-'+index+'.png')});check('concrete original receipt/allocation amounts before confirmation '+index);
    if(index===0){await page.locator('#appDialogCancel').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});assert.deepEqual(books(),beforePreview);check('cancel preserves all original business rows');await button.click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});}
    await page.locator('#appDialogOk').click();
    await page.waitForFunction(()=>document.querySelector('#appDialogMessage')?.innerText.includes('历史修复已完成'));
    await page.getByRole('button',{name:'知道了',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});await idle();
    const payment=query('SELECT * FROM order_payment WHERE id=$id',{$id:record.paymentId})[0];assert.equal(payment.commission_earned,record.raw);assert.equal(payment.commission_deferred,record.raw);
    assert(query('SELECT * FROM order_payment_item_allocation WHERE payment_id=$id',{$id:record.paymentId}).every(row=>row.commission_earned===record.raw&&row.commission_deferred===record.raw));
    assert.equal(query('SELECT payment_id FROM customer_commission_ledger WHERE id=$id',{$id:record.ledgerId})[0].payment_id,record.paymentId);check('real IPC commits only recorded representation and unique payment link '+index);
  }
  await page.locator('#modalCancel').click();await page.locator('#modalBackdrop').waitFor({state:'hidden'});
  const repaired=originalMoney();assert.deepEqual(repaired.ledger.map(row=>({...row,payment_id:undefined})),originalLedger);assert.equal(repaired.ledger.reduce((sum,row)=>sum+row.deferred_amount,0),12050);
  assert(query("SELECT status FROM historical_repair WHERE kind='legacy-commission-backfill'").filter(row=>row.status==='applied').length===3);assert(query("SELECT id FROM audit_log WHERE action='历史数据修复'").length>=3);
  assert(fs.readdirSync(path.join(fixture.root,'backups','history-repair')).some(name=>name.endsWith('.sqlite')));check('backup/evidence/audit commit and original raw 12050 rights remain unchanged');
  const afterContext=await page.evaluate(()=>desktopAPI.queryDatabaseList({module:'historicalRepairIssues',page:1,pageSize:20}));
  assert(afterContext.sourceRevision>task.sourceRevision);assert.equal(afterContext.sourceGeneration,task.sourceGeneration);
  assert((await page.evaluate(()=>desktopAPI.moneyMigrationList())).some(row=>row.taskId===task.taskId));
  await assert.rejects(page.evaluate(input=>desktopAPI.moneyMigrationBuild(input),{taskId:task.taskId,taskRevision:task.taskRevision}),/变化|重新|版本|来源/);check('old immutable upgrade task remains saved and cannot build after repair');
  await closeTestApplication(app);app=null;await launch();assert.equal(query("SELECT value FROM app_meta WHERE key='amount_format_version'")[0].value,'1');assert.deepEqual(originalMoney(),repaired);check('restart retains original-unit repaired values and all legacy rights');
  await page.evaluate(async id=>{const detail=await desktopAPI.queryDatabaseDetail({module:'orders',rowId:id});await openOrderEditor(moduleById('orderMoney'),detail.row);},records[0].orderId);
  await page.locator('textarea[data-key="remark"]').fill('Historical encoding repaired; delivery note only');await page.locator('#modalSave').click();await page.locator('#appDialogOk').waitFor({state:'visible'});await page.locator('#appDialogOk').click();await page.locator('#modalBackdrop').waitFor({state:'hidden'});
  assert.deepEqual(originalMoney(),repaired);check('normal paid-order note editor does not rescale repaired payment/allocation records');
  const newOrder=await mutate('desktop-order-create',{customer:'ALIMAT isolated UI',salesRep:'Legacy UI representative',items:[{goodsId:records[0].goodsId,quantity:1}]});
  await mutate('order-payment',{orderNo:newOrder.order.orderNo,parts:{cashAmount:19000},collection:true,method:'现金'});assert.deepEqual(originalMoney(),repaired);check('new normal order/collection does not re-round prior repaired records');
  const fresh=await page.evaluate(()=>desktopAPI.moneyMigrationCreate());assert.notEqual(fresh.taskId,task.taskId);assert.equal(fresh.sourceGeneration,task.sourceGeneration);assert(fresh.sourceRevision>task.sourceRevision);check('a fresh upgrade task captures the repaired source while retaining old task');
  assert.equal(native.hashFile(path.join(fixture.root,'original-legacy.sqlite')),sourceHash);assert.deepEqual(errors,[]);
  result={passed:true,driver:nativeMode?'native':'builtin',sourceEncoding:'normal business actions plus explicit verified historical persistence replay',checks,errors,records,oldTaskId:task.taskId,newTaskId:fresh.taskId,oldSourceHash:sourceHash,originalSourcePreserved:true,originalLedgerDeferredTotal:12050,evidence:fixture.root};
})().catch(async error=>{failure={message:error.message,stack:error.stack};console.error(error.stack);process.exitCode=1;if(page){console.error((await page.locator('#appDialogMessage').innerText().catch(()=>''))+'\n'+(await page.locator('.history-repair-workspace').innerText().catch(()=>'')));if(fixture)await page.screenshot({path:path.join(fixture.root,'legacy-repair-ui-failed.png')}).catch(()=>{});}})
.finally(async()=>{try{if(app)await closeTestApplication(app);}catch(error){failure={message:error.message,stack:error.stack,cause:failure};process.exitCode=1;throw error;}finally{if(fixture)fs.writeFileSync(path.join(fixture.root,'legacy-repair-ui-result.json'),json({...result,passed:!!result&&!process.exitCode,checks,errors,failure,normalExit:true},null,2));}if(result&&!process.exitCode){result.normalExit=true;console.log('LEGACY_COMMISSION_BACKFILL_UI_PASS',json(result));}})
.catch(error=>{console.error(error.stack);process.exitCode=1;});
