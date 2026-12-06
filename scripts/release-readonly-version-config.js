'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFile}=require('node:child_process');
const root=path.resolve(__dirname,'..'),directory=path.join(root,'dist/validation/million-order-20261012/reviews/release-prep');
const auditFile=path.resolve(process.argv[2]||path.join(directory,'remote-2026-10-12T08-35-15-693Z-ecc19974/state.json'));
const audit=JSON.parse(fs.readFileSync(auditFile,'utf8')),wrangler=path.join(root,'cloud/worker/node_modules/wrangler/bin/wrangler.js');
const safeValues=new Set(['ENVIRONMENT','PUBLIC_API_BASE_URL','ADMIN_ORIGIN','RESTORE_PACKAGE_PROTOCOL','RESTORE_LEGACY_DISABLED','MAX_BACKUP_ORIGINAL_BYTES','MAX_BACKUP_COMPRESSION_RATIO','DEFAULT_CLOUD_QUOTA_BYTES','OFFLINE_LEASE_DAYS','SELLER_SENSITIVE_AUTH_MAX_AGE_SECONDS','DASHBOARD_ROOT_DOMAIN']);
async function inspect(name,environment){
  const deployment=[...(audit.deployments[name]||[])].sort((a,b)=>String(b.createdOn).localeCompare(String(a.createdOn)))[0];
  const versionId=deployment?.versions?.[0]?.version_id;if(!versionId)return{name,error:'No recorded deployed version ID'};
  const args=[wrangler,'versions','view',versionId,'--env',environment,'--config','cloud/worker/wrangler.jsonc','--json'];
  const response=await new Promise(resolve=>execFile(process.execPath,args,{cwd:root,windowsHide:true,maxBuffer:8*1024*1024,timeout:60000,env:{...process.env,WRANGLER_SEND_METRICS:'false'}},(error,stdout)=>resolve({error,stdout})));
  if(response.error)return{name,versionId,error:'Read-only version request failed',code:response.error.code};
  let value;try{value=JSON.parse(response.stdout);}catch{return{name,versionId,error:'Version response was not JSON'};}
  return{name,versionId,observedAt:new Date().toISOString(),metadata:{createdOn:value.metadata?.created_on,modifiedOn:value.metadata?.modified_on},
    runtime:value.resources?.script?Object.fromEntries(Object.entries(value.resources.script).filter(([key])=>['compatibility_date','compatibility_flags','usage_model','limits'].includes(key))):null,
    bindings:(value.resources?.bindings||[]).map(binding=>({name:binding.name,type:binding.type,...(safeValues.has(binding.name)?{value:binding.text??binding.value}:{}),
      ...(binding.type==='d1'?{id:binding.id}:{}),...(binding.type==='r2_bucket'?{bucketName:binding.bucket_name}:{}),...(binding.type==='service'?{service:binding.service}:{} )})),
    availableTopLevelFields:Object.keys(value),availableResourceFields:Object.keys(value.resources||{})};
}
(async()=>{const report={remoteWritesPerformed:false,results:await Promise.all([inspect('api-production','production'),inspect('api-staging','staging')])};
  const file=path.join(directory,'deployed-api-config.json');fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
})().catch(error=>{console.error(error.message);process.exitCode=1;});
