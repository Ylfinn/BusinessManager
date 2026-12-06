'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(r.status??1);}
(async()=>{
  const SQL=await require('../vendor/sqljs/node_modules/sql.js')(),db=native?new(require('../vendor/native-sqlite/node_modules/better-sqlite3'))(':memory:'):new SQL.Database();
  const run=sql=>native?db.exec(sql):db.run(sql);
  const rows=sql=>{if(native)return db.prepare(sql).all();const r=db.exec(sql)[0];return r?r.values.map(v=>Object.fromEntries(r.columns.map((c,i)=>[c,v[i]]))):[];};
  run(`CREATE TABLE sales_order(id INTEGER PRIMARY KEY,financial_effective INTEGER,accounting_date TEXT);
    CREATE TABLE sales_order_item(id INTEGER PRIMARY KEY,order_id INTEGER REFERENCES sales_order(id),line_index INTEGER,financial_effective INTEGER,accounting_date TEXT,quantity INTEGER,amount INTEGER);
    CREATE INDEX idx_order_financial_date ON sales_order(financial_effective,accounting_date);
    CREATE INDEX idx_order_item_financial_page ON sales_order_item(financial_effective,accounting_date,order_id,line_index,id);`);
  const parent=db.prepare('INSERT INTO sales_order VALUES(?,?,?)'),item=db.prepare('INSERT INTO sales_order_item VALUES(?,?,?,?,?,?,?)');
  run('BEGIN');for(let id=1;id<=3000;id++){const values=[id,id%4?1:0,'2026-10-08'],line=[id,id,0,values[1],values[2],2,200000];if(native){parent.run(...values);item.run(...line);}else{parent.run(values);item.run(line);}}run('COMMIT');if(!native){parent.free();item.free();}
  // Independent amount oracle: 3/4 of 3000 financially effective orders,
  // each with two items at NGN1000 = 2250 * 200000 minor units.
  const query="SELECT COUNT(*) AS lines,SUM(i.quantity) AS quantity,SUM(i.amount) AS amount FROM sales_order_item i JOIN sales_order s ON s.id=i.order_id WHERE s.financial_effective=1 AND s.accounting_date>='2026-10-08' AND s.accounting_date<date('2026-10-08','+1 day')";
  const before=rows('EXPLAIN QUERY PLAN '+query);
  assert(before.some(row=>/SCAN i\b/.test(row.detail)),'baseline must reproduce a child scan for each matching parent');
  run(require('../src/store/money-projection').MONEY_ORDER_ITEM_INDEX_SQL);
  const after=rows('EXPLAIN QUERY PLAN '+query);
  assert(after.some(row=>/SEARCH i\b.*idx_order_item_order_id.*order_id=\?/.test(row.detail)),'date refresh must seek children by their authoritative order ID');
  assert.deepEqual({...rows(query)[0]},{lines:2250,quantity:4500,amount:450000000});db.close();
  // An already-created V2 image must acquire the additive index on reopen,
  // including sql.js images, without changing any transaction or rule values.
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({native,currency:'NGN'});
  const tables=['sales_order','order_payment','customer','commission_rule_version'];const original=Object.fromEntries(tables.map(t=>[t,f.readTable(t)]));
  const old=new SQL.Database(fs.readFileSync(f.file));old.run('DROP INDEX idx_order_item_order_id');fs.writeFileSync(f.file,Buffer.from(old.export()));old.close();
  await f.store.loadState();
  const restored=new SQL.Database(fs.readFileSync(f.file));assert(f.rows(restored,'PRAGMA index_list(sales_order_item)').some(r=>r.name==='idx_order_item_order_id'));restored.close();
  assert.deepEqual(Object.fromEntries(tables.map(t=>[t,f.readTable(t)])),original);
  fs.writeFileSync(require('node:path').join(f.root,'projection-index-result.json'),JSON.stringify({passed:true,engine:native?'native':'sqljs',before,after,expected:{lines:2250,quantity:4500,amount:450000000}},null,2));
  console.log('AUDIT26_MONEY_PROJECTION_INDEX_PASS '+(native?'native':'sqljs')+' '+f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
