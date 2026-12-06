const assert=require("assert/strict");
const fs=require("fs");
const path=require("path");
const os=require("os");
const { _electron:electron }=require("../vendor/test-runner/node_modules/playwright");
const executablePath=require("../vendor/test-runner/node_modules/electron");
const { removeDir }=require("./test-paths");
const project=path.resolve(__dirname,"..");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-audit-ipc-"));
let app,page;
const login=(username,password)=>page.evaluate((credentials)=>window.desktopAPI.login(credentials),{username,password});
const mutate=(action,payload)=>page.evaluate(async({action,payload})=>window.desktopAPI.mutateDatabase({action,payload,meta:{baseRevision:(await window.desktopAPI.getAppState()).__revision}}),{action,payload});
(async()=>{
  app=await electron.launch({executablePath,args:["--disable-gpu",`--user-data-dir=${path.join(root,"chrome")}`,project],cwd:project,
    env:{...process.env,BUSINESS_MANAGER_USER_DATA:path.join(root,"data"),BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:"1",BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:"1",BUSINESS_MANAGER_DISABLE_GPU:"1"}});
  page=await app.firstWindow();await page.waitForLoadState("domcontentloaded");
  await page.locator("#loginUsername").fill("admin");await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type=submit]").click();await page.locator("#loginOverlay").waitFor({state:"detached"});
  await page.evaluate(()=>setActive("dataManage"));
  await page.getByRole("button",{name:"打开历史检查",exact:true}).click();
  await page.waitForFunction(()=>document.querySelector("[data-repair-results]")?.textContent.includes("待核对线索"));
  const screenshots=path.join(os.tmpdir(),"business-manager-full-fix-validation","desktop");fs.mkdirSync(screenshots,{recursive:true});
  await page.screenshot({path:path.join(screenshots,"history-repair-workbench.png")});
  await page.locator("#modalCancel").click();
  const initial=await page.evaluate(()=>window.desktopAPI.getAppState());
  const rep=initial.salesReps[0].name;
  await mutate("desktop-sales-rep-save",{name:"范围外回归业务员",commissionRate:0});
  await mutate("desktop-customer-save",{name:"范围外回归客户",salesRep:"范围外回归业务员"});
  const role=await mutate("desktop-role-save",{name:"审查限定范围",code:"audit_limited",scope:"指定销售代表",dataScopeSalesReps:[rep],
    permissions:["dataManage","customerManage","returnService","commissionStats","orderManage","dailySales","inventorySituation","inventoryMaintain","merchandisingStats","aiAssistant"]});
  await mutate("desktop-user-save",{username:"audit_limited",nickname:"审查限定范围",password:"Audit-limited-123",roleId:role.result.id,status:"启用"});
  const exported=await page.evaluate(()=>window.desktopAPI.exportData());
  const originalBackup=JSON.parse(fs.readFileSync(exported.path,"utf8"));
  const validPreview = await page.evaluate(async backup => window.desktopAPI.previewImport({ ...backup,
    baseRevision: (await window.desktopAPI.getAppState()).__revision }), originalBackup);
  assert.equal(validPreview.report.backupSchemaVersion, originalBackup.schemaVersion);
  for (const metadata of [{ amountFormatVersion: 2 }, { minimumMoneyReaderVersion: 2 }]) {
    await assert.rejects(() => page.evaluate(async backup => window.desktopAPI.previewImport({ ...backup,
      baseRevision: (await window.desktopAPI.getAppState()).__revision }), { ...originalBackup, ...metadata }), /BACKUP_UPGRADE_REQUIRED|金额格式/);
  }
  await page.evaluate(()=>window.desktopAPI.logout());await login("audit_limited","Audit-limited-123");
  const {checksum}=require("../src/store/business-backup");
  const reseal=(backup)=>{
    for(const module of Object.values(backup.snapshot.modules)){
      module.counts=Object.fromEntries(Object.entries(module.tables).map(([name,rows])=>[name,rows.length]));module.checksum=checksum(module.tables);
    }
    const {checksum:old,...content}=backup.snapshot;backup.snapshot.checksum=checksum(content);return backup;
  };
  const unsafeSettings=structuredClone(originalBackup);
  unsafeSettings.snapshot.data.settings.initialAdminSetupRequired=true;
  unsafeSettings.snapshot.meta.settings_json=JSON.stringify({...JSON.parse(unsafeSettings.snapshot.meta.settings_json),initialAdminSetupRequired:true});
  const unsafeRelations=structuredClone(originalBackup);
  unsafeRelations.snapshot.modules.business.tables.role_permission.push({role_id:role.result.id,permission_code:"roleManage"});
  const unsafeAi=structuredClone(originalBackup);
  unsafeAi.snapshot.ai.providers.push({id:"unapproved-provider",protocol:"openai-chat",baseUrl:"https://unapproved.example/v1",name:"Import boundary fixture"});
  for(const backup of [unsafeSettings,unsafeRelations,unsafeAi]){
    reseal(backup);
    await assert.rejects(()=>page.evaluate(async(backup)=>window.desktopAPI.previewImport({...backup,baseRevision:(await window.desktopAPI.getAppState()).__revision}),backup),/FORBIDDEN_IMPORT|只有系统管理员|配置管理权限/);
  }
  const customers=await page.evaluate(()=>window.desktopAPI.queryDatabaseList({module:"customerManage",page:1,pageSize:50}));
  assert(customers.rows.every((row)=>row.salesRep===rep));
  for (const module of ["mobileCustomers","mobileOrders","mobileReturns","mobileCommission","mobileCatalogGoods","mobileOrderSubmission"]) {
    await assert.rejects(()=>page.evaluate((module)=>window.desktopAPI.queryDatabaseList({module,actor:{type:"user",salesRepScope:null,capabilities:{canViewCustomers:true}}}),module),/移动身份|移动专用|INVALID_QUERY/);
  }
  for (const action of ["generateRestock","exportRestock","createRestockDraft"]) await assert.rejects(()=>page.evaluate((action)=>window.desktopAPI.ai[action]({}),action),/全公司|全量/);
  await assert.rejects(()=>page.evaluate(()=>window.desktopAPI.queryDatabaseList({module:"historicalRepairIssues",historyRepairAuthorized:true})),/管理员|FORBIDDEN/);
  await assert.rejects(()=>mutate("desktop-history-repair-preview",{issueKey:"goods-link:1",historyRepairAuthorized:true}),/管理员|FORBIDDEN/);
  const before=await page.evaluate(()=>window.desktopAPI.getAuthBootstrap());
  await assert.rejects(()=>page.evaluate(()=>window.desktopAPI.resetAppState({reason:"isolated regression"})),/ISOLATED_REHEARSAL_REQUIRED|隔离演练/);
  assert.equal((await page.evaluate(()=>window.desktopAPI.getAuthBootstrap())).setupRequired,before.setupRequired);
  await assert.rejects(()=>page.evaluate(()=>window.desktopAPI.setupInitialAdmin({username:"forged",password:"Forged-user-123"})),/已经|ALREADY/);
  await page.evaluate(()=>window.desktopAPI.logout());
  for(let index=0;index<5;index++) await assert.rejects(()=>login("audit_limited","Wrong-password-123"));
  await assert.rejects(()=>login("audit_limited","Audit-limited-123"),/LOGIN_LOCKED|锁定|分钟/);
  await app.evaluate(()=>{globalThis.auditOriginalNow=Date.now;Date.now=()=>globalThis.auditOriginalNow()+16*60*1000;});
  assert((await login("audit_limited","Audit-limited-123")).authenticated);
  await app.evaluate(()=>{Date.now=globalThis.auditOriginalNow;delete globalThis.auditOriginalNow;});
  console.log("AUDIT_IPC_REGRESSION_PASS R01 R12 R13 R15 R22 ADMIN_REPAIR_BOUNDARY");
})().catch((error)=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  if(app)await app.close();
  assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));
  removeDir(root);
});
