const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {Miniflare}=require('./miniflare-test-runtime');
const {unstable_splitSqlQuery:split}=require('../cloud/worker/node_modules/wrangler');
const {contractForMode}=require('../src/shared/update-data-contract');
const {releaseSignaturePayload,verifyReleaseSignature}=require('../src/update-service');
(async()=>{
  const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("test")}}',compatibilityDate:'2026-01-01',d1Databases:{DB:'release-contract'},r2Buckets:{RELEASES:'release-contract-files'}});
  try{
    const DB=await mf.getD1Database('DB'),RELEASES=await mf.getR2Bucket('RELEASES');
    for(const migration of ['0001_initial.sql','0004_seller_console.sql','0006_release_semver.sql','0021_release_data_contract.sql'])for(const sql of split(fs.readFileSync(path.join(__dirname,'../cloud/worker/migrations',migration),'utf8')))await DB.prepare(sql).run();
    const env={DB,RELEASES,RELEASE_PUBLISH_TOKEN:'local-contract-only'};
    const {handleReleases}=await import('../cloud/worker/src/releases.js');
    const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519'),publicJwk=publicKey.export({format:'jwk'});
    const releases=[];
    for(const [version,mode] of [['0.1.25','bridge'],['0.1.26','v2-compat'],['0.1.27','v2']]){
      const prefix=`releases/stable/${version}`,manifestKey=prefix+'/latest.yml',installerKey=prefix+`/BusinessManager-Setup-${version}.exe`,body=Buffer.from('isolated installer fixture '+version),sha512=crypto.createHash('sha512').update(body).digest('base64');
      await RELEASES.put(installerKey,body);
      await RELEASES.put(manifestKey,`version: ${version}\nfiles:\n  - url: BusinessManager-Setup-${version}.exe\n    sha512: ${sha512}\n    size: ${body.length}\npath: BusinessManager-Setup-${version}.exe\nsha512: ${sha512}\n`);
      const release={version,channel:'stable',platform:'win32',arch:'x64',dataContract:contractForMode(mode),sha512,fileSize:body.length,publishedAt:new Date().toISOString(),manifestUrl:'https://release.test/v1/releases/files/'+encodeURIComponent(manifestKey),installerUrl:'https://release.test/v1/releases/files/'+encodeURIComponent(installerKey)};
      release.signature=crypto.sign(null,Buffer.from(releaseSignaturePayload(release)),privateKey).toString('base64url');
      if(mode==='bridge')release.legacySignature=crypto.sign(null,Buffer.from(releaseSignaturePayload({...release,dataContract:undefined})),privateKey).toString('base64url');
      const request=new Request('https://release.test/v1/releases/publish',{method:'POST',headers:{'content-type':'application/json','x-release-token':env.RELEASE_PUBLISH_TOKEN},body:JSON.stringify({...release,manifestKey,installerKey})});
      assert.equal((await handleReleases(request,env,'/v1/releases/publish')).status,201);releases.push(release);
    }
    for(const [protocol,schema,expected] of [[0,18,'0.1.25'],[2,18,'0.1.25'],[3,18,'0.1.26'],[3,19,'0.1.27']]){
      const headers=protocol?{'x-business-manager-upgrade-protocol':String(protocol),...(schema===19?{'x-business-manager-data-schema':'19'}:{})}:{};
      const result=await (await handleReleases(new Request('https://release.test/v1/releases/latest',{headers}),env,'/v1/releases/latest')).json();
      assert.equal(result.release.version,expected);assert.equal(verifyReleaseSignature(result.release,publicJwk),true);
      assert.equal(result.release.dataContract?.amountFormatVersion,protocol===3?2:protocol===2?1:undefined);
      const feed=await handleReleases(new Request('https://release.test/v1/releases/feed/stable/latest.yml',{headers}),env,'/v1/releases/feed/stable/latest.yml');
      assert.match(await feed.text(),new RegExp('version: '+result.release.version.replaceAll('.','\\.')));
    }
    // When an archived installation is supplied, run its actual verifier too.
    const source=process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP;
    if(source){
      const asar=await import('../vendor/builder-runtime/node_modules/@electron/asar/lib/asar.js');
      const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-old-release-code-'));
      for(const name of ['update-service.js','release-manifest.js','update-compatibility.js'])fs.writeFileSync(path.join(temporary,name),asar.extractFile(path.join(source,'resources','app.asar'),'src/'+name));
      const old=require(path.join(temporary,'update-service.js'));
      const legacy={...releases[0],dataContract:undefined,signature:releases[0].legacySignature};
      assert.equal(old.verifyReleaseSignature(legacy,publicJwk),true);
      assert.equal(old.verifyReleaseSignature(releases[0],publicJwk),false,'the old verifier rejects a modern contract signature, proving the compatibility branch is necessary');
    }
    console.log('RELEASE_UPGRADE_CONTRACT_PASS',source?'archived-verifier':'protocol-fixture');
  }finally{await mf.dispose();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
