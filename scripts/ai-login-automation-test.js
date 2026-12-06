const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/main.js'),'utf8');
const start=source.indexOf('ipcMain.handle("auth:login",'),end=source.indexOf('ipcMain.handle("auth:logout",',start);
assert(start>=0&&end>start);
async function check(disabled,allowed) {
  let login;const scheduled=[];
  const context={
    ipcMain:{handle(_name,handler){login=handler;}},
    process:{env:disabled?{BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'}:{}},
    currentState:{users:[{id:1,username:'admin',password:'test-hash',mustChangePassword:false}],settings:{amountFormatVersion:2,ledgerGeneration:'ai-login-fixture'}},
    currentRevision:7,dataReplacementEpoch:0,DUMMY_DESKTOP_PASSWORD_HASH:'unused',desktopLoginAttempts:new Map(),desktopSessions:new Map(),desktopLoginTokens:new Map(),
    assertTrustedIpcOrigin(){},assertCloudBusinessAccess(){},initialAdminSetupRequired:()=>false,
    assertDesktopLoginAllowed:()=> 'admin',recordDesktopLoginFailure(){},userDisabled:()=>false,
    verifyPasswordAsync:async()=>true,scheduleInitialUpdateCheckAfterLogin(){},sanitizedUser:user=>({...user}),
    authenticatedMoneyMetadata:()=>({settings:{amountFormatVersion:2,ledgerGeneration:'ai-login-fixture'}}),
    desktopAccessForUser:()=>({admin:true}),sessionCan:()=>allowed,queryAdminRecoveryStatus:async()=>({configured:true}),
    lifecycle:{setTimeout(_callback,delay,tag){scheduled.push({delay,tag});}}
  };
  vm.runInNewContext(source.slice(start,end),context);
  const result=await login({sender:{id:1}},{username:'admin',password:'test'});
  assert.equal(result.authenticated,true);assert.equal(result.user.recoveryConfigured,true);
  assert.deepEqual(scheduled,disabled||!allowed?[]:[{delay:1200,tag:'ai-reminder-scan'}]);
}
(async()=>{await check(true,true);await check(false,true);await check(false,false);console.log('AI_LOGIN_AUTOMATION_PASS');})()
  .catch(error=>{console.error(error.stack);process.exitCode=1;});
