// Operate on the bounded, already sanitized mirror projection before paging.
// Never infer customer purchase windows from an incomplete order history.
import {queryMoneySnapshot} from './dashboard-money.js';
const DAILY_METRICS = [
  "orderCount", "quantity", "orderAmount", "payableAmount", "arrearsAmount",
  "paidAmount", "pastPayment", "totalReceived"
];

export function dashboardSyncSnapshotStatus(rows) {
  const snapshots = [];
  const obsoleteSnapshots = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const version = Number(row.queryVersion);
    const needsVersionTwo = row.module === "dailySales" || row.module === "customerAccounts";
    const obsolete = needsVersionTwo && (!Number.isSafeInteger(version) || version < 2);
    (obsolete ? obsoleteSnapshots : snapshots).push(row);
  }
  // 0.1.19 already calibrates missing projections, even when business revision
  // has not changed. Keep old projection metadata explicit without exposing
  // its business payload or deleting the read fallback before calibration.
  return { snapshots, obsoleteSnapshots, requiredProjectionVersion: 2 };
}

function amount(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

export function liveSupportsDashboardQuery(module, params, payload) {
  // v3 warning searches only cover names/categories, while the web search also
  // promises colors and sizes. Use the scoped mirror for that combined search.
  if (module === "inventoryWarn" && String(params.get("search") || "").trim() && Number(payload?.queryVersion || 0) < 4) return false;
  // Older desktops search individual name/category fields, so a formatted full
  // product name can incorrectly return an empty or incomplete live result.
  if (module === "goodsManage" && /\S\s+\S/.test(String(params.get("search") || "").trim()) && Number(payload?.queryVersion || 0) < 4) return false;
  if ((params.get("arrearsOnly") || params.get("rankAnchor")) && Number(payload?.queryVersion || 0) < 3) return false;
  if (Number(payload?.queryVersion || 0) >= 2) return true;
  if (module === "dailySales" && params.get("sortOrder") === "desc") return false;
  if (module === "customerAccounts" && params.get("dashboardView") === "customer") return false;
  return true;
}

export function dashboardSnapshotQuery(module, params, payload) {
  if(payload?.amountFormatVersion===2&&payload.amountEncoding==='decimal'&&Array.isArray(payload.rows))return queryMoneySnapshot(module,params,payload,dashboardSnapshotQuery);
  if (!payload || !Array.isArray(payload.rows)) return payload;
  let rows = payload.rows.filter((row) => row && typeof row === "object" && !Array.isArray(row));
  const truncated = payload.truncated === true || Number(payload.total || 0) > rows.length;
  let summary = payload.summary || {};
  let summaryComplete = payload.summaryComplete !== false;
  let queryNotice = "";
  const searchable = ["inventorySituation", "inventoryWarn", "goodsManage", "mobileOrders", "customerAccounts"];
  if (searchable.includes(module)) {
    const search = String(params.get("search") || "").trim().toLowerCase();
    if (search) rows = rows.filter((row) => [row.name, row.itemName, row.size, row.color, row.orderNo, row.customer, row.salesRep,
      ...(module === "goodsManage" ? [row.displayName, row.categoryName, row.id] : [])]
      .some((value) => String(value || "").toLowerCase().includes(search)));
    let catalogFiltered = false;
    if (module === "goodsManage") {
      const categoryIds = String(params.get("categoryIds") || "").split(/[\s,]+/).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
      if (categoryIds.length) { rows = rows.filter((row) => categoryIds.includes(Number(row.categoryId))); catalogFiltered = true; }
      for (const field of ["color", "status"]) {
        const value = String(params.get(field) || "").trim().toLowerCase();
        if (value) { rows = rows.filter((row) => String(row[field] || "").toLowerCase().includes(value)); catalogFiltered = true; }
      }
    }
    if (params.get("arrearsOnly") === "1") {
      if (module === "customerAccounts" && rows.some((row) => row.arrearsAmount == null)) return { ...payload, rows: [], total: 0, source: "unavailable",
        errorCode: "DASHBOARD_FILTER_REQUIRES_LIVE", queryNotice: "客户欠款筛选需要新版主电脑完成同步。" };
      rows = rows.filter((row) => amount(row.arrearsAmount ?? row.arrears) > 0);
    }
    if (search || catalogFiltered || params.get("arrearsOnly") === "1") {
      summaryComplete = !truncated;
      if (truncated) queryNotice = "筛选仅覆盖已同步记录，完整结果需要主电脑在线。";
      if (module === "inventorySituation" || module === "inventoryWarn") summary = { ...summary, total: rows.length, count: rows.length,
        stock: rows.reduce((sum, row) => sum + amount(row.stock ?? row.total), 0), value: rows.reduce((sum, row) => sum + amount(row.value), 0) };
      if (module === "goodsManage") summary = { total: rows.length };
    }
  }
  if (module === "salesRanking") {
    if (params.get("periodMode") && params.get("periodMode") !== "total") return { ...payload, rows: [], total: 0, source: "unavailable",
      errorCode: "DASHBOARD_FILTER_REQUIRES_LIVE", queryNotice: "周期排行正在等待新版销售镜像；可查看累计榜或连接主电脑。" };
    const search = String(params.get("search") || "").trim().toLowerCase();
    if (search) rows = rows.filter((row) => [row.name, row.size, row.color].some((value) => String(value || "").toLowerCase().includes(search)));
  }
  if (module === "dailySales") {
    if (params.get("salesRep") || params.get("exactSalesRep")) {
      return { ...payload, rows: [], total: 0, source: "unavailable",
        errorCode: "DASHBOARD_FILTER_REQUIRES_LIVE",
        queryNotice: "按销售代表筛选需要主电脑在线，并运行支持此查询的桌面版本。" };
    }
    const start = params.get("startDate") || "";
    const end = params.get("endDate") || "";
    if (start || end) {
      rows = rows.filter((row) => (!start || String(row.date || "") >= start) && (!end || String(row.date || "") <= end));
      summary = Object.fromEntries(DAILY_METRICS.map((key) => [key, rows.reduce((total, row) => total
        + amount(key === "totalReceived" ? row.totalReceived ?? (amount(row.paidAmount) + amount(row.pastPayment)) : row[key]), 0)]));
      summaryComplete = !truncated;
      if (truncated) queryNotice = "该周期的镜像记录不完整，汇总金额暂不可用；请连接主电脑获取完整数据。";
    }
    rows = rows.slice().sort((a, b) => params.get("sortOrder") === "desc"
      ? String(b.date).localeCompare(String(a.date)) : String(a.date).localeCompare(String(b.date)));
  }
  if (module === "customerAccounts" && params.get("dashboardView") === "customer") {
    rows = rows.slice().sort((a, b) =>
      amount(b.totalPurchaseAmount ?? b.orderAmount) - amount(a.totalPurchaseAmount ?? a.orderAmount)
      || amount(b.orderCount) - amount(a.orderCount)
      || String(a.name || "").localeCompare(String(b.name || ""))
      || amount(a.sourceCustomerId ?? a.id) - amount(b.sourceCustomerId ?? b.id));
    if (rows.some((row) => ["todayPurchaseAmount", "monthPurchaseAmount", "yearPurchaseAmount"].some((key) => row[key] == null))) {
      queryNotice = "当前桌面版本尚未同步各周期购买额，缺失金额显示为 —；更新桌面端并同步后可显示。";
    }
  }
  return { ...payload, rows, total: rows.length, reportedTotal: truncated ? Number(payload.total || rows.length) : rows.length,
    truncated, summary, summaryComplete, queryNotice, queryVersion: 2 };
}
