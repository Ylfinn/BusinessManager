const resourceDiagnostics = {};
const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { _electron: electron } = require("../vendor/test-runner/node_modules/playwright");
const electronPath = require("../vendor/test-runner/node_modules/electron");
const { removeDir, finalizeTestResources, closeTestApplication, closeTestServer, listenTestServer } = require("./test-paths");
const { completeFixtureState } = require('./fixtures/complete-ui-fixture.cjs');

const cwd = path.resolve(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-experience-test-"));
const shots = process.env.BUSINESS_MANAGER_EXPERIENCE_SCREENSHOTS || path.join(os.tmpdir(), "business-manager-interface-qa", "desktop");
const answer = "## 本次整理\n\n已整理 **3 项**，金额 12.50，日期 2026-09-12。\n\n12.50 为示例数值。\n\n-12.50 为示例负数。\n\n| 项目 | 数量 |\n| --- | --- |\n| 测试商品 | 3 |\n\n> 先核对，再处理。\n\n```text\n  保留两个空格\n```\n\n[官方文档](https://example.com/docs)\n\n<script>window.unsafeMarkdown = true</script>";

async function stable(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished.catch(() => {})));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function openModule(page, id) {
  await page.evaluate(id => setActive(id), id);
  await page.waitForFunction(id => state.activeModuleId === id, id);
}

async function geometry(page, label) {
  await stable(page);
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - innerWidth,
    nativeSelects: [...document.querySelectorAll("select:not(.smart-select-native-mirror)")].filter(n => {
      const r = n.getBoundingClientRect(), s = getComputedStyle(n);
      return r.width && r.height && s.visibility !== "hidden" && s.display !== "none";
    }).map(n => n.outerHTML.slice(0, 150)),
    content: document.querySelector("#pageTitle")?.textContent
  }));
  assert(result.content, label + " must render a page title");
  assert(result.overflow <= 1, label + " overflows: " + JSON.stringify(result));
  assert.deepEqual(result.nativeSelects, [], label + " must use consistent searchable controls");
  await page.screenshot({ path: path.join(shots, label + ".png") });
}

