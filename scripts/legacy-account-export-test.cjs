'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { adaptLegacyAccountExport } = require('../src/store/legacy-account-export');
const { seedFixture } = require('./legacy-commission-backfill-test.cjs');
const sourceFixture = require('./store-source-fixture.cjs');

const schema = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
const month = '2026-08';

function run(db, queryStore) {
  const { sqlRows: rows, dbScalar: scalar } = queryStore;
  db.run(schema);

  function insert(table, record) {
    const fields = Object.keys(record);
    db.run(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(field => '$'+field).join(',')})`,
      Object.fromEntries(fields.map(field => ['$'+field, record[field]])));
  }
  function customer(id, name, rep = 'A') {
    insert('customer', { id, name, name_key: name.toLowerCase(), sales_rep: rep, sales_rep_key: rep.toLowerCase(), payload_json: '{}' });
    return { id: 987, sourceCustomerId: id, name, commissionBalance: 71, currencyCode: 'GBP', customerCommission: 777 };
  }
  function party(buyer, rep) {
    return { customer: buyer.name, customer_key: buyer.name.toLowerCase(), customer_id: buyer.sourceCustomerId, sales_rep: rep, sales_rep_key: rep.toLowerCase() };
  }
  function order(id, buyer, currency, options = {}) {
    const rep = options.rep || 'A', date = options.date || '2026-08-02';
    const record = { id, order_no: 'EX-'+id, ...party(buyer, rep), order_date: date, accounting_date: date, financial_effective: 1,
      order_amount: 10000, commission_currency_code: currency, payload_json: '{}', ...options.fields };
    insert('sales_order', record); return record;
  }
  function payment(id, source, date, earned, fields = {}) {
    const record = { id, order_id: source.id, order_no: source.order_no, customer: source.customer, customer_id: source.customer_id,
      customer_key: source.customer_key, sales_rep: source.sales_rep, sales_rep_key: source.sales_rep_key, pay_time: date, recorded_action: 1,
      cash_amount: 1000, commission_earned: earned, customer_commission_rate: 0.99, payload_json: '{}', ...fields };
    insert('order_payment', record); return record;
  }
  function returned(id, buyer, source, date, reversal, fields = {}) {
    const record = { id, return_no: 'RET-'+id, source_order_no: source?.order_no || '', ...party(buyer, 'A'), return_date: date,
      quantity: 1, deduction_amount: 100, commission_reversal: reversal, customer_commission_rate: 0.99, payload_json: '{}', ...fields };
    insert('return_order', record); return record;
  }
  function entry(key, buyer, date, currency, amount, fields) {
    insert('customer_commission_ledger', { event_key: key, customer_id: buyer.sourceCustomerId, customer_name_snapshot: buyer.name,
      occurred_at: date, created_at: date, period: date.slice(0,7), event_type: 'earn', status: 'posted',
      currency_code: currency, earned_amount: amount, ...fields });
  }

  insert('system_config',{id:901,code:'currency_code',name:'Currency',value:'CNY',payload_json:'{}'});
  for (const [id,code,date] of [[10,null,'2001-01-10'],[11,'CNY','2001-01-10'],[12,'USD','2001-01-10'],[13,null,'2099-01-10']]) {
    const beforeMigration=customer(id,'Before migration '+id);
    const historicalOrder=order(id,beforeMigration,null,{date,fields:{payload_json:JSON.stringify(code?{currencyCode:code}:{})}});
    payment(id,historicalOrder,date,0,{customer_commission_rate:0.05});
  }
  const rule=queryStore.legacyCommissionRuleVersion(db);
  queryStore.migrateLegacyCommissionPayloads(db,rule);
  assert.deepEqual(queryStore.migrateLegacyCommissionRows(db,rule),[]);
  assert.deepEqual(rows(db,'SELECT commission_currency_code FROM sales_order WHERE id=10'),[{commission_currency_code:'CNY'}]);
  assert.deepEqual(rows(db,'SELECT actor,currency_code,earned_amount FROM customer_commission_ledger WHERE payment_id=10'),
    [{actor:'system-migration',currency_code:'CNY',earned_amount:50}]);
  const archive = seedFixture(db, rows, scalar);
  db.run("UPDATE customer SET sales_rep='A',sales_rep_key='a'");
  for (const table of ['sales_order', 'order_payment']) db.run(`UPDATE ${table} SET customer_key=lower(trim(customer)),sales_rep='A',sales_rep_key='a'`);

  const scoped = { period: month, __scopeSalesReps: ['A'] }, day = { ...scoped, mode: 'day', period: '2026-08-02' };
  const helpers = { rows: queryStore.sqlRows, periodFilterSql: queryStore.periodFilterSql,
    salesRepScopeAndSql: queryStore.salesRepScopeAndSql, monthSummaryPeriod: queryStore.monthSummaryPeriod
  };
  const page = (...records) => ({ rows: records, page: 3, pageSize: 2, pageCount: 5, total: 10, summary: {total:10} });
  const adapt = (result, filters = scoped) => adaptLegacyAccountExport(db, { result, filters }, helpers);
  const values = (buyer, filters) => adapt(page(buyer),filters).rows.map(({currencyCode,customerCommission})=>[currencyCode,customerCommission]);
  const blocked = (buyer, code, filters) => assert.throws(()=>values(buyer,filters), {code});

  const historical = { sourceCustomerId: archive.focus.customerId, name:'Historical buyer B' };
  assert.deepEqual(values(historical), [['NGN',950+950+5950+4200]], 'posted legacy earnings, not the rounded payment headers');

  const buyer=customer(100,'Scoped buyer'), excluded=customer(102,'Excluded'), separate=customer(103,'Independent');
  const sale=order(1000,buyer,'USD');
  payment(1100,sale,'2026-08-02',710,{commission_event_key:'pay-1100'});
  entry('pay-1100',buyer,'2026-08-02','USD',300,{source_type:'order_payment',payment_id:1100,order_id:sale.id,order_no:sale.order_no,status:'settled'});
  const refund=returned(1200,buyer,sale,'2026-08-03',195);
  const link={source_type:'return_order',event_type:'reversal',return_id:refund.id,return_no:refund.return_no,order_no:sale.order_no,order_id:sale.id};
  entry('return-1',buyer,'2026-08-03','USD',-120,link);
  entry('return-2',buyer,'2026-08-04','USD',20,{...link,event_type:'restoration'});
  entry('return-void',buyer,'2026-08-04','GBP',500,{...link,status:'void'});
  entry('unrelated',buyer,'2026-08-02','NGN',500,{source_type:'commission_payable',event_type:'settlement'});
  entry('late-change',buyer,'2026-09-01','USD',10,link);
  order(1001,buyer,'CNY',{date:'2026-07-31'});
  const hidden=order(1002,buyer,'NGN',{rep:'B'});
  payment(1102,hidden,'2026-08-02',1000);
  returned(1202,buyer,hidden,'2026-08-02',200,{sales_rep:'B',sales_rep_key:'b'});
  const unpaid=order(1003,buyer,'XOF',{fields:{financial_effective:0,accounting_date:''}});
  returned(1203,buyer,unpaid,'2026-08-02',900);
  returned(1204,buyer,sale,'2026-08-02',700,{deleted_at:'2026-08-02',payload_json:'{"currencyCode":"EUR"}'});
  const duplicate=customer(101,'Scoped buyer'), same=order(1004,duplicate,'USD');
  payment(1104,same,'2026-08-05',14);
  assert.deepEqual(values(buyer),[['USD',300-120+20+14]]);
  assert.deepEqual(values(buyer,day),[['USD',300]]);
  assert.deepEqual(values(buyer,{...day,period:'2026-08-03'}),[['USD',-120]]);
  assert.deepEqual(values(buyer,{...day,period:'2026-08-04'}),[['USD',20]]);
  blocked(buyer,'LEGACY_ACCOUNT_MIXED_CURRENCY',{period:month});
  blocked(buyer,'LEGACY_ACCOUNT_MIXED_CURRENCY',{period:month,currencyCode:'USD'});

  const excludedOrder=order(1006,excluded,'NGN',{fields:{payload_json:'{"customerCommissionExcluded":true}'}});
  payment(1106,excludedOrder,'2026-08-02',800);
  returned(1206,excluded,excludedOrder,'2026-08-02',200);
  returned(1207,separate,null,'2026-08-02',600,{payload_json:'{"currencyCode":"XOF"}'});
  const original=page(excluded,separate), before=structuredClone(original);
  const augmented=adapt(original);
  assert.deepEqual(augmented,{...before,rows:[{...before.rows[0],currencyCode:'NGN',customerCommission:0},{...before.rows[1],currencyCode:'XOF',customerCommission:0}]});
  assert.deepEqual(original,before);
  assert.strictEqual(adapt(page()).rows.length,0);

  const deferred=customer(110,'Deferred');
  const first=order(1110,deferred,'EUR',{date:'2026-08-02'});
  returned(1210,deferred,first,'2026-07-31',25);
  entry('deferred-return',deferred,'2026-07-31','EUR',-16,{source_type:'return_order',event_type:'reversal',return_id:1210,order_no:first.order_no,order_id:first.id});
  assert.deepEqual(values(deferred,day),[['EUR',-16]]);
  blocked(deferred,'MONEY_CURRENCY_MISSING',{...day,period:'2026-07-31'});

  const missing=customer(111,'No currency');
  order(1111,missing,null); order(1112,missing,'NGN');
  blocked(missing,'MONEY_CURRENCY_MISSING');
  const inconsistent=customer(112,'Conflict');
  order(1113,inconsistent,'NGN',{fields:{payload_json:'{"currencyCode":"USD"}'}});
  blocked(inconsistent,'LEGACY_ACCOUNT_MIXED_CURRENCY');
  blocked(buyer,'MONEY_CURRENCY_MISSING',{...scoped,__scopeSalesReps:[]});
  const offPage=customer(113,'Another buyer');
  order(1114,offPage,'XOF');order(1115,offPage,'EUR');
  assert.deepEqual(values(excluded),[['NGN',0]],'off-page conflicts must not block this page');

  const archiveOnly=customer(114,'Ledger currency only'), noCode=order(1116,archiveOnly,null);
  payment(1116,noCode,'2026-08-02',10000,{commission_event_key:'ledger-only'});
  entry('ledger-only',archiveOnly,'2026-08-02','GBP',57,{source_type:'order_payment',payment_id:1116,order_id:noCode.id,order_no:noCode.order_no});
  assert.deepEqual(values(archiveOnly),[['GBP',57]]);
  const badParent=customer(115,'Unscoped parent'), outside=order(1117,badParent,'GBP',{rep:'B'});
  returned(1217,badParent,outside,'2026-08-02',1);
  blocked(badParent,'LEGACY_ACCOUNT_SOURCE_INVALID');

  const lifecycleBuyer=customer(116,'Lifecycle'), lifeOrder=order(1118,lifecycleBuyer,'USD',{date:'2026-07-31'});
  for (const [id,date,marker,amount] of [[1120,'2026-08-02','reversal',-700],[1121,'2026-08-02','reversal',-30],[1122,'2026-08-04','restoration',730]]) {
    payment(id,lifeOrder,date,amount,{payload_json:JSON.stringify({[marker]:true})});
  }
  for (const [date,kind,amount] of [['2026-08-02','deletion',-81],['2026-08-02','deletion',-19],['2026-08-04','restoration',100]]) {
    entry(kind+amount,lifecycleBuyer,date,'USD',amount,{source_type:'sales_order',event_type:kind,order_id:lifeOrder.id,order_no:lifeOrder.order_no});
  }
  assert.deepEqual(values(lifecycleBuyer,day),[['USD',-100]]);
  assert.deepEqual(values(lifecycleBuyer,{...day,period:'2026-08-04'}),[['USD',100]]);
  assert.deepEqual(values(lifecycleBuyer),[['USD',0]]);
  const adjustmentOnly=customer(117,'Adjustment only'), deleted=order(1119,adjustmentOnly,'EUR',{date:'2026-07-10',fields:{deleted_at:'2026-08-02'}});
  insert('financial_adjustment',{adjustment_no:'ADJ-1',order_id:deleted.id,order_no:deleted.order_no,customer:adjustmentOnly.name,
    sales_rep:'A',adjustment_date:'2026-08-02',order_amount:-10000,customer_commission:0,payload_json:'{"adjustmentType":"order-delete"}'});
  assert.deepEqual(values(adjustmentOnly,{period:month}),[['EUR',0]]);
  const typed=customer(118,'Tender only'), tenderOrder=order(1124,typed,null);
  payment(1124,tenderOrder,'2026-08-02',42);
  insert('order_payment_tender',{payment_id:1124,order_id:1124,line_index:0,method:'cash',currency:'USD',amount:1000,payload_json:'{}'});
  assert.deepEqual(values(typed),[['USD',42]]);
  insert('order_payment_tender',{payment_id:1124,order_id:1124,line_index:1,method:'cash',currency:'NGN',amount:1,payload_json:'{}'});
  blocked(typed,'LEGACY_ACCOUNT_MIXED_CURRENCY');
  const collided=customer(119,'Conflicting payments'), collisionOrder=order(1125,collided,'USD');
  payment(1125,collisionOrder,'2026-08-02',50,{commission_event_key:'shared-event'});
  payment(1126,collisionOrder,'2026-08-02',50,{commission_event_key:'shared-event'});
  entry('shared-event',collided,'2026-08-02','USD',50,{source_type:'order_payment',event_type:'legacy_payment_earned',payment_id:800000,
    order_id:collisionOrder.id,order_no:collisionOrder.order_no});
  blocked(collided,'LEGACY_ACCOUNT_SOURCE_INVALID');
  const unknown=customer(120,'Unknown currency');order(1127,unknown,'XYZ');
  blocked(unknown,'MONEY_CURRENCY_UNSUPPORTED');
  blocked(buyer,'LEGACY_ACCOUNT_PERIOD_UNSUPPORTED',{startDate:'2026-08-02',endDate:'2026-08-04',__scopeSalesReps:['A']});

  const reassigned=customer(121,"Transfer O'Brien 5%_"), oldAssignment=order(1128,reassigned,'USD');
  payment(1129,oldAssignment,'2026-08-02',999,{cash_amount:700,commission_event_key:'reassign-old'});
  entry('reassign-old',reassigned,'2026-08-02','USD',111,{source_type:'order_payment',payment_id:1129,order_id:oldAssignment.id,order_no:oldAssignment.order_no});
  const oldReturn=returned(1228,reassigned,oldAssignment,'2026-08-02',95);
  entry('reassign-old-return',reassigned,'2026-08-02','USD',-11,{source_type:'return_order',event_type:'reversal',return_id:oldReturn.id,order_id:oldAssignment.id,order_no:oldAssignment.order_no});
  const oldFilters={period:month,customer:reassigned.name,__scopeSalesReps:['A']};
  assert.deepEqual(accountValues(adapt(queryStore.customerAccountStatsPagedFromDb(db,oldFilters,{page:1,pageSize:1}),oldFilters)),
    [['A',1,700,1,'USD',111-11]],'old representative before offline reassignment');
  db.run("UPDATE customer SET sales_rep=$rep,sales_rep_key=lower($rep) WHERE id=$id",{$rep:nextRep,$id:reassigned.sourceCustomerId});
  const newAssignment=order(1130,reassigned,'USD',{rep:nextRep,date:'2026-08-03'});
  payment(1131,newAssignment,'2026-08-03',888,{cash_amount:900,commission_event_key:'reassign-new'});
  entry('reassign-new',reassigned,'2026-08-03','USD',222,{source_type:'order_payment',payment_id:1131,order_id:newAssignment.id,order_no:newAssignment.order_no});
  const newReturn=returned(1230,reassigned,newAssignment,'2026-08-04',94,{sales_rep:nextRep,sales_rep_key:nextRep.toLowerCase()});
  entry('reassign-new-return',reassigned,'2026-08-04','USD',-22,{source_type:'return_order',event_type:'reversal',return_id:newReturn.id,order_id:newAssignment.id,order_no:newAssignment.order_no});
  for (const [table,ids] of [['sales_order',[1128,1130]],['order_payment',[1129,1131]],['return_order',[1228,1230]]]) {
    assert.deepEqual(rows(db,`SELECT sales_rep FROM ${table} WHERE id IN ($old,$new) ORDER BY id`,{$old:ids[0],$new:ids[1]}).map(row=>row.sales_rep),['A',nextRep]);
  }
  db.run("UPDATE customer SET payload_json=$payload WHERE id=$id",{$id:missing.sourceCustomerId,$payload:'{"currencyCode":"GBP","customerCommission":777}'});
  const stray=customer(122,'Wrong tender parent',nextRep), previous=order(1132,stray,'GBP');
  const blank=order(1133,stray,null,{rep:nextRep});
  payment(1134,blank,'2026-08-02',31);
  insert('order_payment_tender',{payment_id:1134,order_id:previous.id,order_no:previous.order_no,line_index:0,method:'cash',currency:'GBP',amount:1000,payload_json:'{}'});
  const known=customer(123,'No currency Z verified'), knownOrder=order(1135,known,'EUR');
  payment(1135,knownOrder,'2026-08-02',17);
  for (const [id,raw,code] of [[1136,{cashAmount:1000},'CNY'],[1137,{cashAmount:1000,paymentSplits:[{method:'cash',amount:1000}]},'CNY'],
    [1138,{cashAmount:1000,paymentTenders:[{lineIndex:4,method:'cash',amount:1000,currency:'EUR'}]},'EUR']]) {
    const synthetic=customer(id,'Generated tender '+id), parent=order(id,synthetic,null);
    payment(id,parent,'2026-08-02',31,{payload_json:JSON.stringify(raw)});
    const [tender]=require('../src/shared/mobile-order').paymentRecordTenders(raw,{configs:[{code:'currency_code',value:'CNY'}]});
    assert.equal(tender.currency,code);
    insert('order_payment_tender',{payment_id:id,order_id:id,order_no:parent.order_no,line_index:tender.lineIndex,method:tender.method,currency:tender.currency,amount:tender.amount,payload_json:JSON.stringify(tender)});
  }
  queryStore.rebuildPeriodSummaries(db,{periods:[month],customerKeys:[reassigned.name.toLowerCase(),buyer.name.toLowerCase()]});

  db.run('PRAGMA query_only=ON');
  const changes=queryStore.dbScalar(db,'SELECT total_changes()');
  assert.deepEqual(values(buyer),[['USD',214]]);
  assert.equal(queryStore.dbScalar(db,'SELECT total_changes()'),changes);
}

const nextRep="B d'Amico";
function accountValues(result) {
  return result.rows.map(row=>[row.salesRep,row.orderCount,row.paidAmount,row.returnsQty,row.currencyCode,row.customerCommission]);
}

async function verifyPages(query) {
  const buyer={selectedPeriod:month,customer:"Transfer O'Brien 5%_"};
  const current={...buyer,__scopeSalesReps:[' '+nextRep.toUpperCase()+' ',nextRep]};
  const page=await query(current);
  const evidence={currentRep:accountValues(page),blocked:{}};
  const refuses=async(label,filters,code)=>assert.rejects(()=>query(filters),error=>{
    assert.equal(error.status,409,label); assert.equal(error.code,code,label);
    evidence.blocked[label]=error.code;
    return true;
  });
  assert.deepEqual([page.page,page.pageSize,page.total,page.rows[0].sourceCustomerId],[1,1,1,121]);
  assert.deepEqual(accountValues(page),[[nextRep,1,900,1,'USD',222-22]]);
  assert.deepEqual(accountValues(await query({...current,selectedPeriod:'2026-08-04',mode:'day'})),[[nextRep,0,0,1,'USD',-22]]);
  evidence.formerRep=accountValues(await query({...buyer,__scopeSalesReps:['A']}));
  assert.deepEqual(evidence.formerRep,[]);
  for (const scope of [[],['B']]) assert.deepEqual(accountValues(await query({...buyer,__scopeSalesReps:scope})),[]);
  for (const filters of [buyer,{...buyer,__scopeSalesReps:['A',nextRep]}]) {
    const combined=accountValues(await query(filters));
    assert.deepEqual(combined,[[nextRep,2,1600,2,'USD',111-11+222-22]]);
    evidence[filters.__scopeSalesReps?'bothReps':'admin']=combined;
  }
  const noCurrency={period:month,customer:'No currency',currencyCode:'USD',__scopeSalesReps:['A']};
  const plain=(await query(noCurrency,false)).rows;
  assert.deepEqual(plain.map(row=>[row.sourceCustomerId,row.orderCount,row.currencyCode]),[[111,2,'GBP']]);
  await refuses('missingOnPageOne',noCurrency,'MONEY_CURRENCY_MISSING');
  const second=await query(noCurrency,true,2);
  assert.deepEqual([second.page,second.pageCount,second.total,second.rows[0].sourceCustomerId],[2,2,2,123]);
  assert.deepEqual(accountValues(second),[['A',1,1000,0,'EUR',17]]);
  await refuses('mixedDespiteFilter',{period:month,customer:'Scoped buyer',currencyCode:'USD'},'LEGACY_ACCOUNT_MIXED_CURRENCY');
  const wrongParent={period:month,customer:'Wrong tender parent',__scopeSalesReps:[nextRep]};
  assert.deepEqual((await query(wrongParent,false)).rows.map(row=>[row.orderCount,row.paidAmount]),[[1,1000]]);
  await refuses('wrongTenderParent',wrongParent,'LEGACY_ACCOUNT_SOURCE_INVALID');
  const archived={period:'2001-01',__scopeSalesReps:['A']};
  await refuses('migrationOnly',{...archived,customer:'Before migration 10'},'MONEY_CURRENCY_MISSING');
  await refuses('futureDatedMigrationOnly',{...archived,period:'2099-01',customer:'Before migration 13'},'MONEY_CURRENCY_MISSING');
  assert.deepEqual(accountValues(await query({...archived,customer:'Before migration 11'})),[['A',1,1000,0,'CNY',50]]);
  await refuses('migrationConflict',{...archived,customer:'Before migration 12'},'LEGACY_ACCOUNT_MIXED_CURRENCY');
  for (const id of [1136,1137]) {
    await refuses('derivedTender'+id,{period:month,customer:'Generated tender '+id,__scopeSalesReps:['A']},'MONEY_CURRENCY_MISSING');
  }
  assert.deepEqual(accountValues(await query({period:month,customer:'Generated tender 1138',__scopeSalesReps:['A']})),[['A',1,1000,0,'EUR',31]]);
  return evidence;
}

(async()=>{
  const record={name:'legacy-account-export',engine:'sql.js + node:sqlite',directory:sourceFixture.fixtureDirectory('v1-account'),checks:[]};
  const snapshot=sourceFixture.captureStability(['src/store/legacy-account-export.js'],[__filename]);
  let db,fixtureFile,failure;
  try {
    process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='1';
    const {api}=sourceFixture.compileStore('runDatabaseQuery,customerAccountStatsPagedFromDb,customerAccountStatsFromSummaryDb,rebuildPeriodSummaries,legacyCommissionRuleVersion,migrateLegacyCommissionPayloads,migrateLegacyCommissionRows,wrapNativeSqliteDatabase,sqlRows,dbScalar,periodFilterSql,salesRepScopeAndSql,monthSummaryPeriod',record.directory);
    const SQL=await sourceFixture.sqlJs();
    db=new SQL.Database();
    run(db,api);
    const file=path.join(record.directory,'report.sqlite');
    fs.writeFileSync(file,db.export(),{flag:'wx'}); fixtureFile=file;
    db.close(); db=null;
    const integrated=await verifyPages(async(filters,reportAccountExport=true,page=1)=>{
      const result=await api.runDatabaseQuery('stats',{module:'customerAccounts',filters,page,pageSize:1,pagePolicy:'strict',reportAccountExport},file);
      assert.equal(result.engine,'sqljs');
      return result;
    });
    record.checks.push({engine:'sql.js',path:'integrated export / ordinary stats',evidence:integrated});
    const {MaintenanceSqlite}=require('../src/store/maintenance-sqlite');
    db=api.wrapNativeSqliteDatabase(new MaintenanceSqlite(':memory:'));
    run(db,api);
    const comparison=await verifyPages(async(filters,reportAccountExport=true,page=1)=>{
      const options={page,pageSize:1};
      const result=api.customerAccountStatsFromSummaryDb(db,filters,options)||api.customerAccountStatsPagedFromDb(db,filters,options);
      return reportAccountExport?adaptLegacyAccountExport(db,{result,filters},{...api,rows:api.sqlRows}):result;
    });
    assert.deepEqual(comparison,integrated);
    record.checks.push({engine:'node:sqlite',path:'same V1 page SQL and named bindings',matchesSqlJs:true});
    record.assertionsCompleted=true;
  } catch (error) { failure=error; }
  finally { await sourceFixture.finalize(record,failure,()=>{db?.close(); if(fixtureFile)fs.unlinkSync(fixtureFile);},snapshot); }
  if (record.passed) console.log('LEGACY_ACCOUNT_EXPORT_PASS sql.js + node:sqlite (V1)');
})().catch(error=>sourceFixture.failEarly(error,'legacy-account-export'));
