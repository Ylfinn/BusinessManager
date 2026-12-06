"use strict";
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const names = ['rendererDatabaseContextKey', 'assertRendererDatabaseContext', 'estimateRuntimeCacheBytes', 'boundRuntimeCache', 'queryRendererDatabase', 'queryAllDatabaseListRows', 'orderListUsesSummary', 'databaseListReportRows', 'databaseStatsReportRows',
  'hydrateDatabaseSuggestionValues', 'scheduleDatabaseSuggestionValues', 'attachDatabaseSuggestionValues', 'isSystemAdminRoleRecord', 'importData', 'auditActionFilterValues'];
const functions = names.map(name => {
  const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'));
  assert(found, name + ' must exist'); return found[0];
});
const cache = source.match(/const RENDERER_RUNTIME_CACHE_LIMITS = Object\.freeze\(\{[^]*?\}\);/); assert(cache);
const byteCache = source.match(/const RENDERER_RUNTIME_CACHE_BYTE_LIMITS = Object\.freeze\(\{[^]*?\}\);/); assert(byteCache);
const state = { currentUser: { id: 1 }, fullDataLoaded: false, data: { settings: { ledgerGeneration: 'renderer-test' }, __revision: 1 }, modal: null };
const window = { desktopAPI: {}, setTimeout, clearTimeout };
const context = { state, window, console, Date, setTimeout, clearTimeout, DEFAULT_TABLE_PAGE_SIZE: 30,
  pendingRendererDatabaseQueries: new Map(), rendererDatabaseEpoch: 0, onboardingSandboxActive: () => false, moneyV2: () => true,
  text: value => String(value ?? ''), uniqueValues: values => [...new Set(values)],
  databaseReportListFilters: (_module, filters) => filters, databaseReportStatsFilters: (_module, filters) => filters,
  reportRowsWithTotal: (rows, total) => ({ rows, total }) };
