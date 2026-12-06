// Mint an isolated, genuinely signed offline lease using Windows safeStorage.
// No production key, cloud endpoint, ledger or installation is accessed.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {app,safeStorage}=require('electron');
const [requestedData,keysFile]=process.argv.slice(2),data=require('../../src/shared/maintenance-journal').safePath(path.resolve(requestedData)),relative=path.relative(fs.realpathSync(os.tmpdir()),data);
if(path.isAbsolute(relative)||relative.startsWith('..')||!relative.startsWith('business-manager-money-install-'))throw Error('An isolated installation data path is required');
app.setPath('userData',data);app.disableHardwareAcceleration();
app.whenReady().then(()=>{
  const keys=JSON.parse(fs.readFileSync(keysFile,'utf8'));
  if(keys.kind!=='audit26-isolated-signing-keys')throw Error('Invalid isolated signing fixture');
  const service=require('../../src/cloud-service').createCloudService({safeStorage,userDataPath:data,appVersion:'0.1.27',config:{cloud:keys.cloud}});
  const now=new Date(),until=new Date(now.getTime()+86400000).toISOString();
  service.secure.account={id:'isolated-audit26-account',username:'isolated-audit26'};
  const payload={iss:'business-manager-cloud',sub:service.secure.account.id,username:service.secure.account.username,
    deviceId:'isolated-device',installId:service.device.installId,status:'active',perpetual:false,licenseExpiresAt:until,offlineUntil:until,
    maxDevices:1,cloudQuotaBytes:0,features:['mobile'],updateChannel:'stable',licenseVersion:1,serverTime:now.toISOString(),iat:Math.floor(now.getTime()/1000),exp:Math.floor(Date.parse(until)/1000)};
  const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const signed=encode({alg:'EdDSA',typ:'JWT',kid:keys.cloud.licenseSigningKeyId})+'.'+encode(payload);
  const token=signed+'.'+crypto.sign(null,Buffer.from(signed),crypto.createPrivateKey({key:keys.licensePrivateJwk,format:'jwk'})).toString('base64url');
  service.saveEntitlement({entitlement:token,license:payload,device:{id:'isolated-device',install_id:service.device.installId}});
  if(!service.verifyEntitlement().valid||!service.status().active||service.status().required!==true)throw Error('Isolated signed authorization was not accepted');
  console.log('AUDIT26_SIGNED_OFFLINE_AUTH_READY');app.quit();
}).catch(error=>{console.error(error.message);app.exit(1);});
