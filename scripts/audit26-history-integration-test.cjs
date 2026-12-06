'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const repo=path.resolve(__dirname,'..'),history=require(repo+'/src/store/history-money'),wire=require(repo+'/src/shared/money-wire');
const reportRoot=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'business-manager-history-integration-'));
const files=['src/store/history-money.js','src/shared/money-wire.js','src/renderer/app.js','src/main.js','src/store.js'];
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const hashes=()=>Object.fromEntries(files.map(file=>[file,hash(fs.readFileSync(path.join(repo,file)))]));
const report={scope:'Final history source-format/retry/balance-pairs/read-only UI integration only',startedAt:new Date().toISOString(),sourceHashesBefore:hashes(),checks:[],findings:[]};
const check=(name,fn)=>{try{fn();report.checks.push({name,passed:true});}catch(error){report.checks.push({name,passed:false,error:error.stack});report.findings.push({name,error:error.message});}};
const record=(currency,result,format=1)=>({source_amount_format_version:format,proposal_json:JSON.stringify({currencyCode:currency}),result_json:JSON.stringify(result),evidence_json:'{"originalAmount":100}',evidence_hash:'original-unchanged'});
check('XOF applied retry keeps original zero-digit currency under NGN company',()=>{
 const row=record('XOF',{before:{reversedAmount:100},after:{reversedAmount:0},customers:[{id:1}],orders:[{id:1}],returns:[{id:1}],goods:[{id:1}],auditRows:[{id:1}],auditLog:[{id:1}],setup:{old:true},__statePatch:{old:true}}),original=JSON.stringify(row);
 const result=history.historicalAppliedResultView(row,2);assert.equal(result.currencyCode,'XOF');assert.equal(wire.envelope(result,'NGN').before.reversedAmount,'100');
 for(const key of ['customers','orders','returns','goods','auditRows','auditLog','setup','__statePatch'])assert.equal(result[key],undefined);assert.equal(JSON.stringify(row),original);
});
check('legacy mixed balance pairs convert using each pair currency and retain null',()=>{
 const row=record(null,{balances:[['NGN',3000],['XOF',100],['USD',-12.34],['KRW',null]]}),result=history.historicalAppliedResultView(row,2);
 assert.deepEqual(result.balances,[['NGN',300000],['XOF',100],['USD',-1234],['KRW',null]]);
 assert.deepEqual(wire.envelope(result,'NGN').balances,[['NGN','3000.00'],['XOF','100'],['USD','-12.34'],['KRW',null]]);
});
check('V1 evidence structure preserved; V2 evidence explicitly raw JSON',()=>{
 const row=record('NGN',{before:{reversedAmount:100}}),before=JSON.stringify(row);
 assert.deepEqual(history.historicalRepairRecordView(row,1).evidence,{originalAmount:100});
 const v2=history.historicalRepairRecordView(row,2);assert.equal(v2.evidence.encoding,'preserved-json');assert.equal(v2.evidence.json,row.evidence_json);assert.equal(JSON.stringify(row),before);
});
check('unknown existing V2 format never inherits current money units',()=>{
 const row=record('NGN',{before:{reversedAmount:100}},0),result=history.historicalAppliedResultView(row,2);assert.equal(result.historicalMoneyStatus,'raw-only');assert.equal(result.before,undefined);assert.equal(result.originalResultJson,row.result_json);
});
{
 const row=record('NGN',{repaired:true,money:true,reversal:{returnNo:'fixture-R',__statePatch:{upsert:{returns:[{id:1,returnNo:'fixture-R',currencyCode:'NGN',deductionAmount:10000}]}}},before:{returnBalance:10000},after:{returnBalance:0}},2);
 const result=wire.envelope(history.historicalAppliedResultView(row,2),'NGN');
 report.nestedReplayProbe={writerShape:'src/store.js invalid-return-reversal result embeds reversal and reversal.__statePatch',originalUnchanged:JSON.stringify(JSON.parse(row.result_json).reversal.__statePatch)===JSON.stringify({upsert:{returns:[{id:1,returnNo:'fixture-R',currencyCode:'NGN',deductionAmount:10000}]}}),nestedPatchRetained:Boolean(result.reversal?.__statePatch),reply:result};
 if(result.reversal?.__statePatch)report.findings.push({id:'HISTORY-NESTED-REPLY',priority:'P2',name:'Applied reply still carries a nested old state patch',path:'reversal.__statePatch',impact:'Typed response violates the no-old-patch requirement. Main alreadyApplied guard prevents demonstrated business replay; no ledger mutation is claimed.'});
}
let browser;
(async()=>{
 const {chromium}=require(repo+'/vendor/test-runner/node_modules/playwright');
 const managed=chromium.executablePath();report.browser={managedChromiumAvailable:fs.existsSync(managed),channel:fs.existsSync(managed)?'chromium':'msedge',isolated:true,headless:true};
 browser=await chromium.launch({headless:true,...(!fs.existsSync(managed)?{channel:'msedge'}:{})});
 const page=await browser.newPage();page.setDefaultTimeout(10000);
 const text=fs.readFileSync(path.join(repo,'src/renderer/app.js'),'utf8'),start=text.indexOf('async function openHistoryRepairWorkbench('),end=text.indexOf('async function openMoneyMigrationReview()',start),source=text.slice(start,end);
 assert(start>=0&&end>start);report.workbenchSourceHash=hash(source);
 async function initialize(){
  await page.setContent('<div class="modal"><button id="modalSave"></button><button id="modalCancel"></button><div id="modalBody"></div></div>');
  await page.evaluate(source=>{
   window.state={modal:null,currentUser:{id:1,username:'admin'},data:{__revision:1,settings:{ledgerGeneration:'fixture-gen'}}};window.rendererDatabaseEpoch=1;window.dom={modalBody:document.querySelector('#modalBody')};window.$=id=>document.getElementById(id);
   window.currentRole=()=>({admin:true});window.isSystemAdminRoleRecord=()=>true;window.openModal=()=>{state.modal={};};window.toasts=[];window.showToast=message=>toasts.push(message);window.applyDatabaseMutationResult=()=>{};
   window.formatDateTime=value=>value;window.escapeHtml=value=>{const p=document.createElement('span');p.textContent=String(value??'');return p.innerHTML;};
   window.lists=[];window.details=[];window.desktopAPI={queryDatabaseList:options=>new Promise((resolve,reject)=>lists.push({options,resolve,reject})),queryDatabaseDetail:options=>new Promise((resolve,reject)=>details.push({options,resolve,reject}))};
   window.CURRENCY_SYMBOL_PRESETS=[];window.createSmartSelect=()=>document.createElement('select');
   (0,eval)(source);window.workbench=openHistoryRepairWorkbench();
  },source);
  await page.waitForFunction(()=>lists.length===1);
 }
 const historyPage={rows:[{id:'record-A',kind:'return-currency',status:'applied',createdAt:'2026-10-08'},{id:'record-B',kind:'return-currency',status:'applied',createdAt:'2026-10-08'}],total:2,page:1,pageSize:20,pageCount:1};
 const row=id=>({row:{id,sourceAmountFormatVersion:1,historicalMoneyNotice:'Original unit preserved',evidence_hash:'hash-'+id,evidence_json:JSON.stringify({id,amount:100}),proposal_json:'{}',result_json:'{}'}});
 await initialize();
 await page.locator('[data-repair-history]').click();await page.evaluate(value=>lists[1].resolve(value),historyPage);await page.locator('[data-repair-record="record-A"]').waitFor();
 await page.evaluate(()=>lists[0].reject(new Error('STALE_INITIAL_LIST_FAILURE')));await page.evaluate(()=>window.workbench);
 report.staleListFailure={text:await page.locator('[data-repair-results]').innerText(),remainingRecordButtons:await page.locator('[data-repair-record]').count()};
 assert.equal(report.staleListFailure.remainingRecordButtons,2,'An old list failure cannot remove the current history actions');
 if(report.staleListFailure.text.includes('STALE_INITIAL_LIST_FAILURE'))report.findings.push({id:'HISTORY-STALE-LIST-ERROR',priority:'P2',name:'An older list rejection overwrites the newer successful history page',source:'openHistoryRepairWorkbench.loadPage catch only checks current(), not request===sequence',actual:report.staleListFailure});
 await page.screenshot({path:path.join(reportRoot,'final-history-stale-list.png')});
 await initialize();await page.evaluate(()=>lists[0].resolve({rows:[],total:0,page:1,pageSize:20,pageCount:1}));await page.evaluate(()=>window.workbench);
 await page.locator('[data-repair-history]').click();await page.evaluate(value=>lists[1].resolve(value),historyPage);await page.locator('[data-repair-record="record-A"]').waitFor();
 await page.locator('[data-repair-record="record-A"]').click();await page.locator('[data-repair-record="record-B"]').click();await page.evaluate(value=>details[1].resolve(value),row('record-B'));
 await page.waitForFunction(()=>document.querySelector('[data-repair-evidence] summary')?.textContent.includes('record-B'));
 await page.evaluate(()=>details[0].reject(new Error('STALE_DETAIL_FAILURE')));await page.waitForFunction(()=>!document.querySelector('[data-repair-record="record-A"]').disabled);
 assert.equal(await page.evaluate(()=>toasts.length),0);assert.match(await page.locator('[data-repair-evidence] summary').innerText(),/record-B/);
 report.checks.push({name:'older detail failure ignored and its own button released without replacing newer detail',passed:true});
 await page.locator('[data-repair-record="record-A"]').click();await page.evaluate(()=>details[2].reject(new Error('CURRENT_DETAIL_FAILURE')));await page.waitForFunction(()=>toasts.includes('CURRENT_DETAIL_FAILURE'));assert.equal(await page.locator('[data-repair-record="record-A"]').isDisabled(),false);
 report.checks.push({name:'current detail failure remains visible and clears busy state',passed:true});
 await page.locator('[data-repair-record="record-A"]').click();await page.locator('[data-repair-check]').click();await page.evaluate(()=>lists[2].resolve({rows:[],total:0,page:1,pageSize:20,pageCount:1}));await page.evaluate(value=>details[3].resolve(value),row('record-A'));await page.waitForFunction(()=>document.querySelector('[data-repair-results]')?.textContent.includes('没有发现'));
 assert.match(await page.locator('[data-repair-evidence] summary').innerText(),/record-B/);report.checks.push({name:'detail from previous page cannot replace evidence after list navigation',passed:true});
 await browser.close();browser=null;
})().catch(error=>{report.environmentOrHarnessError={code:error.code,message:error.message,stack:error.stack};process.exitCode=1;}).finally(async()=>{
 await browser?.close().catch(()=>{});report.sourceHashesAfter=hashes();report.sourceStable=JSON.stringify(report.sourceHashesBefore)===JSON.stringify(report.sourceHashesAfter);report.finishedAt=new Date().toISOString();
 const file=path.join(reportRoot,'final-history-integration-review.json');fs.writeFileSync(file,JSON.stringify(report,null,2));if(report.findings.length || !report.sourceStable)process.exitCode=1;console.log(JSON.stringify({result:file,sourceStable:report.sourceStable,checks:report.checks,findings:report.findings,error:report.environmentOrHarnessError}));
});
