'use strict';
// Source-bound renderer owner controls. No Electron or SQLite is launched.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const vm = require('node:vm'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
const repo = path.resolve(arg('--repo') || path.join(__dirname, '..'));
const sourcePath = path.resolve(arg('--source') || path.join(repo, 'src/renderer/app.js'));
const output = path.resolve(arg('--output') || fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'business-manager-customer-owner-')));
fs.mkdirSync(output, { recursive: true });
assert(!fs.existsSync(path.join(output, 'result.json')), 'Use a fresh output directory');
const helpers = require(path.join(repo, 'scripts/test-paths.js'));
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const helperPath = path.join(repo, 'scripts/test-paths.js');
const before = { source: sha(sourcePath), test: sha(__filename), helper: sha(helperPath) };
const source = fs.readFileSync(sourcePath, 'utf8'), cases = [];
let declarations, ranges, harnessError = null;
const EXPECTED_CASES = 71;
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function check(id, action) {
  try { const details = await action(); cases.push({ id, passed: true, details }); }
  catch (error) { cases.push({ id, passed: false, error: error?.stack || String(error) }); }
}
const actual = name => {
  const rows = declarations.filter(node => node.type === 'FunctionDeclaration' ? node.id?.name === name
    : node.type === 'VariableDeclaration' && node.declarations.some(row => row.id?.name === name));
  assert.equal(rows.length, 1, 'Expected exactly one original top-level declaration: ' + name);
  return source.slice(rows[0].start, rows[0].end);
};
const extracted = ['USER_DISABLED_STATUS_ALIASES', 'normalizedStatusText', 'userStatusDisabled', 'normalizeUserStatus',
  'normalizeMobileLoginRecord', 'normalizeData', 'currentUserIsUsableInData', 'syncCurrentUserAfterDataReplace',
  'mergeRowsById', 'applyDatabaseDelta', 'mutationResultNeedsBootstrap', 'applyDatabaseMutationResult',
  'mutateDesktopCustomerSave', 'resetDialogGoodsLoadState', 'openCustomerEditor', 'runModalSave'];
