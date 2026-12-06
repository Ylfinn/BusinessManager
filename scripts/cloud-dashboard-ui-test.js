const resourceDiagnostics = {};
const { removeDir, finalizeTestResources, closeTestApplication, closeTestServer } = require("./test-paths");
const fs = require("fs");
const http = require("http");
const path = require("path");

const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "cloud", "dashboard", "dist");
const { chromium } = require(path.join(root, "vendor", "test-runner", "node_modules", "playwright"));

const VIEWPORTS = [
  { label: "mobile-320", width: 320, height: 568 },
  { label: "mobile-360", width: 360, height: 800 },
  { label: "mobile-390", width: 390, height: 844 },
  { label: "mobile-430", width: 430, height: 932 },
  { label: "mobile-boundary-767", width: 767, height: 1024 },
  { label: "tablet-768", width: 768, height: 1024 },
  { label: "tablet-landscape", width: 1024, height: 768 },
  { label: "landscape-short", width: 844, height: 390 },
  { label: "desktop-1280", width: 1280, height: 720 },
  { label: "desktop-1366", width: 1366, height: 768 },
  { label: "desktop-1440", width: 1440, height: 900 },
  { label: "desktop-1920", width: 1920, height: 1080 },
  { label: "desktop-2560", width: 2560, height: 1440 },
  { label: "desktop-4k", width: 3840, height: 2160 }
];

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(detail ? `${message}: ${JSON.stringify(detail)}` : message);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function contentType(file) {
  return ({
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png"
  })[path.extname(file).toLowerCase()] || "application/octet-stream";
}

function browserExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe")
  ].filter(Boolean);
  const executable = candidates.find((candidate) => fs.existsSync(candidate));
  assert(executable, "Chrome or Edge is required for the Dashboard UI regression test.");
  return executable;
}

function json(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch (_error) { return {}; }
}

function csv(response, body) {
  response.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": "attachment; filename=business-manager-export.csv",
    "cache-control": "no-store"
  });
  response.end(`\uFEFF${body}`);
}

function mockModuleData(module) {
  const modules = {
    dashboardBootstrap: { companyName: "测试商贸公司" },
    inventorySituation: {
      summary: { stock: 128, value: 26800 },
      rows: [{ name: "自然黑直发", size: "18寸", stock: 128, total: 128, warn: 10, value: 26800 }]
    },
    goodsManage: {
      rows: [
        { id: 1, categoryId: 10, name: "直发", displayName: "自然黑直发", categoryName: "自然", color: "黑色", size: "18寸", stock: 88, price: 200, warn: 10 },
        { id: 2, categoryId: 10, name: "直发", displayName: "自然黑直发", categoryName: "自然", color: "深棕", size: "18寸", stock: 40, price: 230, warn: 5 },
        ...Array.from({ length: 72 }, (_, index) => ({ id: 1000 + index, categoryId: 20, name: `库存商品${index + 1}`,
          displayName: `常规 库存商品${index + 1}`, categoryName: "常规", color: index % 2 ? "深棕" : "黑色", size: "20寸", stock: 0, price: 500, warn: 2 })),
        { id: 2000, categoryId: 30, name: "远端联想商品", displayName: "假发 远端联想商品", categoryName: "假发", color: "Purple", size: "22寸", stock: 0, price: 800, warn: 1 }
      ]
    },
    inventoryWarn: {
      summary: { total: 61, count: 61 },
      rows: [{ name: "深棕卷发", size: "20寸", color: "深棕", stock: 2, total: 2, warn: 5 },
        ...Array.from({ length: 60 }, (_, index) => ({ name: "预警商品" + (index + 1), size: "18寸", color: "黑色", stock: 0, warn: 2 }))]
    },
    dailySales: {
      summary: { orderAmount: 9860, payableAmount: 9860, currentArrears: 1200 },
      rows: [
        { date: "2025-12-31", orderCount: 1, quantity: 1, orderAmount: 2000, payableAmount: 2000, paidAmount: 2000 },
        ...Array.from({ length: 60 }, (_, index) => ({ date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
          orderCount: 1, quantity: 2, orderAmount: 100, payableAmount: 100, paidAmount: 100 })),
        { date: "2026-09-04", orderCount: 4, quantity: 16, orderAmount: 4260, payableAmount: 4260, paidAmount: 3900 },
        { date: "2026-09-05", orderCount: 5, quantity: 21, orderAmount: 5600, payableAmount: 5600, paidAmount: 5060 }
      ]
    },
    salesRanking: {
      rows: [
        { name: "自然黑直发 18寸", salesQty: 18 },
        { name: "深棕卷发 20寸", salesQty: 11 }
      ]
    },
    mobileOrders: {
      rows: [{ orderNo: "SO-20260905-001", orderDate: "2026-09-05", customer: "测试客户", salesRep: "业务员甲", payableAmount: 1200, paidAmount: 1000, arrearsAmount: 200, status: "部分收款" }]
    },
    mobileReturns: {
      rows: [{ returnNo: "RT-20260905-001", returnDate: "2026-09-05", customer: "测试客户", salesRep: "业务员甲", quantity: 1, deductionAmount: 80 }]
    },
    mobileCustomers: {
      rows: [{ name: "测试客户", salesRep: "业务员甲", orderCount: 8, arrearsAmount: 200, lastOrderDate: "2026-09-05" }]
    },
    customerAccounts: {
      summary: { referenceDate: "2026-09-05" },
      rows: [
        { name: "小额客户", salesRep: "业务员乙", orderCount: 2, totalPurchaseAmount: 10, todayPurchaseAmount: 0, monthPurchaseAmount: 5, yearPurchaseAmount: 10, arrearsAmount: 0 },
        ...Array.from({ length: 60 }, (_, index) => ({ name: "排行客户" + String(index + 1).padStart(2, "0"), salesRep: "业务员甲",
          orderCount: 3, todayPurchaseAmount: 10, monthPurchaseAmount: 100, yearPurchaseAmount: 500, totalPurchaseAmount: 1000 - index, arrearsAmount: index % 5 ? 0 : 100 })),
        { name: "大额客户", salesRep: "业务员甲", orderCount: 8, todayPurchaseAmount: 5600, monthPurchaseAmount: 9860, yearPurchaseAmount: 15860, totalPurchaseAmount: 19000, arrearsAmount: 1200 }
      ]
    },
    financeBalances: {
      rows: [{ name: "现金账户", currency: "CNY", balance: 8860, status: "正常" }]
    },
    commissionStats: {
      rows: [{ customer: "测试客户", period: "2026-09", base: 9860, commission: 296 }]
    }
  };
  return modules[module] || { rows: [] };
}

