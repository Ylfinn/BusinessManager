const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

const workspaceRoot = path.resolve(__dirname, "..");
const systemTemporaryRoot = path.resolve(os.tmpdir());
const temporaryRoot = path.join(systemTemporaryRoot, "business-manager-tests");

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`Test cleanup did not finish within ${ms}ms.`), {
        code: "TEST_CLEANUP_TIMEOUT"
      })), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function recordLifecycle(event, details = {}) {
  const file = process.env.BUSINESS_MANAGER_TEST_LIFECYCLE_FILE;
  if (!file) return;
  fs.appendFileSync(file, JSON.stringify({ stage: process.env.BUSINESS_MANAGER_TEST_STAGE, event, at: new Date().toISOString(),
    parentPid: process.pid, ...details }) + '\n');
}

function safeSegment(value) {
  return String(value || "test")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "test";
}

function testRunId() {
  const supplied = safeSegment(process.env.BUSINESS_MANAGER_TEST_RUN_ID || "");
  if (supplied && supplied !== "test") return supplied;
  const random = Math.random().toString(36).slice(2, 8);
  return `${process.pid}-${Date.now()}-${random}`;
}

function uniqueTestDir(prefix, options = {}) {
  const parent = path.resolve(options.parent || temporaryRoot);
  fs.mkdirSync(parent, { recursive: true });
  const dotPrefix = safeSegment(prefix).startsWith(".")
    ? safeSegment(prefix)
    : `.${safeSegment(prefix)}`;
  return path.join(parent, `${dotPrefix}-${testRunId()}`);
}

function removeDir(target, options = {}) {
  const resolved = path.resolve(target);
  const within = root => { const relative = path.relative(root, resolved); return relative && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative); };
  if (resolved === workspaceRoot || resolved === systemTemporaryRoot || resolved === temporaryRoot
      || (!within(workspaceRoot) && !within(systemTemporaryRoot))) {
    throw new Error(`Refusing test cleanup outside the workspace or temporary directories: ${resolved}`);
  }
  const attempts = Math.max(1, Number(options.attempts || 80));
  const delayMs = Math.max(0, Number(options.delayMs || 250));
  const retryable = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      if (!retryable.has(error?.code)) throw error;
      if (attempt === attempts) throw error;
      sleepSync(delayMs);
    }
  }
}

async function closeTestApplication(application) {
  const mainProcess = typeof application.process === "function" ? application.process() : null;
  recordLifecycle('application-close-request', { childPid: mainProcess?.pid });
  try { await withTimeout(application.close(), 15000); }
  catch (error) { recordLifecycle('application-close-error', { childPid: mainProcess?.pid, code: error?.code, message: error?.message || String(error) }); throw error; }
  recordLifecycle('application-close-ack', { childPid: mainProcess?.pid });
  if (!mainProcess) return;
  let onExit;
  try {
    await withTimeout(new Promise(resolve => {
      if (mainProcess.exitCode !== null || mainProcess.signalCode !== null) resolve();
      else { onExit = resolve; mainProcess.once("exit", onExit); }
    }), 15000);
  } finally { if (onExit) mainProcess.removeListener("exit", onExit); }
  if (mainProcess.exitCode !== 0 || mainProcess.signalCode !== null) {
    throw Object.assign(new Error("The test application main process did not exit normally."), {
      code: "TEST_MAIN_EXIT", exitCode: mainProcess.exitCode, signalCode: mainProcess.signalCode
    });
  }
  recordLifecycle('application-exit-ack', { childPid: mainProcess.pid, exitCode: mainProcess.exitCode, signal: mainProcess.signalCode });
}

async function closeTestServer(server) {
  if (!server?.listening) return;
  await withTimeout(new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  }), 15000);
}

async function listenTestServer(server, port = 0, address = "127.0.0.1") {
  let onError;
  try {
    await new Promise((resolve, reject) => {
      onError = reject;
      server.once("error", onError);
      server.listen(port, address, resolve);
    });
  } finally { if (onError) server.removeListener("error", onError); }
}

