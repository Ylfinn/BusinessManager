'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const { withTimeout } = require('./test-paths');
const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const extract = (source, name) => { const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}')); assert(found, name); return found[0]; };
let instant = '2026-10-14T18:00:00.000Z';
class Clock extends Date { constructor(...args) { super(...(args.length ? args : [instant])); } static now() { return Date.parse(instant); } }
const context = { Date: Clock, Intl, Set, console, require: name => name === './shared/business-time' ? require('../src/shared/business-time') : require(name),
  currentState: { __runtimeOnly: true, settings: { commissionBusinessTimeZone: 'Africa/Lagos', systemAdminRoleId: 1 } }, currentRevision: 7,
  BOOTSTRAP_STATE_ARRAYS: ['users','roles','configs','devices','salesReps','goodsCategories','dictionaries','auditLog'], QUERY_PERMISSION_ALIASES: { financialAdjustments: ['financeEntry'] },
  clone: value => JSON.parse(JSON.stringify(value)), desktopSalesRepScope: () => null,
  stateForDesktopSession: (_session, source) => source, sanitizeSensitivePayload: value => value,
  queryDatabaseBootstrap: async () => ({ settings: {}, counts: { orders: 35 } }), queryOnboardingState: async () => ({ status: 'completed' }),
  state: { currentUser: { id: 2 }, data: { settings: {}, users: [], roles: [] }, filters: {}, filterDrafts: {} },
  nowDateTime: () => require('../src/shared/business-time').businessDateTime(new Clock(), 'Asia/Shanghai').dateTime,
  normalizeData() {}, syncCurrentUserAfterDataReplace() {}, boundRuntimeCache() {},
  window: {}, RENDERER_RUNTIME_CACHE_LIMITS: {}, resetDialogGoodsLoadState() {} };
vm.createContext(context);
vm.runInContext(extract(main, 'bootstrapForDesktopSession') + '\n' + ['commissionBusinessDate','defaultFilterValue','mergeBootstrapData','ensureDefaultFilters'].map(name => extract(renderer, name)).join('\n'), context);
withTimeout((async () => {
  const limited = { user: { id: 2 }, access: { admin: false, permissions: new Set(['orderManage']) } };
  const bootstrap = await context.bootstrapForDesktopSession(limited);
  assert.equal(bootstrap.businessTimeZone, 'Africa/Lagos');
  assert.equal(bootstrap.settings.commissionBusinessTimeZone, undefined, 'Order readers need no config permission to receive the trusted business clock');
  context.mergeBootstrapData(bootstrap, { normalize: false });
  assert.equal(context.nowDateTime().slice(0, 10), '2026-10-15');
  assert.equal(context.defaultFilterValue({ id: 'orderManage' }, '开始日期'), '2026-10-14');
  assert.equal(context.defaultFilterValue({ id: 'orderManage' }, '结束日期'), '2026-10-14');
  instant = '2026-10-14T08:00:00.000Z';
  assert.equal(context.defaultFilterValue({ id: 'orderManage' }, '开始日期'), '2026-10-14');
  context.currentState.settings.commissionBusinessTimeZone = 'Asia/Shanghai';
  instant = '2026-10-14T18:00:00.000Z';
  context.mergeBootstrapData(await context.bootstrapForDesktopSession(limited), { normalize: false });
  assert.equal(context.defaultFilterValue({ id: 'orderManage' }, '开始日期'), '2026-10-15');
  const mod = { id: 'orderManage', filters: ['开始日期','结束日期'] };
  context.state.filters.orderManage = { '开始日期': '2024-02-01', '结束日期': '2024-02-29' };
  context.state.filterDrafts.orderManage = { ...context.state.filters.orderManage };
  context.currentState.settings.commissionBusinessTimeZone = 'Africa/Lagos';
  context.mergeBootstrapData(await context.bootstrapForDesktopSession(limited), { normalize: false });
  context.ensureDefaultFilters(mod);
  assert.equal(context.state.filters.orderManage['开始日期'], '2024-02-01');
  assert.equal(context.state.filterDrafts.orderManage['结束日期'], '2024-02-29');
  delete context.currentState.settings.commissionBusinessTimeZone;
  assert.equal((await context.bootstrapForDesktopSession(limited)).businessTimeZone, 'Africa/Lagos');
  context.currentState.settings.commissionBusinessTimeZone = 'Invalid/ReviewZone';
  await assert.rejects(context.bootstrapForDesktopSession(limited), /time zone|Time zone/);
  console.log('ORDER_BUSINESS_DATE_DEFAULT_TEST_PASS (Shanghai/Lagos crossed day and same day, least-privilege bootstrap, custom dates retained, validated Lagos default)');
})(), 30000).catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
