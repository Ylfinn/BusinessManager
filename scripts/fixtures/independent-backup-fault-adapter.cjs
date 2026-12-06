'use strict';
const fs = require('node:fs'), path = require('node:path');
const { createStoreWorkerAdapter: createRealAdapter } = require('../../src/store/worker-adapter');
async function createStoreWorkerAdapter(configuration) {
  const real = await createRealAdapter(configuration);
  const directory = configuration.environment.reviewControlDirectory;
  if (!directory || !path.isAbsolute(directory)) throw new Error('Independent backup fault directory is missing.');
  const controlPath = path.join(directory, 'backup-fault.json'), markerPath = path.join(directory, 'backup-fault-marker.json');
  return { ...real, async execute(request) {
    const fault = fs.existsSync(controlPath) ? JSON.parse(fs.readFileSync(controlPath, 'utf8')) : null;
    if (!fault || fault.method !== request.method) return real.execute(request);
    fs.unlinkSync(controlPath);
    const mark = value => fs.writeFileSync(markerPath, JSON.stringify({ mode: fault.mode, method: request.method, ...value }));
    const originalRemove = fs.rmSync, originalStatfs = fs.statfsSync;
    const backupNative = require('../../src/store/backup-native'), originalCopy = backupNative.copyDatabaseConsistent;
    const automaticState = require('../../src/store/automatic-backup-state'), originalStatus = automaticState.writeAutomaticBackupState;
    if (fault.mode === 'delay-after-consistent-copy') backupNative.copyDatabaseConsistent = async (...args) => {
      const copied = await originalCopy(...args); mark({ stage: 'consistent-copy-before-publication', copied });
      await new Promise(resolve => setTimeout(resolve, 750)); return copied;
    };
    if (fault.mode === 'automatic-low-space') fs.statfsSync = function(file, ...args) {
      const value = originalStatfs.call(this, file, ...args);
      return path.resolve(String(file)) === path.join(configuration.environment.dataRoot, 'backups', 'automatic') ? { ...value, bavail: 0 } : value;
    };
    if (fault.mode === 'automatic-status-failure') automaticState.writeAutomaticBackupState = () => {
      throw Object.assign(Error('Independent backup status metadata write failure'), { code: 'EACCES' });
    };
    if (fault.mode === 'reject-work-cleanup') fs.rmSync = function(file, ...args) {
      if (path.dirname(String(file)) === path.join(configuration.environment.dataRoot, '.backup-work')) {
        mark({ stage: 'after-export-before-work-cleanup', path: file });
        throw Object.assign(Error('Independent temporary-directory sharing violation'), { code: 'EBUSY', syscall: 'rmdir' });
      }
      return originalRemove.call(this, file, ...args);
    };
    try {
      const result = await real.execute(request);
      if (fault.mode === 'delay-after-result') {
        mark({ stage: 'completed-before-reply', result: result.result });
        await new Promise(resolve => setTimeout(resolve, 750));
      }
      return result;
    } finally { fs.rmSync = originalRemove; fs.statfsSync = originalStatfs; backupNative.copyDatabaseConsistent = originalCopy; automaticState.writeAutomaticBackupState = originalStatus; }
  } };
}
module.exports = { createStoreWorkerAdapter };