async function stopTestProcessTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode != null) return;
  let onExit;
  const exited = new Promise(resolve => { onExit = resolve; child.once("exit", onExit); });
  try {
    recordLifecycle('process-stop-request', { childPid: child.pid });
    if (process.platform === "win32") {
      const result = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: 15000 });
      if (result.error || result.status !== 0) {
        throw Object.assign(new Error("The test process tree could not be stopped."), { code: "TEST_PROCESS_STOP", cause: result.error, status: result.status });
      }
    } else if (!child.kill("SIGTERM")) {
      throw Object.assign(new Error("The test process could not be stopped."), { code: "TEST_PROCESS_STOP" });
    }
    await withTimeout(exited, 15000);
    recordLifecycle('process-stop-ack', { childPid: child.pid, exitCode: child.exitCode, signal: child.signalCode });
  } catch (error) {
    recordLifecycle('process-stop-error', { childPid: child.pid, code: error?.code, message: error?.message || String(error) });
    throw error;
  } finally { child.removeListener("exit", onExit); }
}

async function finalizeTestResources({ error, failed = error != null, close = [], cleanup = null, evidence = null, saveEvidence = null, diagnostics = null, transportErrorDetails = false } = {}) {
  const closeErrors = [];
  const evidenceErrors = [];
  for (const closer of close) {
    try { await closer(); }
    catch (closeError) { closeErrors.push(closeError); }
  }
  const recordFailure = failure => {
    if (!evidence) return;
    evidence.passed = false;
    if (!evidence.error) evidence.error = { code: failure?.code, message: failure?.message || String(failure), stack: failure?.stack };
    const allCloseErrors = [...previousCloseErrors, ...closeErrors];
    if (allCloseErrors.length) {
      evidence.closeErrors = allCloseErrors.map(value => ({ message: value?.message || String(value), code: value?.code, stack: value?.stack }));
      evidence.closeError = evidence.closeErrors[0];
    }
  };
  let hasFailure = failed || closeErrors.length > 0;
  let failure = failed ? error : closeErrors[0];
  let previousCloseErrors = [], previousEvidenceErrors = [];
  try {
    previousCloseErrors = diagnostics?.closeErrors || (Array.isArray(failure?.closeErrors) ? failure.closeErrors : []);
    previousEvidenceErrors = diagnostics?.evidenceErrors || (Array.isArray(failure?.evidenceErrors) ? failure.evidenceErrors : []);
  } catch (_diagnosticError) {}
  if (hasFailure) recordFailure(failure);
  if (saveEvidence) {
    try { await saveEvidence(); }
    catch (saveError) {
      evidenceErrors.push(saveError);
      if (!hasFailure) { failure = saveError; hasFailure = true; recordFailure(failure); }
    }
  }
  if (!hasFailure) {
    try { await cleanup?.(); }
    catch (cleanupError) {
      failure = cleanupError; hasFailure = true; recordFailure(failure);
      if (saveEvidence) {
        try { await saveEvidence(); }
        catch (saveError) { evidenceErrors.push(saveError); }
      }
    }
  }
  if (hasFailure) {
    const allCloseErrors = [...previousCloseErrors, ...closeErrors];
    const allEvidenceErrors = [...previousEvidenceErrors, ...evidenceErrors];
    if (diagnostics) {
      diagnostics.closeErrors = allCloseErrors;
      diagnostics.evidenceErrors = allEvidenceErrors;
    }
    if (failure && (typeof failure === "object" || typeof failure === "function") && closeErrors.length) {
      try {
        failure.closeErrors = allCloseErrors;
        failure.closeError = allCloseErrors[0];
      } catch (_attachmentError) {}
    }
    if (failure && (typeof failure === "object" || typeof failure === "function") && evidenceErrors.length) {
      try { failure.evidenceErrors = allEvidenceErrors; } catch (_attachmentError) {}
    }
    if (transportErrorDetails && allCloseErrors.length) {
      const details = allCloseErrors.map(value => value?.stack || String(value)).join("\n");
      const suffix = "\nTest resource close errors:\n" + details;
      try {
        if (!failure || typeof failure !== "object") throw new Error("Primitive test failure");
        failure.message = String(failure.message || failure) + suffix;
        failure.stack = String(failure.stack || failure.message) + suffix;
      } catch (_annotationError) {
        failure = Object.assign(new Error(String(failure) + suffix), { cause: failure });
      }
    }
    throw failure;
  }
}

module.exports = {
  workspaceRoot,
  uniqueTestDir,
  removeDir,
  withTimeout,
  finalizeTestResources,
  closeTestApplication,
  closeTestServer,
  listenTestServer,
  stopTestProcessTree
};
