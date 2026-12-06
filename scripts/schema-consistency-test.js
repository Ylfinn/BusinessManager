const assert=require("assert/strict");
const fs=require("fs");
const os=require("os");
const path=require("path");
const Module=require("module");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-schema-check-"));
process.env.BUSINESS_MANAGER_USER_DATA=root;process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE="1";
const v2=process.argv.includes('--v2');
if(v2)delete process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES;else process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';
const originalLoad=Module._load;
Module._load=function(request,parent,isMain){if(request==="electron")return{app:{getPath:()=>root}};return originalLoad.call(this,request,parent,isMain);};
const rows=(db,sql)=>{const results=db.exec(sql);return results.length?results[0].values.map(values=>Object.fromEntries(results[0].columns.map((name,index)=>[name,values[index]]))):[];};
(async()=>{
  const SQL=await require("../vendor/sqljs/node_modules/sql.js")();
  const store=require("../src/store");await store.loadState();
  const runtime=new SQL.Database(fs.readFileSync(store.getSqliteStorePath())),schema=new SQL.Database();
  try{
    schema.run(fs.readFileSync(path.join(__dirname,v2?'../database/schema-v2.sql':'../database/schema.sql'),"utf8"));
    if(v2){schema.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2')");require('../src/store/money-format').sealLegacyMoneyReader(schema,(db,sql,params={},fallback)=>{const s=db.prepare(sql);try{s.bind(params);return s.step()?s.get()[0]:fallback;}finally{s.free();}});}
    const tables=(db)=>rows(db,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(row=>row.name);
    const differences=[];
    const runtimeTables=tables(runtime),schemaTables=tables(schema);
    for(const table of new Set([...runtimeTables,...schemaTables])){
      if(!runtimeTables.includes(table)||!schemaTables.includes(table)){differences.push({table,missingFrom:runtimeTables.includes(table)?"static":"runtime"});continue;}
      const columns=(db)=>rows(db,`PRAGMA table_info('${table}')`).map(({name,type,notnull,pk})=>({name,type,notnull,pk})).sort((a,b)=>a.name.localeCompare(b.name));
      const left=columns(runtime),right=columns(schema);
      if(JSON.stringify(left)!==JSON.stringify(right))differences.push({table,runtime:left.filter(row=>!right.some(other=>JSON.stringify(other)===JSON.stringify(row))),static:right.filter(row=>!left.some(other=>JSON.stringify(other)===JSON.stringify(row)))});
      const foreign=(db)=>rows(db,`PRAGMA foreign_key_list('${table}')`).map(({table:parent,from,to,on_update,on_delete})=>({parent,from,to,on_update,on_delete})).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      if(JSON.stringify(foreign(runtime))!==JSON.stringify(foreign(schema)))differences.push({table,foreignRuntime:foreign(runtime),foreignStatic:foreign(schema)});
    }
    assert.deepEqual(differences,[],JSON.stringify(differences,null,2));
    console.log("SCHEMA_CONSISTENCY_TEST_PASS "+(v2?'v2':'legacy')+' '+runtimeTables.length+" tables");
  }finally{runtime.close();schema.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
