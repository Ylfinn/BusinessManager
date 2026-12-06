'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const money=require('../src/shared/money'),wire=require('../src/shared/money-wire');
const repository=path.resolve(__dirname,'..'),code=fs.readFileSync(path.join(repository,'src/renderer/money-api.js'),'utf8');
const checks=[];
const metadata=(format=2,generation='auth-only-ledger')=>({authenticated:true,mustChangePassword:true,revision:7,settings:{amountFormatVersion:format,ledgerGeneration:generation}});
function page(loginResult=metadata(),sessionResult=metadata()){
  let captured,sessionResolver,loginResolver;
  const window={BusinessMoney:money,BusinessMoneyWire:wire,nativeDesktopAPI:{
    login:async()=>loginResult,logout:async()=>({authenticated:false}),getSession:async()=>sessionResult,
    mutateDatabase:async value=>{captured=value;return {revision:8,result:{passwordChanged:true,mustChangePassword:false}};},
    onAppStateUpdated:()=>()=>{}
  }};
  vm.runInNewContext(code,{window});
  return {window,captured:()=>captured,
    deferSession(){window.nativeDesktopAPI.getSession=()=>new Promise(resolve=>{sessionResolver=resolve;});return value=>sessionResolver(value);},
    deferLogin(){window.nativeDesktopAPI.login=()=>new Promise(resolve=>{loginResolver=resolve;});return value=>loginResolver(value);}};
}
async function check(name,run){await run();checks.push(name);}
let timer;
const run=(async()=>{
  await check('forced login learns V2 without business bootstrap',async()=>{
    const f=page();const result=await f.window.desktopAPI.login({});
    assert.equal(result.mustChangePassword,true);assert.equal(f.window.BusinessMoneyProtocol.version,2);
    await f.window.desktopAPI.mutateDatabase({action:'desktop-user-change-password',payload:{newPassword:'Synthetic-only-456'},meta:{baseRevision:result.revision}});
    assert.equal(f.captured().meta.moneyProtocolVersion,2);assert.equal(f.captured().meta.baseRevision,7);
    assert.equal(f.captured().payload.newPassword,'Synthetic-only-456');
  });
  await check('restored forced session learns V2 without loading business data',async()=>{
    const f=page();await f.window.desktopAPI.getSession();assert.equal(f.window.BusinessMoneyProtocol.version,2);
    await f.window.desktopAPI.mutateDatabase({action:'desktop-user-change-password',payload:{newPassword:'Synthetic-only-456'},meta:{baseRevision:7}});
    assert.equal(f.captured().meta.moneyProtocolVersion,2);
  });
  await check('unauthenticated responses cannot change the money protocol',async()=>{
    const f=page({...metadata(),authenticated:false},{...metadata(),authenticated:false});
    await f.window.desktopAPI.login({});await f.window.desktopAPI.getSession();assert.equal(f.window.BusinessMoneyProtocol.version,1);
  });
  await check('late session response after logout cannot restore V2 context',async()=>{
    const f=page(),release=f.deferSession();const pending=f.window.desktopAPI.getSession();
    const rejection=assert.rejects(pending,error=>error.code==='MONEY_RESPONSE_STALE');
    await f.window.desktopAPI.logout();release(metadata());await rejection;assert.equal(f.window.BusinessMoneyProtocol.version,1);
  });
  await check('late login response after logout cannot restore V2 context',async()=>{
    const f=page(),release=f.deferLogin();const pending=f.window.desktopAPI.login({});
    const rejection=assert.rejects(pending,error=>error.code==='MONEY_RESPONSE_STALE');
    await f.window.desktopAPI.logout();release(metadata());await rejection;assert.equal(f.window.BusinessMoneyProtocol.version,1);
  });
  await check('legacy forced sessions preserve the V1 mutation protocol',async()=>{
    const f=page(metadata(1),metadata(1));await f.window.desktopAPI.login({});assert.equal(f.window.BusinessMoneyProtocol.version,1);
    await f.window.desktopAPI.mutateDatabase({action:'desktop-user-change-password',payload:{newPassword:'Synthetic-only-456'},meta:{baseRevision:7}});
    assert.equal(f.captured().meta.moneyProtocolVersion,undefined);
  });
  await check('authenticated metadata contains only format and ledger identity',()=>{
    const main=fs.readFileSync(path.join(repository,'src/main.js'),'utf8');const start=main.indexOf('function authenticatedMoneyMetadata()');
    const end=main.indexOf('\nfunction ',start+1);assert(start>=0&&end>start);
    const read=vm.runInNewContext(main.slice(start,end)+'\nauthenticatedMoneyMetadata;',{currentState:{settings:{amountFormatVersion:2,ledgerGeneration:'ledger',secret:'must-not-be-returned'},orders:[{secret:'business data'}]}});
    const result=read();assert.deepEqual(Object.keys(result),['settings']);
    assert.deepEqual(Object.keys(result.settings).sort(),['amountFormatVersion','ledgerGeneration']);assert.equal(result.settings.amountFormatVersion,2);
  });
})();
Promise.race([run,new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Money auth protocol assertions did not finish.')),5000);})])
  .then(()=>{assert.equal(checks.length,7);console.log(JSON.stringify({kind:'money-auth-protocol-regression',checks,passed:true,acceptance:false}));console.log('MONEY_AUTH_PROTOCOL_PASS');})
  .catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(timer));
