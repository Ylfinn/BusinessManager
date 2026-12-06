const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..'),out=fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'business-manager-audit26-cloud-auth-'));
const {Miniflare}=require(path.join(root,'scripts/miniflare-test-runtime'));const {unstable_splitSqlQuery:split}=require(path.join(root,'cloud/worker/node_modules/wrangler'));
const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response('test')}}",compatibilityDate:'2026-09-30',d1Databases:['DB'],d1Persist:fs.mkdtempSync(path.join(out,'cloud-auth-race-d1-'))});
(async()=>{const DB=await mf.getD1Database('DB');for(const f of fs.readdirSync(path.join(root,'cloud/worker/migrations')).filter(f=>f.endsWith('.sql')).sort())for(const sql of split(fs.readFileSync(path.join(root,'cloud/worker/migrations',f),'utf8')))await DB.prepare(sql).run();
const {handleLicenses}=await import(pathToFileURL(path.join(root,'cloud/worker/src/licenses.js'))),{handleSellerConsole}=await import(pathToFileURL(path.join(root,'cloud/worker/src/seller-console.js')));
const keys=crypto.generateKeyPairSync('ed25519'),now=new Date().toISOString(),token='test-token',pepper='test-pepper';
const env={DB,ENVIRONMENT:'development',AUTH_TOKEN_PEPPER:pepper,LICENSE_KEY_PEPPER:pepper,SELLER_TEST_TOKEN:'test-seller',SELLER_EMAIL:'test@example.test',LICENSE_SIGNING_PRIVATE_JWK_B64:Buffer.from(JSON.stringify(keys.privateKey.export({format:'jwk'}))).toString('base64url')};
const sellerRequest=(p,body,method='POST')=>new Request('https://fixture.test'+p,{method,headers:{'content-type':'application/json','x-seller-test-token':'test-seller'},body:JSON.stringify(body)});
await DB.batch([
 DB.prepare("INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES('a','fixture','fixture','salt','hash','recovery','active',?,?,'2099-01-01T00:00:00Z')").bind(now,now),
 DB.prepare("INSERT INTO account_license(account_id,status,perpetual,expires_at,max_devices,cloud_quota_bytes,features_json,update_channel,last_duration_unit,last_duration_value,version,updated_at) VALUES('a','active',0,'2099-01-01T00:00:00Z',3,524288000,'[\"backup\"]','stable','day',1,1,?)").bind(now),
 DB.prepare("INSERT INTO cloud_session(id,account_id,family_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at,created_at,updated_at) VALUES('s','a','s',?,'r','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z',?,?)").bind(crypto.createHmac('sha256',pepper).update(token).digest('base64url'),now,now),
 DB.prepare("INSERT INTO device(id,account_id,install_id,name,platform,arch,app_version,status,activated_at,last_seen_at,public_key_jwk) VALUES('d','a','test-install-0000001','test','win32','x64','0.1.26','active',?,?,?)").bind(now,now,JSON.stringify(keys.publicKey.export({format:'jwk'})))
]);
const keyResponse=await handleLicenses(sellerRequest('/v1/seller/license-keys',{reason:'audit test only',durationUnit:'day',durationValue:1,maxDevices:3,cloudQuotaBytes:524288000,features:['backup']}),env,'/v1/seller/license-keys');
const licenseKey=(await keyResponse.json()).licenseKey;
const results=[];
for(const action of ['validate','redeem']){
 await DB.prepare("UPDATE account SET status='active' WHERE id='a'").run();await DB.prepare("UPDATE cloud_session SET revoked_at=NULL WHERE id='s'").run();
 const payload={installId:'test-install-0000001',deviceName:'test',platform:'win32',arch:'x64',appVersion:'0.1.26',proofTimestamp:new Date().toISOString(),proofNonce:crypto.randomBytes(24).toString('base64url')};
 const body={...payload,devicePublicJwk:keys.publicKey.export({format:'jwk'}),deviceProof:crypto.sign(null,Buffer.from(JSON.stringify(payload)),keys.privateKey).toString('base64url'),...(action==='redeem'?{licenseKey}:{})};
 let injected=false,suspension;
 const raced={...env,DB:{prepare:sql=>DB.prepare(sql),batch:async stmts=>{if(!injected){injected=true;const r=await handleSellerConsole(sellerRequest('/v1/seller/accounts/a/status',{expectedStatus:'active',status:'suspended',reason:'isolation race suspension'},'PATCH'),env,'/v1/seller/accounts/a/status');suspension={status:r.status,body:await r.json()};}return DB.batch(stmts);}}};
 let response;
 try{const r=await handleLicenses(new Request('https://fixture.test/v1/licenses/'+action,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)}),raced,'/v1/licenses/'+action);const data=await r.json();response={status:r.status,entitlementIssued:!!data.entitlement,licenseStatus:data.license?.status,offlineUntil:data.license?.offlineUntil};}catch(e){response={status:e.status,code:e.code,message:e.message};}
 results.push({action,injected,suspension,response,actualAccount:await DB.prepare("SELECT status FROM account WHERE id='a'").first(),session:await DB.prepare("SELECT revoked_at FROM cloud_session WHERE id='s'").first(),expected:'Suspension wins; no new usable entitlement and account remains suspended'});
}