vm.createContext(context); vm.runInContext(cache[0] + '\n' + byteCache[0] + '\n' + functions.join('\n'), context);
const tick = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  state.data.settings.systemAdminRoleId = 1;
  assert.equal(context.isSystemAdminRoleRecord(null), false, 'A missing role must remain non-admin without crashing the editor');
  assert.equal(context.isSystemAdminRoleRecord(), false);
  assert.equal(context.isSystemAdminRoleRecord({ id: 1 }), true);
  assert.equal(context.isSystemAdminRoleRecord({ id: 2 }), false);
  state.data.auditActionTypes = ['订单收款', '早期动作'];
  state.data.auditLog = [{ action: '销售代表编辑' }, { action: '订单收款' }];
  assert.deepEqual([...context.auditActionFilterValues()].sort(), ['订单收款', '早期动作', '销售代表编辑'].sort(), 'New actions in bounded audit rows supplement the global action metadata without dropping older actions');
  state.data.orders = Array.from({ length: 1000 }, (_, index) => ({ id: index + 1 }));
  state.modal = { row: { id: 950 } };
  context.boundRuntimeCache('orders', [{ id: 1000 }]);
  assert.equal(state.data.orders.length, 300); assert(state.data.orders.some(row => row.id === 950)); assert(state.data.orders.some(row => row.id === 1000));
  state.data.orders = Array.from({ length: 40 }, (_, index) => ({ id: index + 1, detail: 'x'.repeat(1024 * 1024) }));
  state.modal = { row: state.data.orders[38] };
  context.boundRuntimeCache('orders', [state.data.orders[39]]);
  assert(state.data.orders.length < 40, 'Byte limits apply even below the row-count limit');
  assert(Buffer.byteLength(JSON.stringify(state.data.orders)) < 32 * 1024 ** 2);
  assert(state.data.orders.some(row => row.id === 39) && state.data.orders.some(row => row.id === 40));
  assert.equal(state.modal.row.detail.length, 1024 * 1024, 'Cache eviction must not truncate the active document');
  state.fullDataLoaded = true; state.data.orders = Array.from({ length: 400 }, (_, id) => ({ id: id + 1 }));
  context.boundRuntimeCache('orders'); assert.equal(state.data.orders.length, 400, 'Offline rehearsal is not truncated'); state.fullDataLoaded = false;
  let calls = [], release;
  window.desktopAPI.queryDatabaseList = options => { calls.push(options); return new Promise(resolve => { release = resolve; }); };
  const one = context.queryRendererDatabase('queryDatabaseList', { module: 'orderManage', page: 1 });
  const two = context.queryRendererDatabase('queryDatabaseList', { module: 'orderManage', page: 1 });
  assert.equal(one, two); await tick(); assert.equal(calls.length, 1); release({ rows: [] }); await one;
  assert.equal(context.pendingRendererDatabaseQueries.size, 0);
  calls = [];
  window.desktopAPI.queryDatabaseList = async options => { calls.push(options); return { rows: Array.from({ length: options.pageSize }, (_, id) => ({ id })), total: 1000000 }; };
  window.desktopAPI.queryDatabaseStats = window.desktopAPI.queryDatabaseList;
  const report = await context.databaseListReportRows('orderManage'); assert.equal(calls.length, 1); assert.equal(calls[0].pageSize, 30); assert.equal(report.total, 1000000);
  const stats = await context.databaseStatsReportRows('customerAccounts'); assert.equal(calls[1].pageSize, 30); assert.equal(stats.rows.length, 30);
  await assert.rejects(context.queryAllDatabaseListRows('orderManage'), /必须指定分页范围/);
  let pageCalls = 0;
  window.desktopAPI.queryDatabaseList = async options => { pageCalls++; return { rows: [{ id: options.page * 2 - 1 }, { id: options.page * 2 }], page: options.page, pageSize: 2, total: 6, pageCount: 3 }; };
  const bounded = await context.queryAllDatabaseListRows('goodsMaintain', {}, { pageSize: 2, maxRows: 3 }); assert.equal(bounded.rows.length, 3); assert.equal(pageCalls, 2);
  window.desktopAPI.queryDatabaseList = async options => ({ rows: [{ id: 1 }, { id: 2 }], page: options.page, pageSize: 2, total: options.page === 1 ? 6 : 5, pageCount: 3 });
  await assert.rejects(context.queryAllDatabaseListRows('goodsMaintain', {}, { pageSize: 2, maxRows: 6 }), /数据数量已变化/);
  const input = { __smartControl: true, isConnected: true, value: 'A', __smartOptions: [], events: [],
    addEventListener(name, callback) { this.events.push([name, callback]); }, __setSmartOptions(values) { this.values = values; } };
  const requests = [];
  window.desktopAPI.queryDatabaseList = options => new Promise(resolve => requests.push({ options, resolve }));
  context.attachDatabaseSuggestionValues('orderManage', ['orderNo'], input); assert.equal(requests.length, 0); assert.equal(input.events.length, 3);
  const old = context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input);
  const duplicate = context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input); await tick(); assert.equal(requests.length, 1);
  input.value = 'B'; const fresh = context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input); await tick(); assert.equal(requests.length, 2);
  requests[1].resolve({ suggestions: ['B-new'] }); await fresh;
  requests[0].resolve({ suggestions: ['A-stale'] }); await Promise.all([old, duplicate]); assert.deepEqual([...input.values], ['B-new']);
  await context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input); assert.equal(requests.length, 2, 'Focus and pointer repeat reuses a fresh suggestion result');
  input.value = 'C'; const detached = context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input); await tick(); input.isConnected = false;
  requests[2].resolve({ suggestions: ['C-stale'] }); await detached; assert.deepEqual([...input.values], ['B-new']);
  input.isConnected = true; input.value = 'D';
  const oldIdentity = context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input); await tick();
  const previousUser = state.currentUser; state.currentUser = { id: 2, roleId: 9 };
  requests[3].resolve({ suggestions: ['D-stale-account'] }); await oldIdentity;
  assert.deepEqual([...input.values], ['B-new'], 'A surviving toolbar control cannot accept suggestions from an earlier account or role');
  state.currentUser = previousUser; input.value = 'E';
  const oldGeneration = context.hydrateDatabaseSuggestionValues('orderManage', ['orderNo'], input); await tick();
  state.data.settings.ledgerGeneration = 'replacement-ledger'; context.rendererDatabaseEpoch++;
  requests[4].resolve({ suggestions: ['E-stale-ledger'] }); await oldGeneration;
  assert.deepEqual([...input.values], ['B-new'], 'A replaced ledger invalidates in-flight suggestions even if its input is retained');
  const seededInput = { __smartControl: true, isConnected: true, value: '', __smartOptions: [{ value: 'prior-account-seed' }], __setSmartOptions(values) { this.values = values; } };
  const firstSeeds = context.hydrateDatabaseSuggestionValues('orderManage', ['customer'], seededInput); await tick();
  requests[5].resolve({ suggestions: ['first-account-value'] }); await firstSeeds;
  state.currentUser = { id: 3, roleId: 10 };
  const nextSeeds = context.hydrateDatabaseSuggestionValues('orderManage', ['customer'], seededInput); await tick();
  requests[6].resolve({ suggestions: ['new-account-value'] }); await nextSeeds;
  assert.deepEqual([...seededInput.values], ['new-account-value'], 'An earlier account seed cannot be blended into a fresh authorized response');
  state.currentUser = previousUser;
  const cloud = {}; vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/cloud-pages.js'), 'utf8'), { window: cloud });
  const pending = cloud.RendererCloudPages.restoreConfirmation({ restoreConfirmation: { id: 'a', status: 'pending', localState: 'restored' } });
  assert(pending.message.includes('账本已恢复，云端确认待重试')); assert(pending.retryAllowed);
  const uncommitted = cloud.RendererCloudPages.restoreConfirmation({ id: 'b', status: 'pending', localState: 'awaiting-local-commit' });
  assert(!uncommitted.message.includes('账本已恢复')); assert(!uncommitted.retryAllowed);
  assert(!cloud.RendererCloudPages.restoreConfirmation({ status: 'confirmed' }).pending);
  let imports = 0; const notices = [], confirmations = [];
  Object.assign(context, { BACKUP_REQUIRED_ARRAY_KEYS: ['orders'], BACKUP_OPTIONAL_ARRAY_KEYS: [],
    runtimeDataCount: () => 1000000, backupSummaryText: value => String(value.orders),
    confirmRiskAction: async message => { confirmations.push(message); return true; },
    load: async () => { throw new Error('Synthetic bootstrap refresh failed'); }, showToast: message => notices.push(message) });
  window.desktopAPI.selectImportPreview = async () => ({ canCommit: true, previewToken: 'preview', report: { fileName: 'synthetic.json', after: { orders: 35 }, commissionIncluded: true } });
  window.desktopAPI.commitImport = async () => { imports++; return { __revision: 2 }; };
  state.fullDataLoaded = true;
  assert.equal(await context.importData(), true, 'A completed import must not be reported as a failed write when only refresh fails');
  assert.equal(imports, 1); assert.equal(state.fullDataLoaded, false);
  assert(confirmations[0].includes('1000000'), 'Import confirmation uses authoritative counts');
  assert(notices[0].startsWith('备份已导入，界面刷新未完成')); assert(notices[0].includes('无需再次导入'));
  console.log('RENDERER_QUERY_CONTRACT_PASS (bounded caches and report pages, coalescing, suggestion race/dedup/lazy load, null-role guard, restore/import acknowledgement states)');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
