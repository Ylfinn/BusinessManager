const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
// Browser plugin not available. Exercise the real Electron renderer, preload,
// IPC validation, SQLite report snapshot and exported workbook in an isolated fixture.
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
const {removeDir,finalizeTestResources,closeTestApplication}=require('./test-paths');
let app,page,f,primaryError,primaryFailed=false;const checks=[];
(async()=>{
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',completeOnboarding:true});
  const {store}=f,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const category=await action('desktop-goods-category-save',{name:'Pricing output goods'});
  await action('desktop-sales-rep-save',{name:'Output Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Output Buyer',salesRep:'Output Rep',returnBalance:'0',commissionBalance:'0'});
  const a=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'30000',stock:100,customerCommissionRate:0});
  const b=await action('desktop-goods-save',{categoryId:category.id,size:'10',color:'NATURE',originalPrice:'20000',stock:100,customerCommissionRate:0});
  const payload={...actor,customer:'Output Buyer',items:[{goodsId:a.id,quantity:2},{goodsId:b.id,quantity:2}],
    pricing:{lines:[{goodsId:a.id,kind:'unit-price',value:'25000'}],order:{kind:'amount',value:'9000'}}};
  const preview=(await store.queryDatabaseDetail({module:'orderPricingPreview',...payload})).row;
  const order=(await store.mutateDesktopOrderCreateInDatabase({...payload,reason:'Independent output values',operationId:'output-pricing-confirmed-001',
    previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision})).order;
  assert.equal(order.orderAmount,8100000);
  const unpaid=await store.queryDatabaseStats({module:'customerAccounts',filters:{currencyCode:'NGN'},pageSize:20});
  assert.equal(unpaid.rows.reduce((sum,row)=>sum+(row.orderAmount||0),0),0,'uncollected orders do not enter financial statistics');
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'30000',collection:true});
  const details=await store.queryDatabaseList({module:'orderItemDetails',filters:{exactOrderNo:order.orderNo},pageSize:20});
  assert.deepEqual(details.rows.map(row=>row.currencyCode),['NGN','NGN'],'SQLite detail rows must expose their persisted currency');
  assert.deepEqual(details.rows.map(row=>[row.unitPrice,row.baseUnitPrice,row.linePriceAmount,row.itemDiscountAmount,row.orderDiscountAllocated,row.amount]),[
    [2500000,3000000,5000000,1000000,500000,4500000],[2000000,2000000,4000000,0,400000,3600000]
  ]);
  checks.push({case:'paged-detail-net-values',pass:true,rows:details.rows});
  const ai=require('../src/ai-context');
  const bundle=await ai.buildAiBusinessBundle({question:'客户账目总额多少',requestedScope:{module:'customerAccounts'},state:await store.loadState(),
    session:{access:{admin:true,dataScope:'all'}},queryList:store.queryDatabaseList,queryStats:store.queryDatabaseStats,can:()=>true});
  assert.equal(bundle.context.modules.customerAccounts.result.rows[0].orderAmount,'81000.00');
  assert.equal(bundle.context.modules.customerAccounts.result.rows[0].paidAmount,'30000.00');
  checks.push({case:'ai-financial-net-output',pass:true,context:bundle.context.modules.customerAccounts.result,facts:ai.formatTrustedFactBlock(bundle.facts)});
  const otherOrders=[];
  for(const sample of [
    {currency:'USD',size:'12',base:'12.34',price:'10.99',discount:'0.02',net:'32.95'},
    {currency:'XOF',size:'14',base:'25',price:'20',discount:'1',net:'59'}
  ]) {
    const config=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
    await assert.rejects(action('desktop-system-record-save',{...config,entity:'configs',value:sample.currency}),{code:'BUSINESS_CURRENCY_LOCKED'});
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(f.file,sample.currency);
    const setup=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:sample.currency==='XOF'?'product_monthly':'disabled',...actor});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:setup.versionId,confirmed:true,...actor});
    const goods=await action('desktop-goods-save',{categoryId:category.id,size:sample.size,color:'NATURE',originalPrice:sample.base,stock:20,customerCommissionRate:0});
    const request={...actor,customer:'Output Buyer',items:[{goodsId:goods.id,quantity:3}],pricing:{lines:[{goodsId:goods.id,kind:'unit-price',value:sample.price}],order:{kind:'amount',value:sample.discount}}};
    const quote=(await store.queryDatabaseDetail({module:'orderPricingPreview',...request})).row;
    const saved=(await store.mutateDesktopOrderCreateInDatabase({...request,reason:'Currency-specific output decimals',operationId:'output-pricing-'+sample.currency+'-001',
      previewFingerprint:quote.previewFingerprint,expectedDatabaseRevision:quote.databaseRevision})).order;
    await store.mutateOrderPaymentInDatabase({...actor,orderNo:saved.orderNo,cashAmount:sample.net,collection:true});
    otherOrders.push({orderNo:saved.orderNo,currencyCode:sample.currency});
  }
  const release=path.join(f.root,'output-release.json');fs.writeFileSync(release,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const project=path.resolve(__dirname,'..');
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:project,args:['--disable-gpu',path.join(__dirname,'fixtures/order-pricing-output-entry.cjs')],
    env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',
      BUSINESS_MANAGER_V2_RUNTIME_TEST:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:release}});
  page=await app.firstWindow();page.setDefaultTimeout(15000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  for (const expected of [{ orderNo: order.orderNo, currencyCode: 'NGN', amount: '30,000' },
    { ...otherOrders[0], amount: '32.95' }, { ...otherOrders[1], amount: '59' }]) {
    const detail = await page.evaluate(async expected => {
      const order = (await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: expected.orderNo })).row;
      openDetailDialog(moduleById('orderManage'), order);
      return { code: documentCurrencyCode(order), text: document.querySelector('.payment-record-wrap')?.textContent,
        rows: [...document.querySelectorAll('.payment-record-wrap tbody tr')].map(row => [...row.children].map(cell => cell.textContent)) };
    }, expected);
    const symbol = { NGN: '₦', USD: '$', XOF: 'CFA' }[expected.currencyCode];
    assert.equal(detail.code, expected.currencyCode);
    assert(detail.rows[0][2].includes(symbol), 'Payment history must display the original ' + expected.currencyCode + ' symbol: ' + detail.rows[0][2]);
    assert(detail.rows[0][2].includes(expected.amount), 'Payment history retains the exact original-currency amount');
    await page.locator('.payment-record-wrap').screenshot({ path: path.join(f.root, 'payment-history-' + expected.currencyCode + '.png'), animations: 'disabled' });
    checks.push({ case: 'payment-history-currency', pass: true, expected, detail });
    await page.evaluate(() => closeModal());
    const auditView = await page.evaluate(async expected => {
      const list = await desktopAPI.queryDatabaseList({ module: 'auditLog', summaryOnly: true, pageSize: 30, filters: { search: expected.orderNo, action: '订单收款' } });
      const summary = list.rows.find(row => row.entityNo === expected.orderNo);
      if (!summary?.summaryOnly) throw new Error('A small audit list summary is required');
      await openAuditLogDetail(summary);
      return { text: document.querySelector('.audit-log-explanation')?.textContent, summary,
        changes: document.querySelector('.audit-log-changes')?.textContent };
    }, expected);
    assert(auditView.text?.includes(symbol) && auditView.text.includes(expected.amount), 'Audit explanation must use the original transaction currency: ' + auditView.text);
    await page.locator('.audit-log-explanation').screenshot({ path: path.join(f.root, 'audit-currency-' + expected.currencyCode + '.png'), animations: 'disabled' });
    checks.push({ case: 'audit-history-currency', pass: true, expected, auditView });
    await page.evaluate(() => closeModal());
  }
  const print=await page.evaluate(async no=>{const order=(await desktopAPI.queryDatabaseDetail({module:'orderMoney',businessNo:no})).row;
    printDocument(moduleById('orderMoney'),order);return {html:activePrintPreview.sheetHtml,rows:orderDetailRows(order)};},order.orderNo);
  assert.deepEqual(print.rows.map(row=>[row.unitPrice,row.discountedPrice,row.quantity,row.amount]),[[2500000,2500000,2,4500000],[2000000,2000000,2,3600000]]);
  assert(print.html.includes('81,000')&&print.html.includes('45,000')&&print.html.includes('36,000'));
  await page.locator('#printPreviewBackdrop').waitFor({state:'visible'});
  await page.locator('#printPreviewPrint:enabled').waitFor();
  assert.equal(await page.locator('.print-pdf-error').count(),0,'actual PDF preview must render successfully');
  await page.locator('.print-pdf-page-card canvas').first().waitFor({state:'visible'});
  await page.screenshot({path:path.join(f.root,'priced-print-preview.png')});
  fs.writeFileSync(path.join(f.root,'priced-print.html'),print.html);
  checks.push({case:'desktop-print-net-output',pass:true,rows:print.rows});
  await page.evaluate(()=>closePrintPreview());
  const requiredCurrency=await page.evaluate(()=>{const definition=reportDefinitions().find(row=>row.id==='orderItems'),draft=reportDraft('orderItems'),previous=[...draft.columns];
    draft.columns=['date','amount'];const columns=selectedReportColumns(definition).map(column=>column.key),options=renderReportColumns(definition),input=options.querySelector('input[value="currencyCode"]');
    draft.columns=previous;return {columns,checked:input?.checked,disabled:input?.disabled};});
  assert(requiredCurrency.columns.includes('currencyCode')&&requiredCurrency.checked&&requiredCurrency.disabled,'Old column preferences must not hide the required currency column');
  assert.equal(await page.evaluate(()=>currencyCode()),'XOF','The fixture default must differ from the earlier NGN and USD orders');
  const exported=await page.evaluate(async()=>{const definition=reportDefinitions().find(row=>row.id==='orderItems'),sheet=reportWorkbookQuerySheet(definition);
    reportDraft('orderItems').columns=definition.columns.filter(column=>column.key!=='currencyCode').map(column=>column.key);
    sheet.columns=reportWorkbookQuerySheet(definition).columns;
    return {sheet,result:await desktopAPI.exportReportWorkbookFromDatabase({fileName:'priced-lines',querySheets:[sheet]})};});
  assert(exported.result?.path,'the actual UI query sheet must pass IPC validation and create a workbook');
  const xml=fs.readFileSync(exported.result.path,'utf8');
  const cellRows=[...xml.matchAll(/<Row\b[^>]*>([\s\S]*?)<\/Row>/g)].map(match=>[...match[1].matchAll(/<Data\b[^>]*ss:Type="([^"]+)"[^>]*>([\s\S]*?)<\/Data>/g)].map(value=>({type:value[1],value:value[2]})));
  const rows=cellRows.map(row=>row.map(cell=>cell.value));
  const headerIndex=rows.findIndex(row=>row.includes('本单基准价'));
  assert(headerIndex>=0,'pricing basis is included in the actual exported header');
  const header=rows[headerIndex],valueCells=cellRows.slice(headerIndex+1).filter(row=>row.length===header.length),values=valueCells.map(row=>row.map(cell=>cell.value));
  assert(header.includes('币种'),'mixed-currency financial exports must identify each row currency');
  assert.deepEqual(values.map(row=>row[header.indexOf('币种')]),['NGN','NGN','USD','XOF'],'the default company currency must not replace historical row currencies');
  const priceColumns=['议定单价','本单基准价','行价小计','商品优惠','整单优惠分摊','金额'];
  const prices=values.map(row=>priceColumns.map(label=>row[header.indexOf(label)]));
  checks.push({case:'actual-ipc-export',header,values,prices,valueCells,otherOrders,path:exported.result.path});
  assert.deepEqual(prices,[
    ['25000','30000','50000','10000','5000','45000'],
    ['20000','20000','40000','0','4000','36000'],
    ['10.99','12.34','32.97','4.05','0.02','32.95'],
    ['20','25','60','15','1','59']
  ],'Excel uses exact currency-specific decimal text; zero-decimal XOF must not be divided by 100');
  for(const row of valueCells)for(const label of [...priceColumns,'数量','序号'])assert.equal(row[header.indexOf(label)].type,'Number',label+' must remain an Excel numeric cell');
  assert.deepEqual(values.map(row=>row[header.indexOf('数量')]),['2','2','3','3'],'quantity must not be scaled');
  assert.deepEqual(values.map(row=>row[header.indexOf('序号')]),['1','2','3','4'],'sequence IDs must not be scaled');
  assert.equal(values.filter(row=>row[header.indexOf('订单编号')]===order.orderNo).reduce((sum,row)=>sum+Number(row[header.indexOf('金额')]),0),81000,'net NGN exported lines sum to the agreed 81,000 principal');
  const orderCurrency=await page.evaluate(async()=>{
    const definition=reportDefinitions().find(row=>row.id==='salesOrders');
    const keys=selectedReportColumns(definition).map(column=>column.key);
    const sheet=reportWorkbookQuerySheet(definition);
    const result=await desktopAPI.exportReportWorkbookFromDatabase({fileName:'sales-orders-currency',querySheets:[sheet]});
    return {keys,path:result.path};
  });
  assert(orderCurrency.keys.includes('currencyCode'),'sales order rows must keep currency selected regardless of saved column preferences');
  assert(orderCurrency.path,'sales order currency export must complete through the real IPC');
  const orderXml=fs.readFileSync(orderCurrency.path,'utf8');
  const orderRows=[...orderXml.matchAll(/<Row\b[^>]*>([\s\S]*?)<\/Row>/g)].map(match=>[...match[1].matchAll(/<Data\b[^>]*>([\s\S]*?)<\/Data>/g)].map(cell=>cell[1]));
  const orderHeaderIndex=orderRows.findIndex(row=>row.includes('订单金额'));
  const orderHeader=orderRows[orderHeaderIndex];
  assert(orderHeader?.includes('币种'),'sales order exports must state the currency of each financial row');
  assert.deepEqual(orderRows.slice(orderHeaderIndex+1).filter(row=>row.length===orderHeader.length).map(row=>row[orderHeader.indexOf('币种')]),['NGN','USD','XOF']);
  const inventoryExport=await page.evaluate(async()=>{
    const definition=reportDefinitions().find(row=>row.id==='inventorySituationReport');
    reportDraft('inventorySituationReport').columns=['name','value'];
    const requested=reportWorkbookQuerySheet(definition);
    requested.columns=requested.columns.filter(column=>column.key!=='currencyCode');
    const expected=await desktopAPI.queryDatabaseStats({module:'inventorySituation',page:1,pageSize:500});
    const result=await desktopAPI.exportReportWorkbookFromDatabase({fileName:'inventory-value-currency',querySheets:[requested]});
    return {path:result.path,expectedCurrencies:[...new Set(expected.rows.map(row=>row.currencyCode))],requestedColumns:requested.columns.map(column=>column.key)};
  });
  assert(inventoryExport.path,'inventory-value export must pass real database IPC validation');
  assert(['NGN','USD','XOF'].every(code=>inventoryExport.expectedCurrencies.includes(code)),'fixture inventory values must cover the original row currencies');
  const inventoryXml=fs.readFileSync(inventoryExport.path,'utf8');
  const inventoryRows=[...inventoryXml.matchAll(/<Row\b[^>]*>([\s\S]*?)<\/Row>/g)].map(match=>[...match[1].matchAll(/<Data\b[^>]*>([\s\S]*?)<\/Data>/g)].map(cell=>cell[1]));
  const inventoryHeaderIndex=inventoryRows.findIndex(row=>row.includes('总价值'));
  const inventoryHeader=inventoryRows[inventoryHeaderIndex];
  assert(inventoryHeader?.includes('币种'),'dynamic money fields in inventory exports must add the row currency');
  const inventoryCurrencies=inventoryRows.slice(inventoryHeaderIndex+1).filter(row=>row.length===inventoryHeader.length).map(row=>row[inventoryHeader.indexOf('币种')]);
  assert(['NGN','USD','XOF'].every(code=>inventoryCurrencies.includes(code)),'each dynamic stock valuation must retain its own currency');
  const inventoryValues=inventoryRows.slice(inventoryHeaderIndex+1).filter(row=>row.length===inventoryHeader.length)
    .map(row=>[row[inventoryHeader.indexOf('币种')],row[inventoryHeader.indexOf('总价值')]]);
  assert.deepEqual(inventoryValues,[['NGN','2940000'],['NGN','1960000'],['USD','209.78'],['XOF','425']],
    'stock values must preserve their original currency precision and remaining quantity');
  const legacyExport=await page.evaluate(async()=>{
    const sheet=reportWorkbookQuerySheet(reportDefinitions().find(row=>row.id==='orderItems'));
    sheet.columns=sheet.columns.filter(column=>column.key!=='currencyCode');
    return desktopAPI.exportReportWorkbookFromDatabase({fileName:'legacy-priced-lines',querySheets:[sheet]});
  });
  assert(legacyExport?.path,'IPC must accept an old request with no currency column and supply it');
  const legacyXml=fs.readFileSync(legacyExport.path,'utf8');
  const legacyRows=[...legacyXml.matchAll(/<Row\b[^>]*>([\s\S]*?)<\/Row>/g)].map(match=>[...match[1].matchAll(/<Data\b[^>]*>([\s\S]*?)<\/Data>/g)].map(cell=>cell[1]));
  const legacyHeaderIndex=legacyRows.findIndex(row=>row.includes('本单基准价'));
  const legacyHeader=legacyRows[legacyHeaderIndex];
  assert(legacyHeader?.includes('币种'),'Trusted IPC export must restore the mandatory currency column');
  assert.deepEqual(legacyRows.slice(legacyHeaderIndex+1).filter(row=>row.length===legacyHeader.length).map(row=>row[legacyHeader.indexOf('币种')]),['NGN','NGN','USD','XOF']);
  const priorOutput=fs.readFileSync(legacyExport.path);
  const missingRawCurrency=await page.evaluate(async()=>{
    try {
      await desktopAPI.exportReportWorkbook({fileName:'missing-currency',sheets:[{name:'缺少币种',columns:[{key:'amount',label:'金额'}],rows:[[12.34]]}]});
      return {rejected:false};
    } catch(error) {return {rejected:true,code:error.code,message:error.message};}
  });
  assert(missingRawCurrency.rejected&&/币种|MONEY_CURRENCY_MISSING/.test(`${missingRawCurrency.code} ${missingRawCurrency.message}`),
    'the legacy IPC export must reject financial rows without an explicit currency');
  assert.deepEqual(fs.readFileSync(legacyExport.path),priorOutput,'a rejected raw export must preserve the previously published workbook');
  const returnNumbers=await page.evaluate(async ({categoryId,orderNo,goodsIds})=>{
    const save=async(action,payload)=>{
      const bootstrap=await nativeDesktopAPI.bootstrapDatabase();
      return (await nativeDesktopAPI.mutateDatabase({action,payload,meta:{baseRevision:bootstrap.__revision,moneyProtocolVersion:2}})).result;
    };
    await save('desktop-goods-category-save',{id:categoryId,name:'Renamed after sale'});
    const detail=(await desktopAPI.queryDatabaseDetail({module:'orders',businessNo:orderNo})).row;
    const lines=goodsIds.map(id=>detail.items.find(line=>line.goodsId===id));
    const item=(line,quantity)=>({goodsId:line.goodsId,sourceOrderLineId:line.lineId,quantity,size:line.size,color:line.color});
    const linked={customer:'Output Buyer',sourceOrderNo:orderNo,currencyCode:'NGN'};
    const credit=await save('desktop-return-save',{...linked,items:[item(lines[0],2),item(lines[1],1)]});
    const refund=await save('desktop-return-save',{...linked,refundDisposition:'offline',refundMethod:'现金',refundRemark:'Print fixture refund',items:[item(lines[1],1)]});
    return [credit.returnNo,refund.returnNo];
  },{categoryId:category.id,orderNo:order.orderNo,goodsIds:[a.id,b.id]});
  assert.equal(f.readTable('goods_category').find(row=>row.id===category.id).name,'Renamed after sale');
  assert.equal(new Set(returnNumbers).size,2);
  for(const [index,returnNo] of returnNumbers.entries()) {
    const document=await page.evaluate(async returnNo=>{
      await printDocumentWithDatabase(moduleById('returnService'),{returnNo,detailsDeferred:true});
      const html=activePrintPreview.sheetHtml, root=new DOMParser().parseFromString(html,'text/html');
      return {title:root.querySelector('.print-document h2').textContent,html,
        number:root.querySelector('.print-document-meta .print-meta-value').textContent,
        summary:[...root.querySelectorAll('.print-summary-item')].map(node=>[node.querySelector('.print-label-zh').textContent,node.querySelector('strong').textContent]),
        lines:[...root.querySelectorAll('.print-document-table tbody tr')].map(node=>[node.querySelector('.print-col-name').textContent,
          node.querySelector('.print-col-size').textContent,node.querySelector('.print-col-qty').textContent,node.lastElementChild.textContent])};
    },returnNo);
    assert.equal(document.title,'Return Order / 退货单');assert.equal(document.number,returnNo);
    const expected=index===0?['3','₦ 63,000','₦ 51,000','₦ 12,000','₦ 0']:['1','₦ 18,000','₦ 0','₦ 0','₦ 18,000'];
    assert.deepEqual(document.summary,['商品总数','商品退货总额','冲减欠款','进入退货账户','线下实际退款'].map((label,position)=>[label,expected[position]]));
    const finalLine=['Pricing output goods','10','1','₦ 18,000'];
    assert.deepEqual(document.lines,index===0?[['Pricing output goods','8','2','₦ 45,000'],finalLine]:[finalLine]);
    await page.locator('#printPreviewBackdrop .print-pdf-page-card canvas').first().waitFor({state:'visible'});
    const evidence=require('./test-evidence-path').validationPath(`return-print-${index===0?'credit':'refund'}.html`);
    fs.writeFileSync(evidence,document.html,{flag:'wx'});
    checks.push({case:'actual-return-print',returnNo,summary:document.summary,lines:document.lines});
    await page.locator('#printPreviewCancel').click();await page.locator('#printPreviewBackdrop').waitFor({state:'hidden'});
  }
  await verifyCustomerAccountCommissionExport(page,category.id);
  assert.deepEqual(errors,[]);
})().catch(async error=>{primaryError=error;primaryFailed=true;checks.push({case:'failure',error:error.stack});if(page&&f)await page.screenshot({path:path.join(f.root,'pricing-output-failure.png')}).catch(()=>{});})
  .finally(async()=>{await finalizeTestResources({error:primaryError,failed:primaryFailed,
    close:[()=>app?closeTestApplication(app):undefined,()=>f?.store.closeStoreWorkerConnections?.()],
    saveEvidence:()=>{if(f)fs.writeFileSync(path.join(f.root,'pricing-output-results.json'),JSON.stringify(checks,null,2));},
    cleanup:()=>{if(f)removeDir(f.root);}});})
  .then(()=>console.log('ORDER_PRICING_OUTPUT_PASS'))
  .catch(error=>{console.error(error.stack||error);if(f)console.error('ORDER_PRICING_OUTPUT_EVIDENCE',f.root);process.exitCode=1;});