await DB.prepare("UPDATE account SET status='active' WHERE id='a'").run();await DB.prepare("UPDATE cloud_session SET revoked_at=NULL WHERE id='s'").run();
const key2r=await handleLicenses(sellerRequest('/v1/seller/license-keys',{reason:'isolated second test',durationUnit:'day',durationValue:1,maxDevices:3,cloudQuotaBytes:524288000,features:['backup']}),env,'/v1/seller/license-keys');
const key2=await key2r.json();
const proof2={installId:'test-install-0000001',deviceName:'test',platform:'win32',arch:'x64',appVersion:'0.1.26',proofTimestamp:new Date().toISOString(),proofNonce:crypto.randomBytes(24).toString('base64url')};
const body2={...proof2,licenseKey:key2.licenseKey,devicePublicJwk:keys.publicKey.export({format:'jwk'}),deviceProof:crypto.sign(null,Buffer.from(JSON.stringify(proof2)),keys.privateKey).toString('base64url')};
let competingRedemption;
const racingSeller={...env,DB:{prepare:sql=>DB.prepare(sql),batch:async stmts=>{
const r=await handleLicenses(new Request('https://fixture.test/v1/licenses/redeem',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body2)}),env,'/v1/licenses/redeem');
competingRedemption=r.status;return DB.batch(stmts);}}};
const route='/v1/seller/license-keys/'+key2.id+'/status';const changed=await handleSellerConsole(sellerRequest(route,{status:'disabled',reason:'isolated concurrent disable'},'PATCH'),racingSeller,route).catch(error=>({status:error.status,json:async()=>({code:error.code})}));
results.push({action:'disable-key-after-redemption',competingRedemption,response:{status:changed.status,body:await changed.json()},actualKey:await DB.prepare('SELECT status FROM license_key WHERE id=?').bind(key2.id).first(),audit:await DB.prepare("SELECT action,detail_json FROM seller_audit WHERE target_id=? AND action='license-key-disabled'").bind(key2.id).all(),expected:'Already redeemed key must return conflict and not emit successful disabled audit'});

