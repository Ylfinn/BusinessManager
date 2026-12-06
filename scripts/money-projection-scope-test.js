'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{performance}=require('node:perf_hooks');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  let db,engine;
  if(native){
    engine=new(require('../vendor/native-sqlite/node_modules/better-sqlite3'))(':memory:');
    const params=value=>Object.fromEntries(Object.entries(value||{}).map(([key,item])=>[key.replace(/^[$@:]/,''),item]));
    db={run(sql,values){if(values&&Object.keys(values).length)engine.prepare(sql).run(params(values));else engine.exec(sql);},
      exec(sql,values){const statement=engine.prepare(sql),columns=statement.columns().map(column=>column.name);return [{columns,values:statement.raw(true).all(params(values))}];},close(){engine.close();}};
  }else{const SQL=await require('../vendor/sqljs/node_modules/sql.js')();db=new SQL.Database();engine=db;}
  require('../src/store/money-sql').registerMoneySql(engine,native?'native':'sqljs');
  const projection=require('../src/store/money-projection'),support=require('../src/store/money-projection-support'),rows=support.read;
  const scalar=(sql,params={})=>Object.values(rows(db,sql,params)[0]||{})[0];
  db.run(fs.readFileSync(path.join(__dirname,'../database/schema-v2.sql'),'utf8'));projection.ensureMoneyProjectionSchema(db,rows);
  db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2'),('commission_business_time_zone','Africa/Lagos');");
  db.run("INSERT INTO system_config(id,code,value,payload_json) VALUES(1,'currency_code','USD','{}');");
  const count=10000;
  db.run('BEGIN');
  db.run("WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<40) INSERT INTO customer(id,name,name_key,sales_rep,payload_json) SELECT id,printf('Buyer %03d',id),printf('buyer %03d',id),'Rep','{}' FROM n");
  db.run(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<${count})
    INSERT INTO sales_order(id,order_no,order_date,accounting_date,financial_effective,customer_id,customer,customer_key,sales_rep,sales_rep_key,quantity,order_amount,payable_amount,arrears_amount,commission_currency_code,money_currency_code,payload_json)
    SELECT id,printf('SO-20261001-%05d',id),'2026-10-01','2026-10-01',1,1,'Buyer 001','buyer 001','Rep','rep',1,100,100,100,'USD','USD',json_object('id',id,'currencyCode','USD','amountFormatVersion',2) FROM n`);
  db.run(`INSERT INTO order_payment(id,order_id,order_no,pay_time,recorded_action,customer_id,customer,customer_key,sales_rep,sales_rep_key,amount,cash_amount,sales_commission_rate,payload_json)
    SELECT id,id,order_no,'2026-10-01 12:00:00',1,customer_id,customer,customer_key,sales_rep,sales_rep_key,0,0,0.1,'{}' FROM sales_order`);
  db.run(`INSERT INTO customer_commission_account(customer_id,currency_code,available_balance,recovery_balance,created_at,updated_at,payload_json)
    SELECT id,'USD',0,0,'2026-10-01','2026-10-01','{}' FROM customer`);
  db.run(`INSERT INTO customer_commission_ledger(event_key,customer_id,customer_name_snapshot,period,event_type,occurred_at,currency_code,earned_amount,base_amount,deferred_amount,status,created_at,payload_json)
    SELECT 'seed:'||id,1+(id%40),'Buyer','2026-10','payment','2026-10-01','USD',1,100,1,'posted','2026-10-01','{}' FROM sales_order`);
  db.run(`INSERT INTO return_order(id,return_no,source_order_no,return_date,created_at,customer_id,customer,customer_key,sales_rep,sales_rep_key,quantity,deduction_amount,money_currency_code,payload_json)
    SELECT id,printf('RT-20261001-%05d',id),order_no,'2026-10-01','2026-10-01 12:00:00',customer_id,customer,customer_key,sales_rep,sales_rep_key,1,100,'USD',json_object('currencyCode','USD','amountFormatVersion',2) FROM sales_order`);
  projection.rebuildMoneyProjection(db);db.run('COMMIT');
  assert(scalar('SELECT COUNT(*) FROM money_financial_rollup')<10);
  assert.equal(scalar('SELECT COUNT(*) FROM money_commission_rollup'),40);
  const sentinel=scalar("SELECT rowid FROM money_financial_event WHERE event_key=$key",{$key:'order:'+count});
  const before=scalar('SELECT total_changes()'),started=performance.now();
  db.run('BEGIN');db.run('UPDATE sales_order SET arrears_amount=99 WHERE id=1');
  db.run('UPDATE order_payment SET cash_amount=1,amount=1 WHERE id=1');
  const result=projection.rebuildMoneyProjection(db,{dates:['2026-10-01']});db.run('COMMIT');
  const changed=scalar('SELECT total_changes()')-before,writeMs=performance.now()-started;
  assert.equal(result.rebuilt,undefined,'An ordinary write must not choose full rebuilding');
  assert.equal(result.affectedSources,2);
  assert(changed<200,`One payment changed ${changed} SQLite rows on a ${count}-order day`);
  assert.equal(scalar("SELECT rowid FROM money_financial_event WHERE event_key=$key",{$key:'order:'+count}),sentinel,'Unrelated events must keep their physical row');
  assert.equal(scalar('SELECT money_sum(cash_amount) FROM money_financial_event'),1);
  assert.equal(scalar('SELECT money_sum(order_amount) FROM money_financial_rollup'),100*count);
  const commission=require('../src/store/customer-commission').queryCustomerCommissionList;
  const queryStarted=performance.now();const summary=commission(db,'commissionCustomerSummary',{page:1,pageSize:30,filters:{period:'2026-10',currencyCode:'USD'}});
  const queryMs=performance.now()-queryStarted;
  assert.equal(summary.rows.length,30);assert.equal(summary.rows[0].earnedAmount,count/40);
  const returnStarted=performance.now();
  const returnLedger=require('../src/store/money-return-projection').queryProjectedReturnLedger(db,{rows},{customerId:1,currencyCode:'USD',account:{status:'ready',availableBalance:100*count},options:{page:2,pageSize:30}});
  const returnLedgerMs=performance.now()-returnStarted;
  assert.equal(returnLedger.total,count);assert.equal(returnLedger.rows.length,30);
  assert.equal(returnLedger.rows[0].current,100*(count-30));assert.equal(returnLedger.rows.at(-1).previous,100*(count-60));
  const exact=rows(db,'SELECT * FROM money_financial_rollup ORDER BY group_key');
  projection.rebuildMoneyProjection(db);assert.deepEqual(rows(db,'SELECT * FROM money_financial_rollup ORDER BY group_key'),exact);
  db.close();console.log('MONEY_PROJECTION_SCOPE_PASS',JSON.stringify({engine:native?'native':'sqljs',orderCount:count,affectedSources:result.affectedSources,sqliteRowsChanged:changed,writeMs,commissionSummaryMs:queryMs,returnLedgerPageMs:returnLedgerMs}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
