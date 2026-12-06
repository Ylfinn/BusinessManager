const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
// Browser plugin not available. Reuse the repository's real Electron/Playwright
// harness to exercise the renderer, preload, IPC and isolated SQLite together.
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
let app,page,f;
const closedResponse=process.argv.includes('--closed-response');
const delayedReplacement=process.argv.includes('--delayed-replacement');

async function testClosedPricingResponses(first,second,errors) {
  const checks=[];
  async function stage(expected) {
    const deadline=Date.now()+15000;
    while(Date.now()<deadline) {
      if(await app.evaluate((_electron,value)=>globalThis.__pricingResponseGate?.stage===value,expected))return;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw new Error('Timed out waiting for pricing response stage '+expected);
  }
  async function price(no,reason) {
    await page.evaluate(value=>openOrderPricingDialog({orderNo:value}),no);
    await page.locator('[data-pricing="order-kind"]').selectOption('amount');
    await page.locator('[data-pricing="order-value"]').fill('1000');
    await preview(reason);
  }
  async function preview(reason) {
    await page.locator('[data-pricing="preview"]').click();
    await page.locator('[data-pricing="confirm"]:enabled').waitFor();
    await page.locator('[data-pricing="reason"]').fill(reason);
    await page.locator('[data-pricing="confirm"]').check();
  }
  async function arm(mode,action='desktop-order-pricing-save') {
    await app.evaluate((_electron,value)=>{globalThis.__pricingResponseGate={...value,stage:'armed'};},{mode,action});
    await page.evaluate(()=>{
      window.__pricingResponseSettled=false;
      const original=state.modal.onSave;
      state.modal.onSave=async value=>{try{return await original(value);}finally{window.__pricingResponseSettled=true;}};
    });
  }
  async function release() {
    await app.evaluate(()=>globalThis.__pricingResponseGate.release());
    await page.waitForFunction(()=>window.__pricingResponseSettled);
  }
  async function login(username,password) {
    await page.evaluate(async()=>{closeModal();await switchDesktopAccount();});
    await page.locator('#loginUsername').fill(username);await page.locator('#loginPassword').fill(password);
    await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  }
  await price(first.orderNo,'First order commits before its response');
  await arm('mutation-lost');await page.locator('#modalSave').click();await stage('committed');
  const committedRevision=await app.evaluate(()=>globalThis.__pricingResponseGate.revision);
  await page.locator('#modalCancel').click();
  await price(second.orderNo,'Second order remains open');
  await release();
  assert.equal(await page.evaluate(()=>state.data.__revision),committedRevision,'a same-session committed receipt must reconcile the revision even after its modal closes');
  assert.equal(await page.locator('[data-pricing="reason"]').inputValue(),'Second order remains open','the old receipt must not close or replace the new editor');
  await preview('Second order remains open');
  await page.locator('#modalSave').click();await page.locator('.order-pricing-panel').waitFor({state:'hidden'});
  await page.locator('#appDialogOk').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});
  assert.equal(f.readTable('order_pricing_history').length,2);
  assert.equal(f.readTable('sales_order').find(row=>row.order_no===first.orderNo).order_amount,9900000);
  assert.equal(f.readTable('sales_order').find(row=>row.order_no===second.orderNo).order_amount,4900000);
  checks.push({case:'closed-modal-same-session-receipt',pass:true});

  // Observe only mutation application after the new context is already active.
  // The held receipt was authorized/read before that context switch.
  await page.evaluate(()=>{
    const original=applyDatabaseMutationResult;
    window.__pricingResponseApplications=[];
    applyDatabaseMutationResult=result=>{window.__pricingResponseApplications.push({revision:result?.revision,userId:state.currentUser?.id,generation:state.data.settings?.ledgerGeneration});return original(result);};
  });
  for(const context of ['account','same-account','generation']) {
    await price(first.orderNo,'Late receipt after '+context+' change');
    await arm('receipt-delay');await page.locator('#modalSave').click();await stage('receipt-ready');
    let priorGeneration;
    if(context==='account')await login('cashier','Cashier-test-123');
    else if(context==='same-account')await login('admin','admin123');
    else {
      priorGeneration=await page.evaluate(delay=>{
        if(delay) {
          const original=requestAnimationFrame;
          window.__pricingReplacementFrameDelay={delayMs:200,fired:false};
          window.requestAnimationFrame=callback=>{
            if(document.querySelector('#modalTitle')?.textContent==='Replacement ledger editor') {
              window.requestAnimationFrame=original;
              return original(time=>{
                const title=document.querySelector('#modalTitle'),probe=window.__pricingReplacementFrameDelay;
                probe.fired=true;probe.visibilityBefore=getComputedStyle(title).visibility;
                const started=performance.now();
                setTimeout(()=>{probe.elapsedMs=performance.now()-started;callback(time);},200);
              });
            }
            return original(callback);
          };
        }
        const value=state.data.settings.ledgerGeneration;
        closeModal();state.data.settings.ledgerGeneration=value+'-changed';
        openModal('Replacement ledger editor',[],{});
        window.__pricingReplacementModalOwner=state.modal;
        return value;
      },delayedReplacement);
      // innerText is empty while the real motion-layer-pending guard hides the title.
      // Establish the new editor before releasing the authorized old receipt.
      await page.locator('#modalTitle').waitFor({state:'visible'});
      assert.equal(await page.locator('#modalTitle').innerText(),'Replacement ledger editor');
    }
    await page.evaluate(()=>{window.__pricingResponseApplications=[];});
    await release();
    assert.deepEqual(await page.evaluate(()=>window.__pricingResponseApplications),[],'an old pricing receipt must not apply to a changed '+context);
    if(context==='account' || context==='same-account') {
      assert.equal(await page.evaluate(()=>state.currentUser.username),context==='account'?'cashier':'admin');
      if(context==='account')await login('admin','admin123');
    } else {
      assert.equal(await page.evaluate(()=>state.modal===window.__pricingReplacementModalOwner),true,'the old receipt must preserve the new editor owner');
      assert.equal(await page.locator('#modalTitle').isVisible(),true,'the new editor must remain visible after the old receipt');
      assert.equal(await page.locator('#modalTitle').innerText(),'Replacement ledger editor');
      if(delayedReplacement) {
        const probe=await page.evaluate(()=>window.__pricingReplacementFrameDelay);
        assert.equal(probe.fired,true);assert.equal(probe.delayMs,200);assert.equal(probe.visibilityBefore,'hidden');
        checks.push({case:'replacement-editor-delayed-first-frame',pass:true,...probe});
      }
      await page.evaluate(async value=>{closeModal();state.data.settings.ledgerGeneration=value;await load({full:false});},priorGeneration);
    }
    checks.push({case:'late-receipt-after-'+context+'-change',pass:true});
  }
  assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(f.root,'pricing-closed-response-results.json'),JSON.stringify(checks,null,2));
  console.log('ORDER_PRICING_CLOSED_RESPONSE_PASS',f.root);
}

