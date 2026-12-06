const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const esbuild=require("../cloud/worker/node_modules/esbuild");
const source=fs.readFileSync(path.join(__dirname,"../cloud/dashboard/src/main.ts"),"utf8");
function compile(start,end){return esbuild.transformSync(source.slice(source.indexOf(start),source.indexOf(end)),{loader:"ts",format:"cjs"}).code;}
class DashboardError extends Error{constructor(message,code){super(message);this.code=code;}}
(async()=>{
 let timers=0,cancelled=false;
 const timerIds=new Set();
 const window={setTimeout(fn,ms){const id=setTimeout(fn,ms);timerIds.add(id);timers++;return id;},clearTimeout(id){if(timerIds.delete(id))timers--;clearTimeout(id);}};
 const context={AbortController,DOMException,Response,Blob,Uint8Array,Promise,window,DashboardError,API_TIMEOUT_MS:15,sessionController:new AbortController(),
  fetch:async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"partial":'));},cancel(){cancelled=true;}}))};
 vm.createContext(context);vm.runInContext(compile("async function fetchWithTimeout(","async function revokeAccessToken(")+";this.fetchTest=fetchWithTimeout",context);
 await assert.rejects(context.fetchTest("https://test",{},15),{code:"DASHBOARD_REQUEST_TIMEOUT"});assert.equal(timers,0);assert(cancelled);
 context.fetch=async()=>Response.json({ok:true});assert.equal((await (await context.fetchTest("https://test",{},100)).json()).ok,true);
 const exportCode=compile("async function exportModuleRequest(","async function revokeCapturedSession(");
 for(const mode of ["logout","generation","ordinary"]){
  let release,started,downloads=0;const pendingBody=new Promise(r=>release=r),ready=new Promise(r=>started=r);
  const state={active:"orders",token:"A",status:{ledgerGeneration:"old"},activityLoaded:true};
  const sandbox={state,sessionEpoch:1,exportSequence:1,exportController:new AbortController(),moduleByView:{orders:"mobileOrders"},filtersForView:()=>({}),dashboardFilterParams:v=>new URLSearchParams(v),URLSearchParams,EXPORT_TIMEOUT_MS:30000,
   fetchWithTimeout:async()=>({ok:true,headers:new Headers(),blob:()=>{started();return pendingBody;}}),URL:{createObjectURL:()=>"blob:test",revokeObjectURL(){}},document:{createElement:()=>({click(){downloads++;},remove(){}}),body:{append(){}}},window:{setTimeout(){}},render(){},DashboardError};
  vm.createContext(sandbox);vm.runInContext(exportCode+";this.run=exportModuleRequest",sandbox);
  const pending=sandbox.run("mobileOrders",true);await ready;
  if(mode==="logout"){sandbox.sessionEpoch++;state.token="";}if(mode==="generation")state.status.ledgerGeneration="new";
  release(new Blob(["private data"]));await pending;assert.equal(downloads,mode==="ordinary"?1:0,mode);
 }
 console.log("NGN_DASHBOARD_LIFECYCLE_PASS");
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
