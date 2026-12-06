'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
const ui=require('./fixtures/scale-electron-ui.cjs');
const repository=path.resolve(__dirname,'..');
let app,page;
(async()=>{
 const fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',completeOnboarding:true});
 const report={kind:'real-electron-confirmation-response',root:fixture.root,browser:'Browser plugin not available; repository Electron/Playwright',checks:[],errors:[]};
 try{
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),args:['--disable-gpu',path.join(__dirname,'fixtures/renderer-query-main.cjs')],cwd:repository,
   env:{...process.env,BUSINESS_MANAGER_RENDERER_TEST_ROOT:fixture.root,BUSINESS_MANAGER_USER_DATA:fixture.root,BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1'}});
  page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',error=>report.errors.push(error.message));
  await page.waitForURL(url=>url.pathname.replace(/\\/g,'/').endsWith('/src/renderer/index.html'));
  await page.waitForFunction(()=>typeof state!=='undefined'&&state.currentUser&&state.onboarding?.status==='completed');
  report.display=await app.evaluate(({BrowserWindow})=>{const window=BrowserWindow.getAllWindows()[0];window.show();window.focus();return{visible:window.isVisible(),focused:window.isFocused(),minimized:window.isMinimized()};});
  assert(report.display.visible&&report.display.focused&&!report.display.minimized);
  await page.waitForFunction(()=>!document.querySelector('.page[aria-busy="true"]')&&bootstrapReconciliationPromise===null);
  report.identity={url:page.url(),title:await page.title(),viewport:page.viewportSize()};
  await page.evaluate(()=>{window.__confirmFeedback=[];document.addEventListener('click',event=>{if(!event.isTrusted)return;const at=performance.now();requestAnimationFrame(()=>window.__confirmFeedback.push(performance.now()-at));},true);});
  for(const choice of ['confirm','cancel']){
   const initial=await page.evaluate(()=>{window.__confirmResult=null;appConfirm('核对金额和客户后确认',{title:'操作确认'}).then(value=>window.__confirmResult=value);
    const node=document.querySelector('.app-dialog'),rect=node.getBoundingClientRect();return{disabled:document.querySelector('#appDialogOk').disabled,rect:{x:rect.x,y:rect.y,width:rect.width,height:rect.height}};});
   assert(initial.disabled,'Controls must wait for visible confirmation content');
   await ui.waitForDialogReady(page,'操作确认');
   const ready=await page.locator('.app-dialog').boundingBox();
   for(const key of ['x','y','width','height'])assert(Math.abs(initial.rect[key]-ready[key])<1,'Confirmation target geometry must stay stable during its transition');
   assert.equal(await page.locator('#appDialogBackdrop').evaluate(node=>getComputedStyle(node).backdropFilter),'none');
   if(choice==='confirm')await page.screenshot({path:path.join(fixture.root,'confirmation-ready.png')});
   await page.locator(choice==='confirm'?'#appDialogOk':'#appDialogCancel').click();
   await page.waitForFunction(()=>window.__confirmResult!==null);
   assert.equal(await page.evaluate(()=>window.__confirmResult),choice==='confirm');
   await ui.waitForBackdropHidden(page,'#appDialogBackdrop');report.checks.push({choice,passed:true});
  }
  const keyboard=await page.evaluate(()=>{
   window.__confirmResult=null;
   appConfirm('等待确认内容显示后再使用回车',{title:'键盘确认'}).then(value=>window.__confirmResult=value);
   document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
   return{ready:activeAppDialog.ready,result:window.__confirmResult};
  });
  assert.equal(keyboard.ready,false);assert.equal(keyboard.result,null,'Enter before readiness must not confirm');
  await ui.waitForDialogReady(page,'键盘确认');
  await page.evaluate(()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat:true,bubbles:true,cancelable:true})));
  assert.equal(await page.evaluate(()=>window.__confirmResult),null,'A held opening Enter key must not confirm');
  await page.keyboard.press('Enter');await page.waitForFunction(()=>window.__confirmResult===true);
  await ui.waitForBackdropHidden(page,'#appDialogBackdrop');report.checks.push({choice:'keyboard-readiness-and-repeat',passed:true});
  for (const item of [{button:'appDialogCancel',value:false},{button:'appDialogClose',value:false},{button:'appDialogTertiary',value:'tray'},{button:'appDialogOk',value:true,defaultButton:'cancel'}]) {
   await page.evaluate(item=>{window.__confirmResult=null;openAppDialog({title:'键盘按钮选择',message:'按回车执行焦点按钮',confirm:true,thirdText:'最小化',thirdValue:'tray',defaultButton:item.defaultButton||'ok'}).then(value=>window.__confirmResult=value);},item);
   await ui.waitForDialogReady(page,'键盘按钮选择');
   await page.locator('#'+item.button).focus();await page.keyboard.press('Enter');
   await page.waitForFunction(()=>window.__confirmResult!==null);assert.equal(await page.evaluate(()=>window.__confirmResult),item.value);
   await ui.waitForBackdropHidden(page,'#appDialogBackdrop');report.checks.push({choice:'focused-'+item.button,passed:true});
  }
  await page.evaluate(()=>{window.__confirmResult=null;window.__copiedDiagnostic=null;window.__originalCopy=copyTextToClipboard;
   copyTextToClipboard=async value=>{window.__copiedDiagnostic=value;return true;};
   openAppDialog({title:'技术控件键盘操作',message:'测试诊断操作',details:'测试技术信息',copyText:'test-diagnostic-id'}).then(value=>window.__confirmResult=value);});
  try{
   await ui.waitForDialogReady(page,'技术控件键盘操作');
   await page.locator('.app-dialog-technical summary').focus();await page.keyboard.press('Enter');
   assert.equal(await page.locator('.app-dialog-technical').evaluate(node=>node.open),true);
   await page.locator('.app-dialog-technical button').focus();await page.keyboard.press('Enter');
   await page.waitForFunction(()=>window.__copiedDiagnostic==='test-diagnostic-id');
   assert.equal(await page.evaluate(()=>window.__confirmResult),null);
   report.checks.push({choice:'technical-summary-and-copy-keyboard',passed:true,clipboard:'mocked; actual system clipboard preserved'});
   await page.locator('#appDialogOk').click();await page.waitForFunction(()=>window.__confirmResult===true);
   await ui.waitForBackdropHidden(page,'#appDialogBackdrop');
  }finally{await page.evaluate(()=>{copyTextToClipboard=window.__originalCopy;delete window.__originalCopy;});}
  report.feedback=await page.evaluate(()=>window.__confirmFeedback);assert(report.feedback.length>=2);
  assert(Math.max(...report.feedback)<=100,'Dialog action feedback must appear within 100ms');assert.deepEqual(report.errors,[]);
  report.passed=true;console.log('RENDERER_CONFIRMATION_RESPONSE_PASS',fixture.root);
 }catch(error){report.passed=false;report.error=error.stack;throw error;}
 finally{await app?.close();fs.writeFileSync(path.join(fixture.root,'confirmation-response.json'),JSON.stringify(report,null,2));}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
