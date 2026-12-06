'use strict';
// A single hidden, persistent monitor per measured root. Windows memory evidence
// never depends on Electron's main-process debugger or a shell spawned per tick.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const epoch = () => performance.timeOrigin + performance.now();
const SOURCE = 'windows-descendant-processes';

function startWindowsProcessTreeSampling(rootPid, options = {}) {
  assert.equal(process.platform, 'win32', 'Windows process sampling requires Windows');
  assert(Number.isSafeInteger(rootPid) && rootPid > 0 && rootPid <= 2147483647, 'A valid Windows root PID is required');
  const { rootProcess, onSample = () => {}, onEvent = () => {}, expectedStartTimeTicks = '' } = options;
  if (rootProcess) assert.equal(rootProcess.pid, rootPid, 'The root process handle must match the measured PID');
  assert(typeof onSample === 'function' && typeof onEvent === 'function');
  assert(expectedStartTimeTicks === '' || /^[1-9][0-9]*$/.test(String(expectedStartTimeTicks)), 'Expected process start ticks must be an exact positive integer string');
  const sampleIntervalMs = options.sampleIntervalMs ?? 200, treeIntervalMs = options.treeIntervalMs ?? 1000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 15000, stopTimeoutMs = options.stopTimeoutMs ?? 5000;
  for (const interval of [sampleIntervalMs, treeIntervalMs, readyTimeoutMs, stopTimeoutMs]) assert(Number.isSafeInteger(interval) && interval > 0);
  assert(sampleIntervalMs >= 50 && treeIntervalMs >= sampleIntervalMs);
  const controlDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-memory-'));
  const stopFile = path.join(controlDirectory, 'stop');
  const powershellPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const scriptPath = path.join(__dirname, 'windows-process-memory.ps1');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    '-RootProcessId', String(rootPid), '-ControllerProcessId', String(process.pid), '-StopFile', stopFile,
    '-SampleIntervalMs', String(sampleIntervalMs), '-TreeIntervalMs', String(treeIntervalMs)];
  if (expectedStartTimeTicks) args.push('-ExpectedRootStartTicks', String(expectedStartTimeTicks));
  const errors = [], events = [];
  let readyResolve, readyReject, doneResolve, monitor, stopTimer, readyTimer, watchdog;
  let stopped = false, closing = false, readySettled = false, stopPromise, monitorReportedStop = false;
  let lastReceivedAt = epoch(), previousSampleAt, sampleCount = 0, completeSampleCount = 0;
  let maxSampleGapMs = 0, maxTreeAgeMs = 0, rootStartTimeTicks;
  const startedAt = lastReceivedAt;
  const firstComplete = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  // Callers can mark app readiness after the OS monitor starts. Retain rejection
  // for their await without an early, detached unhandled rejection.
  firstComplete.catch(() => {});
  const done = new Promise(resolve => { doneResolve = resolve; });

  function stamp(record) {
    const receivedAt = epoch(); lastReceivedAt = receivedAt;
    // All consumers share the Node controller's epoch. Do not infer an epoch
    // from PowerShell startup/first-line latency. Raw monitor elapsed time and
    // sampleGapMs separately retain the actual OS sampling cadence, including
    // backpressure gaps; receivedGapMs reveals delayed/batched delivery.
    return { ...record, at: receivedAt, receivedAt, source: SOURCE, rootPid,
      monitorElapsedMs: record.elapsedMs, epochMethod: 'node-receipt',
      stage: completeSampleCount ? 'running' : 'startup' };
  }
  function rejectReady(record) {
    if (readySettled) return;
    readySettled = true; clearTimeout(readyTimer);
    readyReject(Object.assign(new Error(record.message), { code: record.code, evidence: record }));
  }
  function notifyEvent(record) {
    events.push(record);
    try { onEvent(record); }
    catch (error) {
      const failure = stamp({ type: 'error', code: 'MEMORY_EVENT_CALLBACK_FAILED', message: error.message, stack: error.stack });
      errors.push(failure); events.push(failure); rejectReady(failure); requestStop();
    }
  }
  function reportError(code, error, details = {}) {
    const record = stamp({ type: 'error', code, message: error?.message || String(error), stack: error?.stack, ...details });
    errors.push(record); notifyEvent(record); rejectReady(record); return record;
  }
  function requestStop() {
    if (closing || stopped) return;
    closing = true; clearTimeout(readyTimer); clearInterval(watchdog);
    try { fs.writeFileSync(stopFile, 'stop\n', { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') reportError('MEMORY_STOP_SIGNAL_FAILED', error); }
    stopTimer = setTimeout(() => {
      if (stopped) return;
      reportError('MEMORY_MONITOR_STOP_TIMEOUT', new Error('The owned PowerShell monitor did not stop within its deadline'));
      // ChildProcess owns the original OS handle; no PID-based application-tree
      // kill is used, even if Windows later reuses a numeric PID.
      monitor?.kill();
    }, stopTimeoutMs);
  }
  function consume(line) {
    if (!line.trim()) return;
    let raw;
    try { raw = JSON.parse(line); }
    catch (error) { reportError('MEMORY_MONITOR_PROTOCOL', error, { rawLine: line }); requestStop(); return; }
    if (!raw || !['ready', 'sample', 'error', 'process-started', 'process-exited', 'stopped'].includes(raw.type)
        || !Number.isFinite(raw.elapsedMs) || raw.elapsedMs < 0) {
      reportError('MEMORY_MONITOR_PROTOCOL', new Error('Invalid monitor record'), { rawRecord: raw }); requestStop(); return;
    }
    const record = stamp(raw);
    if (raw.type === 'sample') {
      try {
        assert(Array.isArray(raw.rows) && raw.rows.length > 0, 'A memory sample must contain actual process rows');
        assert(raw.rows.some(row => row.Id === rootPid && String(row.StartTimeTicks) === rootStartTimeTicks), 'Every sample must contain the original live root identity');
        for (const row of raw.rows) {
          assert(Number.isSafeInteger(row.Id) && row.Id > 0 && /^[1-9][0-9]*$/.test(row.StartTimeTicks));
          for (const field of ['WorkingSet64', 'PrivateMemorySize64', 'PeakWorkingSet64']) assert(Number.isSafeInteger(row[field]) && row[field] >= 0, 'Invalid ' + field);
          assert.notEqual(row.Id, monitor.pid, 'The monitoring process cannot count towards application memory');
        }
        assert(typeof raw.complete === 'boolean' && Number.isFinite(raw.queryDurationMs) && raw.queryDurationMs >= 0);
        if (previousSampleAt !== undefined) assert(record.at >= previousSampleAt, 'Memory timestamps must be monotonic');
        record.receivedGapMs = previousSampleAt === undefined ? null : record.at - previousSampleAt;
        previousSampleAt = record.at;
        record.workingSetBytes = raw.rows.reduce((total, row) => total + row.WorkingSet64, 0);
        record.privateBytes = raw.rows.reduce((total, row) => total + row.PrivateMemorySize64, 0);
        assert(record.workingSetBytes > 0 && record.privateBytes > 0, 'Missing memory cannot be represented by zero');
        sampleCount++; if (raw.complete) completeSampleCount++;
        maxSampleGapMs = Math.max(maxSampleGapMs, raw.sampleGapMs || 0);
        maxTreeAgeMs = Math.max(maxTreeAgeMs, raw.treeAgeMs || 0);
        onSample(record);
        if (raw.complete && !readySettled) { readySettled = true; clearTimeout(readyTimer); readyResolve(record); }
      } catch (error) { reportError('MEMORY_SAMPLE_FAILED', error, { rawRecord: raw }); requestStop(); }
      return;
    }
    if (raw.type === 'ready') {
      if (rootStartTimeTicks || !/^[1-9][0-9]*$/.test(raw.rootStartTimeTicks) || raw.monitorPid !== monitor.pid) {
        reportError('MEMORY_MONITOR_PROTOCOL', new Error('Invalid or repeated monitor readiness'), { rawRecord: raw }); requestStop(); return;
      }
      rootStartTimeTicks = raw.rootStartTimeTicks;
    }
    if (raw.type === 'error') { errors.push(record); rejectReady(record); }
    if (raw.type === 'stopped') monitorReportedStop = true;
    notifyEvent(record);
  }
  function rootExited(code, signal) {
    if (closing || stopped) return;
    reportError('MEMORY_ROOT_EXITED', new Error('The measured root process exited while sampling'), { exitCode: code, signal });
    requestStop();
  }
  monitor = spawn(powershellPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = readline.createInterface({ input: monitor.stdout });
  const errorOutput = readline.createInterface({ input: monitor.stderr });
  output.on('line', consume);
  errorOutput.on('line', line => { if (line.trim()) reportError('MEMORY_MONITOR_STDERR', new Error(line), { stderr: line }); });
  monitor.on('error', error => { reportError('MEMORY_MONITOR_SPAWN_FAILED', error); requestStop(); });
  monitor.on('close', (exitCode, signal) => {
    stopped = true; clearTimeout(readyTimer); clearTimeout(stopTimer); clearInterval(watchdog);
    rootProcess?.off('exit', rootExited); output.close(); errorOutput.close();
    if (!monitorReportedStop || exitCode !== 0) reportError('MEMORY_MONITOR_EXITED', new Error('PowerShell exited without a successful terminal record'), { exitCode, signal, monitorReportedStop });
    if (!readySettled) reportError('MEMORY_STOPPED_BEFORE_READY', new Error('The memory monitor ended before a complete process-tree sample was available'));
    try {
      // Only a unique, owned marker and its empty directory are removed. No
      // recursive deletion and no traversal through a user-supplied path.
      assert.equal(path.dirname(stopFile), controlDirectory);
      if (fs.existsSync(stopFile)) fs.unlinkSync(stopFile);
      fs.rmdirSync(controlDirectory);
    } catch (error) { reportError('MEMORY_MONITOR_CLEANUP_FAILED', error); }
    doneResolve({ startedAt, stoppedAt: epoch(), rootPid, rootStartTimeTicks, monitorPid: monitor.pid,
      sampleCount, completeSampleCount, incompleteSampleCount: sampleCount - completeSampleCount,
      maxSampleGapMs, maxTreeAgeMs, exitCode, signal, monitorReportedStop, errors, events });
  });
  readyTimer = setTimeout(() => { reportError('MEMORY_MONITOR_READY_TIMEOUT', new Error('No complete Windows process-tree sample was received before the readiness deadline')); requestStop(); }, readyTimeoutMs);
  watchdog = setInterval(() => {
    if (!closing && epoch() - lastReceivedAt > 10000) {
      reportError('MEMORY_MONITOR_SILENT', new Error('The Windows monitor has emitted no record for 10 seconds'), { lastReceivedAt }); requestStop();
    }
  }, 1000);
  if (rootProcess) {
    rootProcess.once('exit', rootExited);
    if (rootProcess.exitCode !== null || rootProcess.signalCode !== null) rootExited(rootProcess.exitCode, rootProcess.signalCode);
  }
  return { errors, events, get monitorPid() { return monitor.pid; }, ready() { return firstComplete; },
    stop() { if (!stopPromise) { requestStop(); stopPromise = done; } return stopPromise; } };
}

// Explicit one-shot compatibility helper. Continuous callers must use the
// persistent sampler above and await stop when their session ends.
async function windowsProcessTree(rootPid) {
  const monitor = startWindowsProcessTreeSampling(rootPid);
  try { return (await monitor.ready()).rows; } finally { await monitor.stop(); }
}

module.exports = { startWindowsProcessTreeSampling, windowsProcessTree };
