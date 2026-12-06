'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const { _electron }=require('../vendor/test-runner/node_modules/playwright');
const {withTimeout}=require('./test-paths');
const source=require('./release-source-snapshot');
const {businessDate,businessPeriod,nextNaturalMonth}=require('../src/shared/customer-commission');
const repository=path.resolve(__dirname,'..');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-assignment-main-'));
const dataRoot=path.join(root,'data'),appRoot=path.join(root,'app');fs.mkdirSync(dataRoot);fs.mkdirSync(appRoot);
const file=path.join(dataRoot,'business-manager.sqlite');
const report={kind:'real-main-commission-assignment-scope-integration',root,startedAt:new Date().toISOString(),
  qualification:'small-actual-ipc-gui-not-scale-acceptance',browserPath:'Browser plugin not available; existing bundled Playwright Electron',
  sourceBefore:source.captureSource(repository),checks:[],passed:false};
const save=()=>fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(report,null,2)+'\n');
const read=(sql,...values)=>{const db=new DatabaseSync(file,{readOnly:true});try{return db.prepare(sql).all(...values);}finally{db.close();}};
const tables=['sales_order','sales_order_item','order_payment','stock_history','business_no_counter','customer_commission_ledger',
  'commission_rule_assignment','commission_rule_version','customer_commission_group_member','audit_log'];
