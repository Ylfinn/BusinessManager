const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),out=fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'business-manager-audit26-idle-'));
const {CloudDashboardSync,SYNC_MODULES}=require(path.join(root,'src/cloud-dashboard-sync'));
const {localDateStamp}=require(path.join(root,'src/shared/local-time'));
(async()=>{
 const calls=[];
 const sync=new CloudDashboardSync({
 cloudService:{enabled:()=>true,secure:{account:{id:'a'},accessToken:'token'},request:async pathname=>{calls.push(pathname);return{ledgerGeneration:'g',ledgerGenerationReady:true,syncedRevision:7,moneyCapabilities:{amountFormatVersions:[1,2]},salesProjection:{generation:'sp-existing',revision:7,referenceDate:localDateStamp()},snapshots:['dashboardBootstrap',...SYNC_MODULES].map(module=>({module,queryVersion:4,referenceDate:localDateStamp()}))}},dashboardRequest:async pathname=>{calls.push(pathname);return{ok:true}}},
 queryDatabaseBootstrap:async()=>({settings:{amountFormatVersion:2,commissionBusinessTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}}),queryLedgerGeneration:async()=>'g',queryDashboardRevision:async()=>7,
 outboxPending:async()=>[],outboxRecordFailure:async()=>{},createSalesProjection:async()=>{throw new Error('not required for already-current projection')}
 });
 const initial=await sync.flush();
 const result=await sync.flush();const evidence={expected:'Healthy idle V2 sync must keep heartbeat without reporting unsupported cloud; fetched capability [1,2] was established by previous successful calibration',initial,actual:result,calls};
 fs.writeFileSync(path.join(out,'cloud-idle-v2-sync-result.json'),JSON.stringify(evidence,null,2));require('node:assert/strict').equal(initial.state,'idle');require('node:assert/strict').equal(result.state,'idle');require('node:assert/strict').equal(result.lastError,'');console.log('AUDIT26_CLOUD_IDLE_PASS',out);
})().catch(e=>{console.error(e);process.exitCode=1});
