'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto');
const { finalizeTestResources, closeTestApplication, stopTestProcessTree, withTimeout } = require('./test-paths');
// This is an Electron IPC regression. The repository's bundled Playwright
// Electron driver can launch/inspect this application; browser CLI tabs cannot.
const { _electron: electron } = require('../vendor/test-runner/node_modules/playwright');
const electronPath = require('../vendor/test-runner/node_modules/electron');
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-ai-runtime-review-'));
const dataRoot = path.join(root, 'data'), chromeRoot = path.join(root, 'chrome'), desktopRoot = path.join(root, 'desktop'), appDataRoot = path.join(root, 'appdata');
for (const directory of [dataRoot, chromeRoot, desktopRoot, appDataRoot]) fs.mkdirSync(directory);
const evidenceDirectory = require('./test-evidence-path').validationPath('business'); fs.mkdirSync(evidenceDirectory, { recursive: true });
const evidencePath = path.join(evidenceDirectory, 'ai-runtime-automation-' + Date.now().toString(36) + '.json');
const inspected = ['src/main.js', 'src/store.js', 'src/store/desktop-store.js', 'src/ai-business.js', 'src/ai-context.js', 'src/renderer/ai-center.js'];
const hashes = () => Object.fromEntries(inspected.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, file))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), kind: 'independent-real-electron-login-ai-automation', root, beforeHashes: hashes(), observations: [], findings: [] };
let application, mainProcess, primaryError, primaryFailed = false;
async function showPaginationWindow(application, page) {
  await application.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.show(); });
  await page.bringToFront();
  const windows = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({ id: window.id, visible: window.isVisible(), destroyed: window.isDestroyed() })));
  assert(windows.length && windows.every(window => window.visible && !window.destroyed), 'Pagination requires a visible live Electron window.');
  return windows;
}
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
(async () => {
  try {
    application = await electron.launch({ executablePath: electronPath, cwd: repository,
      args: ['--disable-gpu', '--disable-gpu-sandbox', '--disable-gpu-compositing', '--in-process-gpu', '--user-data-dir=' + chromeRoot, repository],
      env: { ...process.env, APPDATA: appDataRoot, BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_DISABLE_GPU: '1',
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1' } });
    mainProcess = application.process();
    assert(mainProcess, 'The AI runtime regression requires its actual Main process handle.');
    const page = await application.firstWindow(); page.setDefaultTimeout(20000);
    await application.evaluate(({ app, BrowserWindow }, output) => { app.setPath('desktop', output); for (const window of BrowserWindow.getAllWindows()) window.hide(); }, desktopRoot);
    await page.locator('#loginForm').waitFor({ state: 'visible' });
    const firstLogin = await page.evaluate(() => window.desktopAPI.login({ username: 'admin', password: 'admin123' }));
    assert.equal(firstLogin.authenticated, true);
    const seeded = await application.evaluate(async (_electron, args) => {
      const localRequire = process.getBuiltinModule('module').createRequire(args.storePath);
      const store = localRequire(args.storePath), { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      const business = localRequire(args.businessPath), actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
      const runtime = await store.queryRuntimeState();
      const currency = runtime.configs.find(row => row.code === 'currency_code');
      await store.mutateActionInDatabase('desktop-system-record-save', { ...currency, entity: 'configs', value: 'USD', ...actor });
      const setup = await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply', { mode: 'disabled', ...actor });
      await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', { versionId: setup.versionId, confirmed: true, ...actor });
      const category = await store.mutateActionInDatabase('desktop-goods-category-save', { name: 'AI Runtime Category', ...actor });
      await store.mutateActionInDatabase('desktop-sales-rep-save', { name: 'AI Runtime Rep', commissionRate: 0, baseSalary: '0', ...actor });
      await store.mutateActionInDatabase('desktop-customer-save', { name: 'AI Runtime Buyer', salesRep: 'AI Runtime Rep', ...actor });
      const item = await store.mutateActionInDatabase('desktop-goods-save', { categoryId: category.id, name: 'AI Runtime Item', size: '8', color: 'NATURE', originalPrice: '10.00', stock: 2, warn: 10, stockWarn: 10, ...actor });
      const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'AI Runtime Buyer', salesRep: 'AI Runtime Rep', items: [{ goodsId: item.id, quantity: 1 }], ...actor })).order;
      await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '0.00', collection: true, ...actor });
      const thin = await store.queryRuntimeState(), db = new DatabaseSync(store.getSqliteStorePath(), { readOnly: true });
      let complete;
      try { complete = { ...thin, __runtimeOnly: false,
        goods: db.prepare('SELECT payload_json FROM goods ORDER BY id').all().map(row => JSON.parse(row.payload_json)),
        orders: db.prepare('SELECT payload_json FROM sales_order ORDER BY id').all().map(row => JSON.parse(row.payload_json)),
        inventoryMoves: db.prepare('SELECT payload_json FROM inventory_move ORDER BY id').all().map(row => JSON.parse(row.payload_json)) };
      } finally { db.close(); }
      const expectedRecommendations = business.generateRestockRecommendations(complete);
      const expectedReminders = business.inventoryReminders(complete);
      for (const reminder of expectedReminders) await store.mutateAiStore('reminder-upsert', { reminder });
      return { thin: { runtimeOnly: thin.__runtimeOnly, goods: thin.goods.length, orders: thin.orders.length, counts: thin.__counts },
        item, orderNo: order.orderNo, expectedRecommendations, expectedReminders,
        activeReminders: await store.queryAiStore('reminders', { status: 'active' }) };
    }, { storePath: path.join(repository, 'src/store/desktop-store.js'), businessPath: path.join(repository, 'src/ai-business.js') });
    assert.equal(seeded.thin.runtimeOnly, true); assert.equal(seeded.thin.goods, 0); assert.equal(seeded.thin.orders, 0);
    assert(seeded.expectedRecommendations.length > 0, 'The authoritative fixture must require stock replenishment');
    assert(seeded.expectedReminders.length > 0);
    evidence.observations.push({ stage: 'real-sqlite-data-and-runtime-state', ...seeded }); save();
    const manual = await page.evaluate(() => window.desktopAPI.ai.generateRestock());
    evidence.observations.push({ stage: 'real-ai-restock-ipc', result: manual });
    if (!manual.rows.some(row => row.goodsId === seeded.item.id)) evidence.findings.push({ id: 'restock-uses-empty-runtime-goods', expectedGoodsId: seeded.item.id, actualRows: manual.rows.length });
    await page.evaluate(() => window.desktopAPI.logout());
    await application.evaluate(() => { process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '0'; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '0'; });
    const secondLogin = await page.evaluate(() => window.desktopAPI.login({ username: 'admin', password: 'admin123' }));
    assert.equal(secondLogin.authenticated, true);
    let automation;
    for (let attempt = 0; attempt < 100; attempt++) {
      automation = await application.evaluate(async (_electron, storePath) => {
        const store = process.getBuiltinModule('module').createRequire(storePath)(storePath);
        return { files: await store.queryAiStore('files'), active: await store.queryAiStore('reminders', { status: 'active' }), resolved: await store.queryAiStore('reminders', { status: 'resolved' }) };
      }, path.join(repository, 'src/store/desktop-store.js'));
      if (automation.files.some(row => row.type === 'restock' && row.metadata?.automatic)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const generated = automation.files.find(row => row.type === 'restock' && row.metadata?.automatic);
    assert(generated, 'The actual auth:login callback must run the production automatic-restock branch');
    assert(path.resolve(generated.filePath).startsWith(path.resolve(desktopRoot) + path.sep));
    const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx');
    const workbook = XLSX.readFile(generated.filePath), rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
    evidence.observations.push({ stage: 'actual-login-background-automation', generated, workbookRows: rows, active: automation.active, resolved: automation.resolved }); save();
    if (!rows.length) evidence.findings.push({ id: 'login-marks-empty-restock-workbook-generated', recordedRows: generated.metadata.rowCount });
    const stillNeeded = new Set(seeded.expectedReminders.map(row => row.fingerprint));
    const incorrectlyResolved = automation.resolved.filter(row => stillNeeded.has(row.fingerprint));
    if (incorrectlyResolved.length) evidence.findings.push({ id: 'runtime-reminder-scan-resolves-real-risks', reminders: incorrectlyResolved.map(row => row.fingerprint) });
    if(process.argv.includes('--pagination')) {
      await application.evaluate(async(_electron,storePath)=>{
        const requireLocal=process.getBuiltinModule('module').createRequire(storePath),store=requireLocal(storePath),{DatabaseSync}=process.getBuiltinModule('node:sqlite');
        const db=new DatabaseSync(store.getSqliteStorePath());
        try {
          const template=db.prepare('SELECT * FROM goods LIMIT 1').get(),columns=db.prepare('PRAGMA table_info(goods)').all().map(row=>row.name);
          const insert=db.prepare('INSERT INTO goods('+columns.join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');
          const category=db.prepare('INSERT INTO goods_category(id,name,payload_json) VALUES(?,?,?)');
          db.exec('BEGIN');
          for(let index=0;index<201;index++) {
            const id=10000+index,name='分页商品 '+String(index).padStart(3,'0'),categoryName='分页类别 '+String(index).padStart(3,'0');
            category.run(id,categoryName,JSON.stringify({id,name:categoryName}));
            const payload={...JSON.parse(template.payload_json),id,categoryId:id,categoryName,name,stock:1,warn:10,stockWarn:10};
            const row={...template,id,category_id:id,name,stock:1,warn:10,payload_json:JSON.stringify(payload)};
            insert.run(...columns.map(column=>row[column]));
          }
          const document=db.prepare("INSERT INTO ai_document_job(id,file_name,file_hash,file_type,status,result_json,created_by,created_at,updated_at,expires_at) VALUES(?,?,?,'csv','needs-confirmation',?,'user:1',datetime('now'),datetime('now'),'2099-01-01')");
          for(let index=0;index<35;index++)document.run('pagination-doc-'+String(index).padStart(3,'0'),'Document '+String(index).padStart(3,'0')+'.csv',String(index).padStart(64,'0'),
            JSON.stringify({parserVersion:6,rows:[{line:1,name:'Document detail marker '+index,quantity:1,status:'unmatched',candidates:[]}]}));
          db.exec('COMMIT');
        } finally {db.close();}
      },path.join(repository,'src/store/desktop-store.js'));
      const absentDocuments=await page.evaluate(async()=>{
        const results=[];
        for(const method of ['getDocument','confirmDocument','deleteDocument'])for(const jobId of ['', '   ']) {
          try {await window.desktopAPI.ai[method]({jobId});results.push({method,jobId,accepted:true});}
          catch(error){results.push({method,jobId,accepted:false,message:error.message});}
        }
        return results;
      });
      for(const result of absentDocuments){assert.equal(result.accepted,false);assert.match(result.message,/未找到清单任务/);}
      evidence.observations.push({stage:'actual-document-ipc-empty-id-boundary',results:absentDocuments});save();
      await page.evaluate(async()=>{
        if(!(await window.desktopAPI.getSession()).authenticated)throw Error('The renderer pagination fixture requires an authenticated IPC session');
        // This test logged in through the actual IPC API, so the unrelated
        // renderer login form has not run its own visual dismissal callback.
        const overlay=document.querySelector('#loginOverlay');if(overlay)overlay.style.display='none';
        const wrap=document.querySelector('.table-wrap'),pageRoot=document.querySelector('.page');
        if(!wrap||!pageRoot)throw Error('The actual renderer AI mount layout is unavailable');
        for(const id of ['filters','actions','stats'])document.getElementById(id).innerHTML='';
        pageRoot.classList.add('ai-center-page');wrap.classList.add('ai-center-table-wrap');
        const tableScroll=wrap.querySelector('.table-scroll');if(tableScroll)tableScroll.hidden=true;
        const host=document.createElement('div');host.id='independent-ai-pagination';host.className='ai-center-mount';wrap.append(host);
        await window.AICenter.mount(host,{actorKey:'independent-pagination-admin',canConfigure:false,canRestock:true,canDocuments:true});
      });
      evidence.paginationWindow = await showPaginationWindow(application, page);
      await page.locator('#independent-ai-pagination [data-tab="restock"]').click();
      await page.waitForFunction(()=>document.querySelector('#aiRestockPageInfo')?.textContent.includes('共 202 项'));
      assert.equal(await page.locator('#aiRestockRows tr').count(),200);
      await page.locator('#aiRestockNext').click();
      await page.waitForFunction(()=>document.querySelector('#aiRestockPageInfo')?.textContent.includes('第 2 / 2 页'));
      assert.equal(await page.locator('#aiRestockRows tr').count(),2);
      assert.match(await page.locator('#aiRestockSelection').innerText(),/本页已选 2 项/);
      await page.evaluate(()=>window.desktopAPI.ai.runReminders());
      await page.locator('#independent-ai-pagination [data-tab="reminders"]').click();
      await page.waitForFunction(()=>document.querySelector('#aiReminderPageInfo')?.textContent.includes('共 202 条'));
      assert.equal(await page.locator('#aiReminderList .ai-reminder-card').count(),100);
      await page.locator('#aiReminderNext').click();
      await page.waitForFunction(()=>document.querySelector('#aiReminderPageInfo')?.textContent.includes('第 2 / 3 页'));
      assert.equal(await page.locator('#aiReminderList .ai-reminder-card').count(),100);
      await page.locator('#aiReminderNext').click();
      await page.waitForFunction(()=>document.querySelector('#aiReminderPageInfo')?.textContent.includes('第 3 / 3 页'));
      assert.equal(await page.locator('#aiReminderList .ai-reminder-card').count(),2);
      await page.locator('#independent-ai-pagination [data-tab="documents"]').click();
      await page.waitForFunction(()=>document.querySelector('#aiDocumentHistory h4')?.textContent.includes('共 35 份'));
      assert.equal(await page.locator('#aiDocumentHistory .ai-document-history-row').count(),20);
      await page.locator('#aiDocumentNext').click();
      await page.waitForFunction(()=>document.querySelector('#aiDocumentPageInfo')?.textContent.includes('第 2 / 2 页'));
      assert.equal(await page.locator('#aiDocumentHistory .ai-document-history-row').count(),15);
      await page.locator('#aiDocumentHistory .ai-document-history-row').first().getByRole('button',{name:'查看 / 核对',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('#aiDocumentResult')?.textContent.includes('Document detail marker'));
      assert.equal(await page.locator('#aiDocumentResult .ai-document-row').count(),1);
      await page.locator('#aiDocumentResult').scrollIntoViewIfNeeded();assert.match(await page.locator('#aiDocumentResult').innerText(),/Document detail marker/);
      evidence.observations.push({stage:'actual-renderer-pagination',restockTotal:202,restockPages:[200,2],reminderPages:[100,100,2],documentPages:[20,15],lazyDocumentDetail:true});save();
    }
    evidence.passed = evidence.findings.length === 0;
    assert.equal(evidence.findings.length, 0, 'Independent AI runtime findings: ' + evidence.findings.map(row => row.id).join(', '));
  } catch (error) {
    primaryError = error; primaryFailed = true;
    evidence.passed = false; evidence.error = { code: error?.code, message: error?.message || String(error), stack: error?.stack };
    if(application)try{evidence.workerStatus=await withTimeout(application.evaluate((_electron,storePath)=>process.getBuiltinModule('module').createRequire(storePath)(storePath).storeWorkerStatus(),path.join(repository,'src/store/desktop-store.js')),5000);}catch(statusError){evidence.workerStatusError=statusError?.message || String(statusError);}
  }
  finally {
    await finalizeTestResources({ error: primaryError, failed: primaryFailed, evidence,
      close: [async () => { if (application) await closeTestApplication(application); }, () => stopTestProcessTree(mainProcess)],
      saveEvidence: () => {
        evidence.mainExit = mainProcess ? { pid: mainProcess.pid, exitCode: mainProcess.exitCode, signalCode: mainProcess.signalCode } : null;
        evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root);
      }
    });
  }
  console.log('AI_RUNTIME_AUTOMATION_INDEPENDENT_PASS');
})().catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
