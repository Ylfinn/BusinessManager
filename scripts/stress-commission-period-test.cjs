'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const repository=process.argv.find(x=>x.startsWith('--source-root='))?.slice(14)||path.resolve(__dirname,'..');
const sourceFile=path.join(repository,'scripts/stress-test.js'),source=fs.readFileSync(sourceFile,'utf8');
const start=source.indexOf('    const currentCommissionPeriod = String('),end=source.indexOf('    await mutateDatabaseAction(page, "desktop-order-delete"',start);
assert(start>=0&&end>start,'The actual commission cache sequence must exist');
const code='(async()=>{\n'+source.slice(start,end)+'\nreturn {currentCommissionPeriod};\n})()';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-stress-period-'));
const hash=()=>crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex');
const report={kind:'stress-commission-period-unit',acceptanceEvidence:false,gui:false,database:false,hostClockChanged:false,sourceBefore:hash(),checks:[]};
const payment=(period,extra={})=>({result:{paymentRecord:{commissionPeriod:period,time:period+'-01 00:00:00'},commission:{calculation:{amount:400}},commissionLedgerId:2,...extra}});
async function execute(options){let written=false;const queries=[],logs=[];const firstPeriod=options.first||'2026-11',writePeriod=options.second||firstPeriod,next=require(path.join(repository,'src/shared/customer-commission.js')).nextNaturalMonth(firstPeriod);const initial=new Map([[firstPeriod,400],[next,options.future||0]]);
  const context={page:null,paymentWrite:payment(firstPeriod),nextNaturalMonth:require(path.join(repository,'src/shared/customer-commission.js')).nextNaturalMonth,console:{log(value){logs.push(JSON.parse(value));}},
    mutateDatabaseAction:async(_page,action)=>{if(action==='desktop-order-create')return {result:{orderNo:'MODEL-SO-2',order:{payableAmount:8000}}};assert.equal(action,'order-payment');written=true;return options.badWrite||payment(writePeriod);},
    commissionStatsSnapshot:async(_page,period,paged)=>{let earned=initial.get(period)||0;if(written&&period===writePeriod&&!options.stale)earned+=400;if(written&&period===firstPeriod&&writePeriod!==firstPeriod&&options.corruptOld)earned+=100;if(!written&&period===next&&paged&&options.mismatchFuture)earned+=100;queries.push({period,paged,written});return {source:!written&&period===next&&options.badFutureSource?'json':'sqlite',row:earned?{earnedAmount:earned}:null,elapsed:1,total:earned?1:0};}
  };
  const result=await vm.runInNewContext(code,context,{filename:sourceFile});return {result:JSON.parse(JSON.stringify(result)),queries,logs,firstPeriod,writePeriod,expectedBefore:initial.get(writePeriod)||0};
}
async function succeeds(name,options){try{const r=await execute(options);assert(r.queries.some(q=>q.written&&q.period===r.writePeriod),'The post-write query must use the payment\'s persisted period');const log=r.logs.at(-1);assert.equal(log.after,r.expectedBefore+400);assert.equal(log.before,r.expectedBefore);if(r.firstPeriod!==r.writePeriod)assert(r.queries.some(q=>q.written&&q.period===r.firstPeriod),'Cross-month check must retain the previous period');report.checks.push({name,passed:true,queries:r.queries,expected:{period:r.writePeriod,before:r.expectedBefore,after:r.expectedBefore+400}});}catch(e){report.checks.push({name,passed:false,error:e.message});}}
async function rejects(name,options,pattern){try{await assert.rejects(execute(options),pattern);report.checks.push({name,passed:true});}catch(e){report.checks.push({name,passed:false,error:e.message});}}
(async()=>{
 await succeeds('same-month cache invalidation',{first:'2026-11',second:'2026-11'});
 await succeeds('following month preserves old earnings',{first:'2026-11',second:'2026-12'});
 await succeeds('year boundary uses January',{first:'2026-12',second:'2027-01'});
 await succeeds('following month already has earnings',{first:'2026-11',second:'2026-12',future:200});
 await rejects('stale current-period cache',{first:'2026-11',second:'2026-11',stale:true},/remained stale/);
 await rejects('actual increment differs from recorded commission',{first:'2026-11',second:'2026-11',badWrite:payment('2026-11',{commission:{calculation:{amount:399}}})},/remained stale/);
 await rejects('stale following-period cache',{first:'2026-11',second:'2026-12',stale:true},/remained stale/);
 await rejects('old-period corruption is rejected',{first:'2026-11',second:'2026-12',corruptOld:true},/previous commission period changed/i);
 await rejects('future hot cache differs from cold',{first:'2026-11',second:'2026-12',mismatchFuture:true},/next-period cache baseline/i);
 await rejects('future baseline must be SQLite',{first:'2026-11',second:'2026-12',badFutureSource:true},/next-period cache baseline/i);
 await rejects('missing persisted write period',{first:'2026-11',second:'2026-11',badWrite:payment('invalid')},/cache write did not create a valid commission/i);
 await rejects('missing write ledger event',{first:'2026-11',second:'2026-11',badWrite:payment('2026-11',{commissionLedgerId:0})},/cache write did not create a valid commission/i);
 report.sourceAfter=hash();report.passed=report.sourceBefore===report.sourceAfter&&report.checks.every(x=>x.passed);fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:report.passed,checks:report.checks.length,failures:report.checks.filter(x=>!x.passed),result:path.join(root,'result.json'),acceptanceEvidence:false}));if(!report.passed)process.exitCode=1;
})().catch(e=>{console.error(e.stack);process.exitCode=1});
