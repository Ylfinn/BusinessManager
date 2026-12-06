'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{performance}=require('node:perf_hooks');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  const count=Number(process.argv.find(value=>value.startsWith('--orders='))?.split('=')[1] || 10000);
  const mixed=process.argv.includes('--mixed-labels');
  const hashes=()=>Object.fromEntries(['src/store/money-projection.js','src/store/money-projection-support.js','src/store/money-reporting.js','src/store/money-sql.js','database/schema-v2.sql'].map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'..',file))).digest('hex')]));
  const sourceHashes=hashes();
  assert(Number.isSafeInteger(count)&&count>=1000&&count<=300000);
  let db,engine;
  if(native){
    engine=new(require('../vendor/native-sqlite/node_modules/better-sqlite3'))(':memory:');
    const params=value=>Object.fromEntries(Object.entries(value||{}).map(([key,item])=>[key.replace(/^[$@:]/,''),item]));
    db={run(sql,values){if(values&&Object.keys(values).length)engine.prepare(sql).run(params(values));else engine.exec(sql);},
      exec(sql,values){const statement=engine.prepare(sql),columns=statement.columns().map(column=>column.name);return [{columns,values:statement.raw(true).all(params(values))}];},close(){engine.close();}};
  }else{const SQL=await require('../vendor/sqljs/node_modules/sql.js')();db=new SQL.Database();engine=db;}
  require('../src/store/money-sql').registerMoneySql(engine,native?'native':'sqljs');
  const projection=require('../src/store/money-projection'),support=require('../src/store/money-projection-support'),rows=support.read;
  const scalar=(db,sql,params={},fallback=0)=>Object.values(rows(db,sql,params)[0]||{})[0]??fallback;
  const started=performance.now(),memory=[];
  const sample=phase=>memory.push({phase,rssBytes:process.memoryUsage().rss});
  db.run(fs.readFileSync(path.join(__dirname,'../database/schema-v2.sql'),'utf8'));projection.ensureMoneyProjectionSchema(db,rows);
  db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2'),('commission_business_time_zone','Africa/Lagos'); INSERT INTO system_config(id,code,value,payload_json) VALUES(1,'currency_code','USD','{}');");
  db.run('BEGIN');
  db.run("WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<601) INSERT INTO customer(id,name,name_key,sales_rep,payload_json) SELECT id,printf('Buyer %03d',id),printf('buyer %03d',id),'Rep '||(id%6),'{}' FROM n");
  db.run("WITH RECURSIVE n(id) AS (SELECT 0 UNION ALL SELECT id+1 FROM n WHERE id<5) INSERT INTO sales_representative(id,name,name_key,phone,payload_json) SELECT id+1,'Rep '||id,'rep '||id,'','{}' FROM n");
  db.run("INSERT INTO goods_category(id,name,payload_json) VALUES(1,'Category','{}');");
  db.run("WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<80) INSERT INTO goods(id,category_id,name,size,color,sort_order,payload_json) SELECT id,1,'Item '||id,CAST(1+(id%10) AS TEXT),CASE WHEN id%2=0 THEN 'A' ELSE 'B' END,id,'{}' FROM n");
  db.run(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<${count})
    INSERT INTO sales_order(id,order_no,order_date,accounting_date,financial_effective,customer_id,customer,customer_key,sales_rep,sales_rep_key,quantity,order_amount,payable_amount,paid_amount,arrears_amount,commission_currency_code,money_currency_code,payload_json)
    SELECT n.id,printf('SO-ALGORITHM-%06d',n.id),date('2024-01-01','+'||(n.id%730)||' day'),date('2024-01-01','+'||(n.id%730)||' day'),1,
      c.id,c.name,c.name_key,c.sales_rep,lower(c.sales_rep),1,100,100,100,0,'USD','USD',json_object('id',n.id,'currencyCode','USD','amountFormatVersion',2)
    FROM n JOIN customer c ON c.id=1+(n.id%601)`);
  if(mixed)db.run("UPDATE sales_order SET sales_rep='Rep '||((customer_id+1)%6),sales_rep_key='rep '||((customer_id+1)%6) WHERE accounting_date>='2025-06-15'");
  db.run(`INSERT INTO order_payment(id,order_id,order_no,pay_time,recorded_action,customer_id,customer,customer_key,sales_rep,sales_rep_key,amount,cash_amount,sales_commission_rate,payload_json)
    SELECT id,id,order_no,accounting_date||' 12:00:00',1,customer_id,customer,customer_key,sales_rep,sales_rep_key,100,100,0.125,'{}' FROM sales_order`);
  db.run(`INSERT INTO sales_order_item(order_id,order_no,line_index,line_id,goods_id,item_name,size,color,unit_price,quantity,amount,payload_json)
    SELECT s.id,s.order_no,0,'line-'||s.id,g.id,g.name,g.size,g.color,100,1,100,'{}' FROM sales_order s JOIN goods g ON g.id=1+(s.id%80)`);
  db.run('COMMIT');
  const seedMs=performance.now()-started;sample('seeded');
  const buildStarted=performance.now();projection.rebuildMoneyProjection(db);const buildMs=performance.now()-buildStarted;sample('built');
  const cardinalities=Object.fromEntries(['money_financial_event','money_goods_event',...Object.values(support.MODELS).map(model=>model.table)].map(table=>[table,Number(scalar(db,`SELECT COUNT(*) FROM ${table}`))]));
  assert.equal(cardinalities.money_financial_event,2*count);assert.equal(cardinalities.money_goods_event,count);
  assert(cardinalities.money_financial_rep_month_rollup<400);
  const h={rows,scalar,
    appendDateRangeFilter(where,params,column,filters){if(filters.startDate){params.$from=filters.startDate;where.push(column+'>=$from');}if(filters.endDate){params.$to=filters.endDate;where.push(column+'<=$to');}},
    appendSalesRepScopeFilter(where,params,column,filters,prefix='scope'){if(Object.hasOwn(filters,'__scopeSalesReps')){const keys=filters.__scopeSalesReps.map((value,index)=>{const key='$'+prefix+index;params[key]=value;return key;});where.push(keys.length?`lower(${column}) IN (${keys.join(',')})`:'0=1');}},
    goodsCategoryPathCte:()=>"WITH category_path AS (SELECT id,'0001' AS priority_path FROM goods_category)",goodsColorPriorityValueSql:()=>"CASE WHEN e.color='A' THEN 0 ELSE 1 END",goodsSizeOrderSql:value=>`CAST(${value} AS REAL)`,isoWeekRange(){throw Error('unused');}};
  const stats=require('../src/store/money-reporting').queryMoneyStats,timings=[];
  for(const [module,filters] of [['dailySales',{period:'all'}],['salesRepStats',{period:'all'}],['customerAccounts',{period:'all'}],['salesRanking',{period:'all'}],
    ['merchandisingStats',{period:'2025-06'}],['salesRepStats',{period:'2025',__scopeSalesReps:['rep 1','rep 3']}],['customerAccounts',{startDate:'2025-02-15',endDate:'2025-05-10'}],['salesRanking',{exactCustomer:'Buyer 001',period:'all'}]]){
    const before=performance.now(),result=stats(db,module,{filters,page:1,pageSize:30},h);
    timings.push({module,filters,elapsedMs:performance.now()-before,total:result.total,pageRows:result.rows.length});
    if(filters.period==='all'&&!filters.exactCustomer){
      assert.equal(result.summary.orderAmount??result.summary.salesAmount,count*100);
      assert.equal(result.summary.orderCount??result.summary.salesQty,count);
    }
    if(module==='salesRepStats'&&filters.period==='all'){
      const expected=new Map();
      for(const row of rows(db,'SELECT sales_rep AS rep,substr(accounting_date,1,7) AS month,COUNT(*) AS count FROM sales_order GROUP BY sales_rep,substr(accounting_date,1,7)'))expected.set(row.rep,(expected.get(row.rep)||0)+Math.floor((row.count*25+1)/2));
      for(const row of result.rows)assert.equal(row.commissionAmount,expected.get(row.name),'Monthly exact rates post once per representative/month');
    }
  }
  sample('queried');
  const beforeChanges=Number(scalar(db,'SELECT total_changes()')),writeStarted=performance.now();
  db.run('BEGIN');db.run("UPDATE order_payment SET pay_time='2025-12-31 15:00:00' WHERE id=1");
  const impact=projection.flushMoneyProjection(db);db.run('COMMIT');
  const changedRows=Number(scalar(db,'SELECT total_changes()'))-beforeChanges,writeMs=performance.now()-writeStarted;
  assert(changedRows<200);assert.equal(impact.affectedSources,1);
  const evidence={createdAt:new Date().toISOString(),kind:'isolated-memory-algorithm-validation',engine:native?'native':'sqljs',orderCount:count,mixedHistoricalRepresentatives:mixed,sourceHashes,sourceHashesAfter:hashes(),seedMs,buildMs,cardinalities,timings,changedRows,writeMs,memory,
    qualification:'Not a million-order release gate, disk benchmark, whole-application memory gate, or eight-hour stability test.'};
  const output=require('./test-evidence-path').validationPath('business',`coarse-${native?'native':'sqljs'}-${count}${mixed?'-mixed':''}.json`);fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(evidence,null,2)+'\n');
  db.close();console.log('MONEY_COARSE_PROJECTION_PASS',JSON.stringify(evidence));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
