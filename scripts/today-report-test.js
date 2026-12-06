const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");
const { completeFixtureState } = require('./fixtures/complete-ui-fixture.cjs');
const { readReportDashboard } = require('./fixtures/report-workbook.cjs');

function requireFromVendor(name) {
  try { return require(name); } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const XLSX = require(path.join(process.cwd(), "vendor", "ai-runtime", "node_modules", "@e965", "xlsx"));
const ExcelJS = require(path.join(process.cwd(), "vendor", "ai-runtime", "node_modules", "exceljs"));
const { fullGoodsDisplayName } = require(path.join(process.cwd(), "src", "shared", "goods-name"));
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-today-report");
const chromeData = uniqueTestDir("test-user-data-today-report-chrome");
const outputDirectory = uniqueTestDir("test-output-today-report");
const outputPath = path.join(outputDirectory, "today-report.xlsx");
const maskedOutputPath = path.join(outputDirectory, "today-report-masked.xlsx");
const limitedOutputPath = path.join(outputDirectory, "today-report-limited.xlsx");
const screenshotDir = String(process.env.BUSINESS_MANAGER_TODAY_REPORT_SCREENSHOT_DIR || "").trim();
removeDir(userData);
removeDir(chromeData);
removeDir(outputDirectory);
fs.mkdirSync(outputDirectory, { recursive: true });
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

(async () => {
  let app;  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${chromeData}`, cwd],
      cwd,
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: userData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
    });
  
    const page = await app.firstWindow();
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => exportTodayReport());
    await page.locator("#modalBackdrop").waitFor({ state: "visible" });
    const exportDialog = await page.evaluate(() => ({
      title: document.querySelector("#modalTitle")?.textContent || "",
      mode: document.querySelector("#modalBody [data-key='exportMode']")?.value || "",
      saveText: document.querySelector("#modalSave")?.textContent || "",
      note: document.querySelector("#modalBody .report-export-summary")?.textContent || "",
      optionCount: document.querySelectorAll("#modalBody .report-export-option").length,
      selectedTitle: document.querySelector("#modalBody .report-export-option.selected .report-export-option-title")?.textContent || "",
      modalRect: (() => {
        const rect = document.querySelector("#modalBackdrop .modal")?.getBoundingClientRect();
        return rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null;
      })(),
      summaryWidth: document.querySelector("#modalBody .report-export-summary")?.getBoundingClientRect().width || 0,
      contentWidth: document.querySelector("#modalBody .report-export-content")?.getBoundingClientRect().width || 0,
      optionTops: [...document.querySelectorAll("#modalBody .report-export-option")].map((node) => node.getBoundingClientRect().top),
      viewport: { width: innerWidth, height: innerHeight },
      horizontalOverflow: document.documentElement.scrollWidth - innerWidth
    }));
    assert(exportDialog.title === "一键导出今日报表" && exportDialog.mode === "combined"
      && exportDialog.saveText === "开始导出" && exportDialog.note.includes("账户余额")
      && exportDialog.optionCount === 2 && exportDialog.selectedTitle.includes("合并为一个 Excel"),
    "Today report button should open the approved choice-card dialog with combined mode selected by default.", exportDialog);
    assert(exportDialog.modalRect && exportDialog.modalRect.left >= 0 && exportDialog.modalRect.right <= exportDialog.viewport.width
      && exportDialog.modalRect.top >= 0 && exportDialog.modalRect.bottom <= exportDialog.viewport.height
      && exportDialog.summaryWidth >= exportDialog.contentWidth - 1
      && Math.abs(exportDialog.optionTops[0] - exportDialog.optionTops[1]) <= 1
      && exportDialog.horizontalOverflow <= 1,
    "Today report export dialog should use the available width without leaving the summary in only one grid column.", exportDialog);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "today-report-export-1280x720.png") });
    await page.locator(".report-export-option").nth(1).click();
    const splitChoice = await page.evaluate(() => ({
      mode: document.querySelector("#modalBody [data-key='exportMode']")?.value || "",
      selectedTitle: document.querySelector("#modalBody .report-export-option.selected .report-export-option-title")?.textContent || "",
      hint: document.querySelector("#modalBody .report-export-result")?.textContent || ""
    }));
    assert(splitChoice.mode === "split" && splitChoice.selectedTitle.includes("分别导出两个 Excel") && splitChoice.hint.includes("选择一次文件夹"),
      "Switching export choices should update both the submitted mode and the explanatory hint.", splitChoice);
    await page.setViewportSize({ width: 960, height: 492 });
    const compactDialog = await page.evaluate(() => {
      const modal = document.querySelector("#modalBackdrop .modal");
      const foot = document.querySelector("#modalBackdrop .modal-foot");
      const modalRect = modal?.getBoundingClientRect();
      const footRect = foot?.getBoundingClientRect();
      return {
        modal: modalRect ? { left: modalRect.left, right: modalRect.right, top: modalRect.top, bottom: modalRect.bottom } : null,
        foot: footRect ? {
          left: footRect.left,
          right: footRect.right,
          top: footRect.top,
          bottom: footRect.bottom,
          height: footRect.height,
          flex: getComputedStyle(foot).flex,
          minHeight: getComputedStyle(foot).minHeight,
          padding: getComputedStyle(foot).padding
        } : null,
        viewport: { width: innerWidth, height: innerHeight },
        bodyScrollable: (() => {
          const body = document.querySelector("#modalBackdrop .modal-body");
          return Boolean(body && body.scrollHeight > body.clientHeight);
        })(),
        horizontalOverflow: document.documentElement.scrollWidth - innerWidth
      };
    });
    assert(compactDialog.modal && compactDialog.modal.left >= 0 && compactDialog.modal.right <= compactDialog.viewport.width
      && compactDialog.modal.top >= 0 && compactDialog.modal.bottom <= compactDialog.viewport.height
      && compactDialog.foot && compactDialog.foot.top >= 0 && compactDialog.foot.bottom <= compactDialog.viewport.height
      && compactDialog.foot.height <= 80
      && compactDialog.horizontalOverflow <= 1,
    "Today report export dialog and its actions must remain reachable at compact desktop viewport sizes.", compactDialog);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "today-report-export-960x492.png") });
    await page.evaluate(() => closeModal());
    await app.evaluate(({ dialog }, paths) => {
      let saveCall = 0;
      const savePaths = [paths.filePath, paths.maskedFilePath, paths.limitedFilePath];
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePaths[Math.min(saveCall++, savePaths.length - 1)] });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.directory] });
    }, { filePath: outputPath, maskedFilePath: maskedOutputPath, limitedFilePath: limitedOutputPath, directory: outputDirectory });

    const result = await page.evaluate(async (fixture) => {
      const goods = fixture.goods[0];
      const customer = fixture.customers[0];
      const salesRep = fixture.salesReps[0];
      const date = "2026-07-31";
      const lineId = "TODAY-ORDER:1";
      const secondLineId = "TODAY-ORDER-2:1";
      const historyLineId = "HISTORY-ORDER:1";
      fixture.orders = [{
        id: 7001,
        orderNo: "TODAY-ORDER",
        date: `${date} 09:00:00`,
        accountingDate: `${date} 09:00:00`,
        customer: customer.name,
        salesRep: salesRep.name,
        quantity: 2,
        orderAmount: 400,
        payableAmount: 400,
        paidAmount: 300,
        arrearsAmount: 100,
        status: "待付款",
        collectionProcessed: true,
        stockDeducted: true,
        items: [{ lineId, goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, unitPrice: 200, quantity: 2, amount: 400 }],
        paymentRecords: [{
          time: `${date} 09:30:00`, cashAmount: 200, commissionDeduction: 0,
          returnDeduction: 0, remaining: 200, method: "现金", recordedAction: true,
          allocations: [{ orderLineId: lineId, goodsId: goods.id, itemName: goods.name, paymentAmount: 200, commissionBase: 200, customerCommissionRate: 0.05, commissionAmount: 10 }]
        }, {
          time: `${date} 10:00:00`, cashAmount: 0, commissionDeduction: 100,
          returnDeduction: 0, remaining: 100, method: "佣金抵扣", recordedAction: true,
          allocations: [{ orderLineId: lineId, goodsId: goods.id, itemName: goods.name, paymentAmount: 100, commissionBase: 100, customerCommissionRate: 0.05, commissionAmount: 5 }]
        }]
      }, {
        id: 7002,
        orderNo: "TODAY-ORDER-2",
        date: `${date} 09:15:00`,
        accountingDate: `${date} 09:15:00`,
        customer: customer.name,
        salesRep: salesRep.name,
        quantity: 1,
        orderAmount: 200,
        payableAmount: 200,
        paidAmount: 200,
        arrearsAmount: 0,
        status: "已结清",
        collectionProcessed: true,
        stockDeducted: true,
        items: [{ lineId: secondLineId, goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, unitPrice: 200, quantity: 1, amount: 200 }],
        paymentRecords: [{
          time: `${date} 10:30:00`, cashAmount: 200, commissionDeduction: 0,
          returnDeduction: 0, remaining: 0, method: "现金", recordedAction: true,
          allocations: [{ orderLineId: secondLineId, goodsId: goods.id, itemName: goods.name, paymentAmount: 200, commissionBase: 200, customerCommissionRate: 0.05, commissionAmount: 10 }]
        }]
      }, {
        id: 7003,
        orderNo: "HISTORY-ORDER",
        date: "2026-07-30 09:00:00",
        accountingDate: "2026-07-30 09:00:00",
        customer: customer.name,
        salesRep: salesRep.name,
        quantity: 1,
        orderAmount: 200,
        payableAmount: 200,
        paidAmount: 200,
        arrearsAmount: 0,
        status: "已结清",
        collectionProcessed: true,
        stockDeducted: true,
        items: [{ lineId: historyLineId, goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, unitPrice: 200, quantity: 1, amount: 200 }],
        paymentRecords: [{
          time: "2026-07-30 10:00:00", cashAmount: 100, commissionDeduction: 0,
          returnDeduction: 0, remaining: 100, method: "现金", recordedAction: true,
          allocations: [{ orderLineId: historyLineId, goodsId: goods.id, itemName: goods.name, paymentAmount: 100, commissionBase: 100, customerCommissionRate: 0.05, commissionAmount: 5 }]
        }, {
          time: `${date} 11:30:00`, cashAmount: 100, commissionDeduction: 0,
          returnDeduction: 0, remaining: 0, method: "现金", recordedAction: true,
          allocations: [{ orderLineId: historyLineId, goodsId: goods.id, itemName: goods.name, paymentAmount: 100, commissionBase: 100, customerCommissionRate: 0.05, commissionAmount: 5 }]
        }]
      }];
      fixture.returns = [{
        id: 7001,
        returnNo: "TODAY-RETURN",
        returnDate: `${date} 11:00:00`,
        date: `${date} 11:00:00`,
        sourceOrderNo: "TODAY-ORDER",
        customer: customer.name,
        salesRep: salesRep.name,
        quantity: 1,
        deductionAmount: 200,
        items: [{ sourceOrderLineId: lineId, goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, unitPrice: 200, quantity: 1, amount: 200 }]
      }];
      const saved = await window.desktopAPI.saveAppState(fixture, { action: "test-fixture-import", baseRevision: Number(fixture.__revision) });
      const savedOrder = (await window.desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: 'TODAY-ORDER' })).row;
      const mutate = async (action, payload) => {
        const current = await window.desktopAPI.getAppState();
        return window.desktopAPI.mutateDatabase({
          action,
          payload,
          meta: { baseRevision: Number(current.__revision || 0) }
        });
      };
      const bankResult = await mutate("desktop-finance-account-save", {
        name: "日报测试银行",
        accountType: "bank",
        bankName: "Test Bank",
        accountNumber: "1234567890",
        currency: "NGN",
        openingDate: "2026-07-01",
        openingBalance: 100000
      });
      const suffix = Date.now();
      const financeRoleResult = await mutate("desktop-role-save", {
        name: `日报资金角色 ${suffix}`,
        code: `today_report_finance_${suffix}`,
        scope: "全部",
        dataScopeSalesReps: [],
        dataScopeFinanceAccounts: [bankResult.result.account.id],
        permissions: ["reportStats", "financeExport"]
      });
      const financeUsername = `today_report_finance_${suffix}`;
      const financePassword = "today-report-finance-123";
      await mutate("desktop-user-save", {
        nickname: "日报资金用户",
        username: financeUsername,
        password: financePassword,
        roleId: financeRoleResult.result.id,
        status: "启用"
      });
      const roleResult = await mutate("desktop-role-save", {
        name: `日报受限角色 ${suffix}`,
        code: `today_report_limited_${suffix}`,
        scope: "全部",
        dataScopeSalesReps: [],
        dataScopeFinanceAccounts: [],
        permissions: ["reportStats"]
      });
      const username = `today_report_limited_${suffix}`;
      const password = "today-report-test-123";
      await mutate("desktop-user-save", {
        nickname: "日报受限用户",
        username,
        password,
        roleId: roleResult.result.id,
        status: "启用"
      });
      const exportResult = await window.desktopAPI.exportTodayReport({ date, mode: "combined", baseRevision: saved.revision });
      const splitResult = await window.desktopAPI.exportTodayReport({ date, mode: "split", baseRevision: saved.revision });
      await window.desktopAPI.logout();
      await window.desktopAPI.login({ username: financeUsername, password: financePassword });
      const maskedExportResult = await window.desktopAPI.exportTodayReport({ date, mode: "combined" });
      await window.desktopAPI.logout();
      await window.desktopAPI.login({ username, password });
      const limitedExportResult = await window.desktopAPI.exportTodayReport({ date, mode: "combined" });
      return {
        exportResult,
        splitResult,
        maskedExportResult,
        limitedExportResult,
        paymentRecords: savedOrder?.paymentRecords || [],
        order: savedOrder || null,
        goods,
        goodsCategories: fixture.goodsCategories
      };
    }, await completeFixtureState(app, page, userData, '.test-user-data-today-report-'));
    assert(result.exportResult?.path === outputPath && fs.existsSync(outputPath), "Combined today report should be written to the selected .xlsx path.", result);
    const workbook = XLSX.readFile(outputPath);
    const expectedSheets = ["今日汇总", "订单与收款", "今日退货", "商品销售", "商品规格明细", "商品库存", "客户购买", "账户余额", "收入明细", "支出明细", "转账明细", "余额对账", "账户流水汇总"];
    assert(JSON.stringify(workbook.SheetNames) === JSON.stringify(expectedSheets), "Combined today report should contain business and finance worksheets.", workbook.SheetNames);
    const overview = readReportDashboard(XLSX, workbook.Sheets['今日汇总']);
    const metrics = Object.fromEntries(overview.map((row) => [row["指标"], row["数值"]]));
    assert(metrics["今日有效订单数"] === 2 && metrics["今日销售数量"] === 3, "Overview should count today's financial-effective orders and sold units without including historical orders paid today.", metrics);
    assert(metrics["今日销售额"] === 600 && metrics["今日应收额"] === 600 && metrics["今日新增欠款"] === 100, "Overview should use today's financial-effective order values.", { metrics, paymentRecords: result.paymentRecords, order: result.order });
    assert(metrics["今日现金实收"] === 500 && metrics["佣金余额抵扣"] === 100 && metrics["今日总收款"] === 600, "Overview should include today's receipts for new and historical orders without double counting.", metrics);
    assert(metrics["今日退货数量"] === 1 && metrics["今日退货金额"] === 200, "Overview should include today's return totals.", metrics);

    const orderRows = XLSX.utils.sheet_to_json(workbook.Sheets["订单与收款"], { range: 3, raw: true, defval: "" });
    assert(orderRows.length === 3, "Orders and payments should merge to one row for each order in the daily event union.", orderRows);
    const firstOrder = orderRows.find((row) => row["订单号"] === "TODAY-ORDER");
    const historyOrder = orderRows.find((row) => row["订单号"] === "HISTORY-ORDER");
    assert(firstOrder?.["今日收款次数"] === 2 && firstOrder?.["今日收款合计"] === 300 && firstOrder?.["今日收款方式"].includes("现金") && firstOrder?.["今日收款方式"].includes("佣金抵扣"), "Multiple collections for one order should be summarized in one row.", firstOrder);
    assert(historyOrder?.["今日事件"] === "历史订单今日收款" && historyOrder?.["今日收款合计"] === 100, "Historical orders paid today should remain visible in the merged worksheet.", historyOrder);

    const productRows = XLSX.utils.sheet_to_json(workbook.Sheets["商品销售"], { range: 3, raw: true, defval: "" });
    const expectedGoodsName = result.order.items[0].itemName;
    assert(expectedGoodsName === result.goods.name, "The historical name fixture must preserve the saved leaf name.", result.order.items);
    assert(productRows.length === 1 && productRows[0]["商品完整名称"] === expectedGoodsName, "Product worksheet must preserve the stored business name and aggregate matching SKU rows.", { productRows, expectedGoodsName });
    const inventoryName = fullGoodsDisplayName({ goodsCategories: result.goodsCategories }, result.goods);
    const inventoryRows = XLSX.utils.sheet_to_json(workbook.Sheets['商品库存'], { range: 3, raw: true, defval: '' });
    assert(inventoryRows.some(row=>row['商品完整名称']===inventoryName), "Current inventory must still use the current catalogue name.", inventoryRows);
    assert(productRows[0]["销售数量"] === 3 && productRows[0]["销售金额"] === 600 && productRows[0]["今日实收"] === 600 && productRows[0]["退货数量"] === 1, "Product worksheet should aggregate sales, allocated receipts, and returns by product, snapshot name, size, and color.", productRows[0]);
    const returnRows = XLSX.utils.sheet_to_json(workbook.Sheets["今日退货"], { range: 3, raw: true, defval: "" });
    assert(returnRows[0]["商品完整名称"] === expectedGoodsName && returnRows[0]["退货数量"] === 1
      && returnRows[0]["商品退货金额"] === 200 && returnRows[0]["进入退货账户"] === 200 && returnRows[0]["退款方式"] === "进入退货账户",
      "Return worksheet should preserve the legacy credit balance and distinguish it from receivable reduction or cash refund.", returnRows[0]);
    const customerRows = XLSX.utils.sheet_to_json(workbook.Sheets["客户购买"], { range: 3, raw: true, defval: "" });
    assert(customerRows[0]["排名"] === 1 && customerRows[0]["销售额"] === 600, "Customer purchase rows should rank by today's sales amount descending.", customerRows);

    assert(result.exportResult?.financeIncluded === true && result.exportResult?.fullAccount === true, "Administrator combined export should include finance sheets with full-account authority.", result.exportResult);
    assert(Array.isArray(result.splitResult?.paths) && result.splitResult.paths.length === 2 && result.splitResult.paths.every((filePath) => fs.existsSync(filePath)), "Split mode should create one business workbook and one finance workbook in the selected directory.", result.splitResult);
    const splitBusiness = XLSX.readFile(result.splitResult.businessPath);
    const splitFinance = XLSX.readFile(result.splitResult.financePath);
    assert(JSON.stringify(splitBusiness.SheetNames) === JSON.stringify(expectedSheets.slice(0, 7)), "Split business workbook should contain only business worksheets.", splitBusiness.SheetNames);
    assert(JSON.stringify(splitFinance.SheetNames) === JSON.stringify(expectedSheets.slice(7)), "Split finance workbook should contain only finance worksheets.", splitFinance.SheetNames);
    const adminAccounts = XLSX.utils.sheet_to_json(workbook.Sheets["账户余额"], { range: 3, raw: true, defval: "" });
    assert(adminAccounts.some((row) => row["账号"] === "1234567890"), "Administrator daily finance export should include the complete bank account number.", adminAccounts);
    assert(result.maskedExportResult?.path === maskedOutputPath && result.maskedExportResult?.financeIncluded === true && result.maskedExportResult?.fullAccount === false, "A finance-export role without account management should receive finance sheets with masked accounts.", result.maskedExportResult);
    const maskedWorkbook = XLSX.readFile(maskedOutputPath);
    const maskedAccounts = XLSX.utils.sheet_to_json(maskedWorkbook.Sheets["账户余额"], { range: 3, raw: true, defval: "" });
    assert(maskedAccounts.some((row) => row["账号"] === "****7890") && maskedAccounts.every((row) => row["账号"] !== "1234567890"), "Ordinary finance export must mask bank account numbers.", maskedAccounts);
    assert(result.limitedExportResult?.mode === "business-only" && result.limitedExportResult?.financeOmitted === true && result.limitedExportResult?.financeIncluded === false, "A role without financeExport must receive only the business workbook even if combined mode is requested.", result.limitedExportResult);
    assert(result.limitedExportResult?.path === limitedOutputPath && fs.existsSync(limitedOutputPath), "Restricted business-only workbook should be written to its selected path.", result.limitedExportResult);
    const limitedWorkbook = XLSX.readFile(limitedOutputPath);
    assert(JSON.stringify(limitedWorkbook.SheetNames) === JSON.stringify(expectedSheets.slice(0, 7)), "Restricted workbook must not contain finance worksheets.", limitedWorkbook.SheetNames);

    const styledWorkbook = new ExcelJS.Workbook();
    await styledWorkbook.xlsx.readFile(outputPath);
    const styledOverview = styledWorkbook.getWorksheet("今日汇总");
    const styledOrders = styledWorkbook.getWorksheet("订单与收款");
    assert(styledOverview.getCell("A1").font?.bold === true && styledOverview.getCell("A1").font?.size >= 16, "Report title should use an emphasized font style.", styledOverview.getCell("A1").font);
    assert(Boolean(styledOrders.getCell("A4").fill?.fgColor?.argb) && styledOrders.views?.[0]?.state === "frozen", "Data worksheets should use styled headers and frozen rows.", { fill: styledOrders.getCell("A4").fill, views: styledOrders.views });
    successArgs = ["TODAY_REPORT_TEST_PASS"];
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
