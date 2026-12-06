'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { threadId } = require('node:worker_threads');
async function createStoreWorkerAdapter({ environment }) {
  const identity = () => ({ generation: 'priority-test', revision: 0 });
  return { identity, initialize: identity, close: async () => {},
    async execute(request) {
      if (request.method === 'createAutomaticDatabaseBackup') {
        request.reportProgress({ phase: 'waiting-for-test-release' });
        while (!fs.existsSync(path.join(environment.testDirectory, 'release-background'))) {
          request.assertCurrent();
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      request.assertCurrent();
      return { result: { threadId, id: request.args[0]?.id }, identity: identity(), committed: false };
    }
  };
}
module.exports = { createStoreWorkerAdapter };
