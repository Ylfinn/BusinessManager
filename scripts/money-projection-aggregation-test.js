'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=process.argv.includes('--native');
const nodeSqlite=process.argv.includes('--node-sqlite');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  let db,engine;
  if(native || nodeSqlite){
    engine=nodeSqlite?new(require('node:sqlite').DatabaseSync)(':memory:'):new(require('../vendor/native-sqlite/node_modules/better-sqlite3'))(':memory:');
    const params=value=>Object.fromEntries(Object.entries(value||{}).map(([key,item])=>[key.replace(/^[$@:]/,''),item]));
    const prepare=sql=>{const statement=engine.prepare(sql);statement.setAllowUnknownNamedParameters?.(true);return statement;};
    db={run(sql,values){if(values&&Object.keys(values).length)prepare(sql).run(params(values));else engine.exec(sql);},
      exec(sql,values){const statement=prepare(sql),columns=statement.columns().map(column=>column.name);return [{columns,values:statement.all(params(values)).map(row=>columns.map(column=>row[column]))}];},close(){engine.close();}};
  }else{const SQL=await require('../vendor/sqljs/node_modules/sql.js')();db=new SQL.Database();engine=db;}
  const sqlMoney=require('../src/store/money-sql');sqlMoney.registerMoneySql(engine,native || nodeSqlite?'native':'sqljs');
  const support=require('../src/store/money-projection-support'),projection=require('../src/store/money-projection');
  db.run(fs.readFileSync(path.join(__dirname,'../database/schema-v2.sql'),'utf8'));
  const rows=support.read,scalar=(db,sql,params={},fallback=0)=>Object.values(rows(db,sql,params)[0]||{})[0]??fallback;
  projection.ensureMoneyProjectionSchema(db,rows);
  db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2'),('commission_business_time_zone','Africa/Lagos');");
  db.run("INSERT INTO system_config(id,code,value,payload_json) VALUES(1,'currency_code','USD','{}');");
  db.run("INSERT INTO customer(id,name,name_key,sales_rep,phone,address,payload_json) VALUES(1,'Buyer','buyer','Rep','','','{}');");
  db.run("INSERT INTO sales_representative(id,name,name_key,phone,payload_json) VALUES(1,'Rep','rep','','{}');");
  db.run("INSERT INTO goods_category(id,name,payload_json) VALUES(1,'Category','{}');");
  db.run("INSERT INTO goods(id,category_id,name,sort_order,payload_json) VALUES(1,1,'Item',1,'{}');");
  const insert=(table,values)=>db.run(`INSERT INTO ${table}(${Object.keys(values).join(',')}) VALUES(${Object.keys(values).map(key=>'$'+key).join(',')})`,Object.fromEntries(Object.entries(values).map(([key,value])=>['$'+key,value])));
  const event=(key,date,extra={})=>insert('money_financial_event',{event_key:key,event_type:'order',event_date:date,currency_code:'USD',customer_id:1,customer_key:'buyer',customer:'Buyer',sales_rep_key:'rep',sales_rep:'Rep',...extra});
  const fractional=JSON.stringify({encoding:'exact-ratio',numerator:'49',denominator:'100'});
  event('order:1','2026-10-01',{order_count:1,quantity:3,order_amount:999,payable_amount:999,active_order_amount:999,arrears:0});
  event('payment:1','2026-10-01',{event_type:'payment',cash_amount:1,settlement_amount:1,sales_commission:fractional,sales_rate:'0.49'});
  event('payment:2','2026-10-02',{event_type:'payment',cash_amount:1,settlement_amount:1,sales_commission:fractional,sales_rate:'0.49'});
  event('payment:3','2026-10-03',{event_type:'payment',cash_amount:5010,settlement_amount:5010,sales_commission:'501',sales_policy:'legacy-major',sales_rate:'0.1'});
  event('payment:4','2026-11-01',{event_type:'payment',sales_commission:fractional,sales_rate:'0.49'});
  event('order:2','2026-10-02',{order_count:1,quantity:1,order_amount:111,payable_amount:111,active_order_amount:111,arrears:111,sales_rep_key:'other',sales_rep:'Other'});
  event('order:3','2026-10-02',{order_count:1,quantity:1,order_amount:222,payable_amount:222,active_order_amount:222});
  for(const [key,quantity,amount] of [['order-item:1',3,999],['adjustment-item:1:1',-1,-333]])insert('money_goods_event',{
    event_key:key,event_date:'2026-10-01',currency_code:'USD',customer_id:1,customer_key:'buyer',sales_rep_key:'rep',goods_id:1,item_name:'Historical Item',size:'8',color:'NATURE',quantity,amount,source_order_id:1});
  const h={rows,scalar,
    appendDateRangeFilter(where,params,column,filters){if(filters.startDate){params.$from=filters.startDate;where.push(column+'>=$from');}if(filters.endDate){params.$to=filters.endDate;where.push(column+'<=$to');}},
    appendSalesRepScopeFilter(where,params,column,filters,prefix='scope'){if(Object.hasOwn(filters,'__scopeSalesReps')){
      const keys=filters.__scopeSalesReps.map((value,index)=>{const key='$'+prefix+index;params[key]=value;return key;});where.push(keys.length?`lower(${column}) IN (${keys.join(',')})`:'0=1');}},
    goodsCategoryPathCte:()=>"WITH category_path AS (SELECT id,'0001' AS priority_path FROM goods_category)",goodsColorPriorityValueSql:()=>'0',goodsSizeOrderSql:value=>`CAST(${value} AS REAL)`,isoWeekRange(){throw Error('unused');}};
  const stats=require('../src/store/money-reporting').queryMoneyStats;
  const accounts=require('../src/store/money-accounts').queryMoneyAccounts;
  const commission=require('../src/store/customer-commission').queryCustomerCommissionList;
  const compare=(label,callback)=>{
    db.run('UPDATE money_projection_control SET built_version=0 WHERE id=1');const expected=callback();
    support.rebuildRollups(db);const actual=callback();assert.deepEqual(actual,expected,label);return actual;
  };
  for(const module of ['dailySales','customerAccounts','customerArrears','yearPurchaseRanking','salesRepStats','merchandisingStats','salesRanking']){
    for(const filters of [{period:'all'},{period:'2026-10',currencyCode:'USD'},{period:'2026-10',__scopeSalesReps:[]},{period:'2026-10',exactCustomer:'Buyer'},
      {startDate:'2026-10-02',endDate:'2026-10-31'},{startDate:'2026-09-15',endDate:'2026-11-15'},
      {startDate:'2026-09-15',endDate:'2026-11-15',exactSalesRep:'Rep'},
      {startDate:'2026-09-15'},{endDate:'2026-11-15'},{startDate:'2026-10-02',endDate:'2026-10-03'}]){
      compare(module+JSON.stringify(filters),()=>stats(db,module,{filters,pageSize:2},h));
    }
  }
  const monthly=stats(db,'salesRepStats',{filters:{period:'2026-10'},pageSize:30},h);
  assert.equal(monthly.rows[0].commissionAmount,501,'Legacy-major USD501 minor posts500; the two fractional new days combine to1');
  assert.equal(stats(db,'dailySales',{filters:{period:'2026-10'},pageSize:30},h).summary.commissionAmount,500,'Per-day rounding is a distinct existing report contract');
  assert.equal(stats(db,'dailySales',{filters:{period:'2026-10'},pageSize:30},h).rows.find(row=>row.date==='2026-10-02').customerCount,1,'One customer visiting two representatives on one day still counts once');
  const accountHeader=stats(db,'customerAccounts',{filters:{period:'all'},pageSize:30},h).rows[0];
  assert.equal(accountHeader.oldestDate,'2026-10-02');assert.equal(accountHeader.salesRep,'Other','The source query selects the representative of the oldest positive-arrears row, not a month bucket label');
  assert.equal(stats(db,'salesRepStats',{filters:{period:'all'},pageSize:30},h).rows[0].commissionAmount,501,'November fractional commission cannot reprice October');
  assert.equal(stats(db,'salesRanking',{filters:{period:'all'},pageSize:30},h).rows[0].salesAmount,666,'Historical item amounts combine exactly');
  db.run('UPDATE money_financial_event SET arrears=0');
  compare('cleared arrears keep original historical label selection',()=>stats(db,'customerAccounts',{filters:{period:'all'},pageSize:30},h));
  db.run("UPDATE money_financial_event SET arrears=111 WHERE event_key='order:2'");support.rebuildRollups(db);
  compare('paged customer directory',()=>accounts(db,{directory:true,filters:{},pageSize:1},h));
  for(const hasArrears of ['yes','no'])compare('arrears-filtered directory '+hasArrears,()=>accounts(db,{directory:true,filters:{hasArrears},pageSize:1},h));

  // Independent ledger values exercise raw account and cached account queries,
  // including historical settlement attribution to a different source period.
  for(const source of rows(db,"SELECT * FROM money_financial_event WHERE event_type='order' ORDER BY event_key"))insert('sales_order',{
    id:Number(source.event_key.split(':')[1]),order_no:'SO-REVIEW-'+source.event_key.split(':')[1],order_date:source.event_date,accounting_date:source.event_date,financial_effective:1,
    customer_id:source.customer_id,customer_key:source.customer_key,customer:source.customer,sales_rep_key:source.sales_rep_key,sales_rep:source.sales_rep,
    quantity:source.quantity,order_amount:source.order_amount,payable_amount:source.payable_amount,commission_currency_code:'USD',money_currency_code:'USD',payload_json:JSON.stringify({currencyCode:'USD',amountFormatVersion:2})});
  db.run("INSERT INTO customer_commission_account(customer_id,currency_code,available_balance,recovery_balance,created_at,updated_at,payload_json) VALUES(1,'USD',100,10,'2026-10-01','2026-10-01','{}');");
  insert('customer_commission_ledger',{event_key:'literal:1',customer_id:1,customer_name_snapshot:'Buyer',period:'2026-10',event_type:'payment',occurred_at:'2026-10-01',currency_code:'USD',base_amount:1000,earned_amount:100,deferred_amount:100,status:'posted',created_at:'2026-10-01',payload_json:'{}'});
  insert('customer_commission_ledger',{event_key:'literal:2',customer_id:1,customer_name_snapshot:'Buyer',period:'2026-11',event_type:'settlement',occurred_at:'2026-11-01',currency_code:'USD',deferred_amount:-10,offline_amount:90,status:'settled',source_type:'historical_repair',created_at:'2026-11-01',payload_json:JSON.stringify({sourcePeriod:'2026-10'})});
  for(const module of ['commissionAccounts','commissionCustomerSummary']){
    const result=compare(module,()=>commission(db,module,{filters:{customerId:1,period:'2026-10'},pageSize:30}));
    assert.equal(result.rows[0][module==='commissionAccounts'?'lifetimeEarned':'earnedAmount'],100);
    if(module==='commissionCustomerSummary')assert.equal(result.rows[0].deferredAmount,90);
  }
  for(const change of ["UPDATE customer_commission_ledger SET earned_amount=110 WHERE event_key='literal:1'",
    "UPDATE customer_commission_ledger SET status='void' WHERE event_key='literal:2'",
    "DELETE FROM customer_commission_ledger WHERE event_key='literal:2'"]){
    db.run(change);projection.flushMoneyProjection(db);
    const incremental=rows(db,'SELECT * FROM money_commission_rollup ORDER BY group_key');
    support.rebuildRollups(db);assert.deepEqual(rows(db,'SELECT * FROM money_commission_rollup ORDER BY group_key'),incremental,'Commission ledger deltas must match direct source aggregation');
  }
  const rawSum=scalar(db,"SELECT money_raw_add('9007199254740991','1')");assert.equal(rawSum,'9007199254740992');
  assert.equal(scalar(db,"SELECT money_exact_integer(money_raw_difference($value,'1'))",{$value:rawSum}),Number.MAX_SAFE_INTEGER);
  assert.throws(()=>scalar(db,"SELECT money_exact_integer($value)",{$value:rawSum}),/范围/);

  // The 499/500/501 group boundaries use a numeric oracle, independent of the
  // cached query implementation or the full-rebuild result.
  db.run('DELETE FROM money_financial_event');
  const dates=Array.from({length:501},(_,index)=>new Date(Date.UTC(2024,0,1+index)).toISOString().slice(0,10));
  for(let index=0;index<dates.length;index++)event('group:'+index,dates[index],{order_count:1,quantity:2,order_amount:123,payable_amount:123,active_order_amount:123});
  for(const count of [499,500,501]){
    const result=compare('daily pagination '+count,()=>stats(db,'dailySales',{filters:{startDate:dates[0],endDate:dates[count-1]},page:2,pageSize:100},h));
    assert.equal(result.total,count);assert.equal(result.summary.orderAmount,123*count);assert.equal(result.summary.quantity,2*count);assert.equal(result.rows[0].date,dates[100]);
  }
  const authoritativeBefore=Object.fromEntries(['sales_order','customer_commission_ledger','customer'].map(table=>[table,rows(db,`SELECT * FROM ${table} ORDER BY rowid`)]));
  db.run('UPDATE money_projection_control SET schema_version=1,built_version=1 WHERE id=1');
  projection.ensureMoneyProjectionSchema(db,rows);
  assert.equal(scalar(db,'SELECT schema_version FROM money_projection_control WHERE id=1'),support.PROJECTION_VERSION);
  assert.equal(support.projectionBuilt(db),false,'An older helper version must become unready before a source rebuild');
  assert.deepEqual(Object.fromEntries(Object.keys(authoritativeBefore).map(table=>[table,rows(db,`SELECT * FROM ${table} ORDER BY rowid`)])),authoritativeBefore,'Additive helper installation cannot rewrite business records');
  db.close();console.log('MONEY_PROJECTION_AGGREGATION_PASS',nodeSqlite?'node:sqlite':native?'native':'sqljs');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
