'use strict';
// Initially an independent reproduction; after the parent assigned the fix to
// this reviewer, these expanded checks are author regressions. All transport
// stays in memory; no live keys, publisher or R2 writes are used.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),vm=require('node:vm'),Module=require('node:module'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),sourcePath=path.join(__dirname,'promote-release-stable.js'),source=fs.readFileSync(sourcePath,'utf8');
const {releaseSignaturePayload,verifyReleaseSignature}=require('../src/update-service'),contract=require('../src/shared/update-data-contract').contractForMode('v2');
const pair=crypto.generateKeyPairSync('ed25519'),privateJwk=pair.privateKey.export({format:'jwk'}),publicJwk=pair.publicKey.export({format:'jwk'});
const version='9.9.9',origin='https://release-policy.invalid',name='BusinessManager-Setup-'+version+'.exe',bytes=Buffer.from('MZ independent accepted installer fixture');
const sha512=crypto.createHash('sha512').update(bytes).digest('base64'),prefix='releases/internal/v'+version+'/fixture-build';
const url=key=>origin+'/v1/releases/files/'+encodeURIComponent(prefix+'/'+key);
const baseInternal={version,channel:'internal',platform:'win32',arch:'x64',notes:'policy fixture',minimumSupportedVersion:'9.0.0',mandatory:true,
  fileSize:bytes.length,sha512,publishedAt:'2026-10-01T00:00:00.000Z',manifestUrl:url('latest.yml'),installerUrl:url(name),dataContract:contract};
const manifest=Buffer.from(`version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${name}\nsha512: ${sha512}\nreleaseDate: '2026-10-01T00:00:00.000Z'\n`);
const hostRequire=Module.createRequire(sourcePath),observations=[];
const baseEnvironment={BUSINESS_MANAGER_CLOUD_API_BASE_URL:origin,BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL:origin,
  BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN:'fixture-publish-token',BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64:Buffer.from(JSON.stringify(publicJwk)).toString('base64url'),
  BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64:Buffer.from(JSON.stringify(privateJwk)).toString('base64url'),BUSINESS_MANAGER_BUILD_MODE:'v2'};
