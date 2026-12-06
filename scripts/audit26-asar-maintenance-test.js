const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),assert=require('node:assert/strict');
if(process.argv.includes('--child')){
  const root=process.argv[process.argv.indexOf('--child')+1],{app}=require('electron');app.setPath('userData',path.join(root,'profile'));
  app.whenReady().then(()=>{
    const fixture=JSON.parse(fs.readFileSync(path.join(root,'fixture.json'),'utf8'));
    const journal=require(process.env.BUSINESS_MANAGER_JOURNAL_PROBE||'../src/shared/maintenance-journal');
    assert.equal(journal.hashFile(fixture.archive),fixture.sha256,'physical ASAR bytes must match the ordinary Node hash');
    assert.equal(journal.safePath(fixture.archive),fs.realpathSync(fixture.archive));
    console.log('ASAR_MAINTENANCE_PASS');app.exit(0);
  }).catch(e=>{console.error(e.stack);app.exit(1);});
}else (async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-audit26-asar-')),directory=path.join(root,'公司 versions','source'),archive=path.join(root,'公司 versions','app.asar');
  fs.mkdirSync(directory,{recursive:true});fs.mkdirSync(path.join(root,'profile'));
  fs.writeFileSync(path.join(directory,'main.js'),'module.exports = "archive fixture";');
  const asar=await import('../vendor/builder-runtime/node_modules/@electron/asar/lib/asar.js');await asar.createPackage(directory,archive);
  fs.writeFileSync(path.join(root,'fixture.json'),JSON.stringify({archive,sha256:crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex')}));
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--child',root],{env,windowsHide:true,encoding:'utf8',timeout:30000});
  process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');assert.equal(r.status,0,'Electron physical archive verification failed');
  console.log('AUDIT26_ASAR_TEST_PASS '+root);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
