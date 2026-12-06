'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const sourcePath=process.argv.find(value=>value.startsWith('--source='))?.slice(9)||path.join(__dirname,'../src/main.js');
const code=fs.readFileSync(sourcePath,'utf8');
function harness({admin=false,forced=true,deferRecovery=false}={}){
  const handlers=new Map(),verify=[],recoveries=[],tokens=new Map(),imports=new Map();let uuid=0,destroyed=false;
  const user={id:1,username:'fixture',password:'old-hash',mustChangePassword:forced,disabled:false,admin};
  const context=vm.createContext({Map,console,Date,crypto:{randomUUID:()=> 'fixture-'+(++uuid)},
    desktopStore:{invalidateStoreRequests(){}},releaseIsolatedImportPreviews(){},isolatedImportPreviews:imports,
    currentState:{users:[user],settings:{amountFormatVersion:2,ledgerGeneration:'fixture-ledger'}},currentRevision:7,dataReplacementEpoch:0,
    ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},assertTrustedIpcOrigin(){},assertCloudBusinessAccess(){},initialAdminSetupRequired:()=>false,
    userDisabled:value=>value.disabled,assertDesktopLoginAllowed:()=> 'fixture',recordDesktopLoginFailure(){},desktopLoginAttempts:new Map(),
    verifyPasswordAsync:()=>new Promise(resolve=>verify.push(resolve)),DUMMY_DESKTOP_PASSWORD_HASH:'dummy',sanitizedUser:value=>({id:value.id,username:value.username}),
    authenticatedMoneyMetadata:()=>({settings:{amountFormatVersion:2,ledgerGeneration:'fixture-ledger'}}),
    scheduleInitialUpdateCheckAfterLogin(){},desktopAccessForUser:value=>({admin:value.admin}),sessionCan:()=>false,
    process:{env:{BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'}},queryAdminRecoveryStatus:()=>deferRecovery?new Promise((resolve,reject)=>{resolve.reject=reject;recoveries.push(resolve);}):Promise.resolve({configured:true}),
    cancelAiRequestsForSender(){},recoveryDocuments:{releaseSender(){}},cloudStatusPayload:()=>({active:true}),
    authError:(errorCode,message)=>Object.assign(new Error(message),{code:errorCode})});
  const start=code.indexOf('const desktopLoginTokens ='),end=code.indexOf('const recoveryDocuments =',start);assert(start>=0&&end>start);
  vm.runInContext(code.slice(start,end)+'\nthis.sessions=desktopSessions;this.tokens=desktopLoginTokens;',context);
  context.desktopSession=event=>{const record=context.sessions.get(event.sender.id);if(!record)throw Object.assign(new Error('No fixture session'),{code:'AUTH_REQUIRED'});
    return {user,access:{admin:user.admin,permissions:new Set(),salesReps:new Set()}};};
  const first=code.indexOf('  ipcMain.handle("auth:login"'),last=code.indexOf('  ipcMain.handle("app:get-state"',first);assert(first>=0&&last>first);
  vm.runInContext(code.slice(first,last),context);
  const event={sender:{id:1,isDestroyed:()=>destroyed}};
  return {context,user,event,verify,recoveries,sessions:context.sessions,tokens:context.tokens,
    login:()=>handlers.get('auth:login')(event,{username:'fixture',password:'synthetic'}),logout:()=>handlers.get('auth:logout')(event),
    destroy:()=>{destroyed=true;},session:()=>handlers.get('auth:session')(event)};
}
const checks=[];
async function check(name,run){await run();checks.push(name);}
let timer;
const run=(async()=>{
  await check('normal forced login preserves authenticated V2 metadata',async()=>{const h=harness(),pending=h.login();h.verify.shift()(true);const result=await pending;
    assert.equal(result.mustChangePassword,true);assert.equal(result.settings.amountFormatVersion,2);assert(h.sessions.has(1));assert.equal(h.tokens.size,0);});
  await check('logout invalidates pending verification before session creation',async()=>{const h=harness(),pending=h.login();const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});
    h.logout();h.verify.shift()(true);await rejected;assert.equal(h.sessions.has(1),false);assert.equal(h.session().authenticated,false);});
  await check('latest login wins and an older reply cannot clear its session',async()=>{const h=harness(),older=h.login();const rejected=assert.rejects(older,{code:'SESSION_EXPIRED'});const newer=h.login();
    h.verify[1](true);await newer;h.verify[0](true);await rejected;assert.equal(h.sessions.has(1),true);assert.equal(h.tokens.size,0);});
  await check('ledger replacement invalidates pending verification',async()=>{const h=harness(),pending=h.login();const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});
    h.context.dataReplacementEpoch++;h.verify.shift()(true);await rejected;assert.equal(h.sessions.has(1),false);});
  await check('sender destruction invalidates pending verification',async()=>{const h=harness(),pending=h.login();const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});
    h.destroy();h.verify.shift()(true);await rejected;assert.equal(h.sessions.has(1),false);});
  await check('credentials changed during verification cannot authenticate',async()=>{const h=harness(),pending=h.login();const rejected=assert.rejects(pending,{code:'AUTH_REQUIRED'});
    h.user.password='new-hash';h.verify.shift()(true);await rejected;assert.equal(h.sessions.has(1),false);});
  await check('disabled account during verification cannot authenticate',async()=>{const h=harness(),pending=h.login();const rejected=assert.rejects(pending,{code:'AUTH_REQUIRED'});
    h.user.disabled=true;h.verify.shift()(true);await rejected;assert.equal(h.sessions.has(1),false);});
  await check('logout during administrator recovery query rejects the late response',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),pending=h.login();
    const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(h.recoveries.length,1);
    h.logout();h.recoveries.shift()({configured:true});await rejected;assert.equal(h.sessions.has(1),false);});
  await check('normal administrator login succeeds after current recovery metadata',async()=>{const h=harness({admin:true,forced:false}),pending=h.login();h.verify.shift()(true);
    const result=await pending;assert.equal(result.mustChangePassword,false);assert.equal(result.user.recoveryConfigured,true);assert.equal(h.tokens.size,0);});
  await check('clearing sessions invalidates all pending login tokens',async()=>{const h=harness(),pending=h.login();const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});
    h.sessions.clear();h.verify.shift()(true);await rejected;assert.equal(h.sessions.has(1),false);});
  await check('recovery metadata failure retires only the record created by that login',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),pending=h.login();
    const rejected=assert.rejects(pending,{code:'RECOVERY_METADATA_FAILED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(h.recoveries.length,1);assert.equal(h.sessions.has(1),true);
    h.recoveries.shift().reject(Object.assign(new Error('Controlled metadata read failure'),{code:'RECOVERY_METADATA_FAILED'}));await rejected;
    assert.equal(h.sessions.has(1),false);assert.equal(h.session().authenticated,false);assert.equal(h.tokens.size,0);});
  await check('superseded created session is retired when newer login also fails',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),older=h.login();
    const oldRejected=assert.rejects(older,{code:'SESSION_EXPIRED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(h.recoveries.length,1);
    const newer=h.login(),newRejected=assert.rejects(newer,{code:'AUTH_REQUIRED'});h.verify.shift()(false);await newRejected;
    h.recoveries.shift()({configured:true});await oldRejected;assert.equal(h.sessions.has(1),false);assert.equal(h.tokens.size,0);});
  await check('late failure never deletes a newer successful session record',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),older=h.login();
    const oldRejected=assert.rejects(older,{code:'RECOVERY_METADATA_FAILED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));const oldRecord=h.sessions.get(1);
    h.user.mustChangePassword=true;const newer=h.login();h.verify.shift()(true);assert.equal((await newer).mustChangePassword,true);const newRecord=h.sessions.get(1);assert.notEqual(newRecord,oldRecord);
    h.recoveries.shift().reject(Object.assign(new Error('Controlled old metadata failure'),{code:'RECOVERY_METADATA_FAILED'}));await oldRejected;assert.equal(h.sessions.get(1),newRecord);assert.equal(h.tokens.size,0);});
  await check('password changed after record creation rejects and retires that record',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),pending=h.login();
    const rejected=assert.rejects(pending,{code:'AUTH_REQUIRED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));h.user.password='new-hash';h.recoveries.shift()({configured:true});await rejected;assert.equal(h.sessions.has(1),false);});
  await check('account disabled after record creation rejects and retires that record',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),pending=h.login();
    const rejected=assert.rejects(pending,{code:'AUTH_REQUIRED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));h.user.disabled=true;h.recoveries.shift()({configured:true});await rejected;assert.equal(h.sessions.has(1),false);});
  await check('sender destruction after record creation retires that record',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),pending=h.login();
    const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));h.destroy();h.recoveries.shift()({configured:true});await rejected;assert.equal(h.sessions.has(1),false);});
  await check('ledger change after record creation retires that record',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),pending=h.login();
    const rejected=assert.rejects(pending,{code:'SESSION_EXPIRED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));h.context.dataReplacementEpoch++;h.recoveries.shift()({configured:true});await rejected;assert.equal(h.sessions.has(1),false);});
  await check('failed verification does not delete an unrelated existing session record',async()=>{const h=harness(),prior={username:'fixture',passwordHash:'old-hash',createdAt:Date.now(),lastSeenAt:Date.now()};h.sessions.set(1,prior);
    const pending=h.login(),rejected=assert.rejects(pending,{code:'AUTH_REQUIRED'});h.verify.shift()(false);await rejected;assert.equal(h.sessions.get(1),prior);assert.equal(h.tokens.size,0);});

  await check('old metadata failure preserves a newer pending login nonce',async()=>{const h=harness({admin:true,forced:false,deferRecovery:true}),older=h.login();
    const oldRejected=assert.rejects(older,{code:'RECOVERY_METADATA_FAILED'});h.verify.shift()(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(h.sessions.has(1),true);
    h.user.mustChangePassword=true;const newer=h.login(),newToken=h.tokens.get(1);assert(newToken);h.recoveries.shift().reject(Object.assign(new Error('Controlled old metadata failure'),{code:'RECOVERY_METADATA_FAILED'}));
    await oldRejected;assert.equal(h.tokens.get(1),newToken);assert.equal(h.sessions.has(1),false);
    h.verify.shift()(true);const result=await newer;assert.equal(result.authenticated,true);assert.equal(result.mustChangePassword,true);assert.equal(h.sessions.has(1),true);assert.equal(h.tokens.size,0);});
})();
Promise.race([run,new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Login lifecycle assertions did not finish.')),5000);})])
  .then(()=>{assert.equal(checks.length,19);console.log(JSON.stringify({kind:'main-login-lifecycle-regression',checks,passed:true,acceptance:false}));console.log('MAIN_LOGIN_LIFECYCLE_PASS');})
  .catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(timer));
