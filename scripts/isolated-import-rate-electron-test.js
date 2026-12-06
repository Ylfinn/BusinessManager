'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const repository=path.resolve(__dirname,'..');
const {_electron:electron}=require(path.join(repository,'vendor/test-runner/node_modules/playwright'));
const executablePath=require(path.join(repository,'vendor/test-runner/node_modules/electron'));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-isolated-rate-')),dataRoot=path.join(root,'data');
const output=process.argv.find(v=>v.startsWith('--report='))?.slice(9) || path.join(root,'verification.json');
assert(output&&!fs.existsSync(output));
fs.copyFileSync(__filename,output+'.producer.cjs',fs.constants.COPYFILE_EXCL);
const source=require(path.join(repository,'scripts/release-source-snapshot'));
const record={kind:'actual-isolated-import-rate-regression',qualification:'small-real-ipc-regression-not-scale-acceptance',
  startedAt:new Date().toISOString(),sourceBefore:source.captureSource(repository),root,passed:false};
let app;
function read(file,sql){const db=new DatabaseSync(file,{readOnly:true});try{return db.prepare(sql).all();}finally{db.close();}}
function primary(){const file=path.join(dataRoot,'business-manager.sqlite');return Object.fromEntries([
  ['orders','SELECT * FROM sales_order ORDER BY id'],['goods','SELECT * FROM goods ORDER BY id'],
  ['customers','SELECT * FROM customer ORDER BY id'],['payments','SELECT * FROM order_payment ORDER BY id'],
  ['items','SELECT * FROM sales_order_item ORDER BY id'],['audit','SELECT * FROM audit_log ORDER BY id'],
  ['stock','SELECT * FROM stock_history ORDER BY id'],['counters','SELECT * FROM business_no_counter ORDER BY 1,2'],
  ['revision','SELECT revision FROM dashboard_revision WHERE id=1']].map(([key,sql])=>[key,read(file,sql)]));}
(async()=>{try{
  const config=path.join(root,'release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  app=await electron.launch({executablePath,cwd:repository,args:['--disable-gpu',path.join(repository,'scripts/fix23-electron-entry.cjs')],env:{...process.env,
    FRONTEND_AUDIT_SNAPSHOT:repository,FRONTEND_AUDIT_RUN_ROOT:root,BUSINESS_MANAGER_USER_DATA:dataRoot,
    BUSINESS_MANAGER_NEW_LEDGER_V2:'0',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config}});
  const page=await app.firstWindow();page.setDefaultTimeout(15000);
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  const fixture=await require(path.join(repository,'scripts/fixtures/complete-ui-fixture.cjs')).completeFixtureState(app,page,dataRoot,'business-manager-isolated-rate-');
  record.primaryEngine=await page.evaluate(()=>desktopAPI.getDatabaseEngineStatus());
  record.before=primary();
  const preview=await page.evaluate(data=>desktopAPI.previewImport({data,fileName:'isolated-legacy.json',baseRevision:data.__revision}),fixture);
  record.preview=preview.report;
  const outcome=await page.evaluate(async previewToken=>{try{return {result:await desktopAPI.createIsolatedImport({previewToken})};}
    catch(error){return {error:{message:error.message,code:error.code}};}},preview.previewToken);
  record.outcome=outcome;record.after=primary();
  assert.deepEqual(record.after,record.before,'Creating an isolated review cannot modify the primary ledger');
  if(outcome.error)throw new Error(outcome.error.message);
  const result=outcome.result,file=fs.realpathSync(result.databasePath);
  const relative=path.relative(fs.realpathSync(dataRoot),file);assert(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));
  const goodsSql="SELECT id,price,discount,stock,json_extract(payload_json,'$.originalPrice') AS original_price FROM goods ORDER BY id";
  record.isolated={path:file,counts:result.counts,goods:read(file,goodsSql),
    orders:read(file,'SELECT order_no,customer,order_amount,payable_amount,paid_amount,arrears_amount,quantity FROM sales_order ORDER BY id')};
  assert.deepEqual(record.isolated.goods,read(path.join(dataRoot,'business-manager.sqlite'),goodsSql));
  assert.deepEqual(record.isolated.orders,read(path.join(dataRoot,'business-manager.sqlite'),'SELECT order_no,customer,order_amount,payable_amount,paid_amount,arrears_amount,quantity FROM sales_order ORDER BY id'));
  const listed=await page.evaluate(token=>desktopAPI.queryDatabaseList({module:'orderManage',isolatedToken:token,page:1,pageSize:20}),result.token);
  record.visibleRows=listed.rows.map(row=>({orderNo:row.orderNo,orderAmount:row.orderAmount}));
  assert.equal(listed.total,record.isolated.orders.length);
  record.passed=true;
}catch(error){record.error={code:error.code,message:error.message,stack:error.stack};process.exitCode=1;}
finally{try{await app?.close();record.closed=true;}catch(error){record.closeError=error.stack;record.passed=false;process.exitCode=1;}
  record.sourceAfter=source.captureSource(repository);record.sourceStable=record.sourceBefore.sha256===record.sourceAfter.sha256;
  if(!record.sourceStable){record.passed=false;process.exitCode=1;}
  record.completedAt=new Date().toISOString();fs.writeFileSync(output,JSON.stringify(record,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({output,passed:record.passed,sourceStable:record.sourceStable,error:record.error,isolated:record.isolated?.path,visibleRows:record.visibleRows}));}})();
