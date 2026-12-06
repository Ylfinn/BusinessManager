const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
process.env.BUSINESS_MANAGER_NSIS_TEST_VERSION='0.1.25';
const helpers=require('./update-nsis-e2e-test');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-archived-upgrades-'));
(async()=>{
  const lease=helpers.lockInstallerTests(),task=helpers.dashboardTaskSnapshot(),results=[];
  try{
    const seven=path.resolve('vendor/builder-runtime/node_modules/electron-winstaller/vendor/7z-x64.exe');
    const asar=await import('../vendor/builder-runtime/node_modules/@electron/asar/lib/asar.js');
    for(const version of ['0.1.19','0.1.20','0.1.21','0.1.22','0.1.23','0.1.24']){
      const archive=path.resolve('dist/release-archive',version),installer=path.join(archive,`BusinessManager-Setup-${version}.exe`),directory=path.join(root,version),application=path.join(directory,'application');
      assert(fs.existsSync(installer));fs.mkdirSync(directory);
      require('../src/release-manifest').assertUpdateManifest(fs.readFileSync(path.join(archive,'latest.yml')),{version,installerName:path.basename(installer),fileSize:fs.statSync(installer).size,
        sha512:crypto.createHash('sha512').update(fs.readFileSync(installer)).digest('base64')});
      for(const args of [['x',installer,'-o'+directory,'-y'],['x',path.join(directory,'$PLUGINSDIR','app-64.7z'),'-o'+application,'-y']]){
        const result=spawnSync(seven,args,{windowsHide:true,encoding:'utf8',timeout:120000});assert.equal(result.status,0,result.stderr||result.stdout);
      }
      const codeHash=crypto.createHash('sha256').update(asar.extractFile(path.join(application,'resources','app.asar'),path.normalize('src/main.js'))).digest('hex');
      const archiveHashes=path.join(archive,'source-hashes.json');
      if(fs.existsSync(archiveHashes))assert.equal(codeHash,JSON.parse(fs.readFileSync(archiveHashes,'utf8'))['src/main.js']);
      assert.equal(JSON.parse(asar.extractFile(path.join(application,'resources/app.asar'),'package.json')).version,version);
      const result=await helpers.scenario('real-archived-'+version,false,version,'slot',{sourceAppRoot:application});
      results.push({...result,installerSha256:helpers.hash(installer),sourceMainSha256:codeHash,sourceArchiveHashAvailable:fs.existsSync(archiveHashes)});
      fs.writeFileSync(path.join(root,'results.json'),JSON.stringify(results,null,2));
    }
    console.log('ARCHIVED_INSTALL_MATRIX_PASS',root);
  }finally{helpers.clearRegistry();assert.deepEqual(helpers.dashboardTaskSnapshot(),task);lease.close();}
})().catch(error=>{console.error(error.stack);console.error('Evidence:',root);process.exitCode=1;});
