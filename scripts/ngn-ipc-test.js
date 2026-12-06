const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {_electron:electron}=require("../vendor/test-runner/node_modules/playwright"),executablePath=require("../vendor/test-runner/node_modules/electron");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-ngn-ipc-")),project=path.resolve(__dirname,"..");
let app;
(async()=>{
 const config=path.join(root,"release.json");fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:""},updates:{enabled:false}}));
 app=await electron.launch({executablePath,args:["--disable-gpu",path.join(__dirname,"fix23-electron-entry.cjs")],cwd:project,env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:root,NGN_RESTORE_PROBE:"1",BUSINESS_MANAGER_USER_DATA:path.join(root,"data"),BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:"1",BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:"1",BUSINESS_MANAGER_RELEASE_CONFIG:config,BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:process.argv.includes("--sqljs")?"1":"0"}});
 const page=await app.firstWindow();page.setDefaultTimeout(15000);await page.waitForLoadState("domcontentloaded");
 const login=(username,password)=>page.evaluate(credentials=>desktopAPI.login(credentials),{username,password});
 await page.locator("#loginUsername").fill("admin");await page.locator("#loginPassword").fill("admin123");await page.locator("#loginForm button[type=submit]").click();await page.locator("#loginOverlay").waitFor({state:"detached"});
 const mutate=(action,payload)=>page.evaluate(async({action,payload})=>desktopAPI.mutateDatabase({action,payload,meta:{baseRevision:(await desktopAPI.getAppState()).__revision}}),{action,payload});
 const account=(await mutate("desktop-finance-account-save",{name:"NGN IPC",accountType:"cash",currency:"NGN",openingBalance:1000,openingDate:"2026-09-01"})).result.account;
 const category=(await mutate("desktop-finance-category-save",{name:"Manual income",direction:"income",manualEnabled:true})).result.category;
 const role=(await mutate("desktop-role-save",{name:"Entry only",code:"ngn_entry",scope:"全部",dataScopeFinanceAccounts:[account.id],permissions:["financeView","financeEntry"]})).result;
 await mutate("desktop-user-save",{username:"ngnentry",nickname:"Entry test",password:"Ngn-entry-123",roleId:role.id,status:"启用"});
 await page.evaluate(()=>desktopAPI.logout());await login("ngnentry","Ngn-entry-123");
 await assert.rejects(mutate("desktop-finance-reconcile",{accountId:account.id,actualBalance:1000,reason:"denied"}),/FORBIDDEN/);
 for(const fields of [{transactionType:"reconciliation"},{transactionType:"transfer_in"},{type:"reversal"},{transactionType:"income",type:"expense"},{type:"income",sourceType:"order_payment"},{type:"income",sourceId:"forged"},{type:"income",transferGroup:"forged"},{type:"income",reversalOfId:1}]) {
  await assert.rejects(mutate("desktop-finance-transaction-post",{accountId:account.id,categoryId:category.id,amount:100,note:"Probe",...fields}),/FINANCE_MANUAL_INPUT_INVALID|手工资金/);
 }
 const ordinary=(await mutate("desktop-finance-transaction-post",{accountId:account.id,categoryId:category.id,amount:100,type:"income"})).result.transaction;
 assert.equal(ordinary.transactionType,"income");assert.equal(ordinary.sourceType,"manual");assert.equal(ordinary.actor,"ngnentry");
 await page.evaluate(()=>desktopAPI.logout());await login("admin","admin123");
 for(const mode of ["logout","expiry"]) {
  await app.evaluate(({dialog})=>{dialog.showOpenDialog=()=>new Promise(resolve=>{globalThis.ngnDialogResolve=resolve;});});
  await page.evaluate(()=>{window.ngnRestore=desktopAPI.restoreCloudPackage().then(value=>({value}),error=>({error:String(error)}));});
  await page.waitForTimeout(100);assert(await app.evaluate(()=>Boolean(globalThis.ngnDialogResolve)));
  if(mode==="logout")await page.evaluate(()=>desktopAPI.logout());
  else await app.evaluate(()=>{globalThis.ngnOriginalNow=Date.now;Date.now=()=>globalThis.ngnOriginalNow()+24*60*60*1000;});
  await app.evaluate(()=>globalThis.ngnDialogResolve({canceled:false,filePaths:["C:/ngn-test.bmrestore"]}));
  const result=await page.evaluate(()=>window.ngnRestore);assert.match(result.error,/AUTH_REQUIRED|SESSION_EXPIRED|RESTORE_CONTEXT_EXPIRED/);
  assert.equal(await app.evaluate(()=>globalThis.ngnRestoreCalls||0),0);
  if(mode==="expiry")await app.evaluate(()=>{Date.now=globalThis.ngnOriginalNow;});
  await login("admin","admin123");
 }
 console.log("NGN_IPC_TEST_PASS");
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{await app?.close();console.log(`Evidence: ${root}`);});
