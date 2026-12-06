const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { _electron: electron } = require("../vendor/test-runner/node_modules/playwright");
const executablePath = require("../vendor/test-runner/node_modules/electron");
const project = path.resolve(process.env.REMEDIATION_SOURCE_ROOT || path.join(__dirname, ".."));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-remediation-ui-"));
const results = [], pageErrors = [];
let app, page, launchOptions;
async function launchFixture() {
  app = await electron.launch(launchOptions); page = await app.firstWindow(); page.setDefaultTimeout(15000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.locator('#loginUsername').fill('admin'); await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
}
async function historicalCurrency(code) {
  await app.close(); app = null;
  process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
  require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(path.join(runRoot, 'data/business-manager.sqlite'), code);
  await launchFixture();
}
async function check(id, name, fn) {
  try { const evidence = await fn(); results.push({ id, name, passed: true, evidence }); }
  catch (error) { results.push({ id, name, passed: false, error: error.stack }); process.exitCode = 1; }
}
async function login() {
  await page.evaluate(() => desktopAPI.login({ username: "admin", password: "admin123" }));
}
async function captureViewport(filePath) {
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
  fs.writeFileSync(filePath, Buffer.from(png, "base64"));
}
async function main() {
  const config = path.join(runRoot, "release.json");
  fs.writeFileSync(config, JSON.stringify({ cloud: { required: false, apiBaseUrl: "" }, updates: { enabled: false } }));
  const dpi = Number(process.argv.find(arg => arg.startsWith("--dpi="))?.split("=")[1] || 1);
  launchOptions = { executablePath, cwd: project, args: ["--disable-gpu", `--force-device-scale-factor=${dpi}`, path.join(project, "scripts/fix23-electron-entry.cjs")], env: { ...process.env,
    FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: runRoot, FIX23_MOCK_AI: "1", BUSINESS_MANAGER_USER_DATA: path.join(runRoot, "data"),
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1", BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: "1", BUSINESS_MANAGER_RELEASE_CONFIG: config } };
  await launchFixture();
  await check("FIN-02", "old USD collection and return controls retain original currency after company change", async () => {
    await historicalCurrency('USD');
    const fixture = await page.evaluate(async () => {
      await ensureFullAppStateLoaded();
      const config = state.data.configs.find(row => row.code === "currency_code");
      // Bootstrap contains metadata, while catalog and customer rows come from
      // the bounded database interfaces used by the actual dialogs.
      const [goodsPage, customerPage] = await Promise.all([
        desktopAPI.queryDatabaseList({ module: "goodsMaintain", page: 1, pageSize: 1 }),
        desktopAPI.queryDatabaseList({ module: "customerManage", page: 1, pageSize: 1 })
      ]);
      const goods = goodsPage.rows[0], customer = customerPage.rows[0];
      if (!goods?.categoryId || !customer?.name) throw new Error("Remediation fixture requires a persisted product and customer");
      mergeDialogGoodsRows([goods]); mergeCustomerOverlayRows([customer]);
      await mutateDesktopGoodsSave({ ...goods, price: 51, originalPrice: 51, discount: 1, stock: 1000 });
      const result = await mutateDesktopOrderCreate({ customer: customer.name, salesRep: customer.salesRep, items: [{ goodsId: goods.id, quantity: 2 }] });
      const order = result.result.order;
      return { order };
    });
    await historicalCurrency('NGN');
    fixture.companyCurrency = await page.evaluate(async order => { await openOrderCollectionDialogWithDatabase(order, { suppressPrintPrompt: true }); return currencyCode(); }, fixture.order);
    assert.equal(fixture.companyCurrency, "NGN");
    const amount = page.locator("#modalBody input[data-key='amount']");
    assert.equal(await amount.getAttribute("step"), "1", "USD collection must not inherit NGN 100-step");
    await page.waitForFunction(() => /\$ 102/.test(document.querySelector(".collection-metrics")?.innerText || ""));
    assert.match(await page.locator(".collection-metrics").innerText(), /\$ 102/);
    assert.equal(await page.locator(".payment-tender-currency").innerText(), "USD");
    await amount.fill("51");
    await page.locator("#confirmCollection").click();
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor();
    await page.waitForFunction(() => /USD 51/.test(document.getElementById("appDialogBackdrop")?.innerText || ""));
    assert.match(await page.locator("#appDialogBackdrop").innerText(), /USD 51/);
    await page.screenshot({ path: path.join(runRoot, "historical-usd-collection.png") });
    await page.locator("#appDialogOk").click();
    await page.locator("#modalBackdrop.hidden").waitFor({ state: "attached" });
    const after = await page.evaluate(async orderNo => {
      const detail = await desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: orderNo });
      const order = detail.row;
      window.__remediationFixtureAccountingMonth = orderAccountingDate(order).slice(0,7);
      closeModal();
      const returned = await mutateDesktopReturnSave({ sourceOrderNo: orderNo, customer: order.customer, salesRep: order.salesRep,
        items: [{ ...order.items[0], quantity: 1 }] });
      window.__remediationReturnNo = returned.result.returnNo;
      await openReturnEditor(moduleById("returnService"), returned.result.row);
      return { paidAmount: order.paidAmount, arrearsAmount: order.arrearsAmount };
    }, fixture.order.orderNo);
    assert.deepEqual(after, { paidAmount: 51, arrearsAmount: 51 });
    const afterReturn = await page.evaluate(async orderNo => {
      const order = (await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: orderNo })).row;
      return { paid: order.paidAmount, arrears: order.arrearsAmount, reduction: order.returnReceivableReduction };
    }, fixture.order.orderNo);
    assert.deepEqual(afterReturn, { paid: 51, arrears: 0, reduction: 51 });
    await page.waitForFunction(() => document.querySelector(".line-editor [data-role='price']")?.value === "51"
      && /\$ 51/.test(document.querySelector(".line-editor")?.innerText || ""));
    assert.match(await page.locator(".line-editor").innerText(), /\$ 51/);
    await page.screenshot({ path: path.join(runRoot, "historical-usd-return.png") });
    await page.evaluate(async name => {
      const customer = state.data.customers.find(row => row.name === name);
      await openReturnAccountLedger(customer, 1, "USD");
    }, fixture.order.customer);
    await page.waitForFunction(() => /USD 退货账户流水/.test(document.getElementById("modalTitle")?.innerText || ""));
    await page.waitForFunction(() => /当前余额：\$ 0(?:\D|$)/.test(document.getElementById("modalBody")?.innerText || ""));
    assert(!(await page.locator('.account-flow-table').innerText()).includes(await page.evaluate(() => window.__remediationReturnNo)),
      "A return that fully offsets unpaid receivables must not create a customer return-account movement");
    await page.screenshot({ path: path.join(runRoot, "historical-usd-return-ledger.png") });
    await page.evaluate(() => {
      const select = document.getElementById("modalBody").querySelector(".smart-select");
      select.value = "NGN"; select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => /NGN 退货账户流水/.test(document.getElementById("modalTitle")?.innerText || ""));
    assert.match(await page.locator("#modalBody").innerText(), /当前余额：₦ 0/);
    await page.evaluate(() => closeModal());
    return { currency: "USD", paidAmount: 51, arrearsAmount: 51 };
  });
  await app.evaluate(async () => {
    const store = globalThis.__fix23Store;
    for (const id of ["primary", "fallback"]) {
      await store.mutateAiStore("provider-upsert", { provider: { id, name: id, protocol: "openai-chat", baseUrl: `https://${id}.fixture.example/v1`, enabled: true, businessDataPolicy: "summary" } });
      await store.mutateAiStore("models-replace", { providerId: id, models: [{ modelId: "test", healthStatus: "healthy", capabilities: ["text", "streaming"] }] });
    }
  });
  await check("AI-GRANT", "admin detail reaches ranked DB rows; fallback remains excluded", async () => {
    const result = await page.evaluate(async () => {
      const payload = { requestId: "detail-fixture", message: "销量最高的商品是哪个？", modelUniqueId: "primary::test", fallbackModelIds: ["fallback::test"], requestedDataPolicy: "detail" };
      const before = await desktopAPI.ai.previewDataPermission(payload);
      const grant = await desktopAPI.ai.previewDataPermission({ ...payload, confirmDetail: true });
      const answer = await desktopAPI.ai.startChat({ ...payload, grantToken: grant.grantToken });
      const providers = await desktopAPI.ai.listProviders();
      return { before, grant, answer, providers };
    });
    assert.equal(result.before.effective, "summary"); assert.equal(result.grant.effective, "detail");
    assert.ok(result.providers.every((provider) => provider.businessDataPolicy === "summary"));
    const call = await app.evaluate(() => {
      const value = globalThis.__fix23AiCalls.at(-1);
      return { context: value.context, fallbackModelIds: value.fallbackModelIds };
    });
    assert.equal(call.context.meta.dataPolicy, "detail");
    assert.ok(call.context.modules.salesRanking, "must use global DB ranking");
    assert.ok(call.context.modules.salesRanking.result.rows.length > 0);
    assert.deepEqual(call.fallbackModelIds, []);
    return { actualPolicy: call.context.meta.dataPolicy, rankedRows: call.context.modules.salesRanking.result.rows.length };
  });
  await check("AI-GRANT", "changing provider URL cannot reuse detail grant via permanent permission", async () => {
    const code = await app.evaluate(async () => {
      const call = globalThis.__fix23AiCalls.at(-1);
      const original = (await globalThis.__fix23Store.queryAiStore("providers")).find((provider) => provider.id === "primary");
      const changed = { ...original, baseUrl: "https://different.fixture.example/v1", businessDataPolicy: "detail" };
      await globalThis.__fix23Store.mutateAiStore("provider-upsert", { provider: changed });
      try { await call.authorizeProvider(changed, "primary::test"); return "ALLOWED"; }
      catch (error) { return error.code; }
      finally { await globalThis.__fix23Store.mutateAiStore("provider-upsert", { provider: original }); }
    });
    assert.equal(code, "AI_DATA_GRANT_EXPIRED");
  });
  await check("AI-GRANT", "logout invalidates an unused detail grant", async () => {
    const error = await page.evaluate(async () => {
      const payload = { requestId: "logout-fixture", message: "商品销量", modelUniqueId: "primary::test", requestedDataPolicy: "detail" };
      const grant = await desktopAPI.ai.previewDataPermission({ ...payload, confirmDetail: true });
      await desktopAPI.logout(); await desktopAPI.login({ username: "admin", password: "admin123" });
      try { await desktopAPI.ai.startChat({ ...payload, grantToken: grant.grantToken }); return ""; } catch (error) { return error.message; }
    });
    assert.match(error, /授权.*失效/);
  });
  await check("AI-GRANT", "actual detail UI asks again after routing changes and cancel sends no data", async () => {
    await app.evaluate(async () => globalThis.__fix23Store.mutateAiStore("route-save", { task: "business-analysis", primaryModelId: "primary::test", fallbackModelIds: [] }));
    await page.evaluate(async () => { closeModal(); await setActive("aiAssistant"); });
    await page.locator("#aiPromptInput").waitFor();
    await page.evaluate(() => { const control = document.getElementById("aiDataPolicy"); control.value = "detail"; control.dispatchEvent(new Event("change", { bubbles: true })); });
    await page.locator("#aiPromptInput").fill("销量最高的商品是哪个？");
    await page.waitForFunction(() => /primary.*业务明细/.test(document.getElementById("aiDataPolicyHint")?.innerText || ""));
    const before = await app.evaluate(() => globalThis.__fix23AiCalls.length);
    await app.evaluate(async () => globalThis.__fix23Store.mutateAiStore("route-save", { task: "business-analysis", primaryModelId: "fallback::test", fallbackModelIds: [] }));
    await page.locator("#aiSendButton").click();
    await page.waitForFunction(() => /fallback.*发送/.test(document.getElementById("appDialogBackdrop")?.innerText || ""));
    assert.equal(await app.evaluate(() => globalThis.__fix23AiCalls.length), before);
    await page.screenshot({ path: path.join(runRoot, "ai-route-change-confirmation.png") });
    await page.locator("#appDialogCancel").click();
    await page.waitForFunction(() => document.getElementById("aiSendButton")?.textContent === "发送");
    assert.equal(await app.evaluate(() => globalThis.__fix23AiCalls.length), before, "cancel must not call either provider");
    // Use the collected fixture's persisted accounting date across midnight.
    const fixtureMonth = await page.evaluate(() => window.__remediationFixtureAccountingMonth);
    assert.match(fixtureMonth, /^\d{4}-\d{2}$/);
    await page.locator("#aiPromptInput").fill(`${fixtureMonth.slice(0,4)}年${Number(fixtureMonth.slice(5))}月销量最高的商品是哪个？`);
    await page.waitForFunction(() => /fallback.*业务明细/.test(document.getElementById("aiDataPolicyHint")?.innerText || ""));
    await page.locator("#aiSendButton").click();
    await page.waitForFunction(() => document.getElementById("aiSendButton")?.textContent === "发送");
    const actual = await app.evaluate(() => {
      const call = globalThis.__fix23AiCalls.at(-1);
      return { count: globalThis.__fix23AiCalls.length, provider: call.modelUniqueId, policy: call.context?.meta?.dataPolicy,
        rows: call.context?.modules?.salesRanking?.result?.rows?.length };
    });
    assert.equal(actual.count, before + 1); assert.equal(actual.provider, "fallback::test"); assert.equal(actual.policy, "detail");
    assert.ok(actual.rows > 0);
    return actual;
  });
  await check("UI-SELECT", "short and long menus stay next to anchor at 100%–200% zoom", async () => {
    const evidence = [];
    for (const zoom of [1, 1.25, 1.5, 2]) {
      await app.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), zoom);
      for (const count of [3, 40]) {
        await page.evaluate((count) => {
          document.querySelector("#remediation-select-host")?.remove();
          const host = document.createElement("div"); host.id = "remediation-select-host";
          host.style.cssText = "position:fixed;bottom:30px;left:25px;width:180px;z-index:99999;background:white";
          const control = createSmartSelect({ options: Array.from({ length: count }, (_, index) => ({ value: String(index), label: `选项 ${index}` })), value: "0" });
          host.append(control); document.body.append(host); window.__remediationSelect = control; control.__smartOpen();
        }, count);
        await page.waitForFunction(() => !window.__remediationSelect.__smartPanel.getAnimations().some((animation) => animation.playState === "running"));
        const geometry = await page.evaluate(() => {
          const control = window.__remediationSelect, a = control.__smartAnchor.getBoundingClientRect(), p = control.__smartPanel.getBoundingClientRect();
          return { a: { top: a.top, bottom: a.bottom }, p: { top: p.top, bottom: p.bottom, left: p.left, right: p.right }, width: innerWidth, height: innerHeight };
        });
        const gap = geometry.a.top - geometry.p.bottom;
        assert.ok(gap >= 4 && gap <= 8, JSON.stringify({ zoom, count, geometry, gap }));
        assert.ok(geometry.p.top >= 0 && geometry.p.bottom <= geometry.height);
        assert.ok(geometry.p.left >= 0 && geometry.p.right <= geometry.width);
        if (count === 3) await captureViewport(path.join(runRoot, `select-${zoom}.png`));
        evidence.push({ zoom, count, gap });
        await page.evaluate(() => document.querySelector("#remediation-select-host").remove());
        await page.waitForFunction(() => !document.querySelector(".smart-select-panel:not(.hidden)"));
      }
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    return evidence;
  });
  await check("UI-SELECT", "actual AI permission and reasoning menus follow resizing, input growth and page destruction", async () => {
    await page.evaluate(async () => { closeModal(); await setActive("aiAssistant"); });
    await page.locator("#aiDataPolicy").waitFor();
    const evidence = [];
    for (const width of [1440, 1100]) {
      // Resize Electron in DIP rather than CDP viewport emulation, which would
      // silently reset deviceScaleFactor and stop exercising the requested DPI.
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900), width);
      await page.waitForFunction(width => Math.abs(innerWidth - width) <= 2, width).catch(async error => {
        const actual = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
        throw new Error(`Electron resize did not reach ${width}: ${JSON.stringify(actual)}; ${error.message}`);
      });
      for (const id of ["aiDataPolicy", "aiReasoningSelect"]) {
        await page.evaluate(id => { document.getElementById(id).__smartOpen(); }, id);
        const measure = async () => {
          const measured = await page.waitForFunction(id => {
            const control = document.getElementById(id);
            if (!control?.__smartPanel || control.__smartPanel.getAnimations().some(animation => animation.playState === "running")) return false;
            const anchor = control.__smartAnchor.getBoundingClientRect();
            // Wait until the open-menu rAF observer has consumed the current
            // anchor position; assert the resulting position, not a mid-frame.
            if (control.__smartGeometry !== [anchor.x, anchor.y, anchor.width, anchor.height, innerWidth, innerHeight].join(":")) return false;
            const panel = control.__smartPanel.getBoundingClientRect();
            return { gap: Math.min(Math.abs(anchor.top - panel.bottom), Math.abs(panel.top - anchor.bottom)), top: panel.top, bottom: panel.bottom,
              left: panel.left, right: panel.right, viewportWidth: innerWidth, viewportHeight: innerHeight, dpr: devicePixelRatio };
          }, id);
          try { return await measured.jsonValue(); } finally { await measured.dispose(); }
        };
        let geometry = await measure();
        assert.ok(Math.abs(geometry.dpr - dpi) < 0.02, `requested DPI ${dpi}, actual ${geometry.dpr}`);
        assert.ok(geometry.gap >= 4 && geometry.gap <= 8, JSON.stringify({ id, width, geometry }));
        assert.ok(geometry.top >= 0 && geometry.bottom <= geometry.viewportHeight && geometry.left >= 0 && geometry.right <= geometry.viewportWidth);
        await page.locator("#aiPromptInput").fill("输入区变化\n".repeat(12));
        await page.evaluate(() => { const input = document.getElementById("aiPromptInput"); input.style.height = "180px"; input.dispatchEvent(new Event("input", { bubbles: true })); });
        geometry = await measure();
        assert.ok(geometry.gap >= 4 && geometry.gap <= 8, JSON.stringify({ id, width, geometry }));
        evidence.push({ id, width, dpi, ...geometry });
        await page.screenshot({ path: path.join(runRoot, `${id}-${width}-dpi${dpi}.png`) });
        await page.evaluate(id => document.getElementById(id).__smartClose(), id);
      }
    }
    await page.evaluate(() => { document.getElementById("aiReasoningSelect").__smartOpen(); });
    await page.evaluate(async () => { await setActive("orderMoney"); });
    await page.waitForFunction(() => !document.querySelector(".smart-select-panel:not(.hidden)"));
    return evidence;
  });
  await check("SURFACE-12", "renderer emits independent management filter fields", async () => {
    const value = await page.evaluate(() => {
      const result = {};
      for (const id of ["userManage", "roleManage", "configManage"]) {
        state.filters[id] = { "请输入内容": "needle", "请选择": "choice" };
        result[id] = dbListFiltersForModule({ id });
      }
      return result;
    });
    assert.deepEqual(value, { userManage: { search: "needle", status: "choice" }, roleManage: { search: "needle", scope: "choice" }, configManage: { search: "needle", type: "choice" } });
  });
  await check("IPC-01", "today and finance export reject logout after save dialog", async () => {
    for (const kind of ["today", "finance"]) {
      await login();
      const filePath = path.join(runRoot, `${kind}.xlsx`); fs.writeFileSync(filePath, "existing file");
      await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => new Promise((resolve) => { globalThis.__remediationSaveDialog = resolve; }); });
      await page.evaluate((kind) => { window.__remediationExport = (kind === "today" ? desktopAPI.exportTodayReport({}) : desktopAPI.exportFinanceReport({})).then(() => "SUCCESS", (error) => error.message); }, kind);
      await app.waitForEvent("console", { timeout: 1 }).catch(() => {});
      for (let count = 0; count < 100; count++) { if (await app.evaluate(() => Boolean(globalThis.__remediationSaveDialog))) break; await new Promise((resolve) => setTimeout(resolve, 20)); }
      await page.evaluate(() => desktopAPI.logout());
      await app.evaluate((_, filePath) => { globalThis.__remediationSaveDialog({ canceled: false, filePath }); globalThis.__remediationSaveDialog = null; }, filePath);
      assert.notEqual(await page.evaluate(() => window.__remediationExport), "SUCCESS");
      assert.equal(fs.readFileSync(filePath, "utf8"), "existing file");
      assert.ok(!fs.readdirSync(runRoot).some((name) => name.includes(".partial-")));
    }
  });
  assert.deepEqual(pageErrors, []);
}
main().catch((error) => { results.push({ id: "HARNESS", passed: false, error: error.stack }); process.exitCode = 1; }).finally(async () => {
  if (app) await app.close();
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ project, results, pageErrors }, null, 2));
  for (const result of results) console.log(`${result.passed ? "PASS" : "FAIL"} ${result.id} ${result.name || ""}${result.passed ? "" : "\n" + result.error}`);
  console.log(`Evidence: ${runRoot}`);
});
