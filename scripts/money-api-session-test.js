const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const money=require('../src/shared/money'),wire=require('../src/shared/money-wire');
let release,captured,notify,events=0;
const window={BusinessMoney:money,BusinessMoneyWire:wire,nativeDesktopAPI:{
  queryDatabaseList:()=>new Promise(resolve=>{release=resolve;}),logout:async()=>({}),login:async()=>({authenticated:true}),
  getAppState:async()=>({amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'XOF',settings:{amountFormatVersion:2,ledgerGeneration:'new-ledger'},configs:[{code:'currency_code',value:'XOF'}]}),
  mutateDatabase:async request=>{captured=request;return {};},onAppStateUpdated:callback=>{notify=callback;return ()=>{};}
}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/renderer/money-api.js'),'utf8'),{window});
(async()=>{
  window.desktopAPI.onAppStateUpdated(()=>{events++;});
  const old=window.desktopAPI.queryDatabaseList({module:'financeAccounts'});
  const rejected=assert.rejects(old,error=>error.code==='MONEY_RESPONSE_STALE');
  await window.desktopAPI.logout();
  notify({amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'USD',rows:[{id:1,accountType:'cash',currency:'USD',balance:'1000.00'}]});
  assert.equal(events,0,'logout must ignore queued old ledger notifications');
  await window.desktopAPI.login({});await window.desktopAPI.getAppState();
  release({amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'USD',rows:[{id:1,accountType:'cash',currency:'USD',balance:'1000.00'}]});
  await rejected;
  await window.desktopAPI.mutateDatabase({action:'desktop-finance-transaction-post',payload:{accountId:1,amount:1000}});
  assert.equal(captured.payload.amount,'1000','old USD response must not change new XOF encoding');
  console.log('MONEY_API_SESSION_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
