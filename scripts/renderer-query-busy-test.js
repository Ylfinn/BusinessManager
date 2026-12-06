'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/renderer/app.js'),'utf8');
const start=source.indexOf('async function renderTableAndStats('),end=source.indexOf('\nfunction render(options',start);
const defer=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
const attributes=new Map(),classes=new Set(),rendered=[],errors=[],requests=[];
const classList={add:value=>classes.add(value),remove:value=>classes.delete(value),contains:value=>classes.has(value)};
const box={applicationRenderSequence:1,tableRenderSequence:0,dom:{page:{classList,setAttribute:(key,value)=>attributes.set(key,value),removeAttribute:key=>attributes.delete(key)},tableWrap:{classList:{remove(){}}}},
 currentModule:()=>({id:'orderMoney'}),renderTaskIsCurrent:(token,id)=>token===1&&id==='orderMoney',leaveAiCenterSurface(){},dbPagedTableEnabled:()=>true,dbStatsTableEnabled:()=>false,
 queryDbPagedRows:()=>requests.shift().promise,renderStats(){},renderTable:(_mod,rows)=>rendered.push(rows),renderTablePagination(){},highlightPendingMobileOrder(){},
 scheduleRowActionRailSync:async()=>{},console:{warn(){}},renderDatabaseQueryFailure:(_mod,error)=>errors.push(error.message)};
vm.createContext(box);vm.runInContext(source.slice(start,end),box);
(async()=>{
 const first=defer(),second=defer();requests.push(first,second);
 const old=box.renderTableAndStats(),latest=box.renderTableAndStats();assert.equal(attributes.get('aria-busy'),'true');
 first.resolve({rows:['old']});await old;assert.deepEqual(rendered,[],'A late old response must not replace the current query');assert.equal(attributes.get('aria-busy'),'true');
 second.resolve({rows:['new']});await latest;assert.deepEqual(rendered,[['new']]);assert(!attributes.has('aria-busy'));assert(!classes.has('database-query-pending'));
 const failure=defer();requests.push(failure);const failed=box.renderTableAndStats();failure.reject(new Error('Expected query failure'));await failed;
 assert.deepEqual(errors,['Expected query failure']);assert(!attributes.has('aria-busy'));console.log('RENDERER_QUERY_BUSY_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
