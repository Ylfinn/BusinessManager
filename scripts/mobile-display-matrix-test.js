const resourceDiagnostics = {};
const { removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");
const fs = require("fs");
const os = require("os");
const path = require("path");

const seed = require("../src/shared/seed-data");
const { createMobileServer } = require("../src/mobile-server");
const { applyMobileDefaults, hashPassword } = require("../src/shared/mobile-order");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { chromium } = requireFromVendor("playwright");
const MATRIX = [
  { label: "320x568", width: 320, height: 568 },
  { label: "360x800", width: 360, height: 800 },
  { label: "375x812", width: 375, height: 812 },
  { label: "390x844", width: 390, height: 844 },
  { label: "412x915", width: 412, height: 915 },
  { label: "430x932", width: 430, height: 932 },
  { label: "768x1024", width: 768, height: 1024 },
  { label: "844x390-landscape", width: 844, height: 390 },
  { label: "568x320-landscape", width: 568, height: 320 },
  { label: "600x320-landscape", width: 600, height: 320 },
  { label: "601x320-landscape", width: 601, height: 320 },
  { label: "660x320-landscape", width: 660, height: 320 },
  { label: "661x320-landscape", width: 661, height: 320 },
  { label: "683x320-landscape", width: 683, height: 320 },
  { label: "860x320-landscape", width: 860, height: 320 },
  { label: "1024x768-landscape", width: 1024, height: 768 },
  { label: "1180x820-landscape", width: 1180, height: 820 },
  { label: "1366x768-landscape", width: 1366, height: 768 },
  { label: "1920x1080-landscape", width: 1920, height: 1080 }
];
const SCREENSHOT_VIEWPORTS = new Set(["320x568", "390x844", "768x1024", "844x390-landscape", "568x320-landscape", "601x320-landscape"]);
const EXPECTED_VIEWS = ["catalog", "cart", "orders", "commission", "me"];
const screenshotRoot = String(process.env.BUSINESS_MANAGER_MOBILE_DISPLAY_SCREENSHOT_DIR || "").trim();
const failureScreenshotPath = screenshotRoot
  ? path.join(screenshotRoot, "failure.png")
  : path.join(os.tmpdir(), "business-manager-mobile-display-matrix-failure.png");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(detail ? `${message}: ${JSON.stringify(detail)}` : message);
}

function browserExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
}

async function waitForVisualIdle(page, selector = ".content") {
  await page.evaluate(async (targetSelector) => {
    await document.fonts?.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const target = document.querySelector(targetSelector) || document.body;
    const animations = document.getAnimations?.() || target?.getAnimations?.({ subtree: true }) || [];
    await Promise.all(animations.filter((animation) => {
      const timing = animation.effect?.getComputedTiming?.() || {};
      return animation.playState === "running" && Number.isFinite(timing.endTime) && timing.endTime <= 10_000;
    }).map((animation) => animation.finished.catch(() => {})));
  }, selector);
}

async function renderedMetrics(page) {
  return page.evaluate(() => {
    const visible = (node) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const rect = (node) => {
      const value = node.getBoundingClientRect();
      return { left: value.left, right: value.right, top: value.top, bottom: value.bottom, width: value.width, height: value.height };
    };
    const shell = document.querySelector(".app-shell");
    const content = document.querySelector(".content");
    const nav = document.querySelector(".bottom-nav");
    const touchTargets = [...document.querySelectorAll(".primary-action, .secondary-action, .danger-action, .small-action, .back-button, .share-preview-link, .date-trigger, .cart-add, .stepper, .remove-line, .password-toggle, .sheet-link, .bottom-nav button")]
      .filter(visible)
      .map((node) => ({ label: String(node.textContent || node.getAttribute("aria-label") || "").trim().slice(0, 40), ...rect(node) }));
    const textNodes = [...document.querySelectorAll("button, input, select, textarea, .goods-card, .customer-card, .order-card, .commission-card")]
      .filter(visible)
      .map((node) => ({ label: String(node.textContent || node.value || node.getAttribute("aria-label") || "").trim().slice(0, 40), fontSize: Number.parseFloat(getComputedStyle(node).fontSize) || 0 }));
    const catalogActions = [...document.querySelectorAll('.goods-list[data-view-mode="list"] .cart-add, .goods-list[data-view-mode="list"] .goods-quantity-control')]
      .filter(visible)
      .map(node => ({ label: node.textContent.trim(), action: rect(node), list: rect(node.closest('.goods-list')) }));
    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      bodyOverflow: document.body.scrollWidth - innerWidth,
      shell: shell ? rect(shell) : null,
      content: content ? rect(content) : null,
      nav: nav ? rect(nav) : null,
      undersizedTouchTargets: touchTargets.filter((item) => item.height < 43.5),
      undersizedText: textNodes.filter((item) => item.label && item.fontSize < 10.99),
      clippedCatalogActions: catalogActions.filter(item => item.action.left < Math.max(0, item.list.left) - 1
        || item.action.right > Math.min(innerWidth, item.list.right) + 1),
      motionEnabled: window.BusinessUIMotion?.enabled?.(),
      hasViewTransitions: typeof document.startViewTransition === "function"
    };
  });
}