async function scenario(label,overrides={},expected={},internalOverrides={},invalid=false) {
const internal={...baseInternal,...internalOverrides};internal.signature=crypto.sign(null,Buffer.from(releaseSignaturePayload(internal)),pair.privateKey).toString('base64url');
const published=[],logs=[],requests=[],environment={...baseEnvironment,...overrides};
const context={Buffer,URL,Response,ReadableStream,AbortController,setTimeout,clearTimeout,__dirname:__dirname,
  process:{env:environment,argv:['node',sourcePath],exit(code){throw Error('Promotion exited '+code);}},
  console:{log(...values){logs.push(values.join(' '));},error(...values){logs.push(values.join(' '));}},
  require(name){if(name==='fs')return{existsSync(){return false;},readFileSync(file){if(path.resolve(file)===path.join(root,'package.json'))return JSON.stringify({version});throw Error('Unexpected fixture file read');}};
    if(name==='./release-evidence')return{async validateReleaseEvidence(options){assert.equal(options.phase,'stable');assert.equal(options.version,version);
      if(overrides.REJECT_TEST_EVIDENCE)throw Error('Isolated evidence rejected');
      return{sha512:overrides.TEST_EVIDENCE_SHA512||sha512,fileSize:bytes.length};}};
    return hostRequire(name);},
  async fetch(input,options={}){
    const address=String(input);assert.equal(new URL(address).origin,origin,'No remote calls are allowed');requests.push(address);
    if(options.method==='POST'){published.push(JSON.parse(options.body));return new Response(JSON.stringify({ok:true}),{headers:{'content-type':'application/json'}});}
    if(address.includes('/v1/releases/latest?'))return new Response(JSON.stringify({ok:true,available:true,release:internal}),{headers:{'content-type':'application/json'}});
    const body=address===url('latest.yml')?manifest:address===url(name)?bytes:null;assert(body,'Unexpected fixture request');
    return new Response(body,{headers:{'content-length':String(body.length)}});
  }};
  let failure;try{await new vm.Script(source,{filename:sourcePath}).runInNewContext(context);}catch(error){failure=error;}
  if(invalid){assert(failure,label+' must reject invalid policy');assert.equal(published.length,0,label);assert.equal(requests.length,invalid==='evidence'?0:1,label+' must fail before downloading artifacts');}
  else {
    assert.ifError(failure);assert.equal(published.length,1,label);const result=published[0];
    assert.deepEqual({notes:result.notes,minimumSupportedVersion:result.minimumSupportedVersion,mandatory:result.mandatory},expected,label);
    assert(verifyReleaseSignature(result,publicJwk),label+' must sign the effective policy');assert.equal(result.sha512,sha512);assert.equal(result.installerKey,prefix+'/'+name);
  }
  observations.push({label,invalid,published:published.length,observed:published[0]?{notes:published[0].notes,minimumSupportedVersion:published[0].minimumSupportedVersion,mandatory:published[0].mandatory}:null,logs,passed:true});
}
(async()=>{
  const original={notes:'policy fixture',minimumSupportedVersion:'9.0.0',mandatory:true};
  await scenario('inherit internal policy',{},original);
  await scenario('reject missing or failed release evidence',{REJECT_TEST_EVIDENCE:'1'},{},{},'evidence');
  await scenario('reject a rebuilt internal installer',{TEST_EVIDENCE_SHA512:'different-artifact'},{},{},true);
  await scenario('explicit policy and notes',{BUSINESS_MANAGER_MINIMUM_SUPPORTED_VERSION:'9.1.0',BUSINESS_MANAGER_MANDATORY_UPDATE:'1',BUSINESS_MANAGER_RELEASE_NOTES:'Release notes\nsecond line'},
    {notes:'Release notes\nsecond line',minimumSupportedVersion:'9.1.0',mandatory:true});
  await scenario('explicit false and empty strings',{BUSINESS_MANAGER_MINIMUM_SUPPORTED_VERSION:'',BUSINESS_MANAGER_MANDATORY_UPDATE:'0',BUSINESS_MANAGER_RELEASE_NOTES:''},{notes:'',minimumSupportedVersion:'',mandatory:false});
  await scenario('boolean false text',{BUSINESS_MANAGER_MANDATORY_UPDATE:'false'},{...original,mandatory:false});
  await scenario('boolean true text',{BUSINESS_MANAGER_MANDATORY_UPDATE:'true'},original);
  await scenario('explicit empty mandatory follows publisher false semantics',{BUSINESS_MANAGER_MANDATORY_UPDATE:''},{...original,mandatory:false});
  await scenario('false inherited from internal',{}, {...original,mandatory:false},{mandatory:false});
  await scenario('missing legacy policy fields',{}, {notes:'',minimumSupportedVersion:'',mandatory:false},{notes:undefined,minimumSupportedVersion:undefined,mandatory:undefined});
  await scenario('valid prerelease and build minimum',{BUSINESS_MANAGER_MINIMUM_SUPPORTED_VERSION:'8.1.0-rc.1+build.7'},{...original,minimumSupportedVersion:'8.1.0-rc.1+build.7'});
  for(const value of ['not-version','1.2','01.2.3','1.2.3-01','1.2.3+'+'x'.repeat(40)])await scenario('invalid minimum '+value,{BUSINESS_MANAGER_MINIMUM_SUPPORTED_VERSION:value},{},{},true);
  for(const value of ['yes','2','undefined'])await scenario('invalid boolean '+value,{BUSINESS_MANAGER_MANDATORY_UPDATE:value},{},{},true);
  await scenario('invalid inherited boolean',{}, {},{mandatory:'false'},true);
  await scenario('notes must not be truncated after signing',{BUSINESS_MANAGER_RELEASE_NOTES:'x'.repeat(20001)},{},{},true);
  console.log('RELEASE_PROMOTION_POLICY_PASS',observations.length);
})().catch(error=>{observations.push({passed:false,error:error.message});console.error(error.message);process.exitCode=1;}).finally(()=>{
  const report={at:new Date().toISOString(),source:sourcePath,sourceSha256:crypto.createHash('sha256').update(source).digest('hex'),remoteWritesPerformed:false,
    implementationByReviewer:true,independentApproval:false,passed:observations.every(row=>row.passed),observations};
  const evidenceRoot=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'bm-promotion-policy-'));
  try {
    const evidenceFile=path.join(evidenceRoot,'result.json');
    fs.writeFileSync(evidenceFile,JSON.stringify(report,null,2)+'\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(evidenceFile,'utf8')),report);
  } finally { require('./test-paths').removeDir(evidenceRoot); }
});