function runtime({ mode = 'delta', sharedUser = false, status = '启用' } = {}) {
  const reply = deferred(), submissions = [], committed = [], toasts = [], paints = [], storage = [], renameCalls = [];
  const user = { id: 1, username: 'admin', roleId: 1, role: '管理员', status };
  const state = { currentUser: sharedUser ? user : plain(user), modal: null, openTabs: [], data: {
    users: [user], customers: [], roles: [{ id: 1, name: '管理员', code: 'admin', permissions: ['customerManage', 'orderManage'],
      scope: '指定销售代表', dataScopeSalesReps: ['销售甲', '销售乙'], dataScopeFinanceAccounts: [3, 2] }],
    settings: { ledgerGeneration: 'ledger-a', systemAdminRoleId: 0 }, __revision: 1 } };
  const saveButton = { disabled: false }, initialUser = state.currentUser;
  const ctx = vm.createContext({ state, rendererDatabaseEpoch: 2, modalLifecycleSequence: 0,
    pendingRendererDatabaseQueries: new Map(), dialogGoodsIdsLoadPromises: new Map(), dialogGoodsSuggestionCache: new Map(), dialogGoodsSuggestionPromises: new Map(),
    window: { desktopAPI: { mutateDatabase: async payload => { submissions.push(plain(payload)); return reply.promise; } } },
    localStorage: { setItem: (...args) => storage.push(args), removeItem: (...args) => storage.push(args) }, loadOpenTabs() {},
    text: value => String(value ?? ''), clone: plain, DEFAULT_MOBILE_PASSWORD: '123456',
    entitySchemas: Object.fromEntries(['customers', 'users', 'roles', 'orders', 'returns', 'goods', 'inventoryMoves', 'sampleRecords', 'salesReps', 'configs'].map(key => [key, { title: '客户' }])),
    salesRepNameOptions: () => ['销售甲', '销售乙'], sameSalesRepName: (a, b) => a === b, sameCustomerName: (a, b) => a === b,
    onboardingSandboxActive: () => false, coerceRecord: (_entity, row) => row,
    applyMobileCredentialFields: async () => true, customerRenameBlockReasonWithDatabase: async (...args) => { renameCalls.push(args); return ''; },
    openModal: (title, fields, row) => { state.modal = { title, fields, draft: plain(row) }; ctx.modalLifecycleSequence++; saveButton.disabled = false; },
    closeModal: () => { state.modal = null; ctx.modalLifecycleSequence++; },
    showToast: message => toasts.push(message), render: () => paints.push('render'), $: () => saveButton,
    validateModalRequiredFields: () => '', appAlert: async message => toasts.push(message),
    boundRuntimeCache() {}, boundRuntimeCaches() {}, deleteRowsById() {}, deleteRowsByField() {}, mergeRowsByField() {}, prependRowsById() {}, applyRowOrderById() {},
    ensureDefaultConfigs() {}, normalizeSettings() {}, ensureDefaultDictionaries() {}, moneyV2: () => false,
    formatDateTime: value => value, nowDateTime: () => '2026-11-14 00:00:00', invalidateFinancialOrderCache() {}, applyCompanyBranding() {},
    allRendererPermissionIds: () => ['customerManage', 'orderManage'], invalidateMutationCaches() {}, scheduleBootstrapReconciliation() {},
    mergeBootstrapData: bootstrap => { state.data = bootstrap; vm.runInContext('normalizeData();syncCurrentUserAfterDataReplace()', ctx); },
    appendRecordAudit() {}, nextEntityId: () => 2, persist: () => reply.promise
  });
  vm.runInContext(extracted.map(actual).join('\n'), ctx);
  const open = () => vm.runInContext('openCustomerEditor({id:"customerManage",entity:"customers"})', ctx);
  open(); const editor = state.modal;
  const save = () => { ctx.value = { name: '客户甲', phone: '123', address: '地址', salesRep: '销售甲', mobileEnabled: 1, mobilePassword: '123456' };
    return vm.runInContext('runModalSave(value)', ctx); };
  const commit = () => {
    assert.equal(submissions.length, 1, 'Real source must submit exactly one action');
    const row = { id: 2, name: '客户甲', salesRep: '销售甲', mobileEnabled: true };
    committed.push(plain(row));
    const result = { revision: 2, result: { row } };
    if (mode === 'delta') result.delta = { customers: { upsert: [row] } };
    else result[mode] = { ...state.data, __revision: 2, customers: [row], users: plain(state.data.users), roles: plain(state.data.roles) };
    reply.resolve(result);
  };
  const boundary = name => {
    if (name === 'id') state.currentUser.id = 2;
    if (name === 'username') state.currentUser.username = 'other';
    if (name === 'roleId') { state.currentUser.roleId = 2; state.data.roles.push({ ...plain(state.data.roles[0]), id: 2 }); }
    if (name === 'roleName') { state.currentUser.role = '新角色'; state.data.roles[0].name = '新角色'; }
    if (name === 'status') state.currentUser.status = '禁用';
    if (['id', 'username', 'roleId', 'roleName', 'status'].includes(name)) state.data.users = [plain(state.currentUser)];
    if (name === 'permissions') state.data.roles[0].permissions = ['orderManage'];
    if (name === 'scope') state.data.roles[0].scope = '无业务数据';
    if (name === 'salesScope') state.data.roles[0].dataScopeSalesReps = ['销售乙'];
    if (name === 'financeScope') state.data.roles[0].dataScopeFinanceAccounts = [3];
    if (name === 'adminRole') state.data.settings.systemAdminRoleId = 2;
    if (name === 'databaseEpoch') vm.runInContext('resetDialogGoodsLoadState()', ctx);
    if (name === 'ledger') state.data.settings.ledgerGeneration = 'ledger-b';
    if (name === 'lifecycle') ctx.modalLifecycleSequence++;
    if (name === 'closeReopen') { ctx.closeModal(); open(); state.modal.draft.name = '客户乙'; state.modal.saving = true; saveButton.disabled = true; }
    if (name === 'logoutRelogin') { state.currentUser = null; vm.runInContext('resetDialogGoodsLoadState()', ctx); state.currentUser = plain(initialUser); }
  };
  return { ctx, state, reply, submissions, committed, toasts, paints, storage, renameCalls, saveButton, initialUser, editor, open, save, commit, boundary };
}
async function drain() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
const boundaries = ['id', 'username', 'roleId', 'roleName', 'status', 'permissions', 'scope', 'salesScope', 'financeScope', 'adminRole',
  'databaseEpoch', 'ledger', 'lifecycle', 'closeReopen', 'logoutRelogin'];
