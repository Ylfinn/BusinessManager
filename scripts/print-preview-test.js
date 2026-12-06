const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication, closeTestServer, listenTestServer } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

function previewHtml(widthMm, heightMm, title) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    @page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
    html, body { margin: 0; padding: 0; }
    .test-page { box-sizing: border-box; padding: 8mm; break-after: page; font: 14px sans-serif; }
    .test-page:last-child { break-after: auto; }
  </style>
</head>
<body>
  <section class="test-page"><h1>${title} / Page 1</h1><p>真实分页预览测试。</p></section>
  <section class="test-page"><h1>${title} / Page 2</h1><p>第二页用于验证固定分页。</p></section>
</body>
</html>`;
}

async function inspectPdf(pdfjs, pdfBase64) {
  const bytes = new Uint8Array(Buffer.from(pdfBase64, "base64"));
  const loadingTask = pdfjs.getDocument({ data: bytes, disableWorker: true });
  const pdf = await loadingTask.promise;
  let primaryError, primaryFailed = false;
  try {
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    return {
      pages: pdf.numPages,
      widthMm: viewport.width * 25.4 / 72,
      heightMm: viewport.height * 25.4 / 72
    };
  } catch (error) {
    primaryError = error; primaryFailed = true; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: primaryError, failed: primaryFailed, close: [() => pdf.destroy()] });
  }
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for PDF file: ${filePath}`);
}

const PAPER_CASES = [
  { id: "a4", label: "A4 portrait", widthMm: 210, heightMm: 297, landscape: false, expectedWidthMm: 210, expectedHeightMm: 297 },
  { id: "a5", label: "A5 landscape", widthMm: 148, heightMm: 210, landscape: true, expectedWidthMm: 210, expectedHeightMm: 148 },
  { id: "triplicate-241-292", label: "Triplicate", widthMm: 241, heightMm: 292, landscape: false, expectedWidthMm: 241, expectedHeightMm: 292 },
  { id: "half-continuous", label: "Half continuous", widthMm: 241, heightMm: 140, landscape: false, expectedWidthMm: 241, expectedHeightMm: 140 }
];

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-print-preview");
const chromeData = uniqueTestDir("test-user-data-print-preview-chrome");
const outputDirectory = uniqueTestDir("test-output-print-preview");
const savedPdfPath = path.join(outputDirectory, "renderer-preview.pdf");
removeDir(userData);
removeDir(chromeData);
removeDir(outputDirectory);
fs.mkdirSync(outputDirectory, { recursive: true });

