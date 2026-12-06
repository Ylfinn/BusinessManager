const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..'),out=fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'business-manager-audit26-cloud-read-'));
const {Miniflare}=require(path.join(root,'scripts/miniflare-test-runtime.js'));
const {unstable_splitSqlQuery:split}=require(path.join(root,'cloud/worker/node_modules/wrangler'));
const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response('isolated')}}",compatibilityDate:'2026-09-30',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],d1Persist:fs.mkdtempSync(path.join(out,'cloud-d1-new-')),r2Buckets:['BACKUPS'],r2Persist:fs.mkdtempSync(path.join(out,'cloud-r2-new-'))});
const results=[];
async function run(id,expected,fn){try {results.push({id,expected,...await fn()});}catch(e){results.push({id,expected,error:e.stack});}}
(async()=>{
const DB=await mf.getD1Database('DB');
for(const f of fs.readdirSync(path.join(root,'cloud/worker/migrations')).filter(f=>f.endsWith('.sql')).sort())for(const s of split(fs.readFileSync(path.join(root,'cloud/worker/migrations',f),'utf8')))await DB.prepare(s).run();
const {handleDashboard}=await import(pathToFileURL(path.join(root,'cloud/worker/src/dashboard.js')));
const now=new Date().toISOString(),token='isolated-token',pepper='isolated-pepper',gen=crypto.randomUUID();
const env={DB,ENVIRONMENT:'development',AUTH_TOKEN_PEPPER:pepper};
await DB.batch([
 DB.prepare("INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES('a','fixture','fixture','salt','hash','recovery','active',?,?,'2099-01-01T00:00:00Z')").bind(now,now),
 DB.prepare("INSERT INTO account_license(account_id,status,perpetual,expires_at,max_devices,cloud_quota_bytes,features_json,update_channel,last_duration_unit,last_duration_value,version,updated_at) VALUES('a','active',0,'2099-01-01T00:00:00Z',3,524288000,'[\"remoteDashboard\",\"backup\"]','stable','day',1,1,?)").bind(now),
 DB.prepare("INSERT INTO cloud_session(id,account_id,family_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at,created_at,updated_at) VALUES('s','a','s',?,'r','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z',?,?)").bind(crypto.createHmac('sha256',pepper).update(token).digest('base64url'),now,now),
 DB.prepare("INSERT INTO dashboard_password_session(session_id,account_id,verified_at,updated_at) VALUES('s','a',?,?)").bind(now,now),
 DB.prepare("INSERT INTO dashboard_tenant(account_id,tenant_slug,status,created_at,updated_at,ledger_generation,synced_revision,last_local_revision) VALUES('a','c-fixture','active',?,?,?,3,3)").bind(now,now,gen)
]);
const snapshot={amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'NGN',queryVersion:4,rows:[{date:'2026-10-01',orderCount:1,paidAmount:'1000.00',salesRep:'Staff'}],total:1,summary:{paidAmount:'1000.00'}};
await DB.prepare("INSERT INTO dashboard_snapshot(account_id,module,payload_json,revision,captured_at) VALUES('a','dailySales',?,3,?)").bind(JSON.stringify(snapshot),now).run();
const request=p=>new Request('https://fixture.test'+p,{headers:{authorization:'Bearer '+token,'x-dashboard-ledger-generation':gen},...(p.includes('query-batch')?{method:'POST',body:JSON.stringify({queries:[{id:'dailySales',module:'dailySales',filters:{currencyCode:'NGN'}}]})}:{})});
const call=async(p,e=env)=>{try{const r=await handleDashboard(request(p),e,p.split('?')[0]);return {status:r.status,body:await r.text(),headers:Object.fromEntries(r.headers)}}catch(e){return{status:e.status,code:e.code,message:e.message}}};
await run('CLOUD-EXPORT-UNSUPPORTED-FILTER','Unsupported mirror sales-representative filter should reject, not download successful empty CSV',async()=>({query:await call('/v1/dashboard/query/dailySales?salesRep=Staff&currencyCode=NGN'),export:await call('/v1/dashboard/export/dailySales?salesRep=Staff&currencyCode=NGN')}));
for(const mode of ['revoke','restore','revoke-batch','restore-batch']){
 await DB.prepare("UPDATE cloud_session SET revoked_at=NULL WHERE id='s'").run();await DB.prepare("UPDATE dashboard_tenant SET ledger_generation=?,ledger_generation_ready=1 WHERE account_id='a'").bind(gen).run();
 let fired=false;
 const wrapped={batch:(...args)=>DB.batch(...args),prepare(sql){
  if(sql.includes('SELECT payload_json AS payloadJson, revision')&&sql.includes('FROM dashboard_snapshot')) return {bind(...args){return{async first(){const row=await DB.prepare(sql).bind(...args).first();if(!fired){fired=true;if(mode.startsWith('revoke'))await DB.prepare("UPDATE cloud_session SET revoked_at=? WHERE id='s'").bind(now).run();else await DB.prepare("UPDATE dashboard_tenant SET ledger_generation=?,ledger_generation_ready=0 WHERE account_id='a'").bind(crypto.randomUUID()).run();}return row;}};}};
  return DB.prepare(sql);
 }};
 await run('CLOUD-QUERY-AFTER-'+mode.toUpperCase(),'An old in-flight mirrored query must reject after its account session or ledger generation changes',async()=>({response:await call(mode.endsWith('-batch')?'/v1/dashboard/query-batch':'/v1/dashboard/query/dailySales?currencyCode=NGN',{...env,DB:wrapped}),injected:fired}));
}
await run('CLOUD-COMPANY-TIMEZONE','Cloud live reference date uses configured Africa/Lagos business zone, not machine America/Los_Angeles',async()=>{
const oldTZ=process.env.TZ,OriginalDate=global.Date;process.env.TZ='America/Los_Angeles';
const fixed=OriginalDate.parse('2026-10-01T00:30:00.000Z');global.Date=class extends OriginalDate {constructor(...args){super(...(args.length?args:[fixed]));}static now(){return fixed;}};
const {createCloudDashboardLiveServer}=require(path.join(root,'src/cloud-dashboard-live-server.js'));
const server=createCloudDashboardLiveServer({port:0,token:'only-test',queryDatabaseBootstrap:async()=>({settings:{amountFormatVersion:2,commissionBusinessTimeZone:'Africa/Lagos'},configs:[{code:'company_name',value:'isolated'}]}),queryDashboardRevision:async()=>1,queryLedgerGeneration:async()=>gen});
try{const s=await server.start();const r=await fetch('http://127.0.0.1:'+s.port+'/remote/dashboard/bootstrap',{headers:{'x-dashboard-live-token':'only-test','x-dashboard-money-format':'2'}});return{expectedDate:'2026-10-01',expectedZone:'Africa/Lagos',actual:await r.json()};}
finally{await server.stop();global.Date=OriginalDate;if(oldTZ===undefined)delete process.env.TZ;else process.env.TZ=oldTZ;}
});

async function extraCheck(id,fn){try{results.push({id,extra:true,passed:true,...await fn()});}catch(error){results.push({id,extra:true,passed:false,error:error.stack});}}
async function resetReadContext(){await DB.batch([DB.prepare("UPDATE cloud_session SET revoked_at=NULL,access_expires_at='2099-01-01T00:00:00Z' WHERE id='s'"),DB.prepare("UPDATE account SET status='active',must_change_password=0 WHERE id='a'"),DB.prepare("UPDATE account_license SET features_json='[\"remoteDashboard\",\"backup\"]' WHERE account_id='a'"),DB.prepare("UPDATE dashboard_tenant SET ledger_generation=?,ledger_generation_ready=1,primary_transfer_id='' WHERE account_id='a'").bind(gen),DB.prepare("DELETE FROM dashboard_mfa_factor WHERE account_id='a'")]);}
for(const mode of ['mfa-enabled','license-feature-removed','primary-transfer','unrelated-login']){
 await extraCheck('read-final-'+mode,async()=>{await resetReadContext();let injected=false;
  const wrapped={batch:(...args)=>DB.batch(...args),prepare(sql){if(sql.includes('SELECT payload_json AS payloadJson, revision')&&sql.includes('FROM dashboard_snapshot'))return{bind(...args){return{async first(){const value=await DB.prepare(sql).bind(...args).first();if(!injected){injected=true;
   if(mode==='mfa-enabled')await DB.prepare("INSERT INTO dashboard_mfa_factor(account_id,secret_ciphertext,enabled,created_at,updated_at) VALUES('a','isolated-test',1,?,?)").bind(now,now).run();
   if(mode==='license-feature-removed')await DB.prepare("UPDATE account_license SET features_json='[]' WHERE account_id='a'").run();
   if(mode==='primary-transfer')await DB.prepare("UPDATE dashboard_tenant SET primary_transfer_id='new-primary' WHERE account_id='a'").run();
   if(mode==='unrelated-login')await DB.prepare("UPDATE account SET auth_revision='other-active-session-login' WHERE id='a'").run();
  }return value;}};}};return DB.prepare(sql);}};
  const response=await call('/v1/dashboard/query-batch',{...env,DB:wrapped});assert(injected);if(mode==='unrelated-login')assert.equal(response.status,200);else assert(response.status>=400);return{response,injected};
 });
}
await extraCheck('unchanged-response-final-revoke',async()=>{await resetReadContext();const first=await call('/v1/dashboard/query-batch');assert.equal(first.status,200);const version=JSON.parse(first.body).version;assert(version);let injected=false;
 const wrapped={batch:(...args)=>DB.batch(...args),prepare(sql){if(sql.includes('tenant_account_id')&&sql.includes('FROM cloud_session s'))return{bind(...args){return{async first(){injected=true;await DB.prepare("UPDATE cloud_session SET revoked_at=? WHERE id='s'").bind(now).run();return DB.prepare(sql).bind(...args).first();}};}};return DB.prepare(sql);}};
 let response;try{const r=await handleDashboard(new Request('https://fixture.test/v1/dashboard/query-batch',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({knownVersion:version,queries:[{id:'dailySales',module:'dailySales',filters:{currencyCode:'NGN'}}]})}),{...env,DB:wrapped},'/v1/dashboard/query-batch');response={status:r.status,body:await r.text()};}catch(e){response={status:e.status,code:e.code}}
 assert(injected);assert.equal(response.status,401);return{response,injected};
});
for(const partial of [false,true])await extraCheck(partial?'partial-export-preserves-total':'empty-supported-export',async()=>{await resetReadContext();
 const payload={module:'mobileOrders',amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'NGN',total:partial?100:0,truncated:partial,rows:partial?[{orderNo:'T1',currencyCode:'NGN',payableAmount:'1000.00'},{orderNo:'T2',currencyCode:'NGN',payableAmount:'2000.00'}]:[],summary:{}};
 await DB.prepare("INSERT INTO dashboard_snapshot(account_id,module,payload_json,revision,captured_at) VALUES('a','mobileOrders',?,3,?) ON CONFLICT(account_id,module) DO UPDATE SET payload_json=excluded.payload_json").bind(JSON.stringify(payload),now).run();
 const response=await call('/v1/dashboard/export/mobileOrders?currencyCode=NGN');assert.equal(response.status,200);assert.equal(response.headers['x-dashboard-export-rows'],partial?'2':'0');assert.equal(response.headers['x-dashboard-export-truncated'],partial?'1':'0');assert.equal(response.headers['x-dashboard-export-total'],partial?'100':'0');return{response};
});

await extraCheck('offline-overview-company-timezone',async()=>{
 await resetReadContext();await DB.prepare("DELETE FROM dashboard_live_probe WHERE account_id='a'").run();
 const bootstrap={companyName:'isolated',businessTimeZone:'Africa/Lagos',referenceDate:'2026-10-08',amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'NGN'};
 await DB.prepare("INSERT INTO dashboard_snapshot(account_id,module,payload_json,revision,captured_at) VALUES('a','dashboardBootstrap',?,3,?) ON CONFLICT(account_id,module) DO UPDATE SET payload_json=excluded.payload_json,captured_at=excluded.captured_at").bind(JSON.stringify(bootstrap),'2026-10-07T23:30:00Z').run();
 const OriginalDate=global.Date;const fixed=OriginalDate.parse('2026-10-07T23:30:00Z');global.Date=class extends OriginalDate{constructor(...args){super(...(args.length?args:[fixed]));}static now(){return fixed;}};
 try{const r=await handleDashboard(new Request('https://fixture.test/v1/dashboard/query-batch',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({queries:[{id:'dailySales',module:'dailySales',filters:{currencyCode:'NGN'}}],overview:{mode:'day',currencyCode:'NGN'}})}),env,'/v1/dashboard/query-batch');const response=await r.json();assert.equal(response.anchorDate,'2026-10-08',JSON.stringify({anchor:response.anchorDate,status:response.status}));return{anchor:response.anchorDate};}
 finally{global.Date=OriginalDate;}
});
for(const mode of ['timezone','date'])await extraCheck('invalid-'+mode+'-must-not-bypass-on-retry',async()=>{
 await resetReadContext();await DB.prepare("DELETE FROM dashboard_live_probe WHERE account_id='a'").run();
 const payload={companyName:'isolated',businessTimeZone:mode==='timezone'?'Invalid/Zone':'Africa/Lagos',referenceDate:mode==='date'?'2026-02-30':'2026-10-08',amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'NGN'};
 await DB.prepare("UPDATE dashboard_snapshot SET payload_json=? WHERE account_id='a' AND module='dashboardBootstrap'").bind(JSON.stringify(payload)).run();
 const first=await call('/v1/dashboard/query-batch'),second=await call('/v1/dashboard/query-batch');assert.equal(first.status,503);assert.equal(second.status,503,JSON.stringify({first,second}));return{first,second};
});
fs.writeFileSync(path.join(out,'cloud-new-probes-results.json'),JSON.stringify(results,null,2));for(const row of results){if(row.extra){assert.equal(row.passed,true,JSON.stringify(row));continue;}assert(!row.error,row.error);if(row.id==='CLOUD-EXPORT-UNSUPPORTED-FILTER')assert(row.export.status>=400);else if(row.id==='CLOUD-COMPANY-TIMEZONE'){assert.equal(row.actual.referenceDate,row.expectedDate);assert.equal(row.actual.businessTimeZone,row.expectedZone);}else{assert(row.injected);assert(row.response.status>=400);}}console.log('AUDIT26_CLOUD_READ_PASS',out);
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>mf.dispose());
