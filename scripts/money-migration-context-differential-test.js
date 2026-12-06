'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const root=path.resolve(__dirname,'..'),file=path.join(root,'src/store/money-migration.js');
const baselinePath=path.join(__dirname,'fixtures/money-migration-before-file.cjs');
const original=new Module(file,module);original.filename=file;original.paths=Module._nodeModulePaths(path.dirname(file));original._compile(fs.readFileSync(baselinePath,'utf8'),file);
const current=require(file),load=Module._load;let comparisons=0;
const outcome=call=>{try{return {ok:true,result:call()};}catch(error){return {ok:false,error:{code:error.code,message:error.message,status:error.status}};}};
Module._load=function(request,parent,isMain){
  const result=load.call(this,request,parent,isMain);
  if(result===current)return {...current,planMoneyMigration(source,options){
    const before=JSON.stringify(source),expected=outcome(()=>original.exports.planMoneyMigration(structuredClone(source),options));
    const actual=outcome(()=>current.planMoneyMigration(source,options)),comparable=structuredClone(actual);
    // New explanatory money values are additive UI evidence. All pre-existing
    // decisions, issue identities, totals, output and fingerprints stay exact.
    if(comparable.ok)for(const issue of comparable.result.issues)for(const key of ['expectedValue','actualValue'])if(Object.hasOwn(issue,key)){
      assert(issue[key]===undefined||issue[key]===null||['string','number','boolean'].includes(typeof issue[key]),'Diagnostic values must remain bounded monetary scalars');delete issue[key];
    }
    assert.deepEqual(comparable,expected,'Migration diagnostics must preserve established decisions, identities, totals and fingerprints.');
    assert.equal(JSON.stringify(source),before);comparisons++;
    if(actual.ok)return actual.result;throw Object.assign(new Error(actual.error.message),actual.error);
  }};
  return result;
};
try{require('./money-migration-preview-test');assert(comparisons>=20);console.log('MONEY_MIGRATION_CONTEXT_DIFFERENTIAL_PASS',comparisons);}
finally{Module._load=load;}
