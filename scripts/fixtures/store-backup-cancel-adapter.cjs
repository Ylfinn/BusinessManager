'use strict';
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
async function createStoreWorkerAdapter({ environment }) {
  const original = Module._load;
  Module._load = function(name, parent, ...args) {
    const loaded = original.call(this, name, parent, ...args);
    if (name === 'node:child_process' && parent?.filename.endsWith(path.join('store', 'backup-integrity-process.js'))) return { ...loaded, fork(_file, args, options) {
      const child = loaded.fork(path.join(__dirname, 'backup-integrity-slow-child.cjs'), args, options);
      child.on('close', () => fs.writeFileSync(path.join(environment.root, 'verifier-closed'), String(child.pid)));
      return child;
    } };
    return loaded;
  };
  let revision = 0;
  const identity = () => ({ generation: 'backup-cancel-test', revision });
  return { identity, initialize: identity, close: async () => {}, async execute(request) {
    if (request.method === 'createAutomaticDatabaseBackup') {
      const native = require('../../src/store/backup-native');
      const result = await native.copyDatabaseConsistent(environment.source, environment.destination, { signal: request.signal,
        onProgress(value) { request.reportProgress(value); if (value.phase === 'verifying-database') fs.writeFileSync(path.join(environment.root, 'verification-started'), String(value.processId)); } });
      return { result, identity: identity(), committed: false };
    }
    if (request.method === 'mutateActionInDatabase') {
      fs.writeFileSync(path.join(environment.root, 'writer-started'), 'started');
      while (!fs.existsSync(path.join(environment.root, 'release-writer'))) { request.assertCurrent(); await new Promise(resolve => setTimeout(resolve, 5)); }
      fs.writeFileSync(path.join(environment.root, 'writer-committed'), 'committed'); revision++;
      return { result: { committed: true }, identity: identity(), committed: true };
    }
    return { result: { ok: true }, identity: identity(), committed: false };
  } };
}
module.exports = { createStoreWorkerAdapter };
