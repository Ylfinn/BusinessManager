const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const Module = require("module");
const { Miniflare } = require("./miniflare-test-runtime");
const { unstable_splitSqlQuery: splitSqlQuery } = require("../cloud/worker/node_modules/wrangler");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-sales-projection-"));
process.env.BUSINESS_MANAGER_USER_DATA = root;
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => root } };
  return originalLoad.call(this, request, parent, isMain);
};

(async () => {
  const protocol = await import("../src/shared/dashboard-sales-protocol.mjs");
  const store = require("../src/store");
  const seed = JSON.parse(JSON.stringify(require("../src/shared/seed-data")));
  await store.saveState(seed);
  const source = await store.createDashboardSalesProjection({ referenceDate: "2026-09-07" });
  assert.equal(source.manifest.dailyFrom, "2024-10-01");
  for (const scope of source.manifest.scopes.slice(0, 6)) {
    const expected = await store.queryDatabaseStats({ module: "salesRanking", filters: { periodMode: scope.kind, period: scope.period } });
    const rows = scope.chunkHashes.flatMap((_hash, index) => source.readChunk(scope.key, index));
    assert.equal(rows.length, expected.rows.length);
    assert.equal(rows.reduce((n, row) => n + row.salesQty, 0), expected.rows.reduce((n, row) => n + row.salesQty, 0));
    assert.equal(rows.reduce((n, row) => n + row.salesAmount, 0), expected.rows.reduce((n, row) => n + row.salesAmount, 0));
    if (rows.length) {
      const last=rows.at(-1);
      const anchored=await store.queryDatabaseStats({module:"salesRanking",page:1,pageSize:1,filters:{periodMode:scope.kind,period:scope.period,rankAnchor:JSON.stringify([last.name,last.size,last.color])}});
      assert.equal(anchored.rows[0].name,last.name);
      assert.equal(anchored.anchorRank,rows.length);
    }
  }
  source.close();
  const { CloudDashboardSalesSync } = require("../src/cloud-dashboard-sales-sync");
  const uploadedAccounts = [];
  const cloud = { secure: { account: { id: "a" }, accessToken: "test" }, dashboardRequest: async () => {
    uploadedAccounts.push(cloud.secure.account.id); return { committed: true };
  } };
  const cached = new CloudDashboardSalesSync({ cloudService: cloud, minimumIntervalMs: 0,
    createSource: async () => ({ manifest: { hash: "a".repeat(64), revision: 1, referenceDate: "2026-09-07" }, close() {} }) });
  await cached.sync(1,"2026-09-07");
  cloud.secure.account.id="b";
  await cached.sync(1,"2026-09-07");
  await cached.sync(1,"2026-09-07",null);
  assert.deepEqual(uploadedAccounts,["a","b","b"],"Account switches and a missing remote projection must invalidate the cache.");
  cached.reset();
  cached.createSource=async()=>{cloud.secure.account.id="c";return {manifest:{hash:"a".repeat(64),revision:1,referenceDate:"2026-09-07"},close(){}};};
  await assert.rejects(cached.sync(1,"2026-09-07"),/账号已切换/);
  assert.equal(uploadedAccounts.length,3,"A snapshot cannot be sent after its account changes.");
  const { CloudDashboardSync } = require("../src/cloud-dashboard-sync");
  const transitionCalls=[];
  const switchingCloud={secure:{account:{id:"a"},accessToken:"token"},enabled:()=>true,
    request:async()=>({syncedRevision:0,snapshots:[]}),
    dashboardRequest:async(path,options)=>{
      transitionCalls.push({account:switchingCloud.secure.account.id,sales:Boolean(options.json.salesProjection)});
      if(path.endsWith("sync/batch")&&!options.json.salesProjection) switchingCloud.secure.account.id="b";
      return {ok:true};
    }};
  const switchingSync=new CloudDashboardSync({cloudService:switchingCloud,queryDashboardRevision:async()=>0,
    queryDatabaseList:async()=>({rows:[],total:0}),queryDatabaseStats:async()=>({rows:[],total:0}),
    outboxPending:async()=>[],outboxMarkSent:async()=>{},outboxRecordFailure:async()=>{},
    createSalesProjection:async()=>{throw new Error("Old flush must not collect the new account's projection.");},salesMinimumIntervalMs:0});
  await switchingSync.flush();
  assert(transitionCalls.length && transitionCalls.every(call=>call.account==="a"&&!call.sales),"An account change during legacy upload must stop the remaining old flush.");

  const mf = new Miniflare({ modules: true, modulesRules: [{ type: "ESModule", include: ["**/*.js", "**/*.mjs"] }],
    scriptPath: path.join(process.cwd(), "cloud/worker/src/__sales-test.js"),
    script: `import { syncSalesProjection, querySalesProjection } from './dashboard-sales.js';
      export default { async fetch(request, env) { try {
        const native=env.DB, cost={reads:0,writes:0};
        const note=(result)=>{cost.reads+=Number(result.meta?.rows_read||0);cost.writes+=Number(result.meta?.rows_written||0);return result;};
        const wrap=(statement)=>({native:statement,bind(...args){return wrap(statement.bind(...args));},
          async first(){return note(await statement.all()).results[0]||null;},async all(){return note(await statement.all());},async run(){return note(await statement.run());}});
        env={...env,DB:{prepare(sql){return wrap(native.prepare(sql));},async batch(items){const result=await native.batch(items.map(item=>item.native));result.forEach(note);return result;}}};
        const url = new URL(request.url); const account = request.headers.get('x-account') || 'a';
        const result=request.method === 'POST' ? await syncSalesProjection(env, account, await request.json(), env.DB.prepare('INSERT INTO nonce(id) VALUES (?)').bind(crypto.randomUUID()))
          : await querySalesProjection(env, account, url.pathname.slice(1), url.searchParams);
        return Response.json(result,{headers:{'x-test-reads':String(cost.reads),'x-test-writes':String(cost.writes)}});
      } catch (error) { return Response.json({error: error.code || error.message}, {status:error.status || 500}); } } };`,
    compatibilityDate: "2026-07-19", compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"] });
  try {
    const db = await mf.getD1Database("DB");
    await db.batch([db.prepare("CREATE TABLE account(id TEXT PRIMARY KEY)"), db.prepare("CREATE TABLE nonce(id TEXT PRIMARY KEY)"), db.prepare("INSERT INTO account VALUES ('a'),('b')")]);
    for (const sql of splitSqlQuery(fs.readFileSync(path.join(process.cwd(), "cloud/worker/migrations/0013_dashboard_sales_projection.sql"), "utf8"))) await db.prepare(sql).run();
    for (const sql of splitSqlQuery(fs.readFileSync(path.join(process.cwd(), "cloud/worker/migrations/0020_dashboard_money_v2.sql"), "utf8"))) await db.prepare(sql).run();
    const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
    const scopes = [
      { kind: "month", period: "2020-01", quantity: 3, rows: [{ name: "历史商品", size: "10", color: "黑", salesQty: 3, salesAmount: 30 }] },
      { kind: "month", period: "2026-09", quantity: 250, rows: Array.from({ length: 250 }, (_, i) => ({ name: `商品${String(i).padStart(3,"0")}`, size: "18", color: "黑", salesQty: i + 1, salesAmount: i * 100 })) },
      { kind: "day", period: "2026-09-07", quantity: 250, rows: Array.from({ length: 250 }, (_, i) => ({ name: `商品${String(i).padStart(3,"0")}`, size: "18", color: "黑", salesQty: i + 1, salesAmount: i * 100 })) }
    ];
    const prepare = (revision, input) => {
      const chunks = [];
      const periods = input.map((spec) => {
        const rows = spec.rows.map(protocol.salesItem);
        const scope = { key: protocol.salesScopeKey(spec.kind, spec.period), kind: spec.kind, period: spec.period,
          summary: Object.fromEntries(protocol.SALES_METRICS.map((key) => [key, key === "quantity" ? spec.quantity : key === "orderCount" ? 1 : 0])), rowCount: rows.length, chunkHashes: [] };
        for (let start = 0; start < rows.length; start += 200) {
          const batch = rows.slice(start, start + 200);
          chunks.push({ scopeKey: scope.key, chunkIndex: scope.chunkHashes.length, rows: batch });
          scope.chunkHashes.push(sha(JSON.stringify(batch)));
        }
        scope.hash = sha(protocol.salesScopeDigestInput(scope)); return scope;
      }).sort((a,b)=>a.key < b.key ? -1 : 1);
      const manifest = { version: 3, revision, referenceDate: "2026-09-07", dailyFrom: "2024-10-01", scopes: periods };
      manifest.hash = sha(protocol.salesManifestDigestInput(manifest));
      return { manifest, chunks, uploadId: "sp-"+manifest.hash };
    };
    const call = async (body, account = "a") => {
      const response = await mf.dispatchFetch("http://localhost/", { method: "POST", headers: { "content-type": "application/json", "x-account": account }, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json(), reads:Number(response.headers.get('x-test-reads')), writes:Number(response.headers.get('x-test-writes')) };
    };
    const query = async (path, account = "a") => {
      const response = await mf.dispatchFetch("http://localhost/" + path, { headers: { "x-account": account } });
      assert.equal(response.status, 200, await response.clone().text()); return response.json();
    };
    const upload = prepare(1, scopes);
    let result = await call({ op: "begin", ...upload });
    assert.equal(result.status, 200, JSON.stringify(result)); assert.equal(result.data.changed.length, 3);
    assert.equal(await query("salesRanking?periodMode=total"), null, "A partial first upload must not become readable.");
    result = await call({ op: "commit", uploadId: upload.uploadId });
    assert.equal(result.data.error, "DASHBOARD_SALES_INCOMPLETE");
    result = await call({ op: "chunks", uploadId: upload.uploadId, chunks: upload.chunks });
    assert.equal(result.status, 200, JSON.stringify(result));
    await call({ op: "chunks", uploadId: upload.uploadId, chunks: upload.chunks });
    result = await call({ op: "begin", ...upload }); assert.equal(result.data.received.length, 5);
    result = await call({ op: "commit", uploadId: upload.uploadId }); assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal((await call({ op: "commit", uploadId: upload.uploadId })).data.duplicate, true);
    const rank = await query("salesRanking?periodMode=month&period=2026-09&page=2&pageSize=50");
    assert.equal(rank.data.total, 250); assert.equal(rank.data.rows.length, 50); assert.equal(rank.data.rows[0].rank, 51); assert.equal(rank.data.rows[0].salesQty, 200);
    assert.equal((await query("salesRanking?periodMode=total")).data.total, 251);
    assert.equal((await query("salesRanking?periodMode=day&period=2020-01-01")).error.code, "DASHBOARD_FILTER_REQUIRES_LIVE");
    assert.equal((await query("dailySales?startDate=2020-01-01&endDate=2020-12-31")).data.summary.quantity, 3);
    assert.equal((await query("dailySales?endDate=2020-12-31")).data.summary.quantity,3,"An open start boundary must include archived months.");
    assert.equal((await query("dailySales?endDate=2020-01-15")).error.code,"DASHBOARD_FILTER_REQUIRES_LIVE");
    assert.equal((await query("salesRanking?periodMode=total&search="+encodeURIComponent("商".repeat(20)))).data.total,0,"Long Chinese searches must not hit D1 LIKE limits.");
    assert.equal(await query("salesRanking?periodMode=total", "b"), null, "Other tenants must not read the projection.");
    const changed = prepare(2, scopes.map((spec) => spec.period === "2026-09" ? { ...spec, rows: spec.rows.slice(1), quantity: 249 } : spec));
    result = await call({ op: "begin", ...changed }); assert.deepEqual(result.data.changed, ["month:2026-09"]);
    assert.equal((await query("salesRanking?periodMode=month&period=2026-09")).data.total, 250, "Old complete data survives a partial replacement.");
    await call({ op: "chunks", uploadId: changed.uploadId, chunks: changed.chunks.filter((chunk) => chunk.scopeKey === "month:2026-09") });
    result = await call({ op: "commit", uploadId: changed.uploadId }); assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal((await query("salesRanking?periodMode=month&period=2026-09")).data.total, 249);
    assert.equal((await query("salesRanking?periodMode=day&period=2026-09-07")).data.total, 250);
    assert.equal((await call({ op: "begin", ...upload })).data.error, "DASHBOARD_SALES_STALE");
    const largeScopes=scopes.map((spec)=>spec.period === "2026-09" ? {...spec,rows:Array.from({length:3000},(_,i)=>({name:`规模商品${i}`,size:"18",color:"黑",salesQty:i+1,salesAmount:i*100}))}:spec);
    const submit=async(prepared)=>{
      const begin=await call({op:"begin",...prepared});assert.equal(begin.status,200,JSON.stringify(begin));
      const pending=prepared.chunks.filter(chunk=>begin.data.changed.includes(chunk.scopeKey));
      for(let offset=0;offset<pending.length;offset+=8) assert.equal((await call({op:"chunks",uploadId:prepared.uploadId,chunks:pending.slice(offset,offset+8)})).status,200);
      return call({op:"commit",uploadId:prepared.uploadId});
    };
    assert.equal((await submit(prepare(3,largeScopes))).status,200);
    const anchorKey=encodeURIComponent(JSON.stringify(["规模商品0","18","黑"]));
    const oldPosition=await query("salesRanking?periodMode=month&period=2026-09&pageSize=50&rankAnchor="+anchorKey);
    assert.equal(oldPosition.data.anchorRank,3000); assert.equal(oldPosition.data.page,60);
    largeScopes.find(scope=>scope.period==="2026-09").rows[0].salesQty+=5000;
    const measured=await submit(prepare(4,largeScopes));
    assert.equal(measured.status,200,JSON.stringify(measured));
    assert(measured.reads<100000,`A single change must not scan the 3000-SKU upload quadratically: ${measured.reads}`);
    assert(measured.writes<100,`Unchanged SKU rows must not be rewritten: ${measured.writes}`);
    const newPosition=await query("salesRanking?periodMode=month&period=2026-09&page=60&pageSize=50&rankAnchor="+anchorKey);
    assert.equal(newPosition.data.anchorRank,1); assert.equal(newPosition.data.page,1,"Refresh must locate the same SKU after its rank changes.");
    console.log(JSON.stringify({singleSkuUpdateReads:measured.reads,singleSkuUpdateWrites:measured.writes}));
    const concurrent=structuredClone(largeScopes);
    concurrent.find(scope=>scope.period==="2026-09").rows[1].salesQty+=100;
    const older=prepare(5,concurrent);
    concurrent.find(scope=>scope.period==="2026-09").rows[2].salesQty+=200;
    const newer=prepare(6,concurrent);
    const stage=async(prepared)=>{
      const begin=await call({op:"begin",...prepared});assert.equal(begin.status,200);
      const chunks=prepared.chunks.filter(chunk=>begin.data.changed.includes(chunk.scopeKey));
      for(let n=0;n<chunks.length;n+=8) assert.equal((await call({op:"chunks",uploadId:prepared.uploadId,chunks:chunks.slice(n,n+8)})).status,200);
    };
    await stage(older);await stage(newer);
    assert.equal((await call({op:"commit",uploadId:older.uploadId})).status,200);
    assert.equal((await call({op:"commit",uploadId:newer.uploadId})).data.error,"DASHBOARD_SALES_CONFLICT");
    assert.equal((await submit(newer)).status,200,"A retry must rebase an interrupted upload rather than remain permanently conflicted.");
    const boundaryScopes=[{kind:"day",period:"2024-10-01",quantity:4,rows:[{name:"边界商品",size:"10",color:"黑",salesQty:4,salesAmount:40}]},
      {kind:"month",period:"2024-10",quantity:4,rows:[{name:"边界商品",size:"10",color:"黑",salesQty:4,salesAmount:40}]}];
    const boundary=prepare(1,boundaryScopes);
    assert.equal((await call({op:"begin",...boundary},"b")).status,200);
    assert.equal((await call({op:"chunks",uploadId:boundary.uploadId,chunks:boundary.chunks},"b")).status,200);
    assert.equal((await call({op:"commit",uploadId:boundary.uploadId},"b")).status,200);
    assert.equal((await query("salesRanking?periodMode=day&period=2024-10-01","b")).data.summary.salesQty,4);
    const rolled=prepare(1,boundaryScopes.slice(1));
    rolled.manifest.referenceDate="2026-10-01";rolled.manifest.dailyFrom=protocol.salesDailyFrom(rolled.manifest.referenceDate);
    rolled.manifest.hash=sha(protocol.salesManifestDigestInput(rolled.manifest));rolled.uploadId="sp-"+rolled.manifest.hash;
    assert.equal((await call({op:"begin",...rolled},"b")).status,200);
    assert.equal((await call({op:"commit",uploadId:rolled.uploadId},"b")).status,200,"A date rollover must publish even at the same business revision.");
    assert.equal((await query("salesRanking?periodMode=day&period=2024-10-01","b")).error.code,"DASHBOARD_FILTER_REQUIRES_LIVE");
    assert.equal((await query("salesRanking?periodMode=month&period=2024-10","b")).data.summary.salesQty,4,"Archiving daily data must retain the complete historic month.");
    const moneyChunks=[],moneyScopes=[];
    for(const [currencyCode,salesAmount] of [['USD','12.34'],['NGN','150.00'],['XOF','1000']])for(const kind of ['day','month']){
      const period=kind==='day'?'2026-09-07':'2026-09';
      const rows=[protocol.salesMoneyItem({name:'同名商品',size:'8',color:'黑',salesQty:1,salesAmount,currencyCode})];
      const summary=Object.fromEntries(protocol.SALES_MONEY_METRICS.map(field=>[field,protocol.SALES_COUNT_METRICS.includes(field)?(field==='returnsQty'?0:1):['orderAmount','payableAmount','paidAmount','totalReceived'].includes(field)?salesAmount:currencyCode==='XOF'?'0':'0.00']));
      const scope={key:protocol.salesScopeKey(kind,period,currencyCode),kind,period,currencyCode,summary,rowCount:1,chunkHashes:[sha(JSON.stringify(rows))]};scope.hash=sha(protocol.salesScopeDigestInput(scope));
      moneyScopes.push(scope);moneyChunks.push({scopeKey:scope.key,chunkIndex:0,rows});
    }
    moneyScopes.sort((a,b)=>a.key.localeCompare(b.key));
    const moneyManifest={version:4,amountFormatVersion:2,revision:2,referenceDate:'2026-09-07',dailyFrom:'2024-10-01',scopes:moneyScopes};
    moneyManifest.hash=sha(protocol.salesManifestDigestInput(moneyManifest));const moneyId='sp-'+moneyManifest.hash;
    const moneyBegin=await call({op:'begin',uploadId:moneyId,manifest:moneyManifest},'b');assert.equal(moneyBegin.status,200,JSON.stringify(moneyBegin));
    assert.equal((await call({op:'chunks',uploadId:moneyId,chunks:moneyChunks},'b')).status,200);
    assert.equal((await call({op:'commit',uploadId:moneyId},'b')).status,200);
    for(const [currency,value] of [['USD','12.34'],['NGN','150.00'],['XOF','1000']]){
      const ranked=await query('salesRanking?periodMode=total&currencyCode='+currency,'b');
      assert.equal(ranked.data.amountFormatVersion,2);assert.equal(ranked.data.summary.salesAmount,value);assert.equal(ranked.data.rows[0].salesAmount,value);assert.equal(ranked.data.rows[0].currencyCode,currency);
      const daily=await query('dailySales?currencyCode='+currency,'b');assert.equal(daily.data.summary.orderAmount,value);assert.equal(daily.data.rows[0].orderAmount,value);
    }
    assert.equal((await query('salesRanking?periodMode=total','b')).ok,false,'different currencies must not be merged into a total');
    const stored=await db.prepare("SELECT currency_code,sales_amount,sales_amount_minor FROM dashboard_sales_item_period WHERE account_id='b' AND currency_code='USD' LIMIT 1").first();
    assert.equal(stored.sales_amount_minor,1234);assert.equal(stored.sales_amount,0,'legacy amount column is never relabeled as minor units');
    console.log("CLOUD_DASHBOARD_SALES_TEST_PASS");
  } finally { await mf.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