(async()=>{
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',completeOnboarding:true});
  const {store}=f, actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const staffRole=await action('desktop-role-save',{name:'Order cashier',code:'price_cashier',scope:'全部',permissions:['orderMoney','createOrder']});
  await action('desktop-user-save',{username:'cashier',nickname:'Cashier',password:'Cashier-test-123',roleId:staffRole.id,status:'启用'});
  const category=await action('desktop-goods-category-save',{name:'Bulk goods'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const a=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'30000',stock:100,customerCommissionRate:0});
  const b=await action('desktop-goods-save',{categoryId:category.id,size:'10',color:'NATURE',originalPrice:'20000',stock:100,customerCommissionRate:0});
  const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Buyer',items:[{goodsId:a.id,quantity:2},{goodsId:b.id,quantity:2}]})).order;
  const otherOrder=closedResponse?(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Buyer',items:[{goodsId:a.id,quantity:1},{goodsId:b.id,quantity:1}]})).order:null;
  const release=path.join(f.root,'ui-release.json');fs.writeFileSync(release,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const project=path.resolve(__dirname,'..');
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:project,args:['--disable-gpu',path.join(__dirname,closedResponse?'fixtures/order-pricing-closed-response-entry.cjs':process.argv.includes('--lost-response')?'fixtures/order-pricing-loss-entry.cjs':'fix23-electron-entry.cjs')],
    env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',
      BUSINESS_MANAGER_V2_RUNTIME_TEST:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:release}});
  page=await app.firstWindow();page.setDefaultTimeout(15000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  if(closedResponse)return testClosedPricingResponses(order,otherOrder,errors);
  await page.evaluate(async no=>openOrderPricingDialog({orderNo:no}),order.orderNo);
  const row=page.locator(`[data-pricing-goods="${a.id}"]`);
  await row.locator('select').selectOption('unit-price');await row.locator('[data-pricing="line-value"]').fill('25000');
  await page.locator('[data-pricing="order-kind"]').selectOption('amount');await page.locator('[data-pricing="order-value"]').fill('9000');
  await page.locator('[data-pricing="preview"]').click();await page.locator('[data-pricing="confirm"]:enabled').waitFor();
  await page.locator('.pricing-breakdown > summary').click();
  assert.match(await page.locator('[data-pricing="result"]').innerText(),/81,000/);
  assert.match(await page.locator('[data-pricing="result"]').innerText(),/45,000/);
  const native=await page.evaluate(async no=>nativeDesktopAPI.queryDatabaseDetail({module:'orderPricingPreview',businessNo:no,
    pricing:{order:{kind:'amount',value:'9000'}}}),order.orderNo);
  assert.equal(native.row.orderDiscountAmount,'9000.00','new money fields must use the decimal IPC envelope');
  await page.locator('[data-pricing="confirm"]').check();
  await page.locator('[data-pricing="order-value"]').fill('8000');
  assert(await page.locator('[data-pricing="confirm"]').isDisabled(),'changing instructions invalidates a checked confirmation immediately');
  await page.locator('[data-pricing="order-value"]').fill('9000');
  await page.locator('[data-pricing="preview"]').click();await page.locator('[data-pricing="confirm"]:enabled').waitFor();
  await page.locator('[data-pricing="reason"]').fill('Large purchase agreed price');await page.locator('[data-pricing="confirm"]').check();
  const panelWidth=await page.locator('.order-pricing-panel').evaluate(node=>node.getBoundingClientRect().width);
  const bodyWidth=await page.locator('#modalBody').evaluate(node=>node.getBoundingClientRect().width);
  assert(panelWidth>bodyWidth*0.85,'pricing panel must use the modal width instead of one grid column');
  await page.locator('#modalBody').evaluate(node=>{node.scrollTop=0;});
  await page.screenshot({path:path.join(f.root,'pricing-preview.png')});
  await page.locator('#modalSave').click();await page.locator('.order-pricing-panel').waitFor({state:'hidden'});
  await page.getByRole('button',{name:'知道了',exact:true}).click();
  await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});
  const stored=f.readTable('sales_order').find(row=>row.order_no===order.orderNo);assert.equal(stored.order_amount,8100000);
  assert.equal(f.readTable('order_payment').length,0);assert.equal(f.readTable('finance_transaction').length,0);
  assert.equal(f.readTable('order_pricing_history').length,1);
  await page.getByRole('button',{name:'明细',exact:true}).click();
  await page.locator('.order-pricing-evidence').waitFor({state:'visible'});
  assert.match(await page.locator('.order-pricing-evidence').innerText(),/81,000/);
  await page.getByRole('button',{name:'优惠历史',exact:true}).click();await page.getByText('Large purchase agreed price',{exact:true}).waitFor();
  await page.evaluate(()=>closeModal());
  await page.evaluate(()=>openOrderEditor(moduleById('createOrder')));
  await page.locator('#modalBody input[data-key="customer"]:visible').fill('Buyer');
  await page.getByRole('option').filter({hasText:'Buyer'}).click();
  await page.locator('.order-goods-cascader .category-cascader-trigger').click();
  await page.locator('.category-cascader-option').filter({hasText:'Bulk goods'}).click();
  await page.locator('select[data-role="size"]').selectOption('8');await page.locator('select[data-role="color"]').selectOption('NATURE');
  await page.waitForFunction(()=>document.querySelector('input[data-role="price"]')?.value==='30000');
  await page.locator('.line-editor input[data-role="quantity"]').fill('2');
  await page.locator('.order-pricing-panel summary').click();
  await page.locator('[data-pricing="order-kind"]').selectOption('amount');await page.locator('[data-pricing="order-value"]').fill('10000');
  await page.locator('[data-pricing="preview"]').click();await page.locator('[data-pricing="confirm"]:enabled').waitFor();
  await page.locator('[data-pricing="reason"]').fill('New order negotiated discount');await page.locator('[data-pricing="confirm"]').check();
  await page.locator('#modalSave').click();
  await page.locator('#appDialogOk').click();
  await page.locator('.order-pricing-panel').waitFor({state:'hidden'});
  assert.equal(f.readTable('sales_order').length,2);
  assert.equal(f.readTable('order_pricing_history').length,2);
  assert.equal(f.readTable('sales_order').find(row=>row.order_no!==order.orderNo).order_amount,5000000);
  const newOrderNo=f.readTable('sales_order').find(row=>row.order_no!==order.orderNo).order_no;
  const concurrent=await page.evaluate(async no=>{
    const current=await desktopAPI.getAppState(),p=(await desktopAPI.queryDatabaseDetail({module:'orderPricingPreview',businessNo:no,pricing:{reset:true}})).row;
    const meta={baseRevision:current.__revision};
    return (await Promise.allSettled([
      desktopAPI.mutateDatabase({action:'desktop-order-pricing-save',meta,payload:{orderNo:no,pricing:{reset:true},reason:'Price and payment race',operationId:crypto.randomUUID(),previewFingerprint:p.previewFingerprint,expectedDatabaseRevision:p.databaseRevision}}),
      desktopAPI.mutateDatabase({action:'order-payment',meta,payload:{orderNo:no,cashAmount:'50000',collection:true}})
    ])).map(result=>({status:result.status,message:result.reason?.message}));
  },newOrderNo);
  assert.equal(concurrent.filter(result=>result.status==='fulfilled').length,1,'same-revision IPC price and collection may not both commit');
  const denied=await page.evaluate(async no=>{
    await desktopAPI.logout();await desktopAPI.login({username:'cashier',password:'Cashier-test-123'});
    const snapshot=await desktopAPI.getAppState();
    try {await desktopAPI.mutateDatabase({action:'desktop-order-pricing-save',meta:{baseRevision:snapshot.__revision},payload:{orderNo:no,actorId:1,actor:'admin',pricing:{reset:true},reason:'Forged admin'}});return '';}
    catch(error){return error.message;}
  },order.orderNo);
  assert.match(denied,/管理员/,'main process replaces forged actor fields with the signed-in cashier');
  assert.deepEqual(errors,[]);
  console.log('ORDER_PRICING_UI_PASS',f.root);
})().catch(async error=>{console.error(error.stack);if(page&&f){console.error((await page.locator('body').innerText()).slice(-6500));await page.screenshot({path:path.join(f.root,'pricing-failure.png')}).catch(()=>{});}process.exitCode=1;}).finally(async()=>{await app?.close();});
