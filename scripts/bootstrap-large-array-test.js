const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const code=fs.readFileSync(path.join(__dirname,'../src/main.js'),'utf8');
const start=code.indexOf('function stateForDesktopSession('),end=code.indexOf('function permissionForQuery(',start);
assert(start>=0&&end>start);
const arrays=['users','roles','configs','devices','salesReps','goodsCategories','dictionaries','auditLog'];
const state={settings:{systemAdminRoleId:1,columnVisibility:{}},users:[{id:1,username:'admin',password:'secret',role:'Admin'},{id:2,username:'staff',password:'secret2',role:'Sales'}],roles:[{name:'Admin'},{name:'Sales'}],configs:[],devices:[],goodsCategories:[],dictionaries:[],auditLog:[],goods:[],stockHistory:[],goodsPriceHistory:[],
  salesReps:[{id:1,name:'Rep A'},{id:2,name:'Rep B'}],customers:[{id:1,salesRep:'Rep A'},{id:2,salesRep:'Rep B'}],
  orders:[{id:1,salesRep:'Rep A'},{id:2,salesRep:'Rep B'},{id:3,salesRep:'Rep A'}],returns:[{id:1,salesRep:'Rep B'}],sampleRecords:[{id:1,salesRep:'Rep A'}],financialAdjustments:[{id:1,salesRep:'Rep A'}],inventoryMoves:[]};
const clone=value=>JSON.parse(JSON.stringify(value));
const context={currentState:state,currentRevision:7,BOOTSTRAP_STATE_ARRAYS:arrays,
  require:require('node:module').createRequire(path.join(__dirname,'../src/main.js')),
  QUERY_PERMISSION_ALIASES:{financialAdjustments:['financeEntry']},clone,
  sanitizedUser:({password,...user})=>user,sanitizeMobileRecord:row=>({...row}),sanitizeSensitivePayload:value=>value,
  desktopSalesRepScope:session=>session.scope,
  desktopRowInSalesRepScope:(session,row,field='salesRep')=>session.scope===null||session.scope.includes(row[field]),
  queryDatabaseBootstrap:async()=>({counts:Object.fromEntries(Object.entries(state).filter(([,value])=>Array.isArray(value)).map(([key,value])=>[key,value.length])),auditActionTypes:[],latestAuditByAction:{},businessYears:{},businessPeriods:{},schemaVersion:19}),
  queryOnboardingState:async()=>({completed:true})};
vm.createContext(context);vm.runInContext(code.slice(start,end),context);
(async()=>{
  const admin={access:{admin:true,permissions:new Set()},user:state.users[0],scope:null};
  const staff={access:{admin:false,permissions:new Set(['orderManage','customerManage','salesRepManage','returnService','sampleRegister','financeEntry'])},user:state.users[1],scope:['Rep A']};
  const prior=clone(state),expected=context.stateForDesktopSession(staff);
  for(const key of ['customers','orders','returns','sampleRecords','financialAdjustments','inventoryMoves','goods','goodsPriceHistory','stockHistory']) {
    state[key].toJSON=()=>{throw Error('Bootstrap traversed full business array: '+key);};
  }
  const full=await context.bootstrapForDesktopSession(admin);
  assert.equal(full.counts.orders,3);assert.equal(full.__revision,7);
  assert(!Object.hasOwn(full,'orders')&&!Object.hasOwn(full,'customers'));
  assert(full.users.every(user=>!Object.hasOwn(user,'password')));
  const scoped=await context.bootstrapForDesktopSession(staff);
  for(const key of ['customers','salesReps','orders','returns','sampleRecords','financialAdjustments'])assert.equal(scoped.counts[key],expected[key].length,key+' must preserve the trusted scope count');
  assert.equal(scoped.salesReps.length,1);assert.equal(scoped.users.length,1);assert.equal(scoped.users[0].username,'staff');
  assert(!Object.hasOwn(scoped.settings,'systemAdminRoleId'));
  const noScope=await context.bootstrapForDesktopSession({...staff,scope:[]});
  assert.equal(noScope.counts.orders,0);assert.equal(noScope.counts.customers,0);
  for(const key of Object.keys(state))if(Array.isArray(state[key]))delete state[key].toJSON;
  assert.deepEqual(state,prior,'building the lightweight response cannot mutate the authoritative in-process state');
  console.log('BOOTSTRAP_LARGE_ARRAY_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
