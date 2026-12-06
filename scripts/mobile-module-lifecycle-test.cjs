'use strict';
// Permanent regression controls from independently reproduced full-module failures.
// --repo defaults to cwd; --source defaults to repo/src/mobile/mobile.js;
// --output is a new evidence directory. Native motion/API ordering is modeled;
// no GUI, real HTTP, database, packaging or scale acceptance is exercised.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const arg=name=>{const index=process.argv.indexOf(name);if(index<0)return null;if(!process.argv[index+1])throw new Error(name+' requires a value');return process.argv[index+1];};
const reviewRepo=path.resolve(arg('--repo')||path.join(__dirname,'..')),candidatePath=path.resolve(arg('--source')||path.join(reviewRepo,'src/mobile/mobile.js'));
const output=arg('--output')?path.resolve(arg('--output')):fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-mobile-module-'));
fs.mkdirSync(output,{recursive:true});
const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const initialSourceSha256=hash(candidatePath),fixturePath=path.join(reviewRepo,'scripts/fixtures/mobile-review-runtime.cjs'),motionPath=path.join(reviewRepo,'src/shared/ui-motion.js');
const {withTimeout}=require(path.join(reviewRepo,'scripts/test-paths.js'));
const runtime=(()=>{const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),vm=require('node:vm');
const repo=reviewRepo,fixturePath=path.join(repo,'scripts/fixtures/mobile-review-runtime.cjs');
let fixture=fs.readFileSync(fixturePath,'utf8');
fixture=fixture.replace('  render = () => {', `
  __review.original={api,render,renderLogin,pushMobileHistory,replaceCurrentMobileHistory,verifyOrderCustomer,refreshCustomers,fetchCurrentGoods};
  renderLogin=()=>{__review.effects.loginRenders=(__review.effects.loginRenders||0)+1;app.innerHTML='CURRENT_LOGIN';};
  render = () => {`);
fixture=fixture.replace('  window.__mobileReview = {state,', `  window.__mobileReview = {state,
    restoreMobileHistory,replaceMobileHistory,signOut,showConfirm,closeConfirm,closeDatePicker,closeSharePreview,openShareFallback,
    renderMe,renderLogin,loadPublicConfig,loadLoginSuggestions,boot,
    refreshCustomers(...args){return __review.original.refreshCustomers(...args);},
    invokeApi(...args){return __review.original.api(...args);},
    rememberCatalogGoods,goodsById,orderDetailLines,orderShareText,orderDraftSignature,
    cacheStats(){const cache=companyGoodsCache();return {size:cache.size,bytes:[...cache.values()].reduce((sum,row)=>sum+row.bytes,0)};},
    get restoringHistory(){return restoringMobileHistory;},
    get historyReady(){return mobileHistoryReady;},
    realHistory(){pushMobileHistory=__review.original.pushMobileHistory;replaceCurrentMobileHistory=__review.original.replaceCurrentMobileHistory;},
    realApi(){api=__review.original.api;},
    realRender(){render=__review.original.render;},
    renderNow(){return render();},
    realLogin(){renderLogin=__review.original.renderLogin;return renderLogin();},`);
const compiled=new Module(fixturePath,module);compiled.filename=fixturePath;compiled.paths=Module._nodeModulePaths(path.dirname(fixturePath));compiled._compile(fixture,fixturePath);
return function(){
  const h=compiled.exports(candidatePath);
  h.context.window.document=h.dom.document;h.context.Element=h.dom.Element;
  h.context.window.requestAnimationFrame=h.context.requestAnimationFrame;
  h.context.location={search:''};h.context.window.location={href:'http://127.0.0.1/mobile/'};
  h.context.window.BusinessMoneyWire=require(path.join(repo,'src/shared/money-wire.js'));
  h.context.FormData=class{constructor(target){this.data=target.formValues;}get(key){return this.data[key];}};
  for(const node of h.dom.nodes)node.style.removeProperty=function(key){delete this[key];};
  const create=h.dom.document.createElement;
  h.dom.document.createElement=tag=>{const node=create(tag);node.style.removeProperty=function(key){delete this[key];};return node;};
  const rows=[];h.context.window.history={state:null,length:0,pushState(value){rows.push(JSON.parse(JSON.stringify(value)));this.state=rows.at(-1);this.length=rows.length;},replaceState(value){const clone=JSON.parse(JSON.stringify(value));if(rows.length)rows[rows.length-1]=clone;else rows.push(clone);this.state=clone;this.length=rows.length;},back(){}};
  h.historyRows=rows;
  h.api.realHistory();h.api.replaceMobileHistory();
  h.api.realApi();h.http=[];
  h.context.fetch=async(url,options={})=>{h.http.push({url,method:options.method||'GET',authorization:options.headers?.Authorization});const result=await h.respond(url,options);return {ok:result.status>=200&&result.status<300,status:result.status,headers:{get:name=>name==='x-mobile-receiver-id'?(result.identity?.receiverId || h.state.binding?.receiverId):name==='x-mobile-ledger-id'?(result.identity?.ledgerIdentity || h.state.binding?.ledgerIdentity):null},json:async()=>result.payload};};
  h.respond=async url=>({status:200,payload:url.includes('/auth/accounts')?{accounts:[]}:url.includes('/auth/logout')?{}:{customers:[],page:1,pageSize:30,pageCount:1,total:0}});
  h.loadActualMotion=()=>vm.runInContext(fs.readFileSync(path.join(repo,'src/shared/ui-motion.js'),'utf8'),h.context,{filename:path.join(repo,'src/shared/ui-motion.js')});
  return h;
};
})();
const controls=[];let harnessFailed=false,harnessError=null;
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function drain(){for(let i=0;i<30;i++)await Promise.resolve();}
function button(h,id){const node=h.dom.document.createElement('button');node.id=id;h.app.append(node);return node;}
async function run(id,action){try{const record=await action();controls.push({id,...record,passed:true});}catch(error){controls.push({id,passed:false,error:error?.stack||String(error)});}console.log(JSON.stringify(controls.at(-1)));}
function authenticate(h){h.state.actor={id:10,type:'customer',name:'CURRENT_CUSTOMER'};h.state.token='CURRENT_TOKEN';h.state.view='me';h.api.replaceMobileHistory();}
withTimeout((async()=>{
  await run('history-normal-failure-clears-restoration',async()=>{
    const h=runtime();h.respond=async()=>({status:403,payload:{error:'Scope denied'}});
    await h.api.restoreMobileHistory({mobileApp:true,view:'customers',selectedCustomerDetailId:10});
    assert.equal(h.api.restoringHistory,false);assert(h.state.actor);return {passed:true,restoringHistory:h.api.restoringHistory};
  });
  await run('history-401-reset-retains-restoration-after-reauth',async()=>{
    const h=runtime();h.respond=async()=>({status:401,payload:{error:'Expired session'}});
    await h.api.restoreMobileHistory({mobileApp:true,view:'customers',selectedCustomerDetailId:10});
    assert.equal(h.state.actor,null);assert.equal(h.state.token,'');assert.equal(h.api.restoringHistory,false);
    authenticate(h);const before=h.historyRows.length;h.api.showConfirm({title:'NEW CONFIRMATION'});
    assert.equal(h.api.restoringHistory,false);assert.equal(h.historyRows.length,before+1);
    const observed={passed:true,confirmedDefect:false,resetCause:'Actual API 401 path',restoringHistory:false,newHistoryPushes:h.historyRows.length-before,sessionToken:h.state.token};
    return observed;
  });
  await run('history-signout-while-detail-pending-retains-restoration',async()=>{
    const h=runtime(),detail=deferred();h.respond=async url=>url.includes('customerId=')?detail.promise:{status:200,payload:{}};
    const restore=h.api.restoreMobileHistory({mobileApp:true,view:'customers',selectedCustomerDetailId:10});await drain();
    assert.equal(h.api.restoringHistory,true);await h.api.signOut();detail.resolve({status:200,payload:{customers:[{id:10,name:'OLD'}]}});await restore;
    assert.equal(h.api.restoringHistory,false);authenticate(h);const before=h.historyRows.length;h.api.showConfirm({title:'NEW'});assert.equal(h.historyRows.length,before+1);
    return {passed:true,confirmedDefect:false,resetCause:'Actual signOut during real restore await',restoringHistory:false,newHistoryPushes:1};
  });
  await run('history-new-restore-clears-poisoned-flag',async()=>{
    const h=runtime();h.respond=async()=>({status:401,payload:{error:'Expired'}});await h.api.restoreMobileHistory({mobileApp:true,view:'customers',selectedCustomerDetailId:10});authenticate(h);
    await h.api.restoreMobileHistory({mobileApp:true,view:'me',orderNo:'',layer:''});assert.equal(h.api.restoringHistory,false);
    const before=h.historyRows.length;h.api.showConfirm({title:'NEW'});assert.equal(h.historyRows.length,before+1);return {passed:true,recoveryRequiresNewRestore:true};
  });
  for(const fresh of [7500,0])await run('profile-refreshed-balance-'+fresh,async()=>{
    const h=runtime();h.state.actor={id:10,type:'customer',name:'OWNER',commissionBalance:10000};h.state.customers=[{id:10,name:'OWNER',commissionBalance:10000}];h.state.view='me';
    h.respond=async()=>({status:200,payload:{customers:[{id:10,name:'OWNER',commissionBalance:fresh}],page:1,pageSize:30,total:1,pageCount:1}});
    await h.api.refreshCustomers();assert.equal(h.state.customers[0].commissionBalance,fresh);
    const html=h.api.renderMe(),rendered=html.match(/<span>佣金余额<\/span>\s*<strong>([^<]*)<\/strong>/)?.[1];
    assert.equal(rendered,fresh?'$ 75.00':'$ 0.00');
    const observed={passed:true,confirmedDefect:false,apiCustomerBalance:fresh,loginActorBalance:h.state.actor.commissionBalance,rendered};
    return observed;
  });
  await run('confirmation-immediate-signout-control',async()=>{
    const h=runtime(),ok=button(h,'confirmOk');h.api.showConfirm({title:'OUT',onConfirm:h.api.signOut});h.api.bindShellEvents();await ok.onclick();await drain();
    assert.equal(h.state.token,'');return {passed:true,signedOut:true};
  });
  await run('confirmation-old-animation-signs-out-new-session',async()=>{
    const h=runtime(),ok=button(h,'confirmOk'),backdrop=h.dom.document.createElement('div'),layer=h.dom.document.createElement('section');backdrop.className='confirm-backdrop';layer.className='confirm-dialog';backdrop.append(layer);h.app.append(backdrop);
    h.loadActualMotion();const animations=[];for(const node of [backdrop,layer])node.animate=()=>{const gate=deferred();animations.push(gate);return {finished:gate.promise,cancel(){gate.reject(Object.assign(new Error('canceled'),{name:'AbortError'}));}};};h.api.showConfirm({title:'OLD OUT',onConfirm:h.api.signOut});h.api.bindShellEvents();
    const pendingClick=ok.onclick();assert.equal(animations.length,2);const oldEpoch=h.api.epoch;
    h.respond=async url=>url.includes('/auth/logout')?{status:200,payload:{}}:{status:401,payload:{error:'Expired original session'}};
    await assert.rejects(h.api.invokeApi('/mobile/orders'),error=>error.status===401);authenticate(h);const newEpoch=h.api.epoch;assert(newEpoch>oldEpoch);assert.equal(h.state.token,'CURRENT_TOKEN');
    for(const gate of animations)gate.reject(Object.assign(new Error('Old animation canceled'),{name:'AbortError'}));await pendingClick;await drain();
    assert.equal(h.state.token,'CURRENT_TOKEN');assert.equal(h.state.actor.id,10);assert(!h.http.some(row=>row.url==='/mobile/auth/logout'&&row.authorization==='Bearer CURRENT_TOKEN'));
    const observed={passed:true,confirmedDefect:false,oldEpoch,newEpoch,resultEpoch:h.api.epoch,resetCause:'Actual API 401',animationCompletion:'Canceled WAAPI finished Promises handled by actual motion helper',currentSessionRetained:'CURRENT_TOKEN',http:h.http};
    return observed;
  });
  await run('native-deferred-render-restores-private-shell-after-reset',async()=>{
    const h=runtime();h.state.view='me';h.state.actor={id:3,type:'salesRep',name:'OLD_ACTOR'};h.api.realRender();h.loadActualMotion();
    h.dom.document.visibilityState='visible';h.dom.document.startViewTransition=update=>{const gate=deferred();h.nativeUpdate=update;h.nativeGate=gate;return {ready:gate.promise,finished:gate.promise};};
    h.api.renderNow();h.state.view='customers';h.state.customers=[{id:10,name:'PRIVATE_OLD_CUSTOMER',phone:'PRIVATE_OLD_PHONE',arrearsAmount:0}];h.api.renderNow();assert.equal(typeof h.nativeUpdate,'function');
    h.respond=async()=>({status:401,payload:{error:'Expired while native update pending'}});
    await assert.rejects(h.api.invokeApi('/mobile/orders'),error=>error.status===401);h.api.renderNow();assert.equal(h.app.innerHTML,'CURRENT_LOGIN');assert.equal(h.state.actor,null);
    await h.nativeUpdate();h.nativeGate.resolve();await drain();
    assert(!h.app.innerHTML.includes('PRIVATE_OLD_CUSTOMER'));assert(!h.app.innerHTML.includes('PRIVATE_OLD_PHONE'));assert.equal(h.app.innerHTML,'CURRENT_LOGIN');assert.equal(h.state.actor,null);assert.equal(h.state.token,'');
    fs.writeFileSync(path.join(output,'native-after-reset.html'),h.app.innerHTML+'\n');
    const observed={passed:true,confirmedDefect:false,resetCause:'Actual API 401 while native update callback pending',currentActor:null,currentToken:'',privateNameVisible:false,privatePhoneVisible:false,model:'Actual ui-motion.transitionView with controlled async native update callback; structural DOM only'};
    return observed;
  });
  await run('native-current-epoch-render-control',async()=>{
    const h=runtime();h.state.view='me';h.state.actor={id:3,type:'salesRep',name:'CURRENT_ACTOR'};h.api.realRender();h.loadActualMotion();h.dom.document.visibilityState='visible';
    h.dom.document.startViewTransition=update=>{const gate=deferred();h.nativeUpdate=update;h.nativeGate=gate;return {ready:gate.promise,finished:gate.promise};};
    h.api.renderNow();h.state.view='customers';h.state.customers=[{id:10,name:'CURRENT_CUSTOMER',phone:'CURRENT_PHONE',arrearsAmount:0}];h.api.renderNow();
    await h.nativeUpdate();h.nativeGate.resolve();await drain();assert(h.app.innerHTML.includes('CURRENT_CUSTOMER'));assert(h.state.token);return {passed:true,currentRenderCommitted:true};
  });
  await run('api-unverified-binding-blocks-fetch',async()=>{
    const h=runtime();h.state.bindingVerified=false;
    await assert.rejects(h.api.invokeApi('/mobile/orders'),error=>error.code==='MOBILE_BINDING_REQUIRED');assert.equal(h.http.length,0);
    return {passed:true,fetches:0};
  });
  await run('api-receiver-mismatch-clears-session',async()=>{
    const h=runtime();h.respond=async()=>({status:200,identity:{receiverId:'WRONG_RECEIVER',ledgerIdentity:'WRONG_LEDGER'},payload:{orders:[{orderNo:'WRONG_PRIVATE'}]}});
    await assert.rejects(h.api.invokeApi('/mobile/orders'),error=>error.code==='MOBILE_IDENTITY_MISMATCH'&&error.stale);assert.equal(h.state.token,'');assert.equal(h.state.bindingVerified,false);assert.equal(h.state.orders.length,0);
    return {passed:true,wrongReceiverPayloadApplied:false};
  });
  await run('api-expired-generation-rejects-success-payload',async()=>{
    const h=runtime(),gate=deferred();h.respond=()=>gate.promise;const pending=h.api.invokeApi('/mobile/orders');await drain();h.api.resetIdentityState();
    gate.resolve({status:200,payload:{orders:[{orderNo:'OLD_PRIVATE'}]}});await assert.rejects(pending,error=>error.stale===true);assert.equal(h.state.orders.length,0);
    return {passed:true,stalePayloadRejected:true};
  });
  await run('goods-cache-is-bounded-and-cleared-on-reset',async()=>{
    const h=runtime();h.api.rememberCatalogGoods(Array.from({length:700},(_,index)=>({id:index+1000,name:'ROW'+index,stock:3,price:100})),1);
    const before=h.api.cacheStats();assert(before.size<=512&&before.bytes<=4*1024**2);h.api.resetIdentityState();assert.equal(h.api.cacheStats().size,0);
    return {passed:true,cacheBefore:before,cacheAfter:h.api.cacheStats()};
  });
  await run('goods-cache-newer-version-survives-old-row',async()=>{
    const h=runtime();h.api.rememberCatalogGoods([{id:21,name:'NEW',stock:8,price:200}],10);h.api.rememberCatalogGoods([{id:21,name:'OLD',stock:0,price:100}],1);
    assert.equal(h.api.goodsById(21).name,'NEW');assert.equal(h.api.goodsById(21).stock,8);return {passed:true,newerRowRetained:true};
  });
  await run('one-character-login-suggestion-control',async()=>{
    const h=runtime();h.state.token='';h.state.actor=null;h.respond=async()=>({status:200,payload:{accounts:['A_CUSTOMER']}});
    await h.api.loadLoginSuggestions('A');assert.equal(h.http.length,1);assert(h.http[0].url.includes('q=A'));assert.equal(h.state.loginSuggestions[0],'A_CUSTOMER');
    return {passed:true,suggestionCharacters:1,http:h.http};
  });
  await run('historical-order-name-remains-distinct-from-current-catalog',async()=>{
    const h=runtime();h.api.rememberCatalogGoods([{id:21,name:'CURRENT_CATALOG_NAME',goodsName:'CURRENT_CATALOG_NAME',categoryName:'CURRENT_CATEGORY',stock:20,price:100}],2);
    const order={orderNo:'HISTORY',currencyCode:'USD',items:[{goodsId:21,itemName:'HISTORICAL_SNAPSHOT_NAME',quantity:1,unitPrice:100,amount:100}]};
    assert.equal(h.api.orderDetailLines(order)[0].snapshot.name,'HISTORICAL_SNAPSHOT_NAME');assert(h.api.orderShareText(order).includes('HISTORICAL_SNAPSHOT_NAME'));
    return {passed:true,historicalSnapshotPreserved:true};
  });
  await run('durable-submission-storage-failure-sends-no-post',async()=>{
    const h=runtime();const set=h.context.localStorage.setItem;h.context.localStorage.setItem=(key,value)=>{if(key.startsWith('businessManagerMobileSubmission:'))throw new Error('CONTROL_STORAGE_FAILURE');return set(key,value);};
    const quote={customerId:10,customerName:'客户甲',items:[{goodsId:21,quantity:2,confirmedUnitPrice:123400}],confirmedCurrency:'USD',confirmedTotal:246800};
    await h.api.submitOrder(quote,{epoch:h.api.epoch,pendingId:'',draftSignature:h.api.orderDraftSignature()});assert.equal(h.http.filter(row=>row.method==='POST').length,0);assert(h.api.currentErrorText().includes('CONTROL_STORAGE_FAILURE'));
    return {passed:true,orderPosts:0,pendingRetained:!!h.api.pendingSubmission};
  });

  await run('confirmation-replacement-retains-new-dialog',async()=>{
    const h=runtime(),ok=button(h,'confirmOk'),backdrop=h.dom.document.createElement('div'),layer=h.dom.document.createElement('section');backdrop.className='confirm-backdrop';layer.className='confirm-dialog';backdrop.append(layer);h.app.append(backdrop);h.loadActualMotion();
    const animations=[];for(const node of [backdrop,layer])node.animate=()=>{const gate=deferred();animations.push(gate);return {finished:gate.promise,cancel(){gate.reject(new Error('canceled'));}};};
    h.api.showConfirm({title:'OLD LOGOUT',onConfirm:h.api.signOut});h.api.bindShellEvents();const pendingClick=ok.onclick();assert.equal(animations.length,2);
    const newer={title:'NEW CONFIRMATION',message:'KEEP CURRENT'};h.api.showConfirm(newer);
    for(const gate of animations)gate.resolve();await pendingClick;await drain();assert.equal(h.state.confirm,newer);assert.equal(h.state.token,'mock-session');assert.equal(h.http.filter(row=>row.url==='/mobile/auth/logout').length,0);
    return {passed:true,newerConfirmationRetained:true};
  });
  await run('native-older-render-retains-newer-same-session-dom',async()=>{
    const h=runtime();h.state.view='me';h.state.actor={id:3,type:'salesRep',name:'CURRENT_ACTOR'};h.api.realRender();h.loadActualMotion();h.dom.document.visibilityState='visible';
    h.dom.document.startViewTransition=update=>{const gate=deferred();h.nativeUpdate=update;h.nativeGate=gate;return {ready:gate.promise,finished:gate.promise};};
    h.api.renderNow();h.state.view='customers';h.state.customers=[{id:10,name:'OLD_RENDER_CUSTOMER',phone:'OLD_RENDER_PHONE',arrearsAmount:0}];h.api.renderNow();const oldUpdate=h.nativeUpdate,oldGate=h.nativeGate;
    h.state.customers=[{id:10,name:'LATEST_RENDER_CUSTOMER',phone:'LATEST_RENDER_PHONE',arrearsAmount:0}];h.api.renderNow();assert(h.app.innerHTML.includes('LATEST_RENDER_CUSTOMER'));
    await oldUpdate();oldGate.resolve();await drain();assert(h.app.innerHTML.includes('LATEST_RENDER_CUSTOMER'));assert(!h.app.innerHTML.includes('OLD_RENDER_CUSTOMER'));return {passed:true,newerRenderRetained:true};
  });

  await run('confirmation-double-click-executes-once-and-awaits-action',async()=>{
    const h=runtime(),ok=button(h,'confirmOk'),gate=deferred();let calls=0,settled=false;
    h.api.showConfirm({title:'ONCE',onConfirm:async()=>{calls++;await gate.promise;}});h.api.bindShellEvents();
    const pending=ok.onclick().then(()=>{settled=true;});await drain();await ok.onclick();
    assert.equal(calls,1);assert.equal(settled,false);assert.equal(ok.disabled,true);
    gate.resolve();await pending;assert.equal(settled,true);assert.equal(calls,1);return {actionCalls:calls,awaited:true};
  });
  await run('confirmation-old-bound-button-cannot-execute-replacement',async()=>{
    const h=runtime(),ok=button(h,'confirmOk');let oldCalls=0,newCalls=0;
    h.api.showConfirm({title:'OLD',onConfirm:()=>oldCalls++});h.api.bindShellEvents();const oldHandler=ok.onclick;
    const newer={title:'NEW',onConfirm:()=>newCalls++};h.api.showConfirm(newer);await oldHandler();
    assert.equal(oldCalls,0);assert.equal(newCalls,0);assert.equal(h.state.confirm,newer);return {oldCalls,newCalls};
  });
  await run('confirmation-late-action-error-retains-new-dialog',async()=>{
    const h=runtime(),ok=button(h,'confirmOk'),gate=deferred();
    h.api.showConfirm({title:'OLD',onConfirm:()=>gate.promise});h.api.bindShellEvents();const pending=ok.onclick();await drain();
    const newer={title:'NEW'};h.api.showConfirm(newer);const before=h.api.currentErrorText();
    gate.reject(new Error('OLD_ACTION_ERROR'));await pending;
    assert.equal(h.state.confirm,newer);assert.equal(h.api.currentErrorText(),before);return {newerConfirmationRetained:true};
  });
  await run('confirmation-late-action-error-retains-new-session',async()=>{
    const h=runtime(),ok=button(h,'confirmOk'),gate=deferred();
    h.api.showConfirm({title:'OLD',onConfirm:()=>gate.promise});h.api.bindShellEvents();const pending=ok.onclick();await drain();
    h.api.resetIdentityState();authenticate(h);gate.reject(new Error('OLD_SESSION_ERROR'));await pending;
    assert.equal(h.state.token,'CURRENT_TOKEN');assert(!h.api.currentErrorText().includes('OLD_SESSION_ERROR'));return {currentSessionRetained:true};
  });

})(),30000).catch(error=>{harnessFailed=true;harnessError=error?.stack||String(error);process.exitCode=1;}).finally(()=>{
  const sourceAfterSha256=hash(candidatePath),sourceFrozen=sourceAfterSha256===initialSourceSha256;
  const failed=controls.filter(row=>!row.passed).length,passed=controls.length-failed;
  const complete=controls.length===24&&!harnessFailed;
  if(failed||!complete||!sourceFrozen)process.exitCode=1;
  const report={kind:'independent-full-mobile-module-regression-controls-v2',candidatePath,sourceSha256:initialSourceSha256,sourceAfterSha256,sourceFrozen,testSha256:hash(__filename),fixtureSha256:hash(fixturePath),motionSha256:hash(motionPath),withTimeoutHelperSha256:hash(path.join(reviewRepo,'scripts/test-paths.js')),controls,passed,failed,complete,harnessError,qualification:'Full candidate source in structural DOM/HTTP/native callback models; actual API client, actual ui-motion and actual state handlers. No GUI, real HTTP, business database, packaging, cloud or scale certification.'};
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({output,passed,failed,complete,sourceFrozen,sourceSha256:initialSourceSha256}));
});
