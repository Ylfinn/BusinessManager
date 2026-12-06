'use strict';
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');
let environment = null;

// This is a process-local bootstrap seam, not an IPC endpoint. Worker runtime
// configuration is supplied by the trusted main process before loading store.js.
function initializeStoreEnvironment(value = {}) {
  if (environment) throw new Error('Store worker environment has already been initialized.');
  if (isMainThread && value.allowMainThreadForTest !== true) throw new Error('Only store workers may install an injected environment.');
  if (!['writer', 'reader'].includes(value.role) || !path.isAbsolute(String(value.dataRoot || ''))) throw new Error('Invalid store worker environment.');
  const dataContract = require('../shared/update-data-contract').normalizeDataContract(value.dataContract);
  environment = Object.freeze({
    role: value.role,
    dataRoot: path.resolve(value.dataRoot),
    appDataRoot: path.resolve(value.appDataRoot || path.dirname(value.dataRoot)),
    tempRoot: path.resolve(value.tempRoot || require('node:os').tmpdir()),
    appPath: path.resolve(value.appPath || path.join(__dirname, '../..')),
    resourcesPath: value.resourcesPath ? path.resolve(value.resourcesPath) : '',
    isPackaged: value.isPackaged === true,
    version: String(value.version || ''),
    dataContract,
    persistentConnections: value.persistentConnections !== false
  });
  return environment;
}

function getStoreEnvironment() { return environment; }

function storeApplication() {
  if (!environment) return require('electron').app;
  return Object.freeze({
    isPackaged: environment.isPackaged,
    getVersion: () => environment.version,
    getAppPath: () => environment.appPath,
    getPath(name) {
      if (name === 'userData') return environment.dataRoot;
      if (name === 'appData') return environment.appDataRoot;
      if (name === 'temp') return environment.tempRoot;
      if (name === 'home') return require('node:os').homedir();
      throw new Error('Unsupported store application path: ' + name);
    }
  });
}

module.exports = { initializeStoreEnvironment, getStoreEnvironment, storeApplication };
