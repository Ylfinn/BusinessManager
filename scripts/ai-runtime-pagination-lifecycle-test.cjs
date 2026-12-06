'use strict';
// Source-bound VM controls; never executes the Electron/business body.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),crypto=require('node:crypto'),cp=require('node:child_process');
const {pathToFileURL}=require('node:url');
const arg=name=>{const i=process.argv.indexOf(name);return i<0?null:process.argv[i+1];},repo=path.resolve(arg('--repo')||path.join(__dirname,'..'));
const sourceFile=path.resolve(arg('--source')||path.join(repo,'scripts/ai-runtime-automation-independent-test.js'));
const output=path.resolve(arg('--output')||fs.mkdtempSync(path.join(require('node:os').tmpdir(),'business-manager-ai-lifecycle-')));fs.mkdirSync(output,{recursive:true});
assert(!fs.existsSync(path.join(output,'result.json')),'Use fresh output');
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),source=fs.readFileSync(sourceFile,'utf8'),helperFile=path.join(repo,'scripts/test-paths.js'),helperSource=fs.readFileSync(helperFile,'utf8');
const helpers=require(helperFile),before={source:sha(sourceFile),helper:sha(helperFile),test:sha(__filename)},cases=[],children=new Set();let ast,rows,harnessError;
const check=async(id,action)=>{try{const details=await action();cases.push({id,passed:true,details});}catch(error){cases.push({id,passed:false,error:error.stack});}};
const extract=(text,name)=>{const match=text.match(new RegExp('^(?:async )?function '+name+'\\([^]*?\\n\\}','m'));assert(match,'Missing actual helper '+name);return match[0];};
const nodes=tree=>{const found=[];function visit(node,parents=[]){if(!node?.type)return;found.push({node,parents});for(const value of Object.values(node)){if(Array.isArray(value)){for(const child of value)if(child?.type)visit(child,[...parents,node]);}else if(value?.type)visit(value,[...parents,node]);}}visit(tree);return found;};
let parse,tryNode,expression,acquire,tail,saveDefinition;
async function nativeApplication(options={}){
 const child=cp.spawn(process.execPath,['-e',"process.stdout.write('ready');process.stdin.resume();process.stdin.once('end',()=>process.exit("+(options.exitCode||0)+"));"],{stdio:['pipe','pipe','ignore'],windowsHide:true});children.add(child);
 await helpers.withTimeout(new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);}),2000);
 let closes=0;const closeError=Object.assign(Error('CONTROL_CLOSE_REJECTED'),{code:'CLOSE_REJECTED'});
 const app={process:()=>options.missingMain?null:child,evaluate:async()=>options.diagnosticPending?await new Promise(()=>{}):({controlled:true}),close:async()=>{closes++;if(options.closeFailure)throw closeError;if(options.closeLive)return;const exited=new Promise(resolve=>child.once('exit',resolve));child.stdin.end();await helpers.withTimeout(exited,2000);}};
 return{app,child,closeError,closes:()=>closes};
}
async function reap(child){if(child.exitCode!==null||child.signalCode!==null){children.delete(child);return;}await helpers.stopTestProcessTree(child);children.delete(child);}
async function runWrapper(id,options={}){
 const directory=path.join(output,id);fs.mkdirSync(directory);const native=await nativeApplication(options),logs=[],saveError=Error('CONTROL_SAVE_REJECTED'),bodyError=Object.assign(Error('CONTROL_BODY_REJECTED'),{code:'BODY_REJECTED'});
 const controlledFs=Object.create(fs);controlledFs.writeFileSync=function(file,...args){if(options.saveFailure&&path.resolve(file)===path.join(directory,'evidence.json'))throw saveError;return fs.writeFileSync(file,...args);};
 const evidence={observations:[],findings:[]},ctx=vm.createContext({assert,fs:controlledFs,path,repository:repo,root:directory,evidencePath:path.join(directory,'evidence.json'),evidence,application:undefined,mainProcess:undefined,primaryError:undefined,primaryFailed:false,
  hashes:()=>before,console:{log:(...args)=>logs.push({kind:'log',text:args.map(String).join(' ')}),error:(...args)=>logs.push({kind:'error',text:args.map(String).join(' ')})},process:{exitCode:0},setTimeout,clearTimeout,
  recordLifecycle: () => {}, withTimeout:(promise,ms)=>helpers.withTimeout(promise,Math.min(ms,80)),finalizeTestResources:helpers.finalizeTestResources,stopTestProcessTree:helpers.stopTestProcessTree});
 vm.runInContext(extract(helperSource,'closeTestApplication'),ctx); // actual source; only control deadlines capped
 ctx.controlledBody=async()=>{ctx.application=native.app;if(acquire)vm.runInContext(acquire,ctx);if(options.bodyFailure||options.diagnosticPending)throw bodyError;if(options.falsyFailure)throw 0;};
 const instrumented=source.slice(expression.start,tryNode.block.start+1)+'\nawait controlledBody();\n'+tail+'\n'+source.slice(tryNode.block.end-1,expression.end);
 vm.runInContext(source.slice(saveDefinition.start,saveDefinition.end)+'\nthis.completion='+instrumented,ctx,{filename:sourceFile});
 let timedOut=false;try{await helpers.withTimeout(ctx.completion,options.diagnosticPending?400:2500);}catch(error){timedOut=true;logs.push({kind:'controller-timeout',text:error.message});}
 const outcome={actualExitCode:ctx.process.exitCode,passMarker:logs.some(x=>x.text==='AI_RUNTIME_AUTOMATION_INDEPENDENT_PASS'),closes:native.closes(),mainAlive:native.child.exitCode===null&&native.child.signalCode===null,mainExitCode:native.child.exitCode,mainSignalCode:native.child.signalCode,timedOut,evidence,logs,sourceSha256:before.source,helperSha256:before.helper};
 fs.writeFileSync(path.join(directory,'outcome.json'),JSON.stringify(outcome,null,2)+'\n',{flag:'wx'});await reap(native.child);return outcome;
}
function rejectOutcome(o){assert.equal(o.actualExitCode,1);assert.equal(o.passMarker,false);assert.equal(o.evidence.passed,false);assert.equal(o.timedOut,false);}
function ownerBindings(text){
 const tree=parse(text,{ecmaVersion:'latest',sourceType:'script'}),n=nodes(tree),calls=n.filter(x=>x.node.type==='CallExpression');
 const expression=tree.body.at(-1).expression;assert.equal(expression.callee.property.name,'catch');
 const rootFn=expression.callee.object.callee;assert.equal(rootFn.type,'ArrowFunctionExpression');
 const outerTry=rootFn.body.body.find(x=>x.type==='TryStatement');assert(outerTry?.handler&&outerTry.finalizer);
 const branches=outerTry.block.body.filter(x=>x.type==='IfStatement'&&x.test.type==='CallExpression'&&x.test.callee.property?.name==='includes'&&x.test.callee.object?.object?.name==='process'&&x.test.callee.object.property?.name==='argv'&&x.test.arguments[0]?.value==='--pagination');
 assert.equal(branches.length,1,'One original direct --pagination branch required');const branch=branches[0].consequent;assert.equal(branch.type,'BlockStatement');
 const nearestFunction=row=>row.parents.filter(x=>['FunctionDeclaration','ArrowFunctionExpression','FunctionExpression'].includes(x.type)).at(-1);
 const directAwait=row=>{assert.equal(nearestFunction(row),rootFn,'Must execute in actual top IIFE');assert.equal(row.parents.at(-1).type,'AwaitExpression');assert.equal(row.parents.at(-2).type,'ExpressionStatement');assert.equal(row.parents.at(-3),branch,'Must execute directly in original --pagination branch');return row.parents.at(-2);};
 const clicks=calls.filter(x=>x.node.callee.type==='MemberExpression'&&x.node.callee.property.name==='click');assert.equal(clicks.length,8);assert(clicks.every(x=>x.node.arguments.length===0),'No forced click');const clickStatements=clicks.map(directAwait);
 const guards=calls.filter(x=>x.node.callee.name==='showPaginationWindow');assert.equal(guards.length,1);const guard=guards[0];assert.equal(nearestFunction(guard),rootFn);assert.equal(guard.parents.at(-1).type,'AwaitExpression');
 const assignment=guard.parents.at(-2);assert.equal(assignment.type,'AssignmentExpression');assert.equal(assignment.left.object?.name,'evidence');assert.equal(assignment.left.property?.name,'paginationWindow');
 const guardStatement=guard.parents.at(-3);assert.equal(guardStatement.type,'ExpressionStatement');assert.equal(guard.parents.at(-4),branch,'Guard must execute directly in original --pagination branch');assert.equal(branch.body[branch.body.indexOf(clickStatements[0])-1],guardStatement);
 const isPageLocator=(call,selector)=>call.callee.object?.type==='CallExpression'&&call.callee.object.callee.object?.name==='page'&&call.callee.object.callee.property?.name==='locator'&&call.callee.object.arguments[0]?.value===selector;
 const details=calls.filter(x=>x.node.callee.property?.name==='innerText'&&isPageLocator(x.node,'#aiDocumentResult'));assert.equal(details.length,1);const detail=details[0];assert.equal(nearestFunction(detail),rootFn);assert.equal(detail.parents.at(-1).type,'AwaitExpression');
 const detailAssert=detail.parents.at(-2);assert.equal(detailAssert.callee.object?.name,'assert');assert.equal(detailAssert.callee.property?.name,'match');assert.equal(detailAssert.arguments[0],detail.parents.at(-1));assert.equal(detail.parents.at(-3).type,'ExpressionStatement');assert.equal(detail.parents.at(-4),branch,'Visible detail assertion must execute directly');const detailStatement=detail.parents.at(-3);
 const scrolls=calls.filter(x=>x.node.callee.property?.name==='scrollIntoViewIfNeeded'&&isPageLocator(x.node,'#aiDocumentResult'));assert.equal(scrolls.length,1);const scrollStatement=directAwait(scrolls[0]);assert.equal(branch.body[branch.body.indexOf(detailStatement)-1],scrollStatement);
 const isAIMount=call=>call.node.callee.property?.name==='mount'&&call.node.callee.object?.object?.name==='window'&&call.node.callee.object.property?.name==='AICenter';
 const evaluations=calls.filter(x=>x.node.callee.object?.name==='page'&&x.node.callee.property?.name==='evaluate'&&x.node.arguments[0]?.type==='ArrowFunctionExpression'&&calls.some(call=>isAIMount(call)&&call.parents.includes(x.node.arguments[0])));assert.equal(evaluations.length,1);const hostStatement=directAwait(evaluations[0]);assert(hostStatement.start<guardStatement.start);
 const finalizers=calls.filter(x=>x.node.callee.name==='finalizeTestResources');assert.equal(finalizers.length,1);const finalizer=finalizers[0];assert.equal(nearestFunction(finalizer),rootFn);assert.equal(finalizer.parents.at(-1).type,'AwaitExpression');assert.equal(finalizer.parents.at(-2).type,'ExpressionStatement');assert.equal(finalizer.parents.at(-3),outerTry.finalizer,'Actual outer finally must await finalizer');
 const lastStage=branch.body.find(x=>x.expression?.callee?.property?.name==='push'&&x.expression.arguments[0]?.type==='ObjectExpression'&&x.expression.arguments[0].properties.some(p=>p.key.name==='stage'&&p.value.value==='actual-renderer-pagination'));assert(lastStage);assert(lastStage.start>detailStatement.start);
 return{branch,guardStatement,hostStatement,detailStatement,lastStage};
}
helpers.withTimeout((async()=>{
 const parserDirectory=path.join(repo,'cloud/site/node_modules/vitest/dist/chunks'),names=fs.readdirSync(parserDirectory).filter(x=>/^acorn\..+\.js$/.test(x));assert.equal(names.length,1);parse=(await import(pathToFileURL(path.join(parserDirectory,names[0])).href)).p;
 ast=parse(source,{ecmaVersion:'latest',sourceType:'script'});rows=nodes(ast);expression=ast.body.at(-1).expression;const fn=expression.callee.object.callee;assert.equal(fn.type,'ArrowFunctionExpression');tryNode=fn.body.body.find(x=>x.type==='TryStatement');assert(tryNode.finalizer&&tryNode.handler);
 tail=tryNode.block.body.slice(-2).map(x=>source.slice(x.start,x.end)).join('\n');saveDefinition=ast.body.find(x=>x.type==='FunctionDeclaration'&&x.id.name==='save');assert(saveDefinition);
 const mainAssignment=tryNode.block.body.find(x=>x.expression?.left?.name==='mainProcess');if(mainAssignment){const i=tryNode.block.body.indexOf(mainAssignment);acquire=source.slice(mainAssignment.start,tryNode.block.body[i+1].end);}
 await check('normal-close-awaits-actual-native-main-exit',async()=>{const o=await runWrapper('normal');assert.equal(o.actualExitCode,0);assert(o.passMarker&&o.evidence.passed);assert.equal(o.closes,1);assert.equal(o.mainAlive,false);assert.equal(o.mainExitCode,0);return o;});
 await check('close-rejection-blocks-pass-and-reaps-main',async()=>{const o=await runWrapper('close-rejected',{closeFailure:true});rejectOutcome(o);assert.equal(o.closes,1);assert.equal(o.mainAlive,false);assert.equal(o.evidence.closeErrors[0].code,'CLOSE_REJECTED');return o;});
 await check('body-error-wins-over-close-error',async()=>{const o=await runWrapper('body-close',{bodyFailure:true,closeFailure:true});rejectOutcome(o);assert.equal(o.evidence.error.code,'BODY_REJECTED');assert.equal(o.evidence.closeErrors[0].code,'CLOSE_REJECTED');assert(o.logs.some(x=>x.kind==='error'&&x.text.includes('CONTROL_BODY_REJECTED')));return o;});
 await check('body-error-wins-over-save-error',async()=>{const o=await runWrapper('body-save',{bodyFailure:true,saveFailure:true});rejectOutcome(o);assert(o.logs.some(x=>x.kind==='error'&&x.text.includes('CONTROL_BODY_REJECTED')));assert.equal(o.closes,1);return o;});
 await check('nonzero-native-main-exit-blocks-pass',async()=>{const o=await runWrapper('nonzero',{exitCode:17});rejectOutcome(o);assert.equal(o.mainExitCode,17);assert.equal(o.evidence.error.code,'TEST_MAIN_EXIT');return o;});
 await check('close-resolve-with-live-main-blocks-pass',async()=>{const o=await runWrapper('live-main',{closeLive:true});rejectOutcome(o);assert.equal(o.mainAlive,false);assert.equal(o.evidence.error.code,'TEST_CLEANUP_TIMEOUT');return o;});
 await check('missing-main-handle-blocks-pass',async()=>{const o=await runWrapper('missing-main',{missingMain:true});rejectOutcome(o);assert.equal(o.closes,1);return o;});
 await check('post-launch-startup-failure-still-closes-main',async()=>{const o=await runWrapper('startup-failed',{bodyFailure:true});rejectOutcome(o);assert.equal(o.closes,1);assert.equal(o.mainExitCode,0);assert.equal(o.evidence.error.code,'BODY_REJECTED');return o;});
 await check('save-error-fails-only-after-main-closed',async()=>{const o=await runWrapper('save-failed',{saveFailure:true});rejectOutcome(o);assert.equal(o.closes,1);assert.equal(o.mainExitCode,0);assert(o.logs.some(x=>x.text.includes('CONTROL_SAVE_REJECTED')));return o;});
 await check('pending-diagnostic-cannot-prevent-close',async()=>{const o=await runWrapper('pending-diagnostic',{diagnosticPending:true});rejectOutcome(o);assert.equal(o.closes,1);assert.equal(o.mainAlive,false);assert.match(o.evidence.workerStatusError,/80ms/);return o;});
 await check('falsy-primary-wins-over-close-error',async()=>{const o=await runWrapper('falsy-close',{falsyFailure:true,closeFailure:true});rejectOutcome(o);assert.equal(o.evidence.error.message,'0');assert(o.logs.some(x=>x.kind==='error'&&x.text==='0'));assert.equal(o.evidence.closeErrors[0].code,'CLOSE_REJECTED');return o;});
 function windowContext(mode){const trace=[],windows=mode==='absent'?[]:[{id:1,visible:false,isDestroyed:()=>false,show(){trace.push('show');if(mode!=='hidden')this.visible=true;},isVisible(){return this.visible;}}];const ctx=vm.createContext({assert});vm.runInContext(extract(source,'showPaginationWindow'),ctx);return{trace,call:()=>ctx.showPaginationWindow({evaluate:async fn=>fn({BrowserWindow:{getAllWindows:()=>windows}})},{bringToFront:async()=>trace.push('front')})};}
 await check('actual-window-show-precedes-page-front',async()=>{const h=windowContext('visible');const result=await h.call();assert.equal(result[0].visible,true);assert.deepEqual(h.trace,['show','front']);});
 await check('window-that-remains-hidden-rejects',async()=>{await assert.rejects(windowContext('hidden').call(),/visible live/);});
 await check('absent-window-list-rejects',async()=>{await assert.rejects(windowContext('absent').call(),/visible live/);});
 await check('actual-pagination-fixture-uses-production-surface',async()=>{
  const evaluations=rows.filter(x=>x.node.type==='CallExpression'&&x.node.callee.object?.name==='page'&&x.node.callee.property?.name==='evaluate');
  const entry=evaluations.find(x=>source.slice(x.node.start,x.node.end).includes("host.id='independent-ai-pagination'"));assert(entry);const callback=entry.node.arguments[0],classList=()=>{const set=new Set();return{add:x=>set.add(x),contains:x=>set.has(x)};};
  const pageRoot={classList:classList()},scroll={hidden:false},wrap={classList:classList(),querySelector:()=>scroll,append(node){this.child=node;}},cleared=Object.fromEntries(['filters','actions','stats'].map(id=>[id,{innerHTML:'previous'}]));let mounted;
  const ctx=vm.createContext({document:{querySelector:selector=>selector==='.table-wrap'?wrap:selector==='.page'?pageRoot:null,getElementById:id=>cleared[id],createElement:()=>({}),body:{append(){throw Error('Body append cannot qualify');}}},window:{desktopAPI:{getSession:async()=>({authenticated:true})},AICenter:{mount:async(node,options)=>{mounted={node,options};}}}});
  await vm.runInContext('('+source.slice(callback.start,callback.end)+')()',ctx);assert.equal(mounted.node,wrap.child);assert.equal(mounted.node.className,'ai-center-mount');assert(wrap.classList.contains('ai-center-table-wrap')&&pageRoot.classList.contains('ai-center-page'));assert.equal(scroll.hidden,true);assert(Object.values(cleared).every(x=>x.innerHTML===''));assert.equal(mounted.options.canRestock,true);
 });
 await check('actual-calls-await-guard-finalizer-and-visible-detail',async()=>{ownerBindings(source);assert.throws(()=>ownerBindings(source.replace('.click();','.click({force:true});')));assert.throws(()=>ownerBindings(source.replace('evidence.paginationWindow = await showPaginationWindow(application, page);','async function unused(){await showPaginationWindow(application,page);}')));});
 await check('inactive-functions-false-blocks-and-comment-text-cannot-certify-pagination',async()=>{
  const binding=ownerBindings(source),wrap=(from,to,opening,closing)=>source.slice(0,from)+opening+source.slice(from,to)+closing+source.slice(to);
  const from=binding.guardStatement.start,to=binding.lastStage.end;
  for(const [name,opening,closing] of [['unused-arrow','const neverExecutedPaginationAssertions=async()=>{','};'],['false-block','if(false){','}'],['comment','/*','*/']])assert.throws(()=>ownerBindings(wrap(from,to,opening,closing)),name+' must reject');
  const literal=source.slice(0,from)+'const unusedPaginationText='+JSON.stringify(source.slice(from,to))+';'+source.slice(to);assert.throws(()=>ownerBindings(literal));
  assert.throws(()=>ownerBindings(wrap(binding.hostStatement.start,binding.hostStatement.end,'const unusedHost=async()=>{','};')));
  assert.throws(()=>ownerBindings(wrap(binding.detailStatement.start,binding.detailStatement.end,'const unusedVisibleDetail=async()=>{','};')));
 });
})(),30000).catch(error=>{harnessError=error.stack;process.exitCode=1;}).finally(async()=>{
 for(const child of children){try{await reap(child);}catch(error){harnessError||=error.stack;process.exitCode=1;}}
 const after={source:sha(sourceFile),helper:sha(helperFile),test:sha(__filename)},sourceFrozen=Object.keys(before).every(x=>before[x]===after[x]),complete=cases.length===17&&!harnessError,passed=cases.filter(x=>x.passed).length,failed=cases.length-passed;if(!complete||!sourceFrozen||failed)process.exitCode=1;
 fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({sourceFile,helperFile,before,after,sourceFrozen,complete,passed,failed,cases,harnessError,qualification:'Actual source try/catch/finally/PASS and save code, with only Electron/business try-body replaced by controlled acquisition seam; native owned Node Main models. Actual shared helpers; control-only deadlines capped at80ms, overall real30s. Window/layout models do not certify GUI. Reviewer authored this focused test.'},null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({passed,failed,complete,sourceFrozen,output}));
});
