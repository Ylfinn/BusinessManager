'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const sourcePath=process.argv.find(value=>value.startsWith('--source='))?.slice(9)||path.join(__dirname,'../src/main.js');
const code=fs.readFileSync(sourcePath,'utf8');
function harness(){
  const handlers=new Map(),routes=[],cancelCalls=[];
  const session={user:{id:8,username:'fixture'},access:{admin:false,permissions:new Set(['aiAssistant'])}};
  const context=vm.createContext({console,Map,Set,Date,currentState:{settings:{ledgerGeneration:'test-generation'}},dataReplacementEpoch:0,
    ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},desktopSession:()=>session,aiHistoryAccessFingerprint:()=> 'same-access',checkRateLimit(){},
    actorIdentity:()=>({key:'user:8',username:'fixture',id:8,aliases:['user:8']}),
    authError:(errorCode,message,status)=>Object.assign(new Error(message),{code:errorCode,status}),
    aiSenderRequestCounts:new Map(),aiSenderRequests:new Map(),aiCancelledRequests:new Set(),aiActiveConversations:new Map(),
    attachmentOwner:()=> 'fixture-owner',aiAttachments:{list:()=>[]},runStateWrite:fn=>fn(),
    mutateAiStore:()=>{throw Error('Admission controls must not write business data');},
    aiService:{cancel:id=>cancelCalls.push(id)},
    queryAiStore:async kind=>{
      if(kind==='conversations')return context.invalidConversation?[]:[{id:'conversation',createdBy:'user:8'}];
      if(kind==='messages')return context.missingSource?[]:[{id:'source-message',role:'user',content:{text:context.emptySource?'':'Existing question',requestContext:{}}}];
      if(kind==='routes')return new Promise((_resolve,reject)=>routes.push(reject));
      throw Error('Unexpected query '+kind);
    }});
  const helperStart=code.indexOf('function aiConversationForActor('),helperEnd=code.indexOf('function aiHistoryMessages(',helperStart);
  const start=code.indexOf('  ipcMain.handle("ai:chat/start",'),end=code.indexOf('  ipcMain.handle("ai:reminders/list",',start);
  assert(helperStart>=0&&helperEnd>helperStart&&start>=0&&end>start,'Current admission handlers must exist');
  vm.runInContext(code.slice(helperStart,helperEnd),context);vm.runInContext(code.slice(start,end),context);
  const event=senderId=>({sender:{id:senderId,isDestroyed:()=>false,send(){}}});
  const pending=[];
  function startRequest(requestId,senderId=7,options={}){
    const promise=handlers.get('ai:chat/start')(event(senderId),{conversationId:'conversation',sourceUserMessageId:'source-message',requestId,...options});
    pending.push(promise);promise.catch(()=>{});return promise;
  }
  return {context,routes,cancelCalls,start:startRequest,count:senderId=>context.aiSenderRequests.get(senderId)?.size||0,
    cancel:(id,senderId=7)=>handlers.get('ai:chat/cancel')(event(senderId),{requestId:id}),
    async retire(){for(const reject of routes.splice(0))reject(Object.assign(new Error('Controlled route stop'),{code:'PROBE_ROUTE_STOP'}));
      return Promise.allSettled(pending);}};
}
const checks=[],tick=()=>new Promise(resolve=>setImmediate(resolve));
async function check(name,run){const h=harness();try{await run(h);checks.push(name);}finally{await h.retire();assert.equal(h.context.aiSenderRequests.size,0);assert.equal(h.context.aiSenderRequestCounts.size,0);assert.equal(h.context.aiCancelledRequests.size,0);assert.equal(h.context.aiActiveConversations.size,0);}}
const run=(async()=>{
  await check('three simultaneous regenerations admit exactly two per window',async h=>{
    const results=Promise.allSettled([h.start('one'),h.start('two'),h.start('three')]);await tick();
    assert.equal(h.count(7),2);assert.equal(h.routes.length,2);await h.retire();
    const outcomes=await results;assert.equal(outcomes.filter(x=>x.status==='rejected'&&x.reason.code==='AI_TOO_MANY_REQUESTS').length,1);
    assert.equal(outcomes.filter(x=>x.status==='rejected'&&x.reason.code==='PROBE_ROUTE_STOP').length,2);
  });
  await check('missing replay source releases admission state and permits two later requests',async h=>{
    h.context.missingSource=true;await assert.rejects(h.start('missing'),{code:'AI_SOURCE_MESSAGE_NOT_FOUND'});assert.equal(h.count(7),0);
    h.context.missingSource=false;h.start('retry-one');h.start('retry-two');await tick();assert.equal(h.count(7),2);assert.equal(h.routes.length,2);
  });
  await check('invalid conversation leaves no slot or active request',async h=>{
    h.context.invalidConversation=true;await assert.rejects(h.start('invalid'),{code:'AI_CONVERSATION_NOT_FOUND'});assert.equal(h.count(7),0);assert.equal(h.routes.length,0);
    h.context.invalidConversation=false;h.start('valid');await tick();assert.equal(h.count(7),1);
  });
  await check('empty replay text leaves no slot and a later request is admitted',async h=>{
    h.context.emptySource=true;await assert.rejects(h.start('empty'),{code:'AI_MESSAGE_REQUIRED'});assert.equal(h.count(7),0);
    h.context.emptySource=false;h.start('retry');await tick();assert.equal(h.count(7),1);
  });
  await check('duplicate request id cannot replace or retire its active owner',async h=>{
    h.start('duplicate');await tick();const original=h.context.aiSenderRequests.get(7);
    await assert.rejects(h.start('duplicate'),{code:'AI_REQUEST_DUPLICATE'});assert.equal(h.context.aiSenderRequests.get(7),original);assert.equal(h.count(7),1);
    h.start('different');await tick();assert.equal(h.count(7),2);assert.equal(h.routes.length,2);
  });
  await check('cross-window duplicate request id is rejected without disturbing owner',async h=>{
    h.start('global-id',7);await tick();await assert.rejects(h.start('global-id',8),{code:'AI_REQUEST_DUPLICATE'});
    assert.equal(h.count(7),1);assert.equal(h.count(8),0);assert.equal(h.routes.length,1);
  });
  await check('each window owns an independent two-request quota',async h=>{
    h.start('a-one',7);h.start('a-two',7);h.start('b-one',8);h.start('b-two',8);await tick();
    assert.equal(h.count(7),2);assert.equal(h.count(8),2);assert.equal(h.routes.length,4);
  });
  await check('only owner can cancel a registered request and retirement clears it',async h=>{
    h.start('cancel-owned',7);await tick();assert.equal(h.cancel('cancel-owned',8).canceled,false);assert.equal(h.cancelCalls.length,0);
    assert.equal(h.cancel('cancel-owned',7).canceled,true);assert.deepEqual(h.cancelCalls,['cancel-owned']);assert(h.context.aiCancelledRequests.has('cancel-owned'));
    await h.retire();assert.equal(h.context.aiCancelledRequests.size,0);h.start('after-cancel',7);await tick();assert.equal(h.count(7),1);
  });
  await check('failed downstream route releases quota for the next regeneration',async h=>{
    h.start('downstream');await tick();await h.retire();assert.equal(h.count(7),0);
    h.start('after-error');await tick();assert.equal(h.count(7),1);assert.equal(h.routes.length,1);
  });
})();
let timer;
Promise.race([run,new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(Error('AI admission checks did not finish')),5000);})])
  .then(()=>{assert.equal(checks.length,9);console.log(JSON.stringify({kind:'ai-chat-admission-regression',checks,passed:true,acceptance:false}));console.log('AI_CHAT_ADMISSION_PASS');})
  .catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(timer));