function createHarness(snapshotQuery, options = {}) {
  const requestCount = new Map();
  const unexpectedRequests = [];
  const queryRequests = [];
  const batchRequests = [];
  const exportRequests = [];
  const sessions = new Map();
  const refreshSessions = new Map();
  const challenges = new Map();
  const reauthenticatedTokens = new Set();
  const unavailableModules = new Set();
  const malformedModules = new Set();
  const dataOverrides = new Map();
  const controls = { activityDelayMs: 0, logoutDelayMs: 0, queryDelayMs: 0, exportBodyDelayMs: 0 };
  let challengeSequence = 0;
  let sessionSequence = 0;
  const count = (key) => requestCount.set(key, (requestCount.get(key) || 0) + 1);
  const createSession = (username) => {
    const accessToken = `ui-access-token-${++sessionSequence}`;
    const refreshToken = `ui-refresh-token-${sessionSequence}`;
    sessions.set(accessToken, { username });
    refreshSessions.set(refreshToken, { username, accessToken });
    return { accessToken, refreshToken, expiresIn: 3600 };
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const route = `${request.method || "GET"} ${url.pathname}`;
    count(route);

    if (url.pathname === "/favicon.ico") {
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/accounts/login-challenge") {
      const body = await readJson(request);
      const username = String(body.username || "");
      const challengeId = `ui-challenge-${++challengeSequence}`;
      challenges.set(challengeId, username);
      json(response, 200, {
        ok: true,
        challengeId,
        authKdf: "scrypt-v1",
        authSalt: Buffer.alloc(16, 7).toString("base64url")
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/accounts/login") {
      const body = await readJson(request);
      const username = challenges.get(String(body.challengeId || "")) || "";
      await delay(350);
      if (username === "bad-owner") {
        json(response, 200, { ok: false, error: { code: "INVALID_CREDENTIALS", message: "用户名或密码错误" } });
        return;
      }
      json(response, 200, {
        ok: true,
        account: { username },
        session: createSession(username)
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/sessions/refresh") {
      const body = await readJson(request);
      const session = refreshSessions.get(String(body.refreshToken || ""));
      if (!session) {
        json(response, 401, { ok: false, error: { code: "AUTH_REQUIRED", message: "会话已过期" } });
        return;
      }
      refreshSessions.delete(String(body.refreshToken));
      sessions.delete(session.accessToken);
      json(response, 200, { ok: true, session: createSession(session.username) });
      return;
    }

    const authorization = String(request.headers.authorization || "");
    const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const session = sessions.get(accessToken);
    if (url.pathname.startsWith("/v1/dashboard/") && !session) {
      request.resume();
      json(response, 401, { ok: false, error: { code: "AUTH_REQUIRED", message: "需要登录" } });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/dashboard/entry") {
      json(response, 200, { ok: true, dashboardUrl: `http://${request.headers.host}` });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/dashboard/bootstrap") {
      await delay(800);
      json(response, 200, {
        ok: true,
        account: { username: session.username, companyName: "测试商贸公司",...(options.amountFormatVersion===2?{amountFormatVersion:2,currencyCode:'USD',supportedCurrencies:['USD','NGN']}:{}) },
        // A legacy unfinished factor must not force MFA; the dedicated account below is enabled.
        mfa: session.username === "mfa-owner"
          ? { configured: true, enabled: true, verified: false }
          : { configured: true, enabled: false, verified: false },
        tenant: {
          source: "mirror",
          tunnelOnline: false,
          lastLocalRevision: 42,
          syncedRevision: 42,
          lastSyncedAt: "2026-09-05T02:00:00.000Z"
        }
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/dashboard/status") {
      json(response, 200, {
        ok: true,
        source: "mirror",
        tunnelOnline: false,
        lastLocalRevision: 42,
        syncedRevision: 42,
        lastSyncedAt: "2026-09-05T02:00:00.000Z",
        mfa: session.username === "mfa-owner"
          ? { configured: true, enabled: true, verified: false }
          : { configured: true, enabled: false, verified: false }
      });
      return;
    }

    if (["GET", "POST"].includes(request.method) && url.pathname === "/v1/dashboard/query-batch") {
      if (controls.queryDelayMs) await delay(controls.queryDelayMs);
      const body = request.method === "POST" ? await readJson(request) : null;
      const specs = body?.queries || String(url.searchParams.get("modules") || "").split(",").filter(Boolean).map((module) => ({ module }));
      const periods = {};
      if (body?.overview) {
        const anchor = controls.anchorDate || "2026-09-05";
        const selected = body.overview.period || anchor.slice(0, body.overview.mode === "day" ? 10 : body.overview.mode === "month" ? 7 : 4);
        const dates = [["day",anchor],["month",anchor.slice(0,7)],["year",anchor.slice(0,4)]];
        if (!dates.some(([mode,value])=>mode===body.overview.mode && value===selected)) dates.push([body.overview.mode,selected]);
        for (const [mode,value] of dates) {
          const startDate = mode === "day" ? value : mode === "month" ? value + "-01" : value + "-01-01";
          const endDate = mode === "day" ? value : mode === "year" ? value + "-12-31" : new Date(Date.UTC(Number(value.slice(0,4)),Number(value.slice(5)),0)).toISOString().slice(0,10);
          specs.push({ module:"dailySales", id:`period:${mode}:${value}`, filters:{startDate,endDate,sortOrder:"desc"},page:1,pageSize:200 });
        }
        specs.push({ module:"salesRanking",page:body.overview.rankingPage || 1,pageSize:50,filters:{rankAnchor:body.overview.rankAnchor || ""} });
      }
      const modules = [...new Set(specs.map((spec)=>spec.module))];
      const page = Math.max(1, Number(url.searchParams.get("page") || 1));
      const pageSize = Math.max(1, Number(url.searchParams.get("pageSize") || 50));
      batchRequests.push({ modules, page, pageSize, accessToken });
      const envelopes = {};
      for (const spec of specs) {
        const module = spec.module;
        const key = spec.id || module;
        const params = body ? new URLSearchParams(spec.filters || {}) : url.searchParams;
        let page = Math.max(1,Number(spec.page || params.get("page") || 1));
        const pageSize = Math.max(1,Number(spec.pageSize || params.get("pageSize") || 50));
        queryRequests.push({ ...Object.fromEntries(params), module, page: String(page), pageSize: String(pageSize), accessToken });
        if (unavailableModules.has(module)) {
          envelopes[module] = { ok: false, source: "unavailable", error: { code: "MODULE_UNAVAILABLE", message: `${["inventorySituation", "goodsManage"].includes(module) ? "库存" : module}服务暂时不可用` } };
          continue;
        }
        let moduleData = malformedModules.has(module) ? { rows: {} } : dataOverrides.get(module) || mockModuleData(module);
        if (module === "salesRanking" && Array.isArray(moduleData.rows)) {
          const search=String(params.get("search") || "").toLowerCase();
          const rows=moduleData.rows.filter(row=>!search || [row.name,row.size,row.color].some(value=>String(value||"").toLowerCase().includes(search)))
            .slice().sort((a,b)=>Number(b.salesQty)-Number(a.salesQty) || String(a.name).localeCompare(String(b.name))).map((row,index)=>({...row,rank:index+1}));
          const anchorRank=rows.findIndex(row=>JSON.stringify([row.name||"",row.size||"",row.color||""]) === params.get("rankAnchor"))+1;
          if(anchorRank) page=Math.floor((anchorRank-1)/pageSize)+1;
          moduleData={...moduleData,rows,anchorRank};
        }
        let pagination = { page, pageSize, pageCount: ["inventorySituation", "dailySales", "mobileOrders", "customerAccounts"].includes(module) ? 3 : 1,
          total: ["inventorySituation", "dailySales", "mobileOrders"].includes(module) ? pageSize * 3 : (moduleData.rows?.length || 0) };
        if (["dailySales", "customerAccounts", "inventoryWarn", "salesRanking", "goodsManage"].includes(module) && Array.isArray(moduleData.rows)) {
          moduleData = module === "salesRanking" ? moduleData : snapshotQuery(module, params, moduleData);
          const total = moduleData.rows.length;
          const pageCount = Math.max(1, Math.ceil(total / pageSize));
          const actualPage = Math.min(page, pageCount);
          pagination = { total, page: actualPage, pageSize, pageCount };
          moduleData = { ...moduleData, rows: moduleData.rows.slice((actualPage - 1) * pageSize, actualPage * pageSize) };
        }
        envelopes[key] = {
          ok: true,
          source: "mirror",
          localRevision: 44,
          syncedRevision: 42,
          lastSyncedAt: "2026-09-05T02:00:00.000Z",
          stale: true,
          data: { ...moduleData, ...pagination }
        };
        if (key.startsWith("period:")) { periods[key.slice(7)] = envelopes[key]; delete envelopes[key]; }
      }
      const mfa = session.username === "mfa-owner"
        ? { configured: true, enabled: true, verified: false }
        : { configured: true, enabled: false, verified: false };
      const versionBody=body?structuredClone(body):null;
      if(versionBody?.overview) delete versionBody.overview.rankAnchor;
      for(const spec of versionBody?.queries || []) if(spec.filters) delete spec.filters.rankAnchor;
      const version = require("crypto").createHash("sha256").update(JSON.stringify([versionBody?.queries,versionBody?.overview,[...dataOverrides], [...unavailableModules], [...malformedModules]])).digest("hex");
      const unchanged = body?.knownVersion === version;
      json(response, 200, {
        ok: true,
        version,
        unchanged,
        anchorDate: body?.overview ? controls.anchorDate || "2026-09-05" : "",
        overviewPeriods: periods,
        status: { source: "mirror", tunnelOnline: false, lastLocalRevision: 44, lastSyncedAt: "2026-09-05T02:00:00.000Z" },
        mfa,
        modules: unchanged ? undefined : envelopes
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/dashboard/security/reauth") {
      await readJson(request);
      reauthenticatedTokens.add(accessToken);
      json(response, 200, { ok: true, verifiedAt: "2026-09-05T02:10:00.000Z" });
      return;
    }

    if (request.method === "GET" && url.pathname.startsWith("/v1/dashboard/export/")) {
      const module = decodeURIComponent(url.pathname.slice("/v1/dashboard/export/".length));
      exportRequests.push({ module, limit: url.searchParams.get("limit") });
      if (!reauthenticatedTokens.has(accessToken)) {
        json(response, 428, { ok: false, error: { code: "DASHBOARD_PASSWORD_REAUTH_REQUIRED", message: "请重新验证密码" } });
        return;
      }
      if (controls.exportBodyDelayMs) {
        response.writeHead(200,{"content-type":"text/csv"});response.write("module,value\n");
        await delay(controls.exportBodyDelayMs);response.end(`${module},1\n`);return;
      }
      csv(response, `module,value\n${module},1\n`);
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/dashboard/security/activity") {
      if (controls.activityDelayMs) await delay(controls.activityDelayMs);
      json(response, 200, { ok: true, rows: [{ action: "dashboard-login", deviceLabel: "Chrome · Windows", createdAt: "2026-09-05T02:00:00.000Z" }] });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/dashboard/logout") {
      request.resume();
      if (controls.logoutDelayMs) await delay(controls.logoutDelayMs);
      sessions.delete(accessToken);
      json(response, 200, { ok: true });
      return;
    }

    if (url.pathname.startsWith("/v1/")) {
      request.resume();
      unexpectedRequests.push(route);
      json(response, 404, { ok: false, error: { code: "MOCK_ROUTE_MISSING", message: route } });
      return;
    }

    const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    let file = path.resolve(distDir, relative);
    if (!file.startsWith(`${distDir}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      file = path.join(distDir, "index.html");
    }
    response.writeHead(200, { "content-type": contentType(file), "cache-control": "no-store" });
    fs.createReadStream(file).pipe(response);
  });

  return { server, requestCount, unexpectedRequests, queryRequests, batchRequests, exportRequests, unavailableModules, malformedModules, dataOverrides, controls, sessions, refreshSessions };
}

async function waitForRequest(harness, route, minimum = 1, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while ((harness.requestCount.get(route) || 0) < minimum) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${route}`);
    await delay(20);
  }
}

function collectConsoleErrors(page, errors) {
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
}

async function submitLogin(page, origin, username, password = "Strong-pass-123") {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("[data-login-form]").waitFor({ state: "visible" });
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("[data-login]").click();
}

async function settleLayout(page) {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function verifySessionRecovery(context, origin, harness, screenshotDir) {
  let page, primaryError, primaryFailed = false;
  const errors = [];
  const tokenKey = "bm-dashboard-access-token";
  const refreshKey = "bm-dashboard-refresh-token";
  const refreshRoute = "POST /v1/sessions/refresh";
  const unauthorized = { status: 401, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "AUTH_REQUIRED", message: "会话已过期" } }) };
  const readTokens = () => page.evaluate(([access, refresh]) => ({ accessToken: sessionStorage.getItem(access), refreshToken: sessionStorage.getItem(refresh) }), [tokenKey, refreshKey]);
  const signIn = async (username) => {
    await page.locator("#username").fill(username);
    await page.locator("#password").fill("Strong-pass-123");
    await page.locator("[data-login]").click();
    await page.locator(".app-shell").waitFor({ state: "visible", timeout: 20_000 });
  };
  try {
    page = await context.newPage();
    collectConsoleErrors(page, errors);
    for (const withRefreshToken of [false, true]) {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.locator("[data-login-form]").waitFor();
      await page.evaluate(({ tokenKey, refreshKey, withRefreshToken }) => {
        sessionStorage.setItem(tokenKey, "expired-access-token");
        if (withRefreshToken) sessionStorage.setItem(refreshKey, "expired-refresh-token");
      }, { tokenKey, refreshKey, withRefreshToken });
      const refreshBefore = harness.requestCount.get(refreshRoute) || 0;
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator("[data-login-form]").waitFor({ state: "visible", timeout: 10_000 });
      assert((await page.getByRole("alert").innerText()).includes("会话已过期"), "Expired stored credentials must show a usable login screen, not remain on checking.");
      assert(await page.locator(".checking-card, .app-shell").count() === 0, "Expired sessions must remove the checking screen and business shell.");
      const tokens = await readTokens();
      assert(!tokens.accessToken && !tokens.refreshToken, "Expired credentials must be cleared from session storage.", tokens);
      assert((harness.requestCount.get(refreshRoute) || 0) === refreshBefore + Number(withRefreshToken), "An expired refresh token must be attempted only once.");
    }
    if (screenshotDir) {
      await page.locator('.login-card').evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
      assert(await page.locator('.login-card').evaluate(element => getComputedStyle(element).opacity) === '1', 'Expired-session login card must finish its entrance animation before capture.');
      await page.screenshot({ path: path.join(screenshotDir, "session-expired.png") });
    }

    // A renewable access token must recover in place without discarding the current account.
    await signIn("owner");
    const renewable = await readTokens();
    harness.sessions.delete(renewable.accessToken);
    const refreshBefore = harness.requestCount.get(refreshRoute) || 0;
    await page.locator(".hero-row h1").evaluate((node) => { node.dataset.sessionProbe = "pending"; });
    await page.locator("[data-refresh]").click();
    await page.waitForFunction(() => document.querySelector(".hero-row h1") && !document.querySelector(".hero-row h1").dataset.sessionProbe);
    const renewed = await readTokens();
    assert(renewed.accessToken && renewed.accessToken !== renewable.accessToken, "A valid refresh token must renew access without signing the user out.");
    assert((harness.requestCount.get(refreshRoute) || 0) === refreshBefore + 1, "Access renewal must use one refresh request.");

    harness.sessions.delete(renewed.accessToken);
    harness.refreshSessions.delete(renewed.refreshToken);
    await page.locator("[data-refresh]").click();
    await page.locator("[data-login-form]").waitFor();
    assert((await page.getByRole("alert").innerText()).includes("会话已过期"), "Expiration during an active view must return to login.");
    assert(await page.locator(".metric-card, .rank-row, .app-shell").count() === 0, "Expired sessions must discard cached business UI.");
    await signIn("next-owner");

    // Exercise both the initial 401 guard and the guard after an awaited refresh failure.
    for (const duringRefresh of [false, true]) {
      let releaseResponse;
      let requestStarted;
      const released = new Promise((resolve) => { releaseResponse = resolve; });
      const started = new Promise((resolve) => { requestStarted = resolve; });
      const activityUrl = `${origin}/v1/dashboard/security/activity?limit=20`;
      const heldUrl = duringRefresh ? `${origin}/v1/sessions/refresh` : activityUrl;
      if (duringRefresh) await page.route(activityUrl, (route) => route.fulfill(unauthorized), { times: 1 });
      await page.route(heldUrl, async (route) => {
        requestStarted();
        await released;
        await route.fulfill(unauthorized);
      }, { times: 1 });
      await page.locator(".sidebar [data-nav='security']").click();
      await page.getByRole("heading", { name: "设备与安全", exact: true }).waitFor();
      await started;
      const canceledRequest = page.waitForEvent("requestfailed", { predicate: request => request.url() === heldUrl });
      await page.locator(".danger-button[data-logout]").click();
      await page.locator("[data-login-form]").waitFor();
      await signIn(duringRefresh ? "after-refresh-owner" : "after-request-owner");
      const replacement = await readTokens();
      const afterLoginRefreshes = harness.requestCount.get(refreshRoute) || 0;
      releaseResponse();
      await canceledRequest;
      await settleLayout(page);
      const afterLateResponse = await readTokens();
      assert(afterLateResponse.accessToken === replacement.accessToken && afterLateResponse.refreshToken === replacement.refreshToken, "A late failure from the previous account must not clear or renew the replacement session.", { duringRefresh });
      assert(await page.locator(".app-shell").isVisible() && await page.locator("[data-login-form]").count() === 0, "A late failure must not sign the newly logged-in user out.");
      assert((harness.requestCount.get(refreshRoute) || 0) === afterLoginRefreshes, "A stale request must never refresh the replacement account's session.");
    }
    const unexpected = errors.filter((message) => !message.includes("status of 401 (Unauthorized)"));
    assert(unexpected.length === 0, "Session recovery must not emit unexpected browser errors.", unexpected);
  } catch (error) {
    primaryError = error; primaryFailed = true; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: primaryError, failed: primaryFailed, close: [() => page ? closeTestApplication(page) : undefined] });
  }
}

async function selectFilterOption(page, field, label) {
  await page.locator('[data-filter-select="' + field + '"]').click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

async function layoutMetrics(page) {
  return page.evaluate(() => {
    const visible = (node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const describe = (node) => {
      const rect = node.getBoundingClientRect();
      return {
        label: String(node.textContent || node.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 50),
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      };
    };
    const controls = [...document.querySelectorAll("button, a[href], input, select, textarea")].filter(visible).map(describe);
    const bottomNav = document.querySelector(".bottom-nav");
    const sidebar = document.querySelector(".sidebar");
    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      outsideControls: controls.filter((item) => item.left < -1 || item.right > innerWidth + 1),
      undersizedTouchTargets: controls.filter((item) => item.width < 43.5 || item.height < 43.5),
      bottomNavVisible: Boolean(bottomNav && visible(bottomNav)),
      bottomNavItems: bottomNav ? [...bottomNav.querySelectorAll("button")].filter(visible).length : 0,
      sidebarVisible: Boolean(sidebar && visible(sidebar)),
      appShellVisible: Boolean(document.querySelector(".app-shell") && visible(document.querySelector(".app-shell")))
    };
  });
}

async function verifyCompactWorkspace(context, origin, harness, screenshotDir, consoleErrors) {
  const strict = require("assert/strict");
  let page, primaryError, primaryFailed = false;
  const navigate = async (view, heading) => {
    const navigationView = view === "inventoryWarn" ? "inventory" : view;
    if (await page.locator(`.sidebar [data-nav="${navigationView}"]`).isVisible()) await page.locator(`.sidebar [data-nav="${navigationView}"]`).click();
    else if (await page.locator(`.bottom-nav [data-nav="${navigationView}"]`).count()) await page.locator(`.bottom-nav [data-nav="${navigationView}"]`).click();
    else { await page.locator("[data-more]").click(); await page.locator(`.more-sheet [data-nav="${navigationView}"]`).click(); }
    if (view === "inventoryWarn") await page.locator('[data-inventory-view="inventoryWarn"]').click();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector(".module-loading") && !document.querySelector(".refresh-status")?.textContent.includes("正在"));
    await settleLayout(page);
  };
  try {
    page = await context.newPage();
    collectConsoleErrors(page, consoleErrors);
    await page.setViewportSize({ width: 1366, height: 768 });
    await submitLogin(page, origin, "owner");
    await page.locator(".app-shell").waitFor();
    await selectFilterOption(page, "refresh-mode", "手动刷新");
    await navigate("inventory", "库存");
    strict.deepEqual(await page.locator('[headers="inventory-col-color"]').allTextContents().then((values) => values.slice(0, 2)), ["黑色", "深棕"]);
    strict.deepEqual(await page.locator('[headers="inventory-col-stock"]').allTextContents().then((values) => values.slice(0, 2)), ["88", "40"], "Same-name/same-size colors must never show the combined 128 stock.");
    strict.deepEqual(await page.locator('[headers="inventory-col-value"]').allTextContents().then((values) => values.slice(0, 2)), ["17,600", "9,200"], "Each color must use its own stock and price.");
    strict.equal(await page.locator('[data-goods-id="2000"]').count(), 0, "The suggestion fixture must begin outside the visible page.");
    const input = page.locator("[data-goods-search]");
    await input.fill("远端");
    await page.getByRole("option", { name: /远端联想商品/ }).waitFor();
    assert(harness.queryRequests.some((query) => query.module === "goodsManage" && query.search === "远端"), "Suggestions must query the server instead of filtering the current inventory page.");
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "inventory-suggestions.png") });
    await page.getByRole("option", { name: /远端联想商品/ }).click();
    await page.waitForFunction(() => document.querySelector('[data-goods-id="2000"]') && document.querySelectorAll('[headers="inventory-col-name"]').length === 1);
    strict.equal(await input.inputValue(), "远端联想商品");
    strict.equal(harness.queryRequests.at(-1).categoryIds, "30", "Suggestion selection must keep the selected product's category scope.");
    await page.locator('[data-list-reset="inventory"]').click();
    await page.waitForFunction(() => document.querySelector('[data-goods-id="1"]'));
    await input.fill("直发");
    await page.getByRole("option", { name: /自然黑直发/ }).waitFor();
    await input.press("ArrowDown");
    await input.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll('[headers="inventory-col-name"]').length === 2);
    strict.equal(await page.getByRole("listbox", { name: "系统商品建议" }).count(), 0);
    await page.locator('[data-list-reset="inventory"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[headers="inventory-col-name"]').length === 50);

    // Slow responses from an earlier query must not overwrite the next input.
    harness.controls.queryDelayMs = 350;
    const oldSuggestionRequest = page.waitForRequest((request) => request.method() === "GET" && request.url().includes("search="));
    await input.fill("远端");
    await oldSuggestionRequest;
    await input.fill("直发");
    await page.getByRole("option", { name: /自然黑直发/ }).waitFor();
    strict.equal(await page.getByRole("option", { name: /远端联想商品/ }).count(), 0, "Late suggestions must not replace the current query.");
    await input.press("Escape");
    strict.equal(await page.getByRole("listbox", { name: "系统商品建议" }).count(), 0, "Escape must dismiss suggestions without submitting the search.");
    harness.controls.queryDelayMs = 0;
    await page.locator('[data-list-reset="inventory"]').click();
    await settleLayout(page);

    await navigate("orders", "订单");
    const liveAt = "2026-09-08T03:12:34.000Z";
    await page.route("**/v1/dashboard/query-batch", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      strict.ok(body.modules?.goodsManage, "The live timestamp fixture must replace a real inventory response.");
      body.modules.goodsManage.source = "live";
      body.modules.goodsManage.stale = false;
      body.modules.goodsManage.data.generatedAt = liveAt;
      body.status.source = "live";
      body.status.tunnelOnline = true;
      await route.fulfill({ response, json: body });
    }, { times: 1 });
    await navigate("inventory", "库存");
    const liveLabel = await page.evaluate(value => new Date(value).toLocaleString("zh-CN", { hour12: false }), liveAt);
    assert((await page.locator('.sync-chip').innerText()).includes("实时数据 · " + liveLabel), "The header must show the live query time instead of the older mirror timestamp.");
    assert((await page.locator('.table-caption').innerText()).includes(liveLabel), "The inventory caption must agree with the actual live data time.");

    const viewports = [
      { width: 320, height: 568 }, { width: 430, height: 932 }, { width: 768, height: 1024 },
      { width: 1024, height: 768 }, { width: 1180, height: 820 }, { width: 1280, height: 720 },
      { width: 1536, height: 864 }, { width: 1920, height: 1080 }
    ];
    const views = [["overview","经营概览"],["inventory","库存"],["inventoryWarn","库存预警"],["sales","销售分析"],["orders","订单"],
      ["returns","退货"],["customers","客户"],["finance","财务"],["commission","佣金"],["security","设备与安全"]];
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      for (const [view, heading] of views) {
        await navigate(view, heading);
        const metrics = await layoutMetrics(page);
        assert(metrics.documentOverflow <= 1 && metrics.bodyOverflow <= 1, `${view} ${viewport.width}: the page must not overflow horizontally.`, metrics);
        assert(metrics.outsideControls.length === 0, `${view} ${viewport.width}: all controls must remain within the viewport.`, metrics.outsideControls);
        if (viewport.width <= 767) assert(metrics.undersizedTouchTargets.length === 0, `${view} ${viewport.width}: touch controls must remain at least 44px.`, metrics.undersizedTouchTargets);
        strict.equal(await page.locator('.topbar [data-filter-select="refresh-mode"]').count(), 1, "Every page must keep one refresh selector in the topbar.");
        strict.equal(await page.locator('.page [data-refresh-mode]').count(), 0, "The page body must not duplicate global refresh controls.");
        if(view==="security") {
          const logout=await page.locator('.security-account [data-logout]').boundingBox();
          const activity=await page.locator('.security-workspace>.activity-panel').boundingBox();
          assert(activity.y>=logout.y+logout.height,'Security activity must appear below the logout control, not in a parallel column.',{logout,activity});
        }
        if (view === "sales" || view === "overview") {
          const chart = await page.locator('.trend-chart').boundingBox();
          const dimensions = await page.locator('.trend-chart').evaluate((svg) => ({ width: svg.getBoundingClientRect().width, viewBox: Number(svg.getAttribute('viewBox').split(' ')[2]) }));
          assert(chart.height <= 232 && Math.abs(dimensions.width - dimensions.viewBox) <= 2, "Charts must fit the actual width without scaling up text or consuming the whole screen.", { chart, dimensions });
        }
        if (viewport.width >= 1180) {
          const refresh = await page.locator('[data-filter-select="refresh-mode"]').boundingBox();
          const source = await page.locator('.sync-chip').boundingBox();
          assert(refresh.x + refresh.width <= source.x + 1, "The refresh selector must sit to the left of the data-source indicator.");
          if (view === "overview") {
            const period = await page.locator('[data-overview-form]').boundingBox();
            const title = await page.locator('.overview-period-head h2').boundingBox();
            assert(period.x > title.x + title.width && Math.abs(period.y - title.y) < 30, "Period controls must share the section heading row.");
          }
        }
        if (screenshotDir && viewport.width === 1536) await page.screenshot({ path: path.join(screenshotDir, `compact-${view}-desktop.png`) });
        if (screenshotDir && viewport.width === 430 && ["overview","inventory","customers"].includes(view)) await page.screenshot({ path: path.join(screenshotDir, `compact-${view}-phone.png`) });
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await navigate("sales", "销售分析");
    await page.locator('[data-trend-label]').last().click();
    const selectedTrend = await page.locator('.trend-selection').innerText();
    await page.setViewportSize({ width: 1024, height: 768 });
    await settleLayout(page);
    strict.equal(await page.locator('.trend-selection').innerText(), selectedTrend, "Resizing a chart must preserve the inspected date.");
    await page.locator('[data-refresh]').click();
    await page.waitForFunction(() => !document.querySelector('.refresh-status')?.textContent.includes('正在'));
    strict.equal(await page.locator('.trend-selection').innerText(), selectedTrend, "Refreshing data must retain the inspected date.");
    await page.locator('[data-trend-label]').first().click();
    assert((await page.locator('.trend-selection').innerText()) !== selectedTrend, "Resized chart points must remain interactive.");
    for (const [module, view, title, row, indices] of [
      ["financeBalances", "finance", "财务", { name:"零余额账户", currency:"CNY", balance:0, currentBalance:999, status:"正常" }, [2]],
      ["commissionStats", "commission", "佣金", { customer:"零金额客户", period:"2026-09", base:0, commissionBase:999, commission:0, earnedAmount:888 }, [2,3]]
    ]) {
      const before = harness.dataOverrides.get(module);
      try {
        harness.dataOverrides.set(module, { rows:[row] });
        await navigate(view, title);
        for (const index of indices) strict.equal(await page.locator(`[headers="${module}-col-${index}"]`).innerText(), "0", "An explicit zero must not fall back to a historical or compatibility amount.");
      } finally { if (before) harness.dataOverrides.set(module,before); else harness.dataOverrides.delete(module); }
    }
    await navigate("security", "设备与安全");
    await page.locator("[data-mfa-enable]").click();
    await page.locator("#security-password").fill("keep-security-draft");
    await selectFilterOption(page, "refresh-mode", "每 60 秒");
    strict.equal(await page.locator("#security-password").inputValue(), "keep-security-draft", "Moving the refresh selector must not let mode changes erase sensitive form drafts.");
    await selectFilterOption(page, "refresh-mode", "智能刷新");
  } catch (error) {
    primaryError = error; primaryFailed = true; throw error;
  } finally {
    harness.controls.queryDelayMs = 0;
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: primaryError, failed: primaryFailed, close: [() => page ? closeTestApplication(page) : undefined] });
  }
}

