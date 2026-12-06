'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const runtime = require('./fixtures/mobile-review-runtime.cjs');
const { withTimeout } = require('./test-paths');
const sourceIndex = process.argv.indexOf('--source');
if (sourceIndex >= 0 && !process.argv[sourceIndex + 1]) throw new Error('--source requires a path');
const sourcePath = path.resolve(sourceIndex >= 0 ? process.argv[sourceIndex + 1] : path.join(__dirname, '../src/mobile/mobile.js'));
const productionPath = path.join(__dirname, '../src/mobile/mobile.js');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-mobile-entry-lifecycle-'));
const report = {kind:'isolated-full-source-vm-handler-test',sourcePath,sourceSha256:sha(sourcePath),productionBefore:sha(productionPath),
  testSha256:sha(__filename),runtimeFixtureSha256:sha(path.join(__dirname,'fixtures/mobile-review-runtime.cjs')),
  limitations:['No browser layout, native sharing, HTTP, database mutation, or scale acceptance is exercised.','Actual mobile functions/state run with only boot/render/network/image endpoints replaced.'],cases:[]};
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => {resolve=yes;reject=no;}); return {promise,resolve,reject}; }
function button(h, name) { const value=h.dom.document.createElement('button');value.dataset.customerDetail=name;value.dataset.customerId=String(h.state.customers.find(row=>row.name===name).id);h.state.view='customers';h.app.append(value);return value; }
function order(no) { return {id:no==='A'?100:101,orderNo:no,detailsDeferred:true,canDelete:true,items:[]}; }
const snapshot = h => ({cart:JSON.parse(JSON.stringify(h.state.cart)),drafts:{...h.state.cartQuantityDrafts},error:h.api.currentErrorText(),
  confirm:h.state.confirm?{title:h.state.confirm.title,message:h.state.confirm.message}:null,selected:h.state.selectedCustomerDetail,
  shareLoading:h.state.orderShareLoading,sharePreview:h.state.sharePreview,shares:h.effects.shares.length,objectUrls:h.effects.objectUrls.length,
  renders:h.effects.renders,historyPushes:h.effects.historyPushes});