const assert = require('node:assert/strict');
// Additional AUD07 acceptance: real local D1 with deterministic interleavings.
async function auditExtra(action, fn) {
  try { const detail = await fn(); results.push({action, extra:true, passed:true, ...detail}); }
  catch(error) { results.push({action, extra:true, passed:false, error:error.stack}); }
}
async function resetActive() {
  await DB.batch([DB.prepare("UPDATE account SET status='active',must_change_password=0 WHERE id='a'"),
    DB.prepare("UPDATE cloud_session SET revoked_at=NULL,access_expires_at='2099-01-01T00:00:00Z' WHERE id='s'"),
    DB.prepare("UPDATE account_license SET status='active',expires_at='2099-01-01T00:00:00Z' WHERE account_id='a'"),
    DB.prepare("UPDATE device SET status='active',public_key_jwk=?,deactivated_at=NULL,transfer_available_at=NULL WHERE id='d'").bind(JSON.stringify(keys.publicKey.export({format:'jwk'})))]);
}
function proofFor(installId='test-install-0000001') {
  const p={installId,deviceName:'test',platform:'win32',arch:'x64',appVersion:'0.1.26',proofTimestamp:new Date().toISOString(),proofNonce:crypto.randomBytes(24).toString('base64url')};
  return {...p,devicePublicJwk:keys.publicKey.export({format:'jwk'}),deviceProof:crypto.sign(null,Buffer.from(JSON.stringify(p)),keys.privateKey).toString('base64url')};
}
async function callLicense(body, selectedEnv=env, action='validate', selectedToken=token) {
  try { const r=await handleLicenses(new Request('https://fixture.test/v1/licenses/'+action,{method:'POST',headers:{authorization:'Bearer '+selectedToken,'content-type':'application/json'},body:JSON.stringify(body)}),selectedEnv,'/v1/licenses/'+action);
    const data=await r.json();return {status:r.status,entitlement:!!data.entitlement,version:data.license?.licenseVersion};
  }catch(error){return{status:error.status||500,code:error.code,message:error.message};}
}
async function databaseEvidence() {
  const answer={};for(const table of ['account','cloud_session','account_license','device','license_key','license_redemption','device_nonce'])
    answer[table]=(await DB.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()).results;
  return JSON.stringify(answer);
}
function withWriteHook(hook,{fault=false}={}) {
  let fired=false;const prepared=new WeakMap();
  return {get fired(){return fired},DB:{
    prepare(sql){const s=DB.prepare(sql);return {bind(...args){const b=s.bind(...args);prepared.set(b,sql);return b;},first:(...args)=>s.first(...args),all:(...args)=>s.all(...args),run:(...args)=>s.run(...args)};},
    async batch(statements){if(!fired && statements.some(s=>/INSERT INTO device_nonce/.test(prepared.get(s)||''))){fired=true;await hook();if(fault)statements=[...statements.slice(0,2),DB.prepare('SELECT intentionally_missing_aud07_column FROM account'),...statements.slice(2)];}return DB.batch(statements);}
  }};
}
for(const mode of ['session-expired','device-key','device-status-transfer','license-version','license-expired','old-nonce-with-revoked-session']) {
  await auditExtra('gate-'+mode,async()=>{
    await resetActive();const body=proofFor();
    if(mode==='old-nonce-with-revoked-session')await DB.prepare("INSERT INTO device_nonce(nonce,expires_at,created_at,operation_id) VALUES(?,'2099-01-01T00:00:00Z',?,'old-operation')").bind(body.proofNonce,now).run();
    let expected;
    const hook=withWriteHook(async()=>{
      if(mode==='session-expired')await DB.prepare("UPDATE cloud_session SET access_expires_at='2000-01-01T00:00:00Z' WHERE id='s'").run();
      if(mode==='device-key')await DB.prepare("UPDATE device SET public_key_jwk='{}' WHERE id='d'").run();
      if(mode==='device-status-transfer')await DB.prepare("UPDATE device SET status='deactivated',deactivated_at=?,transfer_available_at='2099-01-01T00:00:00Z' WHERE id='d'").bind(now).run();
      if(mode==='license-version')await DB.prepare("UPDATE account_license SET version=version+1 WHERE account_id='a'").run();
      if(mode==='license-expired')await DB.prepare("UPDATE account_license SET expires_at='2000-01-01T00:00:00Z' WHERE account_id='a'").run();
      if(mode==='old-nonce-with-revoked-session')await DB.prepare("UPDATE cloud_session SET revoked_at=? WHERE id='s'").bind(now).run();
      expected=await databaseEvidence();
    });
    const response=await callLicense(body,{...env,DB:hook.DB});assert(hook.fired,JSON.stringify(response));assert(response.status>=400);assert(!response.entitlement);assert.equal(await databaseEvidence(),expected,'rejected operation wrote partial state');return{response,noPartialWrites:true};
  });
}
await auditExtra('normal-old-session-after-unrelated-login',async()=>{
  await resetActive();const hook=withWriteHook(async()=>DB.prepare("UPDATE account SET auth_revision='unrelated-login-revision' WHERE id='a'").run());
  const response=await callLicense(proofFor(),{...env,DB:hook.DB});assert(hook.fired,JSON.stringify(response));assert.equal(response.status,200,JSON.stringify(response));assert(response.entitlement);return{response};
});
await auditExtra('valid-nonce-replay',async()=>{
  await resetActive();const body=proofFor();const first=await callLicense(body);assert.equal(first.status,200,JSON.stringify(first));const before=await databaseEvidence();
  const second=await callLicense(body);assert.equal(second.status,409);assert.equal(second.code,'DEVICE_PROOF_REPLAYED');assert.equal(await databaseEvidence(),before);return{first,second,noPartialWrites:true};
});
await auditExtra('batch-middle-failure-rolls-back',async()=>{
  await resetActive();const before=await databaseEvidence();const hook=withWriteHook(async()=>{}, {fault:true});
  const response=await callLicense(proofFor(),{...env,DB:hook.DB});assert(hook.fired,JSON.stringify(response));assert(response.status>=400);assert.equal(await databaseEvidence(),before);return{response,noPartialWrites:true};
});
await auditExtra('pause-after-sign-before-reply',async()=>{
  await resetActive();const originalSign=globalThis.crypto.subtle.sign.bind(globalThis.crypto.subtle);let paused=false;
  globalThis.crypto.subtle.sign=async(...args)=>{const signature=await originalSign(...args);if(!paused && args[0]==='Ed25519'){paused=true;await DB.batch([DB.prepare("UPDATE account SET status='suspended' WHERE id='a'"),DB.prepare("UPDATE cloud_session SET revoked_at=? WHERE id='s'").bind(now)]);}return signature;};
  try{const response=await callLicense(proofFor());assert(paused);assert.equal(response.status,403);assert.equal(response.code,'ACCOUNT_SUSPENDED');assert(!response.entitlement);return{response};}
  finally{globalThis.crypto.subtle.sign=originalSign;}
});
await auditExtra('first-pending-redemption-new-device',async()=>{
  const newToken='pending-token';await DB.batch([
    DB.prepare("INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES('pending','pending','pending','salt','hash','recovery','pending',?,?,'2099-01-01T00:00:00Z')").bind(now,now),
    DB.prepare("INSERT INTO cloud_session(id,account_id,family_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at,created_at,updated_at) VALUES('pending-session','pending','',?,'pending-refresh','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z',?,?)").bind(crypto.createHmac('sha256',pepper).update(newToken).digest('base64url'),now,now)]);
  const created=await handleLicenses(sellerRequest('/v1/seller/license-keys',{reason:'pending-first',durationUnit:'day',durationValue:1,maxDevices:3,cloudQuotaBytes:524288000,features:['backup']}),env,'/v1/seller/license-keys');
  const key=await created.json();const response=await callLicense({...proofFor('pending-install-00001'),licenseKey:key.licenseKey},env,'redeem',newToken);
  assert.equal(response.status,200,JSON.stringify(response));assert(response.entitlement);assert.equal((await DB.prepare("SELECT status FROM account WHERE id='pending'").first()).status,'active');return{response};
});

