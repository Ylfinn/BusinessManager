const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { fork } = require("child_process");

const DOCUMENT_PARSE_TIMEOUT_MS = 45 * 1000;
const DOCUMENT_RESULT_MAX_BYTES = 8 * 1024 * 1024;
const DOCUMENT_STDERR_MAX_BYTES = 64 * 1024;
const DOCUMENT_PROCESS_EXIT_GRACE_MS = 2000;
const DEFAULT_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 192,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4
});

function documentRunnerError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.status = code === "AI_DOCUMENT_PARSE_TIMEOUT"
    ? 504
    : code === "AI_DOCUMENT_PROCESS_UNAVAILABLE" ? 500 : 400;
  return error;
}

function documentHash(filePath, options = {}) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(filePath, { signal: options.signal });
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", () => reject(documentRunnerError("AI_DOCUMENT_CORRUPT", "清单文件无法读取。")));
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function normalizedResourceLimits(value = {}) {
  return {
    maxOldGenerationSizeMb: boundedInteger(value.maxOldGenerationSizeMb, DEFAULT_RESOURCE_LIMITS.maxOldGenerationSizeMb, 16, 1024),
    maxYoungGenerationSizeMb: boundedInteger(value.maxYoungGenerationSizeMb, DEFAULT_RESOURCE_LIMITS.maxYoungGenerationSizeMb, 4, 256),
    stackSizeMb: boundedInteger(value.stackSizeMb, DEFAULT_RESOURCE_LIMITS.stackSizeMb, 1, 16)
  };
}

function parserExecArgv(limits) {
  // V8 uses three semi-spaces for its young generation; keep their combined
  // budget at or below the requested Worker-compatible limit.
  const semiSpaceMb = Math.max(1, Math.floor(limits.maxYoungGenerationSizeMb / 3));
  return [
    `--max-old-space-size=${limits.maxOldGenerationSizeMb}`,
    `--max-semi-space-size=${semiSpaceMb}`,
    `--stack-size=${limits.stackSizeMb * 1024}`
  ];
}

function parserEnvironment({ electronNode = false } = {}) {
  const env = {};
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL", "TZ", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (electronNode) env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

function createNodeParserProcess(processPath, execArgv) {
  const child = fork(processPath, [], {
    cwd: path.resolve(__dirname, ".."),
    env: parserEnvironment({ electronNode: Boolean(process.versions.electron) }),
    execArgv,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
    serialization: "advanced"
  });
  return {
    child,
    stderr: child.stderr,
    kill: () => child.kill(),
    onError: (listener) => child.once("error", (error) => listener(error, "spawn")),
    onExit: (listener) => child.once("exit", listener),
    onMessage: (listener) => child.on("message", listener),
    onSpawn: (listener) => child.once("spawn", listener),
    send: (message, callback) => child.send(message, callback)
  };
}

function createElectronParserProcess(processPath, execArgv) {
  const { utilityProcess } = require("electron");
  if (!utilityProcess?.fork) throw new Error("Electron utilityProcess is unavailable.");
  const child = utilityProcess.fork(processPath, [], {
    cwd: path.resolve(__dirname, ".."),
    env: parserEnvironment(),
    execArgv,
    stdio: ["ignore", "ignore", "pipe"],
    serviceName: "AI Document Parser"
  });
  return {
    child,
    stderr: child.stderr,
    kill: () => child.kill(),
    onError: (listener) => child.once("error", () => listener(new Error("Document utility process failed."), "fatal")),
    onExit: (listener) => child.once("exit", (code) => listener(code, null)),
    onMessage: (listener) => child.on("message", listener),
    onSpawn: (listener) => child.once("spawn", listener),
    send: (message, callback) => {
      try {
        child.postMessage(message);
        callback?.(null);
      } catch (error) {
        callback?.(error);
      }
    }
  };
}

function createParserProcess(processPath, execArgv) {
  return process.versions.electron
    ? createElectronParserProcess(processPath, execArgv)
    : createNodeParserProcess(processPath, execArgv);
}

function appendStderr(current, chunk) {
  const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ""));
  const combined = current.length ? Buffer.concat([current, incoming]) : incoming;
  return combined.length > DOCUMENT_STDERR_MAX_BYTES
    ? combined.subarray(combined.length - DOCUMENT_STDERR_MAX_BYTES)
    : combined;
}

function stderrIndicatesMemoryLimit(stderr) {
  return /heap out of memory|allocation failed|memory limit/i.test(stderr.toString("utf8"));
}

