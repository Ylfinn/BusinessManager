const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const repo=path.resolve(process.env.BUSINESS_MANAGER_REPOSITORY || path.join(__dirname,'..'));
const output=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-audit26-document-evidence-'));
const ai=require(path.join(repo,'src/ai-business')),runner=require(path.join(repo,'src/ai-document-runner'));
(async()=>{
 const file=path.join(output,'source.csv');fs.writeFileSync(file,'Name,Size,Color,Quantity\nFirst,8,Black,2\n\nQuantity,Color,Size,Name,SKU\n3,Black,10,Second,B-1\n');
 const parsed=await runner.parseDocumentFileIsolated(file);assert.equal(parsed.rows.length,2);assert.deepEqual(parsed.rows.map(r=>[r.name,r.quantity,r.sourceLine]),[['First',2,2],['Second',3,5]]);ai.assertDocumentRowConservation({...parsed,parserVersion:ai.DOCUMENT_PARSER_VERSION});
 const damaged={...parsed,parserVersion:ai.DOCUMENT_PARSER_VERSION,rows:parsed.rows.slice(1)};assert.throws(()=>ai.assertDocumentRowConservation(damaged),{code:'AI_DOCUMENT_REPARSE_REQUIRED'});
 const script=path.join(output,'hanging-parser.cjs');fs.writeFileSync(script,"const fs=require('node:fs');process.on('message',message=>fs.writeFileSync(message.filePath+'.pid',String(process.pid)));setInterval(()=>{},1000);");
 const controller=new AbortController();let rejected;const pending=runner.parseDocumentFileIsolated(file,{processPath:script,signal:controller.signal}).then(()=>{throw Error('aborted parser unexpectedly succeeded');},error=>{rejected=error.code;});
 const deadline=Date.now()+10000;while(!fs.existsSync(file+'.pid')&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));assert(fs.existsSync(file+'.pid'),'parser fixture did not start');const pid=Number(fs.readFileSync(file+'.pid','utf8'));controller.abort();await pending;assert.equal(rejected,'AI_REQUEST_CANCELLED');
 let alive=true;const exitDeadline=Date.now()+5000;while(alive&&Date.now()<exitDeadline){try{process.kill(pid,0);}catch(e){if(e.code==='ESRCH')alive=false;else throw e;}if(alive)await new Promise(r=>setTimeout(r,25));}assert.equal(alive,false,'aborted parser process must terminate');
 fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({rows:parsed.rows,sourceEvidence:parsed.sourceEvidence,cancelled:rejected,childTerminated:!alive},null,2));console.log('AUDIT26_DOCUMENT_EVIDENCE_PASS '+output);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
