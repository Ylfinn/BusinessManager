const resourceDiagnostics = {};
const { removeDir, finalizeTestResources, closeTestApplication, closeTestServer } = require("./test-paths");
const fs = require("fs");
const http = require("http");
const path = require("path");
const cwd = path.resolve(__dirname, "..");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(cwd, "vendor", "test-runner", "node_modules", name)); }
}

const { chromium } = requireFromVendor("playwright");
const distDir = path.join(cwd, "cloud", "site", "dist");
const screenshotDir = String(process.env.SITE_UI_SCREENSHOT_DIR || "").trim();
const ogOutput = String(process.env.SITE_OG_OUTPUT || "").trim();
const viewports = [
  { label: "mobile-320", width: 320, height: 568 },
  { label: "mobile-360", width: 360, height: 800 },
  { label: "mobile-390", width: 390, height: 844 },
  { label: "mobile-430", width: 430, height: 932 },
  { label: "tablet-768", width: 768, height: 1024 },
  { label: "tablet-landscape", width: 1024, height: 768 },
  { label: "desktop-1280", width: 1280, height: 720 },
  { label: "desktop-1440", width: 1440, height: 900 },
  { label: "desktop-1920", width: 1920, height: 1080 },
  { label: "desktop-2560", width: 2560, height: 1440 },
  { label: "desktop-4k", width: 3840, height: 2160 }
];

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(detail ? `${message}: ${JSON.stringify(detail)}` : message);
}

function browserExecutable() {
  const candidates = [
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe")
  ];
  const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  assert(executable, "Chrome or Edge is required for the site UI regression.");
  return executable;
}

function contentType(file) {
  const extension = path.extname(file).toLowerCase();
  return ({
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8"
  })[extension] || "application/octet-stream";
}

function releaseResponse(mode) {
  if (mode === "coming-soon") return { status: 200, body: { ok: true, available: false, status: "coming-soon" } };
  if (mode === "unavailable") return { status: 503, body: { ok: false, available: false, status: "unavailable", message: "暂时无法获取版本信息，请稍后重试。" } };
  return {
    status: 200,
    body: {
      ok: true,
      available: true,
      status: "available",
      release: {
        version: "1.2.3",
        fileSize: 52_428_800,
        publishedAt: "2026-07-28T10:00:00.000Z",
        notes: "稳定版本演示说明",
        downloadUrl: "/download/windows",
        windowsCodeSigned: mode === "signed"
      }
    }
  };
}

