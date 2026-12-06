const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");

const seed = require("../src/shared/seed-data");
const { createMobileServer } = require("../src/mobile-server");
const { applyMobileDefaults, customersForActor, ordersForActor, returnsForActor, hashPassword } = require("../src/shared/mobile-order");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

const unhandledRejections = [];
process.on("unhandledRejection", (error) => {
  unhandledRejections.push(error?.message || String(error));
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const testBindings = new Map();
function request(port, method, path, body = null, token = "", extraHeaders = {}) {
  return new Promise((resolve) => {
    const binding = testBindings.get(port) || {};
    const content = body && typeof body === "object" ? { ...binding, clientVersion: 4, ...body } : body;
    const payload = content ? JSON.stringify(content) : "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path,
      method,
      rejectUnauthorized: false,
      timeout: 3000,
      headers: {
        ...(payload ? {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...require("../src/shared/mobile-identity").identityHeaders(binding),
        ...extraHeaders
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch (_error) {
          parsed = null;
        }
        finish({
          status: res.statusCode,
          headers: res.headers,
          body: parsed,
          text,
          error: ""
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => {
      finish({
        status: 0,
        headers: {},
        body: null,
        text: "",
        error: error.message
      });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  const data = clone(seed);
  const securityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-mobile-security-test-"));
  data.settings ||= {};
  data.settings.initialAdminSetupRequired = false;
  const companyName = "QUEEN HAIR BEAUTY";
  const companyConfig = (data.configs || []).find((item) => item.code === "company_name");
  if (companyConfig) companyConfig.value = companyName;
  else {
    data.configs ||= [];
    data.configs.push({ id: 999, name: "Company Name", code: "company_name", value: companyName, type: "company", isSystem: true });
  }
  const financeMobileCustomer = "Mobile Finance Gate Customer";
  const financeMobileSalesRep = "Mobile Finance Gate Rep";
  const financeMobileItem = (quantity, amount) => ({
    goodsId: 9001,
    itemName: "Mobile Finance Gate Goods",
    size: "2",
    color: "NATURE",
    unitPrice: amount / quantity,
    quantity,
    amount
  });
  data.customers ||= [];
  data.salesReps ||= [];
  data.goodsCategories ||= [];
  data.goods ||= [];
  data.orders ||= [];
  data.returns ||= [];
  data.customers.push({ id: 9001, name: financeMobileCustomer, phone: "", address: "", salesRep: financeMobileSalesRep, returnBalance: 0, commissionBalance: 0 });
  data.salesReps.push({ id: 9001, name: financeMobileSalesRep, phone: "", commissionRate: 0.1 });
  data.goodsCategories.push({ id: 9001, parentId: 0, name: "Mobile Finance Gate Category", code: "MFG", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" });
  data.goods.push({ id: 9001, categoryId: 9001, name: "Mobile Finance Gate Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 50, warn: 1, status: "启用" });
  data.orders.push(
    {
      id: 9001,
      orderNo: "MFG-PENDING",
      date: "2026-05-01 10:00:00",
      customer: financeMobileCustomer,
      salesRep: financeMobileSalesRep,
      quantity: 3,
      orderAmount: 300,
      payableAmount: 300,
      paidAmount: 0,
      arrearsAmount: 300,
      status: "待付款",
      stockDeducted: true,
      items: [financeMobileItem(3, 300)]
    },
    {
      id: 9002,
      orderNo: "MFG-ACTIVE",
      date: "2026-05-02 10:00:00",
      customer: financeMobileCustomer,
      salesRep: financeMobileSalesRep,
      quantity: 2,
      orderAmount: 200,
      payableAmount: 200,
      paidAmount: 50,
      arrearsAmount: 150,
      status: "待付款",
      stockDeducted: true,
      items: [financeMobileItem(2, 200)],
      paymentRecords: [{ time: "2026-06-15 09:00:00", amount: 50, cashAmount: 50, returnDeduction: 0, commissionDeduction: 0, source: "订单收款", method: "现金", remaining: 150 }]
    },
    {
      id: 9003,
      orderNo: "MFG-LEGACY-PAID",
      date: "2026-06-05 10:00:00",
      customer: financeMobileCustomer,
      salesRep: financeMobileSalesRep,
      quantity: 1,
      orderAmount: 100,
      payableAmount: 100,
      paidAmount: 40,
      arrearsAmount: 60,
      status: "待付款",
      stockDeducted: true,
      items: [financeMobileItem(1, 100)]
    },
    {
      id: 9004,
      orderNo: "MFG-LEGACY-UNPAID",
      date: "2026-06-06 10:00:00",
      customer: financeMobileCustomer,
      salesRep: financeMobileSalesRep,
      quantity: 1,
      orderAmount: 80,
      payableAmount: 80,
      paidAmount: 0,
      arrearsAmount: 80,
      status: "待付款",
      stockDeducted: true,
      items: [financeMobileItem(1, 80)]
    },
    {
      id: 9005,
      orderNo: "MFG-ZERO-PROCESSED",
      date: "2026-05-03 10:00:00",
      customer: financeMobileCustomer,
      salesRep: financeMobileSalesRep,
      quantity: 1,
      orderAmount: 120,
      payableAmount: 120,
      paidAmount: 0,
      arrearsAmount: 120,
      status: "待付款",
      stockDeducted: true,
      collectionProcessed: true,
      collectionProcessedAt: "2026-06-20 14:30:00",
      items: [financeMobileItem(1, 120)],
      paymentRecords: [{ time: "2026-06-20 14:30:00", amount: 0, cashAmount: 0, returnDeduction: 0, commissionDeduction: 0, source: "订单收款", method: "现金", remaining: 120 }]
    }
  );
  data.returns.push({
    id: 9001,
    returnNo: "MFG-RETURN",
    date: "2026-06-21 11:00:00",
    customer: financeMobileCustomer,
    salesRep: financeMobileSalesRep,
    sourceOrderNo: "MFG-ACTIVE",
    deductionAmount: 30,
    quantity: 1,
    items: [financeMobileItem(1, 30)]
  });
  const scopedMobileUsername = "mobile-scope-user";
  const deniedMobileUsername = "mobile-empty-scope-user";
  const scopedMobilePassword = "scope-pass-123";
  data.roles ||= [];
  data.users ||= [];
  data.roles.push(
    {
      id: 9101,
      name: "Mobile Scoped Role",
      code: "mobile_scoped_role",
      scope: "全部",
      dataScopeSalesReps: [financeMobileSalesRep],
      permissions: ["mobileOrder", "createOrder", "orderManage", "customerManage"]
    },
    {
      id: 9102,
      name: "Mobile Empty Scope Role",
      code: "mobile_empty_scope_role",
      scope: "全部",
      dataScopeSalesReps: [],
      permissions: ["mobileOrder", "createOrder", "orderManage", "customerManage"]
    }
  );
  data.users.push(
    { id: 9101, username: scopedMobileUsername, nickname: "Mobile Scoped User", password: hashPassword(scopedMobilePassword), roleId: 9101, status: "启用" },
    { id: 9102, username: deniedMobileUsername, nickname: "Mobile Empty Scope User", password: hashPassword(scopedMobilePassword), roleId: 9102, status: "启用" }
  );
  const defaultChanged = applyMobileDefaults(data);
  const defaultState = {
    customerDefaultEnabled: data.customers[0]?.mobileEnabled === true && Boolean(data.customers[0]?.mobilePasswordHash),
    salesRepDefaultEnabled: data.salesReps[0]?.mobileEnabled === true && Boolean(data.salesReps[0]?.mobilePasswordHash)
  };
  for (const customer of data.customers) {
    customer.mobileEnabled = true;
    customer.mobilePasswordHash = hashPassword("123456");
  }
  for (const salesRep of data.salesReps) {
    salesRep.mobileEnabled = true;
    salesRep.mobilePasswordHash = hashPassword("123456");
  }

  const events = [];
  const savedReasons = [];
  const databaseQueryCalls = [];
  const databaseDetailCalls = [];
  const disabledFeatureServer = createMobileServer({
    getState: () => data,
    isFeatureEnabled: (feature) => feature !== "mobile",
    securityRoot
  });
  let disabledFeatureError = null;
  try {
    await disabledFeatureServer.start();
  } catch (error) {
    disabledFeatureError = error;
  }
  assert(
    disabledFeatureError?.status === 403 && disabledFeatureError?.localizedKey === "mobileFeatureDisabled",
    "A cloud license without the mobile feature must not start the mobile ordering server."
  );
  assert(disabledFeatureServer.status().featureEnabled === false, "Disabled mobile feature should be visible in server status.");
  const server = createMobileServer({
    getState: () => data,
    queryDatabaseList: async (options) => {
      databaseQueryCalls.push(options);
      if (options.module === "mobileCustomers") {
        const filters = options.filters || {};
        const search = String(filters.search || "").trim().toLowerCase();
        const rows = customersForActor(data, options.actor).filter((customer) => {
          if (!search) return true;
          return [customer.name, customer.phone, customer.address, customer.salesRep].some((value) => String(value || "").toLowerCase().includes(search));
        });
        const page = Number(options.page || 1);
        const pageSize = Number(options.pageSize || 500);
        return {
          rows: rows.slice((page - 1) * pageSize, page * pageSize),
          total: rows.length,
          page,
          pageSize,
          pageCount: Math.max(1, Math.ceil(rows.length / pageSize)),
          summary: {
            total: rows.length,
            arrearsAmount: rows.reduce((sum, customer) => sum + Number(customer.arrearsAmount || 0), 0)
          },
          source: "sqlite",
          engine: "test"
        };
      }
      if (options.module === "mobileCommission") {
        const period = String(options.filters?.period || "").slice(0, 7);
        const paymentCash = (record) => Number(record.cashAmount ?? record.actualAmount ?? record.amount ?? 0);
        const paymentTotal = (record) => Math.max(
          Number(record.amount || 0),
          paymentCash(record) + Number(record.returnDeduction || 0) + Number(record.commissionDeduction || 0)
        );
        const orders = ordersForActor(data, options.actor).filter((order) => order.financialActive);
        const periodOrders = orders.filter((order) => String(order.accountingDate || order.financialDate || order.date || "").slice(0, 7) === period);
        const payments = orders.flatMap((order) => (order.paymentRecords || [])
          .filter((record) => String(record.time || order.accountingDate || order.financialDate || order.date || "").slice(0, 7) === period)
          .map((record) => ({ order, record })));
        const returns = returnsForActor(data, options.actor).filter((row) => String(row.date || "").slice(0, 7) === period);
        const rows = payments.map(({ order, record }) => ({
          time: record.time || order.accountingDate || order.financialDate || order.date,
          orderNo: order.orderNo,
          amount: paymentTotal(record),
          method: record.method || record.source || "unsettled",
          label: "Effective commission"
        }));
        const page = Number(options.page || 1);
        const pageSize = Number(options.pageSize || 100);
        return {
          rows: rows.slice((page - 1) * pageSize, page * pageSize),
          total: rows.length,
          page,
          pageSize,
          pageCount: Math.max(1, Math.ceil(rows.length / pageSize)),
          summary: {
            period,
            payable: periodOrders.reduce((sum, order) => sum + Number(order.payableAmount || 0), 0),
            base: payments.reduce((sum, { record }) => sum + paymentCash(record), 0),
            commissionDeduction: payments.reduce((sum, { record }) => sum + Number(record.commissionDeduction || 0), 0),
            returnsAmount: returns.reduce((sum, row) => sum + Number(row.deductionAmount || 0), 0),
            commission: 1
          },
          source: "sqlite",
          engine: "test"
        };
      }
      if (options.module === "mobileReturns") {
        const filters = options.filters || {};
        const search = String(filters.search || "").trim().toLowerCase();
        const startDate = String(filters.startDate || "").slice(0, 10);
        const endDate = String(filters.endDate || "").slice(0, 10);
        const rows = returnsForActor(data, options.actor).filter((row) => {
          const date = String(row.date || "").slice(0, 10);
          if (startDate && date < startDate) return false;
          if (endDate && date > endDate) return false;
          if (!search) return true;
          return [row.returnNo, row.sourceOrderNo, row.customer, row.salesRep].some((value) => String(value || "").toLowerCase().includes(search));
        });
        const page = Number(options.page || 1);
        const pageSize = Number(options.pageSize || 200);
        return {
          rows: rows.slice((page - 1) * pageSize, page * pageSize),
          total: rows.length,
          page,
          pageSize,
          pageCount: Math.max(1, Math.ceil(rows.length / pageSize)),
          summary: {
            total: rows.length,
            quantity: rows.reduce((sum, row) => sum + Number(row.quantity || 0), 0),
            deductionAmount: rows.reduce((sum, row) => sum + Number(row.deductionAmount || 0), 0)
          },
          source: "sqlite",
          engine: "test"
        };
      }
      if (options.module === "mobileCatalogGoods") {
        const filters = options.filters || {};
        const search = String(filters.search || "").trim().toLowerCase();
        const color = String(filters.color || "").trim();
        const goodsIds = new Set(String(filters.goodsIds || filters.ids || "").split(",").map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0));
        const categoryIds = new Set(String(filters.categoryIds || "").split(",").map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0));
        const rows = data.goods.filter((goods) => {
          if (goodsIds.size && !goodsIds.has(Number(goods.id))) return false;
          if (categoryIds.size && !categoryIds.has(Number(goods.categoryId))) return false;
          if (color && String(goods.color || "").trim() !== color) return false;
          if (!search) return true;
          return [goods.name, goods.size, goods.color].some((value) => String(value || "").toLowerCase().includes(search));
        }).map((goods) => ({ ...goods, categoryName: "Mobile Test Category" }));
        const pageSize = Number(options.pageSize || 30);
        const page = Number(options.page || 1);
        return {
          rows: rows.slice((page - 1) * pageSize, page * pageSize),
          total: rows.length,
          page,
          pageSize,
          pageCount: Math.max(1, Math.ceil(rows.length / pageSize)),
          summary: { colors: [...new Set(rows.map((goods) => goods.color).filter(Boolean))] },
          source: "sqlite",
          engine: "test"
        };
      }
      if (options.module !== "mobileOrders") throw new Error("Unexpected mobile database query module.");
      const filters = options.filters || {};
      const search = String(filters.search || "").trim().toLowerCase();
      const startDate = String(filters.startDate || "").slice(0, 10);
      const endDate = String(filters.endDate || "").slice(0, 10);
      const rows = ordersForActor(data, options.actor).filter((order) => {
        const date = String(order.date || "").slice(0, 10);
        if (startDate && date < startDate) return false;
        if (endDate && date > endDate) return false;
        if (!search) return true;
        return [order.orderNo, order.customer, order.salesRep, order.status].some((value) => String(value || "").toLowerCase().includes(search));
      });
      return {
        rows: rows.slice(0, Number(options.pageSize || 2)),
        total: rows.length,
        page: Number(options.page || 1),
        pageSize: Number(options.pageSize || 2),
        pageCount: Math.ceil(rows.length / Number(options.pageSize || 2)),
        source: "sqlite",
        engine: "test"
      };
    },
    queryDatabaseDetail: async (options) => {
      databaseDetailCalls.push(options);
      if (options.module !== "orders") throw new Error("Unexpected mobile database detail module.");
      return {
        row: data.orders.find((order) => order.orderNo === options.businessNo) || null,
        source: "sqlite",
        engine: "test"
      };
    },
    saveState: async (reason) => savedReasons.push(reason),
    onStateChanged: (reason) => events.push({ type: "state", reason }),
    onMobileEvent: (event) => events.push(event),
    securityRoot,
    appVersion: "9.8.7"
  });

  try {
    const status = await server.start();
    testBindings.set(status.port, server.identity());
    assert(status.running && status.port, "Mobile server should start.", status);
    const port = status.port;
    const mobileServerSource = fs.readFileSync(path.join(__dirname, "..", "src", "mobile-server.js"), "utf8");

    const mobileRootRedirect = await request(port, "GET", "/mobile");
    const staticPage = await request(port, "GET", "/mobile/");
    const mobileScript = await request(port, "GET", "/mobile/mobile.js");
    const mobileStyle = await request(port, "GET", "/mobile/mobile.css");
    const mobileWorkspaceStyle = await request(port, "GET", "/mobile/workspace.css");
    const publicConfig = await request(port, "GET", "/mobile/public-config");
    const originalCompanyValue = companyConfig?.value || "";
    if (companyConfig) companyConfig.value = "";
    const blankPublicConfig = await request(port, "GET", "/mobile/public-config");
    if (companyConfig) companyConfig.value = originalCompanyValue;
    const emptyCustomerAccounts = await request(port, "GET", "/mobile/auth/accounts?type=customer&q=");
    const customerAccounts = await request(port, "GET", "/mobile/auth/accounts?type=customer&q=Grace");
    const salesRepAccounts = await request(port, "GET", `/mobile/auth/accounts?type=salesRep&q=${encodeURIComponent(data.salesReps[0].name.slice(0, 1))}`);
    let suggestionLimitStatus = 0;
    for (let index = 0; index < 45; index += 1) {
      const limited = await request(port, "GET", "/mobile/auth/accounts?type=customer&q=Grace");
      if (limited.status === 429) {
        suggestionLimitStatus = limited.status;
        break;
      }
    }

    const customerLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "customer",
      account: data.customers[0].name,
      password: "123456"
    });
    const financeCustomerLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "customer",
      account: financeMobileCustomer,
      password: "123456"
    });
    const salesRepLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "salesRep",
      account: data.salesReps[0].name,
      password: "123456"
    });
    const adminLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "user",
      account: "admin",
      password: "admin123"
    });
    const scopedMobileLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "user",
      account: scopedMobileUsername,
      password: scopedMobilePassword
    });
    const deniedMobileLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "user",
      account: deniedMobileUsername,
      password: scopedMobilePassword
    });
    const failedAccount = "No Such Customer";
    const failedLogins = [];
    for (let index = 0; index < 6; index += 1) {
      failedLogins.push(await request(port, "POST", "/mobile/auth/login", {
        loginType: "customer",
        account: failedAccount,
        password: "wrong"
      }));
    }

    const customerToken = customerLogin.body?.token || "";
    const financeCustomerToken = financeCustomerLogin.body?.token || "";
    const salesRepToken = salesRepLogin.body?.token || "";
    const adminToken = adminLogin.body?.token || "";
    const scopedMobileToken = scopedMobileLogin.body?.token || "";
    const deniedMobileToken = deniedMobileLogin.body?.token || "";
    const customerCatalog = await request(port, "GET", "/mobile/catalog", null, customerToken);
    const customerCatalogGoods = await request(port, "GET", "/mobile/catalog/goods?page=1&pageSize=2", null, customerToken);
    const customerCatalogGoodsById = await request(port, "GET", "/mobile/catalog/goods?page=1&pageSize=30&goodsIds=9001", null, customerToken);
    const currencyCodeConfig = (data.configs || []).find((item) => item.code === "currency_code");
    const currencySymbolConfig = (data.configs || []).find((item) => item.code === "currency_symbol");
    assert(currencyCodeConfig && currencySymbolConfig, "Mobile defaults should create authoritative and compatibility currency configs.");
    const originalCurrencyCode = currencyCodeConfig.value;
    const originalCurrencySymbol = currencySymbolConfig.value;
    currencyCodeConfig.value = "USD";
    currencySymbolConfig.value = "$";
    const usdPublicConfig = await request(port, "GET", "/mobile/public-config");
    const usdCustomerCatalog = await request(port, "GET", "/mobile/catalog", null, customerToken);
    currencyCodeConfig.value = originalCurrencyCode;
    currencySymbolConfig.value = originalCurrencySymbol;
    const customerCommission = await request(port, "GET", "/mobile/commission?month=2026-06", null, financeCustomerToken);
    const customerCommissionPaged = await request(port, "GET", "/mobile/commission?month=2026-06&page=1&pageSize=1", null, financeCustomerToken);
    const financeCustomerLogout = await request(port, "POST", "/mobile/auth/logout", null, financeCustomerToken);
    const financeCustomerAfterLogout = await request(port, "GET", "/mobile/commission?month=2026-06", null, financeCustomerToken);
    const salesRepCustomers = await request(port, "GET", "/mobile/customers", null, salesRepToken);
    const salesRepCustomersPaged = await request(port, "GET", "/mobile/customers?page=1&pageSize=1", null, salesRepToken);
    const adminOrders = await request(port, "GET", "/mobile/orders", null, adminToken);
    const adminOrdersPaged = await request(port, "GET", "/mobile/orders?page=1&pageSize=2", null, adminToken);
    const adminOrdersFiltered = await request(port, "GET", "/mobile/orders?page=1&pageSize=2&search=MFG-ACTIVE&startDate=2026-05-01&endDate=2026-05-31", null, adminToken);
    const adminOrderDetail = await request(port, "GET", "/mobile/orders/MFG-ACTIVE", null, adminToken);
    const adminCustomers = await request(port, "GET", "/mobile/customers", null, adminToken);
    const adminReturns = await request(port, "GET", "/mobile/returns", null, adminToken);
    const adminReturnsPaged = await request(port, "GET", "/mobile/returns?page=1&pageSize=1&search=MFG-RETURN", null, adminToken);
    const scopedMobileCustomers = await request(port, "GET", "/mobile/customers", null, scopedMobileToken);
    const scopedMobileOrders = await request(port, "GET", "/mobile/orders?page=1&pageSize=200", null, scopedMobileToken);
    const scopedMobileReturns = await request(port, "GET", "/mobile/returns?page=1&pageSize=200", null, scopedMobileToken);
    const scopedMobileAllowedCreate = await request(port, "POST", "/mobile/orders", {
      submissionProtocol: 4,
      clientOrderId: `scope-allowed-${Date.now()}`,
      customerName: financeMobileCustomer,
      customerId:data.customers.find(row=>row.name===financeMobileCustomer).id,
      confirmedCurrency:"NGN",confirmedTotal:data.goods.find(row=>row.id===9001).price,
      items: [{ goodsId: 9001, quantity: 1,confirmedUnitPrice:data.goods.find(row=>row.id===9001).price }]
    }, scopedMobileToken);
    const scopedMobileDeniedCreate = await request(port, "POST", "/mobile/orders", {
      submissionProtocol: 4,
      clientOrderId: `scope-denied-${Date.now()}`,
      customerName: data.customers[0].name,
      customerId:data.customers[0].id,
      confirmedCurrency:"NGN",confirmedTotal:data.goods.find(row=>row.id===9001).price,
      items: [{ goodsId: 9001, quantity: 1,confirmedUnitPrice:data.goods.find(row=>row.id===9001).price }]
    }, scopedMobileToken);
    const deniedMobileCustomers = await request(port, "GET", "/mobile/customers", null, deniedMobileToken);
    const deniedMobileOrders = await request(port, "GET", "/mobile/orders?page=1&pageSize=200", null, deniedMobileToken);
    const deniedMobileReturns = await request(port, "GET", "/mobile/returns?page=1&pageSize=200", null, deniedMobileToken);
    const malformedPath = await request(port, "GET", "/mobile/%E0%A4%A");
    const malformedHost = await request(port, "GET", "/mobile/status", null, "", { Host: "[" });
    const hugeBody = await request(port, "POST", "/mobile/auth/login", "x".repeat(1024 * 1024 + 2));
    await wait(50);
    const healthyAfterMalformed = await request(port, "GET", "/mobile/status");

    data.customers[0].mobileEnabled = false;
    data.salesReps[0].mobileEnabled = false;
    const oldCustomerCatalog = await request(port, "GET", "/mobile/catalog", null, customerToken);
    const oldSalesRepOrders = await request(port, "GET", "/mobile/orders", null, salesRepToken);
    const disabledCustomerLogin = await request(port, "POST", "/mobile/auth/login", {
      loginType: "customer",
      account: data.customers[0].name,
      password: "123456"
    });
    const invalidatedAdminSessions = server.invalidateActorSessions({ type: "user", id: data.users[0].id, username: data.users[0].username });
    const oldAdminAfterInvalidate = await request(port, "GET", "/mobile/orders", null, adminToken);
    const adminOrderList = adminOrders.body?.orders || [];
    const financeOrders = adminOrderList.filter((order) => String(order.orderNo || "").startsWith("MFG-"));
    const financeOrderNos = financeOrders.map((order) => order.orderNo).sort();
    const mobilePendingOrder = financeOrders.find((order) => order.orderNo === "MFG-PENDING") || {};
    const mobileLegacyUnpaidOrder = financeOrders.find((order) => order.orderNo === "MFG-LEGACY-UNPAID") || {};
    const mobileZeroProcessedOrder = financeOrders.find((order) => order.orderNo === "MFG-ZERO-PROCESSED") || {};
    const mobileActiveOrder = financeOrders.find((order) => order.orderNo === "MFG-ACTIVE") || {};
    const mobileFinanceCustomer = (adminCustomers.body?.customers || []).find((customer) => customer.name === financeMobileCustomer) || {};
    const mobileFinanceReturns = (adminReturns.body?.returns || []).filter((row) => row.customer === financeMobileCustomer);

    const result = {
      defaultChanged,
      ...defaultState,
      secureTransport: status.secure === true
        && String(status.primaryUrl || "").startsWith("https://")
        && Boolean(status.certificateFingerprint),
      mobileRootRedirectStatus: mobileRootRedirect.status,
      mobileRootRedirectLocation: mobileRootRedirect.headers?.location || "",
      staticStatus: staticPage.status,
      staticHasCsp: String(staticPage.headers["content-security-policy"] || "").includes("default-src 'self'"),
      mobileScriptStatus: mobileScript.status,
      mobileScriptHasShareImage: mobileScript.text.includes("shareOrderImage")
        && mobileScript.text.includes("generateOrderImageBlob")
        && mobileScript.text.includes("orderShareItemLines")
        && mobileScript.text.includes("navigator.share")
        && mobileScript.text.includes("whatsappUrlForOrder"),
      mobileScriptUsesCanonicalGoodsName: mobileScript.text.includes("window.BusinessGoodsName.canonicalGoodsDisplayName")
        && mobileScript.text.includes("function goodsDisplayName(goods = {})")
        && mobileScript.text.includes("function orderItemDisplayName(item = {}, goods = {})")
        && mobileScript.text.includes("name: goodsDisplayName(goods)")
        && mobileScript.text.includes("name: orderItemDisplayName(item, meta)"),
      mobileScriptHasShareDiagnostics: mobileScript.text.includes("window.isSecureContext")
        && mobileScript.text.includes("nativeShareSupport")
        && mobileScript.text.includes("fileShareFailed")
        && mobileScript.text.includes("copyTextToClipboard")
        && mobileScript.text.includes("syncStatusBanner")
        && mobileScript.text.includes("document.execCommand")
        && mobileScript.text.includes("shareTextOnly")
        && mobileScript.text.includes("shareInsecureContext"),
      mobileScriptHasHistoryNavigation: mobileScript.text.includes("popstate")
        && mobileScript.text.includes("history.pushState")
        && mobileScript.text.includes("history.replaceState")
        && mobileScript.text.includes("restoreMobileHistory")
        && mobileScript.text.includes("restoreOrderDetailFromHistory")
        && mobileScript.text.includes("mobileApp: true")
        && mobileScript.text.includes("/mobile/orders/${encodeURIComponent(normalized)}"),
      mobileScriptHasLocalizedDatePicker: mobileScript.text.includes("renderDatePickerSheet")
        && mobileScript.text.includes("renderOrderDateTrigger")
        && mobileScript.text.includes("renderMonthPickerSheet")
        && mobileScript.text.includes("renderMonthTrigger")
        && mobileScript.text.includes("openMonthPicker")
        && mobileScript.text.includes("refreshDatePickerSheet")
        && mobileScript.text.includes("renderDatePickerBodyHtml")
        && mobileScript.text.includes("renderMonthPickerBodyHtml")
        && mobileScript.text.includes("data-month-select")
        && mobileScript.text.includes("weekdayLabels")
        && mobileScript.text.includes("datePickerTitle")
        && mobileScript.text.includes("monthPickerTitle")
        && mobileScript.text.includes("datePicker")
        && mobileScript.text.includes("document.documentElement.lang")
        && mobileScript.text.includes("currentErrorText")
        && mobileScript.text.includes("localizedKey = \"loginExpired\"")
        && !mobileScript.text.includes("id=\"orderStart\" type=\"date\"")
        && !mobileScript.text.includes("id=\"orderEnd\" type=\"date\"")
        && !mobileScript.text.includes("type=\"month\""),
      mobileScriptKeepsZeroQuantityCartLines: mobileScript.text.includes("cartQuantityDrafts")
        && mobileScript.text.includes("commitCartQuantityInput")
        && mobileScript.text.includes("cartInvalidQuantity")
        && mobileScript.text.includes("updateCart(goodsId, 0, { preserveDraft: true")
        && !mobileScript.text.includes(".filter((item) => Number(item.quantity || 0) > 0);"),
      mobileScriptHidesSalesRepMeCommission: !mobileScript.text.includes("[t(\"salesCommission\"),")
        && !mobileScript.text.includes("currencyMoney(commissionAmount)")
        && !mobileScript.text.includes("currencyMoney(payableBase)"),
      mobileScriptHasSecureClientOrderId: mobileScript.text.includes("function createClientOrderId")
        && mobileScript.text.includes("cryptoApi?.randomUUID")
        && mobileScript.text.includes("cryptoApi?.getRandomValues")
        && /clientOrderId:\s*createClientOrderId\s*\(\s*\)/.test(mobileScript.text),
      mobileScriptRevokesLogoutToken: mobileScript.text.includes('api("/mobile/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } })'),
      mobileScriptHasPagedOrderList: mobileScript.text.includes("function refreshOrderPage")
        && mobileScript.text.includes("orderListQuery")
        && mobileScript.text.includes("pageSize")
        && mobileScript.text.includes("loadMoreOrders")
        && mobileScript.text.includes("refreshOrdersForCurrentView")
        && mobileScript.text.includes("bindOrderListPagingEvents")
        && mobileScript.text.includes("await refreshOrderPage();")
        && !mobileScript.text.includes('api("/mobile/orders");'),
      mobileScriptHasCompactCatalogAndOrderLayout: mobileScript.text.includes('<span class="category-name-scroll"><span class="category-name-track">')
        && mobileScript.text.includes("function updateCategoryNameMarquees")
        && mobileScript.text.includes('const showRange = kind !== "catalog" && kind !== "commission";')
        && mobileScript.text.includes('class="goods-original-price"')
        && mobileScript.text.includes('class="goods-discount"')
        && mobileScript.text.includes('class="order-payment-status"')
        && mobileScript.text.includes('class="order-goods-preview"')
        && mobileScript.text.includes('const itemPreviews = Array.isArray(order.itemPreviews)')
        && mobileScript.text.includes('class="order-preview-item"')
        && mobileScript.text.includes('commissionEarnedCount: "有效佣金 {count} 笔"')
        && mobileScript.text.includes('commissionZeroCount: "无佣金 {count} 笔"')
        && mobileScript.text.includes('class="commission-record-counts"')
        && mobileScript.text.includes('class="me-company-context"')
        && mobileScript.text.includes('state.view === "orders" ? "" : `<h1>'),
      mobileScriptPlacesOrderPreviewBeforeActions: mobileScript.text.includes("${portraitGoodsPreview}")
        && mobileScript.text.indexOf("${landscapeGoodsPreview}") >= 0
        && mobileScript.text.indexOf('<div class="order-actions ${actions.length', mobileScript.text.indexOf("${landscapeGoodsPreview}")) > mobileScript.text.indexOf("${landscapeGoodsPreview}"),
      mobileScriptHasPagedCustomerList: mobileScript.text.includes("function refreshCustomers(")
        && mobileScript.text.includes("mobileWindowPage('customers', { append, previous })")
        && mobileScript.text.includes("updateMobilePageWindow('customers', rows,")
        && mobileScript.text.includes("loadMoreCustomers")
        && mobileScript.text.includes("bindCustomerPagingEvents")
        && mobileScript.text.includes("refreshCustomerPickerPage")
        && mobileScript.text.includes("customerPickerCustomers"),
      mobileScriptHasPagedCommissionList: mobileScript.text.includes("function refreshCommissionData(")
        && mobileScript.text.includes("mobileWindowPage('commission', { append, previous })")
        && mobileScript.text.includes("updateMobilePageWindow('commission', rows,")
        && mobileScript.text.includes("loadMoreCommission")
        && mobileScript.text.includes("pageSize\", String(state.commissionPageSize || commissionPageSize)")
        && mobileScript.text.includes("refreshCommissionData({ append: true })")
        && !mobileScript.text.includes("function refreshReturns")
        && !mobileScript.text.includes("state.returns")
        && !mobileScript.text.includes("commissionAmountForPayments"),
      mobileScriptDiscardsStalePagedResponses: mobileScript.text.includes("const mobileRequestIds = {")
        && mobileScript.text.includes("function nextMobileRequestId(key)")
        && mobileScript.text.includes("function isLatestMobileRequest(key, requestId)")
        && mobileScript.text.includes('nextMobileRequestId("catalogGoods")')
        && mobileScript.text.includes('nextMobileRequestId("customers")')
        && mobileScript.text.includes('nextMobileRequestId("customerPicker")')
        && mobileScript.text.includes('nextMobileRequestId("orders")')
        && mobileScript.text.includes('nextMobileRequestId("commission")')
        && mobileScript.text.includes('if (!isLatestMobileRequest("orders", requestId)) return false;')
        && mobileScript.text.includes('if (!isLatestMobileRequest("commission", requestId)) return false;'),
      mobileScriptUsesLocalNoFlashUpdates: mobileScript.text.includes("loginHasRendered")
        && mobileScript.text.includes("const migrateStorage = (storage) =>")
        && mobileScript.text.includes('["MobileSession", "MobileLocale", "MobileCart:"]')
        && mobileScript.text.includes("item.classList.toggle(\"active\", item.dataset.role === nextType)")
        && mobileScript.text.includes("function paintCategoryTree()")
        && mobileScript.text.includes("paintCategoryTree();")
        && mobileScript.text.includes("function patchCurrentMobileView(nextShellHtml)")
        && mobileScript.text.includes("lastRenderedLayer === renderLayer")
        && mobileScript.text.includes("restoreFocusedControl(currentContent, focus)")
        && mobileScript.text.includes("lastRenderedLayer")
        && mobileScript.text.includes("shouldAnimateLayer"),
      mobileServerHasTtlCleanup: mobileServerSource.includes("SESSION_IDLE_TTL_MS")
        && mobileServerSource.includes("SESSION_ABSOLUTE_TTL_MS")
        && mobileServerSource.includes("LOGIN_ATTEMPT_TTL_MS")
        && mobileServerSource.includes("cleanupMobileServerMaps")
        && mobileServerSource.includes("setInterval(() => cleanupMobileServerMaps")
        && mobileServerSource.includes("loginAttempts.clear()")
        && mobileServerSource.includes("suggestionBuckets.clear()"),
      mobileStyleStatus: mobileStyle.status,
      mobileStyleHasSharePreview: mobileStyle.text.includes(".share-preview-image")
        && mobileStyle.text.includes(".share-preview-text")
        && mobileStyle.text.includes("grid-template-rows: auto minmax(0, 1fr) auto")
        && mobileStyle.text.includes("env(safe-area-inset-bottom)")
        && mobileStyle.text.includes(".order-share-button"),
      mobileStyleHasDatePicker: mobileStyle.text.includes(".date-picker-sheet")
        && mobileStyle.text.includes(".date-picker-grid")
        && mobileStyle.text.includes(".date-picker-day.selected")
        && mobileStyle.text.includes(".month-picker-grid")
        && mobileStyle.text.includes(".month-picker-option.selected")
        && mobileStyle.text.includes(".date-trigger")
        && mobileStyle.text.includes("env(safe-area-inset-bottom)"),
      mobileWorkspaceStyleStatus: mobileWorkspaceStyle.status,
      mobileWorkspaceStyleHasCompactAccessibleLayout: mobileWorkspaceStyle.text.includes("@keyframes category-name-marquee")
        && mobileWorkspaceStyle.text.includes("animation:category-name-marquee")
        && mobileWorkspaceStyle.text.includes("grid-template-columns:minmax(0,1fr) minmax(0,1fr)")
        && mobileWorkspaceStyle.text.includes(".catalog-controls .search-box input { min-width:0; font-size:11px; }")
        && mobileWorkspaceStyle.text.includes(".goods-card.goods-tile")
        && mobileWorkspaceStyle.text.includes(".goods-list { align-content:start; align-items:stretch;")
        && mobileWorkspaceStyle.text.includes(".color-row .filter-chip { min-height:36px;")
        && mobileWorkspaceStyle.text.includes(".customer-card { padding:8px 10px; }")
        && mobileWorkspaceStyle.text.includes('.order-card[data-payment-state="pending"] .order-strip')
        && mobileWorkspaceStyle.text.includes(".order-fields .order-goods-preview")
        && mobileWorkspaceStyle.text.includes(".order-preview-item")
        && mobileWorkspaceStyle.text.includes('[data-layout="landscape"] .list-pane .order-fields>.order-goods-preview { order:2; }')
        && mobileWorkspaceStyle.text.includes(".commission-record-counts")
        && mobileWorkspaceStyle.text.includes(".me-company-context")
        && mobileWorkspaceStyle.text.includes(".company-entry .language-switch { position:absolute;"),
      mobileStyleScopesEntryMotion: mobileStyle.text.includes(".login-page.is-entering > .language-switch")
        && mobileStyle.text.includes(".content.view-entering {")
        && !mobileStyle.text.includes(".content.view-entering .goods-card")
        && !mobileStyle.text.includes(".content.view-entering > *")
        && mobileStyle.text.includes(".sheet-backdrop.is-entering")
        && mobileStyle.text.includes(".confirm-backdrop.is-entering")
        && !/\.login-page\s*>\s*\.language-switch\s*\{[^}]*animation\s*:/s.test(mobileStyle.text),
      publicConfigStatus: publicConfig.status,
      publicConfigBrandText: publicConfig.body?.brandText,
      publicConfigAppVersion: publicConfig.body?.appVersion,
      publicConfigCurrency: publicConfig.body?.currency,
      catalogCurrency: customerCatalog.body?.settings?.currency,
      usdPublicConfigCurrency: usdPublicConfig.body?.currency,
      usdCatalogCurrency: usdCustomerCatalog.body?.settings?.currency,
      mobileScriptUsesCurrencyDescriptor: mobileScript.text.includes("result.currency")
        && mobileScript.text.includes("settings.currency")
        && mobileScript.text.includes("function activeCurrency()")
        && mobileScript.text.includes("function currencyMoneyStep()"),
      blankPublicConfigStatus: blankPublicConfig.status,
      blankPublicConfigBrandText: blankPublicConfig.body?.brandText,
      emptyCustomerAccountsStatus: emptyCustomerAccounts.status,
      emptyCustomerAccountsCount: emptyCustomerAccounts.body?.accounts?.length || 0,
      customerAccountsStatus: customerAccounts.status,
      customerAccountsHasSeedCustomer: Boolean(customerAccounts.body?.accounts?.includes(data.customers[0].name)),
      salesRepAccountsStatus: salesRepAccounts.status,
      salesRepAccountsCount: salesRepAccounts.body?.accounts?.length || 0,
      suggestionLimitStatus,
      customerLoginStatus: customerLogin.status,
      financeCustomerLoginStatus: financeCustomerLogin.status,
      salesRepLoginStatus: salesRepLogin.status,
      adminLoginStatus: adminLogin.status,
      scopedMobileLoginStatus: scopedMobileLogin.status,
      deniedMobileLoginStatus: deniedMobileLogin.status,
      failedLoginStatuses: failedLogins.map((item) => item.status),
      failedLoginRetryAfter: failedLogins.find((item) => item.status === 429)?.headers?.["retry-after"] || "",
      catalogStatus: customerCatalog.status,
      catalogGoodsCount: customerCatalog.body?.goods?.length || 0,
      catalogGoodsStatus: customerCatalogGoods.status,
      catalogGoodsPagedCount: customerCatalogGoods.body?.goods?.length || 0,
      catalogGoodsPagedTotal: customerCatalogGoods.body?.total || 0,
      catalogGoodsSource: customerCatalogGoods.body?.source || "",
      catalogGoodsByIdStatus: customerCatalogGoodsById.status,
      catalogGoodsByIdCount: customerCatalogGoodsById.body?.goods?.length || 0,
      catalogGoodsByIdFirstId: customerCatalogGoodsById.body?.goods?.[0]?.id || 0,
      mobileDatabaseCatalogGoodsQueryCount: databaseQueryCalls.filter((call) => call.module === "mobileCatalogGoods").length,
      mobileCatalogScriptFetchesCartGoods: mobileScript.text.includes("refreshCartGoodsMeta")
        && mobileScript.text.includes("goodsIds")
        && mobileScript.text.includes("/mobile/catalog/goods?"),
      customerCommissionStatus: customerCommission.status,
      customerCommissionSource: customerCommission.body?.source || "",
      customerCommissionRows: customerCommission.body?.rows?.length || 0,
      customerCommissionPayable: customerCommission.body?.summary?.payable || 0,
      customerCommissionPagedStatus: customerCommissionPaged.status,
      customerCommissionPagedRows: customerCommissionPaged.body?.rows?.length || 0,
      customerCommissionPagedTotal: customerCommissionPaged.body?.total || 0,
      customerCommissionPagedPageSize: customerCommissionPaged.body?.pageSize || 0,
      financeCustomerLogoutStatus: financeCustomerLogout.status,
      financeCustomerAfterLogoutStatus: financeCustomerAfterLogout.status,
      mobileDatabaseCommissionQueryCount: databaseQueryCalls.filter((call) => call.module === "mobileCommission").length,
      salesRepCustomersStatus: salesRepCustomers.status,
      salesRepCustomersCount: salesRepCustomers.body?.customers?.length || 0,
      salesRepCustomersPagedStatus: salesRepCustomersPaged.status,
      salesRepCustomersPagedCount: salesRepCustomersPaged.body?.customers?.length || 0,
      salesRepCustomersPagedTotal: salesRepCustomersPaged.body?.total || 0,
      salesRepCustomersPagedPageSize: salesRepCustomersPaged.body?.pageSize || 0,
      adminOrdersStatus: adminOrders.status,
      adminOrdersSource: adminOrders.body?.source || "",
      adminOrdersEngine: adminOrders.body?.engine || "",
      adminOrdersPagedStatus: adminOrdersPaged.status,
      adminOrdersPagedCount: adminOrdersPaged.body?.orders?.length || 0,
      adminOrdersPagedTotal: adminOrdersPaged.body?.total || 0,
      adminOrdersPagedPageSize: adminOrdersPaged.body?.pageSize || 0,
      adminOrdersPagedSource: adminOrdersPaged.body?.source || "",
      adminOrdersPagedEngine: adminOrdersPaged.body?.engine || "",
      adminOrdersFilteredStatus: adminOrdersFiltered.status,
      adminOrdersFilteredCount: adminOrdersFiltered.body?.orders?.length || 0,
      adminOrdersFilteredNo: adminOrdersFiltered.body?.orders?.[0]?.orderNo || "",
      adminOrdersFilteredUsesSqlite: adminOrdersFiltered.body?.source === "sqlite",
      mobileFilteredOrderQueryHasFilters: databaseQueryCalls.some((call) => call.module === "mobileOrders"
        && call.filters?.search === "MFG-ACTIVE"
        && call.filters?.startDate === "2026-05-01"
        && call.filters?.endDate === "2026-05-31"),
      mobileDatabaseOrderQueryCount: databaseQueryCalls.filter((call) => call.module === "mobileOrders").length,
      adminOrderDetailStatus: adminOrderDetail.status,
      adminOrderDetailNo: adminOrderDetail.body?.order?.orderNo || "",
      adminOrderDetailFinancialActive: adminOrderDetail.body?.order?.financialActive,
      mobileDatabaseOrderDetailQueryCount: databaseDetailCalls.filter((call) => call.module === "orders").length,
      adminCustomersStatus: adminCustomers.status,
      adminCustomersSource: adminCustomers.body?.source || "",
      mobileDatabaseCustomerQueryCount: databaseQueryCalls.filter((call) => call.module === "mobileCustomers").length,
      adminReturnsStatus: adminReturns.status,
      adminReturnsSource: adminReturns.body?.source || "",
      adminReturnsPagedStatus: adminReturnsPaged.status,
      adminReturnsPagedCount: adminReturnsPaged.body?.returns?.length || 0,
      adminReturnsPagedTotal: adminReturnsPaged.body?.total || 0,
      adminReturnsPagedPageSize: adminReturnsPaged.body?.pageSize || 0,
      adminReturnsPagedSummaryAmount: adminReturnsPaged.body?.summary?.deductionAmount || 0,
      scopedMobileCustomerNames: (scopedMobileCustomers.body?.customers || []).map((row) => row.name),
      scopedMobileOrderReps: (scopedMobileOrders.body?.orders || []).map((row) => row.salesRep),
      scopedMobileReturnReps: (scopedMobileReturns.body?.returns || []).map((row) => row.salesRep),
      scopedMobileAllowedCreateStatus: scopedMobileAllowedCreate.status,
      scopedMobileAllowedCreateCustomer: scopedMobileAllowedCreate.body?.order?.customer || "",
      scopedMobileDeniedCreateStatus: scopedMobileDeniedCreate.status,
      deniedMobileCustomersCount: deniedMobileCustomers.body?.customers?.length || 0,
      deniedMobileOrdersCount: deniedMobileOrders.body?.orders?.length || 0,
      deniedMobileReturnsCount: deniedMobileReturns.body?.returns?.length || 0,
      mobileFilteredReturnQueryHasFilters: databaseQueryCalls.some((call) => call.module === "mobileReturns"
        && call.filters?.search === "MFG-RETURN"
        && Number(call.pageSize) === 1),
      mobileDatabaseReturnQueryCount: databaseQueryCalls.filter((call) => call.module === "mobileReturns").length,
      financeOrderNos,
      mobilePendingFinancialActive: mobilePendingOrder.financialActive,
      mobileLegacyUnpaidFinancialActive: mobileLegacyUnpaidOrder.financialActive,
      mobileActiveFinancialActive: mobileActiveOrder.financialActive,
      mobileActiveAccountingDate: mobileActiveOrder.accountingDate,
      mobileZeroProcessedFinancialActive: mobileZeroProcessedOrder.financialActive,
      mobileZeroProcessedAccountingDate: mobileZeroProcessedOrder.accountingDate,
      mobileZeroProcessedPaidAmount: mobileZeroProcessedOrder.paidAmount,
      mobileZeroProcessedArrearsAmount: mobileZeroProcessedOrder.arrearsAmount,
      mobileZeroProcessedPaymentRecordCount: mobileZeroProcessedOrder.paymentRecords?.length || 0,
      mobileZeroProcessedPaymentAmount: mobileZeroProcessedOrder.paymentRecords?.[0]?.amount,
      mobileFinanceCustomerOrderCount: mobileFinanceCustomer.orderCount,
      mobileFinanceCustomerArrearsAmount: mobileFinanceCustomer.arrearsAmount,
      mobileFinanceCustomerLastOrderNo: mobileFinanceCustomer.lastOrderNo,
      mobileFinanceCustomerLastOrderDate: mobileFinanceCustomer.lastOrderDate,
      mobileFinanceReturnsCount: mobileFinanceReturns.length,
      mobileFinanceReturnAmount: mobileFinanceReturns.reduce((sum, row) => sum + Number(row.deductionAmount || 0), 0),
      malformedPathStatus: malformedPath.status,
      malformedPathError: malformedPath.error,
      malformedHostStatus: malformedHost.status,
      malformedHostError: malformedHost.error,
      hugeBodyStatus: hugeBody.status,
      hugeBodyError: hugeBody.error,
      healthyAfterMalformedStatus: healthyAfterMalformed.status,
      unhandledRejectionCount: unhandledRejections.length,
      oldCustomerCatalogStatus: oldCustomerCatalog.status,
      oldSalesRepOrdersStatus: oldSalesRepOrders.status,
      disabledCustomerLoginStatus: disabledCustomerLogin.status,
      invalidatedAdminSessions,
      oldAdminAfterInvalidateStatus: oldAdminAfterInvalidate.status,
      savedReasons,
      eventTypes: events.map((event) => event.type)
    };

    assert(result.defaultChanged, "Mobile defaults should be applied to seed data.", result);
    assert(result.customerDefaultEnabled, "Customer mobile login should be enabled with the default password.", result);
    assert(result.salesRepDefaultEnabled, "Sales rep mobile login should be enabled with the default password.", result);
    assert(result.secureTransport, "Mobile server should use an installation-specific HTTPS certificate.", result);
    assert(result.mobileRootRedirectStatus === 308 && result.mobileRootRedirectLocation === "/mobile/", "Mobile root should redirect to the canonical trailing-slash path.", result);
    assert(result.staticStatus === 200 && result.staticHasCsp, "Mobile static page should serve with CSP.", result);
    assert(result.mobileScriptStatus === 200 && result.mobileScriptHasShareImage, "Mobile script should include order image sharing fallback.", result);
    assert(result.mobileScriptUsesCanonicalGoodsName, "Mobile cart, order detail, and share output should use the canonical full goods name instead of a stale duplicated display name.", result);
    assert(result.mobileScriptHasShareDiagnostics, "Mobile script should explain blocked native share paths.", result);
    assert(result.mobileScriptHasHistoryNavigation, "Mobile script should include History API navigation restoration.", result);
    assert(result.mobileScriptHasLocalizedDatePicker, "Mobile script should include localized custom order date picker and login-expired localization.", result);
    assert(result.mobileScriptUsesLocalNoFlashUpdates, "Mobile identity and product-tree changes should use local DOM updates instead of full page animation replay.", result);
    assert(result.mobileStyleScopesEntryMotion, "Mobile entry animations should only run for explicit page or sheet entry states.", result);
    assert(result.invalidatedAdminSessions >= 1 && result.oldAdminAfterInvalidateStatus === 401, "Mobile system-user sessions should be revocable after administrator password recovery.", result);
    assert(result.mobileScriptKeepsZeroQuantityCartLines, "Mobile cart quantity zero/blank should not remove cart lines and should block submit.", result);
    assert(result.mobileScriptHidesSalesRepMeCommission, "Sales rep Me page should not show sales commission information.", result);
    assert(result.mobileScriptHasSecureClientOrderId, "Mobile order submit should use crypto-backed client order ids.", result);
    assert(result.mobileScriptHasCompactCatalogAndOrderLayout, "Mobile catalog, order previews, and commission counts should retain the requested compact labels and page layout.", result);
    assert(result.mobileScriptPlacesOrderPreviewBeforeActions, "Mobile order product previews should stay in the card before repeat/delete actions in both orientations.", result);
    assert(result.mobileScriptRevokesLogoutToken, "Mobile logout must revoke the captured token while old identity requests are cancelled immediately.", result);
    assert(result.mobileScriptHasPagedOrderList, "Mobile order list should request SQLite-backed pages and support loading more instead of only client-side full-list filtering.", result);
    assert(result.mobileScriptHasPagedCustomerList, "Mobile customer list and picker should request SQLite-backed pages instead of holding a fixed large customer list.", result);
    assert(result.mobileScriptHasPagedCommissionList, "Mobile commission details should request database-backed pages and support loading more.", result);
    assert(result.mobileScriptDiscardsStalePagedResponses, "Mobile paged list requests should discard stale responses so old filters cannot overwrite newer pages.", result);
    assert(result.mobileServerHasTtlCleanup, "Mobile server should clean up sessions, login attempts, and suggestion buckets by TTL.", result);
    assert(result.mobileStyleStatus === 200 && result.mobileStyleHasSharePreview, "Mobile styles should include order share preview UI.", result);
    assert(result.mobileStyleHasDatePicker, "Mobile styles should include localized custom date picker UI.", result);
    assert(result.mobileWorkspaceStyleStatus === 200 && result.mobileWorkspaceStyleHasCompactAccessibleLayout, "Mobile workspace styles should support compact equal-height catalog cards, full order previews, colored order states, and the company banner inside the profile hero.", result);
    assert(result.publicConfigStatus === 200 && result.publicConfigBrandText === companyName, "Mobile public config should expose configured company name.", result);
    assert(result.publicConfigAppVersion === "9.8.7", "Mobile public config should use the desktop app version instead of a hardcoded value.", result);
    assert(JSON.stringify(result.publicConfigCurrency) === JSON.stringify({ code: "NGN", symbol: "₦", name: "奈拉", moneyStep: 100 }), "Mobile public config should expose the full default naira descriptor.", result);
    assert(JSON.stringify(result.catalogCurrency) === JSON.stringify(result.publicConfigCurrency), "Mobile catalog settings should use the same currency descriptor as public config.", result);
    assert(JSON.stringify(result.usdPublicConfigCurrency) === JSON.stringify({ code: "USD", symbol: "$", name: "美元", moneyStep: 1 }), "Mobile public config should expose a one-unit USD descriptor after switching currencies.", result);
    assert(JSON.stringify(result.usdCatalogCurrency) === JSON.stringify(result.usdPublicConfigCurrency), "Mobile catalog settings should stay synchronized with the switched system currency.", result);
    assert(result.mobileScriptUsesCurrencyDescriptor, "Mobile client should consume the normalized currency descriptor from public config and catalog settings.", result);
    assert(result.blankPublicConfigStatus === 200 && result.blankPublicConfigBrandText === "", "Blank company name should render as blank, not MP.", result);
    assert(result.emptyCustomerAccountsStatus === 200 && result.emptyCustomerAccountsCount === 0, "Empty account suggestion query should not expose account names.", result);
    assert(result.customerAccountsStatus === 200 && result.customerAccountsHasSeedCustomer, "Customer account suggestions should include the seed customer.", result);
    assert(result.salesRepAccountsStatus === 200 && result.salesRepAccountsCount > 0, "Sales rep account suggestions should be available.", result);
    assert(result.suggestionLimitStatus === 429, "Account suggestions should be rate limited.", result);
    assert(result.customerLoginStatus === 200 && customerToken, "Default customer login should succeed.", result);
    assert(result.financeCustomerLoginStatus === 200 && financeCustomerToken, "Finance fixture customer login should succeed.", result);
    assert(result.salesRepLoginStatus === 200 && salesRepToken, "Default sales rep login should succeed.", result);
    assert(result.adminLoginStatus === 200 && adminToken, "Admin mobile login should succeed.", result);
    assert(result.scopedMobileLoginStatus === 200 && scopedMobileToken, "A scoped system user should log in through HTTPS.", result);
    assert(result.deniedMobileLoginStatus === 200 && deniedMobileToken, "An empty-scope system user should log in through HTTPS without receiving data access.", result);
    assert(result.failedLoginStatuses.slice(0, 4).every((status) => status === 401) && result.failedLoginStatuses.slice(4).every((status) => status === 429) && Number(result.failedLoginRetryAfter) > 0, "The fifth consecutive failed login should lock the account for one minute and return Retry-After.", result);
    assert(result.catalogStatus === 200 && result.catalogGoodsCount === 0, "Mobile catalog bootstrap should not return the full goods list.", result);
    assert(result.catalogGoodsStatus === 200 && result.catalogGoodsPagedCount > 0 && result.catalogGoodsPagedTotal >= result.catalogGoodsPagedCount && result.catalogGoodsSource === "sqlite" && result.mobileDatabaseCatalogGoodsQueryCount >= 1, "Mobile catalog goods should load through database-backed pagination.", result);
    assert(result.catalogGoodsByIdStatus === 200 && result.catalogGoodsByIdCount === 1 && result.catalogGoodsByIdFirstId === 9001 && result.mobileCatalogScriptFetchesCartGoods, "Mobile cart should be able to fetch paged catalog goods by id for cached cart lines.", result);
    assert(result.customerCommissionStatus === 200 && result.customerCommissionSource === "sqlite" && result.customerCommissionRows > 0 && result.customerCommissionPayable > 0 && result.mobileDatabaseCommissionQueryCount >= 1, "Mobile commission should use database-backed monthly commission queries.", result);
    assert(result.customerCommissionPagedStatus === 200 && result.customerCommissionPagedRows === 1 && result.customerCommissionPagedTotal >= 1 && result.customerCommissionPagedPageSize === 1, "Mobile commission endpoint should support pagination metadata and page-size limits.", result);
    assert(result.financeCustomerLogoutStatus === 200 && result.financeCustomerAfterLogoutStatus === 401, "A mobile token must stop working immediately after logout.", result);
    assert(result.salesRepCustomersStatus === 200 && result.salesRepCustomersCount > 0, "Logged-in sales rep should load customers.", result);
    assert(result.salesRepCustomersPagedStatus === 200 && result.salesRepCustomersPagedCount === 1 && result.salesRepCustomersPagedTotal >= 1 && result.salesRepCustomersPagedPageSize === 1, "Mobile customers endpoint should support database-backed pagination metadata.", result);
    assert(result.adminOrdersStatus === 200, "Logged-in admin should load orders.", result);
    assert(result.adminOrdersSource === "sqlite" && result.adminOrdersEngine === "test", "Mobile unpaged orders compatibility endpoint should still prefer SQLite instead of scanning the in-memory full state.", result);
    assert(result.adminOrdersPagedStatus === 200 && result.adminOrdersPagedCount === 2 && result.adminOrdersPagedTotal >= result.adminOrdersPagedCount && result.adminOrdersPagedPageSize === 2, "Mobile orders should support compatible pagination metadata.", result);
    assert(result.adminOrdersPagedSource === "sqlite" && result.adminOrdersPagedEngine === "test" && result.mobileDatabaseOrderQueryCount >= 1, "Mobile paged orders should prefer database-backed queries when available.", result);
    assert(result.adminOrdersFilteredStatus === 200 && result.adminOrdersFilteredCount === 1 && result.adminOrdersFilteredNo === "MFG-ACTIVE" && result.adminOrdersFilteredUsesSqlite && result.mobileFilteredOrderQueryHasFilters, "Mobile paged orders should pass search/date filters into the database query layer.", result);
    assert(result.adminOrderDetailStatus === 200 && result.adminOrderDetailNo === "MFG-ACTIVE" && result.adminOrderDetailFinancialActive === true && result.mobileDatabaseOrderDetailQueryCount >= 1, "Mobile order detail should prefer database-backed single-row detail queries.", result);
    assert(result.adminCustomersStatus === 200, "Logged-in admin should load customers.", result);
    assert(result.adminCustomersSource === "sqlite" && result.mobileDatabaseCustomerQueryCount >= 1, "Mobile customers should prefer database-backed queries when available.", result);
    assert(result.adminReturnsStatus === 200, "Logged-in admin should load returns.", result);
    assert(result.adminReturnsSource === "sqlite" && result.mobileDatabaseReturnQueryCount >= 1, "Mobile returns should prefer database-backed queries when available.", result);
    assert(result.adminReturnsPagedStatus === 200 && result.adminReturnsPagedCount === 1 && result.adminReturnsPagedTotal >= 1 && result.adminReturnsPagedPageSize === 1 && result.adminReturnsPagedSummaryAmount >= 30 && result.mobileFilteredReturnQueryHasFilters, "Mobile returns endpoint should support paged database-backed filters and full-result summary metadata.", result);
    assert(result.scopedMobileCustomerNames.length === 1 && result.scopedMobileCustomerNames[0] === financeMobileCustomer, "Scoped HTTPS customer queries must only return customers assigned to authorized representatives.", result);
    assert(result.scopedMobileOrderReps.length > 0 && result.scopedMobileOrderReps.every((name) => name === financeMobileSalesRep), "Scoped HTTPS order queries must not leak another representative's orders.", result);
    assert(result.scopedMobileReturnReps.length === 1 && result.scopedMobileReturnReps.every((name) => name === financeMobileSalesRep), "Scoped HTTPS return queries must not leak another representative's returns.", result);
    assert(result.scopedMobileAllowedCreateStatus === 200 && result.scopedMobileAllowedCreateCustomer === financeMobileCustomer, "Scoped HTTPS users must be able to create orders for authorized customers.", result);
    assert(result.scopedMobileDeniedCreateStatus === 403, "Scoped HTTPS users must be denied when creating an order for another representative's customer.", result);
    assert(result.deniedMobileCustomersCount === 0 && result.deniedMobileOrdersCount === 0 && result.deniedMobileReturnsCount === 0, "An explicit empty mobile representative scope must deny every customer, order, and return query.", result);
    assert(["MFG-ACTIVE", "MFG-LEGACY-PAID", "MFG-LEGACY-UNPAID", "MFG-PENDING", "MFG-ZERO-PROCESSED"].every((orderNo) => result.financeOrderNos.includes(orderNo)), "Mobile orders should still return both pending and financial orders.", result);
    assert(result.mobilePendingFinancialActive === false && result.mobileLegacyUnpaidFinancialActive === false, "Pure pending mobile orders should not be financially active.", result);
    assert(result.mobileActiveFinancialActive === true && result.mobileActiveAccountingDate === "2026-06-15 09:00:00", "Mobile active orders should use first payment time as accounting date.", result);
    assert(result.mobileZeroProcessedFinancialActive === true && result.mobileZeroProcessedAccountingDate === "2026-06-20 14:30:00" && result.mobileZeroProcessedPaidAmount === 0 && result.mobileZeroProcessedArrearsAmount === 120 && result.mobileZeroProcessedPaymentRecordCount === 1 && result.mobileZeroProcessedPaymentAmount === 0, "Mobile zero processed collection orders should be financially active without paid amount.", result);
    assert(result.mobileFinanceCustomerOrderCount === 3 && result.mobileFinanceCustomerArrearsAmount === 330 && result.mobileFinanceCustomerLastOrderNo === "MFG-ZERO-PROCESSED" && result.mobileFinanceCustomerLastOrderDate === "2026-06-20 14:30:00", "Mobile customer summaries should match desktop financial-active rules.", result);
    assert(result.mobileFinanceReturnsCount === 1 && result.mobileFinanceReturnAmount === 30, "Mobile returns endpoint should expose return deductions for matching financial calculations.", result);
    assert(result.malformedPathStatus === 400 && !result.malformedPathError, "Malformed path should return 400 instead of hanging.", result);
    assert(result.malformedHostStatus === 400 && !result.malformedHostError, "Malformed Host should return 400 instead of hanging.", result);
    assert(result.hugeBodyStatus === 413 && !result.hugeBodyError, "Oversized JSON body should return 413 instead of hanging up.", result);
    assert(result.healthyAfterMalformedStatus === 200, "Mobile server should stay healthy after malformed requests.", result);
    assert(result.unhandledRejectionCount === 0, "Malformed requests should not create unhandled rejections.", result);
    assert(result.oldCustomerCatalogStatus === 401, "Disabled customer old token should be rejected.", result);
    assert(result.oldSalesRepOrdersStatus === 401, "Disabled sales rep old token should be rejected.", result);
    assert([401, 429].includes(result.disabledCustomerLoginStatus), "Disabled customer should not be able to log in again; the per-IP limiter may reject the request first.", result);

    console.log(JSON.stringify(result));
    console.log("MOBILE_REGRESSION_PASS");
  } finally {
    server.stop();
    fs.rmSync(securityRoot, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
