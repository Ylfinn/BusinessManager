'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
const repository = path.resolve(__dirname, '..'), root = require('./test-evidence-path').validationPath('today-snapshot');
fs.mkdirSync(root, { recursive: true }); const dataRoot = path.join(root, 'data'); fs.mkdirSync(dataRoot);
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1'; process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = native ? '0' : '1'; process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0'; process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
const config = path.join(root, 'release.json'); fs.writeFileSync(config, JSON.stringify({ dataContract: require('../src/shared/update-data-contract').contractForMode('v2') }));
process.env.BUSINESS_MANAGER_RELEASE_CONFIG = config;
const app = { isPackaged: false, getVersion: () => '0.0.0-snapshot-test', getAppPath: () => repository, getPath: name => name === 'userData' ? dataRoot : root };
const old = Module._load; Module._load = function(name, ...args) { return name === 'electron' ? { app } : old.call(this, name, ...args); };
const store = require('../src/store/desktop-store'), { DatabaseSync } = require('node:sqlite');
const sourceFiles = ['src/store.js','src/main.js','src/store/today-report.js','src/store/finance-ledger.js','src/today-report-workbook.js','src/store/desktop-store.js','src/store/worker-adapter.js','src/store/rpc-protocol.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, file))).digest('hex')]));
const evidence = { kind: 'real-worker-report-snapshot-concurrency', engine: native ? 'native' : 'builtin', root, date: require('../src/shared/business-time').businessDateTime(new Date(), 'Africa/Lagos').date,
  startedAt: new Date().toISOString(), beforeHashes: hashes(), checks: [] };
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 }, context = { system: true, actorKey: 'report-snapshot', sessionGeneration: 'report-snapshot', assertCurrent() {} };
const call = (name, ...args) => store.withStoreRequestContext(context, () => store[name](...args));
const act = (name, payload) => call('mutateActionInDatabase', name, { ...payload, ...actor });
const finance = (name, payload) => call('mutateFinanceInDatabase', 'desktop-finance-' + name, { ...payload, ...actor });
const sql = (query, parameters = []) => { const db = new DatabaseSync(path.join(dataRoot, 'business-manager.sqlite'), { readOnly: true }); try { return db.prepare(query).all(...parameters).map(row => ({ ...row })); } finally { db.close(); } };
const save = () => fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
(async () => {
  try {
    store.configureDesktopStore({ onRuntimeState() {} }); await store.startStoreWorkers();
    const initial = await call('queryRuntimeState'), currency = initial.configs.find(row => row.code === 'currency_code');
    await act('desktop-system-record-save', { ...currency, entity: 'configs', value: 'USD' });
    const draft = await call('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', { mode: 'disabled', ...actor });
    await call('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', { versionId: draft.versionId, confirmed: true, ...actor });
    const category = await act('desktop-goods-category-save', { name: 'Snapshot fixture' });
    await act('desktop-sales-rep-save', { name: 'Snapshot rep', baseSalary: '0', commissionRate: 0 });
    await act('desktop-customer-save', { name: 'Snapshot buyer', salesRep: 'Snapshot rep' });
    const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Snapshot goods', size: '8', color: 'NATURE', originalPrice: '10.00', stock: 10 });
    await finance('account-save', { name: 'Linked cash', accountType: 'cash', currency: 'USD', openingDate: '2026-09-01', openingBalance: '0' });
    const accountId = sql('SELECT id FROM finance_account')[0].id;
    await finance('link-toggle', { enabled: 1 });
    const order = (await call('mutateDesktopOrderCreateInDatabase', { customer: 'Snapshot buyer', date: evidence.date + ' 09:00:00',
      items: [{ goodsId: goods.id, quantity: 1 }], ...actor })).order;
    const pay = () => call('mutateOrderPaymentInDatabase', { orderNo: order.orderNo, cashAmount: '10.00', collection: true, time: evidence.date + ' 10:00:00',
      paymentTenders: [{ method: '现金', amount: '10.00', financeAccountId: accountId }], ...actor });
    const businessBatches = [], ledger = [];
    if (process.argv.includes('--probe-current')) {
      await call('queryTodayReportData', { date: evidence.date, scopeSalesReps: null, onReportBatch: async batch => businessBatches.push(batch) });
      await pay();
      await call('queryFinanceReportData', { filters: { startDate: evidence.date, endDate: evidence.date }, onLedgerBatch: async rows => ledger.push(...rows) });
      const business = businessBatches.filter(batch => batch.section === 'overviewByCurrency').flatMap(batch => batch.rows)[0];
      evidence.observation = { businessCashReceived: business.cashReceived, financeIncome: ledger.reduce((sum,row) => sum + Number(row.amount),0),
        persisted: sql('SELECT amount,cash_amount FROM order_payment'), paymentAtomicFinanceRows: sql("SELECT amount,source_type FROM finance_transaction") };
      assert.equal(business.cashReceived, '0.00'); assert.equal(evidence.observation.financeIncome, 10);
      evidence.reproduced = true; evidence.passed = false; save();
      throw Object.assign(Error('Confirmed: the old two-request export produces inconsistent business and finance worksheets'), { code: 'REPORT_MIXED_SNAPSHOTS' });
    }
    assert.equal(typeof store.queryTodayReportBundle, 'function', 'The report bundle must be a real read-worker method');
    let injected = false;
    const result = await call('queryTodayReportBundle', { date: evidence.date, scopeSalesReps: null,
      finance: { filters: { startDate: evidence.date, endDate: evidence.date }, allowedAccountIds: null },
      onReportBatch: async batch => {
        businessBatches.push(batch);
        if (!injected && batch.section === 'overviewByCurrency') { injected = true; await pay(); }
      }, onLedgerBatch: async rows => ledger.push(...rows) });
    assert(injected, 'A real writer must commit between business and finance sections');
    const business = businessBatches.filter(batch => batch.section === 'overviewByCurrency').flatMap(batch => batch.rows)[0];
    assert.equal(business.cashReceived, '0.00'); assert.equal(ledger.length, 0); assert.equal(result.finance.ledgerCount, 0);
    assert.equal(sql('SELECT cash_amount FROM order_payment')[0].cash_amount, 1000);
    assert.equal(sql('SELECT amount FROM finance_transaction')[0].amount, 1000);
    evidence.observation = { businessCashReceived: business.cashReceived, financeLedgerCount: result.finance.ledgerCount, persistedAfterExportMinor: 1000 };
    evidence.checks.push({ name: 'one-snapshot-across-real-concurrent-linked-collection', passed: true });
    const mainFile = path.join(repository,'src/main.js'), mainSource = fs.readFileSync(mainFile,'utf8');
    const handlerSource = mainSource.slice(mainSource.indexOf('  ipcMain.handle("app:export-today-report"'), mainSource.indexOf('  ipcMain.handle("app:window-close-response"'));
    const guardedSource = mainSource.slice(mainSource.indexOf('async function writeGuardedReportFiles('), mainSource.indexOf('async function queryReportExportPage('));
    assert(handlerSource && guardedSource);
    evidence.mainHandlerSha256 = crypto.createHash('sha256').update(handlerSource + guardedSource).digest('hex');
    const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx');
    evidence.handlerModes = [];
    for (const mode of ['combined','split','cancelled-split']) {
      const output = path.join(root,mode); fs.mkdirSync(output);
      const beforeMinor = sql('SELECT COALESCE(SUM(cash_amount),0) AS amount FROM order_payment')[0].amount;
      const beforeDayMinor = sql("SELECT COALESCE(SUM(cash_amount),0) AS amount FROM order_payment WHERE substr(pay_time,1,10)=?", [evidence.date])[0].amount;
      const nextOrder = (await call('mutateDesktopOrderCreateInDatabase',{customer:'Snapshot buyer',date:evidence.date+' 09:00:00',items:[{goodsId:goods.id,quantity:1}],...actor})).order;
      let valid = true, currentHandler, bundleCalls = 0, wroteDuringExport = false;
      const session = { user:{id:1}, access:{admin:true,permissions:new Set(['reportStats','financeExport','financeAccountManage'])} };
      const guard = () => { if (!valid) throw Object.assign(Error('Independent main export session revoked'),{code:'SESSION_EXPIRED'}); return session; };
      const failures = [];
      const writeGuarded = new Function('fs','crypto','recordOperationalFailure',guardedSource+';return writeGuardedReportFiles;')(fs,crypto,(...args)=>failures.push(args));
      const dependencies = {
        ipcMain:{handle(_name,handler){currentHandler=handler;}}, captureReportExportSession:()=>guard, checkRateLimit(){},
        localDateStamp:()=>evidence.date, BrowserWindow:{fromWebContents:()=>null},
        dialog:{showSaveDialog:async()=>({canceled:false,filePath:path.join(output,'combined.xlsx')}),showOpenDialog:async()=>({canceled:false,filePaths:[output]})},
        app:{getPath:()=>output}, nextAvailableFilePath:(directory,name)=>path.join(directory,name),
        fs,path,crypto,require:Module.createRequire(mainFile),currentState:{settings:{amountFormatVersion:2}},desktopSalesRepScope:()=>null,
        queryTodayReportBundle:async options=>{
          bundleCalls++;
          return call('queryTodayReportBundle',{...options,onReportBatch:async batch=>{
            await options.onReportBatch(batch);
            if (!wroteDuringExport && batch.section==='overviewByCurrency') {
              wroteDuringExport=true;
              if (mode==='cancelled-split') valid=false;
              else await call('mutateOrderPaymentInDatabase',{orderNo:nextOrder.orderNo,cashAmount:'10.00',collection:true,
                paymentTenders:[{method:'现金',amount:'10.00',financeAccountId:accountId}],...actor});
            }
          }});
        },
        queryTodayReportData:()=>{throw Error('The V2 handler must use one bundle, not independent business reads');},
        queryFinanceReportData:()=>{throw Error('The V2 handler must use one bundle, not independent finance reads');},
        todayReportWorkbook:()=>{throw Error('V2 export must stream');},todayFinanceReportWorkbook:()=>{throw Error('V2 export must stream');},
        configValueFromState:(state,code)=>String((state.configs || []).find(row=>row.code===code)?.value || ''),
        writeGuardedReportFiles:writeGuarded,recordOperationalFailure:(...args)=>failures.push(args)
      };
      new Function(...Object.keys(dependencies),handlerSource)(...Object.values(dependencies));
      const invocation = currentHandler({sender:{id:1}},{date:evidence.date,mode:mode==='cancelled-split'?'split':mode});
      if (mode==='cancelled-split') {
        await assert.rejects(invocation,/revoked|cancel|失效|取消/i);
        assert.deepEqual(fs.readdirSync(output),[],'Cancelled split output must close streams and remove both temporary XLSX files');
      } else {
        const exported = await invocation, businessFile = exported.path || exported.businessPath, financeFile = exported.path || exported.financePath;
        const businessBook=XLSX.readFile(businessFile),financeBook=XLSX.readFile(financeFile);
        const summary=require('./fixtures/report-workbook.cjs').readReportDashboard(XLSX,businessBook.Sheets['今日汇总']).find(row=>row['指标']==='今日现金实收'&&row['币种']==='USD');
        const income=XLSX.utils.sheet_to_json(financeBook.Sheets['收入明细'],{range:3,raw:true}).reduce((sum,row)=>sum+Number(row['金额']),0);
        assert.equal(summary['数值'],beforeDayMinor/100);assert.equal(income,beforeDayMinor/100);
        assert.equal(sql('SELECT SUM(cash_amount) AS amount FROM order_payment')[0].amount,beforeMinor+1000);
        assert(!fs.readdirSync(output).some(file=>file.includes('.partial-')||file.includes('.finance-')));
      }
      assert.equal(bundleCalls,1);assert(wroteDuringExport);assert.equal(failures.length,0);
      evidence.handlerModes.push({mode,bundleCalls,passed:true,output});
    }
    evidence.checks.push({name:'exact-main-combined-split-and-cancelled-split-filesystem-paths',passed:true});
    evidence.passed = true;
  } catch (error) { evidence.error = { code: error.code, message: error.message, stack: error.stack }; evidence.passed = false; throw error; }
  finally {
    try { await store.closeStoreWorkers({ timeoutMs: 15000 }); }
    catch(error) { evidence.passed=false; evidence.closeError=error.message; throw error; }
    finally { Module._load = old; evidence.afterHashes = hashes(); evidence.changedSources = sourceFiles.filter(file => evidence.beforeHashes[file] !== evidence.afterHashes[file]);
      evidence.sourceFrozen = evidence.changedSources.length === 0; evidence.completedAt = new Date().toISOString(); save(); console.log('TODAY_SNAPSHOT_EVIDENCE ' + path.join(root, 'result.json')); }
  }
  console.log('SCALE200K_TODAY_SNAPSHOT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