const books=()=>Object.fromEntries(tables.map(table=>[table,crypto.createHash('sha256').update(JSON.stringify(read('SELECT * FROM "'+table+'" ORDER BY rowid'))).digest('hex')]));
let application,page,bodyError;
async function login(username,password){await page.locator('#loginUsername').fill(username);await page.locator('#loginPassword').fill(password);await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached',timeout:15000});}
async function mutate(action,payload){return page.evaluate(async({action,payload})=>{const state=await window.desktopAPI.getAppState();return window.desktopAPI.mutateDatabase({action,payload,meta:{baseRevision:Number(state.__revision)}});},{action,payload});}
async function query(module,filters={},extra={}){return page.evaluate(options=>window.nativeDesktopAPI.queryDatabaseList(options),{module,page:1,pageSize:100,filters,...extra});}
(async()=>{try{
  save();
  const fixture=await require('./fixtures/scale-native-ledger.cjs').createTemplates(dataRoot,
    {representatives:2,customers:2,goodsPerCurrency:2,initialStock:1000000,longPayments:2,startDate:'2019-01-01'},()=>{});
  const inside=fixture.customers[0],outside=fixture.customers[1];assert.notEqual(inside.salesRep,outside.salesRep);
  const pkg=require('../package.json');fs.writeFileSync(path.join(appRoot,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,main:'bootstrap.cjs'}));
  for(const name of ['src','vendor','database','build'])fs.symlinkSync(path.join(repository,name),path.join(appRoot,name),'junction');
  fs.writeFileSync(path.join(appRoot,'bootstrap.cjs'),"require("+JSON.stringify(path.join(repository,'src/main.js'))+");\n");
  const release=path.join(root,'release.json');fs.writeFileSync(release,JSON.stringify({cloud:{required:false,apiBaseUrl:'',dashboardEnabled:false},updates:{enabled:false}}));
  const env={...process.env,BUSINESS_MANAGER_USER_DATA:dataRoot,BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0',BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE:'0',
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',
    BUSINESS_MANAGER_RELEASE_CONFIG:release,APPDATA:path.join(root,'roaming'),LOCALAPPDATA:path.join(root,'local')};delete env.ELECTRON_RUN_AS_NODE;
  application=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:repository,
    args:['--disable-gpu','--user-data-dir='+path.join(root,'chrome'),appRoot],env,timeout:30000});
  page=await application.firstWindow();page.setDefaultTimeout(15000);await page.waitForLoadState('domcontentloaded');
  report.pageErrors=[];page.on('pageerror',error=>report.pageErrors.push(error.message));await login(fixture.credentials.username,fixture.credentials.password);
  report.driver=await application.evaluate(({app})=>process.getBuiltinModule('node:module').createRequire(app.getAppPath()+'/package.json')('./src/store/sqlite-driver.js').nativeDriverStatus());
  assert.equal(report.driver.driver,'better-sqlite3');
  const versions=read("SELECT id FROM commission_rule_version WHERE currency_code='USD' AND status IN ('active','scheduled') ORDER BY id DESC");assert(versions.length);
  const initialAssignments=read('SELECT id,scope_type,effective_from,effective_to FROM commission_rule_assignment ORDER BY id');
  assert(initialAssignments.length>=2&&initialAssignments.every(row=>row.scope_type==='company'));
  report.initialCompanyAssignments=initialAssignments;
  const versionId=versions[0].id,today=businessDate(new Date(),'UTC'),at=nextNaturalMonth(businessPeriod(new Date(),'UTC'))+'-01';
  const group=await mutate('desktop-commission-group-save',{name:'Scoped assignment group'});const groupId=group.result.groupId;assert(groupId>0);
  for(const customer of [inside,outside]){
    await mutate('desktop-commission-group-member-save',{groupId,customerId:customer.id,effectiveFrom:at,businessTimeZone:'UTC',reason:'Scope integration member'});
    await mutate('desktop-commission-assignment-save',{versionId,scopeType:'customer',customerId:customer.id,effectiveFrom:at,businessTimeZone:'UTC',reason:'Scope integration personal'});
  }
  await mutate('desktop-commission-assignment-save',{versionId,scopeType:'group',groupId,effectiveFrom:at,businessTimeZone:'UTC',reason:'Scope integration group'});
  const role=await mutate('desktop-role-save',{name:'Assignment scoped reader',code:'assignment_scoped_reader',scope:'指定销售代表',dataScopeSalesReps:[inside.salesRep],permissions:['commissionRuleManage']});assert(role.result.id>0);
  await mutate('desktop-user-save',{nickname:'Assignment reader',username:'assignment-reader',password:'AssignmentScope123!',roleId:role.result.id,status:'启用'});
  const full=await query('commissionAssignments',{at,businessTimeZone:'UTC'});assert.equal(full.total,initialAssignments.length+3);assert.equal(full.rows.filter(row=>row.scopeType==='customer').length,2);
  report.setup={insideId:inside.id,outsideId:outside.id,insideName:inside.name,outsideName:outside.name,insideSalesRep:inside.salesRep,outsideSalesRep:outside.salesRep,versionId,groupId,at,today};
  await page.locator('#userAccountMenuTrigger').click();await page.locator('#logoutBtn').click();
  await page.locator('#loginOverlay').waitFor({state:'visible'});await login('assignment-reader','AssignmentScope123!');
  report.beforeReads=books();
  const scoped=await query('commissionAssignments',{at,businessTimeZone:'UTC'});
  assert.equal(scoped.total,initialAssignments.length+2);assert.equal(scoped.summary.activeCount,4);
  assert.deepEqual(scoped.rows.filter(row=>row.scopeType==='customer').map(row=>row.customerId),[inside.id]);
  assert(scoped.rows.filter(row=>row.scopeType==='company').every(row=>row.affectedCustomerCount===1));
  assert.equal(scoped.rows.find(row=>row.scopeType==='group').affectedCustomerCount,1);
  report.scoped=scoped;report.checks.push('Real non-admin login keeps only the authorized personal assignment and scoped customer counts');
  for(const hint of [null,[],[inside.salesRep,outside.salesRep],[outside.salesRep]]){
    const forged=await query('commissionAssignments',{at,businessTimeZone:'UTC',__scopeSalesReps:hint},{actorUserId:1,financeRoleId:0,historyRepairAuthorized:true});
    assert.deepEqual(forged.rows.map(row=>row.id),scoped.rows.map(row=>row.id));assert.deepEqual(forged.summary,scoped.summary);
  }
  assert.equal((await query('commissionAssignments',{at,businessTimeZone:'UTC',customerId:outside.id})).total,0);
  assert.equal((await query('commissionAssignments',{at,businessTimeZone:'UTC',search:outside.name})).total,0);
  report.checks.push('Renderer scope/actor hints, explicit outside IDs and outside-name searches cannot widen trusted Main scope');
  const groups=await query('commissionGroups',{at,businessTimeZone:'UTC'});assert.equal(groups.rows.find(row=>row.id===groupId).memberCount,1);
  const pending=await query('commissionGroups',{at:today,businessTimeZone:'UTC'});assert.equal(pending.rows.find(row=>row.id===groupId).pendingJoinCount,1);
  const scopedVersions=await query('commissionRuleVersions',{at,businessTimeZone:'UTC'});const version=scopedVersions.rows.find(row=>row.id===versionId);
  assert.equal(version.assignmentCount,3);assert.equal(version.currentAssignmentCount,3);report.checks.push('Group and version counts obey the same actual trusted reader scope');
  report.afterReads=books();assert.deepEqual(report.afterReads,report.beforeReads);report.checks.push('Actual list reads preserve ten complete business, history, assignment and audit table hashes');
  const menu=page.locator('.menu-item[data-module-id="commissionRuleManage"]'),section=page.locator('.group').filter({has:menu});
  if(await section.locator('.group-title').getAttribute('aria-expanded')!=='true')await section.locator('.group-title').click();await menu.click();
  await page.getByText('规则应用',{exact:true}).first().click();
  await page.locator('[data-application-mode="pending"]').click();
  await page.waitForFunction(name=>document.querySelector('.commission-application-table')?.textContent.includes(name),inside.name);
  const text=await page.locator('.commission-application-table').innerText();assert(text.includes(inside.name));assert(!text.includes(outside.name));
  report.renderedRows=text;await page.screenshot({path:path.join(root,'scoped-pending-assignments.png')});assert.deepEqual(report.pageErrors,[]);
  report.checks.push('Actual pending-assignment screen shows the authorized customer and excludes the other sales representative customer');
  report.assertionsCompleted=true;
}catch(error){bodyError=error;report.error={message:error.message,stack:error.stack};if(page)await page.screenshot({path:path.join(root,'failure.png')}).catch(()=>{});}
finally{
  try{if(application){await withTimeout(application.close(),30000);report.applicationClosed=true;}}
  catch(error){report.closeError=error.stack;try{application?.process()?.kill('SIGKILL');}catch{}}
  report.sourceAfter=source.captureSource(repository);report.sourceStable=report.sourceBefore.sha256===report.sourceAfter.sha256;
  report.completedAt=new Date().toISOString();report.passed=report.assertionsCompleted===true&&!bodyError&&!report.closeError&&report.applicationClosed===true&&report.sourceStable;
  save();console.log(JSON.stringify({root,passed:report.passed,checks:report.checks.length,error:report.error?.message,closeError:report.closeError}));if(!report.passed)process.exitCode=1;
}})();
