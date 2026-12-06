const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert/strict');
const snapshot = path.resolve(process.env.FIX23_REPOSITORY || path.join(__dirname, '..'));
const os = require('os');
const { _electron: electron } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
const { completeFixtureState } = require('./fixtures/complete-ui-fixture.cjs');
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix23-workspace-'));
const sourceFiles = ['src/renderer/ai-center.js', 'src/renderer/app.js', 'src/renderer/tutorial-library.js', 'src/store.js', 'src/main.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(snapshot, file))).digest('hex')]));
const beforeHashes = hashes(), results = [], errors = [], checks = [];
const record = (id, data) => { results.push({ id, ...data }); console.log(JSON.stringify(results.at(-1))); };
let desktop, page;
async function openModule(id) { await page.evaluate(id => setActive(id), id); await page.waitForFunction(id => state.activeModuleId === id, id); }
async function shot(name) { await page.screenshot({ path: path.join(runRoot, name + '.png') }); }
(async () => {
  fs.writeFileSync(path.join(runRoot,'release-config.json'),JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false,feedUrl:'',metadataUrl:''}}));
  for (const dir of ['temp', 'roaming', 'local']) fs.mkdirSync(path.join(runRoot, dir), { recursive: true });
  desktop = await electron.launch({ executablePath, cwd: runRoot,
    args: ['--disable-gpu', '--disable-gpu-sandbox', '--disable-gpu-compositing', '--in-process-gpu', '--user-data-dir=' + path.join(runRoot, 'chrome'), path.join(__dirname, 'fix23-electron-entry.cjs')],
    env: { ...process.env, NODE_V8_COVERAGE: '', FRONTEND_AUDIT_SNAPSHOT: snapshot, FRONTEND_AUDIT_RUN_ROOT: runRoot,
      BUSINESS_MANAGER_USER_DATA: path.join(runRoot, 'data'), BUSINESS_MANAGER_DISABLE_GPU: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
      BUSINESS_MANAGER_RELEASE_CONFIG: path.join(runRoot, 'release-config.json'), BUSINESS_MANAGER_EXPORT_DIR: path.join(runRoot, 'downloads'),
      APPDATA: path.join(runRoot, 'roaming'), LOCALAPPDATA: path.join(runRoot, 'local'), TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp') }
  });
  page = await desktop.firstWindow(); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#loginUsername').fill('admin'); await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  // This historical import fixture is deliberately small. Prepare its complete
  // compatibility snapshot from authoritative SQLite in the isolated test
  // process, rather than mistaking the thin renderer bootstrap for a backup.
  const fixtureData = await completeFixtureState(desktop, page, path.join(runRoot, 'data'), 'business-manager-fix23-workspace-');
  assert(fixtureData.orders[0] && fixtureData.goods[0]?.id);
  await page.evaluate(async (data) => {
    const base = data.orders[0];
    data.orders = [500, 1000].map((paid, index) => ({ ...structuredClone(base), id: 95001 + index, orderNo: index ? 'AUDIT-SETTLED' : 'AUDIT-OWING',
      date: '2026-09-13 10:00:00', accountingDate: '2026-09-13 10:00:00', financialDate: '2026-09-13 10:00:00',
      quantity: 1, orderAmount: 1000, payableAmount: 1000, paidAmount: paid, arrearsAmount: 1000 - paid, status: index ? '已结清' : '待付款',
      items: [{ goodsId: data.goods[0].id, itemName: window.BusinessGoodsName.fullGoodsDisplayName(data, data.goods[0]), size: data.goods[0].size, color: data.goods[0].color, unitPrice: 1000, quantity: 1, amount: 1000, lineId: 'audit-line-' + index }],
      paymentRecords: [{ time: '2026-09-13 10:00:00', amount: paid, cashAmount: paid, returnDeduction: 0, commissionDeduction: 0, method: '现金', remaining: 1000 - paid }]
    }));
    data.returns = []; data.sampleRecords = []; data.inventoryMoves = []; data.financialAdjustments = [];
    await window.desktopAPI.saveAppState(data, { action: 'test-fixture-import', baseRevision: data.__revision });
    state.data = await window.desktopAPI.getAppState();
  }, fixtureData);
  await desktop.evaluate(({ dialog }, runRoot) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: runRoot + '/filtered-orders.xlsx' }); }, runRoot);
  await openModule('reportStats');
  await page.locator('.report-card:not([aria-busy="true"]) .report-preview tbody tr').first().waitFor();
  const before = await page.locator('.report-preview').innerText();
  await page.locator('[data-report-filter-key="status"] input').fill('已结清');
  await page.locator('.report-card-actions').getByRole('button', { name: '查询', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.report-card')?.hasAttribute('aria-busy'));
  const after = await page.locator('.report-preview').innerText();
  const queryResult = await page.evaluate(async () => {
    const def = reportDefinitions().find(row => row.id === 'salesOrders');
    const source = reportDatabaseExportSource(def);
    const reply = await desktopAPI.queryDatabaseList({ module: source.module, filters: source.filters, page: 1, pageSize: 20 });
    return { source, rows: reply.rows.map(row => ({ orderNo: row.orderNo, status: row.status })) };
  });
  await page.locator('.report-export-current').click();
  await page.waitForFunction(() => Boolean(window.__lastReportExportPath));
  const exportedPath = await page.evaluate(() => window.__lastReportExportPath);
  const XLSX = require(path.join(snapshot, 'vendor/ai-runtime/node_modules/@e965/xlsx'));
  const book = XLSX.readFile(exportedPath);
  const cells = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1 });
  assert.equal(queryResult.rows.length,1);assert.equal(queryResult.rows[0].status,'已结清');assert(!JSON.stringify(cells).includes('AUDIT-OWING'));
  record('sales-report-status-filter-ignored', { reproduced: queryResult.rows.length === 2 && queryResult.rows.some(row => row.status !== '已结清'), before, after, ...queryResult, exportedPath, exportedCells: cells });
  await page.getByRole('button', { name: '知道了', exact: true }).click();
  await shot('sales-report-status-filter-ignored');
  await page.locator('[data-report-filter-key="orderNo"] input[type="text"]').fill('AUDIT-SETTLED');
  await page.getByRole('option', { name: 'AUDIT-SETTLED', exact: true }).click();
  await page.locator('.report-card-actions').getByRole('button', { name: '查询', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.report-card')?.hasAttribute('aria-busy') && document.querySelector('.report-card-count')?.textContent === '共 1 条');
  checks.push({ id: 'report-order-number-filter-control', passed: !(await page.locator('.report-preview').innerText()).includes('AUDIT-OWING') });

  await openModule('usageGuide');
  await page.getByRole('searchbox', { name: '搜索使用教程' }).fill('付款分摊示例');
  await page.locator('.help-search-result').first().click();
  checks.push({ id: 'tutorial-search-and-topic', passed: (await page.locator('.help-reading').innerText()).includes('60,000') && (await page.locator('.help-toc').innerText()).includes('付款分摊示例') });

  await desktop.evaluate(({ ipcMain }) => {
    const a = globalThis.__workspaceAudit = { chatCalls: [], cloudFailures: 0 };
    a.messages = [{ id:'source-user-1', role: 'user', content: { text: '总结第一份清单', attachments: [{ id: 'old-file', name: '旧清单.csv', text: 'old source' }] } }, { role: 'assistant', content: { text: '第一份清单的分析完成。' } }];
    const model = { uniqueId: 'audit::model', providerId: 'audit', modelId: 'model', name: '审计模型', capabilities: ['text'], healthStatus: 'healthy', providerEnabled: true };
    const replace = (channel, handler) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, handler); };
    replace('ai:models/list', () => [model]); replace('ai:providers/list', () => [{ id: 'audit', name: '审计供应商', enabled: true }]);
    replace('ai:routes/get', () => []); replace('ai:catalog/get', () => ({ providers: [], models: [] }));
    replace('ai:permissions/preview', () => ({ modelUniqueId: 'audit::model', providerId: 'audit', providerName: '审计供应商', effective: 'summary', requested: 'summary', reasons: [], grantToken: '' }));
    replace('ai:chat/history', (_event, payload) => payload?.conversationId ? a.messages : [{ id: 'conversation-a', title: '已有会话', updatedAt: '2026-09-13T00:00:00Z' }]);
    replace('ai:attachments/choose', () => ({ canceled: false, attachments: [{ id: 'new-draft-file', name: '新客户清单.csv', status: 'parsed', text: 'unsent source' }] }));
    replace('ai:chat/start', (event, payload) => {
      a.chatCalls.push(payload);
      a.messages.push({ role: 'user', content: { text: payload.message, attachments: payload.attachmentIds.map(id => ({ id, name: '新客户清单.csv' })) } }, { role: 'assistant', content: { text: '已模拟重新生成。' } });
      return { conversationId: 'conversation-a', content: '已模拟重新生成。' };
    });
    replace('cloud:account-status', () => ({ account: { username: 'offline-audit-account' }, devices: [], license: {}, installation: { id: 'audit' } }));
    replace('cloud:dashboard-sync-status', () => ({ enabled: false }));
    replace('cloud:refresh', async () => { a.cloudFailures++; await new Promise(resolve => setTimeout(resolve, 10)); throw new Error('LOCAL_PROBE_OFFLINE'); });
  });
  await openModule('aiAssistant');
  await page.locator('.ai-conversation-open').click();
  await page.locator('.ai-message-actions').waitFor();
  await page.locator('#aiPromptInput').fill('第二个问题：请核对新客户清单的数量。');
  await page.locator('#aiAttachDocument').click();
  await page.locator('.ai-attachment strong').waitFor();
  const draftBefore = await page.locator('#aiPromptInput').inputValue();
  const filesBefore = await page.locator('.ai-attachment strong').allInnerTexts();
  await page.getByRole('button', { name: '重新生成', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.ai-message.assistant:not([data-pending])').length === 2);
  const sent = await desktop.evaluate(() => globalThis.__workspaceAudit.chatCalls);
  assert.equal(sent[0]?.sourceUserMessageId,'source-user-1');assert.deepEqual(sent[0]?.attachmentIds,[]);assert.equal(await page.locator('#aiPromptInput').inputValue(),draftBefore);assert.equal(await page.locator('.ai-attachment').count(),1);
  record('regenerate-consumes-unrelated-composer-draft', { reproduced: sent[0]?.message === '总结第一份清单' && sent[0]?.attachmentIds.includes('new-draft-file'), draftBefore, filesBefore, sent, draftAfter: await page.locator('#aiPromptInput').inputValue(), draftAttachmentsAfter: await page.locator('.ai-attachment').count() });
  await shot('regenerate-consumes-draft-attachment');

  await openModule('cloudAccount');
  await page.locator('[data-cloud-account-refresh]').waitFor();
  const cloudErrorStart = errors.length;
  await page.locator('[data-cloud-account-refresh]').click();
  for (let n = 0; n < 100 && !errors.slice(cloudErrorStart).some(text => /isConnected/.test(text)); n++) await new Promise(resolve => setTimeout(resolve, 30));
  await page.waitForFunction(()=>!document.querySelector('[data-cloud-account-refresh]')?.disabled);
  if(await page.getByRole('button',{name:'知道了',exact:true}).isVisible()) await page.getByRole('button',{name:'知道了',exact:true}).click();
  await page.locator('[data-cloud-account-refresh]').click();
  await page.waitForTimeout(100);
  assert.equal(await desktop.evaluate(()=>globalThis.__workspaceAudit.cloudFailures),2);
  const cloudErrors = errors.slice(cloudErrorStart);assert.deepEqual(cloudErrors,[]);
  record('cloud-refresh-failure-leaves-button-disabled', { reproduced: await page.locator('[data-cloud-account-refresh]').isDisabled() && cloudErrors.some(text => /isConnected/.test(text)), disabled: await page.locator('[data-cloud-account-refresh]').isDisabled(), errors: cloudErrors, calls: await desktop.evaluate(() => globalThis.__workspaceAudit.cloudFailures) });
  await shot('cloud-refresh-disabled-after-failure');
  assert.deepEqual(errors,[]);
  console.log('FIX23_WORKSPACE_PASS');
})().catch(error => { console.error(error.stack || error); errors.push(error.stack || String(error)); process.exitCode = 1; }).finally(async () => {
  let closed = false;
  if (desktop) {
    try { await desktop.close(); closed = true; }
    catch (error) { errors.push(String(error)); }
  }
  const afterHashes = hashes();
  const unchanged = sourceFiles.every(file => beforeHashes[file] === afterHashes[file]);
  const passed = closed && unchanged && errors.length === 0 && checks.every(check => check.passed === true) && !process.exitCode;
  if (!passed) process.exitCode = 1;
  const output = { runRoot, results, checks, errors, beforeHashes, afterHashes, unchanged, closed, passed };
  fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ resultFile: path.join(runRoot, 'results.json'), findings: results.length, checks, errors, unchanged, closed, passed }));
});
