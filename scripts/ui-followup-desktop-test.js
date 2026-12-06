const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert/strict');
const project=path.resolve(__dirname,'..');
const runRoot=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-ui-followup-desktop-'));
const {_electron:electron}=require('../vendor/test-runner/node_modules/playwright');
let desktop,page;
const errors=[];
async function openModule(id){await page.evaluate(id=>setActive(id),id);await page.waitForFunction(id=>state.activeModuleId===id,id);}
(async()=>{
  for(const dir of ['temp','roaming','local'])fs.mkdirSync(path.join(runRoot,dir));
  fs.writeFileSync(path.join(runRoot,'release-config.json'),JSON.stringify({cloud:{required:false},updates:{enabled:false}}));
  desktop=await electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:runRoot,
    args:['--disable-gpu','--disable-gpu-sandbox','--in-process-gpu','--user-data-dir='+path.join(runRoot,'chrome'),path.join(__dirname,'fix23-electron-entry.cjs')],
    env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:runRoot,
      BUSINESS_MANAGER_USER_DATA:path.join(runRoot,'data'),BUSINESS_MANAGER_DISABLE_GPU:'1',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',
      BUSINESS_MANAGER_RELEASE_CONFIG:path.join(runRoot,'release-config.json'),APPDATA:path.join(runRoot,'roaming'),LOCALAPPDATA:path.join(runRoot,'local'),TEMP:path.join(runRoot,'temp'),TMP:path.join(runRoot,'temp')}});
  page=await desktop.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message));
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  await page.setViewportSize({width:1440,height:1000});
  await desktop.evaluate(({ipcMain})=>{
    const a=globalThis.__uiFollowup={hold:false,release:null};
    a.providers=['a','b'].map((id,index)=>({id,name:index?'供应商乙':'供应商甲',protocol:'openai-chat',baseUrl:'https://fixture.example/v1',defaultModel:'model-'+id,enabled:true,apiKeyConfigured:true}));
    a.models=a.providers.map(p=>({providerId:p.id,modelId:p.defaultModel,uniqueId:p.id+'::'+p.defaultModel,name:p.defaultModel,capabilities:['text'],healthStatus:'unknown',providerEnabled:true}));
    const replace=(name,handler)=>{ipcMain.removeHandler(name);ipcMain.handle(name,handler);};
    replace('ai:providers/list',()=>a.providers);replace('ai:models/list',()=>a.models);replace('ai:routes/get',()=>[]);
    replace('ai:catalog/get',()=>({providers:[],models:[]}));replace('ai:chat/history',()=>[]);
    replace('ai:providers/test',async(_event,payload)=>{
      if(a.hold){a.hold=false;await new Promise(resolve=>a.release=resolve);}
      a.models.find(m=>m.providerId===payload.providerId).healthStatus='failed';
      throw new Error('AI_EMPTY_RESPONSE: 测试模型没有返回有效正文。');
    });
    replace('cloud:account-status',()=>({account:{username:'fixture-account'},devices:[{id:'fixture-device',name:'办公室电脑',status:'active',app_version:'0.1.22'}],
      license:{perpetual:true,maxDevices:3,cloudQuotaBytes:524288000},installation:{id:'fixture-installation',name:'办公室电脑',createdAt:'2026-09-01T00:00:00Z'}}));
    replace('cloud:dashboard-sync-status',()=>({enabled:true,lastSyncAt:'2026-09-14T00:00:00Z'}));
  });
  await page.evaluate(()=>{window.appConfirm=async()=>true;});
  await openModule('aiAssistant');await page.locator('#aiModelSelect .smart-select-trigger').waitFor();
  await page.locator('#aiPromptInput').fill('保持这份草稿');
  await page.locator('#aiModelSelect .smart-select-trigger').click();
  await page.locator('.smart-select-panel:not(.hidden)').waitFor();
  await page.locator('#aiTopTabs [data-tab=tutorial]').click();
  await page.locator('.help-reading').waitFor();
  await page.waitForFunction(()=>!document.querySelector('.smart-select-panel:not(.hidden)'));
  await page.screenshot({path:path.join(runRoot,'ai-tutorial-no-orphan-menu.png')});
  await page.locator('#aiTopTabs [data-tab=chat]').click();assert.equal(await page.locator('#aiPromptInput').inputValue(),'保持这份草稿');
  await page.locator('#aiModelSelect .smart-select-trigger').click();
  await openModule('orderMoney');await page.waitForFunction(()=>!document.querySelector('.smart-select-panel:not(.hidden)'));
  // The portal also closes when a generic control is hidden or removed.
  for(const change of ['hidden','removed','disabled']){
    await page.evaluate(change=>{
      const control=window.createSmartSelect({options:[{value:'a',label:'甲'},{value:'b',label:'乙'}],value:'a'});
      document.body.appendChild(control);control.__smartOpen();window.__ownerProbe=control;
      if(change==='hidden')control.hidden=true;else if(change==='removed')control.remove();else control.disabled=true;
    },change);
    await page.waitForFunction(()=>!document.querySelector('.smart-select-panel:not(.hidden)'));
    assert.equal(await page.evaluate(()=>window.__ownerProbe.value),'a');
    await page.evaluate(()=>{window.__ownerProbe.__disposeSmartControl();window.__ownerProbe.remove();});
  }
  await openModule('aiAssistant');await page.locator('#aiTopTabs [data-tab=config]').click();
  await page.locator('.ai-provider-nav button').nth(1).click();
  await page.locator('.ai-provider-card:visible').getByRole('button',{name:'全面检测',exact:true}).click();
  await page.locator('.ai-provider-card:visible .ai-model-chip').filter({hasText:'检测未通过'}).waitFor();
  assert((await page.locator('.ai-provider-card:visible h4').innerText()).includes('供应商乙'));
  const notice=await page.locator('.ai-inline-notice').innerText();assert(notice.includes('model-b'));assert(!notice.includes('Error invoking remote method'));
  await page.screenshot({path:path.join(runRoot,'model-failure-readable-and-persisted.png')});
  await desktop.evaluate(()=>{globalThis.__uiFollowup.hold=true;});
  await page.locator('.ai-provider-card:visible').getByRole('button',{name:'全面检测',exact:true}).click();
  await page.locator('.ai-provider-card:visible').getByRole('button',{name:'检测中…',exact:true}).waitFor();
  await page.locator('.ai-provider-nav button').nth(0).click();
  await page.locator('.ai-provider-card:visible').getByRole('button',{name:'编辑',exact:true}).click();
  await page.locator('input[name=name]').fill('保留未保存的供应商名称');
  await desktop.evaluate(()=>globalThis.__uiFollowup.release());
  await page.waitForFunction(()=>document.querySelector('.ai-inline-notice')?.textContent.includes('检测未通过'));
  assert.equal(await page.locator('input[name=name]').inputValue(),'保留未保存的供应商名称');
  await openModule('cloudAccount');await page.locator('.account-devices').waitFor();
  for(const viewport of [{width:1440,height:1000},{width:960,height:800}]){
    await page.setViewportSize(viewport);
    const boxes=await page.locator('.service-cloudAccount>.cloud-service-section').evaluateAll(nodes=>nodes.map(node=>{
      const r=node.getBoundingClientRect(),s=getComputedStyle(node);return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,radius:s.borderRadius};}));
    assert.equal(boxes.length,5);
    for(let i=0;i<boxes.length;i++) {assert.equal(boxes[i].radius,'0px');assert(Math.abs(boxes[i].x-boxes[0].x)<2);assert(Math.abs(boxes[i].width-boxes[0].width)<2);if(i)assert(boxes[i].y>=boxes[i-1].bottom-1);}
    await page.screenshot({path:path.join(runRoot,'authorization-single-column-'+viewport.width+'.png')});
  }
  assert.deepEqual(errors,[]);console.log('UI_FOLLOWUP_DESKTOP_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{
  if(desktop)await desktop.close();console.log(JSON.stringify({evidence:runRoot,errors}));
});
