'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const nativeMode = process.argv.includes('--native');
if (nativeMode && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env:{ ...process.env, ELECTRON_RUN_AS_NODE:'1' }, windowsHide:true, stdio:'inherit' });
  process.exit(result.status ?? 1);
}
const projection = require('../src/store/money-projection'), support = require('../src/store/money-projection-support');
const rows = support.read, root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-retired-goods-projection-'));
const scalar = (db, sql, params = {}) => Object.values(rows(db, sql, params)[0] || {})[0];
const insert = (db, table, value) => db.run('INSERT INTO ' + table + '(' + Object.keys(value).join(',') + ') VALUES('
  + Object.keys(value).map(key => '$' + key).join(',') + ')', Object.fromEntries(Object.entries(value).map(([key,item]) => ['$' + key,item])));
async function projectionFixture() {
  let db, raw;
  if (nativeMode) {
    const api = require('../src/store/backup-native'); db = api.openNativeDatabase(path.join(root, 'projection.sqlite')); raw = db.native;
  } else {
    const SQL = await require('../vendor/sqljs/node_modules/sql.js')(); db = new SQL.Database(); raw = db;
    require('../src/store/money-sql').registerMoneySql(raw, 'sqljs');
  }
  try {
    db.run(fs.readFileSync(path.join(__dirname, '../database/schema-v2.sql'), 'utf8'));
    projection.ensureMoneyProjectionSchema(db, rows);
    db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2'); INSERT INTO system_config(id,code,value,payload_json) VALUES(1,'currency_code','USD','{}')");
    insert(db,'customer',{ id:1,name:'Fixture buyer',name_key:'fixture buyer',sales_rep:'Fixture rep',payload_json:'{}' });
    insert(db,'goods_category',{ id:1,name:'Fixture category',payload_json:'{}' });
    insert(db,'goods',{ id:1,category_id:1,name:'Current catalog item',payload_json:'{}' });
    insert(db,'sales_order',{ id:1,order_no:'FIXTURE-SALE',order_date:'2026-11-01',accounting_date:'2026-11-01',financial_effective:1,
      customer_id:1,customer:'Fixture buyer',customer_key:'fixture buyer',sales_rep:'Fixture rep',sales_rep_key:'fixture rep',
      quantity:10,order_amount:1000,payable_amount:1000,money_currency_code:'USD',payload_json:JSON.stringify({id:1,currencyCode:'USD',amountFormatVersion:2}) });
    // Same displayed name deliberately cannot serve as an identity fallback.
    const samples = [
      [101,null,{goodsId:41},41], [102,null,{},-102], [103,null,{},-103], [104,1,{goodsId:41},1],
      [105,null,{goodsId:'42'},42], [106,null,{goodsId:true},-106], [107,null,{goodsId:'1x'},-107],
      [108,null,{goodsId:-1},-108], [109,null,{goodsId:1.5},-109], [110,null,{goodsId:'9007199254740992'},-110]
    ];
    for (const [id,goodsId,payload] of samples) insert(db,'sales_order_item',{ id,order_id:1,order_no:'FIXTURE-SALE',line_index:id-101,
      goods_id:goodsId,line_id:'fixture-line-'+id,item_name:'Historical item',size:'8',color:'NATURE',quantity:1,unit_price:100,amount:100,payload_json:JSON.stringify(payload) });
    insert(db,'return_order',{ id:1,return_no:'FIXTURE-RETURN',source_order_no:'FIXTURE-SALE',return_date:'2026-11-02',created_at:'2026-11-02',
      customer_id:1,customer:'Fixture buyer',customer_key:'fixture buyer',sales_rep:'Fixture rep',sales_rep_key:'fixture rep',quantity:1,
      deduction_amount:100,money_currency_code:'USD',payload_json:JSON.stringify({currencyCode:'USD',amountFormatVersion:2}) });
    insert(db,'return_order_item',{ id:201,return_id:1,return_no:'FIXTURE-RETURN',line_index:0,source_order_line_id:'fixture-line-101',
      goods_id:null,item_name:'Historical item',size:'8',color:'NATURE',quantity:1,unit_price:100,amount:100,payload_json:JSON.stringify({goodsId:41}) });
    insert(db,'financial_adjustment',{ id:1,adjustment_no:'FIXTURE-DELETE',adjustment_date:'2026-11-03',order_id:1,order_no:'FIXTURE-SALE',
      customer:'Fixture buyer',sales_rep:'Fixture rep',order_amount:-1000,payable_amount:-1000,payload_json:JSON.stringify({adjustmentType:'order-delete'}) });
    const before = Object.fromEntries(['goods','sales_order_item','return_order_item'].map(table => [table,rows(db,'SELECT * FROM '+table+' ORDER BY id')]));
    assert.deepEqual(rows(db,'PRAGMA foreign_key_list(money_goods_event)'), [], 'Report dimensions must not acquire catalog foreign keys.');
    projection.rebuildMoneyProjection(db);
    const first = rows(db,'SELECT * FROM money_goods_event ORDER BY event_key');
    for (const [id,,,expected] of samples) {
      assert.equal(scalar(db,'SELECT goods_id FROM money_goods_event WHERE event_key=$key',{$key:'order-item:'+id}), expected);
      assert.equal(scalar(db,'SELECT goods_id FROM money_goods_event WHERE event_key=$key',{$key:'adjustment-item:1:'+id}), expected, 'Lifecycle adjustments must share their source item dimension.');
    }
    assert.equal(scalar(db,'SELECT COUNT(*) FROM money_goods_event'),20);
    assert.equal(scalar(db,"SELECT money_sum(quantity) FROM money_goods_event WHERE event_key LIKE 'order-item:%'"),10);
    assert.equal(scalar(db,"SELECT money_sum(amount) FROM money_goods_event WHERE event_key LIKE 'order-item:%'"),1000);
    assert.equal(scalar(db,'SELECT money_sum(quantity) FROM money_goods_event'),0);
    assert.equal(scalar(db,"SELECT returns_amount FROM money_financial_event WHERE event_key='return:1'"),100);
    assert.equal(scalar(db,"SELECT balance_delta FROM money_return_event WHERE event_key='return:1'"),100);
    assert.equal(scalar(db,'SELECT COUNT(*) FROM money_goods_event e JOIN goods g ON g.id=e.goods_id'),2, 'Unknown/retired dimensions must not join the live catalog.');
    const h = { rows,scalar:(connection,sql,params,fallback)=>scalar(connection,sql,params)??fallback,
      appendDateRangeFilter(where,params,column,filters){if(filters.startDate){where.push(column+'>=$from');params.$from=filters.startDate;}if(filters.endDate){where.push(column+'<=$to');params.$to=filters.endDate;}},
      appendSalesRepScopeFilter(){},goodsCategoryPathCte:()=>"WITH category_path AS (SELECT id,'0001' AS priority_path FROM goods_category)",
      goodsColorPriorityValueSql:()=>'0',goodsSizeOrderSql:value=>'CAST('+value+' AS REAL)',isoWeekRange(){throw Error('unused');} };
    const reports = require('../src/store/money-reporting');
    const report = reports.queryMoneyStats(db,'salesRanking',{filters:{endDate:'2026-11-01'},pageSize:50},h);
    assert.equal(report.total,10); assert.equal(report.summary.salesQty,10); assert.equal(report.summary.salesAmount,1000);
    assert(report.rows.some(row => row.goodsId===41 && row.name==='Historical item'));
    assert.equal(reports.queryMoneyStats(db,'salesRanking',{filters:{endDate:'2026-11-01',goodsId:1},pageSize:50},h).summary.salesQty,1);
    projection.rebuildMoneyProjection(db); assert.deepEqual(rows(db,'SELECT * FROM money_goods_event ORDER BY event_key'),first);
    db.run('UPDATE sales_order_item SET quantity=2,amount=200 WHERE id=102'); projection.flushMoneyProjection(db);
    assert.equal(scalar(db,"SELECT goods_id FROM money_goods_event WHERE event_key='order-item:102'"),-102);
    assert.equal(scalar(db,"SELECT quantity FROM money_goods_event WHERE event_key='order-item:102'"),2);
    const incremental = rows(db,'SELECT * FROM money_goods_event ORDER BY event_key');
    projection.rebuildMoneyProjection(db); assert.deepEqual(rows(db,'SELECT * FROM money_goods_event ORDER BY event_key'),incremental);
    db.run('UPDATE sales_order_item SET quantity=1,amount=100 WHERE id=102');
    assert.deepEqual(Object.fromEntries(Object.keys(before).map(table => [table,rows(db,'SELECT * FROM '+table+' ORDER BY id')])),before,
      'Projection rebuilds cannot repair or rewrite authoritative rows.');
    assert.deepEqual(rows(db,'PRAGMA foreign_key_check'),[]);
  } finally { db.close(); }
}
async function candidateFixture() {
  let source, fixture, fixtureRoot;
  const currencyResolutions = {};
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native:nativeMode,beforeMigration:async store => {
      fixtureRoot = path.dirname(store.getSqliteStorePath());
      const act = (name,value) => store.mutateActionInDatabase(name,{...value,actor:'admin'});
      await act('desktop-sales-rep-save',{name:'Retired fixture rep',baseSalary:0,commissionRate:0});
      const customer = await act('desktop-customer-save',{name:'Retired fixture buyer',salesRep:'Retired fixture rep',returnBalance:0,commissionBalance:0});
      currencyResolutions['customer:'+customer.id] = 'USD';
      const category = await act('desktop-goods-category-save',{name:'Retired fixture category'});
      const goods = await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:12,stock:10});
      const order = (await store.mutateDesktopOrderCreateInDatabase({customer:'Retired fixture buyer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
      await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:12,collection:true,actor:'admin'});
      await act('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Retired fixture buyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity:1,unitPrice:12,size:'8',color:'NATURE'}]});
      const db = require('../src/store/backup-native').openNativeDatabase(store.getSqliteStorePath());
      try { db.run('DELETE FROM goods WHERE id=$id',{$id:goods.id}); assert.equal(scalar(db,'SELECT COUNT(*) FROM sales_order_item WHERE goods_id IS NULL'),1); assert.equal(scalar(db,'SELECT COUNT(*) FROM return_order_item WHERE goods_id IS NULL'),1); }
      finally { db.close(); }
      source = await store.captureMoneyMigrationSource({fileMode:true}); return {confirmSingleCurrencyLegacy:true,currencyResolutions};
    }});
    const api = require('../src/store/backup-native'), hashBefore = api.hashFile(source.sourceDatabasePath);
    const result = await require('../src/store/money-candidate').prepareMoneyCandidate({...source.backup,sourceDatabasePath:source.sourceDatabasePath,sourceDatabaseHash:source.sourceDatabaseHash},
      {sourceDatabasePath:source.sourceDatabasePath,sourceDatabaseHash:source.sourceDatabaseHash,confirmSingleCurrencyLegacy:true,currencyResolutions,candidateDirectory:fs.mkdtempSync(path.join(root,'candidate-'))});
    assert.equal(result.canConvert,true); assert.equal(result.state,'candidate-review');
    const candidate = api.openImmutableDatabase(result.candidatePath);
    try {
      const goods = scalar(candidate,"SELECT json_extract(payload_json,'$.goodsId') FROM sales_order_item");
      assert.equal(scalar(candidate,'SELECT goods_id FROM sales_order_item'),null); assert.equal(scalar(candidate,'SELECT goods_id FROM return_order_item'),null);
      assert.equal(scalar(candidate,"SELECT goods_id FROM money_goods_event WHERE event_key LIKE 'order-item:%'"),goods);
      assert.equal(scalar(candidate,"SELECT money_sum(amount) FROM money_goods_event WHERE event_key LIKE 'order-item:%'"),2400);
      assert.equal(scalar(candidate,"SELECT returns_amount FROM money_financial_event WHERE event_type='return'"),1200);
      assert.deepEqual(rows(candidate,'PRAGMA foreign_key_check'),[]);
    } finally { candidate.close(); }
    assert.equal(api.hashFile(source.sourceDatabasePath),hashBefore,'Candidate construction must not modify its sealed source.');
  } finally {
    if(fixtureRoot) { assert.equal(path.dirname(fixtureRoot),os.tmpdir());assert(path.basename(fixtureRoot).startsWith('business-manager-money-v2-runtime-'));fs.rmSync(fixtureRoot,{recursive:true,force:true}); }
  }
}
(async()=>{
  try { await projectionFixture(); await candidateFixture(); }
  finally { assert.equal(path.dirname(root),os.tmpdir());fs.rmSync(root,{recursive:true,force:true}); }
  console.log('MONEY_PROJECTION_RETIRED_GOODS_PASS ('+(nativeMode?'native':'sqljs')+'; historical IDs, isolated unknown dimensions, reports, deltas and file candidate with retired sale/return)');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