helpers.withTimeout((async () => {
  const parserDirectory = path.join(repo, 'cloud/site/node_modules/vitest/dist/chunks');
  const parserNames = fs.readdirSync(parserDirectory).filter(name => /^acorn\..+\.js$/.test(name));
  assert.equal(parserNames.length, 1, 'Expected existing parser only');
  const parse = (await import(pathToFileURL(path.join(parserDirectory, parserNames[0])).href)).p;
  declarations = parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true }).body;
  ranges = extracted.map(name => { actual(name); const node = declarations.find(item => item.type === 'FunctionDeclaration' ? item.id?.name === name
    : item.type === 'VariableDeclaration' && item.declarations.some(row => row.id?.name === name)); return { name, start: node.loc.start.line, end: node.loc.end.line }; });
  await check('source-top-level-chain-and-original-guards', () => {
    for (const name of extracted) actual(name);
    assert(actual('mutateDesktopCustomerSave').includes('applyDatabaseMutationResult(result)'));
    assert(actual('applyDatabaseMutationResult').includes('applyDatabaseDelta(result.delta)'));
    assert(actual('applyDatabaseDelta').includes('syncCurrentUserAfterDataReplace()'));
    assert(actual('syncCurrentUserAfterDataReplace').includes('state.currentUser = importedUser'));
    assert(actual('runModalSave').includes('await modal.onSave(value)'));
    return { functions: ranges };
  });
  for (const sharedUser of [true, false]) await check('current-committed-delta-sharedUser-' + sharedUser + '-closes', async () => {
    const h = runtime({ sharedUser }), pending = h.save(); await drain(); h.commit(); await pending;
    assert.equal(h.committed.length, 1); assert.equal(h.state.data.customers[0].id, 2); assert.equal(h.state.data.__revision, 2);
    assert.equal(h.state.currentUser, h.state.data.users[0]); assert.equal(h.state.modal, null); assert.deepEqual(h.paints, ['render']);
    assert.equal(h.submissions[0].action, 'desktop-customer-save'); assert.equal(h.submissions[0].meta.baseRevision, 1);
    return { sameObjectAfter: h.initialUser === h.state.currentUser, committed: true, modalClosed: true };
  });
  for (const mode of ['state', 'bootstrap']) await check('current-committed-' + mode + '-closes', async () => {
    const h = runtime({ mode }), pending = h.save(); await drain(); h.commit(); await pending;
    assert.equal(h.state.modal, null); assert.equal(h.state.data.customers[0].id, 2); assert.equal(h.state.currentUser, h.state.data.users[0]);
  });
  await check('equivalent-role-and-user-clones-reordered-sets-close', async () => {
    const h = runtime(), pending = h.save(); await drain();
    h.state.data.roles = plain(h.state.data.roles); h.state.data.roles[0].permissions.reverse(); h.state.data.roles[0].permissions.push('customerManage');
    h.state.data.roles[0].dataScopeSalesReps.reverse(); h.state.data.roles[0].dataScopeFinanceAccounts = ['2', '3', '2'];
    h.state.currentUser = plain(h.state.currentUser); h.state.data.users = [plain(h.state.currentUser)]; h.commit(); await pending;
    assert.equal(h.state.modal, null); assert.deepEqual(h.paints, ['render']);
  });
  await check('enabled-status-normalization-does-not-invalidate-owner', async () => {
    const h = runtime({ status: 'active' }), pending = h.save(); await drain(); h.commit(); await pending;
    assert.equal(h.state.currentUser.status, '启用'); assert.equal(h.state.modal, null);
  });
  for (const phase of ['credential', 'rename']) await check('same-identity-refresh-during-' + phase + '-continues', async () => {
    const h = runtime(), gate = deferred();
    if (phase === 'credential') h.ctx.applyMobileCredentialFields = () => gate.promise;
    else h.ctx.customerRenameBlockReasonWithDatabase = () => gate.promise;
    const pending = h.save(); await drain(); assert.equal(h.submissions.length, 0);
    vm.runInContext('syncCurrentUserAfterDataReplace()', h.ctx); assert.notEqual(h.initialUser, h.state.currentUser);
    gate.resolve(phase === 'credential' ? true : ''); await drain(); h.commit(); await pending; assert.equal(h.state.modal, null);
  });
  await check('current-mutation-error-keeps-editor-and-visible-error', async () => {
    const h = runtime(), pending = h.save(); await drain(); assert.equal(h.submissions.length, 1); h.reply.reject(Error('CURRENT_SAVE_FAILURE')); await pending;
    assert.equal(h.state.modal, h.editor); assert.equal(h.editor.saving, false); assert.equal(h.saveButton.disabled, false);
    assert.deepEqual(h.toasts, ['CURRENT_SAVE_FAILURE']); assert.equal(h.committed.length, 0); assert.equal(h.paints.length, 0);
  });
  for (const phase of ['credential', 'rename']) for (const name of boundaries) await check('prewrite-' + phase + '-' + name + '-cancels', async () => {
    const h = runtime(), gate = deferred();
    if (phase === 'credential') h.ctx.applyMobileCredentialFields = () => gate.promise;
    else h.ctx.customerRenameBlockReasonWithDatabase = () => gate.promise;
    const pending = h.save(); await drain(); assert.equal(h.submissions.length, 0); h.boundary(name); const owner = h.state.modal;
    gate.resolve(phase === 'credential' ? true : ''); await drain();
    if (h.submissions.length) h.commit();
    await pending;
    assert.equal(h.submissions.length, 0); assert.equal(h.committed.length, 0); assert.equal(h.state.modal, owner);
    assert.equal(h.paints.length, 0); assert.equal(h.toasts.length, 0);
    if (phase === 'credential') assert.equal(h.renameCalls.length, 0, 'Cancelled credential await must not enter the next query');
    if (name === 'closeReopen') { assert.equal(owner.draft.name, '客户乙'); assert.equal(owner.saving, true); assert.equal(h.saveButton.disabled, true); }
  });
  for (const failed of [false, true]) for (const name of boundaries) await check('postwrite-' + (failed ? 'failure' : 'commit') + '-' + name + '-retains-owner', async () => {
    const h = runtime(), pending = h.save(); await drain(); assert.equal(h.submissions.length, 1); h.boundary(name); const owner = h.state.modal;
    if (failed) h.reply.reject(Error('STALE_SAVE_FAILURE')); else h.commit(); await pending;
    assert.equal(h.submissions.length, 1); assert.equal(h.committed.length, failed ? 0 : 1); assert.equal(h.state.modal, owner);
    assert.equal(h.paints.length, 0); assert.equal(h.toasts.length, 0);
    if (name === 'closeReopen') { assert.equal(owner.draft.name, '客户乙'); assert.equal(owner.saving, true); assert.equal(h.saveButton.disabled, true); }
  });
  await check('no-session-owner-cannot-submit', async () => {
    const h = runtime(); h.state.currentUser = null; h.open(); const owner = h.state.modal, pending = h.save(); await drain();
    if (h.submissions.length) h.commit();
    await pending;
    assert.equal(h.submissions.length, 0); assert.equal(h.state.modal, owner); assert.equal(h.paints.length, 0);
  });
})(), 30000).catch(error => { harnessError = error?.stack || String(error); process.exitCode = 1; }).finally(() => {
  const after = { source: sha(sourcePath), test: sha(__filename), helper: sha(helperPath) };
  const sourceFrozen = Object.keys(before).every(key => before[key] === after[key]);
  const complete = cases.length === EXPECTED_CASES && !harnessError;
  const passed = cases.filter(row => row.passed).length, failed = cases.length - passed;
  if (!complete || !sourceFrozen || failed) process.exitCode = 1;
  const result = { author: '/root/remaining_test_review', implementationAuthor: true, sourcePath, before, after, sourceFrozen,
    expectedCases: EXPECTED_CASES, complete, passed, failed, cases, harnessError, ranges,
    qualification: 'Original top-level renderer functions including mutate/applyResult/applyDelta/normalize/sync/runModalSave execute in isolated IPC and DOM fixtures. Committed IPC is a model; no GUI or SQLite execution, no full-module new reading claim.' };
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ output, passed, failed, complete, sourceFrozen, harnessError }));
}).catch(error => { process.exitCode = 1; console.error(error?.stack || String(error)); });
