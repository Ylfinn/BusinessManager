'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8');
const start = source.indexOf('function registerAiIpcHandlers('), end = source.indexOf('\nasync function mutateCurrentState', start);
assert(start >= 0 && end > start);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-ai-stage-cleanup-'));
const sourceFile = path.join(root, 'source.txt'); fs.writeFileSync(sourceFile, 'Original shipment list');
(async () => {
  for (const failedStage of ['mkdir', 'copy']) {
    const handlers = new Map(), requests = new Map(), controllers = new Map(), canceled = new Set(), directories = [];
    const expected = Object.assign(new Error('Controlled staging ' + failedStage + ' failure'), { code: 'ENOSPC' });
    const session = { user: { id: 1, username: 'test-admin' }, access: { admin: true } };
    const context = { ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
      captureReportExportSession: () => () => session, actorIdentity: () => ({ id: 1, key: 'test-admin', aliases: ['test-admin'] }),
      sessionCan: () => true, BrowserWindow: { fromWebContents: () => null },
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [sourceFile] }) },
      AbortController, crypto: require('node:crypto'), path, app: { getPath: () => root },
      aiSenderRequests: requests, aiDocumentControllers: controllers, aiCancelledRequests: canceled,
      dispatchAiEvent() {}, recordOperationalFailure() {},
      fs: { ...fs,
        mkdtempSync(prefix) { if (failedStage === 'mkdir') throw expected; const directory = fs.mkdtempSync(prefix); directories.push(directory); return directory; },
        copyFileSync(_from, to) { fs.writeFileSync(to, 'Partial owned copy'); throw expected; }
      }
    };
    vm.createContext(context); vm.runInContext(source.slice(start, end) + '\nregisterAiIpcHandlers();', context);
    await assert.rejects(handlers.get('ai:documents/preview')({ sender: { id: 42 } }), error => error === expected);
    assert.equal(requests.size, 0, failedStage + ': failed staging must release the sender request');
    assert.equal(controllers.size, 0, failedStage + ': failed staging must release its cancellation controller');
    assert.equal(canceled.size, 0);
    assert(directories.every(directory => !fs.existsSync(directory)), 'Only the owned partial copy/directory are cleaned');
    assert.equal(fs.readFileSync(sourceFile, 'utf8'), 'Original shipment list');
  }
  console.log('AI_DOCUMENT_STAGING_CLEANUP_PASS', root);
})().catch(error => { console.error(root, error.stack); process.exitCode = 1; });
