'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const native=require('../src/store/backup-native'),validation=require('../src/store/backup-validation-store');
const {verifyEmbeddedMoney}=require('../src/store/money-migration');
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-embedded-money-')),db=native.openNativeDatabase(path.join(root,'source.sqlite'));
  try{
    db.run('CREATE TABLE sales_order(id INTEGER PRIMARY KEY,payload_json TEXT,money_currency_code TEXT);CREATE TABLE sales_order_item(id INTEGER PRIMARY KEY,order_id INTEGER,goods_id INTEGER,quantity INTEGER,line_index INTEGER,unit_price INTEGER,amount INTEGER,payload_json TEXT);CREATE INDEX children ON sales_order_item(order_id)');
    const item={goodsId:1,quantity:2,unitPrice:100,amount:200};
    db.run('INSERT INTO sales_order VALUES(1,?,?)',[JSON.stringify({id:1,currencyCode:'NGN',items:[item]}),'NGN']);
    db.run('INSERT INTO sales_order_item VALUES(1,1,1,2,0,100,200,?)',[JSON.stringify(item)]);
    const outcome=(tables,options)=>{const issues=[];verifyEmbeddedMoney(tables,issues,options);return issues;};
    const compare=(valid,options)=>{
      const arrays=Object.fromEntries(['sales_order','sales_order_item'].map(name=>[name,native.sqlRows(db,'SELECT * FROM '+name+' ORDER BY rowid')]));
      const context=validation.createValidationTables(db,{tableNames:['sales_order','sales_order_item'],workDirectory:root});
      try{assert.deepEqual(outcome(context.tables,options),outcome(arrays,options));assert.equal(outcome(arrays,options).length===0,valid);}
      finally{context.close();}
    };
    compare(true);
    for(const change of ['UPDATE sales_order_item SET amount=201','UPDATE sales_order_item SET quantity=3','UPDATE sales_order_item SET goods_id=2','DELETE FROM sales_order_item']){
      db.run('SAVEPOINT changed');db.run(change);compare(false);db.run('ROLLBACK TO changed; RELEASE changed');
    }
    db.run("UPDATE sales_order_item SET payload_json=json_set(payload_json,'$.currencyCode','NGN')");
    compare(false);compare(true,{inheritCurrency:true});
    db.run("UPDATE sales_order SET payload_json=json_set(payload_json,'$.items[0].currencyCode','USD')");compare(false,{inheritCurrency:true});
    // Count validation must reject before materializing a pathological group.
    db.run('UPDATE sales_order SET payload_json=?',[JSON.stringify({id:1,items:[]})]);
    compare(false,{inheritCurrency:true});
  }finally{db.close();}
  console.log('BACKUP_EMBEDDED_MONEY_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
