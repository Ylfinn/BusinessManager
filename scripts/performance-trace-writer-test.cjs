'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const sourceFile=process.argv[2]||path.join(__dirname,'../src/performance-trace.js');
const source=fs.readFileSync(sourceFile,'utf8');
function fixture(options={}) {
  let next=10,total=0,openCount=0,closed=0,writes=0,failed=false;
  const handles=new Map(),files=new Map(),markers=[],callbacks=[],warnings=[];
  const fakeFs={mkdirSync(){},openSync(file,flags,mode){assert.equal(flags,'a');assert.equal(mode,0o600);openCount++;handles.set(next,file);files.set(file,[]);return next++;},
    closeSync(fd){assert(handles.delete(fd),'close only an open descriptor');closed++;},
    writeSync(fd,buffer,offset,length){assert(handles.has(fd));writes++;if(options.error&&!failed){failed=true;throw Object.assign(Error('controlled IO failure'),{code:'EIO'});}if(options.zero)return 0;const n=Math.min(length,options.partial||length);if(options.capture!==false)files.get(handles.get(fd)).push(Buffer.from(buffer.subarray(offset,offset+n)));total+=n;return n;},
    writeFileSync(file,value){markers.push({file,value});},appendFileSync(file,line){openCount++;closed++;writes++;if(options.capture!==false){if(!files.has(file))files.set(file,[]);files.get(file).push(Buffer.from(line));}total+=Buffer.byteLength(line);}};
  const fakeProcess={env:{BUSINESS_MANAGER_PERFORMANCE_DIR:options.disabled?'':path.resolve(__dirname,'virtual')},pid:1,once(event,fn){assert.equal(event,'exit');callbacks.push(fn);}};
  const module={exports:{}};
  vm.runInNewContext(source,{require(name){return name==='node:fs'?fakeFs:require(name);},module,process:fakeProcess,Buffer,performance,console:{warn(...args){warnings.push(args);}}},{filename:sourceFile});
  return {trace:module.exports,stats:()=>({openCount,closed,writes,total,handles:handles.size,markers,warnings,exitHooks:callbacks.length}),rows:()=>[...files.values()].flatMap(parts=>Buffer.concat(parts).toString('utf8').trim().split('\n').map(JSON.parse)),exit(){callbacks.forEach(fn=>fn());}};
}
const checks=[];
function check(name,run){run();checks.push(name);}
check('disabled observations allocate no handles or exit hooks',()=>{const f=fixture({disabled:true});f.trace.record({kind:'disabled'});assert.deepEqual(f.stats(),{openCount:0,closed:0,writes:0,total:0,handles:0,markers:[],warnings:[],exitHooks:0});});
check('all UTF8 events keep exact order with one reusable handle',()=>{const f=fixture();for(let i=0;i<100;i++)f.trace.record({kind:'event',sequence:i,diagnosticLabel:'中文'+i});assert.equal(f.stats().openCount,1);assert.equal(f.stats().handles,1);assert.deepEqual(f.rows().map(row=>[row.sequence,row.diagnosticLabel]),Array.from({length:100},(_,i)=>[i,'中文'+i]));f.exit();assert.equal(f.stats().handles,0);assert.equal(f.stats().closed,1);});
check('partial native writes retain every byte and complete JSONL',()=>{const f=fixture({partial:7});f.trace.record({kind:'event',diagnosticLabel:'中文€'});assert.equal(f.rows()[0].diagnosticLabel,'中文€');assert(f.stats().writes>1);f.exit();assert.equal(f.stats().handles,0);});
for(const failure of ['error','zero'])check(failure+' write closes its handle and stops later observations',()=>{const f=fixture({[failure]:true});f.trace.record({kind:'first'});f.trace.record({kind:'second'});assert.equal(f.stats().openCount,1);assert.equal(f.stats().handles,0);assert.equal(f.stats().warnings.length,1);f.exit();assert.equal(f.stats().closed,1);});
check('rotation and bounded overflow close every opened handle',()=>{const f=fixture({capture:false}),label='x'.repeat(1024*1024);for(let i=0;i<300;i++)f.trace.record({kind:'bounded',diagnosticLabel:label});const stats=f.stats();assert(stats.openCount>1);assert.equal(stats.closed,stats.openCount);assert.equal(stats.handles,0);assert.equal(stats.markers.length,1);assert(stats.markers[0].file.endsWith('.overflow'));assert(stats.total<=256*1024*1024);f.exit();assert.equal(f.stats().closed,stats.closed);});
console.log('TRACE_WRITER_LIFECYCLE_PASS ('+checks.length+' cases)');
