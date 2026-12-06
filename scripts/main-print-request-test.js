'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../src/main.js'),'utf8');
const start=source.indexOf('function validatePrintRequest('),end=source.indexOf('\nfunction removePrintPreview',start);assert(start>=0&&end>start);
const papers={a4:{widthMm:210,heightMm:297},a5:{widthMm:148,heightMm:210}};
const validate=vm.runInNewContext(source.slice(start,end)+'\nvalidatePrintRequest;',{PRINT_PAPERS:papers,authError:(code,message)=>Object.assign(new Error(message),{code})});
for(const key of Object.keys(papers)){const value=validate({html:'<p>synthetic</p>',paper:{id:key}});assert.equal(value.paper,papers[key]);}
for(const id of ['constructor','prototype','__proto__','toString','hasOwnProperty','missing'])assert.throws(()=>validate({html:'<p>synthetic</p>',paper:{id}}),{code:'PRINT_PAPER_INVALID'});
assert.throws(()=>validate({html:'',paper:{id:'a4'}}),{code:'PRINT_CONTENT_INVALID'});
console.log('MAIN_PRINT_REQUEST_PASS');
