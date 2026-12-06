"use strict";

// Read-only dashboard boundary shared by the local live API and the
// background synchronizer.  The module intentionally accepts query functions
// instead of opening SQLite itself so the main process remains the owner of
// database access and existing SQL/statistics semantics.

const DASHBOARD_STAT_MODULES = Object.freeze([
  "inventorySituation",
  "inventoryWarn",
  "dailySales",
  "dailySalesItemSummary",
  "salesRanking",
  "salesRepStats",
  "merchandisingStats",
  "customerArrears",
  "customerAccounts",
  "commissionStats"
]);

function dashboardTimeContext(bootstrap = {}, now = new Date()) {
  const businessTimeZone = bootstrap.settings?.commissionBusinessTimeZone || 'Africa/Lagos';
  const referenceDate = require('./shared/business-time').businessDateTime(now, businessTimeZone).date;
  return { businessTimeZone, referenceDate };
}

const DASHBOARD_LIST_MODULES = Object.freeze([
  "mobileOrders",
  "mobileReturns",
  "mobileCustomers",
  "goodsManage",
  "inventoryMaintain",
  "stockHistory",
  "financeAnnualSummary",
  "financeBalances",
  "financeLedger",
  "auditLog"
]);

const DASHBOARD_MODULE_ALIASES = Object.freeze({
  orders: "mobileOrders",
  returns: "mobileReturns",
  customers: "mobileCustomers",
  goods: "goodsManage",
  inventory: "inventorySituation",
  inventoryWarn: "inventoryWarn",
  sales: "dailySales",
  salesItems: "dailySalesItemSummary",
  salesRanking: "salesRanking",
  salesReps: "salesRepStats",
  customerArrears: "customerArrears",
  customerAccounts: "customerAccounts",
  commissions: "commissionStats",
  finance: "financeAnnualSummary",
  inventoryMoves: "inventoryMaintain",
  stockHistory: "stockHistory",
  financeBalances: "financeBalances",
  financeLedger: "financeLedger",
  audit: "auditLog"
});

const REMOTE_DASHBOARD_ACTOR = Object.freeze({
  type: "user",
  id: 0,
  name: "cloud-owner",
  username: "cloud-owner",
  displayName: "Cloud dashboard owner",
  isAdmin: true,
  salesRepScope: null,
  capabilities: {
    canOrder: false,
    canViewOrders: true,
    canViewCustomers: true,
    canViewCommission: true
  }
});

function dashboardCompanyName(bootstrap = {}) {
  const settings = bootstrap.settings || {};
  const config = (bootstrap.configs || []).find((row) => String(row?.code || "").trim() === "company_name");
  return text(config?.value || settings.companyName || settings.company_name);
}

const SECRET_KEY = /password|secret|token|private|recovery|credential|authsalt|auth_salt|mobilepasswordhash|deviceprivate|privatejwk/i;

function text(value) {
  return String(value ?? "").trim();
}

function positiveInteger(value, fallback, maximum = 200) {
  const parsed = Math.trunc(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(maximum, parsed);
}

function dashboardModule(value) {
  const requested = text(value);
  const resolved = DASHBOARD_MODULE_ALIASES[requested] || requested;
  if (![...DASHBOARD_STAT_MODULES, ...DASHBOARD_LIST_MODULES].includes(resolved)) {
    const error = new Error("不支持的云端后台查询模块。");
    error.code = "DASHBOARD_MODULE_UNSUPPORTED";
    error.status = 400;
    throw error;
  }
  return resolved;
}

function dashboardFilters(filters = {}) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return {};
  const allowed = [
    "search", "startDate", "endDate", "month", "period", "periodMode", "metric",
    "categoryIds", "color", "salesRep", "exactSalesRep", "customer", "status", "year",
    "sortOrder", "dashboardView", "dashboardDate", "referenceDate", "arrearsOnly", "rankAnchor", "currencyCode"
  ];
  const result = {};
  for (const key of allowed) {
    if (filters[key] === undefined || filters[key] === null) continue;
    const value = text(filters[key]);
    if (value) result[key] = value.slice(0, key === "rankAnchor" ? 3100 : 200);
  }
  return result;
}

