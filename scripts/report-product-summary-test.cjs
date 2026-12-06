'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});
  process.exit(result.status ?? 1);
}
const originalLoad=Module._load;
let fixture, date, goods, expectedNames, sourceOrderId;
async function verify(store, version) {
  const data=await store.queryTodayReportData({date,scopeSalesReps:['报表销售 A']});
  assert.equal(data.overview.salesQuantity,11);assert.equal(data.overview.cashReceived,version===2?'0.00':0);
  assert.equal(data.productSummary.length,2);assert.equal(data.products.length,3);
  assert(data.productSummary[0].itemName.endsWith('Straight'));assert(data.productSummary[1].itemName.endsWith('Body Wave'));
  assert.deepEqual(data.productSummary.map(row=>row.salesQuantity),[2,9]);
  assert.equal(data.productSummary[1].salesAmount,version===2?'900.00':900);
  assert.equal(data.productSummary.reduce((sum,row)=>sum+row.salesQuantity,0),data.overview.salesQuantity);
  assert.equal(data.productSummary.reduce((sum,row)=>sum+Number(row.salesAmount),0),Number(data.overview.salesAmount));
  const options={module:'merchandisingStats',filters:{startDate:date,endDate:date,__scopeSalesReps:['报表销售 A']},pageSize:1,page:1,reportProductSummary:true,pagePolicy:'strict'};
  const page1=await store.queryDatabaseStats(options),page2=await store.queryDatabaseStats({...options,page:2});
  assert.equal(page1.total,2);assert.equal(page1.rows.length,1);assert.equal(page2.rows.length,1);
  assert(page1.rows[0].name.endsWith('Straight'));assert(page2.rows[0].name.endsWith('Body Wave'));
  assert.equal(page1.rows[0].salesQty,2);assert.equal(page2.rows[0].salesQty,9);
  const sku=await store.queryDatabaseStats({...options,reportProductSummary:false,pageSize:30});assert.equal(sku.total,3);
  const rankingOptions={module:'salesRanking',filters:{periodMode:'total',metric:'quantity',__scopeSalesReps:['报表销售 A']},page:1,pageSize:30};
  const ranking=await store.queryDatabaseStats(rankingOptions),withFlag=await store.queryDatabaseStats({...rankingOptions,reportProductSummary:true});
  assert.deepEqual(withFlag.rows,ranking.rows,'Metric rankings must retain their existing metric/SKU semantics');
  const denied=await store.queryTodayReportData({date,scopeSalesReps:[]});assert.equal(denied.productSummary.length,0);
  const other=await store.queryTodayReportData({date,scopeSalesReps:['报表销售 B']});assert.equal(other.productSummary.length,1);assert.equal(other.productSummary[0].salesQuantity,5);
  return data.productSummary.map(row=>row.itemName);
}
(async()=>{
  try {
    fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native,beforeMigration:async store=>{
      const act=(action,payload)=>store.mutateActionInDatabase(action,{...payload,actor:'admin',actorId:1});
      for(const rep of ['A','B']){
        await act('desktop-sales-rep-save',{name:'报表销售 '+rep,baseSalary:0,commissionRate:0});
        await act('desktop-customer-save',{name:'报表客户 '+rep,salesRep:'报表销售 '+rep});
      }
      const category=await act('desktop-goods-category-save',{name:'真人发假发',priority:1});
      goods=[];
      for(const row of [{name:'Body Wave',size:'14',color:'NATURE',priority:2,originalPrice:100},
        {name:'Body Wave',size:'16',color:'GOLD',priority:2,originalPrice:100},{name:'Straight',size:'18',color:'NATURE',priority:1,originalPrice:200}]){
        const saved=await act('desktop-goods-save',{...row,categoryId:category.id,stock:100});goods.push({...row,id:saved.id,categoryId:category.id});
      }
      const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'报表客户 A',items:[{goodsId:goods[0].id,quantity:3},{goodsId:goods[1].id,quantity:6},{goodsId:goods[2].id,quantity:2}],actor:'admin'})).order;
      sourceOrderId=order.id;
      await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:0,collection:true,actor:'admin',actorId:1});
      await store.mutateDesktopOrderCreateInDatabase({customer:'报表客户 A',items:[{goodsId:goods[0].id,quantity:9}],actor:'admin'});
      const other=(await store.mutateDesktopOrderCreateInDatabase({customer:'报表客户 B',items:[{goodsId:goods[1].id,quantity:5}],actor:'admin'})).order;
      await store.mutateOrderPaymentInDatabase({orderNo:other.orderNo,cashAmount:0,collection:true,actor:'admin',actorId:1});
      const detail=await store.queryDatabaseDetail({module:'orders',businessNo:order.orderNo});
      date=String(detail.row.financialDate || detail.row.accountingDate || detail.row.date).slice(0,10);
      expectedNames=await verify(store,1);
    }});
    assert.deepEqual(await verify(fixture.store,2),expectedNames,'The migration must preserve product-family identities and priority');
    const store=fixture.store;
    // Model an intentionally different historical snapshot, as accepted from
    // older backups. Catalogue key fields are intentionally locked for live
    // referenced goods, so this fixture never bypasses that production action.
    const historicalName='独立历史商品名称',db=new fixture.SQL.Database(fs.readFileSync(fixture.file));
    try {
      db.run('BEGIN');
      db.run("UPDATE sales_order_item SET item_name=$name,payload_json=json_set(payload_json,'$.itemName',$name) WHERE order_id=$order AND goods_id=$goods",{$name:historicalName,$order:sourceOrderId,$goods:goods[0].id});
      const parent=fixture.rows(db,'SELECT payload_json FROM sales_order WHERE id=$id',{$id:sourceOrderId})[0];
      const payload=JSON.parse(parent.payload_json);for(const item of payload.items || [])if(Number(item.goodsId)===goods[0].id)item.itemName=historicalName;
      db.run('UPDATE sales_order SET payload_json=$payload WHERE id=$id',{$id:sourceOrderId,$payload:JSON.stringify(payload)});
      db.run('COMMIT');assert.deepEqual(fixture.rows(db,'PRAGMA foreign_key_check'),[]);
      fs.writeFileSync(fixture.file,Buffer.from(db.export()));
    } finally { db.close(); }
    await store.rebuildDatabaseSummaries();
    const newOrder=(await store.mutateDesktopOrderCreateInDatabase({customer:'报表客户 A',items:[{goodsId:goods[0].id,quantity:1}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:newOrder.orderNo,cashAmount:'0',collection:true,actor:'admin',actorId:1});
    const after=await store.queryTodayReportData({date,scopeSalesReps:['报表销售 A']});
    assert.equal(after.productSummary.length,3);
    assert.equal(after.productSummary.find(row=>row.itemName===historicalName).salesQuantity,3,'Intentional historical product names must remain distinct from current catalogue snapshots');
    assert.equal(after.productSummary.find(row=>row.itemName===expectedNames[1]).salesQuantity,7);
    assert.equal(after.overview.salesQuantity,12);
    console.log('REPORT_PRODUCT_SUMMARY_PASS ('+(native?'native':'builtin')+', legacy/V2, SKU grouping, priority, scope, zero collection, unpaid exclusion and historical names)');
  } finally {
    Module._load=originalLoad;
    if(fixture){assert.equal(path.dirname(path.resolve(fixture.root)),path.resolve(os.tmpdir()));fs.rmSync(fixture.root,{recursive:true,force:true});}
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
