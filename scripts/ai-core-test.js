const fs = require("fs");
const path = require("path");
const os = require("os");
const assert = require("assert");
const crypto = require("crypto");
const Module = require("module");

const testRoot = path.join(os.tmpdir(), `mpcopy-ai-test-${process.pid}-${Date.now()}`);
process.env.BUSINESS_MANAGER_USER_DATA = testRoot;
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => testRoot } };
  return originalLoad.call(this, request, parent, isMain);
};

const { loadState, queryAiStore, mutateAiStore } = require("../src/store");
const { createAiService, requestSpec, responseText, redactErrorText } = require("../src/ai-service");
const { catalogSnapshot, verifySignedCatalog } = require("../src/ai-catalog");
const { generateRestockRecommendations, arrearsReminders, inventoryReminders, parseDocumentFile, matchDocumentRows } = require("../src/ai-business");
const { documentHash, parseDocumentFileIsolated } = require("../src/ai-document-runner");
const { actorIdentity, aiAssistantSystemPrompt, aiQuestionDateFilters, normalizeDataScope, providerPolicyForRoutes, buildAiBusinessBundle, isRestockIntent, aiAnswerContract, formatTrustedFactBlock, formatTrustedRestockBlock, validateAiAnswer } = require("../src/ai-context");

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`protected:${Buffer.from(value).toString("base64")}`),
  decryptString: (buffer) => Buffer.from(buffer.toString().replace(/^protected:/, ""), "base64").toString()
};

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

