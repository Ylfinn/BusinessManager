'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8');
function extract(startText, endText) {
  const start = source.indexOf(startText), end = source.indexOf(endText, start + startText.length);
  assert(start >= 0 && end > start, startText); return source.slice(start, end);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-preview-cleanup-'));
const sentinel = path.join(root, 'business-data'); fs.writeFileSync(sentinel, 'Preserve business data');
async function check(kind) {
  const importPreviews = new Map(), disposed = [], errors = [];
  const work = (token, senderId, expired = false) => {
    const directory = path.join(root, kind + '-' + token); fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, 'validation-index'), 'temporary backup work');
    const preview = { senderId, createdAt: Date.now() - (expired ? 11 * 60 * 1000 : 0), preparedFile: { workDirectory: directory } };
    importPreviews.set(token, preview); return { directory, preview };
  };
  const own = work('own', 1, kind === 'expire'), other = work('other', 2);
  let lifecycleCleanup, timerCleanup;
  const context = vm.createContext({ importPreviews, crypto: { randomUUID: () => 'new-preview' }, currentRevision: 7,
    currentState: { settings: { amountFormatVersion: 2 } }, app: {},
    loadReleaseConfig: () => ({ dataContract: { backupFormatVersion: 10 } }),
    desktopStore: { disposeBusinessBackupWork(prepared) {
      assert(path.resolve(prepared.workDirectory).startsWith(path.resolve(root) + path.sep));
      fs.unlinkSync(path.join(prepared.workDirectory, 'validation-index')); fs.rmdirSync(prepared.workDirectory); disposed.push(prepared.workDirectory);
    } }, recordOperationalFailure: (...args) => errors.push(args),
    assertMutationRevision() {}, queryBusinessBackupInfo: async () => ({ modules: {}, hasNewCommissionBusiness: false }),
    assertImportAuthPermission() {}, prepareImportPreview: incoming => ({ state: incoming, report: { blockingErrors: [] } }),
    queryFinanceBackupCounts: async () => ({ hasBusinessData: false }), assertImportConfigurationPermission: async () => {},
    trustedActorPayload: () => ({}),
    cancelAiRequestsForSender() {}, cancelAllAiRequests() {}, recoveryDocuments: { releaseSender() {} },
    desktopSessions: new Map(), isolatedImportPreviews: new Map(), mutationLocks: new Map(), aiSenderRequestCounts: new Map(), aiProviderSaveRequests: new Map(),
    printPreviews: new Map(), removePrintPreview() {}, cleanupPrintPreviewFiles() {}, aiAttachments: { cleanup() {} },
    broadcastMobileEvent() {}, mobileServer: { stop: async () => {} }, applicationTray: null, importPreviewCleanupTimer: null,
    lifecycle: { registerCleanup(_label, callback) { lifecycleCleanup = callback; }, setInterval(callback) { timerCleanup = callback; return 1; } }
  });
  vm.runInContext(extract('function disposeImportPreviewWork(', '\nasync function reloadCommittedBusinessState'), context);
  if (kind === 'sender') {
    vm.runInContext(extract('function releaseRendererResources(', '\nfunction initialWindowSize'), context);
    context.releaseRendererResources(1);
  } else if (kind === 'expire') {
    const start = source.indexOf('importPreviewCleanupTimer = lifecycle.setInterval(');
    const end = source.indexOf('}, 60 * 1000, "import-preview-cleanup");', start) + '}, 60 * 1000, "import-preview-cleanup");'.length;
    assert(start >= 0 && end > start); vm.runInContext(source.slice(start, end), context); timerCleanup();
  } else if (kind === 'shutdown') {
    vm.runInContext(extract('lifecycle.registerCleanup("application-resources",', '\nfunction recordOperationalFailure'), context); await lifecycleCleanup();
  } else {
    if (kind === 'quota') own.preview.senderId = 3;
    vm.runInContext(extract('async function registerImportPreview(', '\nfunction disposeImportPreviewWork'), context);
    const result = await context.registerImportPreview({ sender: { id: 1 } }, {}, { schemaVersion: 10,
      snapshot: { version: 4, data: { settings: { amountFormatVersion: 2 } }, modules: { finance: { counts: {} } } } });
    assert.equal(result.canCommit, true);
    assert(importPreviews.has('new-preview'), 'The replacement preview remains usable');
  }
  assert(!importPreviews.has('own'));
  assert(!fs.existsSync(own.directory), kind + ': discarded file-import work must be deleted with its preview');
  assert(disposed.includes(own.directory));
  if (kind === 'shutdown') { assert.equal(importPreviews.size, 0); assert(!fs.existsSync(other.directory)); }
  else { assert(importPreviews.has('other')); assert(fs.existsSync(other.directory), 'Other windows keep their pending work'); }
  assert.deepEqual(errors, []); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'Preserve business data');
  return { kind, passed: true, disposed: disposed.length };
}
(async () => {
  const results = [];
  for (const kind of ['sender', 'expire', 'shutdown', 'replacement', 'quota']) results.push(await check(kind));
  console.log('IMPORT_PREVIEW_CLEANUP_PASS', JSON.stringify({ root, results }));
})().catch(error => { console.error(root, error.stack); process.exitCode = 1; });
