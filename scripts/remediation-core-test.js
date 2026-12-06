const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const project = path.resolve(process.env.REMEDIATION_SOURCE_ROOT || path.join(__dirname, ".."));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-remediation-core-"));
const results = [];
const load = (file) => require(path.join(project, file));
async function check(id, name, fn) {
  try { await fn(); results.push({ id, name, passed: true }); }
  catch (error) { results.push({ id, name, passed: false, error: error.stack }); process.exitCode = 1; }
}

async function main() {
  const business = load("src/ai-business.js");
  const { aiQuestionDateFilters } = load("src/ai-context.js");
  const commission = load("src/shared/customer-commission.js");
  const { createMutationDelta } = load("src/mutation-delta.js");
  const csv = async (name, content) => {
    const file = path.join(runRoot, name + ".csv");
    fs.writeFileSync(file, content, "utf8");
    return business.parseDocumentFile(file);
  };
  await check("SURFACE-03", "ambiguous comma cannot turn 1,5 into 15; thousands remain valid", async () => {
    const parsed = await csv("quantities", 'name,quantity\nA,"1,5"\nB,"1,000"\nC,"12,000"\nD,2.5');
    assert.equal(parsed.rows.length, 4);
    assert.ok(parsed.rows[0].validationError);
    assert.equal(parsed.rows[1].quantity, 1000);
    assert.equal(parsed.rows[1].validationError, "");
    assert.equal(parsed.rows[2].quantity, 12000);
    assert.ok(parsed.rows[3].validationError);
  });
  await check("SURFACE-04", "invalid headerless lines retain source evidence", async () => {
    const parsed = await csv("headerless", "A,12,red,-1\nB,14,black,abc\nC,16,red,0\nD,18,red,2");
    assert.equal(parsed.rows.length, 4);
    assert.deepEqual(parsed.rows.map((row) => row.rawQuantity), ["-1", "abc", "0", "2"]);
    assert.ok(parsed.rows.slice(0, 3).every((row) => row.validationError));
    assert.equal(parsed.rows[3].validationError, "");
    const single = await csv("missing-quantity", "A,12,red,2\nUnstructured product description");
    assert.equal(single.rows.length, 2); assert.ok(single.rows[1].validationError);
    const noName = await csv("missing-identifier", "name,quantity\nA,1\n,7");
    assert.equal(noName.rows.length, 2); assert.equal(noName.rows[1].quantity, 7);
  });
  await check("SURFACE-02", "CSV row limit fails entire file", async () => {
    const content = "name,quantity\n" + Array.from({ length: 2000 }, (_, i) => `A${i},1`).join("\n");
    assert.equal((await csv("at-limit", content)).rows.length, 2000);
    await assert.rejects(csv("over-limit", content + "\nExcess,1"), { code: "AI_DOCUMENT_LIMIT_EXCEEDED" });
  });
  await check("SURFACE-02", "XLSX sheet and row limits fail without truncation", async () => {
    const XLSX = load("vendor/ai-runtime/node_modules/@e965/xlsx");
    for (const [name, sheetCount, rowCount] of [["sheets", 21, 1], ["rows", 1, 2001]]) {
      const workbook = XLSX.utils.book_new();
      for (let index = 0; index < sheetCount; index++) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
        ["name", "quantity"], ...Array.from({ length: rowCount }, (_, i) => [`A${i}`, 1])
      ]), `Sheet${index}`);
      const file = path.join(runRoot, name + ".xlsx");
      XLSX.writeFile(workbook, file);
      await assert.rejects(business.parseDocumentFile(file), { code: "AI_DOCUMENT_LIMIT_EXCEEDED" });
    }
  });
  await check("SURFACE-05", "quarters and Chinese day counts use exact requested period", () => {
    const now = new Date(2026, 8, 30, 12);
    assert.deepEqual(aiQuestionDateFilters("去年第一季度销量", now), { startDate: "2025-01-01", endDate: "2025-03-31" });
    assert.deepEqual(aiQuestionDateFilters("今年第二季度销量", now), { startDate: "2026-04-01", endDate: "2026-06-30" });
    assert.deepEqual(aiQuestionDateFilters("近一百天", now), { startDate: "2026-06-23", endDate: "2026-09-30" });
    assert.deepEqual(aiQuestionDateFilters("近一百零一天", now), { startDate: "2026-06-22", endDate: "2026-09-30" });
    assert.throws(() => aiQuestionDateFilters("第五季度", now), { code: "AI_PERIOD_CONFIRMATION_REQUIRED" });
    assert.throws(() => aiQuestionDateFilters("近百百天", now), { code: "AI_PERIOD_CONFIRMATION_REQUIRED" });
  });
  await check("FIN-04", "explicit rate units cannot guess or conflict", () => {
    const rule = (rate) => commission.normalizeRuleVersion({ name: "Test", type: "order_tier", currencyCode: "USD", tiers: [{ minAmount: 0, maxAmount: null, ...rate }] });
    for (const rate of [{ ratePercent: 200 }, { ratePercent: -0.00000001 }, { ratePercent: 100.00000001 }, { rateScale: -1 }, { rateScale: 100000001 }, { rate: 2 }, { rateBps: 10001 }, { ratePercent: 10, rateScale: 1 }]) assert.throws(() => rule(rate), { code: "COMMISSION_RULE_INVALID" });
    assert.equal(rule({ ratePercent: 10 }).tiers[0].rateScale, 10000000);
    assert.equal(rule({ rateBps: 1000 }).tiers[0].rateScale, 10000000);
  });
  await check("IPC-02", "commission group response does not overwrite customer cache", () => {
    const state = { customers: [{ id: 1, name: "Real Customer" }], auditLog: [] };
    const delta = createMutationDelta({ action: "desktop-commission-group-save", result: { id: 1, row: { id: 1, name: "Group" } }, state });
    assert.equal((delta?.customers?.upsert || []).length, 0);
    assert.ok(!JSON.stringify(delta).includes('"name":"Group"'));
  });
  await check("SURFACE-09", "arrears reminder preserves original currencies", () => {
    const rows = business.arrearsReminders({ configs: [{ code: "currency_code", value: "NGN" }], orders: [
      { id: 1, customer: "A", date: "2026-01-01", accountingDate: "2026-01-01", collectionProcessed: true, currencyCode: "CNY", arrearsAmount: 12.34 },
      { id: 2, customer: "A", date: "2026-01-01", accountingDate: "2026-01-01", collectionProcessed: true, currencyCode: "USD", arrearsAmount: 20 }
    ] }, new Date(2026, 8, 30));
    assert.equal(rows.length, 2);
    assert.ok(rows.some((row) => row.message.includes("CNY 12.34")));
    assert.ok(rows.some((row) => row.message.includes("USD 20")));
  });
  await check("SURFACE-06", "partial errors and missing completion cannot become successful answers", async () => {
    const { createAiService } = load("src/ai-service.js");
    for (const protocol of ["anthropic", "openai-responses", "openai-chat"]) {
      const first = protocol === "anthropic" ? { type: "content_block_delta", delta: { type: "text_delta", text: "Partial" } } : protocol === "openai-responses" ? { type: "response.output_text.delta", delta: "Partial" } : { choices: [{ delta: { content: "Partial" } }] };
      for (const ending of ["error", "missing", "complete"]) {
        const provider = { id: "mock", name: "Mock", baseUrl: "https://fixture.example/v1", protocol, enabled: true, customHeaders: {}, customBody: {} };
        const events = [];
        const terminal = ending === "error" ? { type: "error", error: { message: "Failure" } } : protocol === "anthropic" ? { type: "message_stop" } : protocol === "openai-responses" ? { type: "response.completed", response: { status: "completed" } } : { choices: [{ finish_reason: "stop" }] };
        const service = createAiService({ userDataPath: path.join(runRoot, protocol, ending), safeStorage: { isEncryptionAvailable: () => true, encryptString: (v) => Buffer.from(v), decryptString: (b) => b.toString() }, queryStore: async (k) => k === "providers" ? [provider] : [], mutateStore: async () => {}, fetchImpl: async () => new Response(`data: ${JSON.stringify(first)}\n\n${ending === "missing" ? "" : `data: ${JSON.stringify(terminal)}\n\n`}`, { headers: { "content-type": "text/event-stream" } }) });
        let failure;
        try { await service.chat({ requestId: `${protocol}-${ending}`, modelUniqueId: "mock::test", messages: [{ role: "user", content: "test" }] }, (event) => events.push(event)); } catch (error) { failure = error; }
        if (ending === "complete") { assert.ok(!failure, failure?.message); assert.ok(events.some((event) => event.type === "done")); }
        else { assert.ok(failure || events.some((event) => event.type === "error")); assert.ok(!events.some((event) => event.type === "done")); }
      }
    }
  });
  await check("SURFACE-06", "JSON fallback and Ollama truncation cannot complete successfully", async () => {
    const { createAiService } = load("src/ai-service.js");
    for (const [protocol, data, contentType] of [
      ["openai-chat", { choices: [{ message: { content: "Partial" }, finish_reason: "length" }] }, "application/json"],
      ["openai-responses", { status: "incomplete", output: [{ type: "message", content: [{ type: "output_text", text: "Partial" }] }] }, "application/json"],
      ["anthropic", { content: [{ type: "text", text: "Partial" }], stop_reason: "max_tokens" }, "application/json"],
      ["ollama", { message: { content: "Partial" }, done: true, done_reason: "length" }, "application/x-ndjson"]
    ]) {
      const provider = { id: "mock", name: "Mock", baseUrl: "https://fixture.example/v1", protocol, enabled: true, customHeaders: {}, customBody: {} }, events = [];
      const service = createAiService({ userDataPath: path.join(runRoot, "json-" + protocol), safeStorage: { isEncryptionAvailable: () => true, encryptString: (v) => Buffer.from(v), decryptString: (b) => b.toString() }, queryStore: async (key) => key === "providers" ? [provider] : [], mutateStore: async () => {},
        fetchImpl: async () => new Response(JSON.stringify(data), { headers: { "content-type": contentType } }) });
      await assert.rejects(service.chat({ requestId: protocol, modelUniqueId: "mock::test", messages: [{ role: "user", content: "test" }] }, (event) => events.push(event)));
      assert.ok(!events.some((event) => event.type === "done"));
    }
  });
  await check("CI-01", "failed first command cannot be hidden by successful second command", () => {
    for (const file of ["ci.yml", "release.yml"]) {
      const workflow = fs.readFileSync(path.join(project, ".github/workflows", file), "utf8");
      for (const line of workflow.split(/\r?\n/).filter((line) => /^\s+(?:run: )?(?:call npm\.cmd|node) /.test(line))) assert.ok(line.includes("|| exit /b 1"), line);
      assert.ok(workflow.includes("cloud/dashboard/package-lock.json"));
      assert.ok(workflow.includes("ci --prefix cloud\\dashboard"));
    }
    if (process.platform === "win32") {
      const file = path.join(runRoot, "failure.cmd");
      fs.writeFileSync(file, '@echo off\r\nnode -e "process.exit(7)" || exit /b 1\r\nnode -e "process.exit(0)" || exit /b 1\r\n');
      assert.equal(spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", file], { windowsHide: true }).status, 1);
    }
  });
}
main().catch((error) => { results.push({ id: "HARNESS", passed: false, error: error.stack }); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ project, results }, null, 2));
  for (const result of results) console.log(`${result.passed ? "PASS" : "FAIL"} ${result.id} ${result.name || ""}${result.passed ? "" : "\n" + result.error}`);
  console.log(`Evidence: ${runRoot}`);
});
