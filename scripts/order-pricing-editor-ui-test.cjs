'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
const {captureSource}=require('./release-source-snapshot');
const repository=path.resolve(__dirname,'..');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-pricing-editor-ui-'));
const reportArgument=process.argv.find(value=>value.startsWith('--report='));
const reportPath=reportArgument ? path.resolve(reportArgument.slice(9)) : path.join(root,'result.json');
if(fs.existsSync(reportPath)) throw new Error('Use a new report file; preserve previous evidence.');
fs.mkdirSync(path.dirname(reportPath),{recursive:true});
const evidenceDirectory=path.dirname(reportPath), file=path.join(root,'business-manager.sqlite');
const report={kind:'pricing-editor-and-collection-layout',root,startedAt:new Date().toISOString(),
  browser:'Browser plugin not available; existing Electron/Playwright workflow',sourceBefore:captureSource(repository),checks:[],errors:[],console:[],screenshots:[]};
let pool,application,page;
const save=()=>fs.writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n');
async function check(name,run) {const detail=await run();report.checks.push({name,passed:true,...(detail || {})});save();}
async function screenshot(name) {const target=path.join(evidenceDirectory,name+'.png');await page.screenshot({path:target});report.screenshots.push(target);}
function businessSnapshot() {
  const db=new DatabaseSync(file,{readOnly:true});
  try {return Object.fromEntries(['goods','sales_order','sales_order_item','order_payment','stock_history','business_no_counter','order_pricing_history','finance_transaction']
    .map(table=>[table,JSON.parse(JSON.stringify(db.prepare('SELECT * FROM '+table).all()))]));}
  finally {db.close();}
}
async function geometry(selectors) {
  return page.evaluate(selectors=>Object.fromEntries(Object.entries(selectors).map(([key,selector])=>{
    const node=document.querySelector(selector);if(!node)return [key,null];
    const r=node.getBoundingClientRect(),s=getComputedStyle(node);
    return [key,{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,
      display:s.display,overflowX:s.overflowX,overflowY:s.overflowY}];
  })),selectors);
}
async function waitForVisualIdle() {
  await page.evaluate(async()=>{
    await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const active=document.getAnimations().filter(animation=>{
      const timing=animation.effect?.getComputedTiming() || {};
      return animation.playState==='running' && Number.isFinite(timing.endTime) && timing.endTime<=10000;
    });
    await Promise.allSettled(active.map(animation=>animation.finished));
  });
}
async function selectKind(slot,label) {
  await page.locator(slot+' .smart-select-trigger').click();
  await page.locator('.smart-select-panel:not(.hidden) .smart-select-option').filter({hasText:label}).click();
}
async function preview() {
  await page.locator('[data-pricing="preview"]').click();
  await page.locator('[data-pricing="confirm"]:enabled').waitFor();
}
async function gateReady() {
  const deadline=Date.now()+15000;
  while(Date.now()<deadline) {
    if(await application.evaluate(()=>globalThis.__pricingReadGate?.stage==='ready'))return;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error('The held real pricing response did not arrive.');
}
const armGate=()=>application.evaluate(()=>{globalThis.__pricingReadGate={stage:'armed'};});
const releaseGate=()=>application.evaluate(()=>globalThis.__pricingReadGate.release());
async function toolbarLayout() {
  const boxes=await geometry({stats:'#stats',toolbar:'.order-money-tools',search:'.order-money-search',apply:'.order-money-search-apply',reset:'.order-money-search-reset',add:'.order-money-add',summary:'.money-report-summaries'});
  for(const name of ['search','apply','reset','add']) {
    assert(boxes[name].left>=boxes.toolbar.left-1 && boxes[name].right<=boxes.toolbar.right+1,name+' must stay inside the toolbar');
    assert(boxes[name].height>=30,name+' must remain usable');
  }
  assert(boxes.add.right>=boxes.toolbar.right-1,'commands must end at the right edge of the toolbar');
  for(const [a,b] of [['search','apply'],['apply','reset'],['reset','add']]) {
    const sameRow=Math.abs(boxes[a].top-boxes[b].top)<1;
    assert(!sameRow || boxes[a].right<=boxes[b].left+1,a+' and '+b+' may not overlap');
  }
  if(boxes.summary) {
    assert(boxes.summary.left>=boxes.stats.left-1 && boxes.summary.right<=boxes.stats.right+1,'cards must remain inside the page');
    const sameRow=boxes.toolbar.top<boxes.summary.bottom-1 && boxes.toolbar.bottom>boxes.summary.top+1;
    if(sameRow) assert(boxes.summary.right<=boxes.toolbar.left-12,'cards and commands must have a clear gap');
    else assert(boxes.toolbar.top>=boxes.summary.bottom-1,'a narrow window must place commands after the cards');
  }
  return {boxes};
}
(async()=>{try{
  Object.assign(process.env,{BUSINESS_MANAGER_NEW_LEDGER_V2:'1',BUSINESS_MANAGER_USER_DATA:root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',
    BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0',BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE:'0'});
  const preparation=require('./fixtures/scale-native-ledger.cjs');
  pool=preparation.newPool(root);await pool.start();
  const {call,action,commission}=preparation.calls(pool), runtime=await call('queryRuntimeState');
  const hash=require('../src/shared/mobile-order').hashPassword;
  await call('setupInitialAdminSecurityInDatabase',[{user:{...runtime.users[0],username:'scale-admin',password:hash('UiFixture123!'),mustChangePassword:false},
    settings:{...runtime.settings,initialAdminSetupRequired:false},securityQuestion:'Isolated UI test?',securityAnswerHash:hash('fixture-answer'),recoveryCodeHash:hash('fixture-recovery'),
    audit:{actor:'scale-admin',action:'initial-admin-setup',entityType:'users',entityId:1,summary:'Isolated pricing UI test'}}]);
  await action('desktop-onboarding-start',{mode:'new'});
  for(const [code,value] of [['currency_code','NGN'],['company_name','UI Test Company']])await action('desktop-system-record-save',{...runtime.configs.find(row=>row.code===code),entity:'configs',value});
  const preset=await commission('desktop-commission-preset-apply',{mode:'disabled'});
  await commission('desktop-commission-setup-confirm',{versionId:preset.versionId,confirmed:true});
  await action('desktop-onboarding-progress',{stepId:'company',status:'completed'});
  await action('desktop-onboarding-complete',{teachingSkipped:true});
  const category=await action('desktop-goods-category-save',{name:'raw stw'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'20',color:'NATURE',originalPrice:'10000',stock:100,customerCommissionRate:0});
  await pool.close();pool=null;
  const appRoot=path.join(root,'app');fs.mkdirSync(appRoot);
  const pkg=require('../package.json');fs.writeFileSync(path.join(appRoot,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,main:'bootstrap.cjs'}));
  for(const name of ['src','vendor','database','build'])fs.symlinkSync(path.join(repository,name),path.join(appRoot,name),'junction');
  // Hold an already authorized response only when a test explicitly arms it.
  // The real renderer, money envelope, IPC handler and native writer still run.
  fs.writeFileSync(path.join(appRoot,'bootstrap.cjs'),[
    "const {ipcMain}=require('electron');",
    "const register=ipcMain.handle.bind(ipcMain);",
    "ipcMain.handle=(channel,handler)=>register(channel,channel==='db:query-detail'?async(event,options)=>{",
    " const result=await handler(event,options);const gate=globalThis.__pricingReadGate;",
    " if(options?.module==='orderPricingPreview'&&gate?.stage==='armed'){gate.stage='ready';await new Promise(resolve=>{gate.release=resolve;});}",
    " return result;}:handler);",
    'require('+JSON.stringify(path.join(repository,'src/main.js'))+');'
  ].join('\n'));
  const release=path.join(root,'release.json');
  fs.writeFileSync(release,JSON.stringify({cloud:{required:false,apiBaseUrl:'',dashboardEnabled:false},updates:{enabled:false}}));
  const env={...process.env,BUSINESS_MANAGER_RELEASE_CONFIG:release,BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',APPDATA:path.join(root,'roaming'),LOCALAPPDATA:path.join(root,'local')};
  delete env.ELECTRON_RUN_AS_NODE;
  application=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:repository,
    args:['--disable-gpu','--user-data-dir='+path.join(root,'chrome'),appRoot],env,timeout:30000});
  page=await application.firstWindow();page.setDefaultTimeout(15000);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',message=>{if(['error','warning'].includes(message.type()))report.console.push({type:message.type(),text:message.text()});});
  await page.setViewportSize({width:1902,height:1104});
  await page.locator('#loginUsername').fill('scale-admin');await page.locator('#loginPassword').fill('UiFixture123!');
  await page.locator('#loginForm button[type="submit"]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  await page.evaluate(()=>setActive('orderMoney'));await page.locator('.order-money-add').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('.page')?.getAttribute('aria-busy')!=='true');
  await check('empty-collection-page-has-no-blank-summary',async()=>{
    assert.equal(await page.title(),'UI Test Company');
    assert(page.url().endsWith('/src/renderer/index.html'));
    assert.match(await page.locator('#tableBody').innerText(),/暂无数据/);
    assert.equal(await page.locator('#stats > .money-report-summaries').count(),0);
    const result=await toolbarLayout();await screenshot('after-empty-toolbar');return result;
  });
  await page.locator('.order-money-add').click();await page.locator('.order-pricing-panel').waitFor({state:'attached'});
  assert.equal(await page.locator('.order-pricing-panel').evaluate(node=>node.open),false,'new orders with no pricing changes keep 本单优惠 collapsed');
  await page.locator('.order-pricing-panel > summary').waitFor({state:'visible'});
  const defaultOrderLayout=await geometry({body:'#modalBody',editor:'.line-editor',panel:'.order-pricing-panel',summary:'.order-pricing-panel > summary'});
  assert(defaultOrderLayout.editor.height>=280,'the closed pricing panel must not compress the product editor');
  assert(defaultOrderLayout.panel.top>=defaultOrderLayout.editor.bottom-1,'pricing must sit below the full product editor');
  await screenshot('new-order-pricing-collapsed');
  await page.locator('.order-goods-cascader .category-cascader-trigger').click();
  await page.locator('.category-cascader-option').filter({hasText:'raw stw'}).click();
  await page.locator('select[data-role="size"]').selectOption('20');await page.locator('select[data-role="color"]').selectOption('NATURE');
  await page.waitForFunction(()=>document.querySelector('input[data-role="price"]')?.value==='10000');
  await page.locator('.line-editor input[data-role="quantity"]').fill('1');
  await page.locator('.order-pricing-panel > summary').click();
  const lineSlot='[data-pricing-goods="'+goods.id+'"] .pricing-kind-cell';
  const lineValue=page.locator('[data-pricing="line-value"]');
  const initialBusiness=businessSnapshot();
  await check('expanded-pricing-keeps-goods-readable-and-uses-shared-dropdowns',async()=>{
    const boxes=await geometry({body:'#modalBody',editor:'.line-editor',panel:'.order-pricing-panel'});
    assert(boxes.editor.height>=170,'expanding pricing must not compress goods into a thin strip');
    assert.equal(boxes.body.overflowY,'auto','all preview and confirmation content must be scrollable');
    assert(await lineValue.isDisabled());
    assert(await page.locator('[data-pricing="order-value"]').isDisabled());
    assert.equal(await page.locator('.pricing-approval').isVisible(),false);
    await page.locator(lineSlot+' .smart-select-trigger').click();
    assert.equal(await page.locator('.smart-select-panel:not(.hidden)').count(),1);
    await screenshot('after-goods-discount-dropdown');
    await page.locator('.smart-select-panel:not(.hidden) .smart-select-option').filter({hasText:'直接设置单价'}).click();
    assert.equal(await lineValue.isDisabled(),false);
    const style=await page.locator(lineSlot+' select').evaluate(node=>({opacity:getComputedStyle(node).opacity,hidden:node.getAttribute('aria-hidden')}));
    assert.equal(style.opacity,'0');assert.equal(style.hidden,'true');
    await lineValue.fill('5000');await screenshot('after-pricing-inputs');return {boxes};
  });
  await check('configured-discount-requires-preview-before-order-save',async()=>{
    await page.locator('#modalSave').click();
    await page.waitForFunction(()=>document.body.innerText.includes('优惠已设置，请先预览')
      || document.querySelector('#appDialogTitle')?.innerText==='确认创建订单');
    assert.match(await page.locator('body').innerText(),/优惠已设置，请先预览/,'a chosen discount must not silently fall back to the catalog price');
    assert.deepEqual(businessSnapshot(),initialBusiness);
    if(await page.locator('#appDialogBackdrop').isVisible())await page.locator('#appDialogOk').click();
    assert(await page.locator('[data-pricing="confirm"]').isDisabled());
  });
  await check('preview-shows-final-amount-and-confirmation-without-extra-scrolling',async()=>{
    await preview();
    assert.match(await page.locator('[data-pricing-total="orderAmount"]').innerText(),/5,000/);
    const boxes=await geometry({body:'#modalBody',review:'.pricing-review',editor:'.line-editor'});
    assert(boxes.review.top>=boxes.body.top-1 && boxes.review.bottom<=boxes.body.bottom+1,'clicking preview must reveal the complete review and confirmation block');
    assert(boxes.editor.height>=170);
    assert(await page.locator('[data-pricing="reason"]').isVisible());
    assert.equal(await page.locator('[data-pricing="preview"]').isDisabled(),false);
    assert.deepEqual(businessSnapshot(),initialBusiness,'preview must not reserve a number or write stock, payment or order rows');
    await screenshot('after-pricing-preview');return {boxes};
  });
  await check('blank-reason-cannot-commit-a-price',async()=>{
    await page.locator('[data-pricing="confirm"]').check();await page.locator('#modalSave').click();
    await page.waitForFunction(()=>document.body.innerText.includes('请填写本次改价原因'));
    assert.equal(businessSnapshot().sales_order.length,0);
    if(await page.locator('#appDialogBackdrop').isVisible())await page.locator('#appDialogOk').click();
    assert(await page.locator('.order-pricing-panel').isVisible());
  });
  await check('amount-and-proportion-controls-explain-and-invalidate-the-current-preview',async()=>{
    await selectKind('[data-pricing-slot="order-kind"]','折后比例（%）');
    assert.equal(await page.locator('[data-pricing="order-value"]').isDisabled(),false);
    assert.equal(await page.locator('[data-pricing="order-unit"]').innerText(),'%');
    await page.locator('[data-pricing="order-value"]').fill('90');
    assert(await page.locator('[data-pricing="confirm"]').isDisabled());
    await preview();assert.match(await page.locator('[data-pricing-total="orderAmount"]').innerText(),/4,500/);
    await selectKind('[data-pricing-slot="order-kind"]','不加整单优惠');
  });
  await check('invalid-input-leaves-an-actionable-error-and-retry',async()=>{
    await lineValue.fill('5001');await page.locator('[data-pricing="preview"]').click();
    await page.locator('.order-pricing-panel[data-preview-state="error"]').waitFor();
    assert.match(await page.locator('[data-pricing="result"]').innerText(),/百元|100/);
    assert.equal(await page.locator('[data-pricing="preview"]').isDisabled(),false);
    assert(await page.locator('[data-pricing="confirm"]').isDisabled());
    assert.deepEqual(businessSnapshot(),initialBusiness);
    await lineValue.fill('5000');
  });
  await check('silent-draft-change-reports-expired-preview-instead-of-staying-busy',async()=>{
    await armGate();await page.locator('[data-pricing="preview"]').click();await gateReady();
    assert(await page.locator('[data-pricing="preview"]').isDisabled());
    await page.locator('.line-editor input[data-role="quantity"]').evaluate(node=>{node.value='2';});
    await releaseGate();await page.locator('.order-pricing-panel[data-preview-state="invalid"]').waitFor();
    assert.match(await page.locator('[data-pricing="result"]').innerText(),/本次预览已失效/);
    assert.equal(await page.locator('[data-pricing="preview"]').isDisabled(),false);
    assert(await page.locator('[data-pricing="confirm"]').isDisabled());
    await page.locator('.line-editor input[data-role="quantity"]').fill('1');
  });
  await check('an-older-preview-cannot-replace-a-newer-confirmation',async()=>{
    await armGate();await page.locator('[data-pricing="preview"]').click();await gateReady();
    await lineValue.fill('4000');assert.equal(await page.locator('[data-pricing="preview"]').isDisabled(),false);
    await preview();await page.locator('[data-pricing="reason"]').fill('Newer agreed price');
    await page.locator('[data-pricing="confirm"]').check();await releaseGate();
    await page.waitForFunction(()=>document.querySelector('[data-pricing="result"]').getAttribute('aria-busy')==='false');
    assert.match(await page.locator('[data-pricing-total="orderAmount"]').innerText(),/4,000/);
    assert(await page.locator('[data-pricing="confirm"]').isChecked());
    assert.equal(await page.locator('[data-pricing="reason"]').inputValue(),'Newer agreed price');
  });
  await check('restore-base-price-clears-discounts-and-still-only-previews',async()=>{
    await page.locator('[data-pricing="reset"]').click();await page.locator('[data-pricing="confirm"]:enabled').waitFor();
    assert.match(await page.locator('[data-pricing-total="orderAmount"]').innerText(),/10,000/);
    assert.equal(await page.locator(lineSlot+' select').inputValue(),'');
    assert.equal(await page.locator('[data-pricing="order-kind"]').inputValue(),'');
    assert(await lineValue.isDisabled());assert(await page.locator('[data-pricing="order-value"]').isDisabled());
    assert.deepEqual(businessSnapshot(),initialBusiness);
  });
  await check('confirmed-discount-uses-the-existing-atomic-order-save',async()=>{
    await selectKind(lineSlot,'直接设置单价');await lineValue.fill('5000');await preview();
    await page.locator('[data-pricing="reason"]').fill('UI regression agreed price');await page.locator('[data-pricing="confirm"]').check();
    await page.locator('#modalSave').click();await page.locator('#appDialogOk').waitFor({state:'visible'});await page.locator('#appDialogOk').click();
    await page.locator('.order-pricing-panel').waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.querySelector('#tableBody')?.innerText.includes('Buyer') && document.querySelector('.page')?.getAttribute('aria-busy')!=='true');
    const after=businessSnapshot();assert.equal(after.sales_order.length,1);
    assert.equal(after.sales_order[0].order_amount,500000);assert.equal(after.goods[0].stock,99);
    assert.equal(after.order_payment.length,0);assert.equal(after.finance_transaction.length,0);
    assert.equal(after.order_pricing_history.length,1);assert.match(after.sales_order[0].order_no,/-00001$/);
  });
  await check('pending-collection-toolbar-aligns-cards-left-and-commands-right',async()=>{
    const result=await toolbarLayout();
    assert(Math.abs(result.boxes.search.top-result.boxes.apply.top)<1);
    assert(Math.abs(result.boxes.search.top-result.boxes.add.top)<1);
    const {summary,search,add}=result.boxes;
    assert(summary.right<search.left,'statistics must be on the left of the search field');
    assert(Math.abs((summary.top+summary.bottom)/2-(search.top+search.bottom)/2)<1,'statistics and commands must share the same vertical center');
    assert(search.width>=400 && search.width<=521,'a full desktop must keep a substantial search field without overextending it');
    assert(Math.abs(search.height-add.height)<1,'search and command buttons must have matching heights');
    const cards=await page.locator('.money-report-summaries .commission-summary-cell').evaluateAll(nodes=>nodes.map(node=>{
      const rect=node.getBoundingClientRect(),style=getComputedStyle(node);
      return {width:rect.width,height:rect.height,background:style.backgroundColor,image:style.backgroundImage,text:node.textContent};
    }));
    assert.equal(cards.length,3);
    assert.match(cards[0].text,/待收款订单数1/);
    assert.match(cards[1].text,/总订单金额.*5,000/);
    assert.match(cards[2].text,/待收款金额.*5,000/);
    assert(cards.every(card=>card.width>=149 && card.width<=190 && card.height>=58 && card.height<=82),'desktop cards must remain compact and equally sized');
    assert(cards.every(card=>card.image==='none' && card.background==='rgb(255, 255, 255)'),'pending-order cards must use the reference white surface');
    assert(Math.max(...cards.map(card=>card.width))-Math.min(...cards.map(card=>card.width))<1);
    await screenshot('after-pending-toolbar');return result;
  });
  await check('reference-toolbar-scales-across-desktop-widths-and-large-text',async()=>{
    const observations=[];
    for(const [width,preference] of [[1902,'large'],[1594,'standard'],[1366,'standard'],[1280,'standard']]) {
      await page.setViewportSize({width,height:1000});
      await page.evaluate(preference=>{state.displayPreference=preference;applyDisplayAdaptation({...state.displayMetrics,scaleFactor:1});},preference);
      await waitForVisualIdle();
      const result=await toolbarLayout(), {summary,search,add}=result.boxes;
      assert(summary.right<search.left,'a regular desktop must keep the search to the right of the cards');
      assert(Math.abs((summary.top+summary.bottom)/2-(search.top+search.bottom)/2)<1);
      assert(search.width>=200 && search.width<=521);
      assert(Math.abs(search.height-add.height)<1);
      const cardStyles=await page.locator('.commission-summary-grid').evaluate(node=>({background:getComputedStyle(node).backgroundColor,padding:getComputedStyle(node).padding}));
      assert.equal(cardStyles.background,'rgba(0, 0, 0, 0)','there must be no extra white rectangle behind the cards');
      assert.equal(cardStyles.padding,'0px');
      await screenshot('after-toolbar-'+width+'-'+preference);observations.push({width,preference,...result});
    }
    await page.setViewportSize({width:1902,height:1104});
    await page.evaluate(()=>{state.displayPreference='auto';applyDisplayAdaptation({...state.displayMetrics,scaleFactor:1.25});});
    return {observations};
  });
  await check('mixed-currency-and-large-amount-display-preserves-counts-and-search',async()=>{
    const before=businessSnapshot();
    await page.locator('.order-money-search').focus();
    // Exercise legacy/mixed report display shapes without altering the ledger.
    await page.evaluate(async()=>{
      const rows=await desktopAPI.queryDatabaseList({module:'orderMoney',page:1,pageSize:30});
      window.__toolbarSourceRows=rows;window.__toolbarSearch=document.querySelector('.order-money-search');
      const first={...rows.summary.byCurrency[0],total:11,orderAmount:123456789000000,arrearsAmount:123456789000000};
      const second={...first,currencyCode:'USD',total:3,orderAmount:3702,arrearsAmount:3702};
      renderStats(moduleById('orderMoney'),{...rows,summary:{...rows.summary,total:14,byCurrency:[first,second],multipleCurrencies:true}});
    });
    await waitForVisualIdle();
    const summary=page.locator('.money-report-summaries');
    const naira=summary.locator('[data-currency-code="NGN"]'),dollar=summary.locator('[data-currency-code="USD"]');
    assert.match(await naira.innerText(),/NGN 金额汇总 · 11 条/);
    assert.match(await dollar.innerText(),/USD 金额汇总 · 3 条/);
    assert.equal(await naira.locator('.commission-summary-cell strong').first().innerText(),'11');
    assert.equal(await dollar.locator('.commission-summary-cell strong').first().innerText(),'3');
    assert.match(await dollar.innerText(),/\$ 37\.02/);
    assert.match(await naira.innerText(),/1,234,567,890,000/);
    assert(await page.evaluate(()=>document.activeElement===window.__toolbarSearch && document.querySelector('.order-money-search')===window.__toolbarSearch));
    const metrics=await summary.locator('.commission-summary-cell strong').evaluateAll(nodes=>nodes.map(node=>({scroll:node.scrollWidth,available:node.clientWidth,text:node.textContent})));
    assert(metrics.every(node=>node.scroll<=node.available+1),'large amounts must fit or wrap within the card');
    await toolbarLayout();await screenshot('after-mixed-currency-toolbar');
    await page.evaluate(()=>{renderStats(moduleById('orderMoney'),window.__toolbarSourceRows);delete window.__toolbarSourceRows;delete window.__toolbarSearch;});
    assert.deepEqual(businessSnapshot(),before);
    return {metrics};
  });
  await check('search-remains-explicit-and-empty-filter-results-have-no-placeholder-block',async()=>{
    await page.locator('.order-money-search').fill('No matching buyer');
    assert.match(await page.locator('#tableBody').innerText(),/Buyer/);
    await page.locator('.order-money-search-apply').click();await page.waitForFunction(()=>document.querySelector('#tableBody')?.innerText.includes('暂无数据'));
    assert.equal(await page.locator('#stats > .money-report-summaries').count(),0);await toolbarLayout();
    await page.locator('.order-money-search-reset').click();await page.waitForFunction(()=>document.querySelector('#tableBody')?.innerText.includes('Buyer'));
  });
  for(const width of [960,480]) {
    await check('responsive-collection-and-pricing-'+width,async()=>{
      await page.setViewportSize({width,height:850});await waitForVisualIdle();
      const toolbar=await toolbarLayout();await screenshot('after-toolbar-'+width);
      const no=businessSnapshot().sales_order[0].order_no;
      await page.evaluate(async no=>{const detail=await desktopAPI.queryDatabaseDetail({module:'orders',businessNo:no});await openOrderEditor(moduleById('orderMoney'),detail.row);},no);
      await page.locator('.order-pricing-panel').waitFor({state:'visible'});
      await page.waitForFunction(()=>document.querySelector('input[data-role="price"]')?.value==='5000');
      await page.locator('.order-pricing-panel > summary').click();await preview();
      assert.match(await page.locator('[data-pricing-total="orderAmount"]').innerText(),/5,000/);
      const boxes=await geometry({body:'#modalBody',editor:'.line-editor',result:'.pricing-result'});
      assert(boxes.editor.height>=170);assert.equal(boxes.body.overflowY,'auto');
      assert(boxes.result.left>=boxes.body.left && boxes.result.right<=boxes.body.right+1,'pricing must stay within the narrow body');
      await page.locator('[data-pricing="confirm"]').scrollIntoViewIfNeeded();await screenshot('after-pricing-'+width);
      await page.evaluate(()=>closeModal());
      await page.locator('#modalBackdrop').waitFor({state:'hidden'});
      return {boxes,toolbar,viewport:await page.evaluate(()=>({width:innerWidth,height:innerHeight}))};
    });
  }
  await check('saved-order-base-price-survives-later-catalog-price-edits',async()=>{
    await page.setViewportSize({width:1902,height:1104});
    const before=businessSnapshot(), no=before.sales_order[0].order_no;
    await page.evaluate(async ({id,categoryId})=>{
      const current=await desktopAPI.getAppState();
      const result=await desktopAPI.mutateDatabase({action:'desktop-goods-save',meta:{baseRevision:current.__revision},
        payload:{id,categoryId,size:'20',color:'NATURE',originalPrice:'20000',stock:99,customerCommissionRate:0}});
      applyDatabaseMutationResult(result);
      await ensureLineEditorGoodsLoaded({items:[{goodsId:id}]});
    },{id:goods.id,categoryId:category.id});
    assert.deepEqual(businessSnapshot().sales_order,before.sales_order,'editing the catalog must preserve saved order prices');
    assert.equal(businessSnapshot().goods[0].price,2000000);
    await page.evaluate(async no=>openOrderPricingDialog({orderNo:no}),no);
    await page.locator('.pricing-base-price').waitFor({state:'visible'});
    assert.match(await page.locator('.pricing-base-price').innerText(),/10,000/);
    await page.evaluate(()=>closeModal());await page.locator('#modalBackdrop').waitFor({state:'hidden'});
  });
  await check('legacy-display-contract-uses-its-own-unit-price-snapshot',async()=>{
    const no=businessSnapshot().sales_order[0].order_no;
    await page.evaluate(async no=>{
      const detail=await desktopAPI.queryDatabaseDetail({module:'orders',businessNo:no});
      // Older IPC snapshots have unitPrice but predate baseUnitPrice.
      // Exercise that display shape only; it must not reprice a database row.
      const legacy={...detail.row,pricingVersion:1,items:detail.row.items.map(item=>{
        const line={...item,pricingVersion:1,unitPrice:700000,amount:700000};
        for(const key of ['baseUnitPrice','pricingKey','originalAmount','linePriceAmount','itemDiscountAmount','orderDiscountAllocated'])delete line[key];
        return line;
      })};
      delete legacy.pricingInstructions;
      openModal('旧格式订单价格显示',[],{});document.querySelector('.modal').classList.add('order-modal');
      const panel=createOrderPricingPanel({order:legacy,expanded:true,getRequest:()=>({businessNo:legacy.orderNo})});
      dom.modalBody.appendChild(panel.node);
    },no);
    await page.locator('.pricing-base-price').waitFor({state:'visible'});
    assert.match(await page.locator('.pricing-base-price').innerText(),/7,000/,'legacy orders must display their own saved price, even when the catalog is now 20,000');
    await screenshot('after-legacy-base-price');
    await page.evaluate(()=>closeModal());await page.locator('#modalBackdrop').waitFor({state:'hidden'});
  });
  await check('financial-note-editor-keeps-goods-and-pricing-evidence-readable',async()=>{
    const no=businessSnapshot().sales_order[0].order_no;
    await page.evaluate(async no=>{
      const current=await desktopAPI.getAppState();
      const result=await desktopAPI.mutateDatabase({action:'order-payment',meta:{baseRevision:current.__revision},
        payload:{orderNo:no,collection:true,cashAmount:'0'}});
      applyDatabaseMutationResult(result);
      const detail=await desktopAPI.queryDatabaseDetail({module:'orders',businessNo:no});
      await openOrderEditor(moduleById('orderMoney'),detail.row);
    },no);
    await page.waitForFunction(()=>document.querySelector('input[data-role="price"]')?.value==='5000');
    assert.equal(await page.locator('.order-pricing-panel').count(),0,'a recorded zero collection must lock pricing');
    assert(await page.locator('input[data-role="price"]').isDisabled());
    const boxes=await geometry({body:'#modalBody',editor:'.line-editor',evidence:'.order-pricing-evidence'});
    assert(boxes.editor.height>=170,'the read-only pricing evidence must not squeeze the goods editor');
    assert.equal(boxes.body.overflowY,'auto');
    assert(boxes.evidence.width>boxes.body.width*0.85,'saved pricing evidence must use the full body width');
    assert.match(await page.locator('.order-pricing-evidence').innerText(),/5,000/);
    await page.locator('.order-pricing-evidence').scrollIntoViewIfNeeded();await screenshot('after-financial-note');
    await page.evaluate(()=>closeModal());await page.locator('#modalBackdrop').waitFor({state:'hidden'});
    return {boxes};
  });
  await check('renderer-and-console-remain-healthy',async()=>{assert.deepEqual(report.errors,[]);assert.deepEqual(report.console,[]);});
  report.passed=true;
} catch(error) {
  report.passed=false;report.error=error.stack;
  if(page){report.visibleText=(await page.locator('body').innerText().catch(()=>'' )).slice(-6000);await screenshot('failure').catch(()=>{});}
  process.exitCode=1;
} finally {
  await application?.close();await pool?.close();report.completedAt=new Date().toISOString();report.sourceAfter=captureSource(repository);
  report.sourceStable=report.sourceBefore.sha256===report.sourceAfter.sha256;
  if(!report.sourceStable){report.passed=false;report.sourceError='Source changed during this regression.';process.exitCode=1;}
  save();console.log(report.passed?'PRICING_EDITOR_LAYOUT_UI_PASS':'PRICING_EDITOR_LAYOUT_UI_FAIL',reportPath);
}})();

