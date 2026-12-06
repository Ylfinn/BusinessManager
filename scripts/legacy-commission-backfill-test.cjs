'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const native=require('../src/store/backup-native'),{checksum}=require('../src/store/business-backup');
const helper=require('../src/store/legacy-commission-backfill');
const json=JSON.stringify;

// A synthetic pre-rule collection audit and the separately created legacy
// migration ledger reproduce the verified historical archive protocol. No
// existing user ledger is edited, and no current catalog rate is consulted.
function seedFixture(db,rows,scalar){
  const insert=(table,value)=>{const fields=Object.keys(value),params=Object.fromEntries(fields.map(field=>['$'+field,value[field]]));
    db.run(`INSERT INTO ${table}(${fields.join(',')}) VALUES(${fields.map(field=>'$'+field).join(',')})`,params);};
  const next=table=>Number(scalar(db,`SELECT COALESCE(MAX(id),0)+1 FROM ${table}`,{},1));
  const time='2026-08-18T19:36:33.266Z';
  const customerIds=[];
  for(const name of['Historical buyer A','Historical buyer B','Historical buyer C']){const value=next('customer');customerIds.push(value);
    insert('customer',{id:value,name,name_key:name.toLowerCase(),payload_json:json({id:value,name,commissionBalance:0,returnBalance:0})});}
  const ruleId=next('commission_rule'),versionId=next('commission_rule_version');
  insert('commission_rule',{id:ruleId,code:'legacy-backfill-'+ruleId,name:'Historical product commission',created_at:time,updated_at:time});
  const snapshot={id:versionId,ruleId,payloadVersion:1,type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly',currencyCode:'NGN',moneyStep:100,businessTimeZone:'Africa/Lagos'};
  insert('commission_rule_version',{id:versionId,rule_id:ruleId,version_no:1,status:'active',rule_type:'product_rate',basis_type:'actual_payment',tier_algorithm:'volume',fulfillment_type:'monthly',currency_code:'NGN',money_step:100,business_time_zone:'Africa/Lagos',snapshot_json:json(snapshot),created_at:time,updated_at:time,payload_json:json(snapshot)});
  const goods=[];
  for(let i=0;i<4;i++){const value=next('goods');goods.push(value);insert('goods',{id:value,name:'Historical fixture goods '+i,size:String(i+10),color:'NATURE',price:19000,stock:50,customer_commission_rate:0.09,payload_json:json({id:value,name:'Historical fixture goods '+i,stock:50,customerCommissionRate:0.09})});}
  const cases=[{customer:customerIds[0],bases:[1900,3100,1900,3000],raw:[100,200,100,200],earned:495,header:500,synthetic:true},
    {customer:customerIds[1],bases:[19000],raw:[950],earned:950,header:1000},
    {customer:customerIds[1],bases:[19000],raw:[950],earned:950,header:1000},
    {customer:customerIds[1],bases:[38000,24000,57000],raw:[1900,1200,2850],earned:5950,header:6000},
    ...Array.from({length:13},()=>({customer:customerIds[2],bases:[2000],raw:[100],earned:100,header:100})),
    {customer:customerIds[1],bases:[84000],raw:[4200],earned:4200,header:4200,stable:true}];
  const records=[];
  for(const[index,entry]of cases.entries()){
    const orderId=next('sales_order'),paymentId=Math.max(next('order_payment'),100000+index),ledgerId=next('customer_commission_ledger'),oldId=entry.stable?paymentId:200000+index;
    const customer=rows(db,'SELECT name FROM customer WHERE id=$id',{$id:entry.customer})[0].name;
    const orderNo='SO-20260809-'+String(3000+orderId).padStart(5,'0'),payTime='2026-08-09 12:'+String(index).padStart(2,'0')+':00',eventKey='legacy-payment:'+oldId;
    const amount=entry.bases.reduce((sum,value)=>sum+value,0);
    const originalAllocations=entry.bases.map((base,i)=>({orderLineId:orderNo+':'+(i+1),goodsId:goods[i],paymentAmount:base,commissionBase:base,customerCommissionRate:0.05,commissionAmount:entry.raw[i]}));
    const frozenAllocations=originalAllocations.map(a=>entry.synthetic?{...a}:{...a,commissionRuleVersionId:versionId,commissionEarned:a.commissionAmount,commissionDeferred:a.commissionAmount});
    const originalRecord={time:payTime,amount,cashAmount:amount,returnDeduction:0,commissionDeduction:0,source:'订单收款',method:'转账',remaining:0,
      ...(!entry.synthetic?{customerCommissionRate:0.05,customerCommissionRateLockedAt:payTime,allocations:originalAllocations}:{})};
    const paymentPayload={...originalRecord,customerCommissionRate:0.05,customerCommissionRateLockedAt:payTime,
      commissionRuleVersionId:versionId,commissionPeriod:'2026-08',commissionEventKey:eventKey,
      commissionEarned:entry.synthetic?entry.earned:entry.header,commissionDeferred:entry.synthetic?entry.earned:entry.header,
      commissionWalletCredit:0,commissionRecoveryApplied:0,customerId:entry.customer,allocations:frozenAllocations,
      paymentTenders:[{amount,currency:'NGN',method:'转账',financeAccountId:null}],financeSourceId:'OP:historical-'+orderNo,financeAllocations:[{accountId:1,amount,currency:'NGN'}],
      ...(entry.synthetic?{legacyAllocationsSynthesized:true}:{})};
    const orderItems=entry.bases.map((base,i)=>({lineId:orderNo+':'+(i+1),goodsId:goods[i],itemName:'Historical fixture goods '+i,quantity:1,unitPrice:base,amount:base,
      ...(!entry.synthetic?{customerCommissionRate:0.05}:{})}));
    const orderCopy={...paymentPayload};if(entry.synthetic)delete orderCopy.allocations;
    const orderPayload={id:orderId,orderNo,customer,customerId:entry.customer,date:payTime,paidAmount:amount,orderAmount:amount,payableAmount:amount,arrearsAmount:0,
      quantity:entry.bases.length,items:orderItems,paymentRecords:[orderCopy],commissionRuleVersionId:versionId,commissionCurrencyCode:'NGN',commissionRuleSnapshot:snapshot,collectionProcessed:true};
    insert('sales_order',{id:orderId,order_no:orderNo,order_date:payTime,accounting_date:payTime,customer,customer_id:entry.customer,quantity:entry.bases.length,
      order_amount:amount,payable_amount:amount,paid_amount:amount,arrears_amount:0,financial_effective:1,collection_processed:1,status:'已结清',commission_rule_version_id:versionId,
      commission_currency_code:'NGN',commission_basis_type:'actual_payment',commission_rule_type:'product_rate',commission_rule_snapshot_json:json(snapshot),payload_json:json(orderPayload)});
    for(const[i,item]of orderItems.entries())insert('sales_order_item',{id:next('sales_order_item'),order_id:orderId,order_no:orderNo,line_index:i+1,line_id:item.lineId,
      goods_id:item.goodsId,item_name:item.itemName,quantity:item.quantity,unit_price:item.unitPrice,amount:item.amount,customer_commission_rate:entry.synthetic?0:0.05,
      commission_rule_version_id:versionId,payload_json:json(item)});
    insert('order_payment',{id:paymentId,order_id:orderId,order_no:orderNo,customer,customer_id:entry.customer,pay_time:payTime,amount,cash_amount:amount,remaining:0,
      customer_commission_rate:0.05,customer_commission_rate_locked_at:payTime,sales_commission_rate:0.003,sales_commission_rate_locked_at:payTime,
      method:'转账',source:'订单收款',recorded_action:1,commission_rule_version_id:versionId,commission_event_key:eventKey,commission_period:'2026-08',
      commission_earned:entry.header,commission_deferred:entry.header,payload_json:json(paymentPayload)});
    for(const[i,allocation]of frozenAllocations.entries())insert('order_payment_item_allocation',{id:next('order_payment_item_allocation'),payment_id:paymentId,order_id:orderId,
      order_no:orderNo,order_line_id:allocation.orderLineId,goods_id:allocation.goodsId,payment_amount:allocation.paymentAmount,commission_base:allocation.commissionBase,
      customer_commission_rate:0.05,commission_amount:allocation.commissionAmount,commission_rule_version_id:entry.synthetic?null:versionId,
      commission_earned:entry.synthetic?allocation.commissionAmount:Math.round(allocation.commissionAmount/100)*100,
      commission_deferred:entry.synthetic?0:Math.round(allocation.commissionAmount/100)*100,
      commission_calculation_json:entry.synthetic?null:json({migrated:1,preserved:1}),payload_json:json(allocation)});
    insert('customer_commission_ledger',{id:ledgerId,event_key:eventKey,customer_id:entry.customer,customer_name_snapshot:customer,period:'2026-08',event_type:'legacy_payment_earned',
      occurred_at:payTime,order_id:orderId,order_no:orderNo,payment_id:oldId,rule_version_id:versionId,currency_code:'NGN',base_amount:amount,earned_amount:entry.earned,deferred_amount:entry.earned,
      status:'posted',source_type:'order_payment',source_id:oldId+'.0',actor:'system-migration',adjustment_reason:'升级迁移，保留历史计算结果',created_at:time,
      payload_json:json({migrated:true,preservedEarnedAmount:entry.earned})});
    const auditId=next('audit_log'),after={id:orderId,orderNo,customer,paymentRecords:[originalRecord]};
    insert('audit_log',{id:auditId,created_at:payTime,actor:'historical-operator',action:'订单收款',entity_type:'orders',entity_id:String(orderId),entity_no:orderNo,
      summary:orderNo+' 原收款',payload_json:json({id:auditId,createdAt:payTime,action:'订单收款',entityNo:orderNo,detail:{paymentRecord:originalRecord},after,afterJson:json(after)})});
    records.push({ledgerId,paymentId,orderId,orderNo,customerId:entry.customer,auditId,eventKey,synthetic:!!entry.synthetic});
  }
  db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  return {records,focus:records[1],synthetic:records[0],moneyRecords:records.slice(0,4),referenceRecords:records.slice(0,17),customerIds,ruleId,versionId,goodsIds:goods};
}
const omit=(row,keys)=>Object.fromEntries(Object.entries(row).filter(([key])=>!keys.includes(key)));
function tableSnapshot(db,rows){return Object.fromEntries(rows(db,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .map(({name})=>[name,rows(db,'SELECT * FROM '+native.quoted(name)+' ORDER BY '+native.tableOrder(db,name))]));}
async function createFixture(engine='native'){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-legacy-backfill-'+engine+'-'));
  let db,rows,scalar;
  if(engine==='sqljs'){
    const SQL=await require('../vendor/sqljs/node_modules/sql.js')();db=new SQL.Database();
    rows=(db,sql,params={})=>{const query=db.prepare(sql);try{query.bind(params);const values=[];while(query.step())values.push(query.getAsObject());return values;}finally{query.free();}};
    scalar=(db,sql,params={},fallback=null)=>Object.values(rows(db,sql,params)[0]||{})[0]??fallback;
  }else{db=native.openNativeDatabase(path.join(root,'fixture.sqlite'));rows=native.sqlRows;scalar=native.scalar;}
  db.run(fs.readFileSync(path.resolve(__dirname,'../database/schema.sql'),'utf8'));
  db.run('BEGIN');let seeded;
  try{seeded=seedFixture(db,rows,scalar);db.run('COMMIT');}catch(error){db.run('ROLLBACK');db.close();throw error;}
  return {root,db,rows,scalar,seeded,close(){db.close();}};
}
module.exports={seedFixture,createFixture};

async function controls(engine){
  const fixture=await createFixture(engine),{db,rows,scalar,seeded}=fixture;
  let count=0;
  try{
    const diagnose=record=>helper.diagnoseLegacyCommissionBackfill(db,record.ledgerId,rows,scalar);
    const before=tableSnapshot(db,rows),focus=seeded.focus;
    const initial=diagnose(focus);assert.equal(initial.proposal.money,true);assert.equal(initial.proposal.after.earnedAmount,950);count++;
    const synthetic=diagnose(seeded.synthetic);assert.equal(synthetic.proposal.reconstructedAllocations,true);
    assert.deepEqual(synthetic.proposal.allocationChanges.map(change=>change.fields.commission_amount),[95,155,95,150]);
    assert.match(synthetic.reason,/原记录未分商品计佣/);count++;
    const reconstruction=JSON.parse(synthetic.proposal.allocationChanges[0].fields.commission_calculation_json);
    const tables={customer_commission_payable:[{id:1,period:'2026-06',currency_code:'NGN',status:'paid',net_payable:0,
      payload_json:json({legacyAllocationReconstruction:reconstruction})}]};
    const moduleSnapshot={version:1,tables,counts:{customer_commission_payable:1},checksum:checksum(tables)};
    const snapshot={version:1,data:{configs:[{code:'currency_code',value:'NGN'}]},meta:{},modules:{commission:moduleSnapshot}};
    snapshot.checksum=checksum(snapshot);
    const migrationSource={schemaVersion:7,snapshot},migrationBefore=json(migrationSource);
    const migrated=require('../src/store/money-migration').planMoneyMigration(migrationSource);
    assert(migrated.canConvert,json(migrated.issues));
    const migratedProof=JSON.parse(migrated.proposedBackup.snapshot.modules.commission.tables.customer_commission_payable[0].payload_json).legacyAllocationReconstruction;
    assert.equal(migratedProof.preservedEarnedAmount,49500);
    assert.equal(migratedProof.rate,reconstruction.rate);assert.equal(migratedProof.paymentEventKey,reconstruction.paymentEventKey);
    assert.equal(json(migrationSource),migrationBefore);count++;
    const candidates=rows(db,'SELECT * FROM ('+helper.candidateSql+') ORDER BY issueKey LIMIT 5 OFFSET 0');assert.equal(candidates.length,5);count++;
    const mutateJson=(table,id,transform)=>{const row=rows(db,`SELECT payload_json FROM ${table} WHERE id=$id`,{$id:id})[0];
      db.run(`UPDATE ${table} SET payload_json=$payload WHERE id=$id`,{$payload:json(transform(JSON.parse(row.payload_json))),$id:id});};
    const blocked=(name,change,pattern,record=focus)=>{
      db.run('BEGIN');try{change();const value=diagnose(record);assert(!value.proposal?.money,name);if(pattern)assert.match(value.reason,pattern,name);count++;}
      finally{db.run('ROLLBACK');}
      assert.deepEqual(tableSnapshot(db,rows),before,name+' must preserve the test source after rollback');
    };
    blocked('wrong event',()=>db.run('UPDATE customer_commission_ledger SET event_key=$event WHERE id=$id',{$event:'unknown-event',$id:focus.ledgerId}),/历史事件/);
    blocked('wrong customer',()=>db.run('UPDATE customer_commission_ledger SET customer_id=$id WHERE id=$ledger',{$id:seeded.customerIds[0],$ledger:focus.ledgerId}),/客户/);
    blocked('wrong ledger currency',()=>db.run("UPDATE customer_commission_ledger SET currency_code='USD' WHERE id=$id",{$id:focus.ledgerId}),/币种/);
    blocked('wrong period',()=>db.run("UPDATE customer_commission_ledger SET period='2026-07' WHERE id=$id",{$id:focus.ledgerId}),/账期/);
    blocked('ordinary ledger attribution',()=>db.run("UPDATE customer_commission_ledger SET actor='manual' WHERE id=$id",{$id:focus.ledgerId}),/系统迁移/);
    blocked('not old rounding',()=>db.run('UPDATE order_payment SET commission_earned=1001 WHERE id=$id',{$id:focus.paymentId}),/百元舍入/);
    blocked('missing original audit',()=>db.run('DELETE FROM audit_log WHERE id=$id',{$id:focus.auditId}),/原始收款审计/);
    blocked('changed original rate',()=>mutateJson('audit_log',focus.auditId,q=>{q.detail.paymentRecord.customerCommissionRate=0.09;return q;}),/费率快照/);
    blocked('changed original amount',()=>mutateJson('audit_log',focus.auditId,q=>{q.detail.paymentRecord.allocations[0].commissionAmount=949;q.after.paymentRecords[0].allocations[0].commissionAmount=949;q.afterJson=json(q.after);return q;}),/保留权益/);
    blocked('explicit original posting is different',()=>mutateJson('audit_log',focus.auditId,q=>{q.detail.paymentRecord.commissionEarned=1000;return q;}),/原业务提交/);
    blocked('explicit original after posting is different',()=>mutateJson('audit_log',focus.auditId,q=>{q.after.paymentRecords[0].commissionEarned=1000;q.after.paymentRecords[0].commissionDeferred=1000;q.afterJson=json(q.after);return q;}),/原业务提交/);
    blocked('original after rate conflicts with detail',()=>mutateJson('audit_log',focus.auditId,q=>{q.after.paymentRecords[0].customerCommissionRate=0.06;q.afterJson=json(q.after);return q;}),/费率/);
    blocked('original after event conflicts with detail',()=>mutateJson('audit_log',focus.auditId,q=>{q.after.paymentRecords[0].commissionEventKey='different-event';q.afterJson=json(q.after);return q;}),/事件/);
    blocked('original allocation posting conflicts with raw',()=>mutateJson('audit_log',focus.auditId,q=>{q.detail.paymentRecord.allocations[0].commissionEarned=1000;q.after.paymentRecords[0].allocations[0].commissionEarned=1000;q.afterJson=json(q.after);return q;}),/原业务提交/);
    blocked('conflicting immutable audit copies',()=>mutateJson('audit_log',focus.auditId,q=>{q.afterJson=json({...q.after,orderNo:'different'});return q;}),/保存副本冲突/);
    blocked('unknown nested posted amount',()=>mutateJson('order_payment',focus.paymentId,q=>{q.allocations[0].commissionEarned=999;return q;}),/快照/);
    blocked('malformed parent copy',()=>mutateJson('sales_order',focus.orderId,q=>{q.paymentRecords.push({...q.paymentRecords[0]});return q;}),/唯一/);
    blocked('closed period',()=>db.run("INSERT INTO customer_commission_period(period,business_time_zone,status) VALUES('2026-08','Africa/Lagos','closed')"),/关闭/);
    for(const status of['draft','reviewed','paid'])blocked('payable '+status,()=>{
      db.run("INSERT INTO customer_commission_period(id,period,business_time_zone,status) VALUES(1,'2026-08','Africa/Lagos','open')");
      db.run("INSERT INTO customer_commission_payable(payable_no,period_id,period,customer_id,customer_name_snapshot,currency_code,status,created_at,updated_at) VALUES($no,1,'2026-08',$customer,'Historical buyer B','NGN',$status,'2026-08-18','2026-08-18')",{$no:'PAY-'+status,$customer:focus.customerId,$status:status});
    },/应付单/);
    blocked('merged customer',()=>db.run("INSERT INTO customer_commission_merge(merge_key,source_customer_id,target_customer_id,source_name_snapshot,target_name_snapshot,status,reason,actor,occurred_at) VALUES('merge-test',$source,$target,'old','new','completed','test','admin','2026-08-18')",{$source:focus.customerId,$target:seeded.customerIds[0]}),/合并/);
    blocked('commission funds',()=>db.run('UPDATE order_payment SET commission_wallet_credit=100 WHERE id=$id',{$id:focus.paymentId}),/钱包/);
    blocked('prepayment movement dependency',()=>{db.run('CREATE TABLE IF NOT EXISTS customer_fund_movement(id INTEGER PRIMARY KEY,target_type TEXT,target_id INTEGER)');
      db.run("INSERT INTO customer_fund_movement(target_type,target_id) VALUES('order_payment',$id)",{$id:focus.paymentId});},/预收|余额/);
    blocked('different money format',()=>db.run("UPDATE app_meta SET value='2' WHERE key='amount_format_version'"),/金额格式/);
    blocked('return dependency',()=>db.run("INSERT INTO return_order(source_order_no,payload_json) VALUES($no,'{}')",{$no:focus.orderNo}),/退货/);
    blocked('financial adjustment',()=>db.run("INSERT INTO financial_adjustment(adjustment_no,adjustment_date,order_no,payload_json) VALUES('AD-BACKFILL','2026-08-09',$no,'{}')",{$no:focus.orderNo}),/财务补正/);
    blocked('noninteger synthesis',()=>db.run('UPDATE order_payment_item_allocation SET commission_base=1901,payment_amount=1901 WHERE payment_id=$id AND commission_base=1900',{$id:seeded.synthetic.paymentId}),/基数|费率|尾差/ ,seeded.synthetic);
    blocked('different synthetic rate',()=>db.run('UPDATE order_payment_item_allocation SET customer_commission_rate=0.06 WHERE payment_id=$id AND commission_base=1900',{$id:seeded.synthetic.paymentId}),/费率/,seeded.synthetic);
    blocked('wrong synthetic original line',()=>db.run("UPDATE sales_order_item SET goods_id=$goods WHERE order_id=$id AND line_index=1",{$goods:seeded.goodsIds[1],$id:seeded.synthetic.orderId}),/商品行/,seeded.synthetic);
    blocked('explicit zero synthetic item rate',()=>mutateJson('sales_order',seeded.synthetic.orderId,q=>{q.items[0].customerCommissionRate=0;return q;}),/费率/,seeded.synthetic);
    blocked('different synthetic raw',()=>db.run('UPDATE order_payment_item_allocation SET commission_amount=101 WHERE payment_id=$id AND commission_base=1900',{$id:seeded.synthetic.paymentId}),/舍入/,seeded.synthetic);
    blocked('synthetic base fails conservation',()=>db.run('UPDATE order_payment_item_allocation SET commission_base=3900,payment_amount=3900 WHERE payment_id=$id AND commission_base=1900',{$id:seeded.synthetic.paymentId}),/基数|舍入/,seeded.synthetic);
    blocked('explicit synthetic child rule conflict',()=>db.run('UPDATE order_payment_item_allocation SET commission_rule_version_id=$version WHERE payment_id=$id',{$version:seeded.versionId+1,$id:seeded.synthetic.paymentId}),/分配/,seeded.synthetic);
    blocked('synthetic audit has original allocations',()=>mutateJson('audit_log',seeded.synthetic.auditId,q=>{q.detail.paymentRecord.allocations=[{commissionAmount:495}];return q;}),/原始收款审计已有/,seeded.synthetic);
    blocked('synthetic audit explicitly contradicts original total',()=>mutateJson('audit_log',seeded.synthetic.auditId,q=>{q.after.paymentRecords[0].commissionEarned=500;q.afterJson=json(q.after);return q;}),/原业务提交/,seeded.synthetic);
    const multi=seeded.records[3];
    const duplicateAllocation=()=>{const items=rows(db,'SELECT * FROM order_payment_item_allocation WHERE payment_id=$id ORDER BY id',{$id:multi.paymentId});
      const first=items[0],last=items.at(-1),fields=Object.keys(first).filter(key=>key!=='id');
      db.run('UPDATE order_payment_item_allocation SET '+fields.map(field=>field+'=$v_'+field).join(',')+' WHERE id=$id',
        {...Object.fromEntries(fields.map(field=>['$v_'+field,first[field]])),$id:last.id});};
    blocked('A B A is not the original A B C allocation',duplicateAllocation,/重复|缺失/,multi);
    const validMulti=diagnose(multi).proposal,originalRun=db.run;let injected=false;
    db.run=function(sql,...args){const result=originalRun.call(this,sql,...args);if(/^UPDATE sales_order SET payload_json/.test(sql)&&!injected){injected=true;duplicateAllocation();}return result;};
    db.run('BEGIN');try{assert.throws(()=>helper.applyLegacyCommissionBackfill(db,validMulti,crypto.randomUUID(),'admin',rows,scalar),/不守恒.*必须回滚/);assert(injected);count++;}
    finally{db.run('ROLLBACK');db.run=originalRun;}
    assert.deepEqual(tableSnapshot(db,rows),before,'the final conservation check rolls back a changed header and all partial writes');
    db.run('BEGIN');try{db.run('UPDATE order_payment SET commission_earned=950,commission_deferred=950 WHERE id=$id',{$id:focus.paymentId});
      assert(rows(db,helper.candidateSql).some(row=>row.issueKey==='legacy-commission-backfill:'+focus.ledgerId),'paged discovery retains a stale allocation after the header was already repaired');
      const value=diagnose(focus);assert.equal(value.proposal.money,true);assert(value.proposal.allocationChanges.length);count++;}
    finally{db.run('ROLLBACK');}
    // Each apply re-diagnoses all original evidence inside the owner's transaction.
    db.run('BEGIN');try{db.run('UPDATE order_payment SET commission_deferred=999 WHERE id=$id',{$id:focus.paymentId});
      assert.throws(()=>helper.applyLegacyCommissionBackfill(db,initial.proposal,crypto.randomUUID(),'admin',rows,scalar),/已变化/);count++;}
    finally{db.run('ROLLBACK');}
    const realRun=db.run;db.run=function(sql,...args){if(/^UPDATE order_payment_item_allocation SET/.test(sql))return realRun.call(this,'UPDATE order_payment_item_allocation SET commission_earned=commission_earned WHERE 0');return realRun.call(this,sql,...args);};
    db.run('BEGIN');try{assert.throws(()=>helper.applyLegacyCommissionBackfill(db,initial.proposal,crypto.randomUUID(),'admin',rows,scalar),/整个修复必须回滚/);count++;}
    finally{db.run('ROLLBACK');db.run=realRun;}
    assert.deepEqual(tableSnapshot(db,rows),before,'guarded write failure rolls back previous payment changes');
    const proposal=diagnose(focus).proposal;
    const tampered=structuredClone(proposal);tampered.after.earnedAmount=1000;
    db.run('BEGIN');try{assert.throws(()=>helper.applyLegacyCommissionBackfill(db,tampered,crypto.randomUUID(),'admin',rows,scalar),/已变化/);count++;}
    finally{db.run('ROLLBACK');}
    const ledgerTotal=()=>Number(scalar(db,"SELECT SUM(deferred_amount) FROM customer_commission_ledger WHERE customer_id=$id AND period='2026-08'",{$id:seeded.customerIds[1]},0));
    assert.equal(ledgerTotal(),12050);assert.equal(Math.round(ledgerTotal()/100)*100,12100);count++;
    const wrongHeaderTotal=Number(scalar(db,"SELECT SUM(commission_deferred) FROM order_payment WHERE customer_id=$id AND commission_period='2026-08'",{$id:seeded.customerIds[1]},0));
    assert.equal(wrongHeaderTotal,12200,'rewriting entitlement from rounded payment headers would create 100 extra payable');count++;
    const previousProposals=[];
    for(const record of seeded.referenceRecords){const value=diagnose(record);assert(value.proposal);previousProposals.push(value.proposal);
      db.run('BEGIN');try{const result=helper.applyLegacyCommissionBackfill(db,value.proposal,crypto.randomUUID(),'admin',rows,scalar);assert.equal(result.alreadyApplied,false);db.run('COMMIT');}
      catch(error){db.run('ROLLBACK');throw error;}}
    const after=tableSnapshot(db,rows);
    for(const[table,values]of Object.entries(before))if(!['order_payment','order_payment_item_allocation','sales_order','customer_commission_ledger'].includes(table))assert.deepEqual(after[table],values,table+' remains immutable');
    assert.deepEqual(after.customer_commission_ledger.map(row=>omit(row,['payment_id'])),before.customer_commission_ledger.map(row=>omit(row,['payment_id'])),'all ledger money, event/source identities and original payload remain unchanged');
    assert.deepEqual(after.order_payment.map(row=>omit(row,['commission_earned','commission_deferred','payload_json'])),before.order_payment.map(row=>omit(row,['commission_earned','commission_deferred','payload_json'])),'cash, rates, owner and business identity remain unchanged');
    assert.deepEqual(after.order_payment_item_allocation.map(row=>omit(row,['commission_earned','commission_deferred','commission_amount','commission_calculation_json','payload_json'])),before.order_payment_item_allocation.map(row=>omit(row,['commission_earned','commission_deferred','commission_amount','commission_calculation_json','payload_json'])),'frozen bases, rates and goods identity remain unchanged');
    assert.equal(ledgerTotal(),12050);assert.equal(Math.round(ledgerTotal()/100)*100,12100);count++;
    assert.equal(Number(scalar(db,'SELECT SUM(commission_earned) FROM order_payment_item_allocation WHERE payment_id=$id',{$id:seeded.synthetic.paymentId},0)),495);count++;
    for(const[recordIndex,record]of seeded.referenceRecords.entries()){
      assert.equal(diagnose(record).proposal,null,'completed repair no longer offers another repair');
      const saved=previousProposals[recordIndex];db.run('BEGIN');try{assert.equal(helper.applyLegacyCommissionBackfill(db,saved,crypto.randomUUID(),'admin',rows,scalar).alreadyApplied,true);db.run('COMMIT');}
      catch(error){db.run('ROLLBACK');throw error;}}
    assert.deepEqual(tableSnapshot(db,rows),after,'17 repeated repairs create no duplicated ledger or money changes');count++;
    assert.equal(rows(db,helper.candidateSql).length,0);count++;
    const driver=engine==='sqljs'?'sql.js':db.native.db?.constructor?.name||db.native.constructor.name;
    const runtime=process.versions.electron?'electron:'+process.versions.electron:'node:'+process.versions.node;
    fs.writeFileSync(path.join(fixture.root,'result.json'),json({engine,driver,runtime,passed:true,checks:count,ledgerDeferred:ledgerTotal(),legacyPayable:12100,immutableAudits:true}));
    return {engine,driver,runtime,checks:count,root:fixture.root};
  }finally{fixture.close();}
}

async function realSource(file){
  const beforeHash=native.hashFile(file),root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-real-legacy-backfill-proof-')),copy=path.join(root,'source.sqlite');fs.copyFileSync(file,copy);
  const db=native.openNativeDatabase(copy);let before,after,changes=[];
  try{
    before=tableSnapshot(db,native.sqlRows);
    const ids=native.sqlRows(db,helper.candidateSql).map(row=>Number(row.issueKey.split(':')[1]));
    for(const id of ids){const value=helper.diagnoseLegacyCommissionBackfill(db,id,native.sqlRows,native.scalar);assert(value.proposal,value.reason);
      db.run('BEGIN');try{changes.push(helper.applyLegacyCommissionBackfill(db,value.proposal,crypto.randomUUID(),'admin',native.sqlRows,native.scalar));db.run('COMMIT');}
      catch(error){db.run('ROLLBACK');throw error;}}
    after=tableSnapshot(db,native.sqlRows);
    for(const[table,values]of Object.entries(before))if(!['order_payment','order_payment_item_allocation','sales_order','customer_commission_ledger'].includes(table))assert.deepEqual(after[table],values,table+' original facts preserved');
    assert.deepEqual(after.customer_commission_ledger.map(row=>omit(row,['payment_id'])),before.customer_commission_ledger.map(row=>omit(row,['payment_id'])));
    assert.equal(changes.length,17);assert.equal(changes.filter(row=>row.before.earnedAmount!==row.after.earnedAmount).length,4);
    assert.equal(native.scalar(db,"SELECT SUM(deferred_amount) FROM customer_commission_ledger WHERE customer_id=18 AND period='2026-08'"),12050);
    assert.equal(Math.round(12050/100)*100,12100);
    assert.equal(native.scalar(db,"SELECT SUM(commission_earned) FROM order_payment_item_allocation WHERE payment_id=169"),495);
    assert.equal(native.hashFile(file),beforeHash);
    fs.writeFileSync(path.join(root,'result.json'),json({passed:true,sourceHash:beforeHash,sourceUnchanged:true,changes,originalLedgerAndAuditPreserved:true,legacyAlimatPayable:12100}));
    return {root,changes:changes.length,sourceUnchanged:true};
  }finally{db.close();}
}
if(require.main===module)(async()=>{
  const requestedNative=process.argv.includes('--native');
  if(requestedNative&&!process.versions.electron){
    const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
      {windowsHide:true,encoding:'utf8',timeout:120000,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0'}});
    if(result.stdout)process.stdout.write(result.stdout);if(result.stderr)process.stderr.write(result.stderr);
    if(result.error)throw result.error;assert.equal(result.signal,null);assert.equal(result.status,0,'native Electron regression must exit successfully');return;
  }
  if(requestedNative){process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='0';assert(require('../src/store/sqlite-driver').getNativeDatabase(),'--native requires the actual better-sqlite3 runtime');}
  const results=[];for(const engine of requestedNative?['native']:['native','sqljs'])results.push(await controls(engine));
  const original=process.argv.find(value=>value.startsWith('--real-source='))?.slice(14);if(original)results.push(await realSource(path.resolve(original)));
  console.log('LEGACY_COMMISSION_BACKFILL_TEST_PASS '+json(results));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