function assertRendered(label, view, metrics) {
  const context = { label, view, ...metrics };
  assert(metrics.documentOverflow <= 1 && metrics.bodyOverflow <= 1, `${label} ${view} mobile page must not overflow horizontally`, context);
  assert(metrics.shell && metrics.shell.left >= -1 && metrics.shell.right <= metrics.viewport.width + 1, `${label} ${view} app shell must remain in viewport`, context);
  const landscape = metrics.viewport.width >= 568 && metrics.viewport.width > metrics.viewport.height;
  assert(metrics.content && metrics.nav && (landscape ? metrics.content.left >= metrics.nav.right - 1 : metrics.content.bottom <= metrics.nav.top + 1), `${label} ${view} content must stay clear of navigation`, context);
  assert(metrics.undersizedTouchTargets.length === 0, `${label} ${view} primary touch targets must be at least 44px high`, context);
  assert(metrics.undersizedText.length === 0, `${label} ${view} visible mobile text must stay readable`, context);
  assert(metrics.clippedCatalogActions.length === 0, `${label} ${view} catalog actions must remain fully visible inside the product list`, context);
}

async function openView(page, view) {
  const button = page.locator(`.bottom-nav button[data-view="${view}"]`);
  assert(await button.count() === 1, `Expected customer navigation must contain exactly one ${view} entry`);
  await button.click();
  await page.waitForFunction((target) => document.querySelector(".content")?.dataset.view === target, view);
  await waitForVisualIdle(page, ".content");
  return true;
}

function assertMatrixCoverage(results) {
  const expected = MATRIX.flatMap((viewport) => EXPECTED_VIEWS.map((view) => `${viewport.label}:${view}`));
  const observed = results.map((row) => `${row.viewport}:${row.view}`);
  assert(observed.length === expected.length && new Set(observed).size === expected.length
    && expected.every((key) => observed.includes(key)), 'Mobile display matrix must measure every expected viewport and view', { expected, observed });
}

async function installMotionProbe(page) {
  await page.evaluate(() => {
    window.__mobileMotionRecords = [];
    if (window.__mobileMotionProbeInstalled) return;
    const nativeAnimate = Element.prototype.animate;
    if (typeof nativeAnimate !== "function") return;
    window.__mobileMotionProbeInstalled = true;
    Element.prototype.animate = function mobileMotionProbe(keyframes, options) {
      if (this.matches?.(".motion-summary-group")) {
        window.__mobileMotionRecords.push({
          keyframes: JSON.parse(JSON.stringify(keyframes)),
          options: {
            duration: Number(options?.duration || 0),
            delay: Number(options?.delay || 0),
            easing: options?.easing || ""
          }
        });
      }
      return nativeAnimate.call(this, keyframes, options);
    };
  });
}