function waitingResponse(signal, { contentType = "application/json", firstChunk = "" } = {}) {
  return new Response(new ReadableStream({
    start(controller) {
      if (firstChunk) controller.enqueue(Buffer.from(firstChunk));
      const abort = () => controller.error(signal?.reason || new Error("mock request aborted"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    }
  }), { headers: { "content-type": contentType } });
}

async function run() {
  fs.mkdirSync(testRoot, { recursive: true });
  await loadState();
  const builtinCatalog = catalogSnapshot();
  const agnesProvider = builtinCatalog.providers.find((provider) => provider.id === "agnes");
  const agnesModel = builtinCatalog.models.find((model) => model.providerId === "agnes" && model.modelId === "agnes-3.0-flash");
  assert.equal(agnesProvider?.protocol, "openai-chat");
  assert.equal(agnesProvider?.baseUrl, "https://apihub.agnes-ai.com/v1");
  assert.equal(agnesProvider?.defaultModel, "agnes-3.0-flash");
  assert(agnesModel?.capabilities.includes("text"));

  const catalogBytes = Buffer.from(JSON.stringify(builtinCatalog));
  const catalogKeyPair = crypto.generateKeyPairSync("ed25519");
  const catalogPublicKey = catalogKeyPair.publicKey.export({ type: "spki", format: "pem" });
  const catalogSignature = crypto.sign(null, catalogBytes, catalogKeyPair.privateKey);
  assert.equal(verifySignedCatalog(catalogBytes, catalogSignature, catalogPublicKey), true, "Valid Ed25519 catalog signatures must be accepted.");
  assert.equal(verifySignedCatalog(Buffer.concat([catalogBytes, Buffer.from(" ")]), catalogSignature, catalogPublicKey), false, "Tampered catalogs must be rejected.");

  let cancellationMode = "wait";
  const fetchImpl = async (url, options = {}) => {
    if (url.includes("bad.example")) return jsonResponse({ error: { message: "temporary upstream failure" } }, 500);
    if (url.includes("echo.example")) return jsonResponse({ error: { message: "draft-secret leaked" } }, 500);
    if (url.includes("slow-headers.example")) {
      return new Promise((_resolve, reject) => {
        const abort = () => reject(options.signal?.reason || new Error("mock request aborted"));
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (url.includes("slow-body.example")) return waitingResponse(options.signal);
    if (url.includes("partial-timeout.example")) {
      return waitingResponse(options.signal, {
        contentType: "text/event-stream",
        firstChunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`
      });
    }
    if (url.includes("large-json.example")) {
      return jsonResponse({ choices: [{ message: { content: "x".repeat(8 * 1024 * 1024) } }] });
    }
    if (url.includes("large-stream.example")) {
      return new Response(new Uint8Array(16 * 1024 * 1024 + 1), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes("broken-body.example")) {
      return new Response(new ReadableStream({
        start(controller) {
          queueMicrotask(() => controller.error(new Error("sensitive socket failure")));
        }
      }), { headers: { "content-type": "application/json" } });
    }
    if (url.includes("cancel.example")) {
      if (cancellationMode === "wait") return waitingResponse(options.signal, { contentType: "text/event-stream" });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK" } }] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" }
      });
    }
    if (url.endsWith("/models")) return jsonResponse({ data: [{ id: "model-a" }, { id: "vision-model" }] });
    if (url.includes("/chat/completions")) {
      const body = JSON.parse(options.body || "{}");
      return jsonResponse({ choices: [{ message: { content: body.messages?.at(-1)?.content === "只回复 OK" ? "OK" : "基于授权数据的回答" } }], usage: { total_tokens: 9 } });
    }
    if (url.includes("/responses")) return jsonResponse({ output_text: "response ok", usage: { total_tokens: 4 } });
    throw new Error(`Unexpected URL ${url}`);
  };

  const service = createAiService({ safeStorage, userDataPath: testRoot, queryStore: queryAiStore, mutateStore: mutateAiStore, fetchImpl });
  await assert.rejects(() => service.updateCatalog(), (error) => error?.code === "AI_CATALOG_SIGNATURE_KEY_MISSING", "Online catalog updates must fail closed when no release public key is configured.");
  const signedCatalogService = createAiService({
    safeStorage,
    userDataPath: testRoot,
    queryStore: queryAiStore,
    mutateStore: mutateAiStore,
    catalogPublicKey,
    fetchImpl: async (url) => url.endsWith(".sig")
      ? new Response(catalogSignature.toString("base64"), { status: 200 })
      : new Response(catalogBytes, { status: 200 })
  });
  assert.equal((await signedCatalogService.updateCatalog()).version, builtinCatalog.version, "A valid signed online catalog must load.");
  const saved = await service.saveProvider({ id: "good", name: "Good", protocol: "openai-chat", baseUrl: "https://good.example/v1", apiKey: "super-secret", defaultModel: "model-a", businessDataPolicy: "masked" });
  assert.equal(saved.apiKeyConfigured, true);
  assert.equal(saved.businessDataPolicy, "masked");
  const secretFile = fs.readFileSync(path.join(testRoot, "ai-secrets.json"), "utf8");
  assert(!secretFile.includes("super-secret"), "secret file must not contain plaintext key");
  const providerRows = await queryAiStore("providers");
  assert.equal(providerRows[0].apiKeyConfigured, true);
  assert(!JSON.stringify(providerRows).includes("super-secret"), "SQLite provider metadata must not contain key");
  await assert.rejects(() => service.saveProvider({ id: "embedded-secret", name: "Unsafe", protocol: "openai-chat", baseUrl: "https://good.example/v1", customHeaders: { Authorization: "Bearer should-not-save" } }), /专用API Key字段/);
  await assert.rejects(() => service.saveProvider({ id: "userinfo-secret", name: "Unsafe URL", protocol: "openai-chat", baseUrl: "https://alice:plain-secret@good.example/v1" }), (error) => error?.code === "AI_BASE_URL_CREDENTIALS_NOT_ALLOWED");
  await assert.rejects(() => service.saveProvider({ id: "cookie-secret", name: "Unsafe Cookie", protocol: "openai-chat", baseUrl: "https://good.example/v1", customHeaders: { Cookie: "session=plain-secret" } }), /专用API Key字段/);
  await assert.rejects(() => service.saveProvider({ id: "query-secret", name: "Unsafe Query", protocol: "openai-chat", baseUrl: "https://good.example/v1?api_key=plain-secret" }), (error) => error?.code === "AI_BASE_URL_CREDENTIALS_NOT_ALLOWED");
  await mutateAiStore("provider-upsert", { provider: { id: "legacy-unsafe", name: "Legacy Unsafe", protocol: "openai-chat", baseUrl: "https://alice:plain-secret@good.example/v1?token=plain-secret", customHeaders: { Cookie: "session=plain-secret", "X-Trace": "safe" }, customBody: { password: "plain-secret", temperature: 0.2 } } });
  const cleanedLegacyProvider = (await service.listProviders()).find((provider) => provider.id === "legacy-unsafe");
  assert.equal(cleanedLegacyProvider.baseUrl, "https://good.example/v1");
  assert.deepEqual(cleanedLegacyProvider.customHeaders, { "X-Trace": "safe" });
  assert.deepEqual(cleanedLegacyProvider.customBody, { temperature: 0.2 });
  assert(!JSON.stringify(await queryAiStore("providers")).includes("plain-secret"), "Legacy provider metadata secrets must be removed from SQLite on read.");
  await service.deleteProvider("legacy-unsafe");

  const discovered = await service.discoverModels("good");
  assert.equal(discovered.length, 2);
  assert(discovered[1].capabilities.includes("vision"));
  const quick = await service.testProvider("good", { modelId: "model-a" });
  assert.equal(quick.status, "partial");

  const draftProvider = { name: "Draft", protocol: "openai-chat", baseUrl: "https://good.example/v1", apiKey: "draft-secret", defaultModel: "model-a" };
  const draftBaseProbe = await service.probeProvider(draftProvider, { kind: "base" });
  assert.equal(draftBaseProbe.status, "healthy");
  assert.equal(draftBaseProbe.reachable, true);
  const draftModels = await service.probeProvider(draftProvider, { kind: "models" });
  assert.equal(draftModels.models.length, 2);
  const draftModelProbe = await service.probeProvider(draftProvider, { kind: "model", modelId: "model-a" });
  assert.equal(draftModelProbe.status, "healthy");
  assert.equal(draftModelProbe.modelId, "model-a");
  assert.equal((await queryAiStore("providers")).length, 1, "draft probing must not persist a provider");
  assert(!fs.readFileSync(path.join(testRoot, "ai-secrets.json"), "utf8").includes("draft-secret"), "draft probing must not persist its API key");
  await assert.rejects(service.probeProvider({ ...draftProvider, baseUrl: "https://echo.example/v1" }, { kind: "models" }), error => {
    assert(!String(error.message).includes("draft-secret"), "draft API keys must be redacted from probe errors");
    return true;
  });

  await service.saveProvider({ id: "bad", name: "Bad", protocol: "openai-chat", baseUrl: "https://bad.example/v1", apiKey: "bad-key", defaultModel: "bad-model" });
  const events = [];
  const chat = await service.chat({ requestId: "fallback-test", modelUniqueId: "bad::bad-model", fallbackModelIds: ["good::model-a"], messages: [{ role: "user", content: "分析库存" }] }, (event) => events.push(event));
  assert.equal(chat.providerId, "good");
  assert(events.some((event) => event.type === "route-error" && event.providerId === "bad"));
  assert(events.every((event) => !String(event.message || "").includes("temporary upstream failure")), "Raw upstream HTTP errors must not reach renderer events.");
  assert.equal(events.at(-1).type, "done");

  for (const provider of [
    { id: "slow-headers", baseUrl: "https://slow-headers.example/v1" },
    { id: "slow-body", baseUrl: "https://slow-body.example/v1" },
    { id: "partial-timeout", baseUrl: "https://partial-timeout.example/v1" },
    { id: "large-json", baseUrl: "https://large-json.example/v1" },
    { id: "large-stream", baseUrl: "https://large-stream.example/v1" },
    { id: "broken-body", baseUrl: "https://broken-body.example/v1" },
    { id: "cancel", baseUrl: "https://cancel.example/v1" }
  ]) {
    await service.saveProvider({
      ...provider,
      name: provider.id,
      protocol: "openai-chat",
      defaultModel: "model-a",
      timeoutMs: 1000
    });
  }
  const chatOnce = (providerId, requestId = `${providerId}-${crypto.randomUUID()}`) => service.chat({
    requestId,
    modelUniqueId: `${providerId}::model-a`,
    messages: [{ role: "user", content: "test" }]
  });
  await assert.rejects(() => chatOnce("slow-headers"), (error) => error?.code === "AI_REQUEST_TIMEOUT", "The deadline must include delayed response headers.");
  await assert.rejects(() => chatOnce("slow-body"), (error) => error?.code === "AI_REQUEST_TIMEOUT", "The deadline must include delayed JSON bodies.");
  await assert.rejects(
    () => chatOnce("partial-timeout"),
    (error) => error?.code === "AI_REQUEST_TIMEOUT" && error?.partialContent === "partial",
    "A timed-out partial stream must retain the timeout code without falling back and duplicating content."
  );
  await assert.rejects(() => chatOnce("large-json"), (error) => error?.code === "AI_RESPONSE_TOO_LARGE", "AI JSON must be capped at 8 MiB.");
  await assert.rejects(() => chatOnce("large-stream"), (error) => error?.code === "AI_RESPONSE_TOO_LARGE", "AI streams must be capped at 16 MiB.");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(
      () => chatOnce("broken-body"),
      (error) => error?.code === "AI_NETWORK_ERROR" && !String(error.message || "").includes("sensitive socket failure"),
      "Body-read network failures must use a stable sanitized error."
    );
  }
  await assert.rejects(() => chatOnce("broken-body"), (error) => error?.code === "AI_NO_AVAILABLE_MODEL", "Repeated body network failures must enter the circuit cooldown.");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const requestId = `cancel-${attempt}`;
    const canceled = chatOnce("cancel", requestId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(service.cancel(requestId), true);
    await assert.rejects(() => canceled, (error) => error?.code === "AI_REQUEST_CANCELLED", "User cancellation must retain its own error code.");
  }
  cancellationMode = "success";
  assert.equal((await chatOnce("cancel", "cancel-after-three")).content, "OK", "User cancellation must not count toward the provider circuit breaker.");
  for (const providerId of ["slow-headers", "slow-body", "partial-timeout", "large-json", "large-stream", "broken-body", "cancel"]) {
    await service.deleteProvider(providerId);
  }

  assert.equal(requestSpec({ protocol: "anthropic", baseUrl: "https://a.test/v1" }, "claude", [{ role: "user", content: "x" }], {}, "k").url, "https://a.test/v1/messages");
  assert.equal(requestSpec({ protocol: "openai-responses", baseUrl: "https://o.test/v1" }, "gpt", [], {}, "k").url, "https://o.test/v1/responses");
  assert(requestSpec({ protocol: "azure-openai", baseUrl: "https://azure.test", deployment: "dep", apiVersion: "2024-10-21" }, "model", [], {}, "k").url.includes("/openai/deployments/dep/chat/completions?api-version=2024-10-21"));
  assert(requestSpec({ protocol: "gemini", baseUrl: "https://g.test/v1beta" }, "gemini", [{ role: "user", content: "x" }], {}, "k").url.includes("models/gemini:generateContent?key=k"));
  assert.equal(requestSpec({ protocol: "ollama", baseUrl: "http://127.0.0.1:11434" }, "llama", [], {}, "").url, "http://127.0.0.1:11434/api/chat");
  assert.equal(responseText("gemini", { candidates: [{ content: { parts: [{ text: "yes" }] } }] }), "yes");
  assert.equal(responseText("anthropic", { content: [{ type: "text", text: "anthropic ok" }] }), "anthropic ok");
  assert.equal(responseText("ollama", { message: { content: "ollama ok" } }), "ollama ok");
  assert(!redactErrorText("Bearer abc123 ?key=secret").includes("abc123"));

  assert.deepEqual(aiQuestionDateFilters("查询2025年第2季度销售", new Date("2026-07-12T12:00:00Z")), { startDate: "2025-04-01", endDate: "2025-06-30" });
  assert.deepEqual(aiQuestionDateFilters("过去90天", new Date("2026-07-12T12:00:00Z")), { startDate: "2026-04-14", endDate: "2026-07-12" });
  assert.equal(actorIdentity({ id: 9, username: "alice" }).key, "user:9");
  const assistantPrompt = aiAssistantSystemPrompt();
  for (const rule of ["简洁、高效、逻辑清晰", "三轮静默核验", "不展示思维链", "无法确认", "必须明确列出需要补货的具体商品和建议补货数量", "必须逐字使用业务上下文提供的完整商品名称", "问“哪些、哪个、明细、排行、逐笔、列出”时必须给具体业务对象", "当前只能确认汇总，无法确认具体对象", "真实业务问题的最低字段要求"]) assert(assistantPrompt.includes(rule), `AI system prompt must include response rule: ${rule}`);
  assert.equal(isRestockIntent("分析最近三个月销量并给补货建议"), true);
  const arrearsContract = aiAnswerContract("哪些客户欠款超过60天？按金额排行");
  assert.equal(arrearsContract.businessType, "arrears");
  assert.equal(arrearsContract.listRequired, true);
  assert(arrearsContract.requiredFields.includes("欠款金额"));
  const comparisonContract = aiAnswerContract("对比本月与上月销售额为什么下降");
  assert.equal(comparisonContract.businessType, "report");
  assert.equal(comparisonContract.comparisonRequired, true);
  assert.equal(comparisonContract.explanationRequired, true);
  const summaryOnlyBlock = formatTrustedFactBlock([{ module: "customerArrears", label: "客户欠款", filters: {}, total: 5, returnedRows: 0, summary: { arrearsAmount: 1000 } }]);
  assert(summaryOnlyBlock.includes("当前只能确认汇总，无法确认具体对象"));
  assert.equal(normalizeDataScope("未知旧值"), "none");
  assert.equal(providerPolicyForRoutes([{ id: "good", businessDataPolicy: "detail" }, { id: "safe" }], ["good::a", "safe::b"]), "summary");
  const scopedCalls = [];
  const scopedSession = { user: { id: 9, username: "alice" }, access: { admin: false, dataScope: "selected", dataPolicy: "masked", salesReps: ["Alice Rep"] } };
  const scopedBundle = await buildAiBusinessBundle({
    question: "本月销售额和欠款是多少",
    session: scopedSession,
    state: { customers: [], salesReps: [{ name: "Alice Rep" }], goods: [] },
    queryList: async (options) => { scopedCalls.push(options); return { rows: [], total: 0, summary: { arrearsAmount: 0 } }; },
    queryStats: async (options) => { scopedCalls.push(options); return { rows: [{ date: "2026-07-01", orderAmount: 1200 }], total: 1, summary: { orderAmount: 1200, arrearsAmount: 300 } }; },
    can: (permission) => ["dailySales", "customerArrears"].includes(permission),
    providerPolicy: "detail"
  });
  assert.equal(Object.hasOwn(scopedSession.user, "salesRep"), false, "desktop users must not need a sales representative binding");
  assert(scopedCalls.length >= 2);
  assert(scopedCalls.every((call) => call.filters.salesRep === "Alice Rep"));
  assert(scopedCalls.every((call) => call.filters.exactSalesRep === "Alice Rep"));
  assert.equal(scopedBundle.dataPolicy, "masked");
  assert.equal(scopedBundle.context.meta.coreFactsVerified, true);
  assert.equal(scopedBundle.context.meta.answerContract.exactTotalRequired, true);
  assert(!JSON.stringify(scopedBundle.context).includes("Alice Rep"), "masked AI context must not expose the real sales representative name");
  assert.equal(validateAiAnswer("销售额 ₦1,200，预测 ₦900", scopedBundle.facts).unverifiedCurrencyClaims, 1);
  let restrictedQueryCalls = 0;
  const restrictedBundle = await buildAiBusinessBundle({
    question: "查看客户A的佣金账户流水",
    session: { user: { id: 9, username: "alice" }, access: { admin: false, dataScope: "selected", dataPolicy: "summary", salesReps: ["Alice Rep"] } },
    state: { customers: [{ name: "客户Alpha", salesRep: "Alice Rep" }], salesReps: [{ name: "Alice Rep" }], goods: [] },
    queryList: async () => { restrictedQueryCalls += 1; return { rows: [], total: 0, summary: {} }; },
    queryStats: async () => ({ rows: [], total: 0, summary: {} }),
    can: (permission) => permission === "commissionStats",
    providerPolicy: "summary"
  });
  assert.equal(restrictedQueryCalls, 0, "partial customer names must not reach customer-only ledger queries under scoped access");
  assert.equal(restrictedBundle.context.modules.commissionLedger.code, "AI_CUSTOMER_REQUIRED");

  const now = new Date("2026-07-12T12:00:00Z");
  const state = {
    goodsCategories: [{ id: 10, parentId: 0, name: "RAREGEN" }, { id: 11, parentId: 10, name: "STW" }],
    goods: [{ id: 1, categoryId: 11, sku: "A-1", name: "STW", size: "10", color: "Black", stock: 10, warn: 5 }],
    orders: [
      { orderNo: "A", customer: "Debtor", accountingDate: "2026-04-01", financialEffective: true, arrearsAmount: 1000, items: [{ goodsId: 1, itemName: "Alpha", size: "10", color: "Black", quantity: 10 }] },
      { orderNo: "B", customer: "Debtor", accountingDate: "2026-05-01", financialEffective: true, arrearsAmount: 0, items: [{ goodsId: 1, itemName: "Alpha", size: "10", color: "Black", quantity: 20 }] },
      { orderNo: "C", customer: "Debtor", accountingDate: "2026-06-01", financialEffective: true, arrearsAmount: 0, items: [{ goodsId: 1, itemName: "Alpha", size: "10", color: "Black", quantity: 30 }] },
      { orderNo: "UNPAID", customer: "Debtor", orderDate: "2026-06-15", arrearsAmount: 5000, items: [{ goodsId: 1, itemName: "Alpha", size: "10", color: "Black", quantity: 100 }] }
    ],
    inventoryMoves: []
  };
  const restock = generateRestockRecommendations(state, now);
  assert.equal(restock[0].forecastMonthlySales, 23);
  assert.equal(restock[0].recommendedQuantity, 41);
  assert.equal(restock[0].name, "RAREGEN STW");
  const inventoryNameBundle = await buildAiBusinessBundle({
    question: "哪些商品缺货",
    session: { user: { id: 1, username: "admin" }, access: { admin: true, dataScope: "all", dataPolicy: "detail" } },
    state,
    queryList: async () => ({ rows: [], total: 0, summary: {} }),
    queryStats: async () => ({ rows: [{ id: 1, goodsId: 1, name: "STW", size: "10", color: "Black", stock: 10, warn: 20 }], total: 1, summary: { stock: 10 } }),
    can: (permission) => permission === "inventoryWarn",
    providerPolicy: "detail"
  });
  assert.equal(inventoryNameBundle.context.modules.inventoryWarn.result.rows[0].name, "RAREGEN STW");
  const restockBundle = await buildAiBusinessBundle({
    question: "分析最近三个月商品销量，列出需补货商品及建议数量",
    session: { user: { id: 1, username: "admin" }, access: { admin: true, dataScope: "all", dataPolicy: "detail" } },
    state,
    queryList: async () => ({ rows: [], total: 0, summary: {} }),
    queryStats: async () => ({ rows: [], total: 0, summary: {} }),
    can: (permission) => ["merchandisingStats", "inventoryWarn"].includes(permission),
    providerPolicy: "summary",
    restockRecommendations: restock
  });
  assert.equal(restockBundle.dataPolicy, "summary");
  assert.equal(restockBundle.context.modules.restockRecommendations.result.detailOmitted, true, "summary providers must not receive product detail rows");
  assert.equal(restockBundle.facts.find((fact) => fact.module === "restockRecommendations").summary.recommendedQuantityTotal, 41);
  const restockBlock = formatTrustedRestockBlock(restock);
  assert(restockBlock.includes("RAREGEN STW · 10 · Black"));
  assert(restockBlock.includes("| 10 / 20 / 30 | 10 | **41** |"));
  assert.equal(arrearsReminders(state, now)[0].severity, "critical");
  assert.equal(arrearsReminders(state, now)[0].amount, 1000, "未首收款订单不能进入AI欠款提醒金额。");
  assert(inventoryReminders({ ...state, goods: [{ ...state.goods[0], stock: 0 }] }, now).some((row) => row.severity === "critical"));

  const csvPath = path.join(testRoot, "factory.csv");
  fs.writeFileSync(csvPath, "SKU,商品名称,尺寸,颜色,数量\nA-1,RAREGEN STW,10,Black,8\n", "utf8");
  const parsed = await parseDocumentFileIsolated(csvPath);
  const matched = matchDocumentRows(parsed.rows, state.goods, state);
  assert.equal(matched[0].status, "matched");
  assert.equal(matched[0].goodsId, 1);
  assert.equal(matched[0].match.name, "RAREGEN STW");
  assert.equal(await documentHash(csvPath), crypto.createHash("sha256").update(fs.readFileSync(csvPath)).digest("hex"), "Document hashes must be computed accurately by the asynchronous stream implementation.");

  const unsupportedPath = path.join(testRoot, "factory.doc");
  fs.writeFileSync(unsupportedPath, "unsupported", "utf8");
  await assert.rejects(() => parseDocumentFileIsolated(unsupportedPath), (error) => error?.code === "AI_DOCUMENT_UNSUPPORTED");
  const corruptPdfPath = path.join(testRoot, "corrupt.pdf");
  fs.writeFileSync(corruptPdfPath, crypto.randomBytes(256));
  for (let index = 0; index < 8; index += 1) {
    await assert.rejects(() => parseDocumentFileIsolated(corruptPdfPath), (error) => error?.code === "AI_DOCUMENT_CORRUPT");
  }
  assert.equal((await parseDocumentFileIsolated(csvPath)).rows.length, 1, "Repeated corrupt PDFs must not destabilize later document parsing.");
  const corruptWorkbookPath = path.join(testRoot, "corrupt.xlsx");
  fs.writeFileSync(corruptWorkbookPath, crypto.randomBytes(64));
  await assert.rejects(() => parseDocumentFileIsolated(corruptWorkbookPath), (error) => error?.code === "AI_DOCUMENT_CORRUPT");
  const tooLargePath = path.join(testRoot, "too-large.csv");
  const tooLargeHandle = fs.openSync(tooLargePath, "w");
  fs.ftruncateSync(tooLargeHandle, 25 * 1024 * 1024 + 1);
  fs.closeSync(tooLargeHandle);
  await assert.rejects(() => parseDocumentFileIsolated(tooLargePath), (error) => error?.code === "AI_DOCUMENT_FILE_TOO_LARGE");
  await assert.rejects(
    () => parseDocumentFileIsolated(csvPath, { processPath: path.join(__dirname, "ai-process-hang-fixture.js"), timeoutMs: 20 }),
    (error) => error?.code === "AI_DOCUMENT_PARSE_TIMEOUT",
    "Document parser processes must be terminated at the wall-clock deadline."
  );
  await assert.rejects(
    () => parseDocumentFileIsolated(csvPath, { processPath: path.join(__dirname, "ai-process-crash-fixture.js") }),
    (error) => error?.code === "AI_DOCUMENT_CORRUPT",
    "An abnormal parser exit must stay isolated from the host process."
  );
  assert.equal((await parseDocumentFileIsolated(csvPath)).rows.length, 1, "A parser crash must not poison the next isolated parse.");
  await assert.rejects(
    () => parseDocumentFileIsolated(csvPath, {
      processPath: path.join(__dirname, "ai-process-memory-fixture.js"),
      timeoutMs: 10000,
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4, stackSizeMb: 1 }
    }),
    (error) => error?.code === "AI_DOCUMENT_MEMORY_LIMIT",
    "Real parser heap exhaustion must map to a stable memory-limit error."
  );
  const resultLimitPath = path.join(testRoot, "result-limit.csv");
  fs.writeFileSync(resultLimitPath, [
    "商品名称,尺寸,颜色,数量",
    ...Array.from({ length: 100 }, (_, index) => `${"LONG-NAME-".repeat(12)}${index},10,Black,1`)
  ].join("\n"), "utf8");
  await assert.rejects(
    () => parseDocumentFileIsolated(resultLimitPath, { maxResultBytes: 1024 }),
    (error) => error?.code === "AI_DOCUMENT_RESULT_TOO_LARGE",
    "Serialized parser output must be bounded before it crosses the process boundary."
  );

  const multilineCsvPath = path.join(testRoot, "factory-multiline.csv");
  fs.writeFileSync(multilineCsvPath, '商品名称,尺寸,颜色,数量\n"RAREGEN\nSTW",10,Black,8\n', "utf8");
  const multilineParsed = await parseDocumentFile(multilineCsvPath);
  assert.equal(multilineParsed.rows.length, 1, "Quoted multiline CSV fields must remain one logical row.");
  assert.equal(matchDocumentRows(multilineParsed.rows, state.goods, state)[0].status, "matched");

  const emptyCsvPath = path.join(testRoot, "factory-empty.csv");
  fs.writeFileSync(emptyCsvPath, "商品名称,尺寸,颜色,数量\n", "utf8");
  const emptyParsed = await parseDocumentFile(emptyCsvPath);
  assert.equal(emptyParsed.requiresConfirmation, true, "Empty parsed text documents must be marked for confirmation.");

  const XLSX = require("../vendor/ai-runtime/node_modules/@e965/xlsx");
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["QUEEN HAIR FACTORY SHIPPING LIST"],
    ["Shipment No", "F-100"],
    [],
    ["货品描述", "尺码（inch）", "色号", "实发数量（PCS）"],
    ["RAREGEN STW", "10寸", "Black", "8 PCS"],
    ["合计", "", "", 8]
  ]), "Shipping");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["Product Description", "QTY (PCS)"],
    ["RAREGEN STW / 10 / Black", "3 pcs"]
  ]), "Combined");
  const flexibleWorkbookPath = path.join(testRoot, "flexible-factory-list.xlsx");
  XLSX.writeFile(workbook, flexibleWorkbookPath);
  let eventLoopTicks = 0;
  const eventLoopTicker = setInterval(() => { eventLoopTicks += 1; }, 1);
  const flexibleWorkbook = await parseDocumentFileIsolated(flexibleWorkbookPath);
  clearInterval(eventLoopTicker);
  assert(eventLoopTicks > 0, "Spreadsheet parsing in an isolated process must leave the main event loop responsive.");
  assert.deepEqual(flexibleWorkbook.parsedSheets, ["Shipping", "Combined"]);
  assert.equal(flexibleWorkbook.rows.length, 2);
  assert.equal(flexibleWorkbook.rows[0].sourceLine, 5);
  assert.equal(flexibleWorkbook.rows[0].quantity, 8);
  assert.equal(flexibleWorkbook.rows[1].quantity, 3);
  const flexibleMatches = matchDocumentRows(flexibleWorkbook.rows, state.goods, state);
  assert(flexibleMatches.every((row) => row.status === "matched" && row.goodsId === 1));

  const utf16CsvPath = path.join(testRoot, "utf16-semicolon.csv");
  const utf16Csv = "商品全称;规格;颜色号;出货数量\r\nRAREGEN STW;10;Black;6件\r\n";
  fs.writeFileSync(utf16CsvPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Csv, "utf16le")]));
  const utf16Rows = (await parseDocumentFile(utf16CsvPath)).rows;
  assert.equal(utf16Rows[0].quantity, 6);
  assert.equal(matchDocumentRows(utf16Rows, state.goods, state)[0].status, "matched");

  const headerlessPath = path.join(testRoot, "headerless-list.txt");
  fs.writeFileSync(headerlessPath, "RAREGEN STW\t10\tBlack\t4 PCS\n", "utf8");
  const headerlessRows = (await parseDocumentFile(headerlessPath)).rows;
  assert.equal(headerlessRows[0].quantity, 4);
  assert.equal(matchDocumentRows(headerlessRows, state.goods, state)[0].status, "matched");

  const decimalPath = path.join(testRoot, "decimal-quantity.csv");
  fs.writeFileSync(decimalPath, "商品名称,尺寸,颜色,数量\nRAREGEN STW,10,Black,2.5 PCS\n", "utf8");
  const decimalMatch = matchDocumentRows((await parseDocumentFile(decimalPath)).rows, state.goods, state)[0];
  assert.equal(decimalMatch.status, "matched");
  assert.equal(decimalMatch.validationError, "数量必须是正整数");

  const snapshot = await queryAiStore("snapshot");
  assert.equal(snapshot.providers.length, 2);
  assert(!JSON.stringify(snapshot).includes("super-secret"), "AI backup snapshot must exclude API keys");
  await mutateAiStore("snapshot-replace", { snapshot: { ...snapshot, providers: snapshot.providers.filter((row) => row.id === "good"), models: snapshot.models.filter((row) => row.providerId === "good") } });
  assert.deepEqual((await queryAiStore("providers")).map((row) => row.id), ["good"]);

  console.log(JSON.stringify({ providers: 2, discovered: discovered.length, fallback: chat.providerId, restock: restock[0].recommendedQuantity, reminder: "critical", document: matched[0].status }));
  console.log("AI_CORE_TEST_PASS");
}

run().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch (_error) {}
});
