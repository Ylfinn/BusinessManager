'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),assert=require('node:assert/strict'),runtime=require('./fixtures/ai-review-runtime.cjs');
const index=process.argv.indexOf('--source');if(index>=0&&!process.argv[index+1])throw new Error('--source requires a path');
const sourcePath=path.resolve(index>=0?process.argv[index+1]:path.join(__dirname,'../src/renderer/ai-center.js')),
  production=path.join(__dirname,'../src/renderer/ai-center.js'),sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  output=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-ai-ui-lifecycle-'));
const report={kind:'full-AI-source-structural-VM',sourcePath,sourceSha256:sha(sourcePath),productionBefore:sha(production),testSha256:sha(__filename),fixtureSha256:sha(path.join(__dirname,'fixtures/ai-review-runtime.cjs')),cases:[],
  limitations:['The full AI UI module and its mount/tab/view changes run with structural DOM and controlled API promises.','No real browser layout, native dialog, clipboard, provider call, business mutation or scale test is executed.']};
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};}
async function settle(){await Promise.resolve();await Promise.resolve();await Promise.resolve();}
async function run(id,task){const h=runtime(sourcePath);try{await h.mount('actor-A');assert.equal(h.notice().textContent,undefined,'Fixture mount must not hide setup errors');await task(h);report.cases.push({id,passed:true});}
  catch(error){report.cases.push({id,passed:false,error:error.stack,observations:{notice:h.notice()?.textContent,dialogs:h.effects.dialogs.map(node=>({connected:node.isConnected,text:node.querySelector('pre')?.textContent})),deletes:h.effects.deletes,currentView:h.api.runtime.currentView?.id,actor:h.api.runtime.actorKey}});}
  console.log(JSON.stringify({id,passed:report.cases.at(-1).passed,error:report.cases.at(-1).error?.split('\n')[0]}));}
(async()=>{
  await run('current-attachment-preview-control',async h=>{await h.previewButton().onclick();assert.equal(h.effects.dialogs.length,1);assert(h.effects.dialogs[0].isConnected);assert.equal(h.effects.dialogs[0].querySelector('pre').textContent,'current attachment text');});
  for(const change of ['actor','conversation','tab'])await run('attachment-result-after-'+change,async h=>{
    const old=deferred();h.hooks.preview=()=>old.promise;const task=h.previewButton().onclick();
    if(change==='actor')await h.mount('actor-B');else if(change==='conversation')await h.api.openConversation('');else await h.api.switchTab('tutorial');
    old.resolve({name:'OLD FILE',text:'OLD ATTACHMENT BODY'});await task;assert.equal(h.effects.dialogs.length,0,'Detached owner cannot append its old dialog into the new view');
  });
  await run('attachment-old-error-keeps-current-notice',async h=>{
    const old=deferred();h.hooks.preview=()=>old.promise;const task=h.previewButton().onclick();await h.mount('actor-B');h.notice().textContent='CURRENT NOTICE';
    old.reject(new Error('OLD_PREVIEW_ERROR'));await task;assert.equal(h.notice().textContent,'CURRENT NOTICE');
  });
  await run('attachment-current-error-control',async h=>{h.hooks.preview=async()=>{throw new Error('CURRENT_PREVIEW_ERROR');};await h.previewButton().onclick();assert.equal(h.notice().textContent,'CURRENT_PREVIEW_ERROR');});
  await run('older-conversation-error-keeps-new-view',async h=>{
    const old=deferred();h.hooks.history=args=>args.conversationId==='chat-A'?old.promise:Promise.resolve([]);
    const task=h.api.openConversation('chat-A');await settle();await h.api.openConversation('chat-B');h.notice().textContent='CHAT B NOTICE';
    old.reject(new Error('OLD_CHAT_ERROR'));await task;assert.equal(h.api.currentView().id,'chat-B');assert.equal(h.notice().textContent,'CHAT B NOTICE');
  });
  await run('current-conversation-error-control',async h=>{h.hooks.history=async()=>{throw new Error('CURRENT_CHAT_ERROR');};await h.api.openConversation('chat-A');assert.equal(h.notice().textContent,'CURRENT_CHAT_ERROR');});
  for(const oldOutcome of ['failure','success'])await run('same-conversation-newest-load-wins-'+oldOutcome,async h=>{
    const old=deferred(),latest=deferred();let requests=0;h.hooks.history=args=>args.conversationId?(++requests===1?old.promise:latest.promise):Promise.resolve([]);
    const first=h.api.openConversation('chat-A');await settle();const second=h.api.openConversation('chat-A');await settle();
    latest.resolve([{role:'assistant',text:'LATEST CHAT CONTENT'}]);await second;h.notice().textContent='LATEST NOTICE';
    if(oldOutcome==='failure')old.reject(new Error('OLDER_SAME_CHAT_ERROR'));else old.resolve([{role:'assistant',text:'OLDER CHAT CONTENT'}]);
    await first;assert.equal(h.api.currentView().messages[0].text,'LATEST CHAT CONTENT');assert.equal(h.notice().textContent,'LATEST NOTICE');
  });
  await run('delete-confirmation-cannot-cross-actor-reset',async h=>{
    const confirmation=deferred();h.hooks.confirm=()=>confirmation.promise;const task=h.deleteButton().onclick();await h.mount('actor-B');
    confirmation.resolve(true);await task;assert.equal(h.effects.deletes.length,0,'A confirmation from the old mount must not dispatch under the new actor');
  });
  await run('delete-error-after-actor-reset-keeps-current-notice',async h=>{
    const old=deferred();h.hooks.delete=()=>old.promise;const task=h.deleteButton().onclick();await settle();assert.equal(h.effects.deletes.length,1);
    await h.mount('actor-B');h.notice().textContent='CURRENT NOTICE';old.reject(new Error('OLD_DELETE_ERROR'));await task;assert.equal(h.notice().textContent,'CURRENT NOTICE');
  });
  await run('current-delete-control',async h=>{await h.deleteButton().onclick();assert.equal(h.effects.deletes.length,1);assert.equal(h.effects.deletes[0].conversationId,'chat-A');});
  await run('delete-cancel-control',async h=>{h.hooks.confirm=async()=>false;await h.deleteButton().onclick();assert.equal(h.effects.deletes.length,0);});
})().catch(error=>{report.harnessError=error.stack;process.exitCode=1;}).finally(()=>{report.productionAfter=sha(production);report.sourceFrozen=report.productionAfter===report.productionBefore;report.passed=report.cases.filter(row=>row.passed).length;report.failed=report.cases.length-report.passed;
  if(report.failed||!report.sourceFrozen)process.exitCode=1;fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({output,passed:report.passed,failed:report.failed,sourceSha256:report.sourceSha256,sourceFrozen:report.sourceFrozen}));});
