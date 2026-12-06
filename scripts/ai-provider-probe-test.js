const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Module = require('module');
const temporaryRoot = os.tmpdir();
const root = fs.mkdtempSync(path.join(temporaryRoot, 'business-manager-ai-probes-'));
for (const name of ['temp', 'roaming', 'local']) fs.mkdirSync(path.join(root, name));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA:root, BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',
  APPDATA:path.join(root,'roaming'),LOCALAPPDATA:path.join(root,'local'),TEMP:path.join(root,'temp'),TMP:path.join(root,'temp') });
const originalLoad=Module._load;
Module._load=function(name,...args) { if(name==='electron')return {app:{getPath:()=>root}};return originalLoad.call(this,name,...args); };
const {loadState,queryAiStore,mutateAiStore}=require('../src/store');
const {createAiService}=require('../src/ai-service');
const calls=[];
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
const sse=frames=>new Response(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')+'data: [DONE]\n\n',
  {headers:{'content-type':'text/event-stream'}});
const safeStorage={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from('fixture:'+text),decryptString:bytes=>bytes.toString().slice(8)};
const fetchImpl=async(_url,options)=>{
  const body=JSON.parse(options.body);calls.push(body);
  const truncated={choices:[{message:{content:'',reasoning_content:'Fixture reasoning only'},finish_reason:'length'}]};
  if(body.model==='always-thinking')return json(truncated);
  if(body.model==='empty')return json({choices:[{message:{content:''},finish_reason:'stop'}]});
  if(body.model==='unauthorized')return json({error:{message:'Fixture authentication failure'}},401);
  if(body.model==='thinking' && body.max_tokens<2048){
    return body.stream ? sse([{choices:[{delta:{reasoning_content:'Fixture reasoning only'}}]},{choices:[{delta:{},finish_reason:'length'}]}]) : json(truncated);
  }
  if(body.model==='broken-stream' && body.stream)return json({error:{message:'Streaming unavailable'}},400);
  if(body.model==='gpt-rate-limited-stream' && body.stream)return json({error:{message:'Rate limited'}},429);
  if(body.model==='content-blocks')return json({choices:[{message:{content:[{type:'text',text:'OK'}]}}]});
  if(body.stream && body.model!=='json-only')return sse([{choices:[{delta:{content:'OK'}}]},{choices:[{delta:{},finish_reason:'stop'}]}]);
  return json({choices:[{message:{content:'OK'},finish_reason:'stop'}],usage:{total_tokens:5}});
};
(async()=>{
  await loadState();
  const service=createAiService({safeStorage,userDataPath:root,queryStore:queryAiStore,mutateStore:mutateAiStore,fetchImpl});
  for(const id of ['thinking','always-thinking','empty','json-only','broken-stream','gpt-rate-limited-stream','content-blocks','unauthorized']) {
    await service.saveProvider({id,name:id,protocol:'openai-chat',baseUrl:'https://probe.example/v1',defaultModel:id,apiKey:'fixture-secret'});
  }
  let start=calls.length;
  const thinking=await service.testProvider('thinking',{mode:'full'});
  assert.equal(thinking.status,'healthy');assert.equal(thinking.checks.streaming,true);
  assert.deepEqual(calls.slice(start).map(body=>body.max_tokens),[512,2048,512,2048]);
  assert(calls.slice(start).every(body=>body.messages.length===1 && /只回复/.test(body.messages[0].content)));
  for(const id of ['json-only','broken-stream']) {
    const result=await service.testProvider(id,{mode:'full'});
    assert.equal(result.status,'partial');assert.equal(result.checks.text,true);assert.equal(result.checks.streaming,false);assert(result.warnings.length);
    assert.equal((await queryAiStore('models',{providerId:id}))[0].healthStatus,'partial');
  }
  start=calls.length;
  const limited=await service.testProvider('gpt-rate-limited-stream',{mode:'full'});
  assert.equal(limited.status,'partial');assert.equal(limited.checks.text,true);assert.equal(limited.checks.tools,undefined);
  assert.equal(calls.length-start,2,'A rate-limited capability probe must not issue another tool request');
  start=calls.length;
  await assert.rejects(service.testProvider('always-thinking'),error=>error.code==='AI_EMPTY_RESPONSE' && error.details.truncated);
  assert.equal(calls.length-start,2,'Output expansion is bounded to a single retry');
  assert.equal((await queryAiStore('models',{providerId:'always-thinking'}))[0].healthStatus,'failed');
  start=calls.length;
  await assert.rejects(service.testProvider('empty'),error=>error.code==='AI_EMPTY_RESPONSE');
  assert.equal(calls.length-start,1,'A genuinely empty response must not be reported healthy or retried blindly');
  start=calls.length;
  await assert.rejects(service.testProvider('unauthorized'),error=>error.code==='AI_HTTP_401');
  assert.equal(calls.length-start,1,'Authentication rejection must not consume retries');
  const response=await service.chat({requestId:'blocks',modelUniqueId:'content-blocks::content-blocks',messages:[{role:'user',content:'OK'}]});
  assert.equal(response.content,'OK','Structured chat text blocks must not become [object Object]');
  const draft=await service.probeProvider({id:'draft',protocol:'openai-chat',baseUrl:'https://probe.example/v1',defaultModel:'thinking',apiKey:'draft-fixture'}, {kind:'model'});
  assert.equal(draft.status,'healthy');
  assert(!(await queryAiStore('providers')).some(provider=>provider.id==='draft'),'Draft probes must not persist provider configuration');
  console.log('AI_PROVIDER_PROBE_TEST_PASS');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  assert.equal(path.dirname(path.resolve(root)),path.resolve(temporaryRoot));
  fs.rmSync(root,{recursive:true,force:true});
});
