const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const testUserData = uniqueTestDir("test-user-data-onboarding");
const testChromeUserData = uniqueTestDir("test-user-data-onboarding-chrome");
const screenshotDir = String(process.env.BUSINESS_MANAGER_ONBOARDING_SCREENSHOT_DIR || "").trim();
removeDir(testUserData);
removeDir(testChromeUserData);

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(detail ? `${message}: ${JSON.stringify(detail)}` : message);
}

async function acceptAppDialog(page) {
  const dialog = page.locator("#appDialogBackdrop:not(.hidden)");
  if (await dialog.count() && await dialog.isVisible().catch(() => false)) await page.locator("#appDialogOk").click();
}

async function saveModal(page) {
  await page.locator("#modalSave").click();
  await page.waitForTimeout(80);
  await acceptAppDialog(page);
}

async function setSmartValue(page, key, value) {
  await page.evaluate(({ key, value }) => {
    const mirror = document.querySelector(`select.smart-select-native-mirror[data-key="${key}"]`);
    if (mirror) {
      mirror.value = String(value);
      mirror.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const field = document.querySelector(`[data-key="${key}"]`);
    if (field?.classList?.contains("category-cascader")) field.__setCategoryValue?.(value, { emit: true });
    else if (field) {
      field.value = String(value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, { key, value });
}

async function waitStage(page, stage) {
  await page.locator(`#onboardingSandboxChrome[data-stage="${stage}"]`).waitFor({ state: "visible" });
}

async function waitForOnboardingCollectionModal(page, orderNo) {
  assert(typeof orderNo === "string" && orderNo.length > 0, "Collection tutorial must retain its order number");
  await page.waitForFunction(({ orderNo }) => {
    const modal = document.querySelector("#modalBackdrop:not(.hidden) .modal.collection-modal");
    const visible = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const notice = modal?.querySelector(".onboarding-modal-task-notice");
    return Boolean(document.querySelector('#onboardingSandboxChrome[data-stage="7"]'))
      && modal?.querySelector("#modalTitle")?.textContent === `订单收款 - ${orderNo}`
      && visible(modal) && visible(modal.querySelector("#confirmCollection"))
      && visible(notice) && notice.textContent.includes("完成收款");
  }, { orderNo }, { timeout: 20000 });
}

async function assertAdvancedCommission(page, expected, orderNo) {
  const observation = await page.evaluate((amount) => {
    const chrome = document.querySelector('#onboardingSandboxChrome[data-scenario="advanced-commission"]');
    const field = Array.from(chrome?.querySelectorAll('.onboarding-sandbox-live > span') || [])
      .filter((node) => node.firstChild?.textContent.trim() === '当前佣金');
    const order = onboardingSandboxOrder();
    const payments = (order?.paymentRecords || []).map(paymentCustomerCommissionAmount);
    const returns = (state.data?.returns || []).map(returnCustomerCommissionAmount);
    return { fields: field.length, displayed: field[0]?.querySelector('strong')?.textContent.trim(),
      expectedDisplay: currencyMoney(amount), orderNo: order?.orderNo, payments, returns };
  }, expected);
  assert(observation.fields === 1 && observation.displayed === observation.expectedDisplay,
    'Advanced tutorial must display the exact current commission', observation);
  assert(orderNo && observation.orderNo === orderNo, 'Advanced tutorial must retain the original order', observation);
  const expectedPayments = expected === 2.5 ? [2.5] : [2.5, 2.5];
  const expectedReturns = expected === 0 ? [5] : [];
  const matches = (actual, values) => actual.length === values.length
    && actual.every((value, index) => Number.isFinite(value) && Math.abs(value - values[index]) < 0.000001);
  assert(matches(observation.payments, expectedPayments) && matches(observation.returns, expectedReturns),
    'Advanced tutorial must preserve each payment and return commission snapshot', observation);
  const actual = observation.payments.reduce((sum, value) => sum + value, 0)
    - observation.returns.reduce((sum, value) => sum + value, 0);
  assert(Number.isFinite(actual) && Math.abs(actual - expected) < 0.000001,
    'Advanced tutorial payment and return snapshots must contain the expected commission', observation);
}

async function assertSandboxPageLayout(page, label, options = {}) {
  await page.waitForTimeout(520);
  const metrics = await page.evaluate(() => {
    const pageNode = document.querySelector(".page");
    const pageRect = pageNode?.getBoundingClientRect();
    const visible = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const sections = [...(pageNode?.children || [])].filter(visible);
    const firstSectionTop = sections.length ? Math.min(...sections.map((node) => node.getBoundingClientRect().top)) : null;
    const clippedSections = [...document.querySelectorAll(".page > .filters, .page > .actions, .page > .stats, .customer-manage-summary")]
      .filter(visible)
      .filter((node) => ["hidden", "clip"].includes(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 2)
      .map((node) => ({ className: node.className, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight }));
    const pagination = pageNode?.querySelector(".table-pagination");
    const paginationRect = visible(pagination) ? pagination.getBoundingClientRect() : null;
    const taskBarRect = document.querySelector("#onboardingSandboxChrome")?.getBoundingClientRect();
    const tabStripRect = document.querySelector("#tabs")?.getBoundingClientRect();
    const root = document.querySelector("#app");
    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      rootOverflow: root ? root.scrollWidth - root.clientWidth : 0,
      pageHorizontalOverflow: pageNode ? pageNode.scrollWidth - pageNode.clientWidth : 0,
      pageTop: pageRect?.top ?? null,
      pageBottom: pageRect?.bottom ?? null,
      pageHeight: pageRect?.height ?? null,
      pageScrollTop: pageNode?.scrollTop ?? null,
      pageClientHeight: pageNode?.clientHeight ?? null,
      pageScrollHeight: pageNode?.scrollHeight ?? null,
      firstSectionTop,
      firstSectionGap: firstSectionTop === null || !pageRect ? null : firstSectionTop - pageRect.top,
      clippedSections,
      paginationBottom: paginationRect?.bottom ?? null,
      taskBar: taskBarRect ? {
        left: taskBarRect.left,
        right: taskBarRect.right,
        top: taskBarRect.top,
        bottom: taskBarRect.bottom,
        width: taskBarRect.width,
        height: taskBarRect.height
      } : null,
      taskBarBottom: taskBarRect?.bottom ?? null,
      tabStripTop: tabStripRect?.top ?? null
    };
  });
  assert(metrics.documentOverflow <= 2 && metrics.rootOverflow <= 2 && metrics.pageHorizontalOverflow <= 2, `${label} must not overflow horizontally`, metrics);
  assert(!metrics.taskBar || (metrics.taskBar.left >= -1 && metrics.taskBar.right <= metrics.viewport.width + 1
    && metrics.taskBar.top >= -1 && metrics.taskBar.bottom <= metrics.viewport.height + 1), `${label} task bar must remain inside the viewport`, metrics);
  assert(metrics.firstSectionGap === null || metrics.firstSectionGap <= 32, `${label} should not reserve a duplicate task-bar gap`, metrics);
  assert(metrics.clippedSections.length === 0, `${label} controls must not be vertically clipped`, metrics);
  if (!options.allowPaginationScroll) {
    assert(metrics.paginationBottom === null || metrics.paginationBottom <= metrics.pageBottom + 2, `${label} pagination should remain inside the first viewport`, metrics);
  }
  assert(metrics.taskBarBottom === null || metrics.tabStripTop === null || metrics.taskBarBottom <= metrics.tabStripTop + 1, `${label} task bar must not cover the tab strip`, metrics);
  return metrics;
}

async function runOnboardingMigrationAssertions() {
  const migrationRoot = uniqueTestDir("test-user-data-onboarding-migration");
  removeDir(migrationRoot);
  fs.mkdirSync(migrationRoot, { recursive: true });
  const previousEnv = {
    APPDATA: process.env.APPDATA,
    BUSINESS_MANAGER_USER_DATA: process.env.BUSINESS_MANAGER_USER_DATA,
    BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE,
    BUSINESS_MANAGER_FORCE_ONBOARDING: process.env.BUSINESS_MANAGER_FORCE_ONBOARDING
  };
  process.env.APPDATA = migrationRoot;
  process.env.BUSINESS_MANAGER_USER_DATA = migrationRoot;
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";
  process.env.BUSINESS_MANAGER_FORCE_ONBOARDING = "1";
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => migrationRoot } };
    return originalLoad.call(this, request, parent, isMain);
  };
  let migrationError, migrationFailed = false;
  try {
    const storeModulePath = require.resolve("../src/store");
    const reloadStore = () => {
      delete require.cache[storeModulePath];
      return require("../src/store");
    };
    let store = reloadStore();
    await store.loadState(true); // Explicit legacy database for version-1 metadata migration.
    const initSqlJs = require(path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js"));
    const SQL = await initSqlJs({ locateFile: (file) => path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js", "dist", file) });
    const dbPath = store.getSqliteStorePath();
    const rewrite = (statements) => {
      const db = new SQL.Database(fs.readFileSync(dbPath));
      for (const statement of statements) db.run(statement);
      fs.writeFileSync(dbPath, Buffer.from(db.export()));
      db.close();
    };

    rewrite([
      "UPDATE app_onboarding SET version = 1, status = 'in_progress', start_mode = 'new', current_step = 'product', teaching_skipped = 0 WHERE id = 1",
      "DELETE FROM app_onboarding_step",
      "INSERT INTO app_onboarding_step (version, step_id, status, updated_at) VALUES (1, 'company', 'completed', datetime('now'))"
    ]);
    store = reloadStore();
    await store.loadState();
    let onboarding = await store.queryOnboardingState();
    assert(onboarding.version === 2 && onboarding.currentStep === "experience" && onboarding.steps.company?.status === "completed", "Incomplete v1 company setup should migrate to the v2 experience page", onboarding);

    rewrite([
      "UPDATE app_onboarding SET version = 1, status = 'completed', start_mode = 'new', current_step = 'complete', teaching_skipped = 0 WHERE id = 1",
      "DELETE FROM app_onboarding_step",
      "INSERT INTO app_onboarding_step (version, step_id, status, updated_at) VALUES (1, 'company', 'completed', datetime('now'))",
      "INSERT INTO app_onboarding_step (version, step_id, status, updated_at) VALUES (1, 'teaching:experience', 'completed', datetime('now'))"
    ]);
    store = reloadStore();
    await store.loadState();
    onboarding = await store.queryOnboardingState();
    assert(onboarding.version === 2 && onboarding.status === "completed" && onboarding.currentStep === "complete", "Completed v1 users must stay completed after migration", onboarding);
    assert(onboarding.steps["teaching:experience"]?.status === "completed", "Completed v1 teaching status should migrate to the v2 experience step", onboarding.steps);

    rewrite([
      "UPDATE goods SET status = '禁用'",
      "UPDATE system_config SET value = 'Migration Company' WHERE code = 'company_name'",
      "UPDATE system_config SET value = '₦' WHERE code = 'currency_symbol'",
      `UPDATE system_config SET value = '${JSON.stringify([{ label: "Lagos", timeZone: "Africa/Lagos" }]).replaceAll("'", "''")}' WHERE code = 'island_clock_timezones'`,
      "INSERT INTO app_onboarding_step (version, step_id, status, updated_at) VALUES (2, 'company', 'completed', datetime('now')) ON CONFLICT(version, step_id) DO UPDATE SET status = 'completed'"
    ]);
    onboarding = await store.queryOnboardingState();
    assert(onboarding.requiredReadiness.ready && onboarding.requiredReadiness.activeGoodsCount === 0, "Onboarding readiness should no longer require formal goods", onboarding.requiredReadiness);
  } catch (error) {
    migrationError = error; migrationFailed = true; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: migrationError, failed: migrationFailed,
      close: [() => {
        Module._load = originalLoad;
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }], cleanup: () => removeDir(migrationRoot)
    });
  }
}

(async () => {
  let app;
  const consoleErrors = [];
  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: testUserData,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
        BUSINESS_MANAGER_FORCE_ONBOARDING: "1"
      }
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    await page.setViewportSize({ width: 1280, height: 800 });
    page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#onboardingOverlay").waitFor({ state: "visible" });
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, "onboarding-four-step-1280.png") });
    }

    const formalBefore = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    const blockedFormalWrite = await page.evaluate(async (baseRevision) => {
      try {
        await window.desktopAPI.mutateDatabase({ action: "desktop-sales-rep-save", payload: { name: "Blocked Rep", commissionRate: 0.03 }, meta: { baseRevision } });
        return null;
      } catch (error) {
        return { code: error.code, message: error.message };
      }
    }, Number(formalBefore.revision ?? formalBefore.__revision ?? 0));
    assert(blockedFormalWrite?.message?.includes("公司资料"), "Main process must reject formal business writes until onboarding is complete", blockedFormalWrite);
    await page.locator("[data-onboarding-mode='experience']").click();
    await waitStage(page, 0);
    await assertSandboxPageLayout(page, "Category tutorial page");
    assert((await page.locator("#pageTitle").innerText()).includes("商品类别"), "Step 1 should use the real category page");
    assert((await page.locator("#onboardingSandboxChrome").boundingBox()).y < 120, "Sandbox task bar should be fixed at the top");

    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.locator("#modalTitle").filter({ hasText: "添加一级" }).waitFor({ state: "visible" });
    assert((await page.locator(".onboarding-modal-task-notice").innerText()).includes("建立商品类别"), "Category modal should show the task notice");
    await page.locator("input[data-key='name']").fill("演示商品");
    await saveModal(page);
    await waitStage(page, 1);
    await assertSandboxPageLayout(page, "Color tutorial page");

    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.locator("input[data-key='name']").fill("BLACK");
    await saveModal(page);
    await waitStage(page, 2);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "onboarding-goods-page-1280.png") });
    await assertSandboxPageLayout(page, "Goods tutorial page");

    await page.locator("[data-onboarding-sandbox-primary]").click();
    const categoryId = await page.locator("input[data-key='categoryId']").inputValue();
    assert(Number(categoryId) > 0, "Goods modal should preselect the tutorial category", categoryId);
    assert(await page.locator("input[data-key='price']").inputValue() === "100", "Goods price should default to 100");
    assert(await page.locator("input[data-key='customerCommissionPercent']").inputValue() === "5", "Goods commission should default to 5%");
    await saveModal(page);
    await waitStage(page, 3);
    await assertSandboxPageLayout(page, "Inventory tutorial page");

    await page.locator("[data-onboarding-sandbox-primary]").click();
    assert(await page.locator("#inventoryDraftSave").count() === 0, "Inventory draft action must be disabled in tutorial mode");
    await page.locator(".inventory-entry [data-action='add']").click();
    await page.evaluate((categoryId) => {
      document.querySelector(".inventory-goods-cascader")?.__setCategoryValue?.(categoryId, { emit: true });
    }, Number(categoryId));
    await page.waitForFunction(() => Number(document.querySelector(".inventory-entry input[data-role='goods']")?.value || 0) > 0);
    await page.locator(".inventory-entry input[data-role='quantity']").fill("10");
    await saveModal(page);
    await page.locator(".inventory-owner-dialog").waitFor({ state: "visible" });
    await page.locator(".inventory-owner-dialog .inventory-owner-select").evaluate((control) => {
      const option = (control.__smartOptions || []).find((item) => item.value);
      control.value = option ? option.value : "";
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator(".inventory-owner-dialog [data-action='confirm']").click();
    await waitStage(page, 4);
    await assertSandboxPageLayout(page, "Sales representative tutorial page");

    await page.locator("[data-onboarding-sandbox-primary]").click();
    assert(await page.locator("input[data-key='commissionRate']").inputValue() === "3", "Sales commission UI should show 3 for 3%");
    assert((await page.locator("[data-field-key='commissionRate'] .field-control-suffix").textContent()) === "%",
      "Sales commission field should include a percent suffix");
    await saveModal(page);
    await waitStage(page, 5);
    await page.setViewportSize({ width: 1600, height: 900 });
    await assertSandboxPageLayout(page, "Customer tutorial page");
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "onboarding-customer-page-1600.png") });

    await page.locator("[data-onboarding-sandbox-primary]").click();
    assert(await page.locator("input[data-key='name']").inputValue() === "演示客户", "Customer name should use the tutorial default");
    await saveModal(page);
    await waitStage(page, 6);
    await page.setViewportSize({ width: 960, height: 492 });
    await assertSandboxPageLayout(page, "Order tutorial page");
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "onboarding-order-page-960x492.png") });

    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.evaluate((categoryId) => {
      document.querySelector(".order-goods-cascader")?.__setCategoryValue?.(categoryId, { emit: true });
    }, Number(categoryId));
    await page.waitForFunction(() => Number(document.querySelector(".order-modal input[data-role='goods']")?.value || 0) > 0);
    await page.locator(".order-modal input[data-role='quantity']").fill("2");
    await saveModal(page);
    await waitStage(page, 7);
    await assertSandboxPageLayout(page, "Collection tutorial page");

    const collectionOrderNo = await page.evaluate(() => onboardingSandboxOrder()?.orderNo);
    await page.locator("[data-onboarding-sandbox-primary]").click();
    await waitForOnboardingCollectionModal(page, collectionOrderNo);
    assert((await page.locator(".onboarding-modal-task-notice").innerText()).includes("完成收款"), "Collection modal should keep the task notice");
    await page.locator(".collection-pay-card input[data-key='amount']").fill("200");
    await page.locator("#confirmCollection").click();
    await page.waitForTimeout(80);
    await acceptAppDialog(page);
    await waitStage(page, 8);
    const reviewSummary = await page.evaluate(() => onboardingSandboxReviewSummary());
    assert(reviewSummary.stock === 8 && reviewSummary.commission === 10 && reviewSummary.salesCommission === 6, "Review sandbox ledger should expose the expected stock and commission results", reviewSummary);
    await page.setViewportSize({ width: 960, height: 492 });
    await assertSandboxPageLayout(page, "Compact review tutorial page");
    const compactTaskBar = await page.locator("#onboardingSandboxChrome").boundingBox();
    assert(compactTaskBar.x >= 0 && compactTaskBar.x + compactTaskBar.width <= 960 && compactTaskBar.y < 120, "Task bar should fit the 960×492 viewport", compactTaskBar);
    const compactTaskBarOverflow = await page.locator("#onboardingSandboxChrome").evaluate((node) => ({
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight
    }));
    assert(compactTaskBarOverflow.scrollWidth <= compactTaskBarOverflow.clientWidth + 1, "Task bar contents must not overflow horizontally at 960×492", compactTaskBarOverflow);

    await page.locator("[data-onboarding-review='inventorySituation']").click();
    await assertSandboxPageLayout(page, "Inventory review page");
    assert((await page.locator("#tableBody").innerText()).includes("8"), "Inventory review should show stock 8");
    await page.locator("[data-onboarding-review='commissionStats']").click();
    await assertSandboxPageLayout(page, "Customer commission review page");
    const commissionReviewText = await page.locator("#tableBody").innerText();
    assert(commissionReviewText.includes("10"), "Customer commission review should show 10", commissionReviewText);
    await page.locator("[data-onboarding-review='salesRepStats']").click();
    await assertSandboxPageLayout(page, "Sales commission review page");
    const salesStatsText = await page.locator("#tableBody").innerText();
    assert(salesStatsText.includes("200") && salesStatsText.includes("6"), "Sales review should show performance 200 and commission 6", salesStatsText);
    await page.locator("[data-onboarding-review='auditLog']").click();
    await assertSandboxPageLayout(page, "Audit review page");
    const compactTabs = await page.locator("#tabs").evaluate((node) => ({
      tabCount: node.querySelectorAll(".tab[data-tab-id]").length,
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth
    }));
    assert(compactTabs.tabCount === 1 && compactTabs.scrollWidth <= compactTabs.clientWidth + 1, "Tutorial review should keep one current tab without horizontal overflow", compactTabs);
    const auditText = await page.locator("#tableBody").innerText();
    for (const action of ["商品类别", "颜色", "商品", "补货", "销售代表", "客户", "订单创建", "订单收款"]) assert(auditText.includes(action), `Audit review should include ${action}`, auditText);
    await page.locator("[data-onboarding-sandbox-finish]").waitFor({ state: "visible" });
    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, "onboarding-nine-step-review-960x492.png") });
    }
    await page.setViewportSize({ width: 683, height: 336 });
    await assertSandboxPageLayout(page, "Ultra-compact review tutorial page", { allowPaginationScroll: true });
    const ultraCompactTaskBar = await page.locator("#onboardingSandboxChrome").evaluate((node) => ({
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight
    }));
    assert(ultraCompactTaskBar.scrollWidth <= ultraCompactTaskBar.clientWidth + 1, "Task bar contents must not overflow horizontally at 683×336", ultraCompactTaskBar);
    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, "onboarding-nine-step-review-683x336.png") });
    }
    await page.locator(".onboarding-sandbox-more > summary").click();
    const compactMoreMenu = await page.locator(".onboarding-sandbox-more > div").boundingBox();
    const compactViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert(compactMoreMenu && compactMoreMenu.x >= 0 && compactMoreMenu.x + compactMoreMenu.width <= compactViewport.width
      && compactMoreMenu.y >= 0 && compactMoreMenu.y + compactMoreMenu.height <= compactViewport.height, "Compact tutorial more menu should remain fully visible", { compactMoreMenu, compactViewport });
    await page.locator(".onboarding-sandbox-more > summary").click();
    await page.locator("[data-onboarding-sandbox-finish]").click();
    await page.locator("#onboardingOverlay").waitFor({ state: "visible" });

    const formalAfter = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    for (const key of ["goods", "orders", "returns", "customers", "salesReps"]) assert(formalAfter.counts[key] === formalBefore.counts[key], `Sandbox must not change formal ${key}`);
    assert((formalAfter.revision ?? formalAfter.__revision) === (formalBefore.revision ?? formalBefore.__revision), "Sandbox must not advance the formal database revision");

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator("[data-onboarding-mode='new']").click();
    await page.waitForTimeout(80);
    await acceptAppDialog(page);
    await page.locator("#onboardingCompanyForm").waitFor({ state: "visible" });
    const commissionModeViewports = [
      { label: "1280x800", width: 1280, height: 800 },
      { label: "960x492", width: 960, height: 492 },
      { label: "683x336", width: 683, height: 336 }
    ];
    for (const viewport of commissionModeViewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.locator(".onboarding-commission-modes").scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
      const commissionModeLayout = await page.locator(".onboarding-commission-mode-grid").evaluate((grid) => {
        const scroll = grid.closest(".onboarding-content-scroll");
        const action = document.querySelector("#onboardingCompanyForm .onboarding-form-actions");
        const cards = [...grid.querySelectorAll(":scope > label")].map((card) => {
          const cardRect = card.getBoundingClientRect();
          const radioRect = card.querySelector('input[type="radio"]')?.getBoundingClientRect();
          const contentRect = card.querySelector(":scope > span")?.getBoundingClientRect();
          const badgeRect = card.querySelector("b")?.getBoundingClientRect();
          const titleRect = card.querySelector("strong")?.getBoundingClientRect();
          return {
            left: Math.round(cardRect.left),
            cardWidth: cardRect.width,
            radioWidth: radioRect?.width || 0,
            radioHeight: radioRect?.height || 0,
            contentWidth: contentRect?.width || 0,
            cardScrollWidth: card.scrollWidth,
            cardClientWidth: card.clientWidth,
            textClipped: card.scrollHeight > card.clientHeight + 1,
            descriptionFontSize: Number.parseFloat(getComputedStyle(card.querySelector("small")).fontSize),
            badgeOverlapsTitle: Boolean(badgeRect && titleRect && badgeRect.left < titleRect.right + 4
              && badgeRect.top < titleRect.bottom && badgeRect.bottom > titleRect.top)
          };
        });
        return {
          viewport: { width: innerWidth, height: innerHeight },
          gridWidth: grid.getBoundingClientRect().width,
          columnCount: new Set(cards.map((card) => card.left)).size,
          contentHorizontalOverflow: scroll ? scroll.scrollWidth - scroll.clientWidth : 0,
          documentHorizontalOverflow: document.documentElement.scrollWidth - innerWidth,
          actionWidth: action?.getBoundingClientRect().width || 0,
          cards
        };
      });
      assert(commissionModeLayout.cards.length === 6, `${viewport.label} company setup should show all six commission modes`, commissionModeLayout);
      assert(commissionModeLayout.columnCount >= 1 && commissionModeLayout.columnCount <= 2,
        `${viewport.label} commission modes should use a balanced one- or two-column grid`, commissionModeLayout);
      assert(commissionModeLayout.contentHorizontalOverflow <= 1 && commissionModeLayout.documentHorizontalOverflow <= 1,
        `${viewport.label} commission mode page must not overflow horizontally`, commissionModeLayout);
      assert(commissionModeLayout.cards.every((card) => card.radioWidth <= 20 && card.radioHeight <= 20),
        `${viewport.label} commission mode radios must keep their compact size`, commissionModeLayout);
      assert(commissionModeLayout.cards.every((card) => card.contentWidth >= Math.min(180, card.cardWidth * 0.55)),
        `${viewport.label} commission mode descriptions must retain a readable width`, commissionModeLayout);
      assert(commissionModeLayout.cards.every((card) => card.cardScrollWidth <= card.cardClientWidth + 1 && !card.textClipped),
        `${viewport.label} commission mode cards must not clip or overflow`, commissionModeLayout);
      assert(commissionModeLayout.cards.every((card) => card.descriptionFontSize >= 12 && !card.badgeOverlapsTitle),
        `${viewport.label} commission mode copy and recommendation badge must remain readable`, commissionModeLayout);
      assert(commissionModeLayout.actionWidth > 0, `${viewport.label} company setup action must remain rendered`, commissionModeLayout);
      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(screenshotDir, `onboarding-company-commission-modes-${viewport.label}.png`) });
      }
    }
    const recommendedMode = page.locator('input[name="onboardingCommissionMode"][value="product_monthly"]');
    await recommendedMode.focus();
    await page.keyboard.press("ArrowDown");
    assert(await page.locator('input[name="onboardingCommissionMode"][value="monthly_tier"]').isChecked(),
      "Commission mode cards must support native keyboard selection");
    await page.keyboard.press("ArrowUp");
    assert(await recommendedMode.isChecked(), "Keyboard navigation should restore the recommended commission mode");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator("#onboardingCompanyName").fill("Onboarding Test Company");
    await page.locator("#onboardingCurrency").selectOption("NGN");
    await page.locator("#onboardingTimeZone").selectOption("Africa/Lagos");
    await page.locator("#onboardingCompanyForm button[type='submit']").click();
    await page.getByRole("button", { name: "确认并立即启用", exact: true }).waitFor();
    const beforeConfirm = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    assert(beforeConfirm.settings.commissionSetup.status === "draft", "Choosing a mode must only create a draft");
    await page.getByRole("button", { name: "保存草稿，稍后完成", exact: true }).click();
    await page.locator("#modalBackdrop.hidden").waitFor({ state: "attached" });
    await acceptAppDialog(page);
    await page.getByRole("button", { name: "继续完成首次配置", exact: true }).click();
    await page.getByRole("button", { name: "确认并立即启用", exact: true }).click();
    await page.locator("#appDialogOk").click();
    await page.locator("#modalBackdrop.hidden").waitFor({ state: "attached" });
    await acceptAppDialog(page);
    const confirmedSetup = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    assert(confirmedSetup.settings.commissionSetup.status === "confirmed", "First configuration must activate immediately");

    const completed = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    assert(completed.onboarding.status === "completed" && completed.onboarding.requiredReadiness.ready, "Onboarding should complete with no formal goods", completed.onboarding);
    assert(completed.counts.goods === 0, "Skipping the sandbox must not create a formal product", completed.counts);
    assert(consoleErrors.length === 0, "Onboarding should not emit renderer console errors", consoleErrors);

    await page.setViewportSize({ width: 1280, height: 800 });
    if (await page.locator("#sidebarToggle").isVisible().catch(() => false)) await page.locator("#sidebarToggle").click();
    await page.locator(".group-title[data-group='使用教程']").click();
    await page.locator("[data-module-id='usageGuide']").click();
    await page.locator(".help-navigation [data-guide-category='calculations']").click();
    await page.getByRole("button", { name: "开始进阶演练" }).click();
    await page.locator("#onboardingSandboxChrome[data-scenario='advanced-commission'][data-stage='0']").waitFor({ state: "visible" });
    const advancedBefore = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.locator(".order-modal .line-editor tbody tr").first().waitFor({ state: "visible" });
    await page.locator(".order-modal [data-action='addGoodsLine']").click();
    await page.evaluate(() => document.querySelectorAll(".order-goods-cascader")[1]?.__setCategoryValue?.(91102, { emit: true }));
    await page.waitForTimeout(800);
    const advancedLineState = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".order-modal .line-editor tbody tr")];
      return rows.map((row) => ({ category: row.querySelector("input[data-role='goods']")?.value || "", text: row.innerText }));
    });
    assert(advancedLineState.length === 2 && Number(advancedLineState[1].category) === 91102, "Advanced order should select the 0% goods on the second line", advancedLineState);
    await saveModal(page);
    await page.waitForTimeout(500);
    const advancedStageAfterOrder = await page.locator("#onboardingSandboxChrome").getAttribute("data-stage");
    if (advancedStageAfterOrder !== "1") {
      const detail = await page.evaluate(() => ({ toast: document.querySelector(".toast")?.textContent || "", modal: document.querySelector("#modalBody")?.innerText || "", rows: [...document.querySelectorAll(".order-modal tbody tr")].map((row) => row.innerText) }));
      throw new Error(`Advanced order did not advance: ${JSON.stringify(detail)}`);
    }
    const advancedOrderNo = await page.locator("#tableBody tr[data-order-no]").first().getAttribute("data-order-no");

    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.locator(".collection-pay-card input[data-key='amount']").fill("100");
    await page.locator("#confirmCollection").click();
    await page.waitForTimeout(80);
    await acceptAppDialog(page);
    await page.locator("#onboardingSandboxChrome[data-stage='2']").waitFor({ state: "visible" });
    await assertAdvancedCommission(page, 2.5, advancedOrderNo);

    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.locator("[data-role='debt-submit']").click();
    await page.waitForTimeout(80);
    await acceptAppDialog(page);
    await page.locator("#onboardingSandboxChrome[data-stage='3']").waitFor({ state: "visible" });
    await assertAdvancedCommission(page, 5, advancedOrderNo);

    await page.locator("[data-onboarding-sandbox-primary]").click();
    await page.evaluate((orderNo) => {
      const source = document.querySelector(".return-modal [data-key='sourceOrderNo']");
      source.value = orderNo;
      source.dispatchEvent(new Event("input", { bubbles: true }));
      source.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector(".return-modal .order-goods-cascader")?.__setCategoryValue?.(91101, { emit: true });
    }, advancedOrderNo);
    await page.waitForFunction(() => Number(document.querySelector(".return-modal input[data-role='goods']")?.value || 0) === 91101);
    await saveModal(page);
    await page.locator("#onboardingSandboxChrome[data-stage='4']").waitFor({ state: "visible" });
    await assertAdvancedCommission(page, 0, advancedOrderNo);
    await page.locator("[data-onboarding-sandbox-finish]").click();
    await page.locator("#onboardingSandboxChrome").waitFor({ state: "detached" });
    const advancedAfter = await page.evaluate(() => window.desktopAPI.bootstrapDatabase());
    assert((advancedAfter.revision ?? advancedAfter.__revision) === (advancedBefore.revision ?? advancedBefore.__revision), "Advanced tutorial must not advance the formal revision");
    assert(advancedAfter.counts.orders === advancedBefore.counts.orders && advancedAfter.counts.returns === advancedBefore.counts.returns, "Advanced tutorial must not create formal orders or returns");

    await runOnboardingMigrationAssertions();
    successArgs = ["ONBOARDING_TEST_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