function stripDashboardSecrets(value, { includeContact = false } = {}) {
  if (Array.isArray(value)) return value.map((item) => stripDashboardSecrets(item, { includeContact }));
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    const financial=require('./shared/money-wire').fields.has(key)&&(typeof item==='number'||typeof item==='string'&&/^-?\d+(?:\.\d+)?$/.test(item));
    if (SECRET_KEY.test(key)&&!financial) continue;
    if(typeof item==='string'&&(/(?:Json|_json)$/i.test(key)||['before','after','detail'].includes(key)&&/^[\[{]/.test(item))){
      try{result[key]=JSON.stringify(stripDashboardSecrets(JSON.parse(item),{includeContact}));}catch{result[key]='[历史结构数据无法安全解析]';}continue;
    }
    if (!includeContact && /^(phone|mobile|address|contact|email)$/i.test(key)) continue;
    if (typeof item === "string" && /(?:json|payload|detail)/i.test(key)) {
      try {
        result[key] = JSON.stringify(stripDashboardSecrets(JSON.parse(item), { includeContact }));
        continue;
      } catch (_error) {
        // Non-JSON text is retained; the field-name checks above still apply.
      }
    }
    result[key] = stripDashboardSecrets(item, { includeContact });
  }
  return result;
}

function resultEnvelope(module, result, options = {}) {
  if(module==='auditLog'&&options.amountFormatVersion===2){
    const safe=stripDashboardSecrets(result||{},{includeContact:options.includeContact===true});
    result={...safe,amountFormatVersion:2,amountEncoding:'minor-integer',currencyCode:null,rows:(safe.rows||[]).map(row=>{
      const record={...row};for(const key of ['before','after','detail'])if(record[key]&&typeof record[key]==='object')record[key]=JSON.stringify(record[key]);return record;
    })};
  }
  if(options.amountFormatVersion===2 && result?.amountFormatVersion!==2)throw Object.assign(new Error('此经营后台入口尚未提供已核验的新版金额结果。'),{code:'DASHBOARD_MONEY_CONTRACT_PENDING',status:409});
  const includeContact = options.includeContact === true;
  const value = result?.amountFormatVersion === 2 ? require('./shared/money-wire').envelope(result,null) : result;
  const payload = stripDashboardSecrets(value || {}, { includeContact });
  return {
    module,
    queryVersion: 3,
    ...(value?.amountFormatVersion===2 ? {amountFormatVersion:2,amountEncoding:'decimal',currencyCode:value.currencyCode ?? null} : {}),
    referenceDate: options.timeContext?.referenceDate || dashboardTimeContext().referenceDate,
    businessTimeZone: options.timeContext?.businessTimeZone || 'Africa/Lagos',
    rows: Array.isArray(payload.rows) ? payload.rows : [],
    total: Number(payload.total || 0),
    page: Number(payload.page || options.page || 1),
    pageSize: Number(payload.pageSize || options.pageSize || 50),
    pageCount: Number(payload.pageCount || 1),
    anchorRank: Number(payload.anchorRank || 0),
    summary: payload.summary && typeof payload.summary === "object" ? payload.summary : {},
    source: payload.source || "sqlite",
    engine: payload.engine || "",
    generatedAt: new Date().toISOString()
  };
}

async function queryDashboardModule({
  module,
  filters = {},
  page = 1,
  pageSize = 50,
  queryDatabaseList,
  queryDatabaseStats,
  includeContact = false,
  amountFormatVersion = 1,
  timeContext = dashboardTimeContext()
} = {}) {
  const resolved = dashboardModule(module);
  const safePage = positiveInteger(page, 1, 1000000);
  const safePageSize = positiveInteger(pageSize, 50, 200);
  const safeFilters = dashboardFilters(filters);
  if (resolved === 'customerAccounts') safeFilters.referenceDate = timeContext.referenceDate;
  if(safeFilters.currencyCode&&resolved.startsWith('finance'))safeFilters.currency=safeFilters.currencyCode;
  if (DASHBOARD_STAT_MODULES.includes(resolved)) {
    if (typeof queryDatabaseStats !== "function") throw new Error("统计查询接口不可用。");
    const result = await queryDatabaseStats({
      module: resolved,
      page: safePage,
      pageSize: safePageSize,
      filters: safeFilters
    });
    return resultEnvelope(resolved, result, { page: safePage, pageSize: safePageSize, includeContact, amountFormatVersion, timeContext });
  }
  if (typeof queryDatabaseList !== "function") throw new Error("列表查询接口不可用。");
  const actor = ["mobileOrders", "mobileReturns", "mobileCustomers"].includes(resolved)
    ? REMOTE_DASHBOARD_ACTOR
    : undefined;
  const result = await queryDatabaseList({
    module: resolved,
    actor,
    page: safePage,
    pageSize: safePageSize,
    filters: safeFilters
  });
  return resultEnvelope(resolved, result, { page: safePage, pageSize: safePageSize, includeContact, amountFormatVersion, timeContext });
}

async function buildDashboardSummary({ queryDatabaseStats, filters = {}, includeContact = false, amountFormatVersion = 1, timeContext = dashboardTimeContext() } = {}) {
  if (typeof queryDatabaseStats !== "function") throw new Error("统计查询接口不可用。");
  const safeFilters = dashboardFilters(filters);
  const modules = ["inventorySituation", "inventoryWarn", "dailySales", "salesRanking", "customerArrears", "commissionStats"];
  const entries = await Promise.all(modules.map(async (module) => {
    try {
      const result = await queryDatabaseStats({ module, page: 1, pageSize: 12, filters: safeFilters });
      return [module, resultEnvelope(module, result, { page: 1, pageSize: 12, includeContact, amountFormatVersion, timeContext })];
    } catch (error) {
      return [module, { module, rows: [], total: 0, page: 1, pageSize: 12, pageCount: 1, summary: {}, source: "unavailable", errorCode: error?.code || "DASHBOARD_QUERY_FAILED" }];
    }
  }));
  return Object.fromEntries(entries);
}

function dashboardAllowedModules() {
  return {
    stats: [...DASHBOARD_STAT_MODULES],
    lists: [...DASHBOARD_LIST_MODULES]
  };
}

module.exports = {
  dashboardTimeContext,
  DASHBOARD_STAT_MODULES,
  DASHBOARD_LIST_MODULES,
  DASHBOARD_MODULE_ALIASES,
  REMOTE_DASHBOARD_ACTOR,
  dashboardModule,
  dashboardFilters,
  stripDashboardSecrets,
  queryDashboardModule,
  buildDashboardSummary,
  dashboardAllowedModules,
  dashboardCompanyName
};