if (require.main === module) (async () => {
  assert(fs.existsSync(path.join(distDir, "index.html")), "Dashboard dist is missing; run the Dashboard build before this UI test.");

  const { dashboardSnapshotQuery } = await import("../cloud/worker/src/dashboard-query.js");
  const screenshotDir = process.env.BUSINESS_MANAGER_DASHBOARD_SCREENSHOTS;
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
  const harness = createHarness(dashboardSnapshotQuery);
  let browser, context, page, origin;
  const consoleErrors = [];

  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    await new Promise((resolve, reject) => {
      harness.server.once('error', reject);
      harness.server.listen(0, "127.0.0.1", () => { harness.server.off('error', reject); resolve(); });
    });
    const address = harness.server.address();
    origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true, executablePath: browserExecutable() });
    context = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: "block" });
    page = await context.newPage();
    collectConsoleErrors(page, consoleErrors);
    if (process.argv.includes("--compact-only")) {
      await verifyCompactWorkspace(context, origin, harness, screenshotDir, consoleErrors);
      assert(harness.unexpectedRequests.length === 0, "Compact QA made unexpected requests.", harness.unexpectedRequests);
      assert(consoleErrors.length === 0, "Compact QA emitted browser errors.", consoleErrors);
      successArgs = [`CLOUD_DASHBOARD_COMPACT_WORKSPACE_PASS ${origin}`];
      return;
    }
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator("[data-login-form]").waitFor({ state: "visible" });

    const password = page.locator("#password");
    const passwordToggle = page.locator("[data-password-toggle='password']");
    await password.fill("Strong-pass-123");
    await password.evaluate((input) => input.setSelectionRange(2, 8));
    const toggleBox = await passwordToggle.boundingBox();
    assert(toggleBox && toggleBox.width >= 43.5 && toggleBox.height >= 43.5, "Password visibility control must provide a 44px click target.", toggleBox);
    await passwordToggle.click();
    assert(await password.getAttribute("type") === "text", "Password eye must reveal the password.");
    assert(await password.inputValue() === "Strong-pass-123", "Password eye must preserve the password value.");
    assert(await passwordToggle.getAttribute("aria-label") === "隐藏密码", "Visible password state must expose the correct accessible label.");
    const revealedSelection = await password.evaluate((input) => ({
      active: document.activeElement === input,
      start: input.selectionStart,
      end: input.selectionEnd
    }));
    assert(revealedSelection.active && revealedSelection.start === 2 && revealedSelection.end === 8, "Password eye must preserve focus and selection.", revealedSelection);
    await passwordToggle.click();
    assert(await password.getAttribute("type") === "password", "Second password-eye click must hide the password again.");
    assert(await passwordToggle.getAttribute("aria-label") === "显示密码", "Hidden password state must restore the accessible label.");

    await page.evaluate(() => {
      window.__dashboardUiPhaseHistory = [];
      const capture = () => {
        window.__dashboardUiPhaseHistory.push({
          checking: Boolean(document.querySelector(".checking-card")),
          app: Boolean(document.querySelector(".app-shell")),
          mfa: Boolean(document.querySelector("#mfa-code")),
          at: performance.now()
        });
      };
      capture();
      new MutationObserver(capture).observe(document.querySelector("#app"), { childList: true, subtree: true });
    });

    await page.locator("#username").fill("owner");
    await page.locator("[data-login]").click();
    await page.locator(".checking-card").waitFor({ state: "visible" });
    assert(await page.locator(".app-shell").count() === 0, "Dashboard shell must not render while login is being checked.");
    await waitForRequest(harness, "GET /v1/dashboard/bootstrap");
    await page.waitForTimeout(120);
    assert(await page.locator(".checking-card").isVisible(), "Checking screen must remain visible while bootstrap authorization is pending.");
    assert(await page.locator(".app-shell").count() === 0, "Dashboard shell must not flash while bootstrap authorization is pending.");

    await page.locator(".app-shell").waitFor({ state: "visible", timeout: 20_000 });
    await page.getByRole("heading", { name: "经营概览", exact: true }).waitFor({ state: "visible" });
    assert(await page.locator("#mfa-code").count() === 0, "An unfinished but disabled MFA factor must not gate password login.");
    assert((await page.locator(".brand").innerText()).includes("测试商贸公司"), "Password login must enter the correct company Dashboard.");
    assert((await page.locator(".metric-card").first().innerText()).includes("128"), "Dashboard must render mocked business data after password login.");

    await selectFilterOption(page, "refresh-mode", "每 60 秒");
    assert(await page.evaluate(() => localStorage.getItem("bm-dashboard-refresh-mode")) === "60", "The styled refresh selector must apply and persist the chosen interval.");
    await selectFilterOption(page, "refresh-mode", "智能刷新");

    const history = await page.evaluate(() => window.__dashboardUiPhaseHistory || []);
    const checkingIndex = history.findIndex((entry) => entry.checking);
    const appIndex = history.findIndex((entry) => entry.app);
    assert(checkingIndex >= 0 && appIndex > checkingIndex, "The state transition must pass through checking before Dashboard rendering.", history);
    assert(!history.some((entry) => entry.checking && entry.app), "Checking and Dashboard shells must never coexist.", history);
    assert(!history.some((entry) => entry.mfa), "Password-only account must never flash the MFA screen.", history);

    await page.setViewportSize({ width: 390, height: 844 });
    await settleLayout(page);
    const mobileNav = page.locator(".bottom-nav");
    await mobileNav.waitFor({ state: "visible" });
    assert(await mobileNav.locator("button").count() === 5, "Mobile Dashboard must expose exactly five bottom-navigation actions.");
    const mobileNavLabels = await mobileNav.locator("button span").allInnerTexts();
    assert(JSON.stringify(mobileNavLabels) === JSON.stringify(["总览", "库存", "销售", "订单", "更多"]), "Mobile bottom navigation must expose the four primary modules and More.", mobileNavLabels);
    const more = mobileNav.locator("[data-more]");
    await more.click();
    assert(await more.getAttribute("aria-expanded") === "true", "More button must expose its expanded state.");
    const moreSheet = page.getByRole("dialog", { name: "更多业务入口" });
    await moreSheet.waitFor({ state: "visible" });
    const moreLabels = await moreSheet.locator(".more-item span").allInnerTexts();
    assert(JSON.stringify(moreLabels) === JSON.stringify(["退货", "客户", "财务", "佣金", "安全"]), "More sheet must contain all secondary modules.", moreLabels);
    const moreTargets = await moreSheet.locator("button").evaluateAll((nodes) => nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return { label: node.textContent.trim(), width: rect.width, height: rect.height };
    }));
    assert(moreTargets.every((item) => item.width >= 43.5 && item.height >= 43.5), "More-sheet actions must be at least 44px in both dimensions.", moreTargets);
    await page.locator(".more-backdrop").click({ position: { x: 1, y: 1 } });
    await moreSheet.waitFor({ state: "detached" });

    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await settleLayout(page);
      const metrics = await layoutMetrics(page);
      assert(metrics.viewport.width === viewport.width && metrics.viewport.height === viewport.height, `${viewport.label} viewport must apply.`, metrics);
      assert(metrics.appShellVisible, `${viewport.label} must keep the Dashboard visible.`, metrics);
      assert(metrics.documentOverflow <= 1 && metrics.bodyOverflow <= 1, `${viewport.label} must not create page-level horizontal overflow.`, metrics);
      assert(metrics.outsideControls.length === 0, `${viewport.label} controls must remain inside the viewport.`, metrics.outsideControls);
      if (viewport.width <= 767) {
        assert(metrics.bottomNavVisible && metrics.bottomNavItems === 5, `${viewport.label} must use the five-item mobile bottom navigation.`, metrics);
        assert(!metrics.sidebarVisible, `${viewport.label} must hide the desktop sidebar.`, metrics);
        assert(metrics.undersizedTouchTargets.length === 0, `${viewport.label} visible controls must provide 44px touch targets.`, metrics.undersizedTouchTargets);
      } else {
        assert(!metrics.bottomNavVisible, `${viewport.label} must not show the mobile navigation.`, metrics);
        assert(metrics.sidebarVisible, `${viewport.label} must show the tablet/desktop sidebar.`, metrics);
      }
    }

    const initialBatch = harness.batchRequests[0];
    const initialInventoryQuery = harness.queryRequests.find((item) => item.module === "inventorySituation");
    assert(JSON.stringify(initialBatch?.modules) === JSON.stringify(["inventorySituation", "inventoryWarn", "dailySales", "salesRanking"]), "Initial Dashboard load must use one overview-only batch.", initialBatch);
    assert(!harness.queryRequests.some((item) => item.module === "mobileOrders"), "Initial overview must not fan out to hidden modules.", harness.queryRequests);
    assert(initialInventoryQuery?.page === "1" && initialInventoryQuery?.pageSize === "50", "Overview batch must use the same bounded page size as paged detail views.", initialInventoryQuery);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('[data-metric-target="inventoryWarn"]').click();
    await page.getByRole("heading", { name: "库存预警", exact: true }).waitFor({ state: "visible" });
    await page.waitForFunction(() => !document.querySelector(".module-loading"));
    assert(await page.locator('[headers="inventoryWarn-col-0"]').first().innerText() === "深棕卷发", "Warning card must open the warning-product query.");
    assert(await page.locator('.sidebar [data-nav="inventory"]').getAttribute("aria-current") === "page", "Warning details must stay under Inventory navigation.");
    await page.locator('[data-page-module="inventoryWarn"]').last().click();
    await page.waitForFunction(() => document.querySelector('[headers="inventoryWarn-col-0"]')?.textContent === "预警商品50");
    assert(harness.queryRequests.at(-1)?.module === "inventoryWarn" && harness.queryRequests.at(-1)?.page === "2", "Warning pagination must stay on its own query module.");
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.locator('.bottom-nav [data-nav="inventory"]').getAttribute("aria-current") === "page");
    const warningsLayout = await layoutMetrics(page);
    assert(warningsLayout.documentOverflow <= 1 && warningsLayout.outsideControls.length === 0, "Warning details must fit phone screens.", warningsLayout);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "inventory-warning-mobile.png") });
    await page.locator('[data-inventory-view="inventory"]').click();
    await page.waitForFunction(() => document.querySelector('[headers="inventory-col-name"]')?.textContent === "自然黑直发");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('.sidebar [data-nav="overview"]').click();
    await page.waitForFunction(() => !document.querySelector(".module-loading"));
    await page.locator('[data-metric-target="inventory"]').focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "库存", exact: true }).waitFor({ state: "visible" });
    await page.locator('.sidebar [data-nav="overview"]').click();
    await page.waitForFunction(() => !document.querySelector(".module-loading"));
    await page.locator('[data-overview-mode="year"]').click();
    await page.locator('[data-metric-target="sales"]').click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-09-05");
    assert(await page.locator('[name="startDate"]').inputValue() === "2026-01-01"
      && await page.locator('[name="endDate"]').inputValue() === "2026-12-31", "Sales card must carry the selected overview period.");
    await page.locator('.sidebar [data-nav="overview"]').click();
    await page.waitForFunction(() => !document.querySelector(".module-loading"));
    await page.locator('[data-overview-mode="day"]').click();

    // Exercise the actual period/filter/ranking controls against paged mirror data.
    await page.setViewportSize({ width: 1280, height: 900 });
    assert(await page.locator(".metric-card.green strong").innerText() === "5,600", "Default overview must show the last synced day's amount.");
    await page.locator('[data-overview-mode="month"]').click();
    assert(await page.locator(".metric-card.green strong").innerText() === "9,860", "Month tab must show its complete summary.");
    await page.locator('[data-overview-mode="year"]').click();
    assert(await page.locator(".metric-card.green strong").innerText() === "15,860", "Year tab must include dates outside the first sales page.");
    await page.locator('[data-filter-select="overview-mode"]').click();
    const dropdown = page.getByRole("listbox", { name: "自定义周期" });
    await dropdown.waitFor({ state: "visible" });
    assert(await dropdown.evaluate((node) => getComputedStyle(node).borderRadius) === "14px", "Filter choices must use the desktop rounded popover.");
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "dropdown-desktop.png") });
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    assert(await page.locator("#overview-mode").inputValue() === "month", "Custom select must support keyboard selection.");
    await page.locator('[data-filter-calendar="overview-period"]').click();
    await page.locator('[data-period="2026-09"]').click();
    assert(await page.locator("#overview-period").inputValue() === "2026-09", "Month picker must bind the selected month.");
    await selectFilterOption(page, "overview-mode", "某年");
    await page.locator('[data-filter-calendar="overview-period"]').click();
    await page.locator('[data-period="2025"]').click();
    await page.locator("[data-overview-form] button[type=submit]").click();
    await page.waitForFunction(() => document.querySelector(".metric-card.green strong")?.textContent === "2,000");
    await selectFilterOption(page, "overview-mode", "某日");
    await page.locator("[data-open-sales-trend]").click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2025-12-31");
    assert(await page.locator('[name="startDate"]').inputValue() === "2025-01-01"
      && await page.locator('[name="endDate"]').inputValue() === "2025-12-31",
      "Unapplied overview picker edits must not change the period carried by the displayed trend.");
    await page.locator(".sidebar [data-nav='overview']").click();
    await page.waitForFunction(() => document.querySelector("#overview-period") && !document.querySelector(".module-loading"));
    await page.locator('[data-filter-calendar="overview-period"]').click();
    assert(await page.locator("#overview-period").getAttribute("type") === "text", "Date fields must not invoke the browser's native picker.");
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "calendar-desktop.png") });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 320, height: 568 });
    await settleLayout(page);
    await page.locator('[data-filter-calendar="overview-period"]').click();
    await page.locator("[data-filter-popover]").waitFor({ state: "visible" });
    const calendarBounds = await page.locator("[data-filter-popover]").boundingBox();
    assert(calendarBounds.x >= 0 && calendarBounds.x + calendarBounds.width <= 320 && calendarBounds.y >= 0
      && calendarBounds.y + calendarBounds.height <= 568, "Calendar popup must fit a 320px phone screen.", calendarBounds);
    const dayTargets = await page.locator(".filter-calendar-day").evaluateAll((nodes) => nodes.map((node) => {
      const rect = node.getBoundingClientRect(); return { width: rect.width, height: rect.height };
    }));
    assert(dayTargets.every((rect) => rect.width >= 43.5 && rect.height >= 43.5), "Phone calendar days must remain large enough to tap.", dayTargets);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "calendar-mobile.png") });
    await page.keyboard.press("Escape");
    assert(await page.locator("[data-filter-popover]").count() === 0, "Escape must dismiss the calendar.");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('[data-filter-calendar="overview-period"]').click();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    assert(await page.locator("#overview-period").inputValue() === "2026-09-06", "Calendar arrow keys must move the focused day before selection.");
    await page.locator("#overview-period").fill("2026-02-30");
    assert(!await page.locator("#overview-period").evaluate((node) => node.checkValidity()), "Manual date entry must reject nonexistent calendar days.");
    await page.locator("#overview-period").fill("2028-02-29");
    assert(await page.locator("#overview-period").evaluate((node) => node.checkValidity()), "Manual date entry must accept leap days in leap years.");
    await page.locator("#overview-period").fill("2026-09-06");
    assert(await page.locator("#overview-period").evaluate((node) => node.checkValidity()), "Date inputs must not inherit numeric year bounds.");
    await page.locator("[data-overview-form] button[type=submit]").click();
    await page.waitForFunction(() => document.querySelector(".metric-card.green strong")?.textContent === "0");
    harness.controls.queryDelayMs = 950;
    await page.evaluate(() => {
      window.__salesTransition = [];
      new MutationObserver(() => {
        if (document.querySelector('[data-sales-filter]')) window.__salesTransition.push({
          points: document.querySelectorAll(".trend-point").length,
          rows: document.querySelectorAll('[headers="sales-col-date"]').length,
          loading: Boolean(document.querySelector('[data-sales-loading]')),
          scrollY
        });
      }).observe(document.querySelector("#app"), { childList: true, subtree: true });
    });
    await page.locator("[data-open-sales-trend]").scrollIntoViewIfNeeded();
    await page.locator("[data-open-sales-trend]").click();
    await page.waitForTimeout(150);
    assert(await page.locator(".trend-point").count() === 0 && await page.locator('[headers="sales-col-date"]').count() === 0,
      "Entering a filtered sales view must never flash the overview's unfiltered chart or rows.");
    assert(await page.locator("[data-sales-loading]").isVisible(), "The sales view must show a loading state until the matching query completes.");
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "sales-loading.png") });
    await page.locator("[data-sales-loading]").waitFor({ state: "detached" });
    assert(await page.locator(".trend-point").count() === 0);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "sales-empty.png") });
    assert(await page.evaluate(() => scrollY) < 2, "Navigating from the overview chart must keep the sales filters at the top.");
    const transition = await page.evaluate(() => window.__salesTransition);
    assert(transition.every((entry) => entry.points === 0 && entry.rows === 0), "No intermediate render may expose a different filter's results.", transition);
    harness.controls.queryDelayMs = 0;
    await page.locator(".sidebar [data-nav='overview']").click();
    await page.locator('[data-overview-mode="day"]').waitFor({ state: "visible" });
    await page.waitForFunction(() => !document.querySelector(".module-loading"));
    await page.locator('[data-overview-mode="day"]').click();

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, "overview-desktop.png") });
    }
    await page.locator("[data-open-sales-trend]").click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-09-05");
    assert(await page.locator('[name="startDate"]').inputValue() === "2026-09-05", "Overview trend details must carry the selected period into sales filters.");
    await page.locator("[data-sales-reset]").click();
    await page.locator('[data-page-module="dailySales"]').last().waitFor({ state: "visible" });
    await page.locator('[data-page-module="dailySales"]').last().click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-01-12");
    await page.locator('[name="startDate"]').fill("2026-01-01");
    await page.locator('[name="endDate"]').fill("2026-01-10");
    await selectFilterOption(page, "metric", "销售数量");
    await page.locator("[data-sales-filter] button[type=submit]").click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-01-10");
    assert(await page.locator('[headers="sales-col-date"]').count() === 10, "Date filters must update both the chart and the table.");
    const filteredRequest = harness.queryRequests.filter((item) => item.module === "dailySales").at(-1);
    assert(filteredRequest.startDate === "2026-01-01" && filteredRequest.endDate === "2026-01-10" && filteredRequest.sortOrder === "desc" && filteredRequest.page === "1",
      "Applying filters must reset pagination and forward the complete query.", filteredRequest);
    await page.locator("[data-trend-label]").last().click();
    assert((await page.locator(".trend-selection").innerText()).includes("2026-01-10：2 · 订单 1 笔 · 数量 2"), "Chart points must expose usable detail on click.");
    harness.controls.queryDelayMs = 550;
    await page.locator('[name="startDate"]').fill("2026-01-01");
    await page.locator('[name="endDate"]').fill("2026-01-02");
    await page.locator("[data-sales-filter] button[type=submit]").click();
    await page.locator("[data-sales-loading]").waitFor({ state: "visible" });
    await page.locator('[name="startDate"]').fill("2026-01-10");
    await page.locator('[name="endDate"]').fill("2026-01-12");
    await page.locator("[data-sales-filter] button[type=submit]").click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-01-12");
    assert(await page.locator('[headers="sales-col-date"]').count() === 3, "A newer filter must be queued and replace the in-flight query without losing the user's request.");
    harness.controls.queryDelayMs = 0;
    await page.locator('[name="startDate"]').fill("2026-02-01");
    await page.locator("[data-sales-filter] button[type=submit]").click();
    assert((await page.locator(".error-banner").innerText()).includes("开始日期不能晚于结束日期"), "Reversed date ranges must be rejected.");
    await page.locator("[data-sales-reset]").click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-09-05");
    await page.locator('[name="salesRep"]').fill("业务员甲");
    await page.locator("[data-sales-filter] button[type=submit]").click();
    await page.locator(".module-alert").waitFor({ state: "visible" });
    assert((await page.locator(".module-alert").innerText()).includes("按销售代表筛选需要主电脑在线"), "Offline representative filtering must not show company-wide data as filtered results.");
    assert(await page.locator('[headers="sales-col-date"]').count() === 0);
    await page.locator("[data-sales-reset]").click();
    await page.waitForFunction(() => document.querySelector('[headers="sales-col-date"]')?.textContent === "2026-09-05");
    await page.setViewportSize({ width: 390, height: 844 });
    await settleLayout(page);
    const salesLayout = await layoutMetrics(page);
    assert(salesLayout.documentOverflow <= 1 && salesLayout.outsideControls.length === 0, "Sales filters and chart must fit a phone viewport.", salesLayout);
    if (screenshotDir) {
      await page.locator(".trend-surface").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(screenshotDir, "sales-mobile.png") });
    }
    harness.dataOverrides.set("dailySales", { rows: [
      { date: "2026-09-04", orderCount: -1, quantity: 0, orderAmount: -100, payableAmount: -100 },
      { date: "2026-09-05", orderCount: 1, quantity: 0, orderAmount: 50, payableAmount: 0 }
    ] });
    await page.locator("[data-refresh]").click();
    await page.waitForFunction(() => document.querySelectorAll("[data-trend-label]").length === 2);
    await page.locator("[data-trend-label]").last().click();
    assert((await page.locator(".trend-selection").innerText()).startsWith("2026-09-05：0"), "A real zero receivable must not fall back to the order amount.");
    assert((await page.locator(".trend-legend").innerText()).includes("峰值 0"), "Zero-valued charts must not invent a peak of one.");
    const pointPositions = await page.locator("[data-trend-label]").evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute("cy"))));
    const chartHeight = Number((await page.locator(".trend-chart").getAttribute("viewBox")).split(" ")[3]);
    assert(pointPositions.every((y) => Number.isFinite(y) && y >= 0 && y <= chartHeight), "Negative adjustments must stay inside the chart.");
    harness.dataOverrides.delete("dailySales");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator(".sidebar [data-nav='customers']").click();
    await page.waitForFunction(() => document.querySelector('[headers="customer-col-name"]')?.textContent === "大额客户");
    assert(await page.locator('[headers="customer-col-day"]').first().innerText() === "5,600");
    await page.locator('[data-page-module="customerAccounts"]').last().click();
    await page.waitForFunction(() => document.querySelector('[headers="customer-col-rank"]')?.textContent === "51");
    assert(await page.locator('[headers="customer-col-name"]').first().innerText() === "排行客户50", "Customer rank and order must remain global across pages.");
    await page.locator('[data-page-module="customerAccounts"]').first().click();
    await page.waitForFunction(() => document.querySelector('[headers="customer-col-rank"]')?.textContent === "1");
    await page.setViewportSize({ width: 390, height: 844 });
    await settleLayout(page);
    const customerLayout = await layoutMetrics(page);
    assert(customerLayout.documentOverflow <= 1 && customerLayout.outsideControls.length === 0, "Customer purchase columns must become readable phone cards.", customerLayout);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "customers-mobile.png") });
    await selectFilterOption(page, "arrearsOnly", "有欠款");
    const arrearsResponse = page.waitForResponse((response) => response.url().endsWith("/v1/dashboard/query-batch"));
    await page.locator('[data-list-filter="customers"] button[type="submit"]').click();
    await arrearsResponse;
    await settleLayout(page);
    assert(harness.queryRequests.at(-1)?.arrearsOnly === "1", "The styled arrears selector must submit its value to the paged server query.");
    await page.locator('[data-list-reset="customers"]').click();
    await page.waitForFunction(() => document.querySelector('[headers="customer-col-name"]')?.textContent === "大额客户");
    harness.dataOverrides.set("customerAccounts", { rows: [{ name: "旧版客户", orderCount: 2, orderAmount: 300 }] });
    await page.locator("[data-refresh]").click();
    await page.waitForFunction(() => document.querySelector('[headers="customer-col-name"]')?.textContent === "旧版客户");
    assert(await page.locator('[headers="customer-col-day"]').innerText() === "—", "Missing legacy purchase windows must not be rendered as zero.");
    assert((await page.locator(".module-alert").innerText()).includes("缺失金额"));
    assert((await page.locator(".customer-amount-help").innerText()).includes("无需在设置中开启"), "Customer amount columns must explain that no display setting is required.");
    await page.locator(".customer-amount-help summary").click();
    assert((await page.locator(".customer-amount-help").innerText()).includes("缺少主电脑设备签名"), "Customer help must explain the desktop connection issue behind missing amounts.");
    harness.dataOverrides.delete("customerAccounts");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator(".sidebar [data-nav='overview']").click();
    await page.waitForFunction(() => document.querySelector(".metric-card.green strong")?.textContent === "5,600");
    harness.dataOverrides.set("dailySales", { ...mockModuleData("dailySales"), total: 365, truncated: true });
    await page.locator("[data-refresh]").click();
    await page.waitForFunction(() => document.querySelector(".metric-card.green strong")?.textContent === "—");
    assert((await page.locator(".overview-period-summary").innerText()).includes("镜像记录不完整"), "Incomplete period summaries must be visibly unavailable.");
    harness.dataOverrides.delete("dailySales");
    await page.locator("[data-refresh]").click();
    await page.waitForFunction(() => document.querySelector(".metric-card.green strong")?.textContent === "5,600");

    // One unavailable module must remain visibly unavailable rather than becoming a plausible zero.
    await page.setViewportSize({ width: 1280, height: 720 });
    harness.unavailableModules.add("inventorySituation");
    harness.unavailableModules.add("goodsManage");
    const inventoryRequestCount = harness.queryRequests.filter((item) => item.module === "inventorySituation").length;
    await page.locator("[data-refresh]").click();
    await page.waitForFunction(() => document.querySelector(".metric-card.blue strong")?.textContent?.trim() === "—");
    assert(harness.queryRequests.filter((item) => item.module === "inventorySituation").length > inventoryRequestCount, "Refresh must request inventory again before showing unavailable state.");
    const unavailableCard = await page.locator(".metric-card.blue").innerText();
    assert(unavailableCard.includes("数据暂不可用") && !unavailableCard.split(/\r?\n/).includes("0"), "Unavailable inventory must show an explicit status instead of zero.", unavailableCard);
    await page.locator(".sidebar [data-nav='inventory']").click();
    await page.locator(".module-alert").waitFor({ state: "visible" });
    assert((await page.locator(".module-alert").innerText()) === "库存服务暂时不可用", "Unavailable module detail must explain the failure.");
    assert((await page.locator(".table-wrap .empty").innerText()).includes("明细暂不可用"), "Unavailable module table must not claim there are simply no rows.");
    harness.unavailableModules.delete("inventorySituation");
    harness.unavailableModules.delete("goodsManage");

    // Inventory and daily sales must expose real paging, and each navigation fetches only the active module.
    await page.locator("[data-refresh]").click();
    await page.locator("[data-page-module='goodsManage'][data-page='2']").waitFor({ state: "visible" });
    const inventoryBatchBefore = harness.batchRequests.length;
    await page.locator("[data-page-module='goodsManage'][data-page='2']").click();
    await page.waitForFunction(() => document.querySelector(".pagination [role='status']")?.textContent?.includes("第 2 / 2 页"));
    const inventoryPageBatch = harness.batchRequests.slice(inventoryBatchBefore).find((item) => item.modules.includes("goodsManage") && item.page === 2);
    assert(JSON.stringify(inventoryPageBatch?.modules) === JSON.stringify(["goodsManage"]), "Inventory paging must request individual product variants.", inventoryPageBatch);
    await page.locator(".sidebar [data-nav='sales']").click();
    await page.locator("[data-page-module='dailySales'][data-page='2']").waitFor({ state: "visible" });
    assert((await page.locator(".freshness-banner").innerText()).includes("相差 2 个版本"), "Mirror mode must display a prominent revision-gap warning.");

    // A malformed module response must become an explicit unavailable state instead of throwing in render().
    harness.malformedModules.add("mobileReturns");
    await page.locator(".sidebar [data-nav='returns']").click();
    await page.locator(".module-alert").waitFor({ state: "visible" });
    assert((await page.locator(".module-alert").innerText()).includes("数据格式无效"), "Malformed rows must be isolated as a module error.");
    harness.malformedModules.delete("mobileReturns");

    // Export must step up with the account password, then retry the original export.
    await page.locator(".sidebar [data-nav='orders']").click();
    await page.getByRole("heading", { name: "订单", exact: true }).waitFor({ state: "visible" });
    await page.locator("[data-export='mobileOrders']").waitFor({ state: "visible" });
    const exportRoute = "GET /v1/dashboard/export/mobileOrders";
    const exportCountBefore = harness.requestCount.get(exportRoute) || 0;
    await page.locator("[data-export='mobileOrders']").click();
    const reauthDialog = page.getByRole("dialog", { name: "重新验证密码" });
    await reauthDialog.waitFor({ state: "visible" });
    assert((harness.requestCount.get(exportRoute) || 0) === exportCountBefore + 1, "First export attempt must reach the server before password step-up.");
    await reauthDialog.locator("#reauth-password").fill("Strong-pass-123");
    const reauthBefore = harness.requestCount.get("POST /v1/dashboard/security/reauth") || 0;
    const downloadPromise = page.waitForEvent("download", { timeout: 20_000 });
    await reauthDialog.locator("[data-reauth-confirm]").click();
    const download = await downloadPromise;
    assert(download.suggestedFilename().endsWith(".csv"), "Successful stepped-up export must produce a CSV download.", download.suggestedFilename());
    await reauthDialog.waitFor({ state: "detached" });
    assert((harness.requestCount.get("POST /v1/dashboard/security/reauth") || 0) === reauthBefore + 1, "Export step-up must verify the password once.");
    assert((harness.requestCount.get(exportRoute) || 0) === exportCountBefore + 2, "Export must retry exactly once after successful password verification.");
    assert(harness.exportRequests.slice(-1)[0]?.limit === "10000", "Dashboard export must explicitly request the 10,000-row limit.", harness.exportRequests.slice(-2));

    // A rejected password must keep the username for correction and clear the secret.
    const errorPage = await context.newPage();
    collectConsoleErrors(errorPage, consoleErrors);
    await submitLogin(errorPage, origin, "bad-owner", "Wrong-pass-123");
    await errorPage.getByRole("alert").waitFor({ state: "visible", timeout: 20_000 });
    assert(await errorPage.locator("#username").inputValue() === "bad-owner", "Failed login must retain the entered username.");
    assert(await errorPage.locator("#password").inputValue() === "", "Failed login must clear the password.");
    assert((await errorPage.getByRole("alert").innerText()).includes("用户名或密码错误"), "Failed login must explain the credential error.");
    await errorPage.close();

    await verifySessionRecovery(context, origin, harness, screenshotDir);

    // An enabled factor must stop at MFA and must never expose the app shell first.
    const mfaPage = await context.newPage();
    collectConsoleErrors(mfaPage, consoleErrors);
    await mfaPage.goto(origin, { waitUntil: "domcontentloaded" });
    await mfaPage.locator("[data-login-form]").waitFor({ state: "visible" });
    await mfaPage.evaluate(() => {
      window.__enabledMfaHistory = [];
      const capture = () => window.__enabledMfaHistory.push({
        checking: Boolean(document.querySelector(".checking-card")),
        app: Boolean(document.querySelector(".app-shell")),
        mfa: Boolean(document.querySelector("#mfa-code"))
      });
      capture();
      new MutationObserver(capture).observe(document.querySelector("#app"), { childList: true, subtree: true });
    });
    await mfaPage.locator("#username").fill("mfa-owner");
    await mfaPage.locator("#password").fill("Strong-pass-123");
    await mfaPage.locator("[data-login]").click();
    await mfaPage.locator("#mfa-code").waitFor({ state: "visible", timeout: 20_000 });
    await mfaPage.waitForTimeout(150);
    const enabledMfaHistory = await mfaPage.evaluate(() => window.__enabledMfaHistory || []);
    assert(enabledMfaHistory.some((entry) => entry.checking) && enabledMfaHistory.some((entry) => entry.mfa), "Enabled MFA flow must transition from checking to the code screen.", enabledMfaHistory);
    assert(!enabledMfaHistory.some((entry) => entry.app), "Enabled MFA flow must never flash the Dashboard shell.", enabledMfaHistory);
    assert(await mfaPage.locator(".app-shell").count() === 0, "Enabled MFA account must remain outside the Dashboard until code verification.");
    await mfaPage.locator("#mfa-code").fill("123");
    await mfaPage.locator("[data-mfa]").click();
    assert((await mfaPage.locator("[data-mfa-code-error]").innerText()).includes("完整的 6 位"), "Short MFA codes must show an inline recovery message.");
    await mfaPage.close();

    const oldRanking=harness.dataOverrides.get("salesRanking");
    const rankingFixture={rows:Array.from({length:125},(_,index)=>({name:`验收商品${String(index).padStart(3,"0")}`,size:"18",color:"黑",salesQty:200-index,salesAmount:1000-index}))};
    harness.dataOverrides.set("salesRanking",rankingFixture);
    const rankingPage=await context.newPage();
    await submitLogin(rankingPage,origin,"owner");
    await rankingPage.locator(".app-shell").waitFor();
    await rankingPage.locator('[data-overview-mode="day"]').click();
    await rankingPage.waitForFunction(()=>!document.querySelector('.module-loading'));
    harness.controls.anchorDate='2026-09-06';
    await rankingPage.locator('[data-refresh]').click();
    await rankingPage.waitForFunction(()=>document.querySelector('.metric-card.green small')?.textContent.includes('2026-09-06'));
    assert(await rankingPage.locator('#overview-period').inputValue()==='2026-09-06','Quick periods must follow the new business day rather than retain yesterday.');
    harness.controls.anchorDate='2026-09-05';
    await rankingPage.locator('[data-refresh]').click();
    await rankingPage.waitForFunction(()=>document.querySelector('.metric-card.green small')?.textContent.includes('2026-09-05'));
    await rankingPage.locator("[data-ranking-expand]").click();
    await rankingPage.waitForFunction(()=>!document.querySelector(".module-loading"));
    await rankingPage.locator("[data-ranking-more]").click();
    await rankingPage.waitForFunction(()=>document.querySelector(".ranking-scroll")?.scrollTop > 3000);
    assert(await rankingPage.locator("[data-ranking-more]").isEnabled(),"Load more must re-enable after the next ranking page arrives.");
    const rankAnchor=await rankingPage.locator(".ranking-scroll").evaluate((scroll)=>{
      const top=scroll.getBoundingClientRect().top;
      const row=[...scroll.querySelectorAll('[data-rank-key]')].find(item=>item.getBoundingClientRect().bottom>top);
      return {key:row.dataset.rankKey,offset:row.getBoundingClientRect().top-top};
    });
    rankingFixture.rows.find(row=>row.name===JSON.parse(rankAnchor.key)[0]).salesQty=9999;
    await rankingPage.locator("[data-refresh]").click();
    await rankingPage.waitForFunction((anchor)=>{
      const scroll=document.querySelector('.ranking-scroll');
      const row=[...scroll.querySelectorAll('[data-rank-key]')].find(item=>item.dataset.rankKey===anchor.key);
      return row && row.querySelector('b').textContent==='1' && Math.abs(row.getBoundingClientRect().top-scroll.getBoundingClientRect().top-anchor.offset)<2;
    },rankAnchor);
    if(screenshotDir) await rankingPage.screenshot({path:path.join(screenshotDir,"ranking-expanded.png")});
    await rankingPage.close();
    if(oldRanking) harness.dataOverrides.set("salesRanking",oldRanking); else harness.dataOverrides.delete("salesRanking");

    // Accelerate the scheduler, while keeping the production state machine intact.
    const autoPage = await context.newPage();
    collectConsoleErrors(autoPage, consoleErrors);
    await autoPage.addInitScript(() => {
      const nativeSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (handler, timeout, ...args) => nativeSetTimeout(handler, [60_000,120_000,300_000].includes(timeout) ? 800 : timeout, ...args);
    });
    await submitLogin(autoPage, origin, "owner");
    await autoPage.locator(".app-shell").waitFor({ state: "visible", timeout: 20_000 });
    await autoPage.locator(".hero-row h1").evaluate((node) => { node.dataset.stableRefresh = "1"; });
    const batchBeforeAuto = harness.requestCount.get("POST /v1/dashboard/query-batch") || 0;
    await waitForRequest(harness, "POST /v1/dashboard/query-batch", batchBeforeAuto + 1, 10_000);
    await autoPage.waitForTimeout(180);
    assert(await autoPage.locator(".hero-row h1").getAttribute("data-stable-refresh") === "1", "Unchanged automatic refresh must leave the rendered business content intact.");
    await autoPage.waitForFunction(()=>document.querySelector('.refresh-status')?.textContent.includes('300 秒'),null,{timeout:12000});
    await autoPage.locator('.sidebar [data-nav="inventory"]').click();
    await autoPage.waitForFunction(()=>!document.querySelector('.module-loading'));
    const beforeDraftInventory=harness.dataOverrides.get('goodsManage');
    harness.dataOverrides.set('goodsManage',{rows:[{id:3000,name:'刷新验收商品',size:'18',color:'黑色',stock:321,price:50,warn:1}]});
    harness.controls.queryDelayMs=500;
    const draftResponse=autoPage.waitForResponse(response=>response.url().includes('/v1/dashboard/query-batch'));
    const beforeDraftRequests=harness.requestCount.get('POST /v1/dashboard/query-batch') || 0;
    await waitForRequest(harness,'POST /v1/dashboard/query-batch',beforeDraftRequests+1,10000);
    const draftInput=autoPage.locator('[data-list-filter="inventory"] [name="search"]');
    await draftInput.fill('未提交的筛选条件');
    await draftResponse;
    assert(await draftInput.inputValue()==='未提交的筛选条件','An in-flight refresh must not erase an active draft.');
    await draftInput.press('Tab');
    await autoPage.waitForFunction(()=>document.querySelector('[headers="inventory-col-name"]')?.textContent==='刷新验收商品');
    assert(await draftInput.inputValue()==='未提交的筛选条件','Deferred painting must preserve drafts after focus leaves.');
    await selectFilterOption(autoPage, "refresh-mode", "手动刷新");
    const manualRequests=harness.requestCount.get('POST /v1/dashboard/query-batch') || 0;
    await autoPage.waitForTimeout(1700);
    assert((harness.requestCount.get('POST /v1/dashboard/query-batch') || 0)===manualRequests,'Manual mode must stop scheduled requests.');
    harness.controls.queryDelayMs=0;
    if(beforeDraftInventory) harness.dataOverrides.set('goodsManage',beforeDraftInventory); else harness.dataOverrides.delete('goodsManage');
    await selectFilterOption(autoPage, "refresh-mode", "智能刷新");
    harness.controls.activityDelayMs = 900;
    await autoPage.locator(".sidebar [data-nav='security']").click();
    await autoPage.getByRole("heading", { name: "设备与安全", exact: true }).waitFor({ state: "visible" });
    await autoPage.locator("[data-mfa-enable]").click();
    const securityPassword = autoPage.locator("#security-password");
    await securityPassword.fill("keep-this-input");
    const statusWhileEditing = harness.requestCount.get("GET /v1/dashboard/status") || 0;
    await autoPage.waitForTimeout(1_750);
    assert(await securityPassword.inputValue() === "keep-this-input", "Automatic refresh ticks must not discard an open security form's password input.");
    assert(await securityPassword.inputValue() === "keep-this-input", "A late security-activity response must not redraw and clear an open security form.");
    assert((harness.requestCount.get("GET /v1/dashboard/status") || 0) === statusWhileEditing, "Automatic refresh must pause while a security action form is open.");
    await autoPage.close();

    // Logout must clear local UI immediately while revocation continues in the background.
    await page.locator(".sidebar [data-nav='orders']").click();
    const downloadsAfterLogout=[];const onDownload=download=>downloadsAfterLogout.push(download);
    page.on("download",onDownload);
    harness.controls.exportBodyDelayMs=1000;
    const pendingExportCount=harness.requestCount.get("GET /v1/dashboard/export/mobileOrders")||0;
    await page.locator("[data-export='mobileOrders']").click();
    await waitForRequest(harness,"GET /v1/dashboard/export/mobileOrders",pendingExportCount+1);
    await page.locator(".sidebar [data-nav='security']").click();
    await page.getByRole("heading", { name: "设备与安全", exact: true }).waitFor({ state: "visible" });
    const logoutBefore = harness.requestCount.get("POST /v1/dashboard/logout") || 0;
    harness.controls.logoutDelayMs = 500;
    await page.locator(".danger-button[data-logout]").click();
    await page.locator("[data-login-form]").waitFor({ state: "visible" });
    await waitForRequest(harness, "POST /v1/dashboard/logout", logoutBefore + 1);
    assert((harness.requestCount.get("POST /v1/dashboard/logout") || 0) === logoutBefore + 1, "Logout must start one bounded server revocation request.");
    await page.waitForTimeout(1200);
    assert(downloadsAfterLogout.length===0,"Logout must cancel a pending CSV body before any file is downloaded.");
    page.off("download",onDownload);harness.controls.exportBodyDelayMs=0;

    await verifyCompactWorkspace(context, origin, harness, screenshotDir, consoleErrors);

    // A first controlled offline reload must have the complete static shell, including hashed JS/CSS.
    let swContext, swError, swFailed = false;
    const swErrors = [];
    try {
      swContext = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "allow" });
      const swPage = await swContext.newPage();
      collectConsoleErrors(swPage, swErrors);
      await swPage.goto(origin, { waitUntil: "networkidle" });
      await swPage.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), null, { timeout: 20_000 });
      await swContext.setOffline(true);
      await swPage.reload({ waitUntil: "domcontentloaded" });
      await swPage.locator("[data-login-form]").waitFor({ state: "visible", timeout: 10_000 });
      assert(!swErrors.some((message) => /MIME|Failed to fetch dynamically imported module/i.test(message)), "Offline shell must not return HTML for a missing script.", swErrors);
    } catch (error) {
      swError = error; swFailed = true; throw error;
    } finally {
      await finalizeTestResources({ diagnostics: resourceDiagnostics, error: swError, failed: swFailed, close: [() => swContext ? closeTestApplication(swContext) : undefined] });
    }

    assert(harness.unexpectedRequests.length === 0, "Dashboard UI test made unhandled mock API requests.", harness.unexpectedRequests);
    const unexpectedConsoleErrors = consoleErrors.filter((message) => !message.includes("status of 428 (Precondition Required)"));
    assert(unexpectedConsoleErrors.length === 0, "Dashboard UI must not emit unexpected browser console or page errors.", unexpectedConsoleErrors);
    successArgs = [`CLOUD_DASHBOARD_UI_TEST_PASS ${origin} ${VIEWPORTS.length}_viewports`];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => context ? closeTestApplication(context) : undefined, () => browser ? closeTestApplication(browser) : undefined, () => closeTestServer(harness.server)],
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

module.exports = { createHarness, browserExecutable };
