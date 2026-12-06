'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const sourcePath=process.argv.find(value=>value.startsWith('--source='))?.slice(9)||path.join(__dirname,'../src/main.js');
const code=fs.readFileSync(sourcePath,'utf8');
function harness(){
  const handlers=new Map(),entries=new Map();let pickerResolve,addResolve,addCalls=0,id=0;
  const context=vm.createContext({Map,Set,Date,console,dataReplacementEpoch:0,currentState:{settings:{ledgerGeneration:'one'}},
    desktopSessions:new Map(),
    desktopSession:event=>{
      if(!context.desktopSessions.has(event.sender.id))throw Object.assign(Error('Logged out'),{code:'AUTH_REQUIRED'});
      if(context.revoked)throw Object.assign(Error('Permission revoked'),{code:'FORBIDDEN'});
      return {user:{id:context.userId||1},access:{admin:true,roleId:1,permissions:new Set(['aiAssistant'])}};
    },databaseReadAccessFingerprint:session=>JSON.stringify([session.user.id,session.access.roleId]),
    authError:(errorCode,message,status)=>Object.assign(new Error(message),{code:errorCode,status}),
    ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},BrowserWindow:{fromWebContents:()=>({})},
    dialog:{showOpenDialog:()=>new Promise(resolve=>pickerResolve=resolve)},AI_ATTACHMENT_EXTENSIONS:['txt'],
    aiAttachments:{
      async add(_paths,owner){addCalls++;const item={id:'new-'+(++id),name:'fixture',owner};
        if(context.deferAdd)await new Promise(resolve=>addResolve=resolve);entries.set(item.id,item);return [{id:item.id,name:item.name}];},
      clearOwner:owner=>{for(const [key,row]of entries)if(row.owner===owner)entries.delete(key);},
      remove:(key,owner)=>{if(entries.get(key)?.owner!==owner)throw Error('Wrong attachment owner');entries.delete(key);}
    }});
  const guardStart=code.indexOf('function captureReportExportSession('),guardEnd=code.indexOf('function databaseReadAccessFingerprint(',guardStart);
  const start=code.indexOf('  const attachmentOwner = (event, session)'),end=code.indexOf('  ipcMain.handle("ai:providers/list",',start);
  assert(guardStart>=0&&guardEnd>guardStart&&start>=0&&end>start,'Attachment and session guards must exist');
  vm.runInContext(code.slice(guardStart,guardEnd),context);vm.runInContext(code.slice(start,end),context);
  const event={sender:{id:7,isDestroyed:()=>false}};
  const resetSession=()=>context.desktopSessions.set(event.sender.id,{});resetSession();
  return {context,entries,resetSession,choose:()=>handlers.get('ai:attachments/choose')(event,{}),
    pick:canceled=>pickerResolve({canceled,filePaths:canceled?[]:['selected.txt']}),finishAdd:()=>addResolve(),addCalls:()=>addCalls};
}
const contextFailure=error=>Boolean(error&&['AUTH_REQUIRED','SESSION_EXPIRED','DATABASE_READ_CONTEXT_CHANGED','AI_CONTEXT_EXPIRED','FORBIDDEN'].includes(error.code));
const checks=[],tick=()=>new Promise(resolve=>setImmediate(resolve));
async function check(name,run){const h=harness();await run(h);checks.push(name);}
const run=(async()=>{
  await check('current session receives its selected attachment',async h=>{const pending=h.choose();h.pick(false);const result=await pending;assert.equal(result.canceled,false);assert.equal(result.attachments.length,1);assert.equal(h.addCalls(),1);});
  await check('cancelled current picker stages no files',async h=>{const pending=h.choose();h.pick(true);const result=await pending;assert.equal(result.canceled,true);assert.equal(h.addCalls(),0);});
  await check('same-user relogin retires an older pending native picker',async h=>{const pending=h.choose(),rejected=assert.rejects(pending,contextFailure);h.context.desktopSessions.delete(7);h.resetSession();h.pick(false);await rejected;assert.equal(h.addCalls(),0);});
  await check('logout without relogin rejects old selection',async h=>{const pending=h.choose(),rejected=assert.rejects(pending,{code:'AUTH_REQUIRED'});h.context.desktopSessions.delete(7);h.pick(false);await rejected;assert.equal(h.addCalls(),0);});
  await check('different-user relogin cannot accept old picker selection',async h=>{const pending=h.choose(),rejected=assert.rejects(pending,contextFailure);h.context.userId=2;h.resetSession();h.pick(false);await rejected;assert.equal(h.addCalls(),0);});
  await check('ledger replacement rejects old picker selection',async h=>{const pending=h.choose(),rejected=assert.rejects(pending,contextFailure);h.context.dataReplacementEpoch++;h.pick(false);await rejected;assert.equal(h.addCalls(),0);});
  await check('revoked permission rejects old picker selection',async h=>{const pending=h.choose(),rejected=assert.rejects(pending,{code:'FORBIDDEN'});h.context.revoked=true;h.pick(false);await rejected;assert.equal(h.addCalls(),0);});
  await check('late completed addition cannot return into a newer same-user session',async h=>{
    h.context.deferAdd=true;const pending=h.choose(),rejected=assert.rejects(pending,contextFailure);h.pick(false);await tick();assert.equal(h.addCalls(),1);
    h.resetSession();h.entries.set('new-session-existing',{id:'new-session-existing',owner:'7:1:0'});h.finishAdd();await rejected;
    assert(h.entries.has('new-session-existing'),'New session attachment must survive cleanup of an older operation');
    assert.equal(h.entries.has('new-1'),false,'Only this operation created attachment is retired');
  });
})();
let timer;
Promise.race([run,new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(Error('Attachment session checks did not finish')),5000);})])
  .then(()=>{assert.equal(checks.length,8);console.log(JSON.stringify({kind:'main-attachment-session-regression',checks,passed:true,acceptance:false}));console.log('MAIN_ATTACHMENT_SESSION_PASS');})
  .catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(timer));
