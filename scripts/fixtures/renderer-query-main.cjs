"use strict";
const fs = require('node:fs'), path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const project = path.resolve(__dirname, '../..');
const root = process.env.BUSINESS_MANAGER_RENDERER_TEST_ROOT;
if (!root || !path.isAbsolute(root) || !fs.existsSync(path.join(root, 'business-manager.sqlite'))) throw new Error('Synthetic renderer database is required');
for (const [name, leaf] of Object.entries({ userData: 'electron', sessionData: 'chrome', temp: 'temp', documents: 'documents', desktop: 'desktop', downloads: 'downloads', logs: 'logs' })) {
  const target = path.join(root, leaf); fs.mkdirSync(target, { recursive: true }); app.setPath(name, target);
}
app.setAppPath(project);
process.env.BUSINESS_MANAGER_USER_DATA = root;
const wire = require('../../src/shared/money-wire');
const trace = globalThis.__rendererQueryTrace = { calls: [], active: 0, restoreConfirmations: [], cancelledTaskIds: [], automaticRetries: 0, holdOrderQueries: false, orderQueryWaiters: [], revision: 1, importCount: 0,
  holdSizeSuggestions: false, sizeSuggestionWaiters: [],
  holdPendingOrderQueries: false, pendingOrderQueryWaiters: [], holdBootstrap: false, bootstrapWaiters: [],
  automaticBackupStatus: { status: 'failed', phase: 'failed', lastSuccessful: { date: '2026-10-10', bytes: 2048 }, availableBytes: 5 * 1024 ** 3,
    warnings: ['旧备份清理失败：synthetic file lock'], message: '自动备份所需磁盘空间不足，请释放空间后重试。' } };
app.whenReady().then(async () => {
  const store = require('../../src/store');
  const data = await store.loadState();
  const currency = data.configs.find(row => row.code === 'currency_code')?.value;
  const user = { ...data.users[0] }; delete user.password;
  const serialize = value => data.settings?.amountFormatVersion === 2 ? wire.envelope(value, currency) : value;
  const handle = (channel, fn) => ipcMain.handle(channel, async (_event, value) => {
    const row = { channel, options: value || null, startedAt: performance.now() }; trace.calls.push(row); trace.active++;
    try { return await fn(value); }
    finally { row.elapsedMs = performance.now() - row.startedAt; trace.active--; }
  });
  const bootstrap = async () => {
    if (trace.holdBootstrap) await new Promise(resolve => trace.bootstrapWaiters.push(resolve));
    const value = await store.queryDatabaseBootstrap();
    value.businessTimeZone = data.settings?.commissionBusinessTimeZone || 'Africa/Lagos';
    for (const key of ['customers', 'orders', 'goods', 'returns', 'sampleRecords', 'inventoryMoves', 'stockHistory', 'goodsPriceHistory', 'financialAdjustments']) value[key] = [];
    value.users = value.users.map(row => { const clean = { ...row }; delete clean.password; return clean; });
    value.__revision = trace.revision; value.onboarding = { status: 'completed' };
    return serialize(value);
  };
  handle('cloud:bootstrap', () => ({ active: true, enabled: false, required: false }));
  handle('app:performance-config', () => ({ enabled: false }));
  handle('auth:session', () => ({ authenticated: true, user, revision: trace.revision }));
  handle('auth:bootstrap', () => ({ setupRequired: false, company: { name: 'V2 Test Company' }, cloud: { active: true } }));
  handle('db:bootstrap', bootstrap);
  handle('app:get-state', () => { throw new Error('UNEXPECTED_FULL_STATE_READ'); });
  handle('app:get-mobile-status', () => ({ running: false, urls: [] }));
  handle('app:get-display-metrics', () => ({}));
  handle('update:status', () => ({ status: 'idle', enabled: false }));
  handle('db:query-list', async options => {
    if (trace.holdPendingOrderQueries && options.module === 'orderMoney') await new Promise(resolve => trace.pendingOrderQueryWaiters.push(resolve));
    if (trace.holdSizeSuggestions && options.module === 'goodsMaintain' && options.suggest && options.suggestionFields?.includes('size')) {
      return new Promise(resolve => trace.sizeSuggestionWaiters.push({ options, resolve: value => resolve(serialize(value)) }));
    }
    if (trace.holdOrderQueries && options.module === 'orderManage') await new Promise(resolve => trace.orderQueryWaiters.push(resolve));
    return serialize(await store.queryDatabaseList(options));
  });
  handle('db:query-stats', async options => serialize(await store.queryDatabaseStats(options)));
  handle('db:query-detail', async options => serialize(await store.queryDatabaseDetail(options)));
  handle('db:preview-business-no', options => store.previewBusinessNo(options));
  handle('db:money-migration-list', () => []);
  handle('db:automatic-backup-status', () => trace.automaticBackupStatus);
  handle('db:automatic-backup-retry', () => {
    trace.automaticRetries++;
    trace.automaticBackupStatus = { status: 'completed', phase: 'completed', lastSuccessful: { date: '2026-10-12', bytes: 4096 }, availableBytes: 5 * 1024 ** 3, warnings: [] };
    return { verified: true, skipped: false };
  });
  handle('db:cancel-task', value => { trace.cancelledTaskIds.push(value.taskId); return { cancelled: true }; });
  handle('app:select-import-preview', () => ({ canCommit: true, previewToken: 'synthetic-preview', report: {
    fileName: 'synthetic-backup.json', after: { customers: 2, goods: 1, orders: 35 }, commissionIncluded: true, financeIncluded: true
  } }));
  handle('app:commit-import', () => { trace.importCount++; trace.revision++; return { __revision: trace.revision }; });
  handle('cloud:backup-list', () => ({ backups: [], usedBytes: 0, quotaBytes: 1000000, restoreConfirmations: trace.restoreConfirmations }));
  handle('cloud:restore-package', () => ({ restored: true, restoreConfirmation: { status: 'pending', id: 'synthetic-confirmation', localState: 'restored' } }));
  handle('auth:logout', () => ({ authenticated: false }));
  const window = new BrowserWindow({ width: 1440, height: 960, show: false, webPreferences: {
    preload: path.join(project, 'src/preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true
  } });
  window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    const override = process.env.BUSINESS_MANAGER_RENDERER_APP_SOURCE;
    const sourceUrl = require('node:url').pathToFileURL(path.join(project, 'src/renderer/app.js')).href;
    if (override && details.url === sourceUrl) {
      if (!path.isAbsolute(override) || !fs.existsSync(override)) return callback({ cancel: true });
      return callback({ redirectURL: require('node:url').pathToFileURL(override).href });
    }
    callback({ cancel: /^https?:/i.test(details.url) });
  });
  await window.loadFile(path.join(project, 'src/renderer/index.html'));
}).catch(error => { console.error(error.stack); app.exit(1); });
app.on('window-all-closed', () => app.quit());
