'use strict';
const fs = require('node:fs'), path = require('node:path');
const { threadId } = require('node:worker_threads');
async function createStoreWorkerAdapter({ environment }) {
  const identity = () => ({ generation: 'background-context-test', revision: 0 });
  return { identity, initialize: identity, close: async () => {}, async execute(request) {
    const gate = request.method === 'createAutomaticDatabaseBackup' ? 'backup' : request.args[0]?.module === 'aiArrearsReminders' ? 'ai' : null;
    if (gate) {
      fs.writeFileSync(path.join(environment.testDirectory, gate + '-started'), String(threadId));
      while (!fs.existsSync(path.join(environment.testDirectory, 'release-' + gate))) { request.assertCurrent(); await new Promise(resolve => setTimeout(resolve, 5)); }
    }
    request.assertCurrent(); return { result: { threadId, id: request.args[0]?.id }, identity: identity(), committed: false };
  } };
}
module.exports = { createStoreWorkerAdapter };
