'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const crypto = require('node:crypto'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };
const sourcePath = path.resolve(option('--source') || path.join(__dirname, '../src/main.js'));
const sourceBytes = fs.readFileSync(sourcePath), source = sourceBytes.toString('utf8');
const aiContextPath = path.join(__dirname, '../src/ai-context.js'), aiContext = fs.readFileSync(aiContextPath, 'utf8');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const report = { kind: 'main-ai-notification-context-independent-regression', sourcePath, sourceSha256: hash(sourceBytes),
  aiContextSha256: hash(Buffer.from(aiContext)), guiOpened: false, databaseOpened: false, operatingSystemNotificationsCreated: false, checks: [] };
const failures = [];
function helper(text, name) {
  const found = text.match(new RegExp('function ' + name + '\\([^]*?\\n\\}'));
  assert(found, 'Missing exact source helper ' + name); return found[0];
}
function fixture() {
  const clock = { now: Date.UTC(2026, 10, 7, 12) }, notices = [], sends = [], invalidations = [], effects = [];
  class ClockDate extends Date { static now() { return clock.now; } }
  class Notification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; this.callbacks = {}; notices.push(this); }
    on(event, callback) { this.callbacks[event] = callback; }
    show() {}
  }
  const flags = { destroyed: false, contentsDestroyed: false, focused: false, minimized: true, cloudActive: true };
  const win = { isDestroyed: () => flags.destroyed, isFocused: () => flags.focused, isMinimized: () => flags.minimized,
    restore() { effects.push('restore'); }, show() { effects.push('show'); }, focus() { effects.push('focus'); flags.onFocus?.(); },
    webContents: { id: 17, isDestroyed: () => flags.contentsDestroyed,
      send(channel, payload) { sends.push({ channel, payload }); }, getURL() { return this.mainFrame.url; } } };
  const state = { settings: { systemAdminRoleId: 1, ledgerGeneration: 'notification-ledger-a' }, users: [
    { id: 1, username: 'local-admin', roleId: 1, status: '启用', password: 'admin-credential-fingerprint' },
    { id: 2, username: 'sales-a', roleId: 2, status: '启用', password: 'sales-credential-fingerprint' },
    { id: 3, username: 'restricted-b', roleId: 3, status: '启用', password: 'restricted-credential-fingerprint' }
  ], roles: [
    { id: 1, scope: 'all', permissions: [] },
    { id: 2, scope: 'selected', aiDataPolicy: 'summary', permissions: ['aiAssistant','customerArrears','aiConfig'], dataScopeSalesReps: ['A'], dataScopeFinanceAccounts: [10] },
    { id: 3, scope: 'selected', aiDataPolicy: 'summary', permissions: ['aiAssistant'], dataScopeSalesReps: ['B'], dataScopeFinanceAccounts: [20] }
  ] };
  const context = { Date: ClockDate, crypto, path, pathToFileURL, __dirname: path.resolve(__dirname, '../src'),
    currentState: state, currentRevision: 7, dataReplacementEpoch: 0, dataReplacementInProgress: false, cloudLicenseSuspending: false,
    DESKTOP_SESSION_IDLE_MS: 60000, DESKTOP_SESSION_ABSOLUTE_MS: 3600000,
    Notification, BrowserWindow: { getAllWindows: () => [win] },
    app: { getVersion: () => 'offline-regression' }, isolatedImportPreviews: new Map(),
    desktopStore: { invalidateStoreRequests: value => invalidations.push(value) },
    cancelAiRequestsForSender() {}, sanitizeAiBackupValue: value => value || {},
    cloudService: { status: () => ({ active: flags.cloudActive, enabled: true }), assertActive() {
      if (!flags.cloudActive) throw Object.assign(new Error('Cloud authorization gated'), { code: 'CLOUD_LICENSE_REQUIRED', status: 403 });
      return { active: true };
    } }
  };
  vm.createContext(context);
  const textHelper = aiContext.match(/^function text\(value\) \{[^\n]*\}$/m);
  assert(textHelper, 'Missing actual normalization dependency text'); vm.runInContext(textHelper[0], context);
  for (const name of ['normalizeDataScope','normalizeDataPolicy']) vm.runInContext(helper(aiContext, name), context);
  for (const name of ['authError','allowedRendererUrl','assertTrustedIpcOrigin','userDisabled','roleForDesktopUser','desktopAccessForUser',
    'desktopSalesRepScope','cloudStatusPayload','assertCloudBusinessAccess','desktopAuthenticatedSession','desktopSession','sessionCan','aiEventPermission','filterAiRemindersForSession',
    'canReadAiRestock','aiReminderSettings','aiHistoryAccessFingerprint','databaseReadAccessFingerprint','captureDatabaseReadSession',
    'releaseIsolatedImportPreviews','dispatchAiEvent']) vm.runInContext(helper(source, name), context, { filename: sourcePath + ':' + name });
  const sessionsStart = source.indexOf('const desktopLoginTokens = new Map();');
  const sessionsEnd = source.indexOf('}();', sessionsStart);
  assert(sessionsStart >= 0 && sessionsEnd > sessionsStart, 'Missing actual session map lifecycle');
  vm.runInContext(source.slice(sessionsStart, sessionsEnd + 4) + '\nthis.sessions = desktopSessions;', context);
  win.webContents.mainFrame = { url: context.allowedRendererUrl() };
  const origin = () => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const login = username => {
    const user = state.users.find(row => row.username === username);
    const record = { username, passwordHash: user.password, createdAt: clock.now - 5000, lastSeenAt: clock.now - 5000 };
    context.sessions.set(17, record); return record;
  };
  const record = login('sales-a');
  const event = { type: 'ai-arrears-reminder', severity: 'critical', title: '欠款提醒',
    message: '仅 A 代表可见的客户，欠款 NGN 987654，涉及 12 笔订单。', amount: 987654,
    target: { moduleId: 'customerArrears', customer: 'A 客户', salesRep: 'A' }, currencyCode: 'NGN' };
  return { context, state, clock, flags, notices, sends, invalidations, effects, win, record, event, login, origin,
    dispatch() { context.dispatchAiEvent(event); }, click() { assert.equal(notices.length, 1, 'Expected one deferred mock notification'); notices[0].callbacks.click(); } };
}
function check(name, action) {
  try { const detail = action(); report.checks.push({ name, passed: true, detail }); }
  catch (error) { report.checks.push({ name, passed: false, error: error.message }); failures.push(name + ': ' + error.message); }
}
const rejectedTransitions = [
  ['logout then login as restricted actor', f => { f.context.sessions.delete(17); f.login('restricted-b'); }],
  ['logout then relogin as same actor', f => { f.context.sessions.delete(17); f.login('sales-a'); }],
  ['role loses reminder permission', f => { f.state.roles[1].permissions = ['aiAssistant']; }],
  ['sales scope changes', f => { f.state.roles[1].dataScopeSalesReps = ['B']; }],
  ['finance account scope changes', f => { f.state.roles[1].dataScopeFinanceAccounts = [20]; }],
  ['AI data policy changes', f => { f.state.roles[1].aiDataPolicy = 'none'; }],
  ['current user identity changes', f => { f.state.users[1].id = 22; }],
  ['password reset without changing session record', f => { f.state.users[1].password = 'rotated-credential-fingerprint'; }],
  ['account is disabled', f => { f.state.users[1].status = '禁用'; }],
  ['temporary password must be changed', f => { f.state.users[1].mustChangePassword = true; }],
  ['idle session expires', f => { f.clock.now += 60001; }],
  ['absolute session expires despite fresh activity', f => { f.clock.now += 3600001; f.record.lastSeenAt = f.clock.now; }],
  ['cloud authorization gate', f => { f.flags.cloudActive = false; }],
  ['cloud runtime suspension', f => { f.context.cloudLicenseSuspending = true; }],
  ['ledger generation changes before epoch observation', f => { f.state.settings.ledgerGeneration = 'notification-ledger-b'; }],
  ['replacement epoch changes', f => { f.context.dataReplacementEpoch++; }],
  ['replacement is in progress', f => { f.context.dataReplacementInProgress = true; }],
  ['window is destroyed', f => { f.flags.destroyed = true; }],
  ['web contents are destroyed', f => { f.flags.contentsDestroyed = true; }],
  ['main frame is replaced', f => { f.win.webContents.mainFrame = { url: f.context.allowedRendererUrl() }; }],
  ['renderer navigates to an untrusted URL', f => { f.win.webContents.mainFrame.url = 'https://untrusted.invalid/'; }],
  ['session changes during foreground focus', f => { f.flags.onFocus = () => { f.context.sessions.delete(17); f.login('restricted-b'); }; }]
];
for (const [name, transition] of rejectedTransitions) check('Reject deferred notification: ' + name, () => {
  const f = fixture(); f.dispatch(); transition(f); f.click();
  const leaked = f.sends.filter(item => item.channel === 'app:mobile-event');
  assert.equal(leaked.length, 0, 'A stale private reminder reached the renderer: ' + name);
  return { deliveredPrivateReminders: leaked.length, sessionInvalidations: f.invalidations.length };
});
for (const name of ['same session', 'normal same-session activity', 'unrelated revision']) check('Allow valid deferred notification: ' + name, () => {
  const f = fixture(), before = f.record.lastSeenAt;
  f.dispatch(); assert.equal(f.record.lastSeenAt, before, 'Creating a notification must not extend idle login');
  if (name === 'normal same-session activity') f.record.lastSeenAt = f.clock.now;
  if (name === 'unrelated revision') f.context.currentRevision++;
  const lastSeen = f.record.lastSeenAt; f.click();
  const delivered = f.sends.filter(item => item.channel === 'app:mobile-event');
  assert.equal(delivered.length, 1); assert.equal(delivered[0].payload.message, f.event.message);
  assert.equal(delivered[0].payload.openTarget, true);
  assert.equal(f.record.lastSeenAt, lastSeen, 'Click validation must not extend idle login');
  return { deliveredPrivateReminders: 1, effects: f.effects };
});
for (const [name, transition] of [
  ['expired idle login', f => { f.clock.now += 60001; }],
  ['invalid password fingerprint', f => { f.state.users[1].password = 'different-credential'; }],
  ['must-change-password login', f => { f.state.users[1].mustChangePassword = true; }],
  ['disabled account', f => { f.state.users[1].status = '禁用'; }],
  ['cloud authorization gate', f => { f.flags.cloudActive = false; }],
  ['untrusted renderer URL', f => { f.win.webContents.mainFrame.url = 'https://untrusted.invalid/'; }]
]) check('Initial notification eligibility rejects ' + name, () => {
  const f = fixture(); transition(f); f.dispatch();
  assert.equal(f.notices.length, 0, 'An ineligible window received a private notification capability');
  assert.equal(f.sends.filter(item => item.channel === 'app:mobile-event').length, 0);
  return { notificationCapabilities: 0 };
});
check('A valid focused window receives the private event without renewing its session', () => {
  const f = fixture(); f.flags.focused = true; f.flags.minimized = false;
  const before = f.record.lastSeenAt; f.dispatch();
  assert.equal(f.notices.length, 0); assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].payload.message, f.event.message); assert.equal(f.record.lastSeenAt, before);
  return { directDeliveries: 1 };
});
check('Provider-health notices revalidate AI configuration permission at click', () => {
  const f = fixture(); f.event.type = 'ai-provider-health-error'; f.dispatch();
  f.state.roles[1].permissions = ['aiAssistant','customerArrears']; f.click();
  assert.equal(f.sends.filter(item => item.channel === 'app:mobile-event').length, 0);
  return { deliveredProviderErrors: 0 };
});
report.passed = failures.length === 0; report.completedAt = new Date().toISOString();
if (option('--report')) fs.writeFileSync(path.resolve(option('--report')), JSON.stringify(report, null, 2) + '\n');
console.log(report.passed ? 'MAIN_AI_NOTIFICATION_CONTEXT_INDEPENDENT_PASS' : 'MAIN_AI_NOTIFICATION_CONTEXT_INDEPENDENT_FAIL', report.sourceSha256, report.checks.length);
for (const failure of failures) console.error(failure);
if (failures.length) process.exitCode = 1;
