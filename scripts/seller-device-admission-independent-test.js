'use strict';
// Actual seller/license handler integration with every cloud migration in fresh
// in-memory SQLite. --source is read-only review/old-source control; default
// executes the current native seller module. No network or genuine data is used.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), vm = require('node:vm'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const project = path.resolve(process.cwd()), args = process.argv.slice(2);
function argument(name) { const i=args.indexOf(name); if(i<0)return ''; if(!args[i+1])throw new Error(name+' requires a value'); return args[i+1]; }
const sourceOverride = argument('--source');
const subjectPath = path.resolve(sourceOverride || path.join(project,'cloud/worker/src/seller-console.js'));
const outputRoot = path.resolve(argument('--output-root') || require('./test-evidence-path').validationPath('seller-device-admission'));
fs.mkdirSync(outputRoot,{recursive:true});
const sha = value=>crypto.createHash('sha256').update(value).digest('hex');
const subjectBytes = fs.readFileSync(subjectPath), subjectSource = subjectBytes.toString('utf8');
assert(Buffer.from(subjectSource,'utf8').equals(subjectBytes),'Subject must preserve exact UTF-8');
const dependencyFiles=['cloud/worker/src/core.js','cloud/worker/src/licenses.js','cloud/worker/src/auth.js','cloud/worker/src/text-search.js','src/shared/account-recovery.js'];
const dependencyHashesBefore=Object.fromEntries(dependencyFiles.map(file=>[file,sha(fs.readFileSync(path.join(project,file)))]));
const migrations=fs.readdirSync(path.join(project,'cloud/worker/migrations')).filter(file=>file.endsWith('.sql')).sort().map(file=>{const bytes=fs.readFileSync(path.join(project,'cloud/worker/migrations',file));return {file:'cloud/worker/migrations/'+file,sha256:sha(bytes),sql:bytes.toString('utf8')};});
let watchdog;
Promise.race([(async()=>{
  const core=await import(pathToFileURL(path.join(project,'cloud/worker/src/core.js')));
  const licenses=await import(pathToFileURL(path.join(project,'cloud/worker/src/licenses.js')));
  let handleSellerConsole, subjectLoader;
  if(!sourceOverride){({handleSellerConsole}=await import(pathToFileURL(subjectPath)));subjectLoader='actual native module';}
  else {
    const auth=await import(pathToFileURL(path.join(project,'cloud/worker/src/auth.js'))),search=await import(pathToFileURL(path.join(project,'cloud/worker/src/text-search.js')));
    const source=subjectSource.replace(/^import[\s\S]*?from\s+["'][^"']+["'];\r?\n/gm,'').replace('export async function handleSellerConsole','async function handleSellerConsole');
    assert(!/^import\b/m.test(source),'All import bindings must be remapped without modifying business logic');
    const context={...core,...auth,effectiveLicenseStatusSql:licenses.effectiveLicenseStatusSql,cloudSearchTerm:search.cloudSearchTerm,crypto:crypto.webcrypto,TextEncoder,TextDecoder,URL,Request,Response};
    vm.runInNewContext(source+'\nglobalThis.subject = handleSellerConsole;',context,{filename:subjectPath});handleSellerConsole=context.subject;subjectLoader='review source body with import/export bindings only remapped to actual current dependencies';
  }
  async function runCase(spec){
    const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');for(const migration of migrations)db.exec(migration.sql);
    function prepared(sql,values=[]){const execute=()=>{const results=db.prepare(sql).all(...values),changes=Number(db.prepare('SELECT changes() AS n').get().n);return {results,meta:{changes:/^\s*SELECT\b/i.test(sql)?0:changes}};};return {sql,bind:(...next)=>prepared(sql,next),first:async column=>{const row=db.prepare(sql).get(...values);return column?row?.[column]??null:row||null;},all:async()=>execute(),run:async()=>execute(),execute};}
    const DB={prepare:sql=>prepared(sql),async batch(statements){db.exec('BEGIN IMMEDIATE');try{const rows=statements.map(statement=>statement.execute());db.exec('COMMIT');return rows;}catch(error){db.exec('ROLLBACK');throw error;}}};
    const now=new Date().toISOString(),token='synthetic-token',pepper='synthetic-pepper',signing=crypto.generateKeyPairSync('ed25519'),keyA=crypto.generateKeyPairSync('ed25519'),keyB=crypto.generateKeyPairSync('ed25519');
    const env={DB,ENVIRONMENT:'development',AUTH_TOKEN_PEPPER:pepper,SELLER_TEST_TOKEN:'synthetic-seller',SELLER_EMAIL:'fixture@example.invalid',LICENSE_SIGNING_PRIVATE_JWK_B64:Buffer.from(JSON.stringify(signing.privateKey.export({format:'jwk'}))).toString('base64url')};
    const sellerRequest=(route,body,method='PATCH')=>new Request('https://offline.invalid'+route,{method,headers:{'content-type':'application/json','x-seller-test-token':'synthetic-seller'},body:JSON.stringify(body)});
    async function seedAccount(id,maxDevices){await DB.batch([
      DB.prepare("INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES(?,?,?,'salt','hash','recovery','active',?,?,'2099-01-01T00:00:00Z')").bind(id,id,id,now,now),
      DB.prepare("INSERT INTO account_license(account_id,status,perpetual,expires_at,max_devices,cloud_quota_bytes,features_json,update_channel,last_duration_unit,last_duration_value,version,updated_at) VALUES(?,'active',0,'2099-01-01T00:00:00Z',?,524288000,'[\"backup\"]','stable','day',1,1,?)").bind(id,maxDevices,now)
    ]);}
    async function seedDevice(id,account,key,status='active'){await DB.prepare("INSERT INTO device(id,account_id,install_id,name,platform,arch,app_version,status,activated_at,last_seen_at,public_key_jwk,deactivated_at,transfer_available_at) VALUES(?,?,?,'Fixture device','win32','x64','0.1.30',?,?,?,?,?,NULL)").bind(id,account,id==='device-a'?'fixture-install-a0001':id==='device-b'?'fixture-install-b0001':'fixture-install-'+id,status,now,now,JSON.stringify(key.publicKey.export({format:'jwk'})),status==='deactivated'?now:null).run();}
    await seedAccount('fixture-account',2);
    await DB.prepare("INSERT INTO cloud_session(id,account_id,family_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at,created_at,updated_at) VALUES('fixture-session','fixture-account','fixture-session',?,'refresh','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z',?,?)").bind(crypto.createHmac('sha256',pepper).update(token).digest('base64url'),now,now).run();
    await seedDevice('device-a','fixture-account',keyA);
    if(spec.mode==='reactivate')await seedDevice('device-b','fixture-account',keyB,'deactivated');
    if(spec.mode==='deactivate-first'){
      await seedDevice('device-b','fixture-account',keyB);
      const route='/v1/seller/devices/device-b/deactivate';const response=await licenses.handleLicenses(sellerRequest(route,{reason:'Synthetic prior deactivation'},'POST'),env,route);assert.equal(response.status,200);
    }
    if(spec.mode==='other-account'){await seedAccount('other-account',4);for(let index=1;index<=3;index++)await seedDevice('other-'+index,'other-account',keyA);}
    const before=await DB.prepare("SELECT version,max_devices,cloud_quota_bytes,status FROM account_license WHERE account_id='fixture-account'").first();
    const route='/v1/seller/accounts/fixture-account/license',reason='Synthetic target plan adjustment',timeline=[];
    let interleaved=false,activation=null,winner=null;
    const racedDB={...DB,prepare(sql){const original=DB.prepare(sql);if(!['activate','reactivate','other-version'].includes(spec.mode)||!sql.includes('FROM account_backup_usage WHERE account_id = ?'))return original;return {...original,bind(...values){const bound=original.bind(...values);return {...bound,async first(column){
      const captured=await bound.first(column);
      if(!interleaved){
        interleaved=true;timeline.push({step:'seller-count-read-before-final-write',activeCount:Number(await DB.prepare("SELECT COUNT(*) AS n FROM device WHERE account_id='fixture-account' AND status='active'").first('n'))});
        if(spec.mode==='other-version'){
          const response=await handleSellerConsole(sellerRequest(route,{expectedVersion:1,maxDevices:3,reason:'Synthetic competing license edit'}),env,route);winner={status:response.status,license:await DB.prepare("SELECT version,max_devices,cloud_quota_bytes,status FROM account_license WHERE account_id='fixture-account'").first()};
        }else{
          const proof={installId:'fixture-install-b0001',deviceName:'Device B',platform:'win32',arch:'x64',appVersion:'0.1.30',proofTimestamp:new Date().toISOString(),proofNonce:crypto.randomBytes(24).toString('base64url')};
          const body={...proof,devicePublicJwk:keyB.publicKey.export({format:'jwk'}),deviceProof:crypto.sign(null,Buffer.from(JSON.stringify(proof)),keyB.privateKey).toString('base64url')};
          const response=await licenses.handleLicenses(new Request('https://offline.invalid/v1/licenses/validate',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)}),env,'/v1/licenses/validate');const payload=await response.json();activation={status:response.status,entitlementIssued:Boolean(payload.entitlement),maxDevices:payload.license?.maxDevices};
        }
        timeline.push({step:'competing-action-finished',activation,winner,activeCount:Number(await DB.prepare("SELECT COUNT(*) AS n FROM device WHERE account_id='fixture-account' AND status='active'").first('n'))});
      }
      return captured;
    } };} };} };
    let seller;
    try{const response=await handleSellerConsole(sellerRequest(route,{expectedVersion:1,maxDevices:spec.limit,reason}),{...env,DB:racedDB},route);const payload=await response.json();seller={status:response.status,ok:payload.ok,maxDevices:payload.license?.maxDevices};}
    catch(error){seller={status:error.status||500,code:error.code||'',message:error.message};}
    const after=await DB.prepare("SELECT version,max_devices,cloud_quota_bytes,status FROM account_license WHERE account_id='fixture-account'").first(),activeCount=Number(await DB.prepare("SELECT COUNT(*) AS n FROM device WHERE account_id='fixture-account' AND status='active'").first('n'));
    const failedAuditCount=Number(await DB.prepare("SELECT COUNT(*) AS n FROM seller_audit WHERE action='license-adjusted' AND reason=?").bind(reason).first('n'));
    let passed;
    if(['activate','reactivate'].includes(spec.mode))passed=activation?.status===200&&activation.entitlementIssued&&seller.status===409&&seller.code==='REVISION_CONFLICT'&&JSON.stringify(before)===JSON.stringify(after)&&activeCount===2&&failedAuditCount===0;
    else if(spec.mode==='other-version')passed=winner?.status===200&&seller.status===409&&seller.code==='REVISION_CONFLICT'&&JSON.stringify(after)===JSON.stringify(winner.license)&&failedAuditCount===0;
    else passed=seller.status===200&&seller.ok&&Number(after.version)===2&&Number(after.max_devices)===spec.limit&&activeCount<=spec.limit&&failedAuditCount===1;
    const result={name:spec.name,passed,mode:spec.mode,requestedMaxDevices:spec.limit,before,after,activeCount,invariantHeld:activeCount<=Number(after.max_devices),seller,activation,winner,interleaved,targetAdjustmentAuditCount:failedAuditCount,timeline,quotaUnchanged:Number(after.cloud_quota_bytes)===524288000,dbClose:()=>db.close()};
    db.close();delete result.dbClose;return result;
  }
  const specs=[
    {name:'legal-new-activation-wins-before-decrease',mode:'activate',limit:1},
    {name:'legal-reactivation-wins-before-decrease',mode:'reactivate',limit:1},
    {name:'no-race-decrease-to-current-active-count',mode:'normal',limit:1},
    {name:'no-race-increase-device-limit',mode:'normal',limit:3},
    {name:'deactivated-device-allows-decrease',mode:'deactivate-first',limit:1},
    {name:'competing-license-version-is-preserved',mode:'other-version',limit:1},
    {name:'other-account-devices-do-not-block-limit',mode:'other-account',limit:1}
  ];
  const cases=[];for(const spec of specs)cases.push(await runCase(spec));
  const result={kind:'independent-seller-device-final-write-admission-regression',generatedAt:new Date().toISOString(),total:cases.length,passed:cases.filter(row=>row.passed).length,cases,subjectPath,subjectLoader,sourceHashes:{before:sha(subjectBytes),loaded:sha(subjectBytes),after:sha(fs.readFileSync(subjectPath))},dependenciesBefore:dependencyHashesBefore,dependenciesAfter:Object.fromEntries(dependencyFiles.map(file=>[file,sha(fs.readFileSync(path.join(project,file)))])),migrations:migrations.map(({file,sha256})=>({file,sha256})),sqliteRuntime:'Node DatabaseSync :memory: with all actual cloud migrations and synchronous atomic batch',testScriptSha256:sha(fs.readFileSync(__filename)),watchdogMs:10000,networkRequestsPerformed:false,productionDatabaseReadOrWritten:false,realAccountDataRead:false,guiExecuted:false,releaseApproval:false,acceptanceEvidence:false,limitations:'Actual Worker handler bodies and migration SQL; archived/candidate seller source remaps only import/export bindings to actual dependencies; trusted test identity, in-memory SQLite and controlled response interleaving, with no live D1/Access/R2/production account.'};
  fs.writeFileSync(path.join(outputRoot,'result.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));assert.equal(result.sourceHashes.before,result.sourceHashes.after);for(const file of dependencyFiles)assert.equal(result.dependenciesBefore[file],result.dependenciesAfter[file]);assert.equal(result.passed,result.total,'All seller-device admission regressions must pass');
})(),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(new Error('Seller-device admission regression exceeded 10 seconds')),10000);})]).catch(error=>{console.error(error.stack||error);process.exitCode=1;}).finally(()=>clearTimeout(watchdog));
