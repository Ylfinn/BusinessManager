'use strict';
// Complete the actual scheduled full backup before repeated process-cold UI
// measurements; do not disable the scheduler or fake its success marker.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ui=require('./fixtures/scale-electron-ui.cjs');
const value=name=>process.argv.find(arg=>arg.startsWith('--'+name+'='))?.slice(name.length+3);
assert(value('fixture')&&value('output-root'),'Required: --fixture=<fixture.json> --output-root=<new evidence directory>');
const fixture=JSON.parse(fs.readFileSync(path.resolve(value('fixture')),'utf8'));
assert.equal(fixture.kind,'native-v2-scale-fixture');assert.equal(fixture.credentials.username,'scale-admin');
const root=path.resolve(value('output-root'));assert(!fs.existsSync(root));fs.mkdirSync(root,{recursive:true});
const report={kind:'actual-scale-backup-preparation',startedAt:new Date().toISOString(),fixture:path.resolve(value('fixture')),
  definition:'Real application full backup preparation, not normal startup or performance acceptance.',passed:false};
const save=()=>fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(report,null,2));
let session;
(async()=>{try{
  save();session=await ui.launchSession(fixture,path.join(root,'application'),{diagnostic:true});report.startup=session.startup;save();
  report.before=await session.page.evaluate(()=>window.nativeDesktopAPI.getAutomaticBackupStatus());save();
  if (report.before.status === 'running') {
    const startedAt = report.before.startedAt, deadline = Date.now() + 4 * 60 * 60 * 1000;
    let status = report.before;
    while (status.status === 'running' && Date.now() < deadline) {
      await ui.delay(1000); status = await session.page.evaluate(()=>window.nativeDesktopAPI.getAutomaticBackupStatus());
      report.observedStatus = status; save();
    }
    assert.equal(status.status,'completed'); assert.equal(status.startedAt,startedAt);
    report.backup = { path: status.lastSuccessful.path, verified: true, skipped: false, warnings: status.warnings || [] };
    report.completedScheduledStatus = status;
  } else report.backup=await session.page.evaluate(()=>window.nativeDesktopAPI.retryAutomaticBackup());
  save();
  assert.equal(report.backup.verified,true);assert.equal(report.backup.skipped,false);assert(!(report.backup.warnings||[]).length);
  report.after=await session.page.evaluate(()=>window.nativeDesktopAPI.getAutomaticBackupStatus());
  assert(fs.existsSync(report.backup.path));
  report.independentSha256=await require('../src/store/backup-native').hashFileStreaming(report.backup.path);
  assert.equal(report.independentSha256,report.after.lastSuccessful.fileSha256);
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(report.backup.path,{readOnly:true});
  try{report.orderCount=Number(db.prepare('SELECT COUNT(*) AS n FROM sales_order').get().n);report.schema=Object.fromEntries(db.prepare("SELECT key,value FROM app_meta WHERE key IN ('amount_format_version','relational_schema_version','ledger_generation')").all().map(row=>[row.key,row.value]));}finally{db.close();}
  assert(report.orderCount>=fixture.options.orders);report.passed=true;
}catch(error){report.error=error.stack;process.exitCode=1;}
finally{await session?.close().catch(error=>{report.closeError=error.stack;report.passed=false;process.exitCode=1;});report.completedAt=new Date().toISOString();save();console.log('SCALE_BACKUP_PREPARATION_RESULT',path.join(root,'result.json'));}})();