function createServer() {
  let releaseMode = "available";
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/releases/latest") {
      const payload = releaseResponse(releaseMode);
      response.writeHead(payload.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(JSON.stringify(payload.body));
      return;
    }
    if (url.pathname === "/download/windows") {
      response.writeHead(302, { location: "/mock-installer.exe" });
      response.end();
      return;
    }

    const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    let file = path.resolve(distDir, relative);
    let status = 200;
    if (!file.startsWith(`${distDir}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      file = path.join(distDir, "404.html");
      status = 404;
    }
    response.writeHead(status, { "content-type": contentType(file), "cache-control": "no-store" });
    fs.createReadStream(file).pipe(response);
  });
  return {
    server,
    setReleaseMode(mode) { releaseMode = mode; }
  };
}

async function waitForRelease(page) {
  await page.locator("[data-release-panel]").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("[data-release-panel]")?.getAttribute("aria-busy") === "false");
}

async function assertViewport(page, viewport) {
  await page.evaluate(async () => {
    const images = [...document.images];
    images.forEach((image) => { image.loading = "eager"; });
    await Promise.all(images.map((image) => image.complete
      ? Promise.resolve()
      : new Promise((resolve) => {
        image.addEventListener("load", resolve, { once: true });
        image.addEventListener("error", resolve, { once: true });
      })));
  });
  const metrics = await page.evaluate(({ width }) => {
    const visible = (node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const controls = [...document.querySelectorAll("button, a.button")]
      .filter(visible)
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { text: node.textContent.trim(), left: rect.left, right: rect.right, width: rect.width, height: rect.height };
      });
    const outside = controls.filter((control) => control.left < -1 || control.right > innerWidth + 1);
    const images = [...document.images].map((image) => ({ alt: image.alt, complete: image.complete, width: image.naturalWidth }));
    const h1 = document.querySelector(".hero h1");
    const h1Style = h1 ? getComputedStyle(h1) : null;
    const h1Rect = h1?.getBoundingClientRect();
    return {
      viewport: { width: innerWidth, height: innerHeight },
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyFont: Number.parseFloat(getComputedStyle(document.body).fontSize),
      outside,
      missingImages: images.filter((image) => !image.complete || image.width <= 0),
      h1Lines: h1Rect && h1Style ? h1Rect.height / Number.parseFloat(h1Style.lineHeight) : 0,
      smallTouchTargets: width <= 640 ? controls.filter((control) => control.height < 43.5) : [],
      headerHeight: document.querySelector(".header-inner")?.getBoundingClientRect().height || 0,
      visibleControlCount: controls.length
    };
  }, { width: viewport.width });
  assert(metrics.viewport.width === viewport.width && metrics.viewport.height === viewport.height, `${viewport.label} viewport must apply`, metrics);
  assert(metrics.overflow <= 1, `${viewport.label} must not create page-level horizontal overflow`, metrics);
  assert(metrics.bodyFont >= 14, `${viewport.label} body text must stay readable`, metrics);
  assert(metrics.outside.length === 0, `${viewport.label} controls must stay inside the viewport`, metrics.outside);
  assert(metrics.missingImages.length === 0, `${viewport.label} must load every product image`, metrics.missingImages);
  assert(metrics.visibleControlCount > 3 && metrics.headerHeight >= 60, `${viewport.label} must render the full interactive header`, metrics);
  if (viewport.width <= 640) {
    assert(metrics.h1Lines <= 1.2, `${viewport.label} hero title must not orphan Chinese characters`, metrics);
    assert(metrics.smallTouchTargets.length === 0, `${viewport.label} touch controls must be at least 44px high`, metrics.smallTouchTargets);
  }
}

(async () => {
  assert(fs.existsSync(path.join(distDir, "index.html")), "Site dist is missing; run the site build before UI tests.");
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
  const harness = createServer();
  let browser, page, origin;
  const consoleErrors = [];

  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    await new Promise((resolve, reject) => {
      harness.server.once('error', reject);
      harness.server.listen(0, "127.0.0.1", () => { harness.server.off('error', reject); resolve(); });
    });
    origin = `http://127.0.0.1:${harness.server.address().port}`;
    browser = await chromium.launch({ headless: true, executablePath: browserExecutable() });
    page = await browser.newPage();
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    if (ogOutput) {
      fs.mkdirSync(path.dirname(ogOutput), { recursive: true });
      harness.setReleaseMode("available");
      await page.setViewportSize({ width: 1200, height: 630 });
      await page.goto(origin, { waitUntil: "networkidle" });
      await waitForRelease(page);
      await page.screenshot({ path: ogOutput });
    }

    for (const viewport of viewports) {
      harness.setReleaseMode("available");
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(origin, { waitUntil: "networkidle" });
      await waitForRelease(page);
      await assertViewport(page, viewport);
      if (screenshotDir && ["mobile-390", "desktop-1440", "desktop-4k"].includes(viewport.label)) {
        await page.screenshot({ path: path.join(screenshotDir, `${viewport.label}.png`), fullPage: true });
      }
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin, { waitUntil: "networkidle" });
    await waitForRelease(page);
    const menu = page.locator("[data-menu-button]");
    await menu.click();
    assert(await menu.getAttribute("aria-expanded") === "true", "Mobile menu must open and expose its state.");
    await menu.press("Escape");
    assert(await menu.getAttribute("aria-expanded") === "false", "Escape must close the mobile menu.");

    const mobileTab = page.locator("[data-stage-tab='mobile']");
    await mobileTab.click();
    await page.waitForFunction(() => document.querySelector("[data-stage-tab='mobile']")?.getAttribute("aria-selected") === "true"
      && document.querySelector("#stage-description")?.textContent?.includes("手机端选品"));
    assert((await page.locator("#stage-description").innerText()).includes("手机端选品"), "Product stage must switch to the mobile collaboration content.");
    await mobileTab.press("ArrowRight");
    assert(await page.locator("[data-stage-tab='cloud']").getAttribute("aria-selected") === "true", "Stage tabs must support arrow-key navigation.");

    const faq = page.getByText("业务数据保存在哪里？", { exact: true });
    await faq.click();
    await page.waitForFunction(() => [...document.querySelectorAll(".faq-list details")].some((node) => node.open && node.querySelector("summary")?.textContent?.trim() === "业务数据保存在哪里？"));

    harness.setReleaseMode("coming-soon");
    await page.reload({ waitUntil: "networkidle" });
    await waitForRelease(page);
    assert((await page.locator("[data-release-status]").innerText()) === "稳定版本即将开放", "No stable release must show the coming-soon state.");
    assert(await page.locator(".release-panel [data-download-link]").getAttribute("aria-disabled") === "true", "Coming-soon download must stay disabled.");

    harness.setReleaseMode("unavailable");
    await page.reload({ waitUntil: "networkidle" });
    await waitForRelease(page);
    assert((await page.locator("[data-release-status]").innerText()) === "版本服务暂时不可用", "API failures must not be presented as no release.");
    assert(await page.locator("[data-release-retry]").isVisible(), "API failure state must offer a retry.");
    harness.setReleaseMode("available");
    await page.locator("[data-release-retry]").click();
    await page.waitForFunction(() => document.querySelector("[data-release-status]")?.textContent === "最新稳定版本可以下载（未签名）");
    assert((await page.locator("[data-release-version]").innerText()) === "v1.2.3", "Available release must render the version.");
    assert(await page.locator(".release-panel [data-download-link]").getAttribute("aria-disabled") === "false", "Available release must enable download.");
    assert((await page.locator("[data-release-trust]").innerText()).includes("未使用 Windows 可信代码签名"), "Unsigned stable releases must be disclosed before download.");
    assert((await page.locator(".release-panel [data-download-link]").innerText()).includes("未签名版"), "The download command must label the unsigned installer.");

    harness.setReleaseMode("signed");
    await page.reload({ waitUntil: "networkidle" });
    await waitForRelease(page);
    assert((await page.locator("[data-release-status]").innerText()) === "最新稳定版本可以下载", "Signed stable releases must not retain the unsigned status label.");
    assert((await page.locator("[data-release-trust]").innerText()).includes("有效的 Windows 可信代码签名"), "Signed stable releases must disclose their trusted publisher state.");
    assert(!(await page.locator(".release-panel [data-download-link]").innerText()).includes("未签名"), "Signed download commands must remove the unsigned label.");

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.reload({ waitUntil: "networkidle" });
    await waitForRelease(page);
    const reducedMotion = await page.evaluate(() => {
      const node = document.querySelector("[data-reveal]");
      return node ? { opacity: getComputedStyle(node).opacity, transform: getComputedStyle(node).transform } : null;
    });
    assert(reducedMotion?.opacity === "1" && ["none", "matrix(1, 0, 0, 1, 0, 0)"].includes(reducedMotion.transform), "Reduced-motion mode must remove reveal movement.", reducedMotion);
    const unexpectedConsoleErrors = consoleErrors.filter((message) => !message.includes("503 (Service Unavailable)"));
    assert(unexpectedConsoleErrors.length === 0, "Site UI test must not produce unexpected browser errors.", unexpectedConsoleErrors);
    successArgs = [`SITE_UI_TEST_PASS ${origin}`];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => browser ? closeTestApplication(browser) : undefined, () => closeTestServer(harness.server)],
      cleanup: () => {  }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
