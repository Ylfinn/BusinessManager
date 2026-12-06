'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { startWindowsProcessTreeSampling, windowsProcessTree } = require('./windows-process-memory.cjs');
const { _electron } = require('../../vendor/test-runner/node_modules/playwright');
const electronPath = require('../../vendor/test-runner/node_modules/electron');
const repository = path.resolve(__dirname, '../..');

const LIMITS = Object.freeze({ p95Ms: 2000, maximumMs: 5000, startupMs: 8000, feedbackP95Ms: 100, processBytes: 2 * 1024 ** 3, minimumRepetitions: 30, soakHours: 8, stableGrowthRatio: 0.10 });
const elapsed = start => performance.now() - start;
const epoch = () => performance.timeOrigin + performance.now();
const delay = duration => new Promise(resolve => setTimeout(resolve, duration));
function percentile(values, probability = 0.95) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * probability) - 1)];
}
function startMemorySampling(application, sample) {
  const rootProcess = application.process(), rootPid = rootProcess.pid;
  if (process.platform === 'win32') return startWindowsProcessTreeSampling(rootPid, { rootProcess, onSample: sample });
  let stopped = false, appBusy = false, applicationReady = false;
  const errors = [], pending = new Set();
  const track = promise => { pending.add(promise); promise.finally(() => pending.delete(promise)); return promise; };
  const collectApp = async () => {
    if (stopped || appBusy || !applicationReady) return; appBusy = true;
    try {
      const rows = await application.evaluate(({ app }) => app.getAppMetrics().map(row => ({ pid: row.pid, type: row.type, memory: row.memory })));
      sample({ at: epoch(), source: 'electron-app-metrics', rows,
        workingSetBytes: rows.reduce((sum, row) => sum + Number(row.memory?.workingSetSize || 0) * 1024, 0),
        privateBytes: rows.reduce((sum, row) => sum + Number(row.memory?.privateBytes || 0) * 1024, 0) });
    } catch (error) { if (!stopped) errors.push({ at: epoch(), source: 'electron-app-metrics', stage: 'running', message: error.message, stack: error.stack }); }
    finally { appBusy = false; }
  };
  const appTimer = setInterval(() => track(collectApp()), 200);
  return { errors, ready() { applicationReady = true; return track(collectApp()); },
    async stop() { stopped = true; clearInterval(appTimer); await Promise.allSettled([...pending]); } };
}
async function launchSession(fixture, sessionRoot, { onMemory = () => {}, diagnostic = false, profileStages = false, softwareRendering = false } = {}) {
  fs.mkdirSync(sessionRoot, { recursive: true });
  for (const name of ['chrome', 'desktop', 'performance']) fs.mkdirSync(path.join(sessionRoot, name), { recursive: true });
  const releaseConfig = path.join(sessionRoot, 'local-release.json');
  fs.writeFileSync(releaseConfig, JSON.stringify({ cloud: { required: false, apiBaseUrl: '', dashboardEnabled: false }, updates: { enabled: false } }));
  const env = { ...process.env, BUSINESS_MANAGER_USER_DATA: fixture.dataRoot, BUSINESS_MANAGER_NEW_LEDGER_V2: '1',
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
    BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_RELEASE_CONFIG: releaseConfig,
    BUSINESS_MANAGER_PERFORMANCE_DIR: path.join(sessionRoot, 'performance'), BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '0',
    APPDATA: path.join(fixture.root, 'roaming'), LOCALAPPDATA: path.join(fixture.root, 'local') };
  delete env.ELECTRON_RUN_AS_NODE;
  const startedAt = epoch(), start = performance.now();
  const application = await _electron.launch({ executablePath: electronPath, cwd: repository,
    args: [...(softwareRendering ? ['--disable-gpu'] : []), '--user-data-dir=' + path.join(sessionRoot, 'chrome'), repository], env, timeout: diagnostic ? 30 * 60 * 1000 : 30000 });
  const pageErrors = [];
  let page, memory;
  try {
    memory = startMemorySampling(application, onMemory);
    page = await application.firstWindow({ timeout: diagnostic ? 30 * 60 * 1000 : 30000 });
    // The Windows monitor runs independently as soon as the root handle exists.
    // Readiness is awaited below without charging monitor setup to app startup.
    const memoryReady = memory.ready();
    page.setDefaultTimeout(LIMITS.maximumMs);
    page.on('pageerror', error => pageErrors.push(error.message));
    await application.evaluate(({ app }, directory) => app.setPath('desktop', directory), path.join(sessionRoot, 'desktop'));
    await page.locator('#loginUsername').fill(fixture.credentials.username);
    await page.locator('#loginPassword').fill(fixture.credentials.password);
    await page.locator('#loginForm button[type="submit"]').click();
    await page.locator('#loginOverlay').waitFor({ state: 'hidden', timeout: diagnostic ? 30000 : LIMITS.startupMs });
    await page.locator('#tableBody tr').first().waitFor({ state: 'visible', timeout: diagnostic ? 30000 : LIMITS.startupMs });
    await page.waitForFunction(() => !document.querySelector('.database-query-error') && document.querySelector('.page')?.getAttribute('aria-busy') !== 'true');
    const durationMs = elapsed(start), telemetry = await page.evaluate(() => window.nativeDesktopAPI.getPerformanceStatus());
    await memoryReady;
    assert.equal(telemetry.enabled, true, 'Stage telemetry must be enabled in the actual application');
    const displayState = await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes('/renderer/index.html'));
      return window ? { visible: window.isVisible(), focused: window.isFocused(), minimized: window.isMinimized() } : null;
    });
    const documentState = await page.evaluate(() => ({ visibility: document.visibilityState, focused: document.hasFocus() }));
    await page.evaluate(() => {
      window.__scaleUiObservations = { feedback: [], contextChanges: [] };
      const assertContext = assertRendererDatabaseContext;
      assertRendererDatabaseContext = context => {
        try { return assertContext(context); }
        catch (error) {
          const before = JSON.parse(context), after = JSON.parse(rendererDatabaseContextKey());
          const fields = ['epoch', 'userId', 'username', 'roleId', 'role', 'ledgerGeneration', 'revision'];
          const changes = fields.filter((_name, index) => before[index] !== after[index]);
          const records = window.__scaleUiObservations.contextChanges;
          if (records.length < 64) records.push({ at: performance.timeOrigin + performance.now(), changes,
            beforeRevision: before[6], afterRevision: after[6], code: error.code, stack: error.stack });
          throw error;
        }
      };
      const capture = event => {
        if (!event.isTrusted) return;
        const start = performance.now(), type = event.type;
        const button = event.target instanceof Element ? event.target.closest('button') : null;
        const targetId = ['refreshBtn','modalSave','confirmCollection','appDialogOk','appDialogCancel','appDialogClose','appDialogTertiary'].includes(button?.id) ? button.id : '';
        const targetKind = targetId === 'refreshBtn' ? 'refresh' : targetId === 'modalSave' ? 'save' : targetId === 'confirmCollection' ? 'collection'
          : button?.closest('.table-pagination') && /^\d+$/.test(button.textContent.trim()) ? 'pagination'
          : button?.closest('#tableBody') && ['详情','明细'].includes(button.textContent.trim()) ? 'detail'
          : button?.textContent.trim() === '查询' ? 'query' : 'other';
        const metadata = { at: performance.timeOrigin + start, interaction: type, trusted: true, targetId, targetKind };
        const measurement = window.__scaleUiObservations.measurement;
        if (type === 'click' && measurement && !measurement.initialClick) measurement.initialClick = metadata;
        requestAnimationFrame(() => {
          const durationMs = performance.now() - start;
          const observations = window.__scaleUiObservations;
          observations.feedback.push({ ...metadata, durationMs });
          if (observations.feedback.length > 10000) observations.feedback.splice(0, 1000);
        });
      };
      document.addEventListener('input', capture, true); document.addEventListener('click', capture, true);
    });
    if (profileStages) await page.evaluate(() => {
      window.__scaleUiObservations.stages = [];
      for (const name of ['mutateDesktopOrderCreate','mutateOrderPayment','renderTableAndStats','confirmRiskAction','confirmPaymentAction','runModalSave','openPrintPreview','scheduleBootstrapReconciliation']) {
        const original = window[name]; if (typeof original !== 'function') continue;
        window[name] = function(...args) {
          const startedAt = performance.timeOrigin + performance.now();
          const finish = () => { const endedAt = performance.timeOrigin + performance.now(), rows = window.__scaleUiObservations.stages;
            if (rows.length < 512) rows.push({ name, startedAt, endedAt, durationMs: endedAt - startedAt }); };
          let result; try { result = original.apply(this, args); } catch (error) { finish(); throw error; }
          if (result && typeof result.finally === 'function') return result.finally(finish);
          finish(); return result;
        };
      }
    });
    const rendering = await application.evaluate(({ app }) => ({ featureStatus: app.getGPUFeatureStatus() }));
    rendering.mode = softwareRendering ? 'diagnostic-software-override' : 'application-default';
    rendering.configuredDisableGpu = softwareRendering || require('../../src/shared/desktop-rendering').useSoftwareRendering(process.platform, env.BUSINESS_MANAGER_DISABLE_GPU);
    return { application, page, memory, pageErrors, sessionRoot, rendering, displayState: { ...displayState, ...documentState }, startup: { startedAt, durationMs, withinLimit: durationMs <= LIMITS.startupMs },
      async close() { try { await memory.stop(); } finally { await application.close(); } } };
  } catch (error) {
    try { if (page) await page.screenshot({ path: path.join(sessionRoot, 'startup-failure.png') }); } catch {}
    try { await memory?.stop(); } finally { await application.close().catch(() => {}); } throw error;
  }
}
async function navigate(page, moduleId) {
  const target = page.locator('.menu-item[data-module-id="' + moduleId + '"]');
  const group = page.locator('.group').filter({ has: target });
  if (await group.locator('.group-title').getAttribute('aria-expanded') !== 'true') {
    await group.locator('.group-title').click();
  }
  await group.locator('.group-title[aria-expanded="true"]').waitFor({ state: 'visible' });
  await group.locator('.menu-list:not(.hidden)').waitFor({ state: 'visible' });
  await target.click();
  await page.waitForFunction(id => document.querySelector('.menu-item.active')?.dataset.moduleId === id, moduleId);
  await page.waitForFunction(() => document.querySelector('.page')?.getAttribute('aria-busy') !== 'true');
  await page.locator('#tableBody tr').first().waitFor({ state: 'visible' });
}
async function nextPaint(page) {
  return page.evaluate(timeoutMs => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Following visible paint was not observed before the UI deadline')), timeoutMs);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      const at = performance.timeOrigin + performance.now();
      window.__scaleUiPaintState = { at, visibility: document.visibilityState, focused: document.hasFocus() };
      resolve(at);
    }));
  }), LIMITS.maximumMs);
}
async function waitForBackdropHidden(page, selector) {
  await page.waitForFunction(selector => {
    const node = document.querySelector(selector);
    if (!node) return true;
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return style.visibility === 'hidden' || style.visibility === 'collapse' || rect.width === 0 || rect.height === 0;
  }, selector);
}
async function waitForDialogReady(page, expectedTitle, buttonId = 'appDialogOk') {
  const expected = expectedTitle instanceof RegExp ? { pattern: expectedTitle.source, flags: expectedTitle.flags } : { title: String(expectedTitle) };
  await page.waitForFunction(({ expected, buttonId }) => {
    const backdrop = document.getElementById('appDialogBackdrop'), title = document.getElementById('appDialogTitle'), button = document.getElementById(buttonId);
    if (!backdrop || !title || !button || !backdrop.contains(button) || button.disabled) return false;
    const rect = button.getBoundingClientRect(), style = getComputedStyle(button);
    if (!rect.width || !rect.height || style.visibility !== 'visible') return false;
    return expected.title === undefined ? new RegExp(expected.pattern, expected.flags).test(title.textContent) : title.textContent === expected.title;
  }, { expected, buttonId });
}
async function focusSession(session) {
  await session.application.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === url);
    if (!window) throw new Error('Measured application window is missing');
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
  }, session.page.url());
  await session.page.bringToFront();
  return session.page.evaluate(() => ({ visibility: document.visibilityState, focused: document.hasFocus() }));
}
async function closeModal(page) {
  const close = page.locator('#modalClose');
  if (await close.isVisible()) { await close.click(); await waitForBackdropHidden(page, '#modalBackdrop'); }
}
async function tableSnapshot(page) {
  return page.evaluate(() => ({ title: document.querySelector('#pageTitle')?.textContent?.trim(),
    headers: [...document.querySelectorAll('#tableHead th')].map(node => node.textContent.trim()),
    rows: [...document.querySelectorAll('#tableBody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent.trim())),
    totalText: document.querySelector('.table-pagination-total')?.textContent, page: document.querySelector('.table-pagination button.active')?.textContent,
    error: document.querySelector('.database-query-error')?.textContent || null }));
}
module.exports = { LIMITS, epoch, elapsed, percentile, delay, launchSession, navigate, nextPaint, waitForBackdropHidden, waitForDialogReady, focusSession, closeModal, tableSnapshot, startMemorySampling, windowsProcessTree, startWindowsProcessTreeSampling };
