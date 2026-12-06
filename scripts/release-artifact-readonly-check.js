'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{execFile,spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..'),directory=path.join(root,'dist/validation/million-order-20261012/reviews/release-prep');
const sevenZip=path.join(root,'vendor/builder-runtime/node_modules/electron-winstaller/vendor/7z.exe');
const report={startedAt:new Date().toISOString(),installersExecuted:false,remoteWritesPerformed:false,artifacts:[]};
const save=()=>fs.writeFileSync(path.join(directory,'artifact-availability.json'),JSON.stringify(report,null,2)+'\n');
async function hashFile(file){const before=fs.statSync(file),sha256=crypto.createHash('sha256'),sha512=crypto.createHash('sha512');let bytes=0;
  for await(const chunk of fs.createReadStream(file,{highWaterMark:1024*1024})){bytes+=chunk.length;sha256.update(chunk);sha512.update(chunk);}
  const after=fs.statSync(file);if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||bytes!==after.size)throw Error('Installer changed while hashing');
  return{fileSize:bytes,sha256:sha256.digest('hex'),sha512:sha512.digest('base64')};}
const command=(file,args)=>new Promise(resolve=>execFile(file,args,{cwd:root,windowsHide:true,timeout:120000,maxBuffer:8*1024*1024},(error,stdout,stderr)=>resolve({exitCode:error?.code||0,stdout:String(stdout),stderr:String(stderr)})));
async function embeddedContract(file){
  const listing=await command(sevenZip,['l','-slt',file]);if(listing.exitCode)return{error:'Archive listing failed',code:listing.exitCode};
  const entry=listing.stdout.split(/\r?\n/).map(line=>line.match(/^Path = (.*(?:\\|\/)update-data-contract\.json)$/)?.[1]).find(Boolean);
  if(!entry)return{legacyWithoutContract:true};
  const extracted=await command(sevenZip,['e','-so',file,entry]);if(extracted.exitCode)return{error:'Embedded contract extraction failed',entry,code:extracted.exitCode};
  try{return{entry,contract:JSON.parse(extracted.stdout)};}catch{return{error:'Embedded contract is not JSON',entry};}
}
async function remoteHash(url,expectedBytes){
  const parsed=new URL(url);if(parsed.protocol!=='https:'||parsed.hostname!=='api.falleaf.cc.cd'||!parsed.pathname.startsWith('/v1/releases/files/'))throw Error('Unexpected installer download URL');
  return new Promise((resolve,reject)=>{
    const sha256=crypto.createHash('sha256'),sha512=crypto.createHash('sha512');let bytes=0,stderr='',last=0;
    const child=spawn(process.platform==='win32'?'curl.exe':'curl',['--silent','--show-error','--fail','--max-time','600',url],{cwd:root,windowsHide:true});
    child.stdout.on('data',chunk=>{bytes+=chunk.length;if(bytes>expectedBytes){child.kill();reject(Error('Remote installer exceeds its recorded size'));return;}sha256.update(chunk);sha512.update(chunk);if(Date.now()-last>5000){last=Date.now();console.log('READ_DOWNLOAD_BYTES',bytes,expectedBytes);}});
    child.stderr.on('data',chunk=>{if(stderr.length<2000)stderr+=chunk.toString();});child.once('error',reject);
    child.once('close',code=>code===0?resolve({url,fileSize:bytes,sha256:sha256.digest('hex'),sha512:sha512.digest('base64')}):reject(Error('Read-only installer download failed: '+code+' '+stderr)));
  });
}
(async()=>{
  const files=['dist/release-archive/0.1.24/BusinessManager-Setup-0.1.24.exe',...[52,53,54,55].map(version=>'dist/audit26-isolated/BusinessManagerUpdateE2E-Setup-0.1.'+version+'.exe')];
  for(const relative of files){const file=path.join(root,relative);if(!fs.existsSync(file)){report.artifacts.push({path:relative,available:false});continue;}
    const hashes=await hashFile(file),sidecar=fs.existsSync(file+'.data-contract.json')?JSON.parse(fs.readFileSync(file+'.data-contract.json','utf8')):null;
    const embedded=await embeddedContract(file);const row={path:relative,available:true,...hashes,sidecar,embedded,
      sidecarHashMatches:sidecar?sidecar.sha512===hashes.sha512&&sidecar.fileSize===hashes.fileSize:null,
      embeddedMatchesSidecar:sidecar&&embedded.contract?JSON.stringify(sidecar.dataContract)===JSON.stringify(embedded.contract):null};
    report.artifacts.push(row);console.log('LOCAL_ARTIFACT',path.basename(file),row.sidecarHashMatches,row.embeddedMatchesSidecar);save();}
  const inventory=JSON.parse(fs.readFileSync(path.join(directory,'remote-2026-10-12T08-35-15-693Z-ecc19974/state.json'),'utf8'));
  const published=inventory.database.production.releases.flatMap(row=>row.results||[]).find(row=>row.channel==='stable');
  const remote=await remoteHash('https://api.falleaf.cc.cd/v1/releases/files/'+encodeURIComponent(published.installer_key),published.file_size);
  const local=report.artifacts.find(row=>row.path.includes('release-archive/0.1.24/'));
  report.production={...remote,version:published.version,matchesD1:remote.fileSize===published.file_size&&remote.sha512===published.sha512,
    matchesLocalArchive:remote.sha256===local?.sha256&&remote.sha512===local?.sha512};
  report.finishedAt=new Date().toISOString();save();console.log('READ_ONLY_ARTIFACT_EVIDENCE',path.join(directory,'artifact-availability.json'));
})().catch(error=>{report.error=error.message;report.finishedAt=new Date().toISOString();save();console.error(error.message);process.exitCode=1;});