async function assertCommissionSummaryMotion(page, viewport, label, screenshotDir = "") {
  await page.setViewportSize(viewport);
  await openView(page, "me");
  await page.evaluate(() => { window.__mobileMotionRecords = []; });
  const button = page.locator('.bottom-nav button[data-view="commission"]');
  assert(await button.count(), `${label} must expose the commission root view.`);
  await button.click();
  await page.waitForFunction(() => document.querySelector(".content")?.dataset.view === "commission");
  await page.waitForFunction(() => (window.__mobileMotionRecords || []).length === 1);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${label}-summary-start.png`) });
  await page.waitForTimeout(120);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${label}-summary-mid.png`) });
  const record = await page.evaluate(() => window.__mobileMotionRecords[0]);
  const first = record?.keyframes?.[0] || {};
  assert(Number(first.opacity) === 0 && first.transform === "translate3d(0, 3px, 0)"
    && !String(first.transform || "").includes("scale")
    && record.options.duration === 260 && record.options.delay === 16
    && record.options.easing === "cubic-bezier(0.22,1,0.36,1)",
    `${label} must use the shared 3px/260ms/16ms summary motion.`, record);
  await page.waitForFunction(() => {
    const node = document.querySelector(".commission-summary-stack.motion-summary-group");
    return Boolean(node && node.getAnimations?.().length === 0);
  });
  const cleanup = await page.locator(".commission-summary-stack.motion-summary-group").evaluate((node) => ({
    pending: node.classList.contains("motion-summary-pending"),
    revealing: node.classList.contains("motion-summary-revealing"),
    transform: node.style.transform,
    opacity: node.style.opacity,
    willChange: node.style.willChange
  }));
  assert(!cleanup.pending && !cleanup.revealing && !cleanup.transform && !cleanup.opacity && !cleanup.willChange,
    `${label} must clean the commission summary motion state.`, cleanup);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${label}-summary-end.png`) });

  await page.evaluate(() => { window.__mobileMotionRecords = []; });
  const refreshed = page.waitForResponse((response) => response.url().includes("/mobile/commission?") && response.request().method() === "GET");
  await page.locator("#refreshCommission").click();
  await refreshed;
  await waitForVisualIdle(page, ".content");
  const refreshRecords = await page.evaluate(() => window.__mobileMotionRecords.length);
  assert(refreshRecords === 0, `${label} same-view commission refresh must not replay summary motion.`, refreshRecords);
}

(async () => {
  const executablePath = browserExecutable();
  assert(executablePath, "Mobile display test requires installed Microsoft Edge or Google Chrome.");
  const data = clone(seed);
  data.settings ||= {};
  data.settings.initialAdminSetupRequired = false;
  applyMobileDefaults(data);
  const customer = data.customers?.[0];
  assert(customer?.name, "Seed data must include a customer for rendered mobile testing.");
  customer.mobileEnabled = true;
  customer.mobilePasswordHash = hashPassword("123456");
  const securityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-mobile-display-security-"));
  const server = createMobileServer({
    getState: () => data,
    saveState: async () => {},
    onStateChanged: () => {},
    onMobileEvent: () => {},
    securityRoot,
    appVersion: "display-test"
  });
  let browser = null;
  let page = null;
  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    const status = await server.start();
    assert(status.running && status.port, "Mobile display server must start.", status);
    if (screenshotRoot) {
      fs.rmSync(screenshotRoot, { recursive: true, force: true });
      fs.mkdirSync(screenshotRoot, { recursive: true });
    } else {
      fs.rmSync(failureScreenshotPath, { force: true });
    }
    browser = await chromium.launch({ executablePath, headless: true, args: ["--ignore-certificate-errors", "--disable-gpu"] });
    const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "zh-CN" });
    page = await context.newPage();
    page.setDefaultTimeout(20000);
    const consoleErrors = [];
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(`${message.text()} @ ${message.location().url || "unknown"}:${message.location().lineNumber || 0}`);
    });
    page.on("response", (response) => {
      if (response.status() >= 400) consoleErrors.push(`${response.status()} ${response.url()}`);
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`https://127.0.0.1:${status.port}/mobile/`, { waitUntil: "networkidle" });
    await page.locator("#confirmCompanyEntry").click();
    await page.locator("input[name='account']").fill(customer.name);
    await page.locator("input[name='password']").fill("123456");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator(".app-shell").waitFor({ state: "visible" });
    await installMotionProbe(page);

    const results = [];
    for (const viewport of MATRIX) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await waitForVisualIdle(page);
      const screenshotDir = screenshotRoot && SCREENSHOT_VIEWPORTS.has(viewport.label) ? path.join(screenshotRoot, viewport.label) : "";
      if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
      for (const view of EXPECTED_VIEWS) {
        await openView(page, view);
        const metrics = await renderedMetrics(page);
        assertRendered(viewport.label, view, metrics);
        results.push({ viewport: viewport.label, view, metrics });
        if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${view}.png`) });
      }
      if (viewport.label === "390x844") {
        await openView(page, "catalog");
        await page.locator("#openCategorySearch").click();
        await page.locator(".bottom-sheet .sheet-drag-handle").waitFor({ state: "visible" });
        await waitForVisualIdle(page, ".sheet-backdrop");
        const sheet = await page.locator(".bottom-sheet").evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, height: rect.height, viewportHeight: innerHeight, handle: Boolean(node.querySelector(".sheet-drag-handle")) };
        });
        assert(sheet.handle && sheet.top >= -1 && sheet.bottom <= sheet.viewportHeight + 1, "Mobile bottom sheet and drag handle must fit the viewport.", sheet);
        if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "category-sheet.png") });
        let handleBox = await page.locator(".sheet-drag-handle").boundingBox();
        assert(handleBox, "Mobile bottom sheet drag handle must have a hit target.");
        await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2 + Math.max(12, sheet.height * 0.18), { steps: 4 });
        await page.waitForFunction(() => document.body.classList.contains("sheet-dragging")
          && Boolean(document.querySelector(".bottom-sheet")?.style.transform));
        await page.mouse.up();
        await waitForVisualIdle(page, ".sheet-backdrop");
        assert(await page.locator(".bottom-sheet").isVisible(), "A bottom-sheet drag below 30% must spring back instead of closing.");
        handleBox = await page.locator(".sheet-drag-handle").boundingBox();
        await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2 + Math.max(72, sheet.height * 0.42), { steps: 5 });
        await page.mouse.up();
        await page.locator(".bottom-sheet").waitFor({ state: "detached" });
      }
    }

    assertMatrixCoverage(results);
    await page.setViewportSize({ width: 601, height: 320 });
    await openView(page, "catalog");
    await page.locator('.goods-list .cart-add').first().click();
    await page.locator('.goods-list .goods-quantity-control output').first().waitFor({ state: 'visible' });
    assert((await page.locator('.goods-list .goods-quantity-control output').first().innerText()).trim() === '1', 'The narrow landscape Add button must add one item');
    assertRendered('601x320-landscape', 'catalog-after-add', await renderedMetrics(page));
    const portraitMotionDir = screenshotRoot ? path.join(screenshotRoot, "390x844") : "";
    const landscapeMotionDir = screenshotRoot ? path.join(screenshotRoot, "844x390-landscape") : "";
    await assertCommissionSummaryMotion(page, { width: 390, height: 844 }, "native-390x844", portraitMotionDir);
    await assertCommissionSummaryMotion(page, { width: 844, height: 390 }, "native-844x390", landscapeMotionDir);

    await openView(page, "me");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => { window.__mobileMotionRecords = []; });
    await page.locator('.bottom-nav button[data-view="commission"]').click();
    await page.waitForFunction(() => document.querySelector(".content")?.dataset.view === "commission");
    await waitForVisualIdle(page, ".content");
    const reduced = await renderedMetrics(page);
    assert(reduced.motionEnabled === false, "Reduced-motion preference must disable shared mobile motion.", reduced);
    const reducedSummary = await page.locator(".commission-summary-stack.motion-summary-group").evaluate((node) => ({
      records: window.__mobileMotionRecords.length,
      pending: node.classList.contains("motion-summary-pending"),
      revealing: node.classList.contains("motion-summary-revealing"),
      opacity: getComputedStyle(node).opacity,
      transform: getComputedStyle(node).transform,
      animations: node.getAnimations?.().length || 0
    }));
    assert(reducedSummary.records === 0 && !reducedSummary.pending && !reducedSummary.revealing
      && reducedSummary.opacity === "1" && reducedSummary.transform === "none" && reducedSummary.animations === 0,
      "Reduced motion must show the mobile summary immediately.", reducedSummary);
    await page.emulateMedia({ reducedMotion: "no-preference" });

    await page.evaluate(() => Object.defineProperty(document, "startViewTransition", { configurable: true, value: undefined }));
    await assertCommissionSummaryMotion(page, { width: 390, height: 844 }, "fallback-390x844", portraitMotionDir);
    assert(await page.locator(".content[data-view='commission']").isVisible(), "Mobile view transition fallback must still render the requested page.");
    assert(consoleErrors.length === 0, "Mobile display matrix must not produce browser errors.", consoleErrors);
    if (screenshotRoot) fs.writeFileSync(path.join(screenshotRoot, "summary.json"), JSON.stringify(results, null, 2));
    successArgs = [`MOBILE_DISPLAY_MATRIX_TEST_PASS${screenshotRoot ? ` ${screenshotRoot}` : ""}`];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    try {
      fs.mkdirSync(path.dirname(failureScreenshotPath), { recursive: true });
      await page?.screenshot({ path: failureScreenshotPath });
      error.message = `${error.message}; diagnostic screenshot: ${failureScreenshotPath}`;
    } catch (_screenshotError) {}
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => browser ? closeTestApplication(browser) : undefined, () => server.stop()],
      cleanup: () => { removeDir(securityRoot); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