(async () => {
  const pdfjs = await import(pathToFileURL(path.join(cwd, "vendor", "ai-runtime", "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs")).href);
  let app;

  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: [
        "--disable-gpu",
        "--disable-gpu-sandbox",
        "--disable-gpu-compositing",
        "--in-process-gpu",
        `--user-data-dir=${chromeData}`,
        cwd
      ],
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: userData,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
      }
    });
    const page = await app.firstWindow();
    const rendererErrors = [];
    page.on("pageerror", (error) => rendererErrors.push(error.message || String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") rendererErrors.push(message.text());
    });
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });

    const generated = [];
    for (const paper of PAPER_CASES) {
      const htmlWidth = paper.landscape ? paper.heightMm : paper.widthMm;
      const htmlHeight = paper.landscape ? paper.widthMm : paper.heightMm;
      const result = await page.evaluate(async ({ paper, html }) => window.desktopAPI.renderPrintPreview({
        title: paper.label,
        html,
        paper: { id: paper.id, widthMm: paper.widthMm, heightMm: paper.heightMm },
        landscape: paper.landscape
      }), { paper, html: previewHtml(htmlWidth, htmlHeight, paper.label) });
      const metrics = await inspectPdf(pdfjs, result.pdfBase64);
      generated.push({ paper, token: result.token, metrics });
      assert(metrics.pages === 2, `${paper.label} should render exactly two deterministic PDF pages.`, metrics);
      assert(Math.abs(metrics.widthMm - paper.expectedWidthMm) <= 1
        && Math.abs(metrics.heightMm - paper.expectedHeightMm) <= 1,
      `${paper.label} PDF physical dimensions should match the selected paper and orientation.`, metrics);
      assert((paper.expectedWidthMm > paper.expectedHeightMm) === (metrics.widthMm > metrics.heightMm),
        `${paper.label} PDF aspect ratio should match the selected paper after applying orientation.`, metrics);
    }

    const http = require("http");
    let unexpectedRequests = 0;
    const resourceServer = http.createServer((_request, response) => { unexpectedRequests += 1; response.end("NETWORK_RESOURCE_EXECUTED"); });
    let resourceError, resourceFailed = false;
    try {
      await listenTestServer(resourceServer);
      const resourceUrl = `http://127.0.0.1:${resourceServer.address().port}/forbidden`;
      const secretPath = path.join(outputDirectory, "print-boundary-fixture.html");
      fs.writeFileSync(secretPath, "<h1>LOCAL_FILE_MUST_NOT_APPEAR</h1>");
      const result = await page.evaluate((html) => window.desktopAPI.renderPrintPreview({ title: "隔离打印", html, paper: { id: "a4" } }),
        `<link rel="stylesheet" href="${pathToFileURL(path.join(cwd, "src/renderer/print.css")).href}">
          <h1>SAFE_PRINT_CONTENT</h1><script>document.body.innerHTML='SCRIPT_EXECUTED'</script>
          <img src="${resourceUrl}" onerror="document.body.innerHTML='SCRIPT_EXECUTED'">
          <iframe src="${pathToFileURL(secretPath).href}"></iframe><object data="${pathToFileURL(secretPath).href}"></object>
          <style>@import url('${resourceUrl}');</style><meta http-equiv="refresh" content="0;url=${resourceUrl}">`);
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(Buffer.from(result.pdfBase64, "base64")), disableWorker: true }).promise;
      let extracted = "";
      for (let i = 1; i <= pdf.numPages; i++) extracted += (await (await pdf.getPage(i)).getTextContent()).items.map((item) => item.str || "").join(" ");
      await pdf.destroy();
      assert(extracted.includes("SAFE_PRINT_CONTENT") && !/SCRIPT_EXECUTED|LOCAL_FILE_MUST_NOT_APPEAR/.test(extracted), "Print HTML must not execute script or embed arbitrary local files.", { extracted });
      assert(unexpectedRequests === 0, "Print HTML must never request arbitrary network resources.", { unexpectedRequests });
      await page.evaluate((token) => window.desktopAPI.disposePrintPreview(token), result.token);
    } catch (error) {
      resourceError = error; resourceFailed = true; throw error;
    } finally {
      await finalizeTestResources({ diagnostics: resourceDiagnostics, error: resourceError, failed: resourceFailed, close: [() => closeTestServer(resourceServer)] });
    }

    const invalidPrint = await page.evaluate(async (token) => {
      try {
        await window.desktopAPI.printPreview({ token, deviceName: "__business_manager_missing_printer__", copies: 1 });
        return { rejected: false, message: "" };
      } catch (error) {
        return { rejected: true, message: error?.message || String(error) };
      }
    }, generated[0].token);
    assert(invalidPrint.rejected && /打印机|PRINT_DEVICE_UNAVAILABLE|printer/i.test(invalidPrint.message),
      "An invalid printer name must reject safely without submitting a real print job.", invalidPrint);

    await page.evaluate(() => localStorage.setItem("businessManagerPrintPaper", "a4"));
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, savedPdfPath);
    const transientDropdownState = await page.evaluate(() => {
      openModal("智能下拉清理测试", [], {});
      const control = createSmartCombobox({ value: "-", suggestions: ["-", "2", "4"], placeholder: "尺寸" });
      dom.modalBody.appendChild(control);
      control.__smartOpen();
      const visibleBeforeClose = !control.__smartPanel.classList.contains("hidden");
      closeModal();
      openPrintPreview({
        title: "应用内真实打印预览测试",
        sheetHtml: `
        <style>
          .print-preview-test-page { break-after: page; page-break-after: always; }
          .print-preview-test-page:last-child { break-after: auto; page-break-after: auto; }
        </style>
        <section class="print-preview-test-page"><h1>第一页</h1><p>应用内 PDF.js 预览。</p></section>
        <section class="print-preview-test-page" style="break-before: page; page-break-before: always"><h1>第二页</h1><p>纸张与方向切换后仍应正常渲染。</p></section>`
      });
      return {
        visibleBeforeClose,
        visibleAfterPreview: Boolean(document.querySelector(".smart-select-panel:not(.hidden)"))
      };
    });
    assert(transientDropdownState.visibleBeforeClose && !transientDropdownState.visibleAfterPreview,
      "Closing an editor before print preview must remove its detached smart-select panel.", transientDropdownState);
    await page.locator("#printPreviewBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    await page.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll(".print-pdf-page-card canvas").length === 2, null, { timeout: 20000 });
    const initialRendererPageCount = await page.locator(".print-pdf-page-card canvas").count();
    assert(initialRendererPageCount === 2,
      "The real renderer preview should show every generated PDF page.", { initialRendererPageCount });
    await page.waitForFunction(() => document.querySelector("#printPreviewSavePdf")?.disabled === false, null, { timeout: 20000 });
    assert(await page.locator("#printPreviewSavePdf").isEnabled(),
      "Save PDF must remain available even when the machine has no configured printer.");
    assert(await page.evaluate(() => Array.isArray(dom.printPrinterSelect?.__smartOptions) && dom.printPrinterSelect.__smartOptions.length >= 1),
      "The printer selector must remain usable and show either printers or the no-printer state.");

    const beforePaperToken = await page.evaluate(() => activePrintPreview?.printToken || "");
    await page.locator("#printPaperSelect .smart-select-trigger").click();
    await page.locator(".smart-select-panel:not(.hidden) .smart-select-option", { hasText: "A5" }).click();
    await page.waitForFunction((token) => Boolean(activePrintPreview?.printToken && activePrintPreview.printToken !== token), beforePaperToken, { timeout: 20000 });
    await page.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll(".print-pdf-page-card canvas").length === 2, null, { timeout: 20000 });
    const beforeOrientationToken = await page.evaluate(() => activePrintPreview?.printToken || "");
    await page.locator("#printOrientationSelect .smart-select-trigger").click();
    await page.locator(".smart-select-panel:not(.hidden) .smart-select-option", { hasText: "横向" }).click();
    await page.waitForFunction((token) => Boolean(activePrintPreview?.printToken && activePrintPreview.printToken !== token), beforeOrientationToken, { timeout: 20000 });
    await page.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll(".print-pdf-page-card canvas").length === 2, null, { timeout: 20000 });
    const rendererState = await page.evaluate(() => {
      const canvas = document.querySelector(".print-pdf-page-card canvas");
      return {
        paper: document.querySelector("#printPaperSelect")?.value || "",
        orientation: document.querySelector("#printOrientationSelect")?.value || "",
        pageStatus: document.querySelector("#printPreviewPageStatus")?.textContent || "",
        canvasWidth: Number(canvas?.width || 0),
        canvasHeight: Number(canvas?.height || 0),
        errorText: document.querySelector(".print-pdf-error")?.textContent || ""
      };
    });
    assert(rendererState.paper === "a5" && rendererState.orientation === "landscape",
      "Paper and orientation controls should update the active preview state.", rendererState);
    assert(rendererState.canvasWidth > rendererState.canvasHeight,
      "A5 landscape should regenerate as a landscape canvas.", rendererState);
    assert(rendererState.pageStatus.includes("2") && !rendererState.errorText,
      "The regenerated renderer preview should preserve two pages without a PDF error.", rendererState);

    await page.locator("#printPreviewSavePdf").click();
    await waitForFile(savedPdfPath);
    const savedMetrics = await inspectPdf(pdfjs, fs.readFileSync(savedPdfPath).toString("base64"));
    assert(savedMetrics.pages === 2 && savedMetrics.widthMm > savedMetrics.heightMm,
      "The PDF saved from the renderer must match the current landscape preview.", savedMetrics);
    await page.locator("#appDialogBackdrop:not(.hidden) #appDialogOk").click();
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    await page.locator("#printPreviewCancel").click();
    await page.locator("#printPreviewBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    for (const item of generated) await page.evaluate((token) => window.desktopAPI.disposePrintPreview(token), item.token);
    const expired = await page.evaluate(async (token) => {
      try {
        await window.desktopAPI.printPreview({ token, deviceName: "__unused__", copies: 1 });
        return { rejected: false, message: "" };
      } catch (error) {
        return { rejected: true, message: error?.message || String(error) };
      }
    }, generated[0].token);
    assert(expired.rejected && /失效|PRINT_PREVIEW_EXPIRED|expired/i.test(expired.message),
      "Disposed print-preview tokens must expire immediately.", expired);

    const relevantRendererErrors = rendererErrors.filter((message) => !/Autofill|DevTools/i.test(message));
    assert(relevantRendererErrors.length === 0, "Print preview should not produce renderer console errors.", relevantRendererErrors);
    successArgs = ["PRINT_PREVIEW_TEST_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(userData); removeDir(chromeData); removeDir(outputDirectory); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
