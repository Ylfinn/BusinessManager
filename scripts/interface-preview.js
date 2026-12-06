// Local, disposable demonstration data shared by the workspace UI regression.
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const { createMobileServer } = require("../src/mobile-server");
const { applyMobileDefaults, hashPassword } = require("../src/shared/mobile-order");
const { fullGoodsDisplayName, canonicalGoodsDisplayName } = require("../src/shared/goods-name");
const { localDateStamp } = require("../src/shared/local-time");
const { closeTestServer, listenTestServer, removeDir, finalizeTestResources } = require("./test-paths");

function previewData() {
  const data = structuredClone(require("../src/shared/seed-data"));
  data.settings = { ...data.settings, initialAdminSetupRequired: false };
  const brand = data.configs.find((item) => item.code === "company_name");
  if (brand) brand.value = "界面验收示例";
  data.goodsCategories = [
    { id:10001,parentId:0,name:"RAREGEN",priority:1,discount:1 },
    { id:10002,parentId:0,name:"假发",priority:2,discount:1 },
    { id:10003,parentId:0,name:"配件",priority:3,discount:1 },
    { id:10004,parentId:10001,name:"STW",priority:1,discount:1 },
    { id:10005,parentId:10002,name:"Smoke 系列",priority:1,discount:1 },
    { id:10006,parentId:10003,name:"护理用品",priority:1,discount:1 }
  ];
  data.goods = Array.from({length:110},(_,index)=>({id:11000+index,categoryId:index<70?10004:index<100?10005:10006,
    name:index<70?"STW":index<100?"SMOKE":"护理套装",color:["NATURE","1B","Purple"][(index<70?index:index<100?index-70:index-100)%3],size:String(10+Math.floor((index<70?index:index<100?index-70:index-100)/3)*2),
    price:12000+index*300,discount:1,stock:index===17?0:index===0?4:index===1?6:100+index,warn:5,status:"启用",priority:index}));
  data.salesReps = [{id:12001,name:"示例业务员",mobileEnabled:true,mobilePasswordHash:hashPassword("123456"),commissionRate:.05},
    {id:12002,name:"另一业务员",mobileEnabled:true,mobilePasswordHash:hashPassword("123456"),commissionRate:.05}];
  data.customers = [{id:12001,name:"示例客户",phone:"",address:"",salesRep:"示例业务员",commissionRate:.05,returnBalance:0,commissionBalance:2000},
    {id:12002,name:"第二客户",phone:"",address:"",salesRep:"示例业务员",commissionRate:.05,returnBalance:0,commissionBalance:0},
    {id:12003,name:"其它范围客户",phone:"",address:"",salesRep:"另一业务员",commissionRate:.05,returnBalance:0,commissionBalance:0}];
  const today = localDateStamp();
  data.orders = Array.from({length:8},(_,index)=>{
    const goods=data.goods[index], amount=goods.price*2;
    const paid=index===0?amount:index===1?amount/2:0;
    const financialActive=index!==3;
    const itemName=index===2?"超长商品名称预览边界测试".repeat(5):fullGoodsDisplayName(data,goods);
    return {id:13000+index,orderNo:`DEMO-${today.replace(/-/g,"")}-${String(index+1).padStart(3,"0")}`,date:`${today} 09:${String(index).padStart(2,"0")}:00`,
      customer:index<6?"示例客户":"第二客户",salesRep:"示例业务员",quantity:2,orderAmount:amount,payableAmount:amount,paidAmount:paid,arrearsAmount:amount-paid,
      financialActive,financialEffective:financialActive,collectionProcessed:financialActive,status:financialActive?(paid===amount?"已结清":"待付款"):"代收款",stockDeducted:true,
      items:[{goodsId:goods.id,itemName,size:goods.size,color:goods.color,unitPrice:goods.price,quantity:2,amount}],
      paymentRecords:paid?[{time:`${today} 10:00:00`,amount:paid,cashAmount:paid,returnDeduction:0,commissionDeduction:0,source:"订单收款",method:"现金",remaining:amount-paid}]:[]};
  });
  data.returns=[]; data.samples=[]; data.inventory=[];
  data.roles.push({id:14001,name:"验收只读角色",code:"preview_readonly",scope:"全部",dataScopeSalesReps:["示例业务员"],permissions:["mobileOrder","orderManage","customerManage"]});
  data.users.push({id:14001,username:"preview-reader",nickname:"验收只读用户",password:hashPassword("123456"),roleId:14001,status:"启用"});
  applyMobileDefaults(data);
  for(const customer of data.customers) {customer.mobileEnabled=true;customer.mobilePasswordHash=hashPassword("123456");}
  return data;
}

