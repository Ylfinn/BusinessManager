const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const project = path.resolve(process.env.REMEDIATION_SOURCE_ROOT || path.join(__dirname, ".."));
const { Miniflare } = require("./miniflare-test-runtime");
const { unstable_splitSqlQuery: split } = require(path.join(project, "cloud/worker/node_modules/wrangler"));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-remediation-cloud-"));
const results = [];
const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('fixture') } }", compatibilityDate: "2026-07-19", compatibilityFlags: ["nodejs_compat"],
  d1Databases: ["DB"], d1Persist: path.join(runRoot, "d1"), r2Buckets: ["BACKUPS"], r2Persist: path.join(runRoot, "r2") });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
async function check(id, name, fn) {
  try { await fn(); results.push({ id, name, passed: true }); }
  catch (error) { results.push({ id, name, passed: false, error: error.stack }); process.exitCode = 1; }
}
async function main() {
  const db = await mf.getD1Database("DB"), bucket = await mf.getR2Bucket("BACKUPS");
  for (const file of fs.readdirSync(path.join(project, "cloud/worker/migrations")).filter((file) => file.endsWith(".sql")).sort()) {
    for (const sql of split(fs.readFileSync(path.join(project, "cloud/worker/migrations", file), "utf8"))) await db.prepare(sql).run();
  }
  const now = new Date().toISOString();
  await db.batch([
    db.prepare("INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES('a','fixture','fixture','salt','hash','recovery','active',?,?,'2099-01-01T00:00:00Z')").bind(now, now),
    db.prepare("INSERT INTO account_license(account_id,status,perpetual,expires_at,max_devices,cloud_quota_bytes,features_json,update_channel,last_duration_unit,last_duration_value,version,updated_at) VALUES('a','active',0,'2099-01-01 20:00:00',3,524288000,'[\"backup\"]','stable','day',1,1,?)").bind(now),
    db.prepare("INSERT INTO device(id,account_id,install_id,name,platform,arch,app_version,status,activated_at,last_seen_at,public_key_jwk) VALUES('device','a','fixture-install-0001','Test','win32','x64','0.1.24','active',?,?,'{}')").bind(now, now)
  ]);
  const baseEnv = { ENVIRONMENT: "test", SELLER_TEST_TOKEN: "seller-fixture", SELLER_EMAIL: "fixture@example.test", DB: db, BACKUPS: bucket };
  const request = (pathname, body, method = "POST") => new Request("https://fixture.example" + pathname, { method, headers: { "x-seller-test-token": "seller-fixture", "content-type": "application/json" }, body: JSON.stringify(body) });
  await check("NGN-LICENSE-RACE", "expiry check cannot overwrite renewal", async () => {
    const { activeLicense } = await import(pathToFileURL(path.join(project,"cloud/worker/src/licenses.js")));
    await db.prepare("UPDATE account_license SET expires_at='2020-01-01T00:00:00Z' WHERE account_id='a'").run();
    let renewed=false;
    const raceDb={prepare(sql){if(sql==="SELECT * FROM account_license WHERE account_id = ?"&&!renewed)return {bind(...args){return {async first(){const old=await db.prepare(sql).bind(...args).first();await db.prepare("UPDATE account_license SET expires_at='2099-01-01T00:00:00Z',version=version+1 WHERE account_id='a'").run();renewed=true;return old;}};}};return db.prepare(sql);}};
    assert.equal((await activeLicense({...baseEnv,DB:raceDb},"a")).status,"active");
    assert.equal((await activeLicense(baseEnv,"a")).status,"active");
  });
  await check("NGN-ACCOUNT-AUDIT", "only winning status mutation writes audit", async () => {
    const {handleSellerConsole}=await import(pathToFileURL(path.join(project,"cloud/worker/src/seller-console.js")));
    let reads=0,release;const ready=new Promise(resolve=>{release=resolve;});
    const raceDb={batch:(...args)=>db.batch(...args),prepare(sql){if(sql==="SELECT id, username, status FROM account WHERE id = ?")return {bind(...args){return {async first(){const row=await db.prepare(sql).bind(...args).first();if(++reads===2)release();await ready;return row;}};}};return db.prepare(sql);}};
    const OriginalDate=global.Date,fixed=Date.now();global.Date=class extends OriginalDate{constructor(...args){super(...(args.length?args:[fixed]));}static now(){return fixed;}};
    try {
      const call=()=>handleSellerConsole(request("/v1/seller/accounts/a/status",{expectedStatus:"active",status:"suspended",reason:"Concurrency regression"},"PATCH"),{...baseEnv,DB:raceDb},"/v1/seller/accounts/a/status").catch(error=>error);
      const answers=await Promise.all([call(),call()]);assert.equal(answers.filter(answer=>answer.status===200).length,1);assert.equal(answers.filter(answer=>answer.code==="REVISION_CONFLICT").length,1);
      assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM seller_audit WHERE action='account-suspended'").first()).n,1);
    } finally {global.Date=OriginalDate;await db.prepare("UPDATE account SET status='active' WHERE id='a'").run();}
  });
  await check("NGN-LICENSE-STATUS", "seller statistics exclude expired idle accounts", async () => {
    const {handleSellerConsole}=await import(pathToFileURL(path.join(project,"cloud/worker/src/seller-console.js")));
    await db.prepare("UPDATE account_license SET expires_at='2020-01-01T00:00:00Z' WHERE account_id='a'").run();
    const response=await handleSellerConsole(new Request("https://fixture.example/v1/seller/dashboard",{headers:{"x-seller-test-token":"seller-fixture"}}),baseEnv,"/v1/seller/dashboard");
    const result=await response.json();assert.equal(result.licenses.active,0);assert.equal(result.licenses.expired,1);
    await db.prepare("UPDATE account_license SET expires_at='2099-01-01T00:00:00Z',version=1 WHERE account_id='a'").run();
  });
  await check("CLOUD-02", "renewal preserves remaining hours across ISO and SQLite timestamps", async () => {
    const {handleLicenses}=await import(pathToFileURL(path.join(project,'cloud/worker/src/licenses.js')));
    const keys=crypto.generateKeyPairSync('ed25519'),token='isolated-renewal-token',pepper='isolated-renewal-pepper';
    const env={...baseEnv,AUTH_TOKEN_PEPPER:pepper,LICENSE_KEY_PEPPER:'isolated-key-pepper',LICENSE_SIGNING_PRIVATE_JWK_B64:b64(keys.privateKey.export({format:'jwk'}))};
    await db.prepare(`INSERT INTO cloud_session(id,account_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at,created_at,updated_at)
      VALUES('renewal-test','a',?,'renewal-refresh','2099-12-31T00:00:00Z','2099-12-31T00:00:00Z',?,?)`)
      .bind(crypto.createHmac('sha256',pepper).update(token).digest('base64url'),now,now).run();
    try {
      for(const expires of ['2099-01-05 20:00:00','2099-01-05T20:00:00.000Z']){
        await db.prepare("UPDATE account_license SET expires_at=?,status='active' WHERE account_id='a'").bind(expires).run();
        const issued=await handleLicenses(request('/v1/seller/license-keys',{reason:'Independent renewal test',durationUnit:'day',durationValue:1,maxDevices:3,cloudQuotaBytes:524288000,features:['backup']}),env,'/v1/seller/license-keys');
        assert.equal(issued.status,201);const card=await issued.json();
        const proof={installId:'fixture-install-0001',deviceName:'Test',platform:'win32',arch:'x64',appVersion:'0.1.24',proofTimestamp:new Date().toISOString(),proofNonce:crypto.randomBytes(24).toString('hex')};
        const body={...proof,devicePublicJwk:keys.publicKey.export({format:'jwk'}),deviceProof:crypto.sign(null,Buffer.from(JSON.stringify(proof)),keys.privateKey).toString('base64url'),licenseKey:card.licenseKey};
        const response=await handleLicenses(new Request('https://fixture.example/v1/licenses/redeem',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)}),env,'/v1/licenses/redeem');
        assert.equal(response.status,200);
        const value=await db.prepare("SELECT expires_at FROM account_license WHERE account_id='a'").first();
        assert.equal(Date.parse(value.expires_at),Date.parse('2099-01-06T20:00:00.000Z'));
        assert.match(value.expires_at,/Z$/);
      }
    } finally {await db.prepare("UPDATE account_license SET expires_at='2099-01-01T00:00:00Z',version=1 WHERE account_id='a'").run();}
  });
  await check("CLOUD-08", "losing version conflict writes no success audit", async () => {
    const { handleSellerConsole } = await import(pathToFileURL(path.join(project, "cloud/worker/src/seller-console.js")));
    let reads = 0, release;
    const bothRead = new Promise((resolve) => { release = resolve; });
    const wrappedDb = { prepare(sql) {
      if (sql !== "SELECT * FROM account_license WHERE account_id = ?") return db.prepare(sql);
      return { bind(...args) { const statement = db.prepare(sql).bind(...args); return { async first() { const row = await statement.first(); reads++; if (reads === 2) release(); await bothRead; return row; } }; } };
    }, batch: (...args) => db.batch(...args) };
    const call = (maxDevices) => handleSellerConsole(request("/v1/seller/accounts/a/license", { reason: "Isolated concurrent adjustment", expectedVersion: 1, maxDevices }, "PATCH"), { ...baseEnv, DB: wrappedDb }, "/v1/seller/accounts/a/license").catch((error) => error);
    const responses = await Promise.all([call(4), call(5)]);
    assert.equal(responses.filter((response) => response.status === 200).length, 1);
    assert.equal(responses.filter((response) => response.code === "REVISION_CONFLICT").length, 1);
    const audit = await db.prepare("SELECT detail_json FROM seller_audit WHERE action='license-adjusted'").all();
    assert.equal(audit.results.length, 1);
    assert.ok(JSON.parse(audit.results[0].detail_json).operationId);
  });
  await check("CLOUD-03", "restored generation can lower revision while old signed messages are rejected", async () => {
    const { handleDashboard } = await import(pathToFileURL(path.join(project, "cloud/worker/src/dashboard.js")));
    const { SYNC_MODULES } = require(path.join(project, "src/cloud-dashboard-sync.js"));
    const keys = crypto.generateKeyPairSync("ed25519");
    const keyJson = JSON.stringify(keys.publicKey.export({ format: "jwk" }));
    const oldGeneration = crypto.randomUUID(), generation = crypto.randomUUID();
    const pepper = "generation-fixture", token = "generation-token";
    const env = { ...baseEnv, AUTH_TOKEN_PEPPER: pepper };
    await db.batch([
      db.prepare("UPDATE device SET public_key_jwk=? WHERE id='device'").bind(keyJson),
      db.prepare("UPDATE account_license SET features_json='[\"remoteDashboard\",\"backup\"]' WHERE account_id='a'"),
      db.prepare("INSERT INTO cloud_session(id,account_id,family_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at,created_at,updated_at) VALUES('generation-session','a','generation-family',?,'refresh','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z',?,?)")
        .bind(crypto.createHmac("sha256", pepper).update(token).digest("base64url"), now, now),
      db.prepare("INSERT INTO dashboard_tenant(account_id,tenant_slug,desktop_public_key,status,created_at,updated_at,ledger_generation,synced_revision,last_local_revision) VALUES('a','c-generation',?,'active',?,?,?,200,200)").bind(keyJson, now, now, oldGeneration),
      db.prepare("INSERT INTO dashboard_snapshot(account_id,module,payload_json,revision,captured_at) VALUES('a','dashboardBootstrap','{\"companyName\":\"Old ledger\"}',200,?)").bind(now)
    ]);
    const { querySalesProjection } = await import(pathToFileURL(path.join(project,"cloud/worker/src/dashboard-sales.js")));
    await db.batch([
      db.prepare("INSERT INTO dashboard_sales_projection_state(account_id,generation,revision,reference_date,daily_from,captured_at,manifest_hash) VALUES('a',?,200,'2026-09-30','2024-10-01',?,?)").bind('sp-'+'a'.repeat(64),now,'a'.repeat(64)),
      db.prepare("INSERT INTO dashboard_sales_period(account_id,scope_key,kind,period,summary_json,row_count,scope_hash) VALUES('a','month:2026-09','month','2026-09','{}',1,?)").bind('a'.repeat(64)),
      db.prepare("INSERT INTO dashboard_sales_item_period(account_id,scope_key,sku_key,name,size,color,sales_qty,sales_amount) VALUES('a','month:2026-09','old-sku','Old sales data','10','NATURE',999,99900)")
    ]);
    assert.ok((await querySalesProjection(env,'a','salesRanking',new URLSearchParams({periodMode:'total'})))?.data?.rows?.length);
    const send = async (pathname, payload) => {
      const proof = { installId: "fixture-install-0001", bodyHash: crypto.createHash("sha256").update(JSON.stringify(payload)).digest("base64url"), proofTimestamp: new Date().toISOString(), proofNonce: crypto.randomBytes(24).toString("base64url") };
      proof.signature = crypto.sign(null, Buffer.from(JSON.stringify({ method: "POST", pathname, ...proof })), keys.privateKey).toString("base64url");
      return handleDashboard(new Request("https://fixture.example" + pathname, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ payload, deviceProof: proof }) }), env, pathname);
    };
    const registered = await send("/v1/dashboard/generation", { ledgerGeneration: generation, previousGeneration: oldGeneration, revision: 100 });
    assert.equal(registered.status, 200);
    let tenant = await db.prepare("SELECT * FROM dashboard_tenant WHERE account_id='a'").first();
    assert.equal(tenant.ledger_generation_ready, 0); assert.equal(tenant.synced_revision, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM dashboard_snapshot WHERE account_id='a'").first()).count, 0);
    const snapshots = Object.fromEntries(["dashboardBootstrap", ...SYNC_MODULES].map((module) => [module, { rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }]));
    snapshots.dashboardBootstrap = { companyName: "Restored ledger" };
    const body = { fullCalibration: true, baseRevision: 0, ledgerGeneration: generation, events: [{ idempotencyKey: "restored-100", revision: 100, snapshots }] };
    assert.equal((await send("/v1/dashboard/sync/batch", body)).status, 200);
    assert.equal(await querySalesProjection(env,'a','salesRanking',new URLSearchParams({periodMode:'total'})),null,"ordinary snapshot calibration must not reveal the previous sales projection while new chunks are pending");
    await assert.rejects(send("/v1/dashboard/heartbeat", { revision: 250, ledgerGeneration: oldGeneration }), { code: "DASHBOARD_GENERATION_CHANGED" });
    await assert.rejects(send("/v1/dashboard/sync/batch", { ...body, ledgerGeneration: oldGeneration }), { code: "DASHBOARD_GENERATION_CHANGED" });
    await assert.rejects(send("/v1/dashboard/generation", { ledgerGeneration: oldGeneration, previousGeneration: "", revision: 250 }), { code: "DASHBOARD_GENERATION_CHANGED" });
    tenant = await db.prepare("SELECT * FROM dashboard_tenant WHERE account_id='a'").first();
    assert.equal(tenant.ledger_generation, generation); assert.equal(tenant.synced_revision, 100); assert.equal(tenant.ledger_generation_ready, 1);
    const { handleBackups } = await import(pathToFileURL(path.join(project, "cloud/worker/src/backups.js")));
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const backupEnv = { ...env, BACKUP_KEY_ID: "generation-key" };
    const sendBackup = (pathname, body, extra = {}) => handleBackups(new Request("https://fixture.example" + pathname, {
      method: extra.method || "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(extra.headers || {}) },
      body: extra.raw || JSON.stringify(body)
    }), backupEnv, pathname);
    const localDate = new Date().toISOString().slice(0, 10);
    const uploadedIds = [];
    for (const ledgerGeneration of [generation, crypto.randomUUID()]) {
      const raw = Buffer.from("isolated ledger generation " + ledgerGeneration), key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(Buffer.from("BMCLOUD-AES256-GCM-CHUNKED-V1:0"));
      const encrypted = Buffer.concat([cipher.update(require("node:zlib").gzipSync(raw)), cipher.final()]);
      const chunk = { index: 0, size: encrypted.length, sha256: crypto.createHash("sha256").update(encrypted).digest("base64url"), iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url") };
      const beginBody = { installId: "fixture-install-0001", localDate, ledgerGeneration, appVersion: "0.1.24", schemaVersion: 16, originalBytes: raw.length, expectedBytes: encrypted.length, chunkCount: 1,
        wrappedKey: crypto.publicEncrypt({ key: rsa.publicKey, oaepHash: "sha256", padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, key).toString("base64url"), keyVersion: "generation-key" };
      const begin = await (await sendBackup("/v1/backups/begin", beginBody)).json();
      assert.equal(begin.ledgerGeneration, ledgerGeneration); assert.ok(!begin.duplicate); uploadedIds.push(begin.uploadId);
      await sendBackup(`/v1/backups/${begin.uploadId}/chunks/0`, null, { method: "PUT", raw: encrypted, headers: { "content-type": "application/octet-stream", "x-backup-sha256": chunk.sha256 } });
      await sendBackup(`/v1/backups/${begin.uploadId}/complete`, { chunks: [chunk] });
      const repeated = await (await sendBackup("/v1/backups/begin", beginBody)).json();
      assert.equal(repeated.duplicate, true); assert.equal(repeated.uploadId, begin.uploadId);
    }
    assert.notEqual(uploadedIds[0], uploadedIds[1]);
    const generationBackups = (await db.prepare("SELECT id,local_date,ledger_generation FROM cloud_backup WHERE id IN (?,?)").bind(...uploadedIds).all()).results;
    assert.equal(generationBackups.length, 2); assert.equal(generationBackups[0].local_date, generationBackups[1].local_date);
  });
  await check("CLOUD-05", "only an updated active replacement may take over a deactivated primary", async () => {
    const { handleDashboard } = await import(pathToFileURL(path.join(project, "cloud/worker/src/dashboard.js")));
    const old = crypto.generateKeyPairSync("ed25519"), next = crypto.generateKeyPairSync("ed25519");
    const oldKey = JSON.stringify(old.publicKey.export({ format: "jwk" })), nextKey = JSON.stringify(next.publicKey.export({ format: "jwk" }));
    const oldTunnel = crypto.randomUUID(), nextTunnel = crypto.randomUUID();
    await db.batch([
      db.prepare("UPDATE device SET public_key_jwk=?,status='active' WHERE id='device'").bind(oldKey),
      db.prepare("UPDATE dashboard_tenant SET desktop_public_key=?,tunnel_id=?,tunnel_service_host=?,live_token_ciphertext='',live_token_hash='' WHERE account_id='a'").bind(oldKey,oldTunnel,`https://${oldTunnel}.cfargotunnel.com`),
      db.prepare("INSERT INTO device(id,account_id,install_id,name,platform,arch,app_version,status,activated_at,last_seen_at,public_key_jwk) VALUES('replacement','a','replacement-install-0001','Replacement','win32','x64','0.1.24','active',?,?,?)").bind(now,now,nextKey)
    ]);
    const env = { ...baseEnv, AUTH_TOKEN_PEPPER: "generation-fixture", PASSWORD_PEPPER: "fixture", CLOUDFLARE_ACCOUNT_ID: "fixture", CLOUDFLARE_TUNNEL_API_TOKEN: "fixture", DASHBOARD_ROOT_DOMAIN: "dashboard.test" };
    const send = async (payload, privateKey = next.privateKey, installId = "replacement-install-0001", pathname = "/v1/dashboard/provision") => {
      const proof = { installId, bodyHash: crypto.createHash("sha256").update(JSON.stringify(payload)).digest("base64url"), proofTimestamp: new Date().toISOString(), proofNonce: crypto.randomBytes(24).toString("base64url") };
      proof.signature = crypto.sign(null,Buffer.from(JSON.stringify({ method: "POST", pathname, ...proof })),privateKey).toString("base64url");
      return handleDashboard(new Request("https://fixture.example"+pathname,{ method:"POST", headers:{ authorization:"Bearer generation-token","content-type":"application/json" },body:JSON.stringify({payload,deviceProof:proof}) }),env,pathname);
    };
    const payload = { installId: "replacement-install-0001", ledgerProtocolVersion: 1 };
    await assert.rejects(send(payload), { code: "DASHBOARD_PRIMARY_DEVICE_CONFLICT" });
    await db.prepare("UPDATE device SET status='deactivated' WHERE id='device'").run();
    await assert.rejects(send({ installId: payload.installId }), { code: "DASHBOARD_DESKTOP_UPDATE_REQUIRED" });
    const originalFetch = global.fetch, calls = [];
    global.fetch = async (url, options = {}) => {
      const parsed = new URL(url); assert.equal(parsed.origin,"https://api.cloudflare.com");
      calls.push({ path: parsed.pathname, method: options.method || "GET" });
      return Response.json({ success: true, result: parsed.pathname.endsWith("/token") ? "fixture-tunnel-token" : options.method === "POST" ? { id: nextTunnel } : {} });
    };
    try {
      const response = await send(payload); assert.equal(response.status,200);
      const row = await db.prepare("SELECT * FROM dashboard_tenant WHERE account_id='a'").first();
      assert.equal(row.desktop_public_key,nextKey); assert.equal(row.tunnel_id,nextTunnel); assert.equal(row.ledger_generation_ready,0);
      assert.equal(row.retired_tunnel_id,""); assert.ok(calls.some((call)=>call.method==="DELETE"&&call.path.endsWith(oldTunnel)));
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM dashboard_access_audit WHERE action='primary-device-transferred'").first()).count,1);
      await assert.rejects(send({revision:300},old.privateKey,"fixture-install-0001","/v1/dashboard/heartbeat"),{code:"DASHBOARD_DEVICE_NOT_ACTIVE"});
    } finally { global.fetch=originalFetch; }
    const {cleanupRetiredDashboardTunnels}=await import(pathToFileURL(path.join(project,"cloud/worker/src/dashboard.js")));
    for (const failure of ["binding", "unknown-create", "late-commit", "response-lost"]) {
      await db.prepare("DELETE FROM rate_limit").run();
      await db.prepare("UPDATE dashboard_tenant SET tunnel_id='',tunnel_service_host='',live_token_ciphertext='',live_token_hash='' WHERE account_id='a'").run();
      const tunnel=crypto.randomUUID();let resourceName="",deleted=false,deleteFails=true,bindPrepared=false;
      const realDb=env.DB;
      global.fetch=async(url,options={})=>{
        if(options.method==="POST"){resourceName=JSON.parse(options.body).name;if(failure==="unknown-create")throw new Error("CREATE_RESPONSE_LOST");return Response.json({success:true,result:{id:tunnel}});}
        if(options.method==="DELETE"){if(deleteFails){deleteFails=false;throw new Error("DELETE_RETRY");}deleted=true;return Response.json({success:true,result:{}});}
        if(options.method==="PUT"&&failure==="late-commit"){
          await db.prepare("UPDATE dashboard_tunnel_operation SET expires_at='2020-01-01' WHERE tunnel_id=?").bind(tunnel).run();
          await cleanupRetiredDashboardTunnels({...env,DB:db},"a");
        }
        return Response.json({success:true,result:String(url).includes("?name=")?[{id:tunnel,name:resourceName}]:String(url).endsWith("/token")?"fixture-token":{}});
      };
      env.DB={prepare(sql){if(sql.includes("UPDATE dashboard_tenant SET tunnel_id = ?"))bindPrepared=true;return db.prepare(sql);},async batch(statements){if(bindPrepared){bindPrepared=false;if(failure==="binding")throw new Error("BINDING_FAILED");if(failure==="response-lost"){await db.batch(statements);throw new Error("COMMIT_RESPONSE_LOST");}}return db.batch(statements);}};
      try {
        await assert.rejects(send(payload));
        const operation=await db.prepare("SELECT * FROM dashboard_tunnel_operation WHERE resource_name=?").bind(resourceName).first();assert(operation);
        await cleanupRetiredDashboardTunnels({...env,DB:db},"a");await cleanupRetiredDashboardTunnels({...env,DB:db},"a");
        if(failure==="response-lost"){assert.equal(operation.status,"bound");assert.equal(deleted,false);assert.equal((await db.prepare("SELECT tunnel_id FROM dashboard_tenant WHERE account_id='a'").first()).tunnel_id,tunnel);}
        else {assert.equal(deleted,true);assert.equal(await db.prepare("SELECT id FROM dashboard_tunnel_operation WHERE resource_name=?").bind(resourceName).first(),null);assert.equal((await db.prepare("SELECT tunnel_id FROM dashboard_tenant WHERE account_id='a'").first()).tunnel_id,"");}
      } finally {env.DB=realDb;global.fetch=originalFetch;}
    }
    // The following independent backup checks use the original fixture device.
    await db.prepare("UPDATE device SET status='active' WHERE id='device'").run();
  });
  await check("CLOUD-04", "rewrap race keeps immutable manifest and conditional audit consistent", async () => {
    const { handleBackups } = await import(pathToFileURL(path.join(project, "cloud/worker/src/backups.js")));
    const old = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }), next = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const raw = crypto.randomBytes(32);
    const wrapped = crypto.publicEncrypt({ key: old.publicKey, oaepHash: "sha256", padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, raw).toString("base64url");
    const prefix = "accounts/a/devices/device/backups/test";
    const manifest = { format: "BMCLOUD-AES256-GCM-CHUNKED-V1", wrappedKey: wrapped, keyVersion: "old", originalBytes: 100, storedBytes: 100,
      chunks: [{ index: 0, size: 100, sha256: "x".repeat(43), iv: "x".repeat(16), tag: "x".repeat(22) }] };
    await db.prepare("INSERT INTO cloud_backup(id,account_id,device_id,local_date,app_version,schema_version,original_bytes,stored_bytes,chunk_count,wrapped_key,key_version,manifest_json,object_prefix,health_status,retained_class,created_at) VALUES('backup','a','device','2026-09-29','0.1.24',16,100,100,1,?,'old',?,?,'healthy','daily',?)").bind(wrapped, JSON.stringify(manifest), prefix, now).run();
    await bucket.put(prefix + "/manifest.json", JSON.stringify(manifest));
    await bucket.put(prefix + "/chunks/000000.bin", Buffer.alloc(100), { customMetadata: { sha256: "x".repeat(43) } });
    let firstWritten, releaseFirst, writes = 0;
    const wrote = new Promise((resolve) => { firstWritten = resolve; }), wait = new Promise((resolve) => { releaseFirst = resolve; });
    const env = { ...baseEnv, BACKUP_KEY_ID: "next", BACKUP_PRIVATE_JWK_B64: b64(next.privateKey.export({ format: "jwk" })), BACKUP_PUBLIC_JWK_B64: b64(next.publicKey.export({ format: "jwk" })), BACKUP_PRIVATE_JWKS_B64: b64({ old: old.privateKey.export({ format: "jwk" }) }), BACKUPS: {
      get: (...args) => bucket.get(...args), head: (...args) => bucket.head(...args), delete: (...args) => bucket.delete(...args),
      put: async (...args) => { const n = ++writes; const value = await bucket.put(...args); if (n === 1) { firstWritten(); await wait; } return value; }
    } };
    const call = () => handleBackups(request("/v1/seller/backups/backup/rewrap", { reason: "Isolated concurrent key rotation" }), env, "/v1/seller/backups/backup/rewrap");
    const first = call(); await wrote; const second = await call(); releaseFirst(); const firstResult = await first;
    assert.equal(firstResult.status, 200); assert.equal(second.status, 200);
    const saved = await db.prepare("SELECT * FROM cloud_backup WHERE id='backup'").first();
    assert.equal(await (await bucket.get(saved.manifest_object_key)).text(), saved.manifest_json);
    assert.equal(await (await bucket.get(prefix + "/manifest.json")).text(), JSON.stringify(manifest));
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM seller_audit WHERE action='backup-key-rewrapped'").first()).count, 1);
    assert.equal((await (await call()).json()).changed, false);
    const keys = (await bucket.list({ prefix: prefix + "/manifests/" })).objects;
    assert.equal(keys.length, 1, "losing attempt must remove its orphan object");
    const third = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const thirdEnv = { ...env, BACKUP_KEY_ID: "third", BACKUP_PRIVATE_JWK_B64: b64(third.privateKey.export({ format: "jwk" })), BACKUP_PUBLIC_JWK_B64: b64(third.publicKey.export({ format: "jwk" })), BACKUP_PRIVATE_JWKS_B64: b64({ next: next.privateKey.export({ format: "jwk" }) }), BACKUPS: bucket };
    let readFailure = true;
    const failedReadEnv = { ...thirdEnv, BACKUPS: { get: async (key) => { if (readFailure && key.includes("/manifests/") && key !== saved.manifest_object_key) { readFailure = false; throw new Error("Injected R2 readback failure"); } return bucket.get(key); },
      put: (...args) => bucket.put(...args), head: (...args) => bucket.head(...args), delete: (...args) => bucket.delete(...args) } };
    await assert.rejects(handleBackups(request("/v1/seller/backups/backup/rewrap", { reason: "Injected readback fault" }), failedReadEnv, "/v1/seller/backups/backup/rewrap"), /Injected R2/);
    assert.equal((await bucket.list({ prefix: prefix + "/manifests/" })).objects.length, 1);
    let unknownCommit = false, delayedStatements;
    const unknownEnv = { ...thirdEnv, DB: {
      prepare(sql) {
        if (unknownCommit && sql.startsWith("SELECT * FROM cloud_backup WHERE id = ? AND deleted_at")) return { bind() { return { first: async () => { throw new Error("Injected unavailable commit readback"); } }; } };
        return db.prepare(sql);
      },
      batch: async (statements) => { delayedStatements = statements; unknownCommit = true; throw new Error("Injected unknown commit outcome"); }
    } };
    await assert.rejects(handleBackups(request("/v1/seller/backups/backup/rewrap", { reason: "Injected commit transport fault" }), unknownEnv, "/v1/seller/backups/backup/rewrap"), /Injected unavailable/);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM backup_manifest_operation").first()).count, 1);
    await db.prepare("UPDATE backup_manifest_operation SET expires_at=?").bind(new Date(Date.now()-1).toISOString()).run();
    const { cleanupBackups } = await import(pathToFileURL(path.join(project,"cloud/worker/src/backups.js")));
    await cleanupBackups(thirdEnv);
    assert.equal((await bucket.list({ prefix: prefix + "/manifests/" })).objects.length, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM backup_manifest_operation").first()).count, 0);
    const delayed = await db.batch(delayedStatements);
    assert.equal(delayed[0].meta.changes, 0, "expired operation cannot commit after cleanup");
    assert.equal((await db.prepare("SELECT manifest_object_key FROM cloud_backup WHERE id='backup'").first()).manifest_object_key, saved.manifest_object_key);
  });
}
main().catch((error) => { results.push({ id: "HARNESS", passed: false, error: error.stack }); process.exitCode = 1; }).finally(async () => {
  await mf.dispose();
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ project, results }, null, 2));
  for (const result of results) console.log(`${result.passed ? "PASS" : "FAIL"} ${result.id} ${result.name || ""}${result.passed ? "" : "\n" + result.error}`);
  console.log(`Evidence: ${runRoot}`);
});
