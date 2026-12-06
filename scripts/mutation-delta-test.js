const resourceDiagnostics = {};
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");
const { completeFixtureState } = require('./fixtures/complete-ui-fixture.cjs');

function requireFromVendor(name) {
  try { return require(name); } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const testUserData = uniqueTestDir("test-user-data-mutation-delta");
const testChromeData = uniqueTestDir("test-user-data-mutation-delta-chrome");
removeDir(testUserData);
removeDir(testChromeData);

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

(async () => {
  let app;  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeData}`, cwd],
      cwd,
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
    });
  
    const page = await app.firstWindow();
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
    const result = await page.evaluate(async (fixture) => {
      const goods = fixture.goods[0];
      const customer = { id: 101, name: "Delta Customer", phone: "", address: "", salesRep: "", returnBalance: 0, commissionBalance: 0, status: "启用" };
      fixture.customers = [customer];
      fixture.orders = [
        { id: 101, orderNo: "DELTA-RESTORE", customer: customer.name, salesRep: "", date: "2026-07-28", items: [], amount: 0, payableAmount: 0, paidAmount: 0, arrearsAmount: 0, status: "待付款", paymentRecords: [], stockDeducted: false },
        {
          id: 102, orderNo: "DELTA-SOURCE", customer: customer.name, salesRep: "", date: "2026-07-28",
          amount: goods.price * 4, payableAmount: goods.price * 4, paidAmount: goods.price * 4, arrearsAmount: 0,
          status: "已结清", collectionProcessed: true, stockDeducted: false,
          paymentRecords: [{ time: "2026-07-28 10:00:00", amount: goods.price * 4, cashAmount: goods.price * 4, recordedAction: true }],
          items: [
            { lineId: "DELTA-SOURCE:1", goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 2, unitPrice: goods.price, amount: goods.price * 2 },
            { lineId: "DELTA-SOURCE:2", goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 2, unitPrice: goods.price, amount: goods.price * 2 }
          ]
        }
      ];
      fixture.returns = [{
        id: 101, returnNo: "DELTA-RETURN", sourceOrderNo: "DELTA-SOURCE", customer: customer.name, salesRep: "", date: "2026-07-28",
        associationPending: true, deductionAmount: goods.price,
        items: [{ goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 1, unitPrice: goods.price, amount: goods.price, associationStatus: "pending-confirmation" }]
      }];
      await window.desktopAPI.saveAppState(fixture, { action: "test-fixture-import", baseRevision: Number(fixture.__revision) });
      state.data = await window.desktopAPI.getAppState();
      normalizeData();

      await mutateDesktopOrderDelete({ orderNo: "DELTA-RESTORE", reason: "增量测试删除" });
      const restore = await mutateDesktopOrderRestore({ orderNo: "DELTA-RESTORE", reason: "增量测试恢复" });
      const authoritativeAfterRestore = await window.desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: 'DELTA-RESTORE' });

      const association = await mutateDesktopReturnAssociationConfirm({
        returnId: 101,
        items: [{ itemIndex: 0, sourceOrderLineId: "DELTA-SOURCE:1" }]
      });
      const authoritativeAfterAssociation = await window.desktopAPI.queryDatabaseDetail({ module: 'returns', businessNo: 'DELTA-RETURN' });
      const authoritativeSession = await window.desktopAPI.getSession();
      return {
        restore,
        association,
        rendererRestored: state.data.orders.some((row) => row.orderNo === "DELTA-RESTORE" && !row.deletedAt),
        authoritativeRestored: authoritativeAfterRestore.row?.orderNo === 'DELTA-RESTORE' && !authoritativeAfterRestore.row.deletedAt,
        rendererAssociationPending: state.data.returns.find((row) => row.returnNo === "DELTA-RETURN")?.associationPending,
        authoritativeAssociationPending: authoritativeAfterAssociation.row?.associationPending,
        rendererRevision: state.data.__revision,
        authoritativeRevision: authoritativeSession.revision
      };
    }, await completeFixtureState(app, page, testUserData, '.test-user-data-mutation-delta-'));
    assert(result.restore?.delta?.orders?.upsert?.some((row) => row.orderNo === "DELTA-RESTORE"), "Order restore response must upsert the restored order.", result);
    assert(result.rendererRestored && result.authoritativeRestored, "Renderer and authoritative state must both contain the restored order.", result);
    assert(result.association?.delta?.returns?.upsert?.some((row) => row.returnNo === "DELTA-RETURN" && !row.associationPending), "Association confirmation response must upsert the confirmed return.", result);
    assert(result.rendererAssociationPending === false && result.authoritativeAssociationPending === false, "Renderer and authoritative state must agree after association confirmation.", result);
    assert(result.rendererRevision === result.authoritativeRevision, "Renderer and authoritative revisions must match.", result);
    successArgs = ["MUTATION_DELTA_TEST_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeData); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
