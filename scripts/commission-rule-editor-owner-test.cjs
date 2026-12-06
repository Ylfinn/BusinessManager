'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
function repositoryRoot(){let directory=__dirname;for(;;){if(fs.existsSync(path.join(directory,'src/renderer/app.js'))&&fs.existsSync(path.join(directory,'scripts/store-source-fixture.cjs')))return directory;const parent=path.dirname(directory);if(parent===directory)throw Error('Run this regression inside the BusinessManager repository.');directory=parent;}}
const repository=repositoryRoot(),lifecycle=require(path.join(repository,'scripts/store-source-fixture.cjs'));
const sourceArg=process.argv.indexOf('--source'),sourcePath=sourceArg>=0?path.resolve(process.argv[sourceArg+1]):path.join(repository,'src/renderer/app.js');
const source=fs.readFileSync(sourcePath,'utf8'),directory=lifecycle.fixtureDirectory('commission-owner-control');
const stability=lifecycle.captureStability(['src/renderer/app.js'],[__filename,sourcePath]);
const record={name:'commission-rule-editor-owner-controls',directory,sourcePath,sourceSha256:lifecycle.hash(Buffer.from(source)),checks:[],gui:false,productionSourceEdited:false};
function functionSource(name){const match=source.match(new RegExp('function '+name+'\\([^]*?\\n\\}'));assert(match,name);return match[0];}
function context(){const user={id:1,username:'admin',roleId:1,role:'管理员',status:'启用'};const r={state:{currentUser:user,modal:{},data:{settings:{ledgerGeneration:'fixture'},users:[{...user}],roles:[{id:1,name:'管理员',code:'admin'},{id:2,name:'业务',code:'sales'}]}},applicationRenderSequence:4,modalLifecycleSequence:2,scopePickers:{one:{ready:Promise.resolve()}},text:value=>String(value??''),localStorage:{setItem(){},removeItem(){}},loadOpenTabs(){},console};
  vm.createContext(r);
  const status=source.match(/const USER_DISABLED_STATUS_ALIASES = new Set\([^]*?\n\]\);/);assert(status,'Actual status alias set');vm.runInContext(status[0],r);
  for(const name of ['normalizedStatusText','userStatusDisabled','normalizeUserStatus','currentUserIsUsableInData','syncCurrentUserAfterDataReplace'])vm.runInContext(functionSource(name),r);
  const start=source.indexOf('  const commissionEditorModal = state.modal;'),end=source.indexOf('  const awaitCommissionScopeReady = async',start);assert(start>=0&&end>start);vm.runInContext(source.slice(start,end)+'\nglobalThis.isCurrent=commissionEditorIsCurrent;globalThis.dispose=()=>{commissionEditorDisposed=true;};',r);return r;
}
function check(name,body){try{body();record.checks.push({name,passed:true});}catch(error){record.checks.push({name,passed:false,error:error.message});}}
let bodyError=null;
(async()=>{try{
  check('Initial editor owner is current',()=>assert(context().isCurrent()));
  check('Actual same-user data synchronization must retain the editor owner',()=>{const r=context(),old=r.state.currentUser;assert(r.syncCurrentUserAfterDataReplace());assert.notEqual(r.state.currentUser,old);assert.equal(r.state.currentUser.id,old.id);assert(r.isCurrent(),'Same account normalization cannot strand a committed rule editor');});
  check('Equivalent enabled-status alias normalization stays current',()=>{const r=context();r.state.currentUser={...r.state.currentUser,status:'enabled'};assert(r.isCurrent());});
  check('Logout invalidates the owner',()=>{const r=context();r.state.currentUser=null;assert(!r.isCurrent());});
  check('Different account invalidates the owner',()=>{const r=context();r.state.currentUser={...r.state.currentUser,id:2,username:'other'};assert(!r.isCurrent());});
  check('In-place account change cannot mutate the captured owner identity',()=>{const r=context();r.state.currentUser.id=2;assert(!r.isCurrent());});
  check('Role change invalidates the owner',()=>{const r=context();r.state.currentUser.roleId=2;assert(!r.isCurrent());});
  check('Disabled user invalidates the owner',()=>{const r=context();r.state.currentUser.status='disabled';assert(!r.isCurrent());});
  check('Replaced modal invalidates the owner',()=>{const r=context();r.state.modal={};assert(!r.isCurrent());});
  check('Render change invalidates the owner',()=>{const r=context();r.applicationRenderSequence++;assert(!r.isCurrent());});
  check('Modal lifecycle change invalidates the owner',()=>{const r=context();r.modalLifecycleSequence++;assert(!r.isCurrent());});
  check('Ledger replacement invalidates the owner',()=>{const r=context();r.state.data.settings.ledgerGeneration='other';assert(!r.isCurrent());});
  check('Disposed editor invalidates the owner',()=>{const r=context();r.dispose();assert(!r.isCurrent());});
  assert(record.checks.every(row=>row.passed),'Commission editor owner controls failed');record.assertionsCompleted=true;
}catch(error){bodyError=error;}finally{record.checkCount=record.checks.length;await lifecycle.finalize(record,bodyError,async()=>{},stability);}})().catch(error=>lifecycle.failEarly(error,'commission-owner-control'));
