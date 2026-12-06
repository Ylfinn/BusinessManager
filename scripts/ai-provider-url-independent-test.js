'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-ai-provider-url-review-'));
const service=require('../src/ai-service').createAiService({userDataPath:root,safeStorage:{},queryStore:async()=>[],mutateStore:async()=>({}),fetchImpl:()=>{throw Error('No network call is permitted in this regression');}});
(async()=>{
  const observations=[];
  for(const hostname of ['10.example.test','192.168.example.test','172.16.example.test']){
    let result,error;try{result=await service.saveProvider({id:'review',name:'Independent',protocol:'openai-chat',baseUrl:'http://'+hostname,enabled:false});}catch(failure){error={code:failure.code,message:failure.message};}
    observations.push({hostname,accepted:Boolean(result),error});
  }
  const directory=require('./test-evidence-path').validationPath('business');fs.mkdirSync(directory,{recursive:true});
  const evidencePath=path.join(directory,'ai-provider-url-'+Date.now().toString(36)+'.json');fs.writeFileSync(evidencePath,JSON.stringify({root,observations},null,2));console.log('Evidence:',evidencePath);
  assert(observations.every(row=>row.error?.code==='AI_TLS_REQUIRED'),'Public DNS names that resemble private IPv4 prefixes must not allow plaintext HTTP');
  let fetches=0;
  const oldService=require('../src/ai-service').createAiService({userDataPath:root,safeStorage:{},
    queryStore:async kind=>kind==='providers'?[{id:'legacy',name:'Stored provider',protocol:'openai-chat',baseUrl:'http://10.example.test',enabled:true}]:[],
    mutateStore:async()=>({}),fetchImpl:()=>{fetches++;throw Error('Plaintext endpoint reached');}});
  let legacyError;try{await oldService.chat({modelUniqueId:'legacy::test',messages:[{role:'user',content:'test'}]},()=>{});}catch(error){legacyError={code:error.code,message:error.message};}
  observations.push({stage:'stored-provider-request',fetches,error:legacyError});fs.writeFileSync(evidencePath,JSON.stringify({root,observations},null,2));
  assert.equal(legacyError?.code,'AI_TLS_REQUIRED');assert.equal(fetches,0,'Existing stored provider URLs must be rechecked before requests');
  for(const url of ['http://127.0.0.1:11434','http://localhost:1234','http://10.2.3.4','http://172.16.2.3','http://192.168.1.2','http://[::1]:1234','https://api.example.test']){
    assert((await service.saveProvider({id:'review',protocol:'openai-chat',baseUrl:url,enabled:false})).baseUrl);
  }
  console.log('AI_PROVIDER_URL_INDEPENDENT_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
