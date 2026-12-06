'use strict';
// Read-only cloud/release inventory. Fixed SELECTs, deployment metadata and
// public GET/HEAD probes only; no migration, secret, publish or deploy command.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{execFile}=require('node:child_process');
const root=path.resolve(__dirname,'..'),base=path.join(root,'dist/validation/million-order-20261012/reviews/release-prep');
const directory=path.join(base,'remote-'+new Date().toISOString().replace(/[:.]/g,'-')+'-'+crypto.randomUUID().slice(0,8));fs.mkdirSync(directory,{recursive:true});
const wrangler=path.join(root,'cloud/worker/node_modules/wrangler/bin/wrangler.js');
const report={startedAt:new Date().toISOString(),remoteWritesPerformed:false,commands:[],database:{},deployments:{},http:[]};
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const run=(command,args)=>new Promise(resolve=>execFile(command,args,{cwd:root,windowsHide:true,maxBuffer:8*1024*1024,timeout:120000,
  env:{...process.env,WRANGLER_SEND_METRICS:'false'}},(error,stdout,stderr)=>resolve({exitCode:error?.code||0,stdout:String(stdout),stderr:String(stderr)})));
function parseCli(text){try{return JSON.parse(text);}catch{const index=text.search(/^[\[{]/m);if(index>=0)return JSON.parse(text.slice(index));throw Error('Wrangler did not return JSON');}}
function save(){fs.writeFileSync(path.join(directory,'state.json'),JSON.stringify(report,null,2)+'\n');}
async function cliJson(label,args){
  const startedAt=new Date().toISOString(),value=await run(process.execPath,[wrangler,...args]);
  const record={label,args,startedAt,finishedAt:new Date().toISOString(),exitCode:value.exitCode};
  report.commands.push(record);
  if(value.exitCode!==0){record.error=value.stderr.replace(/(Bearer\s+)[^\s]+/gi,'$1[redacted]').slice(0,2500);console.log('READ_FAILED',label);save();return null;}
  const result=parseCli(value.stdout);record.responseSha256=hash(Buffer.from(value.stdout));console.log('READ_OK',label);save();return result;
}
async function sql(environment,name,query){
  if(!/^SELECT\b/i.test(query)||/;\s*\S/.test(query))throw Error('Only one fixed SELECT is permitted');
  const result=await cliJson(environment+':'+name,['d1','execute','DB','--remote','--env',environment,'--config','cloud/worker/wrangler.jsonc','--command',query,'--json']);
  if(result)for(const item of result){if(item.meta?.rows_written||item.meta?.changes||item.meta?.changed_db)throw Error('Read-only audit observed a changed database');}
  return result;
}
async function database(environment){
  const migrations=await sql(environment,'migrations','SELECT id,name,applied_at FROM d1_migrations ORDER BY id;');
  const releases=await sql(environment,'releases','SELECT version,channel,platform,arch,minimum_supported_version,mandatory,installer_key,manifest_key,sha512,file_size,published_at FROM release ORDER BY published_at DESC LIMIT 50;');
  const schema=await sql(environment,'schema',"SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name;");
  const applied=migrations?.flatMap(item=>item.results||[]).map(row=>row.name)||[];
  const local=fs.readdirSync(path.join(root,'cloud/worker/migrations')).filter(name=>name.endsWith('.sql')).sort();
  report.database[environment]={migrations,releases,schema,unrecordedLocalMigrations:local.filter(name=>!applied.includes(name))};save();
}
async function deployment(name,config,environment){
  const args=['deployments','list','--config',config,'--json',...(environment?['--env',environment]:[])];
  const result=await cliJson(name,args);if(!result)return;
  // Deployment metadata contains no binding secret values. Keep operator names
  // out of the inventory; versions and dates are sufficient provenance.
  const rows=Array.isArray(result)?result:result.deployments||result.items||[];
  report.deployments[name]=rows.map(row=>({id:row.id,createdOn:row.created_on,source:row.source,strategy:row.strategy,
    versions:row.versions,annotations:row.annotations}));save();
}
const allowedHosts=new Set(['api.falleaf.cc.cd','staging-api.falleaf.cc.cd','falleaf.cc.cd','staging.falleaf.cc.cd']);
async function http(label,url,{method='GET',headers={}}={}){
  const parsed=new URL(url);if(parsed.protocol!=='https:'||!allowedHosts.has(parsed.hostname)||!['GET','HEAD'].includes(method))throw Error('Unexpected audit URL/method');
  const id=crypto.randomUUID(),headPath=path.join(directory,id+'.headers'),bodyPath=path.join(directory,id+'.body');
  const args=['--silent','--show-error','--max-time','30','--max-filesize','1048576','--dump-header',headPath,'--output',bodyPath,
    '--write-out','{"httpCode":%{http_code},"bytes":%{size_download}}',...(method==='HEAD'?['--head']:[]),
    ...Object.entries(headers).flatMap(([key,value])=>['--header',key+': '+value]),url];
  const startedAt=new Date().toISOString(),result=await run(process.platform==='win32'?'curl.exe':'curl',args);
  let metrics={};try{metrics=JSON.parse(result.stdout);}catch{}
  const rawHeaders=fs.existsSync(headPath)?fs.readFileSync(headPath,'utf8'):'',blocks=rawHeaders.trim().split(/\r?\n\r?\n/),last=blocks.at(-1)||'';
  const keep=new Set(['content-type','content-length','cache-control','etag','location','content-range','accept-ranges','server','cf-ray']);
  const responseHeaders={};for(const line of last.split(/\r?\n/)){const separator=line.indexOf(':');if(separator>0&&keep.has(line.slice(0,separator).toLowerCase()))responseHeaders[line.slice(0,separator).toLowerCase()]=line.slice(separator+1).trim();}
  const bytes=fs.existsSync(bodyPath)&&method!=='HEAD'?fs.readFileSync(bodyPath):Buffer.alloc(0);
  const record={label,url,method,requestHeaders:headers,startedAt,finishedAt:new Date().toISOString(),exitCode:result.exitCode,...metrics,headers:responseHeaders,bodySha256:hash(bytes)};
  if(bytes.length){try{record.body=JSON.parse(bytes.toString('utf8'));}catch{record.bodyType='non-json';record.bodyPrefix=bytes.subarray(0,160).toString('utf8');}}
  // Remove only these two exclusively named temporary response files. The
  // persisted record intentionally omits cookies and other unrelated headers.
  for(const file of [headPath,bodyPath])if(fs.existsSync(file))fs.unlinkSync(file);
  report.http.push(record);console.log('HTTP_READ',label,metrics.httpCode||result.exitCode);save();return record;
}
(async()=>{
  const version=await run(process.execPath,[wrangler,'--version']);report.wranglerVersion=version.stdout.trim();save();
  await Promise.all([database('production'),database('staging')]);
  for(const [name,config,environment] of [
    ['api-production','cloud/worker/wrangler.jsonc','production'],['api-staging','cloud/worker/wrangler.jsonc','staging'],
    ['site-production','cloud/site/wrangler.jsonc','production'],['site-staging','cloud/site/wrangler.jsonc','staging'],
    ['dashboard-production','cloud/dashboard/wrangler.jsonc','production'],['dashboard-staging','cloud/dashboard/wrangler.jsonc','staging'],
    ['release-gateway','cloud/release-gateway/wrangler.jsonc',null]
  ])await deployment(name,config,environment);
  for(const [environment,origin,site] of [['production','https://api.falleaf.cc.cd','https://falleaf.cc.cd'],['staging','https://staging-api.falleaf.cc.cd','https://staging.falleaf.cc.cd']]){
    await http(environment+':health',origin+'/health',{method:'HEAD'});
    for(const [label,headers] of [
      ['legacy',{}],['schema17-bridge',{'x-business-manager-upgrade-protocol':'2','x-business-manager-data-schema':'17'}],
      ['schema18-v2',{'x-business-manager-upgrade-protocol':'3','x-business-manager-data-schema':'18'}],['schema19-v2',{'x-business-manager-upgrade-protocol':'3','x-business-manager-data-schema':'19'}]
    ])await http(environment+':'+label,origin+'/v1/releases/latest?channel=stable&platform=win32&arch=x64',{headers});
    await http(environment+':site-latest',site+'/api/releases/latest');await http(environment+':site-download',site+'/download/windows',{method:'HEAD'});
    const releases=report.database[environment]?.releases?.flatMap(item=>item.results||[])||[],latest=releases.find(row=>row.channel==='stable');
    if(latest){const url=origin+'/v1/releases/files/'+encodeURIComponent(latest.installer_key);await http(environment+':installer-head',url,{method:'HEAD'});await http(environment+':installer-range',url,{headers:{Range:'bytes=0-63'}});}
  }
  report.finishedAt=new Date().toISOString();save();console.log('RELEASE_READONLY_AUDIT',path.join(directory,'state.json'));
})().catch(error=>{report.failure={message:error.message};report.finishedAt=new Date().toISOString();save();console.error(error.message);process.exitCode=1;});
