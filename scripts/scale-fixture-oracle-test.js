'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{DatabaseSync}=require('node:sqlite');
const code=fs.readFileSync(path.join(__dirname,'scale-fixture-verify.js'),'utf8');
function query(name){const marker="noViolations('"+name+"', `";const start=code.indexOf(marker),end=code.indexOf('`);',start);assert(start>=0&&end>start);return code.slice(start+marker.length,end);}
const db=new DatabaseSync(':memory:'),checks=[];
function check(name,run){run();checks.push(name);}
db.exec(`CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_no TEXT,order_date TEXT,amount_format_version INTEGER,order_amount INTEGER,paid_amount INTEGER,arrears_amount INTEGER,payload_json TEXT);
CREATE TABLE audit_log(id INTEGER PRIMARY KEY,entity_type TEXT,entity_no TEXT,action TEXT,payload_json TEXT);`);
const orderNo='SO-20260101-00001',order={id:1,orderAmount:2000,paidAmount:0,arrearsAmount:2000};
db.prepare('INSERT INTO sales_order VALUES(1,?,?,?,?,?,?,?)').run(orderNo,'2026-01-01 10:00:00',2,2000,0,2000,JSON.stringify(order));
const count=name=>db.prepare(query(name)).get()['COUNT(*)'];
const payload=value=>db.prepare('UPDATE sales_order SET payload_json=?').run(JSON.stringify(value));
try{
  check('complete integer snapshot and zero paid amount pass',()=>assert.equal(count('parent-snapshot-money'),0));
  for(const key of ['id','orderAmount','paidAmount','arrearsAmount']){
    check('missing '+key+' rejects',()=>{const value={...order};delete value[key];payload(value);assert.equal(count('parent-snapshot-money'),1);});
    check('null '+key+' rejects',()=>{payload({...order,[key]:null});assert.equal(count('parent-snapshot-money'),1);});
  }
  payload(order);
  check('null amount-format marker rejects',()=>{db.exec('UPDATE sales_order SET amount_format_version=NULL');assert.equal(count('parent-snapshot-money'),1);db.exec('UPDATE sales_order SET amount_format_version=2');});
  check('exact five-digit numbered shape passes',()=>assert.equal(count('normal-business-number-format'),0));
  for(const value of ['SO-20260101x00001','SO-20260101-0001a','SO-20260101-00000','SO-20260101-000001','SO-20260102-00001',null]){
    check('malformed number rejects '+String(value),()=>{db.prepare('UPDATE sales_order SET order_no=?').run(value);assert.equal(count('normal-business-number-format'),1);});
  }
  db.prepare('UPDATE sales_order SET order_no=?').run(orderNo);
  const audit={entityId:1,beforeJson:JSON.stringify({...order,orderNo}),afterJson:JSON.stringify({...order,orderNo})};
  db.prepare('INSERT INTO audit_log VALUES(1,?,?,?,?)').run('orders',orderNo,'订单收款',JSON.stringify(audit));
  const setAudit=(value,action='订单收款')=>db.prepare('UPDATE audit_log SET payload_json=?,action=?').run(JSON.stringify(value),action);
  check('complete audit order identities pass',()=>assert.equal(count('audit-order-identities'),0));
  for(const side of ['beforeJson','afterJson']){
    check('empty audit '+side+' object rejects',()=>{setAudit({...audit,[side]:'{}'});assert.equal(count('audit-order-identities'),1);});
    check('audit '+side+' missing order number rejects',()=>{setAudit({...audit,[side]:JSON.stringify({id:1})});assert.equal(count('audit-order-identities'),1);});
    check('audit '+side+' wrong identity rejects',()=>{setAudit({...audit,[side]:JSON.stringify({id:2,orderNo})});assert.equal(count('audit-order-identities'),1);});
  }
  check('missing audit entity id rejects',()=>{const value={...audit};delete value.entityId;setAudit(value);assert.equal(count('audit-order-identities'),1);});
  check('desktop creation permits explicit null previous snapshot',()=>{setAudit({...audit,beforeJson:'null'},'订单创建');assert.equal(count('audit-order-identities'),0);});
  check('mobile creation permits its explicit empty previous snapshot',()=>{setAudit({...audit,beforeJson:''},'移动端订单创建');assert.equal(count('audit-order-identities'),0);});
  check('creation cannot omit the previous-snapshot field entirely',()=>{const value={...audit};delete value.beforeJson;setAudit(value,'订单创建');assert.equal(count('audit-order-identities'),1);});
  check('mobile deletion permits its explicit deletion tombstone',()=>{setAudit({...audit,afterJson:'{"deleted":true}'},'移动端订单删除');assert.equal(count('audit-order-identities'),0);});
  check('a payment cannot substitute a deletion tombstone',()=>{setAudit({...audit,afterJson:'{"deleted":true}'});assert.equal(count('audit-order-identities'),1);});
  check('mobile tombstone with a conflicting order identity rejects',()=>{setAudit({...audit,afterJson:JSON.stringify({deleted:true,id:2,orderNo})},'移动端订单删除');assert.equal(count('audit-order-identities'),1);});
  console.log(JSON.stringify({kind:'independent-fixture-sql-oracle-regression',checks,passed:true,acceptance:false}));console.log('SCALE_FIXTURE_ORACLE_PASS');
}finally{db.close();}