(async () => {
  fs.mkdirSync(shots, { recursive: true });
  let releaseStream, streamStarted;
  const streamReady = () => new Promise(resolve => { streamStarted = resolve; });
  const provider = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ data: [{ id: "experience-model" }] })); }
    let body = ""; for await (const part of req) body += part;
    const payload = JSON.parse(body || "{}");
    if (payload.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = delta => res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
      emit({ reasoning_content: "整理可见材料。" });
      emit({ content: answer.slice(0, 25) });
      streamStarted?.();
      releaseStream = () => { emit({ content: answer.slice(25) }); res.end("data: [DONE]\n\n"); };
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { total_tokens: 2 } }));
  });
  let app, page;
  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    await listenTestServer(provider);
    app = await electron.launch({ executablePath: electronPath, cwd,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", "--user-data-dir=" + path.join(root, "chrome"), cwd],
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: path.join(root, "data"), BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
    });
    page = await app.firstWindow(); page.setDefaultTimeout(15000);
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type=submit]").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error" && /Content Security Policy|ReferenceError|TypeError/.test(message.text())) errors.push(message.text()); });

    await page.evaluate(async (data) => {
      const base = data.orders[0];
      if (!base) throw new Error("Report fixture requires a seed order");
      data.orders = Array.from({ length: 45 }, (_, i) => {
        const order = { ...structuredClone(base), id: 90000 + i, orderNo: "XP" + String(i).padStart(4, "0"), date: "2026-09-12 12:00:00", clientOrderId: "", paymentRecords: [] };
        order.items.forEach((item, index) => { item.lineId = order.orderNo + ":" + (index + 1); });
        return order;
      });
      data.returns = []; data.sampleRecords = []; data.financialAdjustments = [];
      await window.desktopAPI.saveAppState(data, { action: "test-fixture-import", baseRevision: data.__revision });
      state.data = await window.desktopAPI.getAppState();
    }, await completeFixtureState(app, page, path.join(root, 'data'), 'business-manager-experience-test-'));
    await app.evaluate(({ ipcMain, dialog }, root) => {
      const fixture = globalThis.__experience = { queries: [], held: {}, gates: new Map(), backupCalls: 0 };
      for (const channel of ["db:query-list", "db:query-stats", "ai:reminders/list", "ai:restock/generate", "ai:documents/list", "ai:providers/list"]) {
        const original = ipcMain._invokeHandlers.get(channel);
        if (typeof original !== "function") throw new Error("Missing IPC handler: " + channel);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, async (event, args) => {
          if (channel.startsWith("db:")) fixture.queries.push({ channel, args });
          if (fixture.held[channel]) { fixture.held[channel] = false; await new Promise(resolve => fixture.gates.set(channel, resolve)); }
          return original(event, args);
        });
      }
      ipcMain.removeHandler("cloud:backup-list");
      ipcMain.handle("cloud:backup-list", () => ({ occupiedBytes: 4.3 * 1024 ** 2, quotaBytes: 500 * 1024 ** 2,
        backups: ["主电脑", "备用电脑"].map((name, i) => ({ id: "backup-" + i, local_date: "2026-09-" + (12 - i), device_name: name, created_at: "2026-09-12T02:00:00Z", health_status: i ? "failed" : "healthy", original_bytes: 2 * 1024 ** 2, app_version: "1.0.0" })) }));
      ipcMain.removeHandler("cloud:backup-run");
      ipcMain.handle("cloud:backup-run", async () => { fixture.backupCalls += 1; return { ok: true }; });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: root + "/report.xlsx" });
    }, root);

    await page.setViewportSize({ width: 1440, height: 900 });
    await openModule(page, "reportStats");
    await page.locator('.report-card:not([aria-busy="true"]) .report-preview tbody tr').first().waitFor();
    assert.equal(await page.locator(".report-card").count(), 1, "Only the active report should render");
    assert.equal(await page.locator(".report-preview tbody tr").count(), 20);
    const firstRows = await page.locator(".report-preview").innerText();
    await page.locator(".report-pagination").getByRole("button", { name: "下一页", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".report-pagination")?.textContent.includes("21–40"));
    const queries = await app.evaluate(() => globalThis.__experience.queries);
    assert(queries.some(row => row.args?.module === "orderManage" && row.args.page === 2 && row.args.pageSize === 20), "Report page 2 must be queried in SQLite");
    assert.notEqual(await page.locator(".report-preview").innerText(), firstRows);
    assert(!queries.some(row => row.channel === "db:query-stats"), "Opening one detail report must not query other statistic reports");
    await page.locator(".report-column-disclosure summary").click();
    const countBefore = queries.length;
    await page.locator(".report-column-options input").last().uncheck();
    assert.equal((await app.evaluate(() => globalThis.__experience.queries)).length, countBefore, "Changing columns must reuse the current page");
    await page.locator(".report-column-disclosure summary").click();
    await page.locator(".report-export-current").click();
    await page.waitForFunction(() => Boolean(window.__lastReportExportPath));
    await page.getByRole("button", { name: "知道了", exact: true }).click();
    const XLSX = require("../vendor/ai-runtime/node_modules/@e965/xlsx");
    const workbook = XLSX.readFile(await page.evaluate(() => window.__lastReportExportPath));
    assert.equal(XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 }).filter(row => row.some(cell => /^XP\d{4}$/.test(String(cell)))).length, 45, "Export must contain all filtered records, not only preview page 2");
    await geometry(page, "reports-1440");

    await openModule(page, "cloudBackup");
    await page.locator(".cloud-storage-progress").waitFor();
    const usage = await page.locator(".cloud-storage-progress").evaluate(n => ({ tag: n.tagName, value: n.value, max: n.max, style: n.getAttribute("style") }));
    assert.equal(usage.tag, "PROGRESS"); assert(Math.abs(usage.value - 0.86) < 0.00001); assert.equal(usage.max, 100); assert.equal(usage.style, null);
    await page.getByRole("searchbox", { name: "搜索备份记录" }).fill("主电脑");
    assert.equal(await page.locator(".cloud-backup-row:visible").count(), 1);
    await page.getByRole("searchbox", { name: "搜索备份记录" }).fill("");
    await page.getByRole("combobox", { name: "备份健康状态", exact: true }).click();
    await page.getByRole("option", { name: "需要检查", exact: true }).click();
    assert.equal(await page.locator(".cloud-backup-row:visible").count(), 1);
    assert((await page.locator(".cloud-backup-row:visible").innerText()).includes("备用电脑"));
    await geometry(page, "backup-1440");
    const edgeUsage = await page.evaluate(() => [RendererCloudPages.storageUsage(0, 500), RendererCloudPages.storageUsage(undefined, undefined), RendererCloudPages.storageUsage(600, 500)]);
    assert.equal(edgeUsage[0].percent, 0); assert.equal(edgeUsage[1].known, false); assert.equal(edgeUsage[2].percent, 100); assert.equal(edgeUsage[2].overQuota, true);

    await openModule(page, "usageGuide");
    await page.getByRole("searchbox", { name: "搜索使用教程" }).fill("Agnes");
    await page.locator(".help-search-result").first().click();
    assert((await page.locator(".help-reading").innerText()).includes("agnes-3.0-flash"));
    assert((await page.locator(".help-reading").innerText()).includes("deepseek-v4-flash"));
    await geometry(page, "tutorial-1440");

    await page.evaluate(async baseUrl => {
      await window.desktopAPI.ai.saveProvider({ id: "experience", name: "本地验收模型", protocol: "openai-chat", baseUrl, apiKey: "local-test-key", defaultModel: "experience-model", businessDataPolicy: "summary" });
      await window.desktopAPI.ai.discoverModels({ providerId: "experience" });
    }, "http://127.0.0.1:" + provider.address().port + "/v1");
    await openModule(page, "aiAssistant");
    await page.locator("#aiPromptInput").waitFor();
    await page.locator("#aiPromptInput").fill("草稿甲");
    await page.locator("#aiNewConversation").click();
    assert.equal(await page.locator("#aiPromptInput").inputValue(), "", "New conversation cannot inherit another draft");
    await page.locator("#aiPromptInput").fill("请整理这段示例文字的格式。");
    const started = streamReady();
    await page.locator("#aiSendButton").click();
    await started;
    await page.locator('#aiTopTabs [data-tab="tutorial"]').click();
    releaseStream();
    await page.locator("#aiConversationList .ai-conversation-item").first().waitFor({ state: "attached" });
    await page.locator('#aiTopTabs [data-tab="chat"]').click();
    await page.locator('.ai-message.assistant:not([data-pending]) .ai-message-actions').waitFor();
    const reply = page.locator(".ai-message.assistant").last();
    assert.equal(await reply.locator(".ai-markdown-table-wrap tbody tr").count(), 1);
    assert.equal(await reply.locator(".ai-markdown-code").innerText(), "  保留两个空格");
    assert.equal(await reply.locator("script").count(), 0);
    assert.equal(await reply.locator(".ai-reasoning").count(), 1);
    assert.equal(await reply.locator(".ai-reasoning").getAttribute("open"), null);
    assert((await reply.locator(".ai-message-body").first().innerText()).includes("12.50"));
    assert.equal(await reply.locator(".ai-numbered-item, ul").count(), 0, "Decimal amounts and negative amounts must not be mistaken for list markers");
    assert.equal(await reply.locator(".ai-markdown-code").evaluate(n => getComputedStyle(n).color), "rgb(51, 65, 85)", "Code must remain readable on a pale background");
    await geometry(page, "ai-1440");

    for (const [tab, channel] of [["reminders", "ai:reminders/list"], ["restock", "ai:restock/generate"], ["documents", "ai:documents/list"], ["config", "ai:providers/list"]]) {
      await app.evaluate((_electron, channel) => { globalThis.__experience.held[channel] = true; }, channel);
      await page.locator('#aiTopTabs [data-tab="' + tab + '"]').click();
      for (let i = 0; i < 80; i++) { if (await app.evaluate((_electron, channel) => globalThis.__experience.gates.has(channel), channel)) break; await page.waitForTimeout(25); }
      assert(await app.evaluate((_electron, channel) => globalThis.__experience.gates.has(channel), channel), "Must delay " + tab + " response");
      await page.locator('#aiTopTabs [data-tab="chat"]').click();
      await app.evaluate((_electron, channel) => { globalThis.__experience.gates.get(channel)(); globalThis.__experience.gates.delete(channel); }, channel);
      await page.waitForTimeout(100);
      assert(await page.locator("#aiPromptInput").isVisible(), "Late " + tab + " response must preserve chat");
    }
    await page.locator('#aiTopTabs [data-tab="reminders"]').click();
    await page.locator("#aiReminderSettings input").first().waitFor({ state: "attached" });
    await geometry(page, "ai-reminders-1440");
    await page.locator('#aiTopTabs [data-tab="config"]').click();
    await page.locator(".ai-provider-card").waitFor();
    await geometry(page, "ai-providers-1440");
    const settingsResult = await page.evaluate(async () => {
      const before = await window.desktopAPI.ai.getReminderSettings();
      const result = await window.desktopAPI.ai.updateReminderSettings({ settings: { arrears30Island: !before.arrears30Island }, baseRevision: before.__revision });
      let rejected = false;
      try { await window.desktopAPI.ai.updateReminderSettings({ settings: { arrears30Island: before.arrears30Island }, baseRevision: before.__revision }); } catch (_) { rejected = true; }
      return { before, result, rejected };
    });
    assert.equal(settingsResult.rejected, true, "Reminder settings must reject stale revisions");
    assert.equal(settingsResult.result.settings.arrears30Island, !settingsResult.before.arrears30Island);
    const updateStates = await page.evaluate(() => ({
      waiting: updatePhasePill({ phase: "idle" }),
      failed: updateJourney({ phase: "error", failure: { phase: "downloading" } }),
      installing: updateJourney({ phase: "installing" }),
      stopped: updateElapsedText({ phase: "downloaded", phaseStartedAt: "2026-09-12T01:00:00Z" })
    }));
    assert(updateStates.waiting.includes("等待检查") && !updateStates.waiting.includes("已是最新"));
    assert(updateStates.failed.includes('class="failed"'));
    assert(updateStates.installing.includes('class="active"'), "Launching the installer must not claim installation completed");
    assert.equal(updateStates.stopped, "—");

    for (const viewport of [{ width: 1440, height: 900 }, { width: 960, height: 720 }]) {
      await page.setViewportSize(viewport);
      for (const [id, ready] of [["cloudAccount", ".account-overview"], ["appUpdate", ".update-command-surface"], ["reportStats", ".report-preview tbody"], ["usageGuide", ".help-library"], ["cloudBackup", ".cloud-storage-progress"], ["aiAssistant", "#aiTopTabs"]]) {
        await openModule(page, id); await page.locator(ready).waitFor();
        if (id === "aiAssistant") { await page.locator('#aiTopTabs [data-tab="chat"]').click(); await page.locator("#aiPromptInput").waitFor(); }
        await geometry(page, id + "-" + viewport.width);
      }
    }
    assert.deepEqual(errors, [], "The workspace must not produce runtime or CSP errors");
    successArgs = ["EXPERIENCE_WORKSPACE_TEST_PASS " + shots];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    if (page && !page.isClosed()) await page.screenshot({ path: path.join(shots, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => releaseStream?.(), () => app ? closeTestApplication(app) : undefined, () => closeTestServer(provider)],
      cleanup: () => { removeDir(root); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch(error => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exitCode = 1;
});
