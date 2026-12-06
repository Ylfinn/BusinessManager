const { parseDocumentFile } = require("./ai-business");

function errorPayload(error) {
  const knownCode = String(error?.code || "");
  return {
    code: knownCode.startsWith("AI_DOCUMENT_") ? knownCode : "AI_DOCUMENT_CORRUPT",
    message: knownCode.startsWith("AI_DOCUMENT_")
      ? String(error?.message || "清单解析失败。")
      : "清单文件损坏或内容无法解析。"
  };
}

async function parseRequest(request = {}) {
  try {
    const result = request.mode === "chat-attachment"
      ? await require("./ai-attachments").parseAttachmentText(request.filePath)
      : await parseDocumentFile(request.filePath);
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized, "utf8") > Number(request.maxResultBytes || 8 * 1024 * 1024)) {
      const error = new Error("清单解析结果超过安全大小限制。");
      error.code = "AI_DOCUMENT_RESULT_TOO_LARGE";
      throw error;
    }
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: errorPayload(error) };
  }
}

function runNodeChild() {
  let responseSent = false;
  process.once("disconnect", () => {
    if (!responseSent) process.exit(1);
  });
  process.once("message", async (request) => {
    const response = await parseRequest(request);
    if (typeof process.send !== "function") {
      process.exitCode = 1;
      return;
    }
    try {
      process.send(response, (error) => {
        responseSent = !error;
        process.exitCode = error ? 1 : 0;
        try { process.disconnect(); } catch (_error) {}
      });
    } catch (_error) {
      process.exitCode = 1;
    }
  });
}

function runElectronUtility() {
  process.parentPort.once("message", async (event) => {
    const response = await parseRequest(event?.data);
    try {
      process.parentPort.postMessage(response);
      setImmediate(() => process.exit(0));
    } catch (_error) {
      process.exit(1);
    }
  });
}

if (process.parentPort?.once && process.parentPort?.postMessage) runElectronUtility();
else if (typeof process.send === "function") runNodeChild();
else process.exitCode = 1;