async function run(id, task) {
  const h=runtime(sourcePath); let observations={};
  try { await task(h, value=>{observations=value;}); report.cases.push({id,passed:true,observations:Object.keys(observations).length?observations:snapshot(h)}); }
  catch(error) {report.cases.push({id,passed:false,error:error.stack,observations: Object.keys(observations).length?observations:snapshot(h)});}
  console.log(JSON.stringify({id,passed:report.cases.at(-1).passed,error:report.cases.at(-1).error?.split('\n')[0]}));
}
withTimeout((async()=>{
  await run('virtual-timer-handles-remain-unique-after-cancellation',async h=>{
    const first=h.context.setTimeout(()=>{}), second=h.context.setTimeout(()=>{});
    h.context.clearTimeout(first);
    const third=h.context.setTimeout(()=>{});
    assert.notEqual(third,second,'Cancelling an earlier timer must not overwrite a live timer');
    h.context.clearTimeout(second);h.context.clearTimeout(third);
  });
  for (const input of ['1.5','0.01','9007199254740992']) await run('quantity-input-rejects-'+input, async h=>{
    h.api.commitCartQuantityInput(21,input);
    assert.equal(h.api.cartHasInvalidQuantity(),true,'Fractional or unsafe integer input must stay invalid');
    assert.equal(h.api.cartQuantityDraft(21),input,'The rejected entry remains editable');
    assert.equal(h.api.purchasableCartLines().length,0);
  });
  await run('stored-fractional-cart-cannot-be-quoted',async h=>{
    h.state.cart[0].quantity=1.5;
    await h.api.showOrderSubmissionConfirmation();
    assert.equal(h.state.confirm,null,'A persisted fractional cart must not reach the confirmation sheet');
    assert.equal(h.api.pendingSubmission,null);assert(h.api.currentErrorText());
  });
  await run('stored-unsafe-quantity-cannot-be-clamped-into-valid-order',async h=>{
    h.state.cart[0].quantity=9007199254740992;
    assert.equal(h.api.cartHasInvalidQuantity(),true);
    await h.api.showOrderSubmissionConfirmation();assert.equal(h.state.confirm,null);
  });
  await run('submission-customer-change-during-lookup-requires-new-confirmation',async h=>{
    const old=deferred();h.hooks.verifyCustomer=()=>old.promise;
    const first=h.api.showOrderSubmissionConfirmation();await Promise.resolve();await Promise.resolve();
    h.state.selectedCustomerId=11;h.state.selectedCustomer='客户乙';
    old.resolve({id:10,name:'客户甲'});await first;
    assert.equal(h.state.confirm,null,'An old customer quote cannot bind to a later draft');assert(h.api.currentErrorText());
  });
  for(const stage of ['refreshCatalog','verifyCustomer','fetchGoods']) await run('submission-confirmation-identity-reset-during-'+stage,async h=>{
    const old=deferred();let reached=false;h.hooks[stage]=()=>{reached=true;return old.promise;};
    const first=h.api.showOrderSubmissionConfirmation();
    for(let n=0;n<10&&!reached;n++)await Promise.resolve();assert(reached);
    h.api.resetIdentityState();h.state.message='新会话提示';const renders=h.effects.renders;
    old.resolve(stage==='verifyCustomer'?{id:10,name:'客户甲'}:true);await first;
    assert.equal(h.state.confirm,null);assert.equal(h.state.message,'新会话提示');assert.equal(h.effects.renders,renders);
  });
  await run('legacy-invalid-pending-can-reach-terminal-rejection',async h=>{
    h.api.setPending({owner:h.api.sessionKey(),requiresReconfirmation:true,body:{submissionProtocol:4,...h.state.binding,
      clientOrderId:'pending-fraction',customerId:10,items:[{goodsId:21,quantity:1.5}]}});
    const requests=[];h.hooks.api=async(url,options)=>{requests.push({url,method:options?.method||'GET'});
      if(!options?.method)return {status:'unconfirmed'};
      throw Object.assign(new Error('Quantity must be a positive integer'),{status:400,code:'MOBILE_INVALID_QUANTITY'});
    };
    await h.api.submitOrder();assert(h.state.confirm?.orderSubmission,'An old request must still reach its original terminal server rejection after receipt lookup');
    const confirm=h.state.confirm;h.state.confirm=null;await confirm.onConfirm();
    assert.equal(requests.filter(row=>row.method==='POST').length,1);assert.equal(h.api.pendingSubmission,null);
    assert.equal(h.state.cart[0].quantity,2,'A later valid draft remains intact');assert(h.api.currentErrorText().includes('positive integer'));
  });
  await run('confirmed-receipt-wins-with-current-invalid-cart',async h=>{
    h.state.cart[0].quantity=1.5;
    h.api.setPending({owner:h.api.sessionKey(),body:{submissionProtocol:4,...h.state.binding,
      clientOrderId:'saved-order',customerId:10,items:[{goodsId:21,quantity:2}]}});
    const requests=[];h.hooks.api=async(url,options)=>{requests.push({url,method:options?.method||'GET'});return {status:'confirmed',duplicate:true,order:{orderNo:'CONFIRMED'}};};
    await h.api.submitOrder();assert.equal(requests.length,1);assert.equal(requests[0].method,'GET');
    assert.equal(h.api.pendingSubmission,null);assert.equal(h.state.cart[0].quantity,1.5,'Recovering a receipt does not overwrite later draft edits');
    assert.equal(h.api.currentErrorText(),'');
  });
  await run('positive-integer-input-and-quote-control',async h=>{
    h.api.commitCartQuantityInput(21,'3');assert.equal(h.api.cartHasInvalidQuantity(),false);
    assert.equal(h.state.cart[0].quantity,3);assert.equal(h.api.cartTotal(),370200);
    await h.api.showOrderSubmissionConfirmation();assert(h.state.confirm?.orderSubmission);
    assert(h.state.confirm.message.includes('3'));assert(h.state.confirm.message.includes('3,702'));
  });
  await run('zero-negative-and-empty-controls',async h=>{
    for(const value of ['0','-1','']) {h.api.commitCartQuantityInput(21,value);assert.equal(h.api.cartHasInvalidQuantity(),true);}
  });
  await run('explicit-zero-discount-reaches-cart-markup',async h=>{
    h.state.catalog.goods[0].discount=0;h.state.catalog.goods[0].price=0;
    const markup=h.api.renderCartLine(h.api.cartDisplayLines()[0]);
    assert.equal(h.api.discountText(0),'0');assert(/class="cart-discount"[^]*?<strong>0<\/strong>/.test(markup));
  });
  await run('normal-discount-controls',async h=>{
    assert.equal(h.api.discountText(1),'1');assert.equal(h.api.discountText(0.85),'0.85');assert.equal(h.api.discountDisplay({discount:''}),'-');
  });
  for(const staleKind of ['failure','success']) await run('customer-detail-older-'+staleKind,async h=>{
    const old=deferred(),latest=deferred(); let calls=0;h.hooks.api=()=>++calls===1?old.promise:latest.promise;
    const a=button(h,'客户甲'),b=button(h,'客户乙');h.api.bindCustomerResultEvents(h.app);
    const first=a.onclick(),second=b.onclick();latest.resolve({customers:[{id:11,name:'客户乙',orderCount:2}]});await second;
    const renders=h.effects.renders;
    if(staleKind==='failure')old.reject(new Error('OLD_CUSTOMER_FAILURE'));else old.resolve({customers:[{id:10,name:'客户甲'}]});
    await first;assert.equal(h.state.selectedCustomerDetail,'客户乙');assert.equal(h.api.currentErrorText(),'');assert.equal(h.effects.renders,renders);
  });
  await run('customer-detail-current-failure-control',async h=>{
    h.hooks.api=async()=>{throw new Error('CURRENT_CUSTOMER_FAILURE');};const a=button(h,'客户甲');h.api.bindCustomerResultEvents(h.app);
    await a.onclick();assert.equal(h.api.currentErrorText(),'CURRENT_CUSTOMER_FAILURE');
  });
  for(const staleKind of ['failure','success']) await run('customer-detail-after-close-'+staleKind,async h=>{
    h.state.view='customers';const old=deferred();h.hooks.api=()=>old.promise;
    const a=button(h,'客户甲');h.api.bindCustomerResultEvents(h.app);const first=a.onclick();
    h.api.clearSelectedCustomerDetail();const renders=h.effects.renders;
    if(staleKind==='failure')old.reject(new Error('CLOSED_CUSTOMER_FAILURE'));else old.resolve({customers:[{id:10,name:'客户甲'}]});
    await first;assert.equal(h.state.selectedCustomerDetail,'');assert.equal(h.api.currentErrorText(),'');assert.equal(h.effects.renders,renders);
  });
  for(const staleKind of ['failure','success']) await run('customer-detail-after-navigation-'+staleKind,async h=>{
    h.state.view='customers';const old=deferred();h.hooks.api=()=>old.promise;
    const a=button(h,'客户甲');h.api.bindCustomerResultEvents(h.app);const first=a.onclick();
    h.state.view='me';const renders=h.effects.renders;
    if(staleKind==='failure')old.reject(new Error('OLD_CUSTOMER_PAGE_FAILURE'));else old.resolve({customers:[{id:10,name:'客户甲',orderCount:99}]});
    await first;assert.equal(h.state.selectedCustomerRecord,null);assert.equal(h.api.currentErrorText(),'');assert.equal(h.effects.renders,renders);
  });
  for(const staleKind of ['failure','success']) await run('delete-detail-older-'+staleKind,async h=>{
    h.state.orders=[order('A'),order('B')];const old=deferred(),latest=deferred();let calls=0;
    h.hooks.api=()=>++calls===1?old.promise:latest.promise;
    const first=h.api.confirmDeleteOrder('A'),second=h.api.confirmDeleteOrder('B');latest.resolve({order:order('B')});await second;
    const renders=h.effects.renders;if(staleKind==='failure')old.reject(new Error('OLD_DELETE_FAILURE'));else old.resolve({order:order('A')});
    await first;assert(h.state.confirm.message.includes('B'));assert.equal(h.api.currentErrorText(),'');assert.equal(h.effects.renders,renders);
  });
  await run('delete-detail-current-failure-control',async h=>{
    h.state.orders=[order('A')];h.hooks.api=async()=>{throw new Error('CURRENT_DELETE_FAILURE');};await h.api.confirmDeleteOrder('A');
    assert.equal(h.api.currentErrorText(),'CURRENT_DELETE_FAILURE');assert.equal(h.state.confirm,null);
  });
  for (const staleKind of ['failure','success']) await run('delete-detail-cannot-replace-new-buy-again-'+staleKind,async h=>{
    h.state.orders=[order('A'),order('B')];const old=deferred();h.hooks.api=()=>old.promise;
    const first=h.api.confirmDeleteOrder('A');h.api.confirmBuyAgain('B');const newer=h.state.confirm;
    if(staleKind==='failure')old.reject(new Error('OLD_DELETE_FAILURE'));else old.resolve({order:order('A')});
    await first;assert.equal(h.state.confirm,newer);assert(newer.message.includes('B'));assert.equal(newer.danger,undefined);
    assert.equal(h.api.currentErrorText(),'');
  });
  for(const stage of ['refreshCatalog','verifyCustomer','fetchGoods']) for(const staleKind of ['failure','success']) await run('quote-after-shell-navigation-'+stage+'-'+staleKind,async h=>{
    const old=deferred();let reached=false;h.hooks[stage]=()=>{reached=true;return old.promise;};
    const first=h.api.showOrderSubmissionConfirmation();for(let n=0;n<15&&!reached;n++)await Promise.resolve();assert(reached);
    const nav=h.dom.document.createElement('button');nav.dataset.workspaceView='me';h.app.append(nav);h.api.bindShellEvents();await nav.onclick();
    assert.equal(h.state.view,'me');
    if(staleKind==='failure')old.reject(new Error('OLD_QUOTE_FAILURE'));else old.resolve(stage==='verifyCustomer'?{id:10,name:'客户甲'}:true);
    await first;assert.equal(h.state.confirm,null);assert.equal(h.state.loading,false);assert.equal(h.api.currentErrorText(),'');
    assert.equal(h.api.pendingSubmission,null);assert.equal(h.state.cart[0].quantity,2);
  });
  await run('quote-cannot-replace-a-new-confirmation',async h=>{
    const old=deferred();h.hooks.verifyCustomer=()=>old.promise;const first=h.api.showOrderSubmissionConfirmation();
    await Promise.resolve();await Promise.resolve();h.api.showConfirm({title:'新的确认',message:'keep current'});const current=h.state.confirm;
    old.resolve({id:10,name:'客户甲'});await first;assert.equal(h.state.confirm,current);assert.equal(h.state.loading,false);
  });
  for(const staleKind of ['failure','success']) await run('delete-confirmation-after-navigation-'+staleKind,async h=>{
    h.state.view='orders';h.state.orders=[order('A')];const old=deferred();h.hooks.api=()=>old.promise;
    const first=h.api.confirmDeleteOrder('A');h.state.view='me';const renders=h.effects.renders;
    if(staleKind==='failure')old.reject(new Error('OLD_DELETE_PAGE_FAILURE'));else old.resolve({order:order('A')});
    await first;assert.equal(h.state.confirm,null);assert.equal(h.api.currentErrorText(),'');assert.equal(h.effects.renders,renders);
  });
  await run('share-failure-after-identity-reset-does-not-open-old-preview',async h=>{
    const old=deferred();h.hooks.share=()=>old.promise;h.state.view='orders';h.state.orderDetail=order('A');
    const first=h.api.shareOrderImage();h.api.resetIdentityState();h.state.message='新会话提示';const renders=h.effects.renders;
    old.reject(new Error('OLD_NATIVE_SHARE_FAILURE'));await first;
    assert.equal(h.effects.shares.length,1,'No text-share retry may start for the old identity');
    assert.equal(h.state.sharePreview,null);assert.equal(h.effects.objectUrls.length,0);assert.equal(h.state.message,'新会话提示');assert.equal(h.effects.renders,renders);
  });
  await run('old-share-completion-does-not-clear-new-share-busy',async h=>{
    const old=deferred(),latest=deferred();let calls=0;h.hooks.share=()=>++calls===1?old.promise:latest.promise;
    h.state.view='orders';h.state.orderDetail=order('A');const first=h.api.shareOrderImage();
    h.api.resetIdentityState();h.state.view='orders';h.state.orderDetail=order('B');const second=h.api.shareOrderImage();
    assert.equal(h.state.orderShareLoading,true);const renders=h.effects.renders;old.resolve();await first;
    assert.equal(h.state.orderShareLoading,true);assert.equal(h.effects.renders,renders);
    latest.resolve();await second;assert.equal(h.state.orderShareLoading,false);
  });
  await run('share-failure-after-detail-change-keeps-current-order',async h=>{
    const old=deferred();h.hooks.share=()=>old.promise;h.state.view='orders';h.state.orderDetail=order('A');
    const first=h.api.shareOrderImage();h.state.orderDetail=order('B');h.state.message='当前订单 B';old.reject(new Error('OLD_DETAIL_SHARE_FAILURE'));await first;
    assert.equal(h.effects.shares.length,1);assert.equal(h.state.sharePreview,null);assert.equal(h.state.message,'当前订单 B');assert.equal(h.state.orderShareLoading,false);
  });
  await run('current-share-failure-opens-preview-control',async h=>{
    h.hooks.share=async()=>{throw new Error('CURRENT_SHARE_FAILURE');};h.state.view='orders';h.state.orderDetail=order('A');await h.api.shareOrderImage();
    assert.equal(h.effects.shares.length,2);assert(h.state.sharePreview?.summary.includes('A'));assert.equal(h.effects.objectUrls.length,1);assert.equal(h.state.orderShareLoading,false);
  });
  await run('share-cancel-control',async h=>{
    h.hooks.share=async()=>{throw Object.assign(new Error('Canceled'),{name:'AbortError'});};h.state.orderDetail=order('A');await h.api.shareOrderImage();
    assert.equal(h.effects.shares.length,1);assert.equal(h.state.sharePreview,null);assert.equal(h.state.orderShareLoading,false);assert.equal(h.api.currentErrorText(),'');
  });
  for(const reset of [false,true]) await run('copy-result-keeps-current-preview-'+(reset?'identity-reset':'replacement'),async h=>{
    const old=deferred();h.hooks.copy=()=>old.promise;h.state.sharePreview={summary:'old order A'};
    const first=h.api.copyShareText();if(reset)h.api.resetIdentityState();else h.state.sharePreview={summary:'current order B'};
    h.state.message='当前页面提示';old.resolve(true);await first;assert.equal(h.state.message,'当前页面提示');
  });
  await run('copy-current-result-control',async h=>{
    h.state.sharePreview={summary:'current order A'};await h.api.copyShareText();assert(h.state.message.includes('复制'));
  });
})(),30000).catch(error=>{report.harnessError=error?.stack || String(error);process.exitCode=1;}).finally(()=>{
  report.productionAfter=sha(productionPath);report.sourceFrozen=report.productionAfter===report.productionBefore;
  report.passed=report.cases.filter(row=>row.passed).length;report.failed=report.cases.length-report.passed;
  if(!report.sourceFrozen||report.failed)process.exitCode=1;
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({output,passed:report.passed,failed:report.failed,sourceFrozen:report.sourceFrozen,sourceSha256:report.sourceSha256}));
});