async function startMobilePreview({ port = 0 } = {}) {
  const data=previewData();
  const securityRoot=fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-interface-preview-"));
  let mobile, proxy, closing = false, closePromise;
  const upstreams = new Set();
  const close = (options = {}) => {
    if (!closePromise) {
      closing = true;
      closePromise = finalizeTestResources({ ...options, transportErrorDetails: true,
        close: [
          ...Array.from(upstreams, upstream => () => upstream.destroy()),
          () => closeTestServer(proxy),
          () => mobile?.stop(),
          () => removeDir(securityRoot)
        ]
      });
    }
    return closePromise;
  };
  try {
  mobile=createMobileServer({getState:()=>data,saveState:async()=>{},onStateChanged:()=>{},onMobileEvent:()=>{},securityRoot,
    queryDatabaseDetail:async(options)=>{
      if(options.module === "mobileOrderSubmission") {
        const order=data.orders.find((row)=>row.clientOrderId===options.submissionId && row.submittedByType===options.actor.type && row.submittedByName===(options.actor.displayName || options.actor.name));
        return order?{status:"confirmed",duplicate:true,order:{id:order.id,orderNo:order.orderNo},deleted:Boolean(order.deletedAt)}:{status:"not_found"};
      }
      return {row:data.orders.find((row)=>row.orderNo===options.businessNo) || null};
    },
    appVersion:"界面预览 · 测试数据",listenHost:"127.0.0.1",listenPort:0});
  const status=await mobile.start();
  proxy=http.createServer((request,response)=>{
    if (closing) { response.writeHead(503); response.end("Preview closing"); return; }
    let incoming;
    const disconnect = () => { incoming?.destroy(); upstream.destroy(); };
    const upstream=https.request({hostname:"127.0.0.1",port:status.port,path:request.url,method:request.method,headers:request.headers,rejectUnauthorized:false},(upstreamResponse)=>{
      incoming = upstreamResponse;
      if (closing) { incoming.destroy(); return; }
      upstreams.add(incoming);
      incoming.once("close", () => upstreams.delete(incoming));
      // Keep the response owned until it closes, even if ClientRequest closes first.
      response.once("close", () => incoming.destroy());
      response.writeHead(incoming.statusCode,incoming.headers);incoming.pipe(response);
    });
    upstreams.add(upstream);
    upstream.once("close", () => upstreams.delete(upstream));
    request.once("aborted", disconnect);
    response.once("close", disconnect);
    upstream.on("error",()=>{
      if (response.destroyed || response.writableEnded) return;
      if (!response.headersSent) response.writeHead(502);
      response.end("Preview unavailable");
    });
    request.pipe(upstream);
  });
  await listenTestServer(proxy, port);
  const url = `http://127.0.0.1:${proxy.address().port}/mobile/`;
  const identity = mobile.identity();
  return {data,url,entryUrl:url + "?" + new URLSearchParams({receiver:identity.receiverId,ledger:identity.ledgerIdentity,v:"3"}),
    close: () => close()};
  } catch (error) { await close({ error, failed: true }); }
}

async function startInterfacePreview() {
  let mobile, dashboard, closePromise;
  const close = (options = {}) => {
    if (!closePromise) closePromise = finalizeTestResources({ ...options, transportErrorDetails: true,
      close: [() => closeTestServer(dashboard?.server), () => mobile?.close()]
    });
    return closePromise;
  };
  try {
  mobile=await startMobilePreview({port:Number(process.env.BUSINESS_MANAGER_PREVIEW_MOBILE_PORT || 0)});
  const { dashboardSnapshotQuery }=await import("../cloud/worker/src/dashboard-query.js");
  const { createHarness }=require("./cloud-dashboard-ui-test");
  dashboard=createHarness(dashboardSnapshotQuery);
  const products=[{categoryName:"RAREGEN",goodsName:"STW"},{categoryName:"RAREGEN",goodsName:"Loose Wave"},
    {categoryName:"假发",goodsName:"Smoke"},{categoryName:"假发",goodsName:"Deep Wave"}];
  dashboard.dataOverrides.set("salesRanking",{rows:Array.from({length:125},(_,i)=>({rank:i+1,
    name:canonicalGoodsDisplayName(products[Math.floor(i/36)]),size:String(10+Math.floor(i%36/3)*2),
    color:["NATURE","1B","Purple"][i%3],salesQty:250-i,salesAmount:(250-i)*12000}))});
  const goodsRows = Array.from({length:125},(_,i)=>({id:20000+i,categoryId:100+Math.floor(i/36),
    name:products[Math.floor(i/36)].goodsName,displayName:canonicalGoodsDisplayName(products[Math.floor(i/36)]),
    categoryName:products[Math.floor(i/36)].categoryName,size:String(10+Math.floor(i%36/3)*2),
    color:["NATURE","1B","Purple"][i%3],stock:i%17===0?0:20+(i*7)%100,price:12000+Math.floor(i%36/3)*2000+(i%3)*1000,warn:5}));
  dashboard.dataOverrides.set("goodsManage",{rows:goodsRows});
  dashboard.dataOverrides.set("inventorySituation",{rows:[],summary:{stock:goodsRows.reduce((sum,row)=>sum+row.stock,0),value:goodsRows.reduce((sum,row)=>sum+row.stock*row.price,0)}});
  await listenTestServer(dashboard.server, Number(process.env.BUSINESS_MANAGER_PREVIEW_DASHBOARD_PORT || 0));
  return {mobile,dashboard,dashboardUrl:`http://127.0.0.1:${dashboard.server.address().port}/`,
    close: () => close()};
  } catch (error) { await close({ error, failed: true }); }
}

if(require.main===module) startInterfacePreview().then((preview)=>{
  console.log(JSON.stringify({mobile:preview.mobile.entryUrl,dashboard:preview.dashboardUrl,
    mobileAccount:"示例客户",mobilePassword:"123456",dashboardAccount:"owner",dashboardPassword:"Strong-pass-123",data:"disposable-preview-only"}));
  const shutdown = () => { preview.close().catch(error => { console.error(error); process.exitCode = 1; }); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}).catch((error)=>{console.error(error);process.exitCode=1;});

module.exports={previewData,startMobilePreview,startInterfacePreview};
