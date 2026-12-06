'use strict';
const path = require('node:path');
const { fork } = require('node:child_process');

function verificationEnvironment() {
  const environment = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT',
    'BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE', 'BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE', 'BUSINESS_MANAGER_PERFORMANCE_DIR']) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  // The installed Electron executable supports its existing Node helper mode;
  // the module path is relative to this packaged source, never a cwd lookup.
  if (process.versions.electron) environment.ELECTRON_RUN_AS_NODE = '1';
  return environment;
}

function verifyBackupIntegrity(file, { signal, onProgress, timeoutMs = 4 * 60 * 60 * 1000 } = {}) {
  signal?.throwIfAborted();
  const target = require('../shared/maintenance-journal').safePath(path.resolve(file));
  const child = fork(path.join(__dirname, 'backup-integrity-child.js'), [], {
    execPath: process.execPath, execArgv: ['--max-old-space-size=128'], windowsHide: true,
    env: verificationEnvironment(), stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  return new Promise((resolve, reject) => {
    let result, failure, terminal = false, stopped = false, forceTimer, stderr = '';
    const stop = error => {
      failure ||= error;
      if (stopped) return; stopped = true;
      // This child opens one already-owned copy readonly. A process boundary
      // can interrupt native SQLite even while a single quick_check is in C.
      child.kill();
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 1500); forceTimer.unref?.();
    };
    const abort = () => stop(signal.reason instanceof Error ? signal.reason : Object.assign(new Error('数据库副本校验已取消。'), { code: 'DB_RPC_CANCELLED' }));
    const deadline = setTimeout(() => stop(Object.assign(new Error('数据库副本校验超过等待时间。'), { code: 'BACKUP_INTEGRITY_TIMEOUT' })), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk.toString('utf8').slice(0, 65536 - stderr.length); });
    child.on('message', message => {
      if (terminal || stopped) return;
      if (message?.type === 'started') {
        try { onProgress?.({ phase: 'verifying-database', processId: child.pid }); }
        catch (error) { stop(error); }
      } else if (message?.type === 'result' && message.value?.quickCheck === 'ok' && message.value?.foreignKeysValid === true) {
        result = message.value; terminal = true;
      } else if (message?.type === 'error') {
        terminal = true;
        failure = Object.assign(new Error(String(message.error?.message || '数据库副本完整性检查失败。')), {
          code: String(message.error?.code || 'BACKUP_INTEGRITY_FAILED'), verification: message.error?.verification
        });
      } else stop(Object.assign(new Error('数据库副本校验返回了无效消息。'), { code: 'BACKUP_INTEGRITY_PROTOCOL' }));
    });
    child.on('error', error => { failure ||= error; });
    child.on('close', (code, exitSignal) => {
      clearTimeout(deadline); clearTimeout(forceTimer); signal?.removeEventListener('abort', abort);
      // No success or cancellation settles until the OS has closed the child's
      // SQLite handles. The caller may now remove its private incomplete copy.
      if (failure) { failure.verifierExited = true; failure.verifierPid = child.pid; reject(failure); }
      else if (!terminal || !result || code !== 0) reject(Object.assign(new Error('数据库副本校验进程未完整成功退出。'), {
        code: 'BACKUP_INTEGRITY_PROCESS_EXITED', exitCode: code, signal: exitSignal, stderr, verifierExited: true, verifierPid: child.pid
      }));
      else resolve({ ...result, processId: child.pid, exited: true });
    });
    child.send({ type: 'verify', file: target }, error => { if (error) stop(error); });
    if (signal?.aborted) abort();
  });
}

module.exports = { verifyBackupIntegrity };