for (const mode of ['redeem-session-expired','redeem-license-changed','redeem-middle-failure','new-device-installed-concurrently','reactivation-transfer-added']) {
  await auditExtra(mode,async()=>{
    await resetActive();const isRedeem=mode.startsWith('redeem-'),body=proofFor(mode==='new-device-installed-concurrently'?'concurrent-install-0001':undefined);
    if(isRedeem){const r=await handleLicenses(sellerRequest('/v1/seller/license-keys',{reason:'extra rollback test',durationUnit:'day',durationValue:1,maxDevices:3,cloudQuotaBytes:524288000,features:['backup']}),env,'/v1/seller/license-keys');body.licenseKey=(await r.json()).licenseKey;}
    if(mode==='reactivation-transfer-added')await DB.prepare("UPDATE device SET status='deactivated',deactivated_at='2000-01-01T00:00:00Z',transfer_available_at=NULL WHERE id='d'").run();
    let expected;const hook=withWriteHook(async()=>{
      if(mode==='redeem-session-expired')await DB.prepare("UPDATE cloud_session SET access_expires_at='2000-01-01T00:00:00Z' WHERE id='s'").run();
      if(mode==='redeem-license-changed')await DB.prepare("UPDATE account_license SET version=version+1 WHERE account_id='a'").run();
      if(mode==='new-device-installed-concurrently')await DB.prepare("INSERT INTO device(id,account_id,install_id,name,platform,arch,app_version,status,activated_at,last_seen_at,public_key_jwk) VALUES('concurrent-device','a',?,'external','win32','x64','0.1.26','active',?,?,?)").bind(body.installId,now,now,JSON.stringify(body.devicePublicJwk)).run();
      if(mode==='reactivation-transfer-added')await DB.prepare("INSERT INTO device_transfer_event(id,account_id,device_id,occurred_at,sequence_in_window,cooldown_seconds,available_at,actor_type,created_at) VALUES('new-transfer','a','d',?,2,300,'2099-01-01T00:00:00Z','customer',?)").bind(now,now).run();
      expected=await databaseEvidence();
    },{fault:mode==='redeem-middle-failure'});
    const response=await callLicense(body,{...env,DB:hook.DB},isRedeem?'redeem':'validate');
    assert(hook.fired,JSON.stringify(response));assert(response.status>=400);assert(!response.entitlement);assert.equal(await databaseEvidence(),expected,'failed action left partial business state');
    return{response,noPartialWrites:true};
  });
}
fs.writeFileSync(path.join(out,'cloud-license-suspension-race-results.json'),JSON.stringify(results,null,2));for(const row of results){if(row.extra){assert.equal(row.passed,true,JSON.stringify(row));continue;}if(row.action==='disable-key-after-redemption'){assert.equal(row.competingRedemption,200);assert.equal(row.response.status,409);assert.equal(row.actualKey.status,'redeemed');assert.equal(row.audit.results.length,0);}else{assert(row.injected);assert.equal(row.suspension.status,200);assert(row.response.status>=400);assert(!row.response.entitlementIssued);assert.equal(row.actualAccount.status,'suspended');}}console.log('AUDIT26_CLOUD_AUTH_PASS',out);
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>mf.dispose());
