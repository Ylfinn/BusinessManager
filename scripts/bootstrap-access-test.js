'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if (process.argv.includes('--native') && !process.versions.electron) {
  const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE='1';
const native=require('../src/store/backup-native'), access=require('../src/store/bootstrap-access');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-bootstrap-access-')), db=native.openNativeDatabase(path.join(root,'fixture.sqlite'));
const sources={orders:['sales_order','accounting_date'],returns:['return_order','return_date'],samples:['sample_record','sample_date'],inventory:['inventory_move','move_date']};
try {
  db.run('CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);');
  for(const [key,[table,column]] of Object.entries(sources)) {
    db.run(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY,${column} TEXT,financial_effective INTEGER,deleted_at TEXT,payload_json TEXT);`);
    const insert=db.native.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?)`);
    for(const [id,date,effective,deleted] of [[1,'2001-02-03T12:34:56.000Z',1,null],[2,'2026-10-15 23:59:59.123',1,''],[3,'ZZZZ-invalid',1,null],[4,'2030-01-01',0,null],[5,'2099-12-31',1,'deleted'],[6,null,1,null],[7,'',1,null],[8,key==='inventory'?'2031-05-06':'2027-01-01',1,null]]) {
      insert.run(id,date,effective,deleted,'Unchanged snapshot '.repeat(1000)+id);
    }
  }
  db.run(`CREATE TABLE audit_log(action TEXT,payload_json TEXT); CREATE TABLE stock_history(source_type TEXT,payload_json TEXT);
    CREATE TABLE goods_price_history(source_type TEXT,payload_json TEXT); CREATE TABLE customer_commission_ledger(period TEXT,status TEXT);`);
  for(const value of [null,'',' ','订单收款','库存','Action','action']) for(const table of ['audit_log','stock_history','goods_price_history']) db.run(`INSERT INTO ${table} VALUES($value,$payload)`,{$value:value,$payload:'Historical body '.repeat(1000)});
  db.run("INSERT INTO customer_commission_ledger VALUES('2026-12','posted'),('9999-12','void'),('ZZZZ','settled')");
  const snapshots=Object.values(sources).map(([table])=>native.sqlRows(db,'SELECT * FROM '+table+' ORDER BY id'));
  access.ensure(db);access.ensure(db);
  const oldSql=keys=>`SELECT MIN(day) AS reportStartDay,MAX(day) AS reportEndDay FROM (${keys.map(key=>{const [table,column]=sources[key];return `SELECT substr(${column},1,10) AS day FROM ${table} NOT INDEXED WHERE ${key==='orders'?'financial_effective=1 AND ':''}${column} IS NOT NULL AND ${column}<>'' AND (deleted_at IS NULL OR deleted_at='')`;}).join(' UNION ALL ')}) WHERE day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`;
  for(const keys of [['orders','returns'],Object.keys(sources)]) {
    assert.deepEqual(native.sqlRows(db,access.periodSql(keys)),native.sqlRows(db,oldSql(keys)),'Preserve valid-shape legacy dates and financial/deleted boundaries');
    const vm=native.sqlRows(db,'EXPLAIN '+access.periodSql(keys));
    assert(vm.some(row=>['Last','SeekLE','SeekLT'].includes(row.opcode)),'Latest date must locate an index boundary');
  }
  for(const [table,column,index] of [['audit_log','action','idx_bootstrap_v1_audit_action'],['stock_history','source_type','idx_bootstrap_v1_stock_source'],['goods_price_history','source_type','idx_bootstrap_v1_price_source']]) {
    const query=`SELECT DISTINCT ${column} AS value FROM ${table} INDEXED BY ${index} WHERE ${column} IS NOT NULL AND TRIM(${column})<>'' ORDER BY ${column} COLLATE NOCASE`;
    const baseline=query.replace('INDEXED BY '+index,'NOT INDEXED');
    const order=rows=>rows.map(row=>row.value).sort();assert.deepEqual(order(native.sqlRows(db,query)),order(native.sqlRows(db,baseline)));
    assert(native.sqlRows(db,'EXPLAIN QUERY PLAN '+query).some(row=>row.detail.includes('COVERING INDEX '+index)));
  }
  assert.equal(native.scalar(db,"SELECT MAX(period) FROM customer_commission_ledger INDEXED BY idx_bootstrap_v1_commission_period WHERE status IN ('posted','settled') AND period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'"),'2026-12');
  db.run("BEGIN; INSERT INTO return_order VALUES(100,'2090-03-04',1,NULL,'new'); ROLLBACK;");
  assert.deepEqual(Object.values(sources).map(([table])=>native.sqlRows(db,'SELECT * FROM '+table+' ORDER BY id')),snapshots);
  db.run('DROP INDEX idx_bootstrap_v1_audit_action');access.ensure(db);
  assert.equal(native.scalar(db,"SELECT COUNT(*) FROM sqlite_master WHERE name='idx_bootstrap_v1_audit_action'"),1);
  console.log('BOOTSTRAP_ACCESS_PASS',root);
}finally{db.close();}