function validatedResponse(message, maxResultBytes) {
  if (!message || typeof message !== "object" || typeof message.ok !== "boolean") {
    throw documentRunnerError("AI_DOCUMENT_CORRUPT", "清单解析进程返回了无效结果。");
  }
  if (!message.ok) {
    const requestedCode = String(message.error?.code || "");
    const code = requestedCode.startsWith("AI_DOCUMENT_") ? requestedCode : "AI_DOCUMENT_CORRUPT";
    const fallback = code === "AI_DOCUMENT_MEMORY_LIMIT"
      ? "清单解析超过内存限制，请拆分文件后重试。"
      : "清单文件损坏或内容无法解析。";
    throw documentRunnerError(code, String(message.error?.message || fallback));
  }
  let serialized;
  try {
    serialized = JSON.stringify(message.result);
  } catch (_error) {
    throw documentRunnerError("AI_DOCUMENT_CORRUPT", "清单解析结果无法序列化。");
  }
  if (Buffer.byteLength(serialized, "utf8") > maxResultBytes) {
    throw documentRunnerError("AI_DOCUMENT_RESULT_TOO_LARGE", "清单解析结果超过安全大小限制。");
  }
  return message.result;
}

function parseDocumentFileIsolated(filePath, options = {}) {
  if (options.signal?.aborted) return Promise.reject(documentRunnerError('AI_REQUEST_CANCELLED', '清单识别已取消。'));
  const requestedTimeoutMs = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeoutMs)
    ? Math.max(10, Math.min(DOCUMENT_PARSE_TIMEOUT_MS, requestedTimeoutMs))
    : DOCUMENT_PARSE_TIMEOUT_MS;
  const requestedResultBytes = Number(options.maxResultBytes);
  const maxResultBytes = Math.max(1024, Math.min(
    DOCUMENT_RESULT_MAX_BYTES,
    Number.isFinite(requestedResultBytes) ? requestedResultBytes : DOCUMENT_RESULT_MAX_BYTES
  ));
  const processPath = options.processPath || options.workerPath || path.join(__dirname, "ai-document-process.js");
  const limits = normalizedResourceLimits(options.resourceLimits);

  return new Promise((resolve, reject) => {
    let runtime;
    try {
      runtime = createParserProcess(processPath, parserExecArgv(limits));
    } catch (_error) {
      reject(documentRunnerError("AI_DOCUMENT_PROCESS_UNAVAILABLE", "清单解析进程无法启动，请重启软件后重试。"));
      return;
    }

    let settled = false;
    let response = null;
    let responseCount = 0;
    let stderr = Buffer.alloc(0);
    let spawnError = false;
    let fatalError = false;
    let timedOut = false;
    let exitGraceTimer = null;

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      callback(value);
    };
    const timeoutError = () => documentRunnerError("AI_DOCUMENT_PARSE_TIMEOUT", "清单解析超时，请拆分文件后重试。");
    const unavailableError = () => documentRunnerError("AI_DOCUMENT_PROCESS_UNAVAILABLE", "清单解析进程无法启动，请重启软件后重试。");

    runtime.stderr?.on("data", (chunk) => { stderr = appendStderr(stderr, chunk); });
    runtime.onMessage((message) => {
      responseCount += 1;
      if (responseCount === 1) response = message;
      else {
        response = null;
        try { runtime.kill(); } catch (_error) {}
      }
    });
    runtime.onError((_error, kind) => {
      if (kind === "fatal") {
        fatalError = true;
        return;
      }
      spawnError = true;
      try { runtime.kill(); } catch (_killError) {}
      finish(reject, unavailableError());
    });
    runtime.onExit((code, signal) => {
      if (timedOut) {
        finish(reject, timeoutError());
        return;
      }
      if (spawnError) {
        finish(reject, unavailableError());
        return;
      }
      if (code !== 0 || signal || fatalError) {
        const outOfMemory = fatalError || stderrIndicatesMemoryLimit(stderr);
        finish(reject, documentRunnerError(
          outOfMemory ? "AI_DOCUMENT_MEMORY_LIMIT" : "AI_DOCUMENT_CORRUPT",
          outOfMemory
            ? "清单解析超过内存限制，请拆分文件后重试。"
            : "清单解析进程异常退出，文件可能已损坏。"
        ));
        return;
      }
      try {
        finish(resolve, validatedResponse(response, maxResultBytes));
      } catch (error) {
        finish(reject, error);
      }
    });
    runtime.onSpawn(() => {
      runtime.send({ filePath, maxResultBytes, mode: options.mode }, (error) => {
        if (!error) return;
        spawnError = true;
        try { runtime.kill(); } catch (_error) {}
        finish(reject, unavailableError());
      });
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { runtime.kill(); } catch (_error) {}
      exitGraceTimer = setTimeout(() => finish(reject, timeoutError()), DOCUMENT_PROCESS_EXIT_GRACE_MS);
      exitGraceTimer.unref?.();
    }, timeoutMs);
    const onAbort = () => {
      try { runtime.kill(); } catch {}
      finish(reject, documentRunnerError('AI_REQUEST_CANCELLED', '清单识别已取消。'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    timer.unref?.();
  });
}

module.exports = {
  DOCUMENT_PARSE_TIMEOUT_MS,
  DOCUMENT_RESULT_MAX_BYTES,
  documentHash,
  parseDocumentFileInWorker: parseDocumentFileIsolated,
  parseDocumentFileIsolated
};
