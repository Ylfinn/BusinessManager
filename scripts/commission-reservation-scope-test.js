'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD'});
  await f.store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Reservation rep',baseSalary:'0',commissionRate:0,actor:'admin',actorId:1});
  const buyer=await f.store.mutateActionInDatabase('desktop-customer-save',{name:'Reservation scope buyer',salesRep:'Reservation rep',actor:'admin',actorId:1});
  const db=new f.SQL.Database(fs.readFileSync(f.file));require('../src/store/money-sql').registerMoneySql(db,'sqljs');
  const commission=require('../src/store/customer-commission'),{formatBusinessNo}=require('../src/shared/business-number');
  const scalar=sql=>Object.values(f.rows(db,sql)[0]||{})[0];
  const mutate=()=>require('../src/shared/money-scope').withMoneyScope({amountFormatVersion:2,currencyCode:'USD'},()=>
    commission.mutateCustomerCommission(db,'desktop-commission-adjustment-save',{customerId:buyer.id,currencyCode:'USD',amount:-100,period:new Date().toISOString().slice(0,7),reason:'Reservation scope regression',actor:'admin',actorId:1}));
  let request;
  const reserve=value=>{
    request=value;assert.equal(value.day,value.occurredAt.slice(0,10),'CP/CA must retain their existing UTC calendar-day convention');
    const key=value.prefix+':'+value.day;
    db.run("INSERT INTO business_no_counter(counter_key,prefix,business_date,max_no,payload_json) VALUES($key,$prefix,$day,42,'{}') ON CONFLICT(counter_key) DO UPDATE SET max_no=MAX(max_no,42)",{$key:key,$prefix:value.prefix,$day:value.day});
    return {businessNo:formatBusinessNo(value.prefix,value.day,42)};
  };
  const raw=db.exec.bind(db);
  db.exec=(sql,...args)=>{assert(!/AS businessNo FROM customer_commission_adjustment/.test(sql),'The trusted reservation scope must avoid legacy per-number history scans');return raw(sql,...args);};
  db.run('BEGIN');const first=commission.withCommissionNumberReservation(db,reserve,mutate);db.run('COMMIT');db.exec=raw;
  assert.equal(first.adjustmentNo,formatBusinessNo('CA',request.day,42));
  db.run('BEGIN');const second=mutate();db.run('COMMIT');
  assert.equal(second.adjustmentNo,formatBusinessNo('CA',request.day,43),'Outside the trusted scope, the legacy fallback must remain installed');
  const before={counter:scalar('SELECT MAX(max_no) FROM business_no_counter'),adjustments:scalar('SELECT COUNT(*) FROM customer_commission_adjustment')};
  db.run('SAVEPOINT invalid_number');
  assert.throws(()=>commission.withCommissionNumberReservation(db,()=>formatBusinessNo('CP',request.day,44),mutate),/inconsistent business number/);
  db.run('ROLLBACK TO invalid_number');db.run('RELEASE invalid_number');
  assert.equal(scalar('SELECT MAX(max_no) FROM business_no_counter'),before.counter);assert.equal(scalar('SELECT COUNT(*) FROM customer_commission_adjustment'),before.adjustments);
  assert.throws(()=>commission.withCommissionNumberReservation(db,async()=>'',mutate),/synchronous/);
  db.close();console.log('COMMISSION_RESERVATION_SCOPE_PASS (trusted routing, UTC day, fallback restoration, malformed result rollback)');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
