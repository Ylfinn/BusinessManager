'use strict';
// Browser plugin not available. Render the real maintenance HTML/JavaScript in
// Electron with an isolated IPC contract fixture. The real relaunch test also
// exercises the controller, database, launcher acknowledgement and activation.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
const {closeTestApplication}=require('./test-paths');
const repo=path.resolve(__dirname,'..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-maintenance-simple-ui-'));
const native=require('../src/store/backup-native'),sourceFiles=['src/money-maintenance-renderer.js','src/money-maintenance.html'];
const sourceHashes=Object.fromEntries(sourceFiles.map(file=>[file,native.hashFile(path.join(repo,file))]));
const entry=path.join(root,'entry.cjs'),preload=path.join(root,'preload.cjs');
fs.writeFileSync(preload,`const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('moneyMaintenanceAPI',Object.fromEntries(['login','logout','status','install','activate','restore','finish'].map(action=>[action,payload=>ipcRenderer.invoke('fixture:'+action,payload)])));
contextBridge.exposeInMainWorld('maintenanceFixture',{reset:mode=>ipcRenderer.invoke('fixture:reset',mode),trace:()=>ipcRenderer.invoke('fixture:trace')});`);
fs.writeFileSync(entry,`const {app,BrowserWindow,ipcMain}=require('electron');
let stage='candidate-ready',mode='success',attempts=0,calls=[];
const state=()=>({stage,canRestore:stage!=='active',companyName:'维护 UI 隔离账本'});
ipcMain.handle('fixture:reset',(_event,next)=>{stage='candidate-ready';mode=next;attempts=0;calls=[];});
ipcMain.handle('fixture:trace',()=>({stage,calls,attempts}));
for(const action of ['login','logout','status','install','activate','restore','finish'])ipcMain.handle('fixture:'+action,async()=>{
 calls.push(action);
 if(action==='install'){await new Promise(resolve=>setTimeout(resolve,80));stage=mode==='health-failed'?'prepared':'health-pending';return state();}
 if(action==='activate'){attempts++;if(mode==='activation-error'&&attempts===1)throw new Error('模拟启用响应中断');stage='active';if(mode==='activation-response-lost')throw new Error('模拟已提交后的响应丢失');return state();}
 if(action==='restore'){stage='rolled-back';return state();}
 if(action==='finish'){return {ok:true};}
 return state();
});
app.whenReady().then(async()=>{const window=new BrowserWindow({width:1000,height:800,show:true,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false,sandbox:true}});await window.loadFile(${JSON.stringify(path.join(repo,'src/money-maintenance.html'))});});
app.on('window-all-closed',()=>app.quit());`);
let app,page,failure,closeError;const checks=[],pageErrors=[],consoleErrors=[],screenshots=[];
const check=name=>checks.push({name,passed:true});
async function trace(){return page.evaluate(()=>maintenanceFixture.trace());}
async function login(mode){
  await page.evaluate(mode=>maintenanceFixture.reset(mode),mode);await page.reload();
  await page.locator('#login input[name=username]').fill('fixture-admin');await page.locator('#login input[name=password]').fill('fixture-password');
  await page.locator('#login button').click();await page.locator('#workspace').waitFor({state:'visible'});
}
async function idle(){await page.waitForFunction(()=>!document.getElementById('refresh').disabled);}
async function capture(label,width=1000,height=800){
  await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setContentSize(size.width,size.height),{width,height});
  await page.waitForFunction(width=>innerWidth===width,width);
  const layout=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
    overflow:[...document.querySelectorAll('button,input')].filter(node=>{const r=node.getBoundingClientRect();return r.width>0&&(r.left<-1||r.right>innerWidth+1);}).map(node=>node.id||node.name)}));
  assert(layout.scrollWidth<=layout.width+1);assert.deepEqual(layout.overflow,[]);
  const file=path.join(root,label+'.png');await page.screenshot({path:file});screenshots.push(file);
}
(async()=>{
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:repo,args:[entry],env});
  page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',error=>pageErrors.push(error.message));page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});
  await page.waitForLoadState('domcontentloaded');assert.match(page.url(),/money-maintenance\.html$/);assert.match(await page.title(),/金额升级维护/);
  assert((await page.locator('body').innerText()).includes('维护期间'));assert.equal(await page.locator('vite-error-overlay,nextjs-portal').count(),0);check('real page identity, meaningful content and no error overlay');
  await login('success');await capture('ready-desktop');await capture('ready-narrow',680,820);
  await page.locator('#install').click();assert.deepEqual((await trace()).calls,['login'],'unchecked consent must not submit an upgrade');
  await page.locator('#confirmed').check();await page.evaluate(()=>{document.getElementById('install').click();document.getElementById('install').click();});
  await page.waitForFunction(async()=>JSON.stringify((await maintenanceFixture.trace()).calls)===JSON.stringify(['login','install','activate','finish']));await idle();
  assert.equal((await trace()).stage,'active');assert.equal((await trace()).attempts,1);await capture('completed-single-confirmation');check('one confirmation performs install, verified health response, activation and finish once');
  await login('health-failed');await page.locator('#confirmed').check();await page.locator('#install').click();await idle();
  assert.deepEqual((await trace()).calls,['login','install','status']);assert.equal((await trace()).stage,'prepared');assert.equal(await page.locator('#confirmed').isChecked(),false);
  assert.match(await page.locator('#message').innerText(),/尚未通过健康检查/);await capture('health-check-stopped');check('unverified health never calls activation and recovers the true prepared state');
  await login('activation-error');await page.locator('#confirmed').check();await page.locator('#install').click();await idle();
  assert.equal((await trace()).stage,'health-pending');assert.deepEqual((await trace()).calls,['login','install','activate','status']);
  assert.equal(await page.locator('#install').isVisible(),false);assert.equal(await page.locator('#activate').isVisible(),true);assert.equal(await page.locator('#confirmed').isChecked(),false);
  await page.locator('#activate').click();assert.equal((await trace()).attempts,1,'an interrupted upgrade needs new user confirmation');
  await capture('activation-interrupted');await page.locator('#confirmed').check();await page.locator('#activate').click();await idle();
  assert.deepEqual((await trace()).calls,['login','install','activate','status','status','activate','finish']);assert.equal((await trace()).stage,'active');check('activation interruption stops without retry and explicit reconfirmation resumes from current health state');
  await login('activation-response-lost');await page.locator('#confirmed').check();await page.locator('#install').click();await idle();
  assert.equal((await trace()).stage,'active');assert.deepEqual((await trace()).calls,['login','install','activate','status']);
  assert.equal(await page.locator('#install').isVisible(),false);assert.equal(await page.locator('#activate').isVisible(),false);assert.equal(await page.locator('#finish').isVisible(),true);
  await page.locator('#finish').click();await idle();assert.equal((await trace()).attempts,1);assert.deepEqual((await trace()).calls,['login','install','activate','status','finish']);check('lost activation acknowledgement refreshes committed state without duplicate activation');
  assert.deepEqual(pageErrors,[]);assert.deepEqual(consoleErrors,[]);check('page and console health');
})().catch(async error=>{failure=error.stack;process.exitCode=1;if(page)await page.screenshot({path:path.join(root,'failed.png')}).catch(()=>{});})
.finally(async()=>{
  try{if(app)await closeTestApplication(app);}catch(error){closeError=error.stack;process.exitCode=1;}
  const sourceStable=sourceFiles.every(file=>native.hashFile(path.join(repo,file))===sourceHashes[file]);if(!sourceStable)process.exitCode=1;
  const result={name:'money-maintenance-simple-ui',passed:!failure&&!closeError&&sourceStable,root,checks,pageErrors,consoleErrors,screenshots,sourceHashes,sourceStable,failure,closeError};
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
});
