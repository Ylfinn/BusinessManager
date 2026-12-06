'use strict';
// Current Store with one declared 250ms observation window; production guard/body remain unchanged.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),assert=require('node:assert/strict'),fixture=require('./store-source-fixture.cjs');
const observed=require('./observed-worker-adapter.cjs'),load=Module._load,storePath=path.join(fixture.repository,'src/store.js'),modules=new Map();let environment;
Module._load=function(name,parent,isMain){let target;try{target=Module._resolveFilename(name,parent,isMain);}catch{return load.call(this,name,parent,isMain);}if(target!==storePath)return load.call(this,name,parent,isMain);
 if(!modules.has(target)){
  const bytes=fs.readFileSync(storePath),source=bytes.toString('utf8'),begin=source.indexOf('async function mutateCustomerFundsInDatabase('),end=source.indexOf('async function mutateOrderPaymentInDatabase(',begin),needle='      if (action === "desktop-customer-funds-opening" && internalOptions.preview !== true) reportProgress({ phase: "before-replace" });';assert(begin>=0&&end>begin);assert.equal(source.slice(begin,end).split(needle).length-1,1);
  const at=source.indexOf(needle,begin),newline=source.includes('\r\n')?'\r\n':'\n',replacement=needle+newline+'      if (action === "desktop-customer-funds-opening" && internalOptions.preview !== true) await __focusedBeforeReplaceWindow();',changed=source.slice(0,at)+replacement+source.slice(at+needle.length),helper='\nasync function __focusedBeforeReplaceWindow(){const settings=JSON.parse(require("node:fs").readFileSync('+JSON.stringify(environment.reviewControlFile)+',"utf8"));if(settings.beforeReplaceDelayMs)await new Promise(resolve=>setTimeout(resolve,settings.beforeReplaceDelayMs));}\n';
  const compiled=new Module(storePath,parent);compiled.filename=storePath;compiled.paths=Module._nodeModulePaths(path.dirname(storePath));compiled._compile(changed+helper,storePath);modules.set(target,compiled);fs.appendFileSync(environment.reviewBackupLog,JSON.stringify({phase:'declared-current-source-window',sourceSha256:fixture.hash(bytes),sourceGuardChanged:false,hook:'250ms after real before-replace progress; no body/guard/value replacement'})+'\n');
 }
 return modules.get(target).exports;
};
module.exports={createStoreWorkerAdapter(options){environment=options.environment;return observed.createStoreWorkerAdapter(options);}};
