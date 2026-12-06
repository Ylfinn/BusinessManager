// Real V2 stress acceptance with explicitly isolated historical fixture preparation.
// Run from scripts/, or set BUSINESS_MANAGER_REPOSITORY when kept in TEMP.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),Module=require('node:module'),crypto=require('node:crypto');
const repo=path.resolve(process.env.BUSINESS_MANAGER_REPOSITORY || path.join(__dirname,'..'));
const value=(name,fallback)=>process.argv.find(arg=>arg.startsWith(name+'='))?.slice(name.length+1) || fallback;
const engine=value('--engine','native'),debug=process.argv.includes('--debug'),skipUi=process.argv.includes('--skip-ui');
const count=Number(value('--orders','100000'));
const pricing=process.argv.includes('--pricing');
assert(['native','sqljs'].includes(engine));assert(Number.isSafeInteger(count)&&count>=8&&count<=250000);
assert(debug || count>=100000,'Small runs require --debug and are not 100000-order acceptance.');
assert(!skipUi || debug,'Full acceptance must exercise the real IPC and renderer.');
assert(!process.argv.some(arg=>arg.startsWith('--watchdog-')) || debug,'Watchdog probes require --debug and cannot count as stress acceptance.');
// The supervisor has its own event loop. A timer inside a worker blocked in
// native SQLite, or a Promise.race followed by app.close(), cannot stop it.
if (!process.argv.includes('--stress-worker')) {
  const { spawn } = require('node:child_process');
  const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-v2-stress-watchdog-'));
  const evidencePath = path.join(evidenceRoot, 'watchdog.json');
  const log = fs.createWriteStream(path.join(evidenceRoot, 'worker.log'), { flags: 'wx' });
  const workerEnv = { ...process.env };
  if (engine === 'native') workerEnv.ELECTRON_RUN_AS_NODE = '1'; else delete workerEnv.ELECTRON_RUN_AS_NODE;
  const executable = engine === 'native' ? require(repo + '/vendor/test-runner/node_modules/electron') : process.execPath;
  const worker = spawn(executable, [__filename, '--stress-worker', ...process.argv.slice(2)], {
    env: workerEnv, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  const stages = new Map();
  const evidence = { version: 1, status: 'running', workerPid: worker.pid, engine, requestedOrders: count,
    startedAt: new Date().toISOString(), scriptHash: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
    command: [executable, __filename, '--stress-worker', ...process.argv.slice(2)], events: [] };
  let watchdogTimer, killTimer, stopping = false, finished = false, completed = false, workerExited = false;
  const failedStages = [];
  let idleStarted = performance.now();
  const save = () => {
    const temporary = evidencePath + '.writing';
    fs.writeFileSync(temporary, JSON.stringify(evidence, null, 2)); fs.renameSync(temporary, evidencePath);
  };
  const event = value => { evidence.events.push({ at: new Date().toISOString(), ...value }); save(); };
  const finish = (code, signal) => {
    if (finished) return; finished = true; clearTimeout(watchdogTimer); clearTimeout(killTimer);
    evidence.workerExitCode = code; evidence.workerSignal = signal;
    evidence.finishedAt = new Date().toISOString();
    const complete = code === 0 && completed && stages.size === 0 && failedStages.length === 0;
    if (!stopping) evidence.status = complete ? 'completed' : code !== 0 ? 'worker-failed' : 'worker-incomplete';
    evidence.incompleteStages = [...stages.values()].map(({ id, name, limit }) => ({ id, name, limit }));
    evidence.failedStages = failedStages;
    save(); log.end();
    process.exitCode = stopping || !complete ? 1 : 0;
    console.log('Watchdog evidence: ' + evidencePath);
  };
  const stopOwnedTree = reason => {
    if (finished || stopping) return; stopping = true; clearTimeout(watchdogTimer);
    evidence.status = 'timed-out'; evidence.timeout = reason;
    event({ type: 'deadline-expired', reason, activeStages: [...stages.values()].map(s => ({ id: s.id, name: s.name, limit: s.limit, elapsedMs: Math.round(performance.now() - s.started) })) });
    // The PID comes only from our ChildProcess handle, never from worker data
    // or a search by application name. /T includes this worker's Electron tree.
    if (!workerExited && Number.isSafeInteger(worker.pid) && worker.pid > 0 && worker.exitCode === null && worker.signalCode === null) {
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(worker.pid), '/T', '/F'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        killer.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-8000); });
        killer.stderr.on('data', chunk => { output = (output + chunk.toString()).slice(-8000); });
        killer.on('error', error => event({ type: 'tree-termination-error', message: error.message }));
        killer.on('exit', code => event({ type: 'tree-termination-result', code, output }));
      } else {
        try { process.kill(-worker.pid, 'SIGKILL'); event({ type: 'owned-process-group-terminated' }); }
        catch (error) { event({ type: 'tree-termination-error', message: error.message }); }
      }
    }
    killTimer = setTimeout(() => {
      if (finished) return;
      evidence.status = 'timeout-termination-unconfirmed';
      event({ type: 'termination-not-confirmed', workerPid: worker.pid });
      // Never broaden cleanup to unrelated processes. Preserve the exact PID
      // and data root for an operator if the OS refuses termination.
      worker.stdout.destroy(); worker.stderr.destroy(); if (worker.connected) worker.disconnect(); worker.unref();
      finish(null, 'termination-unconfirmed');
    }, 10000);
  };
  const arm = () => {
    clearTimeout(watchdogTimer); if (finished || stopping) return;
    const now = performance.now();
    const candidates = [...stages.values()].map(s => ({ deadline: s.started + s.limit, id: s.id, name: s.name, limit: s.limit }));
    if (!candidates.length) candidates.push({ deadline: idleStarted + 60000, id: null, name: 'worker startup/between timed stages', limit: 60000 });
    candidates.sort((a, b) => a.deadline - b.deadline); const next = candidates[0];
    watchdogTimer = setTimeout(() => {
      if (performance.now() < next.deadline) { arm(); return; }
      stopOwnedTree({ id: next.id, name: next.name, limit: next.limit });
    }, Math.max(1, Math.ceil(next.deadline - now)));
  };
  worker.stdout.on('data', chunk => { log.write(chunk); process.stdout.write(chunk); });
  worker.stderr.on('data', chunk => { log.write(chunk); process.stderr.write(chunk); });
  worker.on('message', message => {
    if (finished || stopping || !message || typeof message !== 'object') return;
    if (message.type === 'stress-ready') { evidence.dataRoot = message.dataRoot; evidence.workerEvidenceRoot = message.root; event(message); }
    if (message.type === 'stress-stage-start') {
      if (!Number.isSafeInteger(message.id) || typeof message.name !== 'string' || !Number.isFinite(message.limit) || message.limit < 1 || message.limit > 600000 || stages.has(message.id)) {
        stopOwnedTree({ name: 'invalid stage protocol', limit: 0 }); return;
      }
      stages.set(message.id, { id: message.id, name: message.name, limit: message.limit, started: performance.now() }); event(message); arm();
      // The worker awaits this ACK before executing possible synchronous C++.
      if (worker.connected) worker.send({ type: 'stress-stage-ack', id: message.id }, () => {});
    } else if (message.type === 'stress-stage-end') {
      if (!stages.has(message.id)) { stopOwnedTree({ name: 'unmatched stage completion', limit: 0 }); return; }
      if (message.success !== true) failedStages.push({ id: message.id, name: message.name });
      stages.delete(message.id); idleStarted = performance.now(); event(message); arm();
    } else if (message.type === 'stress-complete') {
      completed = message.passed === true;
      event(message);
    }
  });
  worker.on('error', error => { evidence.spawnError = error.message; event({ type: 'worker-error', message: error.message }); finish(1, null); });
  worker.on('exit', (code, signal) => { workerExited = true; event({ type: 'worker-exit-observed', code, signal }); });
  worker.on('close', finish);
  save(); arm();
  return;
}

