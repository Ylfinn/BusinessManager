'use strict';
// Browser plugin not available. Exercise the real Electron renderer, preload,
// IPC and isolated SQLite through the repository's Playwright Electron harness.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
const {closeTestApplication}=require('./test-paths');
const native=require('../src/store/backup-native');
const ledgerMode=process.argv.includes('--ledger'),ROWS=ledgerMode?1:73,errors=[];let app,page,fixture;
let ledgerEvidence,sourceHash,checks=0,completedResult,completedMarker;
async function idle(){await page.waitForFunction(()=>{const host=document.querySelector('.money-migration-review');return host&&!host.hasAttribute('aria-busy');});}
async function choose(trigger,value){
  const id=await trigger.getAttribute('aria-controls');await trigger.click();
  await page.locator('#'+id).getByRole('option',{name:value,exact:typeof value==='string'}).click();
}
function mirror(key){return page.locator('select[data-money-resolution="'+key+'"]');}
async function chooseRecord(key,value){await choose(mirror(key).locator('..').getByRole('combobox'),value);assert.equal(await mirror(key).inputValue(),value);}
async function setWindow(width,height){
  await app.evaluate(({BrowserWindow},bounds)=>{const window=BrowserWindow.getAllWindows().find(item=>item.webContents.getURL().includes('/renderer/index.html'));if(!window)throw Error('Expected renderer window');window.setBounds({...bounds,x:80,y:50});},{width,height});
  await page.waitForFunction(width=>window.innerWidth<=width&&window.innerWidth>=width-32,width);
}
async function assertLayout(label){
  const actual=await page.evaluate(()=>{
    const modal=document.querySelector('.money-migration-modal'),box=modal.getBoundingClientRect(),body=modal.querySelector('.modal-body'),review=modal.querySelector('.money-migration-review'),bodyStyle=getComputedStyle(body);
    const overflow=[...modal.querySelectorAll('button,textarea,.smart-select')].filter(node=>{
      const style=getComputedStyle(node),r=node.getBoundingClientRect();return style.display!=='none'&&style.visibility!=='hidden'&&r.width>2&&(r.left<box.left-2||r.right>box.right+2);
    }).map(node=>({text:(node.getAttribute('aria-label')||node.textContent||'').trim().slice(0,80),x:node.getBoundingClientRect().x,width:node.getBoundingClientRect().width}));
    return {viewport:{width:innerWidth,height:innerHeight},modal:{x:box.x,y:box.y,right:box.right,bottom:box.bottom},
      reviewWidth:review.getBoundingClientRect().width,availableWidth:body.clientWidth-parseFloat(bodyStyle.paddingLeft)-parseFloat(bodyStyle.paddingRight),overflow};
  });
  assert(actual.modal.x>=-1&&actual.modal.right<=actual.viewport.width+1,label+' modal must fit horizontally');
  assert(actual.modal.y>=-1&&actual.modal.bottom<=actual.viewport.height+1,label+' modal must fit vertically');
  assert.deepEqual(actual.overflow,[],label+' controls must remain within the modal');
  assert(actual.reviewWidth>=actual.availableWidth-4,label+' review must span the modal body rather than leaving an empty grid column');
  await page.screenshot({path:path.join(fixture.root,'migration-review-'+label+'.png')});
  return actual;
}
function assertSourceUnchanged(){
  assert.equal(native.hashFile(fixture.file),sourceHash,'Review and candidate actions must preserve the active legacy database bytes');
  assert.equal(fixture.readTable('app_meta').find(row=>row.key==='amount_format_version')?.value||'1','1','Review must not activate the candidate');
  checks++;
}
async function confirmReconciliation(reason){
  const area=page.locator('.money-review-reconcile');
  await area.locator('summary').click();
  await page.getByRole('textbox',{name:'兼容快照核对原因',exact:true}).fill(reason);
  await area.getByRole('checkbox').check();
  await page.getByRole('button',{name:'确认重建兼容快照并重检',exact:true}).click();
  await page.locator('#appDialogBackdrop').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认按账本重建兼容快照');
  assert.match(await page.locator('#appDialogMessage').innerText(),/不修改原账本/);
  await page.locator('#appDialogOk').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});await idle();
}
async function assertLedgerBlocked(read,label){
  const task=await read(),issues=task.issues.filter(issue=>issue.code==='MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED');
  assert.equal(issues.length,2,label+' must retain both earned and deferred ledger disagreements');
  for(const issue of issues){
    assert.equal(issue.id,String(ledgerEvidence.paymentId));assert.equal(issue.ledgerId,ledgerEvidence.ledgerId);
    assert.equal(issue.orderNo,ledgerEvidence.orderNo);assert.equal(issue.expectedValue,13);assert.equal(issue.actualValue,12);
    assert.equal(issue.currencyCode,'USD','The comparison must identify its historical currency');
  }
  assert.deepEqual(issues.map(issue=>issue.field).sort(),['commission_deferred','commission_earned']);
  assert.equal(task.canConvert,false);assert.equal(task.candidateReady,false);
  assert.equal(await page.getByRole('button',{name:'生成升级候选库',exact:true}).count(),0,label+' must not offer candidate generation');
  const rows=page.locator('.money-review-row.conflict');
  let rendered=0;
  for(const row of await rows.all()){
    if((await row.locator('code').textContent()).includes('MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED')){
      rendered++;
      await row.locator('summary').click();
      const text=await row.innerText();assert(text.includes(ledgerEvidence.orderNo));
      assert(text.includes('付款 '+ledgerEvidence.paymentId));assert(text.includes('佣金台账 '+ledgerEvidence.ledgerId));
      assert.match(text,/已计佣金|递延佣金/);assert.match(text,/佣金台账金额/);assert.match(text,/付款记录金额/);
      assert.match(text,/币种 USD/);assert(!text.includes('commission_earned')&&!text.includes('commission_deferred'),'User-facing money explanations must use Chinese field names');
      const amounts=await row.locator('.money-review-comparison dd').allTextContents();assert.deepEqual(amounts,['13','12']);
    }
  }
  assert.equal(rendered,2,label+' must render both concrete ledger issues');
  assertSourceUnchanged();checks++;
  await page.screenshot({path:path.join(fixture.root,'migration-review-ledger-'+label+'.png')});
  return task;
}
(async()=>{
  let oldBytes;
  fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',completeOnboarding:true,beforeMigration:async store=>{
    await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Review UI representative',baseSalary:120,commissionRate:0,actor:'admin'});
    if(ledgerMode){
      const actor={actor:'admin'},action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
      const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
      await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Review UI commission rule',currencyCode:'USD',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
      await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
      await action('desktop-customer-save',{name:'Review UI ledger buyer',salesRep:'Review UI representative'});
      const category=await action('desktop-goods-category-save',{name:'Review UI ledger goods'});
      const goods=await action('desktop-goods-save',{categoryId:category.id,size:'20',color:'NATURE',originalPrice:120,stock:10,customerCommissionRate:0.1});
      const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Review UI ledger buyer',salesRep:'Review UI representative',items:[{goodsId:goods.id,quantity:1}]})).order;
      await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,parts:{cashAmount:120},collection:true,method:'现金'});
      const ledgerDb=native.openNativeDatabase(store.getSqliteStorePath());
      try{
        const payment=native.sqlRows(ledgerDb,'SELECT * FROM order_payment WHERE order_no=?',[order.orderNo])[0];
        const ledger=native.sqlRows(ledgerDb,'SELECT * FROM customer_commission_ledger WHERE payment_id=?',[payment.id])[0];
        assert.equal(payment.commission_earned,12);assert.equal(ledger.earned_amount,12);assert.equal(ledger.deferred_amount,12);
        ledgerEvidence={orderNo:order.orderNo,paymentId:payment.id,ledgerId:ledger.id};
      }finally{ledgerDb.close();}
    }
    const db=native.openNativeDatabase(store.getSqliteStorePath());
    try{
      const source=native.sqlRows(db,'SELECT * FROM sales_rep_salary_history')[0],columns=Object.keys(source),insert=db.native.prepare('INSERT INTO sales_rep_salary_history('+columns.map(native.quoted).join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');
      db.run('BEGIN');
      for(let id=2;id<=ROWS;id++){
        const period=(1800+Math.floor((id-2)/12))+'-'+String((id-2)%12+1).padStart(2,'0'),row={...source,id,effective_period:period,payload_json:JSON.stringify({...JSON.parse(source.payload_json),id,effectivePeriod:period})};
        insert.run(...columns.map(column=>row[column]));
      }
      db.run('COMMIT');
    }finally{db.close();}
    oldBytes=(await store.captureMoneyMigrationSource()).sourceDatabaseBytes;
    return {currencyResolutions:Object.fromEntries(Array.from({length:ROWS},(_,i)=>['sales_rep_salary_history:'+(i+1),'USD']))};
  }});
  fs.writeFileSync(fixture.file,oldBytes);
  // A genuine SQL/payload discrepancy supplies a real non-currency issue. This
  // writes only the disposable test fixture, never an existing user's ledger.
  const legacy=native.openNativeDatabase(fixture.file);
  try{
    const id=ledgerMode?1:3,row=native.sqlRows(legacy,'SELECT * FROM sales_rep_salary_history WHERE id=?',[id])[0];
    legacy.native.prepare('UPDATE sales_rep_salary_history SET payload_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(row.payload_json),baseSalary:119}),id);
    if(ledgerMode)legacy.native.prepare('UPDATE customer_commission_ledger SET earned_amount=13,deferred_amount=13 WHERE id=?').run(ledgerEvidence.ledgerId);
  }
  finally{legacy.close();}
  const project=path.resolve(__dirname,'..'),config=path.join(fixture.root,'review-ui-release.json');
  fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const env={...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:fixture.root,BUSINESS_MANAGER_USER_DATA:fixture.root,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config};
  delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:project,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],env});
  page=await app.firstWindow();page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push(error.message));await page.waitForLoadState('domcontentloaded');
  await setWindow(1280,800);
  assert.match(page.url(),/renderer\/index\.html$/);assert((await page.title()).length>0);
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  sourceHash=native.hashFile(fixture.file);
  await page.evaluate(()=>setActive('dataManage'));await page.getByRole('button',{name:'准备账本升级',exact:true}).click();await page.getByRole('button',{name:'高级核对',exact:true}).click();
  await page.getByRole('button',{name:'新建升级核对任务',exact:true}).click();await mirror('sales_rep_salary_history:1').waitFor({state:'attached'});await idle();
  const list=await page.evaluate(()=>nativeDesktopAPI.moneyMigrationList());assert.equal(list.length,1);const taskId=list[0].taskId;
  const read=()=>page.evaluate(taskId=>nativeDesktopAPI.moneyMigrationRead({taskId}),taskId);
  if(ledgerMode){
    await page.getByRole('button',{name:'其他异常',exact:true}).click();await idle();
    let blocked=await assertLedgerBlocked(read,'initial');
    assert.equal(blocked.summary.pendingCurrencyCount,1);
    await choose(page.getByRole('combobox',{name:'跨页批量币种',exact:true}),'USD');
    await page.getByRole('button',{name:'预览跨页批量确认',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});
    await page.locator('#appDialogOk').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});await idle();
    blocked=await assertLedgerBlocked(read,'after-bulk');assert.equal(blocked.summary.pendingCurrencyCount,0);
    assert(blocked.issues.some(issue=>issue.code==='MONEY_SQL_SNAPSHOT_CONFLICT'),'Resolving salary currency must reveal its genuine SQL/payload discrepancy');
    const reason='已核对隔离测试历史凭证，按账本重建展示，原付款与佣金台账差额继续保留';
    await confirmReconciliation(reason);blocked=await assertLedgerBlocked(read,'after-reconcile');
    assert.equal(blocked.summary.reconciled,true);assert.equal(blocked.reconciliationConfirmation.reason,reason);
    await page.getByRole('button',{name:'关闭并保留进度',exact:true}).click();await page.locator('#modalBackdrop').waitFor({state:'hidden'});
    assertSourceUnchanged();assert.deepEqual(errors,[]);
    completedResult={passed:true,mode:'ledger',checks,ledgerEvidence,sourceHash,sourceUnchanged:true,task:blocked,errors,evidence:fixture.root};
    completedMarker='MONEY_MIGRATION_LEDGER_REVIEW_UI_PASS';return;
  }
  let task=await read();assert.equal(task.summary.pendingCurrencyCount,ROWS);assert.equal(task.pageCount,2);
  assert.equal(await page.locator('select[data-money-resolution]').count(),50,'The renderer must receive one bounded currency page');
  const bulkDesktop=await assertLayout('desktop-bulk-1280x800');
  await setWindow(640,720);await page.locator('.modal-body').evaluate(node=>{node.scrollTop=0;});
  const bulkCompact=await assertLayout('compact-bulk-640x720');
  await chooseRecord('sales_rep_salary_history:1','EUR');
  await setWindow(1280,800);await page.locator('.modal-body').evaluate(node=>{node.scrollTop=0;});
  await page.getByRole('button',{name:'其他异常',exact:true}).click();await idle();await mirror('sales_rep_salary_history:1').waitFor({state:'detached'});
  await page.getByRole('button',{name:'待确认币种',exact:true}).click();await idle();await mirror('sales_rep_salary_history:1').waitFor({state:'attached'});
  assert.equal(await mirror('sales_rep_salary_history:1').inputValue(),'EUR','Switching issue categories must retain an unsaved currency draft');
  await choose(page.getByRole('combobox',{name:'筛选记录类型',exact:true}),/底薪历史/);await idle();
  assert.equal(await mirror('sales_rep_salary_history:1').inputValue(),'EUR','Filtering must retain the unsaved exception');
  await page.getByRole('button',{name:'下一页',exact:true}).click();await idle();await mirror('sales_rep_salary_history:73').waitFor({state:'attached'});
  await chooseRecord('sales_rep_salary_history:73','USD');
  await page.getByRole('button',{name:'上一页',exact:true}).click();await idle();await mirror('sales_rep_salary_history:1').waitFor({state:'attached'});
  assert.equal(await mirror('sales_rep_salary_history:1').inputValue(),'EUR','Paging back must retain the unsaved exception');
  await choose(page.getByRole('combobox',{name:'本页批量币种',exact:true}),'USD');await page.getByRole('button',{name:'填入本页未确认项',exact:true}).click();
  assert.equal(await mirror('sales_rep_salary_history:1').inputValue(),'EUR','Page fill must not overwrite an existing draft');
  assert.equal(await mirror('sales_rep_salary_history:2').inputValue(),'USD');
  await page.getByRole('button',{name:/^保存已选币种/}).click();await idle();
  await page.waitForFunction(async id=>(await nativeDesktopAPI.moneyMigrationRead({taskId:id})).summary.confirmedCount===51,taskId);
  task=await read();assert.equal(task.summary.pendingCurrencyCount,22);
  await choose(page.getByRole('combobox',{name:'跨页批量币种',exact:true}),'USD');
  await page.getByRole('button',{name:'预览跨页批量确认',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认批量历史币种'&&document.querySelector('#appDialogMessage')?.innerText.includes('待确认'));
  assert.match(await page.locator('#appDialogMessage').innerText(),/22 项|22.*项/);assert.match(await page.locator('#appDialogMessage').innerText(),/包含其他页/);
  assert.equal((await read()).summary.confirmedCount,51,'Preview must not save currency choices');
  await page.locator('#appDialogOk').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});await idle();
  await page.waitForFunction(async id=>(await nativeDesktopAPI.moneyMigrationRead({taskId:id})).summary.pendingCurrencyCount===0,taskId);
  task=await read();assert.equal(task.summary.confirmedCount,ROWS);
  const first=await page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id,page:1,filter:{kind:'currency',status:'confirmed'}}),taskId);
  assert.equal(first.issues.find(issue=>issue.resolutionKey==='sales_rep_salary_history:1').selectedCurrency,'EUR');
  await page.getByRole('button',{name:'已确认币种',exact:true}).click();await idle();
  await mirror('sales_rep_salary_history:1').waitFor({state:'attached'});assert.equal(await mirror('sales_rep_salary_history:1').inputValue(),'EUR');
  await choose(page.getByRole('combobox',{name:'本页批量币种',exact:true}),'NGN');await page.getByRole('button',{name:'填入本页未确认项',exact:true}).click();
  assert.equal(await mirror('sales_rep_salary_history:1').inputValue(),'EUR','Page fill must not overwrite saved choices');
  const previousRevision=task.taskRevision;await page.getByRole('button',{name:'重新检查此任务',exact:true}).click();await idle();
  await page.waitForFunction(async value=>(await nativeDesktopAPI.moneyMigrationRead({taskId:value.id})).taskRevision>value.revision,{id:taskId,revision:previousRevision});
  task=await read();assert.equal(task.summary.confirmedCount,ROWS);assert.equal(task.summary.reconciled,false);assert.equal(task.candidateReady,false);
  assert.equal(fixture.readTable('app_meta').find(row=>row.key==='amount_format_version')?.value||'1','1','Review actions must not activate the ledger');
  await page.getByRole('button',{name:'其他异常',exact:true}).click();await idle();
  await page.locator('.money-review-detail summary').first().click();await page.locator('.money-review-comparison').first().waitFor({state:'visible'});
  const detail=await page.locator('.money-review-comparison').first().innerText();assert.match(detail,/120/);assert.match(detail,/119/);
  assert.match(await page.locator('.money-review-row.conflict').first().innerText(),/金额字段与快照不一致/);
  await page.locator('.money-review-comparison').first().scrollIntoViewIfNeeded();await page.screenshot({path:path.join(fixture.root,'migration-review-specific-difference.png')});
  await page.locator('.modal-body').evaluate(node=>{node.scrollTop=0;});
  const desktop=await assertLayout('desktop-1280x800');
  await setWindow(640,720);await page.locator('.modal-body').evaluate(node=>{node.scrollTop=0;});
  const compact=await assertLayout('compact-640x720');
  await page.getByRole('button',{name:'全部',exact:true}).click();await idle();
  await choose(page.getByRole('combobox',{name:'筛选记录类型',exact:true}),'全部记录类型');await idle();
  await page.getByRole('button',{name:'下一页',exact:true}).click();await idle();
  await page.waitForFunction(()=>document.querySelector('.money-review-footer')?.textContent.includes('第 2 / 2 页'));
  assert.deepEqual(errors,[]);assert.equal(await page.locator('.money-migration-modal').count(),1);
  await page.screenshot({path:path.join(fixture.root,'migration-review-compact-page-two.png')});
  await setWindow(1280,800);await page.getByRole('button',{name:'其他异常',exact:true}).click();await idle();
  assertSourceUnchanged();task=await read();assert.equal(task.canConvert,false);assert.equal(task.candidateReady,false);
  const reason='已核对隔离测试原始底薪凭证，以关系账本120重建旧展示119';
  await confirmReconciliation(reason);task=await read();
  assert.equal(task.summary.reconciled,true);assert.equal(task.summary.otherIssueCount,0);assert.equal(task.summary.pendingCurrencyCount,0);
  assert.equal(task.canConvert,true);assert.equal(task.reconciliationConfirmation.reason,reason);assertSourceUnchanged();checks++;
  await page.getByRole('button',{name:'生成升级候选库',exact:true}).waitFor({state:'visible'});
  await page.screenshot({path:path.join(fixture.root,'migration-review-reconciled-ready.png')});
  await page.getByRole('button',{name:'生成升级候选库',exact:true}).click();await idle();
  task=await read();assert.equal(task.candidateReady,true);assert.equal(task.canConvert,true);assert.equal(task.runtimeActivationReady,false);
  await page.getByRole('button',{name:'进入升级维护',exact:true}).waitFor({state:'visible'});assertSourceUnchanged();checks++;
  await page.screenshot({path:path.join(fixture.root,'migration-review-candidate-ready.png')});
  await page.getByRole('button',{name:'关闭并保留进度',exact:true}).click();await page.locator('#modalBackdrop').waitFor({state:'hidden'});
  assertSourceUnchanged();assert.deepEqual(errors,[]);
  completedResult={passed:true,mode:'reconcile-candidate',checks,rows:ROWS,sourceHash,sourceUnchanged:true,task,bulkDesktop,bulkCompact,desktop,compact,errors,evidence:fixture.root};
  completedMarker='MONEY_MIGRATION_REVIEW_UI_PASS';
})().catch(async error=>{console.error(error.stack);process.exitCode=1;if(page){console.error((await page.locator('.money-migration-review').innerText().catch(()=>'')).slice(0,2000));if(fixture)await page.screenshot({path:path.join(fixture.root,'migration-review-ui-failed.png')}).catch(()=>{});}})
.finally(async()=>{
  if(app)await closeTestApplication(app);
  if(completedResult&&!process.exitCode){
    assertSourceUnchanged();completedResult.checks=checks;completedResult.normalExit=true;
    fs.writeFileSync(path.join(fixture.root,'migration-review-ui-result.json'),JSON.stringify(completedResult,null,2));
    const {task,...summary}=completedResult;console.log(completedMarker,JSON.stringify(summary));
  }
}).catch(error=>{console.error(error.stack);process.exitCode=1;});
