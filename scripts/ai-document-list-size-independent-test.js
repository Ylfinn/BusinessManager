'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
if(!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';process.env.BUSINESS_MANAGER_NEW_LEDGER_V2='1';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-ai-document-list-review-')),dataRoot=path.join(root,'data');
const pool=require('../src/store/worker-pool').createStoreWorkerPool({adapterModule:path.resolve(__dirname,'../src/store/worker-adapter.js'),environment:{dataRoot,appPath:path.resolve(__dirname,'..'),isPackaged:false,version:'ai-document-review',dataContract:require('../src/shared/update-data-contract').contractForMode('v2')}});
const directory=require('./test-evidence-path').validationPath('business');fs.mkdirSync(directory,{recursive:true});
const evidencePath=path.join(directory,'ai-document-list-'+Date.now().toString(36)+'.json');
const hashes=()=>Object.fromEntries(['src/store.js','src/store/worker-runtime.js','src/store/worker-pool.js',path.relative(path.resolve(__dirname,'..'),__filename)].map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,'..',file))).digest('hex')]));
const evidence={startedAt:new Date().toISOString(),root,documents:30,resultBytesPerDocument:1200*1024,beforeHashes:hashes(),checks:[]};
(async()=>{
  try{
    await pool.start();const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(path.join(dataRoot,'business-manager.sqlite'));
    try{
      db.exec('BEGIN');const insert=db.prepare("INSERT INTO ai_document_job(id,file_name,file_hash,file_type,status,result_json,created_by,created_at,updated_at,expires_at) VALUES(?,?,?,'csv','ready',?,'user:1',datetime('now'),datetime('now'),'2099-01-01')");
      const result=JSON.stringify({parserVersion:6,rows:[{line:1,name:'x'.repeat(1200*1024),quantity:1,status:'unmatched'}]});
      for(let index=0;index<30;index++)insert.run('job-'+index,'sheet-'+index+'.csv',String(index).padStart(64,'0'),result);
      db.exec('COMMIT');
    }finally{db.close();}
    const context={context:{system:true},actorKey:'review',expectedRevision:null};
    const result=await pool.call('queryAiStore',['documents',{actors:['user:1'],summaryOnly:true,page:1,pageSize:20}],context);
    evidence.returned=result?.rows?.length;evidence.total=result?.total;evidence.responseBytes=JSON.stringify(result).length;
    assert.equal(result.total,30);assert.equal(result.rows.length,20);assert(result.rows.every(row=>row.result===undefined));
    const second=await pool.call('queryAiStore',['documents',{actors:['user:1'],summaryOnly:true,page:2,pageSize:20}],context);assert.equal(second.rows.length,10);
    evidence.checks.push({name:'metadata-pages',pages:[result.rows.length,second.rows.length],total:result.total,responseBytes:evidence.responseBytes});
    const detail=await pool.call('queryAiStore',['documents',{actors:['user:1'],id:'job-7'}],context);assert.equal(detail.length,1);assert.equal(detail[0].result.rows[0].name.length,1200*1024);
    evidence.checks.push({name:'exact-detail',id:detail[0].id,rows:detail.length});
    const hash=await pool.call('queryAiStore',['documents',{actors:['user:1'],fileHash:'7'.padStart(64,'0'),parserVersion:6,summaryOnly:true}],context);assert.equal(hash.length,1);
    const otherVersion=await pool.call('queryAiStore',['documents',{actors:['user:1'],fileHash:'7'.padStart(64,'0'),parserVersion:5,summaryOnly:true}],context);assert.equal(otherVersion.length,0);
    evidence.checks.push({name:'exact-hash-and-parser-version',matching:hash.length,otherVersion:otherVersion.length});
    const forbidden=await pool.call('queryAiStore',['documents',{actors:['user:2'],id:'job-7'}],context);assert.equal(forbidden.length,0);
    evidence.checks.push({name:'actor-isolation',rows:forbidden.length});
    for(const id of ['', '   ', 'unknown-job']) {
      const absent=await pool.call('queryAiStore',['documents',{actors:['user:1'],id}],context);
      assert.equal(absent.length,0,'An explicit empty or unknown document id must never widen to full history');
      evidence.checks.push({name:'absent-exact-id',id,rows:absent.length});
    }
    evidence.passed=true;
    console.log('AI_DOCUMENT_LIST_SIZE_INDEPENDENT_PASS (metadata pages, exact detail/hash, actor isolation, empty-id boundary)');
  }catch(error){evidence.passed=false;evidence.error={code:error.code,message:error.message,stack:error.stack};throw error;}
  finally{await pool.close();evidence.afterHashes=hashes();evidence.completedAt=new Date().toISOString();fs.writeFileSync(evidencePath,JSON.stringify(evidence,null,2)+'\n');console.log('Evidence:',evidencePath);}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
