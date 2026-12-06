const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert/strict');
const snapshot = path.resolve(process.env.FIX23_REPOSITORY || path.join(__dirname, '..'));
const os = require('os');
const { _electron: electron } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix23-desktop-'));
const sourceFiles = ['src/renderer/ai-center.js', 'src/renderer/app.js', 'src/renderer/tutorial-library.js', 'src/mobile/mobile.js', 'src/shared/mobile-goods-order.js'];
const hashSources = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(snapshot, file))).digest('hex')]));
const beforeHashes = hashSources();
const results = [];
const errors = [];
let desktop, page;
const record = (id, result) => { results.push({ id, ...result }); console.log(JSON.stringify(results.at(-1))); };
const waitGate = key => page.waitForFunction(key => window.desktopAPI.invokeAuditGateReady?.(key), key);
async function openModule(id) {
  await page.evaluate(id => setActive(id), id);
  await page.waitForFunction(id => state.activeModuleId === id, id);
}
async function hold(channel) {
  await desktop.evaluate((_electron, channel) => { globalThis.__frontendAudit.hold[channel] = true; }, channel);
}
async function untilHeld(channel) {
  for (let n = 0; n < 150; n++) {
    if (await desktop.evaluate((_electron, channel) => globalThis.__frontendAudit.gates.has(channel), channel)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Gate was not reached: ' + channel);
}
async function release(channel) {
  await desktop.evaluate((_electron, channel) => {
    const gate = globalThis.__frontendAudit.gates.get(channel);
    if (!gate) throw new Error('Missing gate ' + channel);
    globalThis.__frontendAudit.gates.delete(channel); gate();
  }, channel);
}
async function screenshot(name) { await page.screenshot({ path: path.join(runRoot, name + '.png') }); }
(async () => {
  fs.writeFileSync(path.join(runRoot,'release-config.json'),JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false,feedUrl:'',metadataUrl:''}}));
  for (const dir of ['temp', 'roaming', 'local']) fs.mkdirSync(path.join(runRoot, dir), { recursive: true });
  desktop = await electron.launch({ executablePath, cwd: runRoot,
    args: ['--disable-gpu', '--disable-gpu-sandbox', '--disable-gpu-compositing', '--in-process-gpu', '--user-data-dir=' + path.join(runRoot, 'chrome'), path.join(__dirname, 'fix23-electron-entry.cjs')],
    env: { ...process.env, NODE_V8_COVERAGE: '', FRONTEND_AUDIT_SNAPSHOT: snapshot, FRONTEND_AUDIT_RUN_ROOT: runRoot,
      BUSINESS_MANAGER_USER_DATA: path.join(runRoot, 'data'), BUSINESS_MANAGER_DISABLE_GPU: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1',
      BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: path.join(runRoot, 'release-config.json'),
      BUSINESS_MANAGER_EXPORT_DIR: path.join(runRoot, 'downloads'), APPDATA: path.join(runRoot, 'roaming'), LOCALAPPDATA: path.join(runRoot, 'local'),
      TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp') }
  });
  page = await desktop.firstWindow(); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#loginUsername').fill('admin');
  await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await desktop.evaluate(({ ipcMain }) => {
    const a = globalThis.__frontendAudit = { hold: {}, gates: new Map(), calls: [], confirmations: [], history: [], messages: [], reminderSettings: { __revision: 1 } };
    const providers = [{ id: 'audit-provider', name: '隔离测试供应商', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', enabled: true, defaultModel: 'audit-model', businessDataPolicy: 'summary', apiKeyConfigured: false }];
    const models = [{ uniqueId: 'audit-provider::audit-model', providerId: 'audit-provider', modelId: 'audit-model', name: '审计模型', capabilities: ['text'], healthStatus: 'healthy', providerEnabled: true }];
    const makeJob = (id, label) => ({ id, fileName: label + '.csv', status: 'needs-confirmation', updatedAt: '2026-09-13T00:00:00.000Z', result: { rows: [{ line: 1, sourceLine: 2, name: label, quantity: 2, status: 'ambiguous', candidates: [{ id: 1, name: label + '-40', size: '40', color: '蓝' }, { id: 2, name: label + '-42', size: '42', color: '蓝' }] }] } });
    a.jobA = makeJob('job-a', '文件甲'); a.jobB = makeJob('job-b', '文件乙');
    const handlers = {
      'ai:providers/list': () => providers,
      'ai:models/list': () => models,
      'ai:catalog/get': () => ({ providers: [], models: [] }),
      'ai:routes/get': () => [],
      'ai:chat/history': (_event, payload) => payload?.conversationId ? a.messages : a.history,
      'ai:models/discover': () => models,
      'ai:providers/probe': () => ({ status: 'healthy', latencyMs: 1, message: 'mock', models }),
      'ai:documents/list': () => [a.jobB],
      'ai:documents/preview': () => ({ job: a.jobA }),
      'ai:documents/confirm': (_event, payload) => { a.confirmations.push(payload); return { draft: { orderNo: 'MOCK-ONLY' } }; },
      'ai:reminders/list': (_event, payload = {}) => {
        const fixtures = [{ type: 'ai-stock-risk', severity: 'normal', title: '普通库存提醒', message: '模拟普通提醒', lastSeenAt: '2026-09-13T00:00:00Z' },
          { type: 'ai-arrears-reminder', severity: 'critical', title: '严重欠款提醒', message: '模拟严重提醒', lastSeenAt: '2026-09-13T00:00:00Z' }];
        const filtered = fixtures.filter(row => (!payload.type || row.type === payload.type) && (!payload.severity || row.severity === payload.severity));
        const page = payload.page || 1, pageSize = payload.pageSize || 100;
        return { rows: filtered.slice((page - 1) * pageSize, page * pageSize), total: filtered.length,
          page, pageSize, pageCount: Math.max(1, Math.ceil(filtered.length / pageSize)) };
      },
      'ai:reminders/settings': () => a.reminderSettings
    };
    a.availableChannels = [...ipcMain._invokeHandlers.keys()].filter(key => key.startsWith('ai:'));
    for (const [channel, handler] of Object.entries(handlers)) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (event, payload) => {
        a.calls.push({ channel, payload });
        if (a.hold[channel]) { a.hold[channel] = false; await new Promise(resolve => a.gates.set(channel, resolve)); }
        return handler(event, payload);
      });
    }
  });
  console.log(JSON.stringify({ runRoot, channels: await desktop.evaluate(() => globalThis.__frontendAudit.availableChannels) }));
  await openModule('aiAssistant');
  await page.locator('#aiPromptInput').waitFor();
  await page.locator('#aiTopTabs [data-tab="config"]').click();
  await page.locator('.ai-provider-card').waitFor();
  await hold('ai:models/discover');
  await page.getByRole('button', { name: '发现模型', exact: true }).click();
  await untilHeld('ai:models/discover');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('.ai-provider-form input[name="name"]').fill('尚未保存的供应商改名');
  await screenshot('provider-draft-before-late-discovery');
  await release('ai:models/discover');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.ai-provider-form input[name="name"]').inputValue(),'尚未保存的供应商改名');
  const providerDraftLost = await page.locator('.ai-provider-form').count() === 0;
  record('provider-discovery-destroys-open-editor', { reproduced: providerDraftLost, observed: 'The open editor retains its unsaved name after discovery completes', expected: 'Open editor and unsaved values remain intact' });
  await screenshot('provider-draft-after-late-discovery');

  await page.locator('#aiTopTabs [data-tab="documents"]').click();
  await page.locator('.ai-document-history-row').waitFor();
  await hold('ai:documents/preview');
  await page.locator('#aiChooseDocument').click();
  await untilHeld('ai:documents/preview');
  await page.getByRole('button', { name: '查看 / 核对', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#aiDocumentResult h4')?.textContent === '文件乙.csv');
  const chosen = page.locator('.ai-document-goods-select');
  await chosen.click();
  await page.getByRole('option', { name: '文件乙-42 / 42 / 蓝', exact: true }).click();
  const beforeDocument = await page.locator('#aiDocumentResult').innerText();
  await release('ai:documents/preview');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#aiDocumentResult h4').innerText(),'文件乙.csv');
  assert.equal(await chosen.evaluate(node=>node.value),'2');
  record('late-document-replaces-selected-review', { reproduced: false, before: beforeDocument, after: await page.locator('#aiDocumentResult').innerText(), selectedValueAfter: await chosen.evaluate(node => node.value) });
  await screenshot('document-overwritten-after-late-preview');

  await hold('ai:reminders/list');
  await page.locator('#aiTopTabs [data-tab="reminders"]').click();
  await untilHeld('ai:reminders/list');
  await page.locator('#aiReminderRisk').click();
  await page.getByRole('option', { name: '严重', exact: true }).click();
  await release('ai:reminders/list');
  await page.locator('.ai-reminder-card.critical').waitFor();
  await page.waitForTimeout(100);
  const reminderQueries = await desktop.evaluate(() => globalThis.__frontendAudit.calls.filter(row => row.channel === 'ai:reminders/list').map(row => row.payload));
  assert(reminderQueries.some(row => row.severity === 'critical'), 'Risk selection must issue the filtered database query');
  assert.equal(await page.locator('#aiReminderRisk').evaluate(node => node.value),'critical');
  assert.equal(await page.locator('.ai-reminder-card:visible').count(),1);
  record('reminder-filter-before-load', { reproduced: await page.locator('.ai-reminder-card:visible').count() === 2, risk: await page.locator('#aiReminderRisk').evaluate(node => node.value), visible: await page.locator('.ai-reminder-card:visible').allInnerTexts() });
  await screenshot('reminders-ignore-preselected-filter');
  assert.deepEqual(errors,[]);
  console.log('FIX23_DESKTOP_PASS');
})().catch(error => { console.error(error.stack || error); errors.push(error.stack || String(error)); process.exitCode = 1; }).finally(async () => {
  let closed = false;
  if (desktop) {
    try { await desktop.close(); closed = true; }
    catch (error) { errors.push(String(error)); }
  }
  const afterHashes = hashSources();
  const unchanged = sourceFiles.every(file => beforeHashes[file] === afterHashes[file]);
  const passed = closed && unchanged && errors.length === 0 && !process.exitCode;
  if (!passed) process.exitCode = 1;
  const output = { runRoot, results, errors, beforeHashes, afterHashes, unchanged, closed, passed };
  fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ resultFile: path.join(runRoot, 'results.json'), findings: results.length, errors, unchanged, closed, passed }));
});
