'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),{DatabaseSync}=require('node:sqlite');
const sourcePath=process.argv.find(value=>value.startsWith('--source='))?.slice(9)||path.join(__dirname,'../src/renderer/app.js');
const code=fs.readFileSync(sourcePath,'utf8');const start=code.indexOf('function goodsMaintainCategoryRows('),end=code.indexOf('function goodsMaintainRows(',start);assert(start>=0&&end>start);
function rows(category,stat,goods=[],full=false){
  const state={fullDataLoaded:full,data:{goodsCategoryStats:stat===undefined?{}:{1:stat}}};
  const context=vm.createContext({state,ensureGoodsMaintainSelection:()=>1,categoryDescendantIds:()=>new Set([1]),categoryRows:()=>[category],goodsMaintainGoodsForCategory:()=>goods});
  vm.runInContext(code.slice(start,end)+'\nthis.result=goodsMaintainCategoryRows();',context);return context.result[0];
}
const checks=[];function check(name,run){run();checks.push(name);}
const category={id:1,stockWarn:100,discount:1};
const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE goods(category_id INTEGER,stock INTEGER,warn INTEGER,discount REAL);INSERT INTO goods VALUES(1,4,0,0),(1,6,0,0);');
try{
  check('zero SQL averages preserve zero against nonzero category defaults',()=>{const stat=db.prepare('SELECT COUNT(*) AS goodsCount,SUM(stock) AS stockTotal,AVG(warn) AS averageWarn,AVG(discount) AS averageDiscount FROM goods').get();const result=rows(category,stat);
    assert.equal(result.averageWarn,0);assert.equal(result.averageDiscount,0);assert.equal(Number(result.averageDiscount||0).toFixed(2),'0.00');assert.equal(result.goodsCount,2);assert.equal(result.stockTotal,10);});
  check('positive SQL averages override category defaults',()=>{const result=rows(category,{goodsCount:2,stockTotal:10,averageWarn:7.4,averageDiscount:0.25});assert.equal(result.averageWarn,7);assert.equal(result.averageDiscount,0.25);});
  check('missing SQL fields use configured category values',()=>{const result=rows({...category,stockWarn:12,discount:0.6},{goodsCount:1});assert.equal(result.averageWarn,12);assert.equal(result.averageDiscount,0.6);});
  check('null SQL fields use configured category values',()=>{const result=rows({...category,stockWarn:12,discount:0.6},{averageWarn:null,averageDiscount:null});assert.equal(result.averageWarn,12);assert.equal(result.averageDiscount,0.6);});
  check('missing SQL average preserves zero category discount',()=>assert.equal(rows({...category,discount:0},{goodsCount:1}).averageDiscount,0));
  check('missing category fields retain documented numeric defaults',()=>{const result=rows({id:1},{goodsCount:1});assert.equal(result.averageWarn,0);assert.equal(result.averageDiscount,1);});
  check('no SQL group and no goods preserves configured zero discount',()=>{const result=rows({...category,stockWarn:0,discount:0},undefined);assert.equal(result.averageWarn,0);assert.equal(result.averageDiscount,0);});
  check('legacy fully loaded no-goods fallback preserves zero discount',()=>assert.equal(rows({...category,discount:0},undefined,[],true).averageDiscount,0));
  check('legacy goods averages preserve zero values',()=>{const result=rows(category,undefined,[{stock:2,warn:0,discount:0},{stock:3,warn:0,discount:0}],true);assert.equal(result.averageWarn,0);assert.equal(result.averageDiscount,0);assert.equal(result.stockTotal,5);});
  check('legacy positive goods average remains unchanged',()=>{const result=rows(category,undefined,[{stock:1,warn:4,discount:0.4},{stock:2,warn:10,discount:0.8}],true);assert.equal(result.averageWarn,7);assert(Math.abs(result.averageDiscount-0.6)<1e-12);});
  assert.equal(checks.length,10);console.log(JSON.stringify({kind:'renderer-category-average-regression',checks,passed:true,acceptance:false}));console.log('RENDERER_CATEGORY_AVERAGE_PASS');
}finally{db.close();}
