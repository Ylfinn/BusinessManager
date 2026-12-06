// Browser plugin is unavailable; exercise the real Electron renderer with the
// existing Playwright harness, using only an isolated generated ledger.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const { _electron }=require('../vendor/test-runner/node_modules/playwright');
let app,page,root;
(async()=>{
  const prepared=require('node:child_process').spawnSync(process.execPath,[path.join(__dirname,'customer-funds-recovery-offset-test.js'),'--ui-prepare'],{encoding:'utf8',windowsHide:true});
  assert.equal(prepared.status,0,prepared.stdout+prepared.stderr);
  const fixture=JSON.parse(prepared.stdout.split(/\r?\n/).find(line=>line.startsWith('OFFSET_UI_FIXTURE ')).slice(18));
  root=fixture.root;
  console.log('Recovery UI fixture:',root);
  const SQL=await require('../vendor/sqljs/node_modules/sql.js')();
  const rows=table=>{const db=new SQL.Database(fs.readFileSync(fixture.file));try{const stmt=db.prepare(`SELECT * FROM ${table}`),out=[];while(stmt.step())out.push(stmt.getAsObject());stmt.free();return out;}finally{db.close();}};
  const config=path.join(root,'ui-release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const project=path.resolve(__dirname,'..');
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:project,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],env:{...process.env,
    FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:root,BUSINESS_MANAGER_USER_DATA:root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'1',
    BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config}});
  page=await app.firstWindow();page.setDefaultTimeout(15000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.waitForLoadState('domcontentloaded');await page.setViewportSize({width:1280,height:900});
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#loginOverlay').waitFor({state:'detached'});
  const openFunds=async()=>{
    await page.waitForFunction(()=>document.querySelector('#tableBody')?.textContent.includes('Buyer'));
    const more=page.locator('#tableBody [aria-label="更多操作"]');
    if(await more.isVisible())await more.click();
    await page.getByRole('button',{name:'客户资金',exact:true}).click();
  };
  await page.evaluate(()=>setActive('accountDetails'));await openFunds();
  await page.locator('.customer-funds-summary').waitFor();
  await page.getByRole('button',{name:'抵消追偿',exact:true}).click();
  await page.locator('#modalBody [data-key=amount]').fill('1000');await page.locator('#modalBody [data-key=reason]').fill('先检查抵消界面');
  assert.match(await page.locator('#modalBody').innerText(),/银行余额不变/);
  await page.locator('#modalCancel').click();
  await openFunds();await page.locator('.customer-funds-summary').waitFor();
  await page.getByRole('button',{name:'申请退款',exact:true}).click();
  await page.evaluate(()=>{const node=document.querySelector('#modalBody [data-key=sourceKind]');node.value='return_credit';node.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.locator('#modalBody [data-key=amount]').fill('9000');await page.locator('#modalBody [data-key=recoveryOffset]').fill('1000');await page.locator('#modalBody [data-key=reason]').fill('核对已付佣金后退还余额');
  const confirm=async()=>{await page.locator('#modalSave').click();await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();await page.locator('#appDialogOk').click();await page.locator('.customer-funds-summary').waitFor();await page.getByRole('button',{name:'知道了',exact:true}).click();};
  await page.locator('#modalSave').click();await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();
  await page.waitForFunction(()=>document.querySelector('#appDialogBackdrop')?.innerText.includes('9,000'));
  const quote=await page.locator('#appDialogBackdrop').innerText();assert.match(quote,/9,000/);assert.match(quote,/1,000/);assert.match(quote,/10,000/);
  assert.equal(rows('customer_refund').length,0);await page.screenshot({path:path.join(root,'refund-offset-preview.png')});
  await page.locator('#appDialogOk').click();await page.locator('.customer-funds-summary').waitFor();await page.getByRole('button',{name:'知道了',exact:true}).click();
  assert.match(await page.locator('.account-flow-table').innerText(),/抵消追偿/);
  await page.getByRole('button',{name:'处理',exact:true}).click();await confirm();
  assert.equal(rows('customer_fund_source').reduce((sum,row)=>sum+row.reserved_minor,0),1000000);
  await page.getByRole('button',{name:'处理',exact:true}).click();await page.locator('#modalSave').click();
  await page.locator('#modalBody [data-key=paidConfirmed]').check();await confirm();
  assert.equal(rows('customer_commission_account')[0].recovery_balance,0);
  assert.equal(rows('customer_return_account')[0].available_balance,0);
  assert.equal(rows('customer_fund_recovery_offset')[0].amount_minor,100000);
  assert.equal(rows('customer_refund')[0].amount_minor,900000);
  await page.screenshot({path:path.join(root,'refund-offset-paid.png')});assert.deepEqual(errors,[]);
  console.log('CUSTOMER_FUNDS_RECOVERY_UI_PASS',root);
})().catch(async error=>{console.error(error.stack);process.exitCode=1;if(page&&root){console.error(await page.locator('body').innerText().catch(()=>''));await page.screenshot({path:path.join(root,'recovery-ui-failure.png')}).catch(()=>{});}}).finally(async()=>{await app?.close();});
