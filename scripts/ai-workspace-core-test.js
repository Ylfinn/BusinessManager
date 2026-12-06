const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-ai-workspace-"));
process.env.BUSINESS_MANAGER_USER_DATA = path.join(root, "data");
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";
const originalLoad = Module._load;
let parseOverride;
Module._load = function(name, parent, main) {
  if (name === "electron") return { app: { getPath: () => process.env.BUSINESS_MANAGER_USER_DATA } };
  const result = originalLoad.call(this, name, parent, main);
  if (name === "./ai-document-runner") return { ...result, parseDocumentFileIsolated: (...args) => parseOverride ? parseOverride(...args) : result.parseDocumentFileIsolated(...args) };
  return result;
};
const { loadState, queryAiStore, mutateAiStore } = require("../src/store");
const { createAiService, responseText } = require("../src/ai-service");
const { createAttachmentStore, parseAttachmentText } = require("../src/ai-attachments");
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: bytes => bytes.toString() };

(async () => {
  await loadState();
  const packets = new Map();
  let visionStarted, visionCalls = 0;
  const fetchImpl = async (url, options) => {
    const host = new URL(url).hostname.split(".")[0];
    if (host === "vision") {
      visionCalls += 1; visionStarted?.();
      return new Promise((_resolve, reject) => {
        if (options.signal.aborted) reject(options.signal.reason);
        else options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      });
    }
    if (host === "cancel" || host === "broken") {
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"已生成 12.50\\n"}}]}\n\n'));
        if (host === "broken") setTimeout(() => controller.error(new Error("socket lost")), 10);
        else options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
      } }), { headers: { "content-type": "text/event-stream" } });
    }
    const wire = packets.get(host);
    assert(wire, "Unexpected mocked model endpoint: " + url);
    const bytes = Buffer.from(wire);
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
      controller.close();
    } }), { headers: { "content-type": host === "ollama" ? "application/x-ndjson" : "text/event-stream" } });
  };
  const service = createAiService({ safeStorage, userDataPath: root, queryStore: queryAiStore, mutateStore: mutateAiStore, fetchImpl });
  const bodyParts = ["  开始", "\n", "\n| 名称 | 数量 |", "\n| --- | --- |", "\n| Sample", " | 12.50 |\n"];
  const reasoningParts = ["整理", " ", "资料。"];
  const protocols = [
    ["chat", "openai-chat", (text, reason) => ({ choices: [{ delta: reason ? { reasoning_content: text } : { content: text } }] })],
    ["responses", "openai-responses", (text, reason) => ({ type: reason ? "response.reasoning_summary_text.delta" : "response.output_text.delta", delta: text })],
    ["anthropic", "anthropic", (text, reason) => ({ type: "content_block_delta", delta: reason ? { type: "thinking_delta", thinking: text } : { type: "text_delta", text } })],
    ["gemini", "gemini", (text, reason) => ({ candidates: [{ content: { parts: [{ text, ...(reason ? { thought: true } : {}) }] } }] })],
    ["ollama", "ollama", (text, reason) => ({ message: reason ? { thinking: text } : { content: text } })]
  ];
  for (const [id, protocol, encode] of protocols) {
    await service.saveProvider({ id, name: id, protocol, baseUrl: "https://" + id + ".example/v1", defaultModel: "test", timeoutMs: 1000 });
    const complete = ({ chat: { choices: [{ finish_reason: "stop" }] }, responses: { type: "response.completed" },
      anthropic: { type: "message_stop" }, gemini: { candidates: [{ finishReason: "STOP" }] }, ollama: { done: true } })[id];
    packets.set(id, [...reasoningParts.map(part => encode(part, true)), ...bodyParts.map(part => encode(part, false)), complete]
      .map(event => (id === "ollama" ? "" : "data: ") + JSON.stringify(event)).join(id === "ollama" ? "\n" : "\r\n\r\n"));
    const events = [];
    const result = await service.chat({ requestId: id, modelUniqueId: id + "::test", messages: [{ role: "user", content: "Format test" }] }, event => events.push(event));
    assert.equal(result.content, bodyParts.join(""), protocol + " must retain whitespace, Unicode and exact numbers");
    assert.equal(result.reasoning, reasoningParts.join(""));
    assert.equal(events.filter(event => event.type === "delta").map(event => event.text).join(""), result.content);
    assert.equal(events.filter(event => event.type === "reasoning").map(event => event.text).join(""), result.reasoning);
  }
  assert.equal(responseText("openai-chat", { choices: [{ message: { content: "  12.50\n" } }] }), "  12.50\n");
  assert.equal(responseText("anthropic", { content: [{ type: "thinking", text: "private", thinking: "private" }, { type: "text", text: "  public\n" }] }), "  public\n");
  assert.equal(responseText("gemini", { candidates: [{ content: { parts: [{ text: "private", thought: true }, { text: "  public\n" }] } }] }), "  public\n");
  for (const id of ["cancel", "broken", "vision"]) await service.saveProvider({ id, name: id, protocol: "openai-chat", baseUrl: "https://" + id + ".example/v1", defaultModel: "test" });
  const chat = (id, onEvent) => service.chat({ requestId: id, modelUniqueId: id + "::test", fallbackModelIds: ["chat::test"], messages: [{ role: "user", content: "test" }] }, onEvent);
  await assert.rejects(chat("cancel", event => { if (event.type === "delta") service.cancel("cancel"); }), error => error.code === "AI_REQUEST_CANCELLED" && error.partialContent === "已生成 12.50\n");
  const routeEvents = [];
  await assert.rejects(chat("broken", event => routeEvents.push(event)), error => error.code === "AI_STREAM_INTERRUPTED" && error.partialContent === "已生成 12.50\n");
  assert(!routeEvents.some(event => event.type === "start" && event.providerId === "chat"), "Partial content cannot be duplicated by fallback");
  const image = path.join(root, "scan.png"); fs.writeFileSync(image, Buffer.from([137, 80, 78, 71]));
  const ready = new Promise(resolve => { visionStarted = resolve; });
  const recognizing = service.analyzeDocument({ filePath: image, mimeType: "image/png", modelUniqueId: "vision::test", requestId: "vision-cancel", textOnly: true });
  await ready; assert(service.cancel("vision-cancel"));
  await assert.rejects(recognizing, error => error.code === "AI_REQUEST_CANCELLED");
  const early = service.analyzeDocument({ filePath: image, mimeType: "image/png", modelUniqueId: "vision::test", requestId: "vision-early", textOnly: true });
  assert(service.cancel("vision-early"));
  await assert.rejects(early, error => error.code === "AI_REQUEST_CANCELLED");
  assert.equal(visionCalls, 1, "Cancellation before provider resolution must not contact the provider");

  const attachments = createAttachmentStore();
  const textFile = path.join(root, "attachment.txt"); fs.writeFileSync(textFile, "附件是资料。\n\n金额 12.50\n", "utf8");
  try {
    const [entry] = await attachments.add([textFile], "1:user:1:ledger-A");
    assert(!entry.filePath, "The renderer must only receive an opaque attachment ID");
    assert.equal(attachments.get(entry.id, "1:user:1:ledger-A").text, "附件是资料。\n\n金额 12.50\n");
    assert.throws(() => attachments.get(entry.id, "1:user:2:ledger-A"), /不属于/);
    assert.throws(() => attachments.list([entry.id, entry.id], "1:user:1:ledger-A"), /不同附件/);
    await assert.rejects(attachments.add(Array(6).fill(textFile), "1:user:1:ledger-A"), /最多选择/);
    const large = path.join(root, "large.txt"); fs.closeSync(fs.openSync(large, "w")); fs.truncateSync(large, 25 * 1024 ** 2 + 1);
    await assert.rejects(attachments.add([large], "1:user:1:ledger-A"), /25MB/);
    fs.writeFileSync(textFile, "甲".repeat(24001));
    const truncated = await parseAttachmentText(textFile); assert.equal(truncated.text.length, 24000); assert.equal(truncated.truncated, true);
    let finishParse, parsingStarted;
    const parsing = new Promise(resolve => { parsingStarted = resolve; });
    parseOverride = () => { parsingStarted(); return new Promise(resolve => { finishParse = resolve; }); };
    const pending = attachments.add([textFile], "1:user:1:ledger-A");
    await parsing; attachments.clearOwner("1:");
    finishParse({ text: "late result", needsVision: false });
    await assert.rejects(pending, /账号或账本已变化/);
    assert.throws(() => attachments.get(entry.id, "1:user:1:ledger-A"), /已过期/);
  } finally { parseOverride = undefined; attachments.close(); }
  console.log("AI_WORKSPACE_CORE_TEST_PASS (5 protocols, exact content, independent reasoning, partial/cancel, vision cancel, attachment ownership/limits)");
})().finally(() => { Module._load = originalLoad; fs.rmSync(root, { recursive: true, force: true }); }).catch(error => { console.error(error.stack || error); process.exitCode = 1; });
