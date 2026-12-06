const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),crypto=require('node:crypto');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-audit26-output-'));
const source=fs.readFileSync(path.join(__dirname,'../src/main.js'),'utf8');
const start=source.indexOf('async function writeGuardedReportFiles('),end=source.indexOf('\nasync function queryReportExportPage(',start);
assert(start>=0&&end>start);
let rejectSecond=false;
const first=path.join(root,'first.xls'),second=path.join(root,'second.pdf');
const wrapped=Object.create(fs);wrapped.renameSync=(from,to)=>{
  if(rejectSecond&&to===second&&from.includes('.partial-')){rejectSecond=false;throw Object.assign(Error('injected output lock'),{code:'EBUSY'});}
  return fs.renameSync(from,to);
};
const context=vm.createContext({fs:wrapped,crypto,recordOperationalFailure(){}});
vm.runInContext(source.slice(start,end)+'\nglobalThis.publish=writeGuardedReportFiles;',context);
(async()=>{
  fs.writeFileSync(first,'OLD_XLS');fs.writeFileSync(second,'OLD_PDF');
  const entries=[{path:first,write:file=>fs.writeFileSync(file,'NEW_XLS')},{path:second,write:file=>fs.writeFileSync(file,'NEW_PDF')}];
  rejectSecond=true;await assert.rejects(context.publish(entries,()=>{}),{code:'EBUSY'});
  assert.equal(fs.readFileSync(first,'utf8'),'OLD_XLS');assert.equal(fs.readFileSync(second,'utf8'),'OLD_PDF');
  assert.deepEqual(fs.readdirSync(root).sort(),['first.xls','second.pdf']);
  let authorized=true;
  await assert.rejects(context.publish([{...entries[0],write:file=>{fs.writeFileSync(file,'NEW');authorized=false;}},entries[1]],()=>{if(!authorized)throw Error('expired session');}),/expired session/);
  assert.equal(fs.readFileSync(first,'utf8'),'OLD_XLS');assert.equal(fs.readFileSync(second,'utf8'),'OLD_PDF');
  await context.publish(entries,()=>{});assert.equal(fs.readFileSync(first,'utf8'),'NEW_XLS');assert.equal(fs.readFileSync(second,'utf8'),'NEW_PDF');
  assert.deepEqual(fs.readdirSync(root).sort(),['first.xls','second.pdf']);
  console.log('AUDIT26_OUTPUT_PUBLICATION_PASS '+root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