async function verifyCustomerAccountCommissionExport(browserPage,categoryId) {
  const cases=[{customer:'Export commission excluded',excluded:true,net:0},{customer:'Export commission included',excluded:false,net:(3000-1000)*0.1}];
  const exported=await browserPage.evaluate(async({cases,categoryId})=>{
    const save=async(action,payload)=>{
      const {__revision:baseRevision}=await nativeDesktopAPI.bootstrapDatabase();
      return (await nativeDesktopAPI.mutateDatabase({action,payload,meta:{baseRevision,moneyProtocolVersion:2}})).result;
    };
    const goods=await save('desktop-goods-save',{categoryId,size:'16',color:'NATURE',originalPrice:'1000',stock:6,customerCommissionRate:0.1});
    let period;
    for(const {customer,excluded} of cases) {
      await save('desktop-customer-save',{name:customer,salesRep:'Output Rep',returnBalance:'0',commissionBalance:'0'});
      const {order}=await save('desktop-order-create',{customer,customerCommissionExcluded:excluded,items:[{goodsId:goods.id,quantity:3}]});
      await save('order-payment',{orderNo:order.orderNo,cashAmount:'3000',collection:true});
      const {row}=await save('desktop-return-save',{customer,sourceOrderNo:order.orderNo,items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity:1}]});
      period=row.date.slice(0,7);
    }
    const accountRows=[];
    for(const {customer} of cases) {
      const stats=await desktopAPI.queryDatabaseStats({module:'customerAccounts',filters:{currencyCode:'XOF',exactCustomer:customer},pageSize:20});
      accountRows.push(...stats.rows.map(row=>({name:row.name,currencyCode:row.currencyCode,customerCommission:row.customerCommission})));
    }
    const id='customerAccountsReport',definition=reportDefinitions().find(report=>report.id===id),draft=reportDraft(id);
    Object.assign(draft.filters,{customer:'Export commission',accountMode:'按月',accountPeriod:period});
    draft.columns=definition.columns.map(column=>column.key);
    const sheet=reportWorkbookQuerySheet(definition);
    const result=await desktopAPI.exportReportWorkbookFromDatabase({fileName:'customer-account-commission',querySheets:[sheet]});
    return {result,sheet,accountRows};
  },{cases,categoryId});
  const {result,sheet,accountRows}=exported;
  assert.equal(sheet.query.module,'customerAccounts');assert.equal(result.source,'sqlite');
  assert.deepEqual(accountRows,cases.map(({customer,net})=>({name:customer,currencyCode:'XOF',customerCommission:net})),
    'SQL customer-account commission is 0 for the excluded buyer and independently calculated 200 XOF after the 1,000 XOF return');
  const events=f.readTable('money_financial_event').filter(row=>cases.some(testCase=>testCase.customer===row.customer));
  for(const {customer,excluded} of cases) {
    const actual=events.filter(row=>row.customer===customer);
    assert.deepEqual(actual.map(row=>[row.event_type,row.currency_code,Number(row.customer_commission)]).sort((left,right)=>left[0].localeCompare(right[0])),
      [['order','XOF',0],['payment','XOF',excluded?0:300],['return','XOF',excluded?0:-100]],
      `${customer}: one excluded-zero or eligible commission/reversal event per business event`);
  }
  const {header,rows}=await browserPage.evaluate(({xml,title})=>{
    const doc=new DOMParser().parseFromString(xml,'application/xml'),ns='urn:schemas-microsoft-com:office:spreadsheet';
    const worksheets=[...doc.getElementsByTagNameNS(ns,'Worksheet')];
    if(doc.querySelector('parsererror')||worksheets.length!==1||worksheets[0].getAttributeNS(ns,'Name')!==title) throw new Error('无效的客户账目 Excel 工作表');
    const data=[...worksheets[0].getElementsByTagNameNS(ns,'Row')].map(row=>[...row.getElementsByTagNameNS(ns,'Data')].map(cell=>({type:cell.getAttributeNS(ns,'Type'),value:cell.textContent})));
    const start=data.findIndex(row=>row.some(cell=>cell.value==='客户名称'));
    if(start<0) throw new Error('客户账目 Excel 缺少客户名称表头');
    return {header:data[start].map(cell=>cell.value),rows:data.slice(start+1)};
  },{xml:fs.readFileSync(result.path,'utf8'),title:sheet.title});
  checks.push({case:'customer-account-net-commission-export',header,rows});
  checks.push({case:'customer-account-net-commission-source',accountRows,events});
  assert.equal(rows.length,cases.length,'the customer account export must contain both filtered customer rows');
  const expectedRows=cases.map(({customer})=>{
    const matches=rows.filter(row=>row[header.indexOf('客户名称')]?.value===customer && row[header.indexOf('币种')]?.value==='XOF');
    assert.equal(matches.length,1,`${customer}: expected one XOF account row`);
    const [row]=matches;
    assert.deepEqual(['实收部分','退货总额','退货总数','佣金抵扣部分'].map(label=>row[header.indexOf(label)]),
      ['3000','1000','1','0'].map(value=>({type:'Number',value})),`${customer}: collected, partially returned, no commission used as tender`);
    return row;
  });
  const earned=sheet.columns.find(column=>column.key==='customerCommission');
  assert.ok(earned && header.includes(earned.label),`客户账目 Excel 缺少客户净佣金 (customerCommission)。实际表头：${header.join('、')}`);
  assert.deepEqual(expectedRows.map(row=>row[header.indexOf(earned.label)]),cases.map(({net})=>({type:'Number',value:String(net)})),
    'excluded commission stays zero; eligible commission is the 10% earned on the sale less the return reversal');
}
