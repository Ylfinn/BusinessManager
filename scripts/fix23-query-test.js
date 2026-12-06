"use strict";
// B04/B06-B14/B18 regressions against disposable databases, both supported engines.
const assert = require("assert/strict");
const os = require("os");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { spawnSync } = require("child_process");
const crypto = require("crypto");
const snapshot = path.resolve(process.env.FIX23_REPOSITORY || path.join(__dirname, ".."));
let roleRoot = os.tmpdir();
const native = !process.argv.includes("--engine=sqljs");
const caseName = process.argv[2] || "zero-prices";
if (!/^[a-z0-9-]+$/.test(caseName)) throw new Error("Invalid probe case");
if (native && !process.versions.electron) {
  const executable = require(path.join(snapshot, "vendor/test-runner/node_modules/electron"));
  const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete childEnv.NODE_V8_COVERAGE;
  const child = spawnSync(executable, [__filename, ...process.argv.slice(2)], {
    cwd: roleRoot, env: childEnv, stdio: "inherit", windowsHide: true, timeout: 55000
  });
  if (child.error) console.error(child.error);
  process.exit(child.status ?? 1);
}
roleRoot = fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-fix23-query-"));
const dataRoot = fs.mkdtempSync(path.join(roleRoot, caseName + "-data-"));
for (const name of ["APPDATA", "LOCALAPPDATA", "TMP", "TEMP"]) process.env[name] = dataRoot;
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
delete process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK;
const beforeLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => dataRoot } };
  return beforeLoad.call(this, request, parent, isMain);
};
const sourceFiles = ["src/store.js", "src/shared/mobile-order.js", "src/store/queries/result.js", "database/schema.sql", "cloud/worker/src/dashboard-sales.js", "cloud/worker/src/dashboard-query.js"];
const hash = (relative) => crypto.createHash("sha256").update(fs.readFileSync(path.join(snapshot, relative))).digest("hex");
const sourceHashes = Object.fromEntries(sourceFiles.map((relative) => [relative, hash(relative)]));
const store = require(path.join(snapshot, "src/store.js"));
const NativeSqlite = native ? require(path.join(snapshot, "vendor/native-sqlite/node_modules/better-sqlite3")) : null;
let SQL;
const report = { caseName, dataRoot, versions: process.versions, events: [] };
function record(name, value) { report.events.push({ name, value }); console.log(JSON.stringify({ name, value })); }
function openData() {
  const dbPath = path.resolve(store.getSqliteStorePath());
  if (!dbPath.startsWith(dataRoot + path.sep)) throw new Error("Data path escaped probe root");
  if (native) return new NativeSqlite(dbPath);
  const db = new SQL.Database(fs.readFileSync(dbPath));
  return { close: () => db.close(), prepare(sql) { return {
    all(...args) { const st=db.prepare(sql);try { st.bind(args.length===1 && typeof args[0]==='object' ? args[0] : args); const rows=[];while(st.step())rows.push(st.getAsObject());return rows; }finally{st.free();} },
    get(...args) { return this.all(...args)[0]; }
  }; } };
}
async function main() {
  if (!native) { const root=path.join(snapshot,"vendor/sqljs/node_modules/sql.js/dist"); SQL=await require(path.join(root,"sql-wasm.js"))({locateFile:file=>path.join(root,file)}); }
  const initial = await store.loadState(true);
  if (store.databaseEngineStatus().active !== (native ? "native" : "sqljs")) throw new Error("Native SQLite unavailable");
  record("engine", { sqlite: store.databaseEngineStatus().active, electron: process.versions.electron, node: process.versions.node });
  if (caseName === "zero-prices") {
    const goods = initial.goods.find((g) => Number(g.categoryId) > 0 && Number(g.size) > 0);
    if (!goods) throw new Error("No valid seed goods");
    const salesRep = initial.salesReps[0].name;
    await store.mutateActionInDatabase("desktop-customer-save", { name: "QUERY SCALE ZERO", salesRep, actor: "query-scale" });
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods, originalPrice: 1000, price: 1000, discount: 1, stock: 100, actor: "query-scale" });
    const sample = await store.mutateActionInDatabase("desktop-sample-save", {
      customer: "QUERY SCALE ZERO", salesRep, owner: "query-scale", items: [{ goodsId: goods.id, quantity: 1, unitPrice: 0 }], actor: "query-scale"
    });
    record("sampleMutation", sample.result || sample.row || sample);
    record("sampleReport", await store.queryDatabaseList({ module: "sampleItemDetails", filters: { customer: "QUERY SCALE ZERO" }, page: 1, pageSize: 10 }));
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods, originalPrice: 0, price: 0, discount: 1, stock: 100, actor: "query-scale" });
    const created = await store.mutateDesktopOrderCreateInDatabase({
      customer: "QUERY SCALE ZERO", salesRep, items: [{ goodsId: goods.id, quantity: 1 }], actor: "query-scale"
    });
    record("createdZeroOrder", created.order);
    await store.mutateOrderPaymentInDatabase({ orderNo: created.order.orderNo, parts: { cashAmount: 0 }, collection: true, method: "现金", actor: "query-scale" });
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods, originalPrice: 1000, price: 1000, discount: 1, stock: 100, actor: "query-scale" });
    record("orderReport", await store.queryDatabaseList({ module: "orderItemDetails", filters: { orderNo: created.order.orderNo }, page: 1, pageSize: 10 }));
    record("orderDetail", await store.queryDatabaseDetail({ module: "orderManage", businessNo: created.order.orderNo }));
    const db = openData();
    record("persistedZeroRows", {
      orders: db.prepare("SELECT order_no, item_name, unit_price, quantity, amount, financial_effective FROM sales_order_item WHERE order_no = ?").all(created.order.orderNo),
      samples: db.prepare("SELECT i.unit_price, i.quantity, i.amount, i.payload_json FROM sample_record_item i JOIN sample_record s ON s.sample_no=i.sample_no WHERE s.customer=?").all("QUERY SCALE ZERO")
    });
    db.close();
  } else if (caseName === "catalog-query") {
    const parent=await store.mutateActionInDatabase("desktop-goods-category-save",{name:"QUERY HAIR",actor:"query-scale"});
    const leaf=await store.mutateActionInDatabase("desktop-goods-category-save",{name:"Silky",parentId:parent.id,actor:"query-scale"});
    const created=await store.mutateActionInDatabase("desktop-goods-save",{name:"Silky Wave",categoryId:leaf.id,size:"8",color:"NATURE",originalPrice:1000,discount:1,stock:7,warn:10,actor:"query-scale"});
    const {canonicalGoodsDisplayName}=require(path.join(snapshot,"src/shared/goods-name"));
    const expectedName=canonicalGoodsDisplayName({goodsName:"Silky Wave",categoryName:"QUERY HAIR Silky"});
    record("catalogCreated",{goods:created.row,expectedName});
    for(const module of ["inventorySituation","inventoryWarn"]) {
      record(module+"PagedUnfiltered",await store.queryDatabaseStats({module,filters:{product:"Silky"},page:1,pageSize:30}));
      record(module+"UnpagedExactDisplayName",await store.queryDatabaseStats({module,filters:{product:expectedName}}));
      record(module+"PagedExactDisplayName",await store.queryDatabaseStats({module,filters:{product:expectedName},page:1,pageSize:30}));
    }
    try {
      await store.mutateActionInDatabase("desktop-goods-save",{name:"Huge size",categoryId:leaf.id,size:"99999999999999999999999999999999999999",color:"NATURE",stock:1,actor:"query-scale"});
      record("hugeSizeGuard",{accepted:true});
    } catch(error) { record("hugeSizeGuard",{accepted:false,message:error.message}); }
  } else if (caseName === "summary-contract") {
    const { localDateStamp } = require(path.join(snapshot,"src/shared/local-time"));
    const today=localDateStamp(), month=today.slice(0,7), startDate=month+"-01";
    const endDate=month+"-"+String(new Date(Number(month.slice(0,4)),Number(month.slice(5,7)),0).getDate()).padStart(2,"0");
    const goods=initial.goods[0];
    await store.mutateActionInDatabase("desktop-goods-save",{...goods,originalPrice:1000,price:1000,discount:1,stock:100,actor:"query-scale"});
    for(const suffix of ["A","B"]) {
      await store.mutateActionInDatabase("desktop-sales-rep-save",{name:"QUERY REP "+suffix,commissionRate:0,baseSalary:0,actor:"query-scale"});
      await store.mutateActionInDatabase("desktop-customer-save",{name:"QUERY CUSTOMER "+suffix,salesRep:"QUERY REP "+suffix,actor:"query-scale"});
    }
    const first=(await store.mutateDesktopOrderCreateInDatabase({customer:"QUERY CUSTOMER A",salesRep:"QUERY REP A",items:[{goodsId:goods.id,quantity:2}],actor:"query-scale"})).order;
    record("uncollectedDashboard",await store.queryDatabaseStats({module:"customerAccounts",page:1,pageSize:30,filters:{dashboardView:"customer",search:"QUERY CUSTOMER A"}}));
    record("uncollectedFinancialArrears",await store.queryDatabaseStats({module:"customerArrears",page:1,pageSize:30,filters:{customer:"QUERY CUSTOMER A"}}));
    const dbBefore=openData();
    record("uncollectedState",dbBefore.prepare("SELECT order_no,financial_effective,collection_processed,order_amount,arrears_amount FROM sales_order WHERE order_no=?").get(first.orderNo));
    dbBefore.close();
    await store.mutateOrderPaymentInDatabase({orderNo:first.orderNo,parts:{cashAmount:0},collection:true,method:"现金",actor:"query-scale"});
    const second=(await store.mutateDesktopOrderCreateInDatabase({customer:"QUERY CUSTOMER B",salesRep:"QUERY REP B",items:[{goodsId:goods.id,quantity:1}],actor:"query-scale"})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:second.orderNo,parts:{cashAmount:1000},collection:true,method:"现金",actor:"query-scale"});
    const db=openData();
    record("expectedFinancialState",db.prepare("SELECT SUM(arrears_amount) AS currentArrears FROM sales_order WHERE financial_effective=1 AND COALESCE(deleted_at,'')='' AND arrears_amount>0").get());
    record("expectedScopedMonth",db.prepare("SELECT sales_rep,COUNT(*) AS orderCount,SUM(order_amount) AS orderAmount,SUM(arrears_amount) AS arrearsAmount FROM sales_order WHERE financial_effective=1 AND accounting_date >= ? AND accounting_date <= ? GROUP BY sales_rep").all(startDate,endDate+" 23:59:59"));
    db.close();
    record("dailyFast",await store.queryDatabaseStats({module:"dailySales",page:1,pageSize:30,filters:{month}}));
    record("dailyScoped",await store.queryDatabaseStats({module:"dailySales",page:1,pageSize:30,filters:{month,__scopeSalesReps:["QUERY REP A","QUERY REP B"]}}));
    record("merchMonthlyFast",await store.queryDatabaseStats({module:"merchandisingStats",page:1,pageSize:30,filters:{startDate,endDate}}));
    record("merchNonMonthly",await store.queryDatabaseStats({module:"merchandisingStats",page:1,pageSize:30,filters:{startDate,endDate:today}}));
    record("merchScoped",await store.queryDatabaseStats({module:"merchandisingStats",page:1,pageSize:30,filters:{startDate,endDate,__scopeSalesReps:["QUERY REP A"]}}));
  } else if(caseName==='scope-aliases') {
    // This case asserts same-period deletion adjustments. Keep the action date
    // in the fixture's September period instead of depending on the host month.
    const RealDate = global.Date;
    const fixedNow = RealDate.parse('2026-09-15T12:00:00.000Z');
    global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [fixedNow])); } static now() { return fixedNow; } };
    try {
    const seed=await store.loadState(),goods=seed.goods[0];
    seed.salesReps.push({id:9501,name:'ÉR',commissionRate:0,baseSalary:0});
    seed.customers.push({id:9502,name:'Alias Customer',salesRep:'ÉR',returnBalance:0,commissionBalance:0});
    seed.orders=[['2026-08-01',300],['2026-09-01',100]].map(([day,amount],index)=>({id:9503+index,orderNo:'ALIAS-'+index,date:day+' 10:00:00',customer:'Alias Customer',customerId:9502,salesRep:'ÉR',quantity:amount/100,orderAmount:amount,payableAmount:amount,paidAmount:amount,arrearsAmount:0,status:'已结清',collectionProcessed:true,stockDeducted:true,customerCommissionRate:0,salesCommissionRate:0,items:[{goodsId:goods.id,itemName:goods.name,size:goods.size,color:goods.color,unitPrice:100,quantity:amount/100,amount,customerCommissionRate:0}],paymentRecords:[{time:day+' 10:00:00',amount,cashAmount:amount,recordedAction:true,customerCommissionRate:0,salesCommissionRate:0}]}));
    seed.returns=[];seed.financialAdjustments=[];await store.saveState(seed);
    for(const key of ['month','period','selectedPeriod']) for(const paged of [true,false]) {
      const result=await store.queryDatabaseStats({module:'merchandisingStats',filters:{[key]:'2026-09',exactSalesRep:'ér'},...(paged?{page:1,pageSize:30}:{})});
      assert.equal(result.summary.orderAmount,100,key+' scoped month summary');assert.equal(result.rows.reduce((s,r)=>s+r.salesAmount,0),100,key+' scoped month rows');
    }
    await store.mutateDesktopOrderDeleteInDatabase({orderNo:'ALIAS-1',reason:'Unicode scope test',actor:'query-scale'});
    for(const filters of [{period:'2026-09',exactSalesRep:'ér'},{month:'2026-09',__scopeSalesReps:['ÉR']}]) {
      const result=await store.queryDatabaseStats({module:'merchandisingStats',filters,page:1,pageSize:30});assert.equal(result.summary.orderAmount,0);assert.equal(result.rows.reduce((s,r)=>s+r.salesAmount,0),0,'Unicode deletion scope');
    }
    await store.mutateDesktopOrderRestoreInDatabase({orderNo:'ALIAS-1',reason:'Unicode restore test',actor:'query-scale'});
    const restored=await store.queryDatabaseStats({module:'merchandisingStats',filters:{period:'2026-09',__scopeSalesReps:['ÉR']},page:1,pageSize:30});assert.equal(restored.summary.orderAmount,100);assert.equal(restored.rows.reduce((s,r)=>s+r.salesAmount,0),100);
    const empty=await store.queryDatabaseStats({module:'merchandisingStats',filters:{period:'2026-09',__scopeSalesReps:[]},page:1,pageSize:30});assert.equal(empty.summary.orderAmount,0);assert.equal(empty.total,0);
    } finally { global.Date = RealDate; }
  } else if (caseName === "customer-scale") {
    await store.saveState({...initial,customers:[],orders:[],returns:[],sampleRecords:[],financialAdjustments:[]},{fixtureReset:true});
    const prepareOriginal = NativeSqlite.prototype.prepare;
    let captures = [];
    NativeSqlite.prototype.prepare = function(sql) {
      const statement = prepareOriginal.call(this, sql);
      if (/WITH customer_base AS/.test(sql)) {
        const allOriginal = statement.all;
        statement.all = function(...args) {
          captures.push({ sql, args });
          return allOriginal.apply(this, args);
        };
      }
      return statement;
    };
    let inserted = 0;
    for (const count of [800, 1600, 3200, 6400]) {
      const db = openData();
      db.pragma("foreign_keys = ON");
      const addCustomer = db.prepare("INSERT INTO customer (id,name,name_key,phone,address,sales_rep,sales_rep_key,payload_json) VALUES (@id,@name,@key,'','',@rep,@repKey,@payload)");
      const addOrder = db.prepare("INSERT INTO sales_order (id,order_no,order_date,accounting_date,financial_effective,customer,customer_id,customer_key,sales_rep,sales_rep_key,quantity,order_amount,payable_amount,paid_amount,collection_processed,status,payload_json) VALUES (@id,@orderNo,'2026-09-01 10:00:00','2026-09-01 10:00:00',1,@name,@id,@key,@rep,@repKey,1,1000,1000,1000,1,'已结清',@orderPayload)");
      const rep = initial.salesReps[0].name;
      db.transaction(() => {
        for (let index=inserted; index<count; index++) {
          const id=100000+index, name="SCALE "+String(index).padStart(5,"0"), key=name.toLowerCase(), orderNo="PROBE-"+id;
          const value={id,name,key,rep,repKey:rep.toLowerCase(),payload:JSON.stringify({id,name,phone:"",address:"",salesRep:rep}),orderNo,orderPayload:JSON.stringify({id,orderNo,customer:name,customerId:id,salesRep:rep,orderAmount:1000,paidAmount:1000,collectionProcessed:true})};
          addCustomer.run(value); addOrder.run(value);
        }
      })();
      inserted=count;
      db.close();
      for (const variant of ["dashboard", "year-accounts"]) {
        const filters=variant==="dashboard" ? {dashboardView:"customer",referenceDate:"2026-09-13"} : {periodMode:"year",period:"2026"};
        const elapsed=[];
        let result;
        for(let repeat=0;repeat<2;repeat++) {
          captures=[];
          const started=performance.now();
          result=await store.queryDatabaseStats({module:"customerAccounts",filters,page:1,pageSize:30});
          elapsed.push(Math.round((performance.now()-started)*100)/100);
        }
        record("customerScaleTiming",{count,variant,milliseconds:elapsed,returned:result.rows.length,total:result.total});
        assert.equal(result.total,count,'Scale fixture contains exactly the requested number of customers');
        if(count===6400) {
          const planDb=openData();
          const plans=captures.map(({sql,args})=>({sql,args,plan:prepareOriginal.call(planDb,"EXPLAIN QUERY PLAN "+sql).all(...args)}));
          fs.writeFileSync(path.join(roleRoot,variant+"-query-plans.json"),JSON.stringify(plans,null,2));
          record("customerScalePlan",{variant,scans:plans.flatMap(p=>p.plan).filter(p=>/c2|CORRELATED|TEMP B-TREE/.test(p.detail))});
          planDb.close();
        }
      }
    }
    NativeSqlite.prototype.prepare=prepareOriginal;
  } else {
    throw new Error("Unknown probe case: " + caseName);
  }
}
async function verify() {
  await main();
  const event=name=>report.events.find(row=>row.name===name)?.value;
  if(caseName==='zero-prices') {
    for(const name of ['sampleReport','orderReport']) assert.equal(event(name).rows[0].unitPrice,0,name+' saved zero');
    assert.equal(event('orderReport').rows[0].amount,0);
  } else if(caseName==='summary-contract') {
    assert.equal(event('uncollectedDashboard').rows.reduce((n,row)=>n+Number(row.arrearsAmount||0),0),0,'B09');
    assert.equal(event('dailyFast').summary.currentArrears,event('expectedFinancialState').currentArrears,'B08');
    for(const key of ['orderCount','quantity','orderAmount','payableAmount','arrearsAmount','currentArrears','returnsAmount','returnsQty','salesQty','salesAmount']) {
      assert.equal(typeof event('merchMonthlyFast').summary[key],'number','B07 '+key);
      assert.equal(event('merchMonthlyFast').summary[key],event('merchNonMonthly').summary[key],'month contract '+key);
    }
    const expected=event('expectedScopedMonth').find(row=>row.sales_rep==='QUERY REP A');
    for(const key of ['orderCount','orderAmount','arrearsAmount']) assert.equal(event('merchScoped').summary[key],expected[key],'B04 '+key);
  } else if(caseName==='catalog-query') {
    for(const module of ['inventorySituation','inventoryWarn']) {
      const actual=event(module+'PagedExactDisplayName');assert.equal(actual.total,1,module+' full name search');
      assert.equal(actual.rows[0].name,event('catalogCreated').expectedName,module+' naming');
    }
    const mobile=await store.queryDatabaseList({module:'mobileCatalogGoods',filters:{goodsIds:String(event('catalogCreated').goods.id)}});
    assert(mobile.rows.length);assert(Array.isArray(mobile.rows[0].categorySortPath));assert(mobile.rows[0].categorySortPath.length);assert(Number.isFinite(mobile.rows[0].colorPriority));
  } else if(caseName==='customer-scale') {
    for(const row of report.events.filter(row=>row.name==='customerScalePlan')) assert(!row.value.scans.some(plan=>/CORRELATED|SCAN c2/.test(plan.detail)),'B14 no correlated customer scans');
  }
  console.log('FIX23_QUERY_PASS '+caseName+' '+(native?'native':'sqljs'));
}
verify().catch((error) => { report.error = { message: error.message, stack: error.stack }; console.error(error); process.exitCode = 1; }).finally(() => {
  report.sourceUnchanged = sourceFiles.every((relative) => hash(relative) === sourceHashes[relative]);
  report.sourceHashes = sourceHashes;
  const resultPath = path.join(roleRoot, caseName + "-result.json");
  fs.writeFileSync(resultPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ resultPath, sourceUnchanged: report.sourceUnchanged }));
});