const sendSupervisor = message => new Promise((resolve, reject) => {
  if (!process.send || !process.connected) { reject(new Error('Stress worker lost its supervisor channel')); return; }
  process.send(message, error => error ? reject(error) : resolve());
});
const stageAcks = new Map();
process.on('message', message => {
  if (message?.type !== 'stress-stage-ack') return;
  const callback = stageAcks.get(message.id); if (callback) { stageAcks.delete(message.id); callback(); }
});
let timedSequence = 0;
const beginStage = (id, name, limit) => new Promise((resolve, reject) => {
  stageAcks.set(id, resolve);
  sendSupervisor({ type: 'stress-stage-start', id, name, limit }).catch(error => { stageAcks.delete(id); reject(error); });
});
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-v2-order-stress-')),dataRoot=path.join(root,'data');
for(const dir of ['data','temp','roaming','local','chrome'])fs.mkdirSync(path.join(root,dir));
Object.assign(process.env,{BUSINESS_MANAGER_USER_DATA:dataRoot,BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:engine==='native'?'0':'1',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',APPDATA:path.join(root,'roaming'),LOCALAPPDATA:path.join(root,'local')});
const oldLoad=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{getPath:key=>key==='appData'?path.join(root,'roaming'):dataRoot,isPackaged:false}}:oldLoad.call(this,name,...args);};
const store=require(repo+'/src/store');const actor={actor:'stress-admin',actorUsername:'stress-admin',actorId:1};
const report={engine,requestedOrders:count,pricingVersion:pricing?2:1,debug,acceptanceEligible:!debug&&!skipUi&&count>=100000,root,timings:[],checks:[],fixtureOnly:'The bulk SQL clone of real V2 templates is fixture construction; it is not claimed to be 100000 individual IPC submissions.',seedNoPolicy:'Synthetic V2-STRESS-* references do not occupy production business-number counters. Subsequent business actions use the ordinary number service.'};
const hashFiles=['src/store.js','src/shared/money.js','src/shared/mobile-order.js','src/store/money-projection.js','src/store/money-reporting.js','src/main.js','src/renderer/app.js','src/renderer/money-api.js','src/shared/customer-commission.js','src/shared/commission-allocation.js','src/shared/commission-return.js','src/store/customer-commission.js','src/store/money-format.js','src/store/new-money-ledger.js','database/schema.sql','scripts/fix23-electron-entry.cjs'];
const sourceHashes=()=>({...Object.fromEntries(hashFiles.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(repo,file))).digest('hex')])),testScript:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex')});
hashFiles.push('src/shared/order-pricing.js','src/store/order-pricing.js','src/store/priced-return-entitlement.js','src/renderer/order-pricing.js','database/schema-v2.sql');
hashFiles.push('src/store/business-currency-lock.js','scripts/fixtures/scale-native-ledger.cjs');
report.sourceHashesBefore=sourceHashes();report.scriptHash=crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
let SQL,desktop,page;
const timed=async(name,fn,limit=30000)=>{const id=++timedSequence;await beginStage(id,name,limit);const start=performance.now();let success=false;try{const result=await fn();const elapsedMs=Math.round(performance.now()-start);report.timings.push({name,elapsedMs,limit});console.log(JSON.stringify({stage:name,elapsedMs}));assert(elapsedMs<=limit,`${name} exceeded ${limit} ms`);success=true;return result;}finally{await sendSupervisor({type:'stress-stage-end',id,name,success,elapsedMs:Math.round(performance.now()-start)});}};
async function openDb(writable=false){
 if(engine==='native'){const db=new(require(repo+'/vendor/native-sqlite/node_modules/better-sqlite3'))(store.getSqliteStorePath(),{readonly:!writable});db.pragma('foreign_keys=ON');return{raw:db,all:(sql,p=[])=>db.prepare(sql).all(...p),run:(sql,p=[])=>p.length?db.prepare(sql).run(...p):db.exec(sql),insert:(table,keys)=>{const s=db.prepare(`INSERT INTO "${table}"(${keys.map(k=>'"'+k+'"').join(',')}) VALUES(${keys.map(()=>'?').join(',')})`);return row=>s.run(...keys.map(k=>row[k]??null));},close:()=>db.close()};}
 SQL ||= await require(repo+'/vendor/sqljs/node_modules/sql.js')();const db=new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));db.run('PRAGMA foreign_keys=ON');const statements=[];return{raw:db,all(sql,p=[]){const s=db.prepare(sql);try{s.bind(p);const rows=[];while(s.step())rows.push(s.getAsObject());return rows;}finally{s.free();}},run:(sql,p=[])=>db.run(sql,p),insert(table,keys){const s=db.prepare(`INSERT INTO "${table}"(${keys.map(k=>'"'+k+'"').join(',')}) VALUES(${keys.map(()=>'?').join(',')})`);statements.push(s);return row=>{s.run(keys.map(k=>row[k]??null));};},close(){for(const s of statements)s.free();if(writable)fs.writeFileSync(store.getSqliteStorePath(),Buffer.from(db.export()));db.close();}};
}
async function inspect(fn){const db=await openDb();try{return fn(db);}finally{db.close();}}
function assertV2(db){const scalar=(_db,sql,p={},fallback)=>{const q=db.raw.prepare(sql);try{if(engine==='native'){const obj=Object.fromEntries(Object.entries(p).map(([k,v])=>[k.replace(/^[$:@]/,''),v]));return Object.values(q.get(obj)||{})[0]??fallback;}q.bind(p);return q.step()?Object.values(q.getAsObject())[0]:fallback;}finally{if(engine!=='native')q.free();}};const format=require(repo+'/src/store/money-format').assertRuntimeMoneyFormat(db.raw,scalar,{dbPath:store.getSqliteStorePath()});assert.equal(format.amountFormatVersion,2);assert.equal(format.integrationOnly,false);assert.equal(format.schemaVersion,19);assert.equal(db.all("SELECT type FROM sqlite_master WHERE name='schema_migrations'")[0].type,'view');assert.equal(db.all('SELECT stage FROM money_migration_control')[0].stage,'active');return format;}
const act=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
async function historicalCurrency(config,currency){
 try{await act('desktop-system-record-save',{...config,entity:'configs',value:currency});}
 catch(error){
  if(error.code!=='BUSINESS_CURRENCY_LOCKED')throw error;
  // The ordinary writer must refuse. Prepare former-policy history only in
  // this closed, isolated fixture; no production runtime flag is enabled.
  await store.closeStoreWorkerConnections();
  require(repo+'/scripts/fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(store.getSqliteStorePath(),currency);
  const reloaded=await store.loadState();
  assert.equal(reloaded.configs.find(c=>c.code==='currency_code').value,currency);
  assert.equal(reloaded.settings.businessCurrencyLocked,true);
  (report.historicalCurrencyPreparations ||= []).push({currency,ordinaryActionRejected:error.code});
 }
}
const expected={NGN:{count:0,financialCount:0,quantity:0,financialQuantity:0,principal:0n,financialPrincipal:0n,cash:0n,arrears:0n,financialArrears:0n},USD:{count:0,financialCount:0,quantity:0,financialQuantity:0,principal:0n,financialPrincipal:0n,cash:0n,arrears:0n,financialArrears:0n}};
const unit={NGN:100000,USD:1234},customers=[],goods={},templates=[];
function addExpected(currency,mode){const e=expected[currency],amount=BigInt(unit[currency])*2n,paid=mode===2?BigInt(unit[currency]):mode===3?amount:0n;e.count++;e.quantity+=2;e.principal+=amount;e.cash+=paid;e.arrears+=amount-paid;if(mode!==0){e.financialCount++;e.financialQuantity+=2;e.financialPrincipal+=amount;e.financialArrears+=amount-paid;}}
async function initialize(){
 const state=await store.loadState();assert.equal(store.databaseEngineStatus().active,engine,'store must not silently fall back to another SQLite engine');assert.equal(state.settings.amountFormatVersion,2);assert.equal(state.orders.length,0);
 const password=require(repo+'/src/shared/mobile-order').hashPassword;const admin={...state.users[0],username:'stress-admin',password:password('V2StressAdmin123!'),mustChangePassword:false};actor.actorId=admin.id;
 await store.setupInitialAdminSecurityInDatabase({user:admin,settings:{...state.settings,initialAdminSetupRequired:false},securityQuestion:'Isolated stress fixture?',securityAnswerHash:password('temporary'),recoveryCodeHash:password('temporary-recovery'),audit:{actor:'stress-admin',action:'initial-admin-setup',entityType:'users',entityId:admin.id,summary:'Isolated stress setup'}});
 await act('desktop-onboarding-start',{mode:'new'});
 const config=state.configs.find(c=>c.code==='company_name');await act('desktop-system-record-save',{...config,entity:'configs',value:'V2 Stress Isolated Company'});
 await act('desktop-onboarding-progress',{stepId:'company',status:'completed'});await act('desktop-onboarding-complete',{teachingSkipped:true});
 for(let i=0;i<4;i++)await act('desktop-sales-rep-save',{name:`V2 Stress Rep ${i}`,baseSalary:'0',commissionRate:0});
 for(let i=0;i<40;i++){const r=await act('desktop-customer-save',{name:`V2 Stress Customer ${String(i).padStart(3,'0')}`,salesRep:`V2 Stress Rep ${i%4}`,returnBalance:'0',commissionBalance:'0'});customers.push(r.row);}
 const currencyConfig=state.configs.find(c=>c.code==='currency_code');
 for(const currency of ['NGN','USD']){await historicalCurrency(currencyConfig,currency);const d=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',...actor});await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:d.versionId,confirmed:true,...actor});const category=await act('desktop-goods-category-save',{name:'V2 Stress '+currency});const g=await act('desktop-goods-save',{categoryId:category.id,name:'Fixture '+currency,size:'8',color:'NATURE',originalPrice:currency==='NGN'?(pricing?'1100':'1000'):(pricing?'13.34':'12.34'),stock:10000000,customerCommissionRate:0});goods[currency]=g.row;}
 for(let mode=0;mode<4;mode++)for(const currency of ['NGN','USD']){await historicalCurrency(currencyConfig,currency);const input={customer:customers[0].name,items:[{goodsId:goods[currency].id,quantity:2}],...actor};if(pricing){input.pricing={order:{kind:'amount',value:currency==='NGN'?'200':'2.00'}};const preview=(await store.queryDatabaseDetail({module:'orderPricingPreview',...input})).row;Object.assign(input,{reason:'Isolated pricing stress template',operationId:'stress-pricing-'+currency+'-'+mode,previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision});}const created=await store.mutateDesktopOrderCreateInDatabase(input);const o=created.order;if(mode)await store.mutateOrderPaymentInDatabase({orderNo:o.orderNo,cashAmount:mode===1?'0':currency==='NGN'?(mode===2?'1000':'2000'):(mode===2?'12.34':'24.68'),collection:true,...actor});templates.push({currency,mode,id:o.id,orderNo:o.orderNo});}
 await historicalCurrency(currencyConfig,'NGN');
 assert(report.historicalCurrencyPreparations?.length>0,'Mixed history must verify the ordinary currency lock');
 await inspect(db=>assertV2(db));report.checks.push('official fresh V2 runtime, sealed schema and active control; former-policy mixed history prepared only in a closed isolated fixture after ordinary currency refusal');
}
async function seed(){
 const db=await openDb(true);const tables=['sales_order','sales_order_item','order_payment','order_payment_item_allocation','order_payment_tender','customer_commission_ledger','stock_history',...(pricing?['order_pricing_operation','order_pricing_history']:[])];
 try{assertV2(db);assert.throws(()=>db.run('INSERT INTO schema_migrations(version) VALUES(17)'),/view|read.only/i);const source=Object.fromEntries(tables.map(t=>[t,db.all(`SELECT * FROM ${t} ORDER BY rowid`)]));const next=Object.fromEntries(tables.map(t=>[t,Math.max(0,...source[t].map(r=>r.id || 0))]));const inserts=Object.fromEntries(tables.filter(t=>source[t].length).map(t=>[t,db.insert(t,Object.keys(source[t][0]))]));const stocks=new Map(db.all('SELECT id,stock FROM goods').map(r=>[r.id,r.stock]));
 const collections=t=>({items:'sales_order_item',paymentRecords:'order_payment',allocations:'order_payment_item_allocation',paymentTenders:'order_payment_tender'})[t];
 db.run('BEGIN IMMEDIATE');for(let index=0;index<count;index++){const template=templates[index%8];addExpected(template.currency,template.mode);if(index<8)continue;
   const original=source.sales_order.find(o=>o.id===template.id),customer=customers[index%customers.length],orderId=++next.sales_order,orderNo='V2-STRESS-'+String(index+1).padStart(6,'0');
   const selected={sales_order:[original],sales_order_item:source.sales_order_item.filter(r=>r.order_id===original.id),order_payment:source.order_payment.filter(r=>r.order_id===original.id),order_payment_item_allocation:source.order_payment_item_allocation.filter(r=>r.order_id===original.id),order_payment_tender:source.order_payment_tender.filter(r=>r.order_id===original.id),customer_commission_ledger:source.customer_commission_ledger.filter(r=>r.order_id===original.id),stock_history:source.stock_history.filter(r=>r.source_no===original.order_no),...(pricing?{order_pricing_operation:source.order_pricing_operation.filter(r=>r.order_id===original.id),order_pricing_history:source.order_pricing_history.filter(r=>r.order_id===original.id)}:{})};
   const ids={sales_order:new Map([[original.id,orderId]])};for(const table of tables.slice(1))ids[table]=new Map(selected[table].map(row=>[row.id,++next[table]]));
   const replace=(value,table,root=false)=>{if(Array.isArray(value))return value.map(v=>replace(v,table,true));if(!value||typeof value!=='object'){if(typeof value==='string'){if(value===original.customer)return customer.name;if(value===original.customer_key)return customer.name.toLowerCase();if(value===original.sales_rep)return customer.salesRep;if(value===original.sales_rep_key)return customer.salesRep.toLowerCase();return value.split(original.order_no).join(orderNo);}return value;}const r={};for(const[k,v]of Object.entries(value)){if(k==='id'&&root&&ids[table]?.has(v))r[k]=ids[table].get(v);else if(['order_id','orderId'].includes(k)||(k==='parentId'&&table==='sales_order_item'))r[k]=orderId;else if(['payment_id','paymentId'].includes(k))r[k]=ids.order_payment.get(v)??v;else if(['customer_id','customerId','commissionCustomerId'].includes(k))r[k]=customer.id;else if(k==='operation_id'&&pricing&&table.startsWith('order_pricing_'))r[k]=String(v)+':'+orderNo;else if(['before_json','after_json'].includes(k)&&typeof v==='string'&&table==='order_pricing_history')r[k]=JSON.stringify(replace(JSON.parse(v),'sales_order',true));else if(k.endsWith('_json')&&typeof v==='string'){try{r[k]=JSON.stringify(replace(JSON.parse(v),table,k==='payload_json'));}catch{r[k]=v;}}else r[k]=replace(v,collections(k)||table,false);}return r;};
   for(const table of tables){for(const originalRow of selected[table]){const row=replace(originalRow,table,true);if(table==='stock_history'){const before=stocks.get(row.goods_id);row.before_stock=before;row.after_stock=before+row.change_qty;stocks.set(row.goods_id,row.after_stock);const data=JSON.parse(row.payload_json);Object.assign(data,{beforeStock:row.before_stock,afterStock:row.after_stock});row.payload_json=JSON.stringify(data);}inserts[table](row);}}
   if(index%10000===0)console.log(JSON.stringify({stage:'fixture-seed',orders:index}));
 }
 for(const[id,stock]of stocks)db.run("UPDATE goods SET stock=?,payload_json=json_set(payload_json,'$.stock',?) WHERE id=?",[stock,stock,id]);
 db.run("UPDATE app_meta SET value='1' WHERE key='app_state_snapshot_dirty'");db.run("UPDATE dashboard_revision SET revision=revision+1 WHERE id=1");assert.deepEqual(db.all('PRAGMA foreign_key_check'),[]);db.run('COMMIT');report.seedRows=Object.fromEntries(tables.map(t=>[t,db.all(`SELECT COUNT(*) AS n FROM ${t}`)[0].n]));
 }catch(e){try{db.run('ROLLBACK');}catch{}throw e;}finally{db.close();}
 await store.rebuildDatabaseSummaries();
 if(debug){const backup=await store.queryBusinessBackupSnapshot();assert.equal(backup.schemaVersion,10);await store.queryBusinessBackupInfo(backup.snapshot);report.checks.push('debug fixture complete backup integrity verified');}
}
async function verifyBaseline(){
 const rows=await inspect(db=>{assertV2(db);assert.equal(db.all('SELECT COUNT(*) AS n FROM sales_order')[0].n,count);if(pricing){assert.equal(db.all('SELECT COUNT(*) AS n FROM sales_order WHERE pricing_version=2')[0].n,count);assert.equal(db.all('SELECT COUNT(*) AS n FROM order_pricing_history')[0].n,count);}assert.equal(db.all("SELECT COUNT(*) AS n FROM sales_order WHERE amount_format_version<>2 OR typeof(order_amount)<>'integer' OR json_extract(payload_json,'$.orderAmount')<>order_amount")[0].n,0);assert.equal(db.all("SELECT COUNT(*) AS n FROM sales_order_item WHERE amount_format_version<>2 OR typeof(unit_price)<>'integer' OR (pricing_version=1 AND amount<>unit_price*quantity) OR (pricing_version=2 AND (line_price_amount<>unit_price*quantity OR amount<>line_price_amount-order_discount_allocated))")[0].n,0);return db.all(`SELECT money_currency_code AS currency,COUNT(*) AS count,SUM(quantity) AS quantity,SUM(order_amount) AS principal,SUM(paid_amount) AS cash,SUM(arrears_amount) AS arrears,SUM(financial_effective) AS financialCount,SUM(CASE WHEN financial_effective=1 THEN order_amount ELSE 0 END) AS financialPrincipal,SUM(CASE WHEN financial_effective=1 THEN arrears_amount ELSE 0 END) AS financialArrears FROM sales_order GROUP BY money_currency_code`);});
 for(const r of rows){const e=expected[r.currency];for(const field of ['count','quantity','financialCount'])assert.equal(r[field],e[field],r.currency+'.'+field);for(const field of ['principal','cash','arrears','financialPrincipal','financialArrears'])assert.equal(BigInt(r[field]),e[field],r.currency+'.'+field);}
 const pending=Object.values(expected).reduce((s,e)=>s+e.count-e.financialCount,0),financial=count-pending;
 for(const[module,total]of [['orderMoney',pending],['orderManage',financial]]){const first=await timed('list '+module,()=>store.queryDatabaseList({module,page:1,pageSize:30}),10000);assert.equal(first.source,'sqlite');assert.equal(first.engine,engine);assert.equal(first.total,total);assert.equal(first.rows.length,Math.min(total,30));const last=await timed('last page '+module,()=>store.queryDatabaseList({module,page:first.pageCount,pageSize:30}),10000);assert.equal(last.total,total);assert.equal(last.page,first.pageCount);if(first.pageCount>1)assert(!last.rows.some(r=>first.rows.some(a=>a.orderNo===r.orderNo)));}
 const stats=await timed('stats dailySales',()=>store.queryDatabaseStats({module:'dailySales',page:1,pageSize:100}),15000);assert.equal(stats.amountFormatVersion,2);assert.equal(stats.source,'sqlite');assert.equal(stats.engine,engine);for(const row of stats.summary.byCurrency){const e=expected[row.currencyCode];assert.equal(row.orderCount,e.financialCount);assert.equal(BigInt(row.orderAmount),e.financialPrincipal);assert.equal(BigInt(row.paidAmount),e.cash);assert.equal(BigInt(row.arrearsAmount),e.financialArrears);}
 await inspect(db=>{for(const code of ['NGN','USD'])assert.equal(db.all('SELECT stock FROM goods WHERE id=?',[goods[code].id])[0].stock,10000000-expected[code].quantity);});
 report.expected=Object.fromEntries(Object.entries(expected).map(([c,v])=>[c,Object.fromEntries(Object.entries(v).map(([k,x])=>[k,typeof x==='bigint'?x.toString():x]))]));report.checks.push('independent BigInt formula matches raw SQL minor units/counts/cash/arrears/stock and real paged queries/statistics');
}
async function launchUi(){
 const config=path.join(root,'release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:'',dashboardEnabled:false},updates:{enabled:false}}));const {_electron}=require(repo+'/vendor/test-runner/node_modules/playwright');const env={...process.env,FRONTEND_AUDIT_SNAPSHOT:repo,FRONTEND_AUDIT_RUN_ROOT:root,BUSINESS_MANAGER_USER_DATA:dataRoot,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_RELEASE_CONFIG:config};delete env.ELECTRON_RUN_AS_NODE;
 // Cold startup includes the real daily backup of the complete database.
 // Measure it separately from the unchanged page/query/write latency budgets.
 const coldStarted=performance.now();
 await timed('cold desktop startup, automatic backup and authenticated bootstrap',async()=>{
   desktop=await _electron.launch({executablePath:require(repo+'/vendor/test-runner/node_modules/electron'),cwd:repo,args:['--disable-gpu',repo+'/scripts/fix23-electron-entry.cjs'],env,timeout:120000});
   page=await desktop.firstWindow({timeout:Math.max(1,120000-(performance.now()-coldStarted))});
   report.coldWindowMs=Math.round(performance.now()-coldStarted);
   page.setDefaultTimeout(30000);report.pageErrors=[];page.on('pageerror',e=>report.pageErrors.push(e.message));
   const loginStarted=performance.now();
   await page.locator('#loginUsername').fill('stress-admin');await page.locator('#loginPassword').fill('V2StressAdmin123!');await page.locator('#loginForm button[type=submit]').click();
   await page.locator('#loginOverlay').waitFor({state:'detached',timeout:Math.max(1,120000-(performance.now()-coldStarted))});
   report.loginInitializationMs=Math.round(performance.now()-loginStarted);
 },120000);
 report.coldStartupMs=Math.round(performance.now()-coldStarted);
 const boot=await timed('real IPC bootstrap',()=>page.evaluate(()=>nativeDesktopAPI.bootstrapDatabase()),20000);assert.equal(boot.amountFormatVersion,2);assert.equal(boot.counts.orders,count);assert(!boot.orders?.length,'bootstrap must not send all orders to renderer');
 // setActive already calls render(). Observe its real completion promise;
 // calling renderTableAndStats again queues duplicate reads and measures a
 // synthetic double refresh instead of one user navigation.
 const navigate=async module=>timed('renderer '+module,async()=>{const painted=await page.evaluate(async id=>{
   const original=render,pending=[];render=function(...args){const result=original.apply(this,args);pending.push(Promise.resolve(result));return result;};
   try{await setActive(id);if(!pending.length)throw Error('Navigation did not render');let observed=0;while(observed!==pending.length){observed=pending.length;await Promise.all(pending.slice(0,observed));}return{active:state.activeModuleId,title:document.querySelector('#pageTitle')?.innerText,body:document.querySelector('.page')?.innerText,error:Boolean(document.querySelector('.database-query-error')),renderCalls:pending.length};}
   finally{render=original;}
 },module);assert.equal(painted.active,module);assert(painted.title&&painted.body&&!painted.error,JSON.stringify(painted));return painted;},20000);
 for(const module of ['orderMoney','orderManage','customerAccounts','dailySales','salesRanking'])await navigate(module);
 await navigate('orderMoney');
 for(const code of ['USD','NGN']){
   const no=templates.find(t=>t.currency===code&&t.mode===0).orderNo;
   const detail=await page.evaluate(no=>nativeDesktopAPI.queryDatabaseDetail({module:'orders',businessNo:no}),no);
   assert.equal(detail.amountFormatVersion,2);assert.equal(detail.row.currencyCode,code);assert.equal(detail.row.orderAmount,code==='USD'?'24.68':'2000.00');
   const prior=await page.locator('#tableBody').innerText();await page.locator('.order-money-search').fill(no);assert.equal(await page.locator('#tableBody').innerText(),prior,'typing must not apply search before the search button');
   await page.locator('.order-money-search-apply').click();await page.waitForFunction(no=>document.querySelectorAll('#tableBody tr').length===1&&document.querySelector('#tableBody')?.innerText.includes(no),no);
   assert.match(await page.locator('#tableBody').innerText(),code==='USD'?/24\.68/:/2,000/);
   await page.locator('.order-money-search-reset').click();await page.waitForFunction(()=>!document.querySelector('.order-money-applied-search'));
 }
 report.checks.push('USD 24.68 / NGN 2000 minor-unit IPC and actual row display; search waits for click and reset restores list');
 await navigate('orderMoney');const pending=Object.values(expected).reduce((s,e)=>s+e.count-e.financialCount,0),last=Math.max(1,Math.ceil(pending/30));await page.evaluate(async last=>{const mod=moduleById('orderMoney');const pager=tablePaginationState(mod);pager.pageSize=30;pager.page=last;await renderTableAndStats();},last);assert.equal(await page.locator('.table-pagination button.active').innerText(),String(last));await page.screenshot({path:path.join(root,'pending-last-page.png')});report.checks.push('real IPC decimal V2 bootstrap and actual renderer pages/last pending page');
}
async function mutate(action,payload){
 if(page)return timed('IPC '+action,()=>page.evaluate(async({action,payload})=>{
   // The real form uses the revision already in renderer state. A fresh full
   // bootstrap before every action would add unrelated report work to its SLA.
   const result=await nativeDesktopAPI.mutateDatabase({action,payload,meta:{baseRevision:Number(state.data.__revision),moneyProtocolVersion:2}});
   const decoded=result?.amountFormatVersion===2&&result.amountEncoding==='decimal'?BusinessMoneyWire.transform(result,{direction:'decode',currencyCode:result.currencyCode||'NGN'}):result;
   applyDatabaseMutationResult(decoded);return result;
 },{action,payload}),30000);
 return timed('debug store '+action,async()=>{if(action.startsWith('desktop-commission-'))return{result:await store.mutateCustomerCommissionInDatabase(action,{...payload,...actor})};if(action==='desktop-order-create')return{result:await store.mutateDesktopOrderCreateInDatabase({...payload,...actor})};if(action==='order-payment')return{result:await store.mutateOrderPaymentInDatabase({...payload,...actor})};if(action==='desktop-order-delete')return{result:await store.mutateDesktopOrderDeleteInDatabase({...payload,...actor})};if(action==='desktop-order-restore')return{result:await store.mutateDesktopOrderRestoreInDatabase({...payload,...actor})};return{result:await act(action,payload)};});
}
async function realActions(){
 // Seeded orders keep their original disabled snapshots. Only the newly
 // appended order uses a newly published 10% product rule, so the lifecycle
 // also exercises nonzero V2 commission without rerating the bulk history.
 const rule=await mutate('desktop-commission-rule-save',{name:'V2 stress new-order 10%',currencyCode:'NGN',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
 const today=(await store.previewBusinessNo({prefix:'SO'})).day;
 await mutate('desktop-commission-rule-activate',{versionId:rule.result.versionId,effectiveFrom:today,reason:'Isolated V2 stress new-order rule'});
 await mutate('desktop-commission-assignment-save',{versionId:rule.result.versionId,scopeType:'company',effectiveFrom:today,replaceSameEffective:true,reason:'Isolated stress new transactions only'});
 const currentGoods=await inspect(db=>JSON.parse(db.all('SELECT payload_json FROM goods WHERE id=?',[goods.NGN.id])[0].payload_json));
 const encodedGoods=require(repo+'/src/shared/money-wire').transform(currentGoods,{currencyCode:'NGN'});
 await mutate('desktop-goods-save',{...encodedGoods,customerCommissionRate:0.1});
 await inspect(db=>assert.equal(db.all('SELECT COUNT(*) AS n FROM sales_order WHERE commission_rule_version_id=?',[rule.result.versionId])[0].n,0));
 const starting=await inspect(db=>({stock:db.all('SELECT stock FROM goods WHERE id=?',[goods.NGN.id])[0].stock,counters:db.all('SELECT * FROM business_no_counter ORDER BY counter_key')}));const preview1=await store.previewBusinessNo({prefix:'SO'}),preview2=await store.previewBusinessNo({prefix:'SO'});assert.equal(preview1.businessNo,preview2.businessNo);assert.deepEqual(await inspect(db=>db.all('SELECT * FROM business_no_counter ORDER BY counter_key')),starting.counters);
 const createPayload={customer:customers[0].name,items:[{goodsId:goods.NGN.id,quantity:2}]};
 if(pricing){
   createPayload.pricing={order:{kind:'amount',value:'200'}};
   const query={module:'orderPricingPreview',...createPayload};
   const preview=page?(await page.evaluate(query=>nativeDesktopAPI.queryDatabaseDetail(query),query)).row:(await store.queryDatabaseDetail({...query,...actor})).row;
   Object.assign(createPayload,{reason:'Isolated pricing stress lifecycle',operationId:'stress-pricing-lifecycle-create',previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision});
 }
 const created=await mutate('desktop-order-create',createPayload);const order=created.result.order,no=order.orderNo;assert.equal(order.id,count+1);
 if(pricing)await inspect(db=>{const priced=db.all('SELECT pricing_version,original_amount,order_discount_amount FROM sales_order WHERE id=?',[order.id])[0];assert.equal(priced.pricing_version,2);assert.equal(priced.original_amount,220000);assert.equal(priced.order_discount_amount,20000);assert.equal(db.all('SELECT COUNT(*) AS n FROM order_pricing_history WHERE order_id=?',[order.id])[0].n,1);});
 await mutate('order-payment',{orderNo:no,cashAmount:'1000',collection:true});
 const read=()=>inspect(db=>db.all('SELECT order_amount,payable_amount,paid_amount,arrears_amount,deleted_at FROM sales_order WHERE order_no=?',[no])[0]);let row=await read();assert.equal(row.order_amount,200000);assert.equal(row.paid_amount,100000);assert.equal(row.arrears_amount,100000);
 await mutate('desktop-order-delete',{orderNo:no,reason:'Isolated V2 stress correction'});assert((await read()).deleted_at);assert.equal(await inspect(db=>db.all('SELECT stock FROM goods WHERE id=?',[goods.NGN.id])[0].stock),starting.stock);
 await mutate('desktop-order-restore',{orderNo:no,reason:'Isolated V2 stress restore'});row=await read();assert(!row.deleted_at);assert.equal(row.paid_amount,100000);assert.equal(row.arrears_amount,100000);
 await mutate('order-payment',{orderNo:no,cashAmount:'1000',collection:true});assert.equal((await read()).arrears_amount,0);
 const returned=await mutate('desktop-return-save',{sourceOrderNo:no,customer:customers[0].name,items:[{goodsId:goods.NGN.id,sourceOrderLineId:order.items[0].lineId,quantity:1,unitPrice:pricing?'1100':'1000',size:'8',color:'NATURE'}]});assert(returned.result.returnNo);
 await inspect(db=>{assertV2(db);assert.equal(db.all('SELECT COUNT(*) AS n FROM sales_order')[0].n,count+1);assert.equal(db.all('SELECT stock FROM goods WHERE id=?',[goods.NGN.id])[0].stock,starting.stock-1);assert.equal(db.all('SELECT SUM(cash_amount) AS n FROM order_payment WHERE order_no=?',[no])[0].n,200000);assert.equal(db.all('SELECT deduction_amount FROM return_order WHERE source_order_no=?',[no])[0].deduction_amount,100000);assert.equal(db.all("SELECT available_balance FROM customer_return_account WHERE customer_id=? AND currency_code='NGN'",[customers[0].id])[0].available_balance,100000);assert.equal(db.all('SELECT SUM(earned_amount) AS amount FROM customer_commission_ledger WHERE order_id=?',[order.id])[0].amount,10000,'1000 + 1000 paid at10%, then half return leaves100 NGN commission');assert.deepEqual(db.all('PRAGMA foreign_key_check'),[]);});
 const stats=page?await page.evaluate(()=>nativeDesktopAPI.queryDatabaseStats({module:'dailySales',pageSize:100})):await store.queryDatabaseStats({module:'dailySales',pageSize:100});const ngn=stats.summary.byCurrency.find(r=>r.currencyCode==='NGN');const minor=v=>page?BigInt(v.replace('.','')):BigInt(v);assert.equal(ngn.orderCount,expected.NGN.financialCount+1);assert.equal(minor(ngn.orderAmount),expected.NGN.financialPrincipal+200000n);assert.equal(minor(ngn.paidAmount),expected.NGN.cash+200000n);assert.equal(minor(ngn.returnsAmount),100000n);assert.equal(minor(ngn.customerCommission),10000n);
 if(page){const before=await inspect(db=>[db.all('SELECT COUNT(*) AS n FROM order_payment')[0].n,db.all('SELECT COUNT(*) AS n FROM audit_log')[0].n]);const old=await page.evaluate(async no=>{try{await nativeDesktopAPI.mutateDatabase({action:'order-payment',payload:{orderNo:no,cashAmount:1000},meta:{moneyProtocolVersion:1}});return'SUCCESS';}catch(e){return e.message;}},no);assert.notEqual(old,'SUCCESS');assert.deepEqual(await inspect(db=>[db.all('SELECT COUNT(*) AS n FROM order_payment')[0].n,db.all('SELECT COUNT(*) AS n FROM audit_log')[0].n]),before);assert.deepEqual(report.pageErrors,[]);}
 report.checks.push('real action-scoped create/partial payment/delete/restore/final payment/linked return; stock and minor-unit finances independently checked');
}
(async()=>{await sendSupervisor({type:'stress-ready',root,dataRoot,engine,count});
if(process.argv.includes('--watchdog-native-block-probe')){await timed('watchdog native synchronous block probe',()=>{const db=new(require('node:sqlite').DatabaseSync)(':memory:');try{db.prepare('WITH RECURSIVE ticks(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ticks WHERE n<1000000000) SELECT SUM(n) FROM ticks').get();}finally{db.close();}},200);throw Error('Native block probe was not interrupted');}
if(process.argv.includes('--watchdog-trivial-probe')){await timed('watchdog trivial successful stage',()=>1,5000);report.probePassed=true;console.log('WATCHDOG_TRIVIAL_PROBE_PASS');return;}
if(process.argv.includes('--watchdog-incomplete-probe')){await beginStage(++timedSequence,'watchdog incomplete stage probe',5000);process.exit(0);}
await timed('official V2 initialization and templates',initialize,60000);await timed('fixture bulk seed and real summary rebuild',seed,600000);await verifyBaseline();if(!skipUi)await launchUi();await realActions();report.sourceHashesAfter=sourceHashes();assert.deepEqual(report.sourceHashesAfter,report.sourceHashesBefore,'Runtime source changed during verification');report.hostMemory=process.memoryUsage();if(desktop)report.mainMemory=await desktop.evaluate(()=>process.memoryUsage());report.passed=true;report.acceptancePassed=report.acceptanceEligible;})().catch(error=>{report.passed=false;report.error={message:error.message,stack:error.stack,code:error.code};process.exitCode=1;console.error(error.stack);}).finally(async()=>{
 try {
  if(desktop){const closingStarted=performance.now();await timed('controlled shutdown including checkpoint and quick check',()=>desktop.close(),60000);report.shutdownMs=Math.round(performance.now()-closingStarted);}
 } catch(error) {
  report.passed=false;report.acceptancePassed=false;report.cleanupError={message:error.message,stack:error.stack};process.exitCode=1;console.error(error.stack);
 }
 try {
  report.databaseBytes=fs.existsSync(store.getSqliteStorePath())?fs.statSync(store.getSqliteStorePath()).size:0;
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(report,null,2));console.log('Evidence: '+root);
  await sendSupervisor({type:'stress-complete',passed:!process.exitCode&&Boolean(report.passed||report.probePassed),resultPath:path.join(root,'result.json')});
  if(!process.exitCode&&report.passed)console.log(debug?'V2_STRESS_DEBUG_PASS_NOT_FULL_ACCEPTANCE':'V2_STRESS_100000_ACCEPTANCE_PASS');
 } catch(error) {
  process.exitCode=1;console.error('Stress finalization failed: '+error.stack);
 } finally {
  // The message listener keeps the IPC handle referenced. Disconnect only
  // after the last stage and completion messages have been flushed.
  if(process.connected)process.disconnect();
 }
});
