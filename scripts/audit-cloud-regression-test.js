const assert=require("assert/strict");
const fs=require("fs");
const path=require("path");
const vm=require("vm");
const crypto=require("crypto");
const {pathToFileURL}=require("url");
const {Miniflare}=require("./miniflare-test-runtime");
const {createCloudDashboardLiveServer}=require("../src/cloud-dashboard-live-server");
function actualFunction(source,name) {
  const match=new RegExp(`^(?:async )?function ${name}\\(`,"m").exec(source);
  assert(match,`Missing function ${name}`);
  const rest=source.slice(match.index),next=/\n(?:async )?function \w+\(/.exec(rest.slice(1));
  return next?rest.slice(0,next.index+1):rest;
}
(async()=>{
  const {csvCell}=await import(pathToFileURL(path.join(__dirname,"../cloud/worker/src/csv.js")));
  for(const input of ["=1+1","+SUM(A1)","-1+2","@SUM(A1)","\t=1+1","\r\n=1+1","  =1+1","\u0000text"] ) assert(csvCell(input).startsWith('"\''),"Untrusted formula/control text must stay text.");
  assert.equal(csvCell(-1200),"-1200");assert.equal(csvCell("正常商品"),'"正常商品"');
  const {requestRouteTemplate}=await import(pathToFileURL(path.join(__dirname,"../cloud/worker/src/request-log.js")));
  const credential="synthetic-do-not-log-token";
  for(const route of [`/v1/restores/${credential}/download`,`/v1/restores/${credential}/complete/`,`/v1/%72estores/${credential}/download`,`/v1/restores/${credential}/%xx`,`/anything/${credential}`]) {
    for(const method of ["GET","POST","DELETE"]) assert(!requestRouteTemplate(new Request("https://test.example"+route,{method})).includes(credential));
  }
  const mf=new Miniflare({script:"export default {fetch(){return new Response('ok')}}",modules:true,d1Databases:["DB"],compatibilityDate:"2026-07-19"});
  try {
    const DB=await mf.getD1Database("DB");
    const migration=fs.readFileSync(path.join(__dirname,"../cloud/worker/migrations/0014_audit_remediation.sql"),"utf8");
    await DB.prepare("CREATE TABLE account(id TEXT PRIMARY KEY)").run();
    await DB.prepare(migration.slice(0,migration.indexOf(");")+2)).run();
    await DB.prepare("ALTER TABLE dashboard_live_probe ADD COLUMN ledger_generation TEXT NOT NULL DEFAULT ''").run();
    await DB.prepare("CREATE TABLE dashboard_tenant(account_id TEXT PRIMARY KEY,ledger_generation TEXT NOT NULL DEFAULT '')").run();
    await DB.prepare("INSERT INTO account(id) VALUES('a1'),('a2')").run();
    await DB.prepare("INSERT INTO dashboard_tenant(account_id) VALUES('a1'),('a2')").run();
    await DB.prepare("CREATE TABLE dashboard_snapshot(account_id TEXT,module TEXT,revision INTEGER,captured_at TEXT,payload_json TEXT NOT NULL DEFAULT '{}')").run();
    await DB.prepare("INSERT INTO dashboard_snapshot(account_id,module,revision,captured_at) VALUES('a1','goodsManage',42,'2026-09-09T00:00:00.000Z')").run();
    let now=Date.parse("2026-09-09T12:00:00Z"),reachable=false,probes=0,queries=0,pageCount=1;
    class Clock extends Date { constructor(...args){super(...(args.length?args:[now]));}static now(){return now;} }
    const tenant={account_id:"a1",status:"active",tunnel_service_host:"https://primary.example",last_local_revision:42,synced_revision:42,last_heartbeat_at:new Clock().toISOString(),last_synced_at:"2026-09-09T00:00:00.000Z"};
    const source=fs.readFileSync(path.join(__dirname,"../cloud/worker/src/dashboard.js"),"utf8");
    const {liveSupportsDashboardQuery}=await import("../cloud/worker/src/dashboard-query.js");
    let revision=42,bootstrapReads=0,legacyBootstrap=false;
    const server=createCloudDashboardLiveServer({port:0,token:"audit-live-token",
      queryDashboardRevision:async()=>revision,
      queryDatabaseBootstrap:async()=>{bootstrapReads++;return {configs:[{code:"company_name",value:"实时连接回归"}]};},
      queryDatabaseList:async()=>({rows:[{id:1}],total:1}),queryDatabaseStats:async()=>({rows:[],total:0})});
    const running=await server.start();
    try {
      await DB.prepare("INSERT INTO account(id) VALUES('live-probe')").run();
      await DB.prepare("INSERT INTO dashboard_tenant(account_id) VALUES('live-probe')").run();
      const liveContext=vm.createContext({URL,Request,Response,AbortSignal,crypto:crypto.webcrypto,console,
        SECRET_KEYS:/password|secret|token|private|recovery|credential|authsalt|auth_salt/i,CONTACT_KEYS:/^(phone|mobile|address|contact|email)$/i,
        liveSupportsDashboardQuery,nowIso:()=>new Date().toISOString(),ApiError:class extends Error{},
        tenantForAccount:async(env,accountId)=>env.DB.prepare("SELECT * FROM dashboard_tenant WHERE account_id=?").bind(accountId).first(),
        fetch:async(target,options)=>{
          const url=new URL(target);assert.equal(url.origin,"https://audit-primary.example");
          const response=await fetch(`http://127.0.0.1:${running.port}${url.pathname}${url.search}`,options);
          if(legacyBootstrap && url.pathname==="/remote/dashboard/bootstrap" && response.ok){
            const payload=await response.json();delete payload.referenceDate;delete payload.businessTimeZone;return Response.json(payload);
          }
          return response;
        }});
      vm.runInContext(["safeJson","tryLive","sharedLiveProbe","assertLedgerGeneration"].map(name=>actualFunction(source,name)).join("\n")+"\nglobalThis.probe=sharedLiveProbe;globalThis.query=tryLive",liveContext);
      const liveTenant={...tenant,account_id:"live-probe",tunnel_service_host:"https://audit-primary.example"};
      const request=new Request("https://test.example/v1/dashboard/query-batch"),env={DB,DASHBOARD_LIVE_TOKEN:"audit-live-token"};
      const realProbe=await liveContext.probe(request,env,liveTenant);
      assert.equal(realProbe.source,"live","The Worker probe must use the real desktop bootstrap route and response shape.");
      assert.equal(realProbe.local_revision,42);assert.equal(realProbe.business_time_zone,'Africa/Lagos','Desktop bootstrap uses the default company zone, not the OS zone');
      assert.match(realProbe.reference_date,/^\d{4}-\d{2}-\d{2}$/);assert(realProbe.data_at);
      await Promise.all([liveContext.probe(request,env,liveTenant),liveContext.probe(request,env,liveTenant)]);
      assert.equal(bootstrapReads,1,"Multiple browsers must share one live probe in 60 seconds.");
      assert.equal((await liveContext.query(request,env,liveTenant,"goodsManage")).data.rows[0].id,1);
      assert.equal(await liveContext.query(request,{...env,DASHBOARD_LIVE_TOKEN:"invalid"},liveTenant,"dashboardBootstrap"),null);
      revision=41;assert.equal(await liveContext.query(request,env,liveTenant,"dashboardBootstrap"),null,"An older local revision must not replace the current mirror.");
      revision=42;legacyBootstrap=true;
      assert(await liveContext.query(request,env,liveTenant,"dashboardBootstrap"),"A legacy desktop with the existing flat bootstrap remains reachable.");
    } finally {await server.stop();}
    const context=vm.createContext({Date:Clock,URL,URLSearchParams,Request,Response,crypto:crypto.webcrypto,console,
      parseJson:(request)=>request.json(),safeModule:(module)=>module,salesProjectionState:async()=>({generation:"g1"}),
      hmacSha256:async(key,value)=>crypto.createHmac("sha256",key).update(value).digest("hex"),json:(body)=>Response.json(body),
      constantTimeEqual:(left,right)=>left===right,
      nowIso:()=>new Clock().toISOString(),ApiError:class extends Error{},
      tryLive:async()=>{probes++;return reachable?{ok:true,source:"live",localRevision:42,dataAt:new Clock().toISOString(),data:{referenceDate:new Clock().toISOString().slice(0,10)}}:null;},
      moduleEnvelope:async(request)=>{queries++;const page=Number(new URL(request.url).searchParams.get("page")||1);return {ok:true,source:reachable?"live":"mirror",data:{page,pageCount,total:pageCount*50,rows:page<=pageCount?[{id:page}]:[]}};}
    });
    vm.runInContext(["tenantStatus","sharedLiveProbe","queryViewBatch"].map((name)=>actualFunction(source,name)).join("\n")+"\nglobalThis.invoke=queryViewBatch",context);
    const call=async(version,page=1,account=tenant)=> (await context.invoke(new Request("https://test.example/v1/dashboard/query-batch",{method:"POST",body:JSON.stringify({queries:[{id:"goodsManage",module:"goodsManage",page,pageSize:50,filters:{}}],knownVersion:version})}),{DB},account,{})).json();
    const offline=await call();assert.equal(offline.status.source,"mirror");
    const noChange=await call(offline.version);assert(noChange.unchanged);assert.equal(probes,1);
    reachable=true;now+=60001;
    const live=await call(offline.version);assert(!live.unchanged);assert.equal(live.status.source,"live");assert.equal(probes,2);
    const beforeQueries=queries;
    const parallel=await Promise.all([call(live.version),call(live.version),call(live.version)]);
    assert(parallel.every((value)=>value.unchanged));assert.equal(queries,beforeQueries);assert.equal(probes,2);
    reachable=false;now+=60001;
    const disconnected=await call(live.version);assert(!disconnected.unchanged);assert.equal(disconnected.status.source,"mirror");
    const dataAt=disconnected.status.dataAt;now+=60001;
    const checked=await call(disconnected.version);assert(checked.unchanged);assert.equal(checked.status.dataAt,dataAt);assert.notEqual(checked.status.checkedAt,disconnected.status.checkedAt);
    now+=86400000;
    assert(!(await call(checked.version)).unchanged,"Cross-day checks must refresh current-period data.");
    pageCount=2;
    const last=await call(undefined,3);assert.equal(last.modules.goodsManage.data.page,2);assert.equal(last.modules.goodsManage.data.rows[0].id,2);
    const countBefore=probes;
    await call(undefined,1,{...tenant,account_id:"a2"});assert.equal(probes,countBefore+1,"Tenant probe state must be isolated.");
    console.log("AUDIT_CLOUD_REGRESSION_PASS R20 R23 R24 U03");
  } finally {await mf.dispose();}
})().catch((error)=>{console.error(error);process.exitCode=1;});
