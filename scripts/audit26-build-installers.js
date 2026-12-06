const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),output=path.join(root,'dist','audit26-isolated');
const evidence=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-audit26-build-'));
const license=crypto.generateKeyPairSync('ed25519'),release=crypto.generateKeyPairSync('ed25519'),backup=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const b64=key=>Buffer.from(JSON.stringify(key.export({format:'jwk'}))).toString('base64url');
const cloud={required:true,apiBaseUrl:'https://127.0.0.1:9',licenseSigningKeyId:'audit26-isolated',licenseSigningPublicJwk:license.publicKey.export({format:'jwk'}),backupKeyId:'audit26-isolated-backup',backupPublicJwk:backup.publicKey.export({format:'jwk'}),dashboardEnabled:false};
const keysFile=path.join(evidence,'isolated-signing-keys.json');
fs.writeFileSync(keysFile,JSON.stringify({kind:'audit26-isolated-signing-keys',cloud,licensePrivateJwk:license.privateKey.export({format:'jwk'})}),{flag:'wx',mode:0o600});
const buildEnv={...process.env,BUSINESS_MANAGER_NSIS_TEST_OUTPUT:'audit26-isolated',BUSINESS_MANAGER_CLOUD_API_BASE_URL:cloud.apiBaseUrl,
  BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID:cloud.licenseSigningKeyId,BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64:b64(license.publicKey),
  BUSINESS_MANAGER_BACKUP_KEY_ID:cloud.backupKeyId,BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64:b64(backup.publicKey),BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64:b64(release.publicKey)};
const results=[];
const versions=[['bridge',process.env.BUSINESS_MANAGER_ACCEPTANCE_BRIDGE_VERSION||'0.1.27'],
  ...(process.env.BUSINESS_MANAGER_ACCEPTANCE_COMPAT_VERSION?[['v2-compat',process.env.BUSINESS_MANAGER_ACCEPTANCE_COMPAT_VERSION]]:[]),
  ['v2',process.env.BUSINESS_MANAGER_ACCEPTANCE_TARGET_VERSION||'0.1.28']];
if(versions.some(([,version])=>!/^\d+\.\d+\.\d+$/.test(version))||new Set(versions.map(([,version])=>version)).size!==versions.length)throw Error('Invalid isolated versions');
const generated=['business-manager-release.json','update-data-contract.json','electron-builder-release.json'].map(name=>path.join(root,'build','generated',name));
const previous=generated.map(file=>({file,bytes:fs.existsSync(file)?fs.readFileSync(file):null}));
try { for(const [mode,version] of versions){
  const file=path.join(output,`BusinessManagerUpdateE2E-Setup-${version}.exe`);
  if(fs.existsSync(file))throw Error('Refusing to overwrite an existing isolated installer: '+file);
  const log=path.join(evidence,mode+'.log'),fd=fs.openSync(log,'w');
  const result=spawnSync(process.execPath,[path.join(__dirname,'build-nsis-update-e2e.js')],{cwd:root,env:{...buildEnv,BUSINESS_MANAGER_BUILD_MODE:mode,BUSINESS_MANAGER_NSIS_TEST_VERSION:version},windowsHide:true,stdio:['ignore',fd,fd]});fs.closeSync(fd);
  if(result.status!==0)throw Error('Isolated build failed; see '+log);
  results.push({mode,version,file,sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')});
  console.log('AUDIT26_INSTALLER_BUILT '+version);
} } finally { for(const {file,bytes} of previous){if(bytes)fs.writeFileSync(file,bytes);else fs.rmSync(file,{force:true});} }
fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify({passed:true,keysFile,results},null,2));
console.log('AUDIT26_BUILD_RESULT '+path.join(evidence,'result.json'));
