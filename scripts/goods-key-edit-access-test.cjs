'use strict';
// Exercise the actual SQL helper against relational fixtures. A normal edit
// may inspect the product identity, while dependency protection still counts
// distinct live parent documents and rejects real key changes.
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const fixture=require('./store-source-fixture.cjs');
const directory=fixture.fixtureDirectory('goods-key-edit-access');
const compiled=fixture.compileStore('goodsDeleteBlockReasonFromDb, assertMutationDependenciesInTransaction',directory);
const stability=fixture.captureStability(['src/store.js','src/shared/goods-size.js'],[__filename]);
const record={name:'goods-key-edit-access',engine:'sqljs',directory,gui:false,network:false,acceptanceEvidence:false,checks:[],sourceSha256:compiled.sourceSha256};
let db,error;
const schema=`
 CREATE TABLE goods(id INTEGER PRIMARY KEY,name TEXT,category_id INTEGER,size TEXT,color TEXT,payload_json TEXT);
 CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_no TEXT,deleted_at TEXT);
 CREATE TABLE sales_order_item(order_no TEXT,goods_id INTEGER);
 CREATE TABLE return_order(id INTEGER PRIMARY KEY,return_no TEXT,deleted_at TEXT);
 CREATE TABLE return_order_item(return_no TEXT,goods_id INTEGER);
 CREATE TABLE sample_record(id INTEGER PRIMARY KEY,sample_no TEXT,deleted_at TEXT);
 CREATE TABLE sample_record_item(sample_no TEXT,goods_id INTEGER);
 CREATE TABLE inventory_move(id INTEGER PRIMARY KEY,order_no TEXT,deleted_at TEXT);
 CREATE TABLE inventory_move_item(order_no TEXT,goods_id INTEGER);
`;
(async()=>{
 try {
  const SQL=await fixture.sqlJs();db=new SQL.Database();db.run(schema);
  const goods={id:1,name:'Preserved item',categoryId:9,size:'12.0',color:'BLUE',customerCommissionRate:0.05,originalPrice:1000,stock:8};
  db.run('INSERT INTO goods VALUES(1,?,9,?,?,?)',[goods.name,goods.size,goods.color,JSON.stringify(goods)]);
  for(const [parent,child,column,prefix]of [['sales_order','sales_order_item','order_no','SO'],['return_order','return_order_item','return_no','RT'],['sample_record','sample_record_item','sample_no','SP'],['inventory_move','inventory_move_item','order_no','IM']]) {
    db.run('INSERT INTO '+parent+' VALUES(1,?,NULL),(2,?,?)',[prefix+'-live',prefix+'-deleted','2026-01-01']);
    db.run('INSERT INTO '+child+' VALUES(?,1),(?,1),(?,1),(?,2)',[prefix+'-live',prefix+'-live',prefix+'-deleted',prefix+'-other']);
  }
  const before=Buffer.from(db.export()),trace=[],exec=db.exec.bind(db);db.exec=(...args)=>{trace.push(String(args[0]));return exec(...args);};
  const helper=compiled.api.goodsDeleteBlockReasonFromDb;
  const historyReads=()=>trace.filter(sql=>/\b(?:sales_order_item|return_order_item|sample_record_item|inventory_move_item)\b/.test(sql));
  for(const payload of [{...goods,size:'12',customerCommissionRate:0.1},{...goods,originalPrice:1100},{...goods,stock:10},{id:1,customerCommissionRate:0}]) {
    trace.length=0;const result=helper(db,payload,true);assert.equal(result.found,true);assert.equal(result.reason,'');assert.equal(result.row.name,goods.name);assert.equal(historyReads().length,0,'Non-key edit must not read historical document tables');
    assert(Buffer.from(db.export()).equals(before));record.checks.push({name:'Unchanged persisted product identity admits ordinary field edit without historical reads',passed:true});
  }
  trace.length=0;const standard=helper(db,{id:1});assert.deepEqual(standard.counts,{orders:1,returns:1,samples:1,inventory:1});assert(standard.reason);assert.equal(historyReads().length,4);record.checks.push({name:'Default dependency query counts distinct active documents, excluding repeated lines and deleted parents',passed:true});
  for(const [name,change]of [['name',{name:'Different item'}],['category',{categoryId:10}],['size',{size:'14'}],['color',{color:'BLACK'}]]) {
    trace.length=0;const payload={...goods,...change};const block=helper(db,payload,true);assert.deepEqual(block.counts,standard.counts);assert(block.reason);assert.equal(historyReads().length,4);
    assert.throws(()=>compiled.api.assertMutationDependenciesInTransaction(db,'desktop-goods-save',payload),{code:'MUTATION_DEPENDENCY_BLOCKED'});assert(Buffer.from(db.export()).equals(before));record.checks.push({name:'Changed '+name+' remains blocked inside the actual Store dependency boundary',passed:true});
  }
  assert.throws(()=>compiled.api.assertMutationDependenciesInTransaction(db,'desktop-goods-delete',{id:1}),{code:'MUTATION_DEPENDENCY_BLOCKED'});assert(Buffer.from(db.export()).equals(before));record.checks.push({name:'Referenced goods deletion remains blocked regardless of edit optimization',passed:true});
  trace.length=0;assert.equal(helper(db,{id:1},'true').reason,standard.reason);assert.equal(historyReads().length,4);record.checks.push({name:'Only internal boolean edit mode changes read scope; other inputs retain full dependency query',passed:true});
  record.assertionsCompleted=true;
 } catch(failure){error=failure;}
 finally {await fixture.finalize(record,error,()=>db?.close(),stability);}
})();
