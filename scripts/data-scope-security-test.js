const assert = require("assert");
const path = require("path");
const fs = require("node:fs");
const os = require("node:os");
const { uniqueTestDir, removeDir, withTimeout } = require("./test-paths");

function requireFromVendor(name) {
  try {
    return require(name);
  } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = path.resolve(__dirname, "..");
const testUserData = uniqueTestDir("test-user-data-data-scope");
const testChromeUserData = uniqueTestDir("test-user-data-data-scope-chrome");
const evidenceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-data-scope-ui-"));

function clean() {
  for (const target of [testUserData, testChromeUserData]) {
    removeDir(target);
  }
}

async function login(page, username, password) {
  await page.locator("#loginUsername").fill(username);
  await page.locator("#loginPassword").fill(password);
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function mutate(page, action, payload) {
  return page.evaluate(async ({ action, payload }) => {
    const state = await window.desktopAPI.getAppState();
    return window.desktopAPI.mutateDatabase({
      action,
      payload,
      meta: { baseRevision: Number(state.__revision || 0) }
    });
  }, { action, payload });
}

(async () => {
  clean();
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_USER_DATA: testUserData,
      BUSINESS_MANAGER_DISABLE_GPU: "1",
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
    }
  });
  let primaryError = null;
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.waitForLoadState("domcontentloaded");
    await login(page, "admin", "admin123");

    const fixture = await page.evaluate(async () => {
      const [representatives, customers, goods] = await Promise.all([
        window.desktopAPI.queryDatabaseList({ module: "salesRepManage", page: 1, pageSize: 100 }),
        window.desktopAPI.queryDatabaseList({ module: "customerManage", page: 1, pageSize: 100 }),
        window.desktopAPI.queryDatabaseList({ module: "goodsManage", page: 1, pageSize: 100 })
      ]);
      const representative = representatives.rows?.[0];
      const customer = customers.rows?.find(row => row.salesRep === representative?.name);
      return {
        repA: representative?.name || "",
        customerA: customer?.name || "",
        goodsId: goods.rows?.find((row) => Number(row.stock || 0) >= 2)?.id || 0
      };
    });
    assert(fixture.repA && fixture.customerA && fixture.goodsId, "Data-scope fixture requires a representative, customer and stocked product.");

    const suffix = Date.now();
    const repB = `Scope Rep B ${suffix}`;
    const customerB = `Scope Customer B ${suffix}`;
    await mutate(page, "desktop-sales-rep-save", { name: repB, phone: "", commissionRate: 0, mobileEnabled: true });
    await mutate(page, "desktop-customer-save", { name: customerB, phone: "", address: "", salesRep: repB, mobileEnabled: true });
    const privateCustomerName = "Scope Empty Private " + suffix;
    const allowedCustomerName = "Scope Empty Allowed " + suffix;
    const privateCustomer = await mutate(page, "desktop-customer-save", {
      name: privateCustomerName, salesRep: repB, phone: "", address: ""
    });
    const allowedCustomer = await mutate(page, "desktop-customer-save", {
      name: allowedCustomerName, salesRep: fixture.repA, phone: "", address: ""
    });
    const privateCustomerId = Number(privateCustomer?.result?.id);
    const allowedCustomerId = Number(allowedCustomer?.result?.id);
    assert(privateCustomerId > 0 && allowedCustomerId > 0, "Customer scope checks require two unused customer identities.");

    const orderA = await mutate(page, "desktop-order-create", {
      customer: fixture.customerA,
      salesRep: fixture.repA,
      items: [{ goodsId: fixture.goodsId, quantity: 1 }]
    });
    const orderB = await mutate(page, "desktop-order-create", {
      customer: customerB,
      salesRep: repB,
      items: [{ goodsId: fixture.goodsId, quantity: 1 }]
    });
    const orderANo = orderA?.result?.orderNo;
    const orderBNo = orderB?.result?.orderNo;
    const orderBId = orderB?.result?.order?.id;
    const orderAAmount = Number(orderA?.result?.order?.payableAmount || 0);
    const orderBAmount = Number(orderB?.result?.order?.payableAmount || 0);
    const period = String(orderA?.result?.order?.date || "").slice(0, 7);
    assert(orderANo && orderBNo && orderBId, "Could not create scoped order fixtures.");
    await mutate(page, "order-payment", { orderNo: orderANo, cashAmount: orderAAmount, method: "转账" });
    await mutate(page, "order-payment", { orderNo: orderBNo, cashAmount: orderBAmount, method: "转账" });

    const role = await mutate(page, "desktop-role-save", {
      name: `Scope Role ${suffix}`,
      code: `scope_role_${suffix}`,
      scope: "指定销售代表",
      dataScopeSalesReps: [fixture.repA],
      permissions: ["createOrder", "orderMoney", "orderManage", "dailySales", "salesRepStats", "customerManage"]
    });
    assert(role?.result?.id, "Could not create scoped role.");
    await mutate(page, "desktop-user-save", {
      nickname: "Scope Operator",
      username: `scope_operator_${suffix}`,
      password: "scope-test-123",
      roleId: role.result.id,
      status: "启用"
    });
    const viewOnlyRole = await mutate(page, "desktop-role-save", {
      name: `Order View Role ${suffix}`,
      code: `order_view_role_${suffix}`,
      scope: "全部",
      permissions: ["orderManage"]
    });
    assert(viewOnlyRole?.result?.id, "Could not create order-view-only role.");
    await mutate(page, "desktop-user-save", {
      nickname: "Order View Operator",
      username: `order_view_operator_${suffix}`,
      password: "order-view-test-123",
      roleId: viewOnlyRole.result.id,
      status: "启用"
    });
    const collectionOnlyRole = await mutate(page, "desktop-role-save", {
      name: `Collection Only Role ${suffix}`,
      code: `collection_only_role_${suffix}`,
      scope: "全部",
      permissions: ["orderMoney"]
    });
    assert(collectionOnlyRole?.result?.id, "Could not create collection-only role.");
    await mutate(page, "desktop-user-save", {
      nickname: "Collection Only Operator",
      username: `collection_only_operator_${suffix}`,
      password: "collection-only-test-123",
      roleId: collectionOnlyRole.result.id,
      status: "启用"
    });

    await page.evaluate(() => window.desktopAPI.logout());
    await page.reload();
    await login(page, `scope_operator_${suffix}`, "scope-test-123");

    const probe = await page.evaluate(async ({ orderBNo, orderBId, period }) => {
      const state = await window.desktopAPI.getAppState();
      const list = await window.desktopAPI.queryDatabaseList({ module: "orderManage", page: 1, pageSize: 100, filters: {} });
      const detailResult = await window.desktopAPI.queryDatabaseDetail({ module: "orderManage", rowId: orderBId });
      const daily = await window.desktopAPI.queryDatabaseStats({ module: "dailySales", page: 1, pageSize: 100, filters: { month: period } });
      const reps = await window.desktopAPI.queryDatabaseStats({ module: "salesRepStats", page: 1, pageSize: 100, filters: { period } });
      let deletion = { rejected: false, code: "" };
      try {
        await window.desktopAPI.mutateDatabase({
          action: "desktop-order-delete",
          payload: { orderNo: orderBNo, reason: "scope attack probe" },
          meta: { baseRevision: Number(state.__revision || 0) }
        });
      } catch (error) {
        deletion = { rejected: true, code: error?.code || "", message: String(error?.message || error) };
      }
      return {
        stateOrders: (state.orders || []).map((row) => ({ no: row.orderNo, rep: row.salesRep })),
        listOrders: (list.rows || []).map((row) => ({ no: row.orderNo, rep: row.salesRep })),
        detail: detailResult?.row || null,
        daily,
        reps,
        deletion
      };
    }, { orderBNo, orderBId, period });

    assert(probe.stateOrders.some((row) => row.no === orderANo), "Scoped state should include the allowed representative order.");
    assert(!probe.stateOrders.some((row) => row.no === orderBNo), "Scoped state leaked an out-of-scope order.");
    assert(probe.listOrders.some((row) => row.no === orderANo), "Scoped list should include the allowed representative order.");
    assert(!probe.listOrders.some((row) => row.no === orderBNo), "Scoped database list leaked an out-of-scope order.");
    assert.equal(probe.detail, null, "Scoped detail query leaked an out-of-scope order.");
    const customerRenameRejection = await page.evaluate(async ({ id, salesRep, name }) => {
      const latest = await window.desktopAPI.getAppState();
      try {
        await window.desktopAPI.mutateDatabase({ action: "desktop-customer-save",
          payload: { id, salesRep, name, phone: "scope bypass sentinel" },
          meta: { baseRevision: Number(latest.__revision || 0) } });
        return { rejected: false, code: "", message: "" };
      } catch (error) {
        return { rejected: true, code: String(error?.code || ""), message: String(error?.message || error).split(/\r?\n/)[0] };
      }
    }, { id: privateCustomerId, salesRep: fixture.repA, name: "Scope Private Renamed " + suffix });
    assert(customerRenameRejection.rejected, "An out-of-scope immutable customer id must not be renamed into the allowed scope.");
    const expectedScopeMessage = "该记录不在你被分配的销售代表数据范围内。";
    assert(customerRenameRejection.code
      ? customerRenameRejection.code === "DATA_SCOPE_FORBIDDEN"
      : ["DATA_SCOPE_FORBIDDEN: " + expectedScopeMessage,
        "Error invoking remote method 'db:mutate': Error: DATA_SCOPE_FORBIDDEN: " + expectedScopeMessage].includes(customerRenameRejection.message),
    "Customer rename returned the wrong rejection: " + JSON.stringify(customerRenameRejection));
    const renamedCustomerName = "Scope Allowed Renamed " + suffix;
    const renamed = await mutate(page, "desktop-customer-save", {
      id: allowedCustomerId, name: renamedCustomerName, salesRep: fixture.repA, phone: "", address: ""
    });
    assert.equal(Number(renamed?.result?.id), allowedCustomerId, "An in-scope rename must retain the same customer id.");
    const createdCustomerName = "Scope Allowed Created " + suffix;
    const created = await mutate(page, "desktop-customer-save", {
      name: createdCustomerName, salesRep: fixture.repA, phone: "", address: ""
    });
    assert(Number(created?.result?.id) > 0, "The scoped operator must still be able to create a new allowed customer.");
    await page.evaluate(() => setActive("customerManage"));
    await page.locator("#tableBody tr").filter({ hasText: renamedCustomerName }).first().waitFor({ timeout: 10000 });
    await page.screenshot({ path: path.join(evidenceDirectory, "customer-scope-after.png") });
    const renderedIdentity = await page.evaluate(() => ({ url: location.href, title: document.title,
      width: innerWidth, height: innerHeight, pageTitle: document.querySelector("#pageTitle")?.textContent || "" }));
    assert.equal(Number(probe.daily?.summary?.orderAmount || 0), orderAAmount, `Scoped daily-sales summary included out-of-scope revenue: ${JSON.stringify({ period, orderAAmount, daily: probe.daily })}`);
    assert((probe.reps?.rows || []).every((row) => row.name === fixture.repA), "Scoped sales-representative statistics leaked another representative.");
    assert.equal(probe.deletion.rejected, true, "Out-of-scope order deletion should be rejected.");
    assert(/DATA_SCOPE_FORBIDDEN|outside your assigned/i.test(`${probe.deletion.code} ${probe.deletion.message}`), "Out-of-scope deletion returned the wrong error.");

    await page.evaluate(() => window.desktopAPI.logout());
    await page.reload();
    await login(page, `order_view_operator_${suffix}`, "order-view-test-123");
    await page.evaluate(() => setActive("orderManage"));
    await page.locator("#pageTitle", { hasText: "销售订单明细" }).waitFor({ timeout: 10000 });
    const viewOnlyRow = page.locator("#tableBody tr").filter({ hasText: orderANo }).first();
    await viewOnlyRow.waitFor({ timeout: 10000 });
    const viewOnlyActions = await viewOnlyRow.locator(".row-actions button").allTextContents();
    assert(viewOnlyActions.includes("明细") && viewOnlyActions.includes("打印"), `View-only sales detail should keep read actions: ${JSON.stringify(viewOnlyActions)}`);
    assert(!viewOnlyActions.includes("删除"), `View-only sales detail must not expose delete: ${JSON.stringify(viewOnlyActions)}`);
    const forbiddenDelete = await page.evaluate(async (orderNo) => {
      const state = await window.desktopAPI.getAppState();
      try {
        await window.desktopAPI.mutateDatabase({
          action: "desktop-order-delete",
          payload: { orderNo, reason: "permission bypass probe" },
          meta: { baseRevision: Number(state.__revision || 0) }
        });
        return { rejected: false, code: "", message: "" };
      } catch (error) {
        return { rejected: true, code: error?.code || "", message: String(error?.message || error) };
      }
    }, orderANo);
    assert(forbiddenDelete.rejected, "Order-view-only users must not delete through direct IPC.");
    assert(/FORBIDDEN|permission/i.test(`${forbiddenDelete.code} ${forbiddenDelete.message}`), `View-only deletion returned the wrong error: ${JSON.stringify(forbiddenDelete)}`);

    await page.evaluate(() => window.desktopAPI.logout());
    await page.reload();
    await login(page, `collection_only_operator_${suffix}`, "collection-only-test-123");
    const collectionOnlyModules = await page.evaluate(() => allowedModules().map((item) => item.id));
    assert(collectionOnlyModules.includes("orderMoney"), "Collection-only role should retain the order collection page.");
    assert(!collectionOnlyModules.includes("orderManage") && !collectionOnlyModules.includes("orderTrash"), `Collection-only role must not gain sales detail or trash access: ${JSON.stringify(collectionOnlyModules)}`);

    await page.evaluate(() => window.desktopAPI.logout());
    await page.reload();
    await login(page, "admin", "admin123");
    const unchangedPrivateCustomer = await page.evaluate(id =>
      window.desktopAPI.queryDatabaseDetail({ module: "customerManage", rowId: id }), privateCustomerId);
    assert.equal(unchangedPrivateCustomer?.row?.name, privateCustomerName, "Rejected rename must not change the original private customer name.");
    assert.equal(unchangedPrivateCustomer?.row?.salesRep, repB, "Rejected rename must not reassign the private customer.");
    assert.equal(unchangedPrivateCustomer?.row?.phone || "", "", "Rejected rename must not save any other private-customer field.");
    await mutate(page, "desktop-customer-save", { id: orderB.result.order.customerId, name: customerB, salesRep: fixture.repA });
    const returnScopeRole = await mutate(page, "desktop-role-save", {
      name: `Return Scope Role ${suffix}`, code: `return_scope_role_${suffix}`, scope: "指定销售代表",
      dataScopeSalesReps: [fixture.repA], permissions: ["returnService", "customerManage"]
    });
    await mutate(page, "desktop-user-save", { nickname: "Return Scope Operator", username: `return_scope_operator_${suffix}`,
      password: "return-scope-test-123", roleId: returnScopeRole.result.id, status: "启用" });
    await page.evaluate(() => window.desktopAPI.logout()); await page.reload();
    await login(page, `return_scope_operator_${suffix}`, "return-scope-test-123");
    const crossOrderReturn = await page.evaluate(async ({ orderNo, customerName, salesRep, line }) => {
      try {
        await window.desktopAPI.mutateDatabase({ action: "desktop-return-save", payload: {
          sourceOrderNo: orderNo, customer: customerName, salesRep,
          items: [{ goodsId: line.goodsId, sourceOrderLineId: line.lineId, size: line.size, color: line.color, quantity: 1, unitPrice: line.unitPrice }]
        }, meta: { baseRevision: Number((await window.desktopAPI.getAppState()).__revision || 0) } });
        return { rejected: false };
      } catch (error) { return { rejected: true, code: error?.code || "", message: String(error?.message || error) }; }
    }, { orderNo: orderBNo, customerName: customerB, salesRep: fixture.repA, line: orderB.result.order.items[0] });
    assert.equal(crossOrderReturn.rejected, true, "A customer reassigned to A cannot authorize a return against their historical B order.");
    assert(/DATA_SCOPE_FORBIDDEN|销售范围|授权范围/.test(`${crossOrderReturn.code} ${crossOrderReturn.message}`), JSON.stringify(crossOrderReturn));
    await page.evaluate(() => window.desktopAPI.logout()); await page.reload(); await login(page, "admin", "admin123");
    const untouchedReturnList = await page.evaluate(orderNo => window.desktopAPI.queryDatabaseList({ module: "returnService", filters: { exactSourceOrderNo: orderNo }, page: 1, pageSize: 20 }), orderBNo);
    assert(!(untouchedReturnList.rows || []).some(row => row.sourceOrderNo === orderBNo), "Rejected out-of-scope return leaves no return row.");
    fs.writeFileSync(path.join(evidenceDirectory, "report.json"), JSON.stringify({
      browser: "Project Playwright / Electron", fallbackReason: "Browser plugin not available",
      renderedIdentity, customerRenameRejection, privateCustomerId, allowedCustomerId,
      renamedCustomerName, createdCustomerName, privateCustomerUnchanged: true,
      crossOrderReturn, crossOrderReturnAtomic: !(untouchedReturnList.rows || []).some(row => row.sourceOrderNo === orderBNo)
    }, null, 2) + "\n");
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try { await withTimeout(app.close(), 10000); }
    catch (error) {
      if (primaryError) primaryError.cleanupError = error;
      else throw error;
    }
    if (!primaryError) clean();
  }
})().then(() => {
  console.log(JSON.stringify({ evidenceDirectory }));
  console.log("DATA_SCOPE_SECURITY_TEST_PASS");
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
