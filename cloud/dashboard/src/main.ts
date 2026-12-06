import "./styles.css";
import "./workspace.css";
import sharedMoney from "../../../src/shared/money.js";
import { scrypt } from "scrypt-js";
import { mountFilterControls, setPeriodControlKind, hasOpenFilterPopover } from "./filter-controls";
import { mountGoodsSuggestions } from "./goods-suggestions";

type Source = "live" | "mirror" | "unavailable" | "mixed";
type Envelope = {
  ledgerGeneration?: string;
  ok?: boolean;
  source?: Source;
  localRevision?: number;
  syncedRevision?: number;
  lastSyncedAt?: string | null;
  dataAt?: string | null;
  checkedAt?: string | null;
  stale?: boolean;
  data?: any;
  error?: { code?: string; message?: string; detail?: any };
};

const app = document.querySelector<HTMLDivElement>("#app")!;
const tokenKey = "bm-dashboard-access-token";
const refreshKey = "bm-dashboard-refresh-token";
const state = {
  token: sessionStorage.getItem(tokenKey) || "",
  refreshToken: sessionStorage.getItem(refreshKey) || "",
  phase: (sessionStorage.getItem(tokenKey) ? "checking" : "login") as "login" | "checking" | "mfa" | "error" | "app",
  active: "overview",
  summary: {} as Record<string, Envelope>,
  salesDataKey: "",
  pages: {} as Record<string, number>,
  status: null as (Envelope & { tunnelOnline?: boolean; lastLocalRevision?: number; lastSyncedAt?: string | null }) | null,
  loading: false,
  error: "",
  notice: "",
  companyName: "",
  amountFormatVersion: 1,
  currencyCode: 'NGN',
  supportedCurrencies: ['NGN'] as string[],
  username: "",
  loginUsername: "",
  mfa: null as { configured?: boolean; enabled?: boolean; verified?: boolean; recent?: boolean; pending?: boolean; verifiedAt?: string | null } | null,
  mfaSetupSecret: "",
  mfaSetupId: "",
  activity: [] as Array<{ action?: string; module?: string | null; source?: string | null; deviceLabel?: string; createdAt?: string }>,
  activityLoaded: false,
  securityAction: "" as "" | "enable" | "disable",
  securityReauthed: false,
  pendingExport: "",
  moreOpen: false,
  loadingModules: new Set<string>(),
  overviewMode: "day" as "day" | "month" | "year",
  overviewPeriod: "",
  overviewDraftMode: "day" as "day" | "month" | "year",
  overviewDraftPeriod: "",
  overviewAnchorDate: "",
  overviewPeriods: {} as Record<string, Envelope>,
  salesFilters: { startDate: "", endDate: "", salesRep: "", metric: "payableAmount" },
  salesFiltersDraft: { startDate: "", endDate: "", salesRep: "", metric: "payableAmount" },
  rankingMode: "period" as "period" | "total",
  rankingSearch: "",
  rankingPage: 1,
  listFilters: {} as Record<string, { search: string; arrearsOnly: string; categoryIds?: string }>,
  goodsSelections: {} as Record<string, string>,
  trendSelections: {} as Record<string, string>,
  refreshMode: (localStorage.getItem("bm-dashboard-refresh-mode") || "smart") as "smart" | "60" | "manual",
  checkedAt: "",
  unchangedChecks: 0,
  refreshFailures: 0,
  batchVersions: {} as Record<string, string>
};

class DashboardError extends Error {
  code: string;
  detail: any;
  constructor(message: string, code = "", detail: any = null) { super(message); this.code = code; this.detail = detail; }
}

let refreshSessionFlight: { epoch: number; refreshToken: string; promise: Promise<boolean> } | null = null;
let sensitiveActionPending = false;
let exportPending = false;
let sessionEpoch = 0;
let sessionController = new AbortController();
let exportSequence = 0;
let exportController: AbortController | null = null;

function setDashboardStatus(value: typeof state.status) {
  if (state.status?.ledgerGeneration && value?.ledgerGeneration && state.status.ledgerGeneration !== value.ledgerGeneration) {
    exportController?.abort(); exportSequence += 1; exportPending = false;
  }
  state.status = value;
}
let activityLoadPromise: Promise<void> | null = null;
let queuedViewLoad = false;
let loadSequence = 0;
let renderSequence = 0;
let disposeFilterControls = () => {};
let disposeGoodsSuggestions = () => {};
let refreshTimer = 0;
let deferredRefreshRender = false;
let rankingScrollTop = 0;
let rankingScrollOverride: number | null = null;
let rankingKey = "";
const rankingPages = new Map<number, any[]>();
let rankingLoading = false;
let trendCharts: Array<{ rows: any[]; metric: string }> = [];
const RANK_ROW_HEIGHT = 68;

const API_TIMEOUT_MS = 15_000;
const EXPORT_TIMEOUT_MS = 30_000;
const LOGOUT_TIMEOUT_MS = 5_000;
const STALE_AFTER_MS = 2 * 60_000;
const PAGE_SIZE = 50;
const moneyFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit = {}, timeoutMs = API_TIMEOUT_MS, bodyType: "json" | "blob" = "json") {
  const controller = new AbortController();
  const sessionSignal = sessionController.signal;
  let timedOut = false;
  const deadline = Date.now() + timeoutMs;
  const abort = () => controller.abort();
  if (init.signal?.aborted) controller.abort();
  else init.signal?.addEventListener("abort", abort, { once: true });
  sessionSignal.addEventListener("abort", abort, { once: true });
  const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    if (!response.body) return response;
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const cancelBody = () => { void reader.cancel().catch(() => {}); rejectAbort(new DOMException("请求已取消", "AbortError")); };
    controller.signal.addEventListener("abort", cancelBody, { once: true });
    try {
      if (controller.signal.aborted) throw new DOMException("请求已取消", "AbortError");
      while (true) {
        const item = await Promise.race([reader.read(), aborted]);
        if (controller.signal.aborted) throw new DOMException("请求已取消", "AbortError");
        if (item.done) break;
        chunks.push(new Uint8Array(item.value));
      }
      const result = new Response(new Blob(chunks), { status: response.status, statusText: response.statusText, headers: response.headers });
      if (bodyType === "json") {
        let value: unknown, parseError: unknown;
        try { value = JSON.parse(await result.text()); } catch (error) { parseError = error; }
        if (Date.now() >= deadline || controller.signal.aborted) {
          timedOut = Date.now() >= deadline; throw new DOMException("请求已取消", "AbortError");
        }
        Object.defineProperty(result,"json",{value:async()=>{if(parseError)throw parseError;return value;}});
      }
      return result;
    } finally { controller.signal.removeEventListener("abort", cancelBody); reader.releaseLock(); }
  } catch (error) {
    if (timedOut) throw new DashboardError("请求超时，请检查网络后重试。", "DASHBOARD_REQUEST_TIMEOUT");
    throw error;
  } finally {
    window.clearTimeout(timer);
    init.signal?.removeEventListener("abort", abort);
    sessionSignal.removeEventListener("abort", abort);
  }
}

async function revokeAccessToken(accessToken: string) {
  if (!accessToken) return false;
  try {
    const response = await fetchWithTimeout("/v1/dashboard/logout", {
      method: "POST", headers: { authorization: `Bearer ${accessToken}` }
    }, LOGOUT_TIMEOUT_MS);
    return response.ok;
  } catch (_error) {
    return false;
  }
}

async function refreshSession() {
  const epoch = sessionEpoch;
  const refreshToken = state.refreshToken;
  if (!refreshToken) return false;
  if (refreshSessionFlight?.epoch === epoch && refreshSessionFlight.refreshToken === refreshToken) return refreshSessionFlight.promise;
  const promise = (async () => {
    const refreshed = await fetchWithTimeout("/v1/sessions/refresh", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ refreshToken }) });
    const payload = await refreshed.json().catch(() => ({}));
    if (!refreshed.ok || !payload.session?.accessToken) return false;
    if (epoch !== sessionEpoch || refreshToken !== state.refreshToken) {
      void revokeAccessToken(String(payload.session.accessToken));
      return false;
    }
    state.token = String(payload.session.accessToken);
    state.refreshToken = String(payload.session.refreshToken || state.refreshToken);
    sessionStorage.setItem(tokenKey, state.token);
    sessionStorage.setItem(refreshKey, state.refreshToken);
    return true;
  })();
  const flight = { epoch, refreshToken, promise };
  refreshSessionFlight = flight;
  try { return await promise; }
  finally { if (refreshSessionFlight === flight) refreshSessionFlight = null; }
}

const navItems = [
  ["overview", "总览", "⌂"], ["inventory", "库存", "▦"], ["sales", "销售", "↗"],
  ["orders", "订单", "☷"], ["returns", "退货", "↩"], ["customers", "客户", "♙"],
  ["finance", "财务", "¥"], ["commission", "佣金", "%"], ["security", "安全", "◉"]
] as const;

function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

function money(value: unknown) {
  if(typeof value==='string'&&/^-?\d+(?:\.\d{1,2})?$/.test(value)){
    const negative=value.startsWith('-'),parts=value.replace(/^-/,'').split('.');
    const fraction=(parts[1]||'').replace(/0+$/,'');
    return (negative?'-':'')+BigInt(parts[0]).toLocaleString('zh-CN')+(fraction?'.'+fraction:'');
  }
  const amount = Number(value || 0);
  return moneyFormatter.format(Number.isFinite(amount) ? amount : 0);
}

function moneyMaybe(value: unknown) {
  return value === undefined || value === null || value === "" ? "—" : money(value);
}

function inventoryValue(row: any) {
  if (row.stock == null || row.price == null) return '—';
  const exact = sharedMoney;
  try {
    if (state.amountFormatVersion === 2) {
      const currency = row.currencyCode || row.currency || state.currencyCode;
      const unit = exact.decimalToMinor(row.price, currency, { posting: false });
      return money(exact.minorToDecimal(exact.multiplyMinorAmount(unit, row.stock), currency));
    }
    const unit = exact.strictSafeInteger(row.price, { label: '商品价格' });
    return money(String(exact.multiplyMinorAmount(unit, row.stock)));
  } catch {
    return '金额无效或超出范围';
  }
}

function date(value: unknown) {
  if (!value) return "暂无";
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString("zh-CN", { hour12: false });
}

function isoToday() {
  return new Date().toLocaleDateString("en-CA");
}

function latestSalesDate(envelope: Envelope | undefined) {
  const reference = envelope?.data?.referenceDate || envelope?.data?.summary?.referenceDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(reference || ""))) return String(reference);
  if (envelope?.source === "mirror" && envelope.lastSyncedAt) {
    const syncedAt = new Date(envelope.lastSyncedAt);
    if (Number.isFinite(syncedAt.getTime())) return syncedAt.toLocaleDateString("en-CA");
  }
  return isoToday();
}

function periodValue(mode: "day" | "month" | "year", anchor: string) {
  const value = String(anchor || isoToday());
  if (mode === "year") return value.slice(0, 4);
  if (mode === "month") return value.slice(0, 7);
  return value.slice(0, 10);
}

function periodRange(mode: "day" | "month" | "year", value: string) {
  if (mode === "day") return { startDate: value.slice(0, 10), endDate: value.slice(0, 10) };
  if (mode === "year") return { startDate: `${value.slice(0, 4)}-01-01`, endDate: `${value.slice(0, 4)}-12-31` };
  const [year, month] = value.slice(0, 7).split("-").map(Number);
  const lastDay = Number.isInteger(year) && Number.isInteger(month) ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 31;
  return { startDate: `${value.slice(0, 7)}-01`, endDate: `${value.slice(0, 7)}-${String(lastDay).padStart(2, "0")}` };
}

function dashboardFilterParams(filters: Record<string, unknown> = {}) {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => {
    if (value === undefined || value === null || String(value) === "") return;
    params.set(key, String(value));
  });
  return params;
}

function sourceLabel(source: Source | undefined) {
  return source === "live" ? "实时数据" : source === "mirror" ? "云端镜像" : source === "mixed" ? "部分实时" : "暂不可用";
}

function envelopeSource(module: string): Source {
  const envelope = state.summary[module];
  if (!envelope || envelope.ok === false || envelope.data?.source === "unavailable") return "unavailable";
  return envelope.source || "unavailable";
}

function dataTimestamp(envelope: Envelope | undefined) {
  const value = envelope?.source === "live"
    ? envelope.dataAt || envelope.data?.generatedAt || null
    : envelope?.lastSyncedAt || envelope?.data?.generatedAt;
  return value && Number.isFinite(new Date(String(value)).getTime()) ? String(value) : null;
}

function currentDataTimestamp() {
  const values = modulesForView().map((module) => dataTimestamp(state.summary[module])).filter((value): value is string => Boolean(value));
  return values.length ? new Date(Math.min(...values.map((value) => new Date(value).getTime()))).toISOString() : state.status?.lastSyncedAt || null;
}

function currentViewSource(): Source {
  if (state.active === "security") return (state.status?.source as Source) || "unavailable";
  if (moduleByView[state.active]) return envelopeSource(moduleByView[state.active]);
  const sources = new Set(["inventorySituation", "inventoryWarn", "dailySales", "salesRanking"].map(envelopeSource));
  if (sources.size === 1) return [...sources][0];
  return "mixed";
}

function activityLabel(action: string | undefined) {
  return ({
    "session-access": "打开云端后台",
    export: "导出业务数据",
    "password-reauth": "重新验证密码",
    "mfa-enabled": "开启双重验证",
    "mfa-verified": "完成双重验证",
    "mfa-disabled": "关闭双重验证",
    logout: "退出云账号",
    "account-recovery": "恢复云账号并重置双重验证",
    "tunnel-provisioned": "开通实时连接"
  } as Record<string, string>)[String(action || "")] || "安全访问";
}

function base64Url(bytes: Uint8Array) {
  let binary = "";
  bytes.forEach((value) => { binary += String.fromCharCode(value); });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/") + "===";
  const binary = atob(normalized.slice(0, normalized.length - (normalized.length % 4 || 4)));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function deriveVerifier(password: string, salt: string) {
  const derived = await scrypt(new TextEncoder().encode(password.normalize("NFKC")), decodeBase64Url(salt), 16384, 8, 1, 32);
  return base64Url(derived);
}

function passwordVisibilityIconHtml() {
  return `<svg class="dashboard-eye-icon dashboard-eye-open" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.1 12s3.5-6.5 9.9-6.5S21.9 12 21.9 12s-3.5 6.5-9.9 6.5S2.1 12 2.1 12Z"></path><circle cx="12" cy="12" r="2.8"></circle></svg><svg class="dashboard-eye-icon dashboard-eye-closed" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"></path><path d="M10.6 5.7A9.3 9.3 0 0 1 12 5.5c6.4 0 9.9 6.5 9.9 6.5a17.2 17.2 0 0 1-3 3.8"></path><path d="M6.4 6.8A17.5 17.5 0 0 0 2.1 12s3.5 6.5 9.9 6.5a9.3 9.3 0 0 0 4.1-.9"></path></svg>`;
}

function bindPasswordVisibilityToggle(input: HTMLInputElement | null, toggle: HTMLButtonElement | null) {
  if (!input || !toggle || toggle.dataset.bound === "true") return;
  toggle.dataset.bound = "true";
  toggle.innerHTML = passwordVisibilityIconHtml();
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    const visible = input.type === "password";
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.type = visible ? "text" : "password";
    toggle.classList.toggle("is-visible", visible);
    toggle.setAttribute("aria-label", visible ? "隐藏密码" : "显示密码");
    toggle.title = visible ? "隐藏密码" : "显示密码";
    input.focus({ preventScroll: true });
    if (Number.isInteger(start) && Number.isInteger(end)) input.setSelectionRange(start, end, input.selectionDirection || "none");
  });
}

function passwordField(id: string, label: string, autocomplete: string, placeholder = "输入密码") {
  return `<label for="${escapeHtml(id)}">${escapeHtml(label)}</label><span class="dashboard-password-field"><input id="${escapeHtml(id)}" name="${escapeHtml(id)}" type="password" autocomplete="${escapeHtml(autocomplete)}" placeholder="${escapeHtml(placeholder)}" required><button type="button" class="dashboard-password-toggle" data-password-toggle="${escapeHtml(id)}" aria-label="显示密码" title="显示密码">${passwordVisibilityIconHtml()}</button></span>`;
}

async function loginWithPassword(username: string, password: string) {
  const challengeResponse = await fetchWithTimeout("/v1/accounts/login-challenge", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ username })
  });
  const challenge = await challengeResponse.json();
  if (!challengeResponse.ok) throw new Error(challenge.error?.message || "无法创建登录验证请求。");
  const passwordVerifier = await deriveVerifier(password, challenge.authSalt);
  const loginResponse = await fetchWithTimeout("/v1/accounts/login", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username, challengeId: challenge.challengeId, authKdf: challenge.authKdf || "scrypt-v1", passwordVerifier })
  });
  const result = await loginResponse.json();
  if (!loginResponse.ok || !result.session?.accessToken) throw new Error(result.error?.message || "云账号登录失败。");
  if (result.account?.mustChangePassword) {
    await revokeAccessToken(String(result.session.accessToken));
    throw new Error("此账号正在使用临时密码，请先在桌面软件完成密码修改后再登录后台。");
  }
  return result.session;
}

async function reauthWithPassword(password: string) {
  const epoch = sessionEpoch;
  const assertCurrent = () => { if (epoch !== sessionEpoch) throw new DashboardError("账号已切换，请重新验证。", "DASHBOARD_SESSION_CHANGED"); };
  const username = state.username;
  const challengeResponse = await fetchWithTimeout("/v1/accounts/login-challenge", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ username })
  });
  const challenge = await challengeResponse.json();
  assertCurrent();
  if (!challengeResponse.ok) throw new Error(challenge.error?.message || "无法创建密码验证请求。");
  const passwordVerifier = await deriveVerifier(password, challenge.authSalt);
  assertCurrent();
  return api("/v1/dashboard/security/reauth", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ challengeId: challenge.challengeId, authKdf: challenge.authKdf || "scrypt-v1", authSalt: challenge.authSalt, passwordVerifier })
  });
}

async function api(path: string, init: RequestInit = {}, canRefresh = true): Promise<Envelope> {
  const epoch = sessionEpoch;
  const accessToken = state.token;
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
  const response = await fetchWithTimeout(path, { ...init, headers });
  const payload = await response.json().catch(() => ({})) as Envelope;
  if (response.status === 401 && !["DASHBOARD_MFA_REQUIRED", "DASHBOARD_MFA_CODE_INVALID", "DASHBOARD_PASSWORD_REAUTH_REQUIRED", "REAUTH_FAILED"].includes(String(payload.error?.code || ""))) {
    if (epoch !== sessionEpoch) throw new DashboardError("账号会话已切换，请重试。", "DASHBOARD_SESSION_CHANGED");
    // Another request may already have renewed the token used by this response.
    if (canRefresh && state.token && state.token !== accessToken) return api(path, init, false);
    if (canRefresh && state.refreshToken) {
      const refreshed = await refreshSession();
      if (epoch !== sessionEpoch) throw new DashboardError("账号会话已切换，请重试。", "DASHBOARD_SESSION_CHANGED");
      if (refreshed) return api(path, init, false);
    }
    const message = "云账号会话已过期，请重新登录。";
    if (epoch === sessionEpoch && state.token === accessToken) clearSessionState(message);
    throw new DashboardError(message, "DASHBOARD_SESSION_EXPIRED");
  }
  if (!response.ok || payload.ok === false) throw new DashboardError(payload.error?.message || `请求失败（${response.status}）`, payload.error?.code || "", payload.error?.detail);
  return payload;
}

function card(title: string, value: string, caption: string, tone = "blue", target = "") {
  const content = `<span>${escapeHtml(title)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(caption)}</small>`;
  return target
    ? `<button type="button" class="metric-card metric-link ${tone}" data-metric-target="${escapeHtml(target)}" aria-label="${escapeHtml(title + '：' + value + '，查看明细')}">${content}<span class="metric-link-arrow" aria-hidden="true">↗</span></button>`
    : `<article class="metric-card ${tone}">${content}</article>`;
}

function moduleNotice(module: string) {
  if (state.loadingModules.has(module)) return `<div class="module-loading" role="status">正在读取最新数据…</div>`;
  const envelope = state.summary[module];
  const unavailable = !envelope || envelope.ok === false || envelope.data?.source === "unavailable";
  if (!unavailable && !envelope?.data?.queryNotice) return "";
  const message = envelope?.data?.queryNotice || envelope?.error?.message || (envelope?.data?.errorCode ? `数据暂不可用（${envelope.data.errorCode}）` : "该模块暂时无法读取，请稍后刷新。");
  return `<div class="module-alert" role="alert">${escapeHtml(message)}</div>`;
}

function moduleValue(module: string, value: unknown) {
  if (state.loadingModules.has(module)) return "…";
  return envelopeSource(module) === "unavailable" || state.summary[module]?.data?.summaryComplete===false ? "—" : money(value);
}

function rowsFor(module: string) {
  if (envelopeSource(module) === "unavailable") return [];
  const rows = state.summary[module]?.data?.rows || [];
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === "object" && !Array.isArray(row)) : [];
}

const overviewModules = ["inventorySituation", "inventoryWarn", "dailySales", "salesRanking"];
const moduleByView: Record<string, string> = {
  inventory: "goodsManage",
  inventoryWarn: "inventoryWarn",
  sales: "dailySales",
  ranking: "salesRanking",
  orders: "mobileOrders",
  returns: "mobileReturns",
  customers: "customerAccounts",
  finance: "financeBalances",
  commission: "commissionStats"
};
const pagedModules = new Set(["inventorySituation", "goodsManage", "inventoryWarn", "dailySales", "salesRanking", "mobileOrders", "mobileReturns", "mobileCustomers", "customerAccounts", "financeBalances", "commissionStats"]);

function modulesForView(view = state.active) {
  if (view === "overview") return overviewModules;
  return moduleByView[view] ? [moduleByView[view]] : [];
}

function filtersForView(view = state.active) {
  const currency=state.amountFormatVersion===2?{currencyCode:state.currencyCode}:{};
  if (view === "sales") return { ...currency,...state.salesFilters, sortOrder: "desc" };
  if (view === "customers") return { ...currency,dashboardView: "customer", ...(state.listFilters[view] || {}) };
  if (view === "overview") return { ...currency,overviewMode: state.overviewMode, overviewPeriod: state.overviewPeriod, rankingMode: state.rankingMode };
  if (view === "ranking") return rankingFilters();
  return {...currency,...(state.listFilters[view] || {})};
}

function rankingFilters() {
  return { ...(state.amountFormatVersion===2?{currencyCode:state.currencyCode}:{}),periodMode: state.rankingMode === "total" ? "total" : state.overviewMode,
    period: state.rankingMode === "total" ? "" : state.overviewPeriod || periodValue(state.overviewMode, state.overviewAnchorDate || isoToday()),
    metric: "quantity", search: state.active === "ranking" ? state.rankingSearch : "" };
}

function acceptRanking(envelope: Envelope, replace = true) {
  const key = JSON.stringify(rankingFilters());
  if (key !== rankingKey) { rankingPages.clear(); rankingScrollTop = 0; state.rankingPage = 1; rankingKey = key; }
  if (replace) rankingPages.clear();
  state.summary.salesRanking = envelope;
  state.rankingPage = Number(envelope.data?.page || 1);
  rankingPages.set(Number(envelope.data?.page || 1), envelope.data?.rows || []);
}

async function fetchWorkspaceBatch(view: string, automatic: boolean) {
  const rankingFilterKey = JSON.stringify(rankingFilters());
  const rankScroll = app.querySelector<HTMLElement>(".ranking-scroll");
  const visibleAnchor = rankScroll && rankingKey === JSON.stringify(rankingFilters())
    ? [...rankScroll.querySelectorAll<HTMLElement>("[data-rank-key]")].find((row) => row.getBoundingClientRect().bottom > rankScroll.getBoundingClientRect().top)
    : null;
  const anchor = visibleAnchor && rankScroll ? { key: visibleAnchor.dataset.rankKey!, offset: visibleAnchor.getBoundingClientRect().top - rankScroll.getBoundingClientRect().top } : null;
  const modules = view === "overview" ? ["inventorySituation", "inventoryWarn", "dailySales"] : modulesForView(view);
  const queries = modules.map((module) => ({ id: module, module,
    page: view === "ranking" ? state.rankingPage : view === "overview" ? 1 : state.pages[module] || 1,
    pageSize: PAGE_SIZE, filters: view === "overview" ? { ...(state.amountFormatVersion===2?{currencyCode:state.currencyCode}:{}),sortOrder: "desc" } : { ...filtersForView(view), ...(view === "ranking" && anchor ? { rankAnchor: anchor.key } : {}) } }));
  const body: any = { queries };
  if (view === "overview") body.overview = { ...(state.amountFormatVersion===2?{currencyCode:state.currencyCode}:{}),mode: state.overviewMode, period: state.overviewPeriod, rankingMode: state.rankingMode, rankingPage: state.rankingPage, ...(anchor ? { rankAnchor: anchor.key } : {}) };
  const cacheBody = structuredClone(body);
  if (cacheBody.overview) delete cacheBody.overview.rankAnchor;
  for (const spec of cacheBody.queries) delete spec.filters.rankAnchor;
  const key = JSON.stringify(cacheBody);
  if (automatic && state.batchVersions[key]) body.knownVersion = state.batchVersions[key];
  let result = await api("/v1/dashboard/query-batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any;
  if (!result.unchanged) {
    let needsRetry = false;
    for (const spec of queries) {
      const data = result.modules?.[spec.id]?.data;
      const lastPage = Math.max(1, Number(data?.pageCount || 1));
      if (spec.page > lastPage && Number(data?.total) > 0 && Array.isArray(data?.rows) && data.rows.length === 0) {
        spec.page = lastPage;
        needsRetry = true;
      }
    }
    if (needsRetry) {
      delete body.knownVersion;
      result = await api("/v1/dashboard/query-batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any;
    }
  }
  if (result.mfa?.enabled && !result.mfa?.verified) throw new DashboardError("请先完成云端后台二次验证。", "DASHBOARD_MFA_REQUIRED");
  return { ...result, cacheKey: key, anchor, rankingFilterKey, modules: Object.fromEntries(Object.entries(result.modules || {}).map(([module, value]) => [module, normalizeEnvelope(module, value)])) };
}

function refreshDelay() {
  if (state.refreshFailures) return Math.min(300_000,60_000 * (2 ** Math.min(3,state.refreshFailures)));
  return state.refreshMode === "smart" ? state.unchangedChecks >= 6 ? 300_000 : state.unchangedChecks >= 3 ? 120_000 : 60_000 : 60_000;
}

function refreshStatusText() {
  if (state.loading) return "正在检查最新数据…";
  const checked = state.checkedAt ? new Date(state.checkedAt).toLocaleTimeString("zh-CN", { hour12: false }) : "尚未检查";
  return `${state.checkedAt ? "上次检查 " : ""}${checked}${state.refreshMode === "manual" ? " · 手动刷新" : ` · ${refreshDelay() / 1000} 秒检查`}`;
}

function updateRefreshStatus() {
  const label = app.querySelector<HTMLElement>(".refresh-status");
  if (label) { label.textContent = refreshStatusText(); label.title = state.checkedAt ? `上次检查 ${date(state.checkedAt)}` : "尚未检查"; }
}

function refreshControls() {
  return `<div class="refresh-controls"><label><span class="refresh-label">自动刷新</span><select id="refresh-mode" data-refresh-mode aria-label="自动刷新"><option value="smart" ${state.refreshMode === "smart" ? "selected" : ""}>智能刷新</option><option value="60" ${state.refreshMode === "60" ? "selected" : ""}>每 60 秒</option><option value="manual" ${state.refreshMode === "manual" ? "selected" : ""}>手动刷新</option></select></label></div>`;
}

function topbarActions(syncMarkup: string) {
  const currency=state.amountFormatVersion===2?`<label>金额币种 <select data-money-currency aria-label="金额币种">${state.supportedCurrencies.map(code=>`<option value="${escapeHtml(code)}" ${code===state.currencyCode?'selected':''}>${escapeHtml(code)}</option>`).join('')}</select></label>`:'';
  return `${currency}${refreshControls()}<div class="source-status"><div class="sync-chip">${syncMarkup}</div><span class="refresh-status" role="status" title="${escapeHtml(date(state.checkedAt))}">${escapeHtml(refreshStatusText())}</span></div>`;
}

function scheduleRefresh() {
  window.clearTimeout(refreshTimer);
  if (state.refreshMode === "manual" || !state.token) return;
  refreshTimer = window.setTimeout(async () => { if (autoRefreshAllowed()) await load({ automatic: true }); scheduleRefresh(); }, refreshDelay());
}

function listFiltersMarkup(view: string) {
  const filters = state.listFilters[view] || { search: "", arrearsOnly: "" };
  const goodsSearch = view === "inventory";
  const selection = goodsSearch && filters.categoryIds ? state.goodsSelections[view] || "" : "";
  return `<form class="workspace-filters" data-list-filter="${view}" ${selection ? `data-selected-goods="${escapeHtml(selection)}"` : ""}><label class="workspace-search"><span class="sr-only">搜索</span><input type="search" name="search" data-focus-key="search-${view}" maxlength="200" ${goodsSearch ? "data-goods-search" : ""} value="${escapeHtml(filters.search)}" placeholder="${view === "orders" ? "搜索订单号、客户或销售代表" : view === "customers" ? "搜索客户或销售代表" : "搜索商品、颜色或尺寸"}" /></label>${goodsSearch ? `<input type="hidden" name="categoryIds" value="${escapeHtml(filters.categoryIds || "")}" />` : ""}${["orders", "customers"].includes(view) ? `<label><span class="sr-only">账款</span><select name="arrearsOnly" aria-label="账款"><option value="">全部账款</option><option value="1" ${filters.arrearsOnly ? "selected" : ""}>有欠款</option></select></label>` : ""}<button class="secondary-action" type="submit">查询</button><button class="text-button" type="button" data-list-reset="${view}">重置</button>${selection ? `<span class="catalog-selection">${escapeHtml(selection)}</span>` : ""}</form>`;
}

function unavailableEnvelope(module: string, message = "该模块返回的数据格式无效，请稍后刷新。"): Envelope {
  return { ok: false, source: "unavailable", error: { code: "DASHBOARD_MODULE_INVALID", message, detail: { module } } };
}

function salesFilterKey() {
  return JSON.stringify(filtersForView("sales"));
}

function currentRequest(view: string, filterKey: string) {
  return view === state.active && filterKey === JSON.stringify(filtersForView(view));
}

function finishLoad(loadId: number) {
  if (loadId !== loadSequence) return;
  state.loading = false;
  updateRefreshStatus();
  if (queuedViewLoad && state.token && state.phase === "app") {
    queuedViewLoad = false;
    state.loadingModules = new Set(modulesForView());
    queueMicrotask(() => void load({ initial: false }));
  } else {
    state.loadingModules.clear();
  }
}

function normalizeEnvelope(module: string, value: unknown): Envelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return unavailableEnvelope(module);
  const envelope = { ...(value as Envelope) };
  if (!envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) return envelope;
  const data = { ...envelope.data } as Record<string, any>;
  if (Object.prototype.hasOwnProperty.call(data, "rows")) {
    if (!Array.isArray(data.rows)) return unavailableEnvelope(module);
    data.rows = data.rows.filter((row: unknown) => row && typeof row === "object" && !Array.isArray(row));
  }
  const pageCount = Math.max(1, Number.isSafeInteger(Number(data.pageCount)) ? Number(data.pageCount) : 1);
  const page = Math.min(pageCount, Math.max(1, Number.isSafeInteger(Number(data.page)) ? Number(data.page) : 1));
  data.page = page;
  data.pageCount = pageCount;
  envelope.data = data;
  return envelope;
}

function dashboardBatchUrl(modules: string[], page = 1, pageSize = PAGE_SIZE, filters: Record<string, unknown> = {}) {
  const params = new URLSearchParams({
    modules: modules.join(","),
    page: String(Math.max(1, Math.trunc(page) || 1)),
    pageSize: String(Math.min(200, Math.max(1, Math.trunc(pageSize) || PAGE_SIZE)))
  });
  Object.entries(filters).forEach(([key, value]) => {
    if (value !== undefined && value !== null && String(value) !== "") params.set(key, String(value));
  });
  return `/v1/dashboard/query-batch?${params}`;
}

async function fetchBatch(modules: string[], page = 1, pageSize = PAGE_SIZE, filters: Record<string, unknown> = {}, allowClampRetry = true) {
  const result = await api(dashboardBatchUrl(modules, page, pageSize, filters));
  const mfa = (result as any).mfa;
  if (mfa?.enabled && !mfa?.verified) throw new DashboardError("请先完成云端后台二次验证。", "DASHBOARD_MFA_REQUIRED");
  const rawModules = (result as any).modules;
  const values = rawModules && typeof rawModules === "object" && !Array.isArray(rawModules) ? rawModules : {};
  const normalized = Object.fromEntries(modules.map((module) => [module,
    Object.prototype.hasOwnProperty.call(values, module)
      ? normalizeEnvelope(module, values[module])
      : unavailableEnvelope(module, "云端未返回该模块，请稍后刷新。")
  ])) as Record<string, Envelope>;
  if (allowClampRetry && modules.length === 1 && pagedModules.has(modules[0])) {
    const data = normalized[modules[0]]?.data;
    const returnedPage = Number(data?.page || page);
    const pageCount = Math.max(1, Number(data?.pageCount || 1));
    if (returnedPage > pageCount || page > pageCount) return fetchBatch(modules, pageCount, pageSize, filters, false);
  }
  return { modules: normalized, status: (result as any).status || null, mfa: mfa || null };
}

async function loadModulePage(module: string, page: number) {
  if (!pagedModules.has(module) || state.loading) return;
  const loadId = ++loadSequence;
  const epoch = sessionEpoch;
  const view = state.active;
  const filters = filtersForView(view);
  const filterKey = JSON.stringify(filters);
  state.loading = true;
  state.loadingModules = new Set([module]);
  try {
    const batch = await fetchBatch([module], page, PAGE_SIZE, filters);
    if (loadId !== loadSequence || epoch !== sessionEpoch || !currentRequest(view, filterKey)) return;
    if (batch.status) setDashboardStatus(batch.status);
    if (batch.mfa) state.mfa = batch.mfa;
    const envelope = batch.modules[module];
    state.pages[module] = Number(envelope?.data?.page || page);
    state.summary[module] = envelope;
    if (module === "dailySales") state.salesDataKey = view === "sales" ? filterKey : "";
    state.error = "";
  } catch (error) {
    if (loadId === loadSequence && epoch === sessionEpoch && currentRequest(view, filterKey)) state.error = error instanceof Error ? error.message : String(error);
  } finally {
    finishLoad(loadId);
  }
  if (loadId === loadSequence && epoch === sessionEpoch && currentRequest(view, filterKey)) render(true);
}

function paginationFor(module: string) {
  const envelope = state.summary[module];
  const pageCount = Math.max(1, Number(envelope?.data?.pageCount || 1));
  if (pageCount <= 1) return "";
  const page = Math.min(pageCount, Math.max(1, Number(envelope?.data?.page || state.pages[module] || 1)));
  const truncated = envelope?.data?.truncated
    ? `<span class="pagination-warning">云端镜像仅保留前 ${money(envelope.data.availableTotal || envelope.data.rows?.length || 0)} 条</span>`
    : "";
  return `<div class="pagination" aria-label="分页导航"><button data-focus-key="page-prev-${escapeHtml(module)}" data-page-module="${escapeHtml(module)}" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>上一页</button><span role="status" aria-live="polite">第 ${page} / ${pageCount} 页</span><button data-focus-key="page-next-${escapeHtml(module)}" data-page-module="${escapeHtml(module)}" data-page="${page + 1}" ${page >= pageCount ? "disabled" : ""}>下一页</button>${truncated}</div>`;
}

function freshnessBanner() {
  const modules = modulesForView();
  const envelopes = modules.map((module) => state.summary[module]).filter(Boolean);
  const source = currentViewSource();
  if (source === "live" || source === "unavailable" || !envelopes.length) return "";
  const timestamps = envelopes.map((item) => new Date(String(item.lastSyncedAt || "")).getTime()).filter(Number.isFinite);
  const lastSyncedAt = timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : state.status?.lastSyncedAt || null;
  const age = lastSyncedAt ? Date.now() - new Date(lastSyncedAt).getTime() : Number.POSITIVE_INFINITY;
  const localRevision = Math.max(0, ...envelopes.map((item) => Number(item.localRevision || 0)));
  const syncedCandidates = envelopes.map((item) => Number(item.syncedRevision || 0)).filter((value) => value > 0);
  const syncedRevision = syncedCandidates.length ? Math.min(...syncedCandidates) : 0;
  const revisionGap = localRevision && syncedRevision ? Math.max(0, localRevision - syncedRevision) : 0;
  const stale = age > STALE_AFTER_MS || revisionGap > 0 || envelopes.some((item) => item.stale && !item.lastSyncedAt);
  const versionText = localRevision || syncedRevision
    ? `本地版本 ${localRevision || "—"} / 镜像版本 ${syncedRevision || "—"}${revisionGap ? `，相差 ${revisionGap} 个版本` : ""}`
    : "版本信息暂不可用";
  return `<section class="freshness-banner ${stale ? "stale" : "mirror"}" ${stale ? 'role="alert"' : 'role="status"'}><strong>${stale ? "当前数据可能已过期" : "当前显示云端镜像"}</strong><span>最后同步 ${date(lastSyncedAt)} · ${versionText}</span></section>`;
}

function metricRowValue(row: any, metric: string) {
  if (metric === "orderCount") return Number(row?.orderCount || 0);
  if (metric === "quantity") return Number(row?.quantity || 0);
  if (metric === "orderAmount") return Number(row?.orderAmount || 0);
  return Number(row?.payableAmount ?? row?.orderAmount ?? 0);
}

function salesDateLabel(row: any) { return row.granularity === "month" ? String(row.date || "").slice(0,7) : String(row.date || ""); }

function salesTrendChart(rows: any[], metric = "payableAmount", chartWidth?: number) {
  const points = rows.filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(String(row?.date || "")))
    .slice().sort((left, right) => String(left.date).localeCompare(String(right.date))).slice(-31);
  if (!points.length) return `<div class="empty">暂无销售数据</div>`;
  const values = points.map((row) => metricRowValue(row, metric));
  const peak = Math.max(...values);
  const max = Math.max(1, peak);
  const min = Math.min(0, ...values);
  const width = chartWidth || 760;
  const height = 230;
  const padX = Math.min(width - 120, Math.max(60, Math.max(money(max).length, money(min).length) * 7.5 + 16));
  const padRight = 28;
  const padTop = 18;
  const padBottom = 42;
  const chartHeight = height - padTop - padBottom;
  const step = points.length === 1 ? 0 : (width - padX - padRight) / (points.length - 1);
  const coords = points.map((row, index) => {
    const value = values[index];
    return { row, value, x: padX + index * step, y: padTop + chartHeight - ((value - min) / (max - min)) * chartHeight };
  });
  const line = coords.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const area = `${padX},${height - padBottom} ${line} ${coords.at(-1)?.x || padX},${height - padBottom}`;
  const grid = [0, .25, .5, .75, 1].map((ratio) => {
    const y = padTop + chartHeight * ratio;
    const label = money(max - (max - min) * ratio);
    return `<line x1="${padX}" y1="${y}" x2="${width - padRight}" y2="${y}" class="trend-grid"/><text x="${padX - 8}" y="${y + 4}" class="trend-axis-label" text-anchor="end">${escapeHtml(label)}</text>`;
  }).join("");
  const labels = coords.map((point, index) => index === coords.length - 1 || index % Math.max(1, Math.ceil((coords.length - 1) / 3)) === 0
    ? `<text x="${point.x}" y="${height - 14}" class="trend-axis-label" text-anchor="middle">${escapeHtml(salesDateLabel(point.row).slice(point.row.granularity === "month" ? 0 : 5))}</text>` : "").join("");
  const pointLabel = (point: typeof coords[number]) => salesDateLabel(point.row) + '：' + money(point.value) + ' · 订单 ' + money(point.row.orderCount) + ' 笔 · 数量 ' + money(point.row.quantity);
  const selected = coords.find((point) => salesDateLabel(point.row) === state.trendSelections[state.active]);
  const dots = coords.map((point) => `<circle cx="${point.x}" cy="${point.y}" r="5" class="trend-point" tabindex="0" role="button" data-trend-date="${escapeHtml(salesDateLabel(point.row))}" data-trend-label="${escapeHtml(pointLabel(point))}" aria-label="${escapeHtml(salesDateLabel(point.row) + '：' + money(point.value))}"><title>${escapeHtml(salesDateLabel(point.row))}：${escapeHtml(money(point.value))}</title></circle>`).join("");
  const chartIndex = chartWidth === undefined ? trendCharts.push({ rows: points, metric }) - 1 : -1;
  return `<div class="trend-chart-wrap" data-trend-chart="${chartIndex}" data-chart-width="${width}" data-chart-view="${escapeHtml(state.active)}"><svg class="trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="销售趋势折线图">${grid}<polygon points="${area}" class="trend-area"/><polyline points="${line}" class="trend-line"/>${dots}${labels}</svg><div class="trend-legend"><span><i class="trend-legend-dot"></i>${metric === "quantity" ? "销售数量" : metric === "orderCount" ? "订单数" : metric === "orderAmount" ? "订单金额" : "应收金额"}</span><span>当前页最近 ${points.length} 个销售${points.some((row: any) => row.granularity === "month") ? "月" : "日"} · 峰值 ${money(peak)}</span></div><div class="trend-selection" aria-live="polite">${selected ? escapeHtml(pointLabel(selected)) : "点击数据点查看日期、数值、订单数与销量"}</div></div>`;
}

function bindTrendPoints(root: ParentNode = app) {
  root.querySelectorAll<SVGElement>("[data-trend-label]").forEach((node) => {
    const select = () => {
      const wrapper = node.closest<HTMLElement>(".trend-chart-wrap");
      if (!wrapper || wrapper.dataset.chartView !== state.active) return;
      state.trendSelections[state.active] = node.dataset.trendDate || "";
      const output = wrapper.querySelector(".trend-selection");
      if (output) output.textContent = node.dataset.trendLabel || "";
    };
    node.addEventListener("click", select);
    node.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); } });
  });
}

function resizeTrendCharts() {
  app.querySelectorAll<HTMLElement>("[data-trend-chart]").forEach((wrapper) => {
    const model = trendCharts[Number(wrapper.dataset.trendChart)];
    const width = Math.round(wrapper.clientWidth);
    if (!model || width < 180 || Math.abs(width - Number(wrapper.dataset.chartWidth)) < 1) return;
    const focusedDate = wrapper.contains(document.activeElement) ? (document.activeElement as SVGElement).dataset?.trendDate : "";
    const template = document.createElement("template");
    template.innerHTML = salesTrendChart(model.rows, model.metric, width);
    const svg = template.content.querySelector("svg");
    if (!svg) return;
    wrapper.querySelector("svg")?.replaceWith(svg);
    wrapper.dataset.chartWidth = String(width);
    bindTrendPoints(wrapper);
    if (focusedDate) wrapper.querySelector<SVGElement>(`[data-trend-date="${CSS.escape(focusedDate)}"]`)?.focus({ preventScroll: true });
  });
}

function overviewPeriodEnvelope(mode: "day" | "month" | "year", value: string) {
  const key = `${mode}:${value}`;
  const direct = state.overviewPeriods[key];
  if (!direct || direct.ok === false || direct.source === "unavailable" || direct.data?.source === "unavailable" || direct.data?.summaryComplete === false) return undefined;
  return direct;
}

function rankingMarkup(expanded = false) {
  const ready = rankingKey === JSON.stringify(rankingFilters());
  const pending = !ready && !state.error;
  const envelope = ready ? state.summary.salesRanking : undefined;
  const total = Number(envelope?.data?.total || 0);
  const pageCount = Number(envelope?.data?.pageCount || 1);
  const filters = rankingFilters();
  let cursor = 0;
  let rows = "";
  for (const [page, values] of (ready ? [...rankingPages.entries()] : []).sort((a, b) => a[0] - b[0])) {
    const offset = (page - 1) * PAGE_SIZE;
    if (offset > cursor) rows += `<div class="rank-spacer" style="height:${(offset - cursor) * RANK_ROW_HEIGHT}px" aria-hidden="true"></div>`;
    rows += values.map((row: any, index: number) => `<div class="rank-row" role="listitem" data-rank-key="${escapeHtml(JSON.stringify([row.name || row.itemName || "", row.size || "", row.color || ""]))}"><b>${money(row.rank || offset + index + 1)}</b><div><span>${escapeHtml(row.name || row.itemName || "未命名商品")}</span><small>${escapeHtml(row.color || "未标注颜色")} · ${escapeHtml(row.size || "未标注尺寸")}</small></div><strong>${money(row.salesQty ?? row.quantity)}</strong></div>`).join("");
    cursor = offset + values.length;
  }
  if (total > cursor) rows += `<div class="rank-spacer" style="height:${(total - cursor) * RANK_ROW_HEIGHT}px" aria-hidden="true"></div>`;
  const periodLabel = filters.periodMode === "total" ? "累计销量" : `${filters.period} · 商品销量`;
  return `<section class="surface ranking-surface ${expanded ? "expanded" : ""}"><div class="surface-head"><div><h2>销售排行</h2><small>${escapeHtml(periodLabel)} · ${sourceLabel(envelopeSource("salesRanking"))}</small></div><div class="rank-actions"><button class="secondary-action" data-ranking-mode>${state.rankingMode === "total" ? "跟随经营周期" : "累计榜"}</button>${!expanded ? '<button class="text-button" data-ranking-expand>展开排行 ↗</button>' : ""}</div></div>${expanded ? `<form class="workspace-filters" data-ranking-search><label>商品<input type="search" name="search" value="${escapeHtml(state.rankingSearch)}" placeholder="搜索名称、颜色或尺寸" /></label><button class="secondary-action" type="submit">查询</button><button type="button" class="text-button" data-ranking-back>返回总览选择周期</button></form>` : ""}${moduleNotice("salesRanking")}<div class="rank-heading"><span>排名</span><span>商品规格</span><span>销量</span></div><div class="ranking-scroll" role="list" tabindex="0" aria-label="按销量排列的全部商品">${rows || `<div class="empty">${pending ? "正在读取排行…" : envelopeSource("salesRanking") === "unavailable" ? "排行暂不可用" : "当前周期暂无销售商品"}</div>`}</div><footer class="ranking-footer"><span>${money(total)} 个规格${envelope?.data?.truncated ? " · 仅显示已同步部分" : " · 可上下滚动查看"}</span><button class="text-button" data-ranking-more ${rankingLoading || Math.max(1, ...rankingPages.keys()) >= pageCount ? "disabled" : ""}>${rankingLoading ? "正在加载…" : "加载更多"}</button></footer></section>`;
}

async function loadRankingPage(page: number, jump = false) {
  if (rankingLoading || state.loading || page < 1 || page > Number(state.summary.salesRanking?.data?.pageCount || 1)) return;
  if (rankingPages.has(page)) {
    if (jump) { rankingScrollOverride = (page - 1) * PAGE_SIZE * RANK_ROW_HEIGHT; render(true); }
    return;
  }
  rankingLoading = true;
  const filters = rankingFilters();
  const key = JSON.stringify(filters);
  const epoch = sessionEpoch;
  const loadId = loadSequence;
  try {
    const result = await fetchBatch(["salesRanking"], page, PAGE_SIZE, filters);
    if (epoch !== sessionEpoch || loadId !== loadSequence || key !== JSON.stringify(rankingFilters())) return;
    const envelope = result.modules.salesRanking;
    const previous = state.summary.salesRanking;
    const identity = (value: Envelope | undefined) => value?.data?.generation || `${value?.source}:${value?.localRevision || value?.syncedRevision || 0}:${value?.lastSyncedAt || ""}`;
    if (identity(envelope) !== identity(previous)) rankingPages.clear();
    acceptRanking(envelope, false);
    state.rankingPage = Number(envelope.data?.page || page);
    for (const cachedPage of rankingPages.keys()) if (Math.abs(cachedPage - state.rankingPage) > 1) rankingPages.delete(cachedPage);
    if (jump) {
      rankingScrollTop = (state.rankingPage - 1) * PAGE_SIZE * RANK_ROW_HEIGHT;
      const scroll = app.querySelector<HTMLElement>(".ranking-scroll");
      if (scroll) scroll.scrollTop = rankingScrollTop;
    } else state.rankingPage = Math.floor(rankingScrollTop / (PAGE_SIZE * RANK_ROW_HEIGHT)) + 1;
    render(true);
  } catch (error) {
    if (epoch === sessionEpoch && loadId === loadSequence && key === JSON.stringify(rankingFilters())) {
      state.error = error instanceof Error ? error.message : String(error); render(true);
    }
  }
  finally {
    rankingLoading = false;
    const more = app.querySelector<HTMLButtonElement>("[data-ranking-more]");
    if (more) { more.textContent = "加载更多"; more.disabled = Math.max(1, ...rankingPages.keys()) >= Number(state.summary.salesRanking?.data?.pageCount || 1); }
  }
}

function rankingView() {
  return `<section class="hero-row"><div><h1>商品销售排行</h1><p>按实际商品规格排名，滚动查看全部商品。</p></div><button class="refresh" data-refresh>刷新</button></section>${rankingMarkup(true)}`;
}

function overview() {
  const inventory = state.summary.inventorySituation?.data?.summary || {};
  const warn = state.summary.inventoryWarn?.data?.summary || {};
  const anchor = state.overviewAnchorDate || latestSalesDate(state.summary.dailySales);
  const selectedValue = periodValue(state.overviewMode, state.overviewPeriod || anchor);
  const selected = overviewPeriodEnvelope(state.overviewMode, selectedValue);
  const selectedSummary = selected?.data?.summary || {};
  const selectedRaw = state.overviewPeriods[state.overviewMode + ":" + selectedValue];
  const selectedNotice = selectedRaw?.data?.queryNotice || selectedRaw?.error?.message || (!selected ? "该周期的完整汇总暂不可用，请刷新或连接主电脑。" : "");
  const periodButtons = (["day", "month", "year"] as const).map((mode) => {
    const value = periodValue(mode, anchor);
    const envelope = overviewPeriodEnvelope(mode, value);
    const summary = envelope?.data?.summary || {};
    const label = mode === "day" ? `日 ${value}` : mode === "month" ? `月 ${value}` : `年 ${value}`;
    return `<button type="button" class="period-tab ${state.overviewMode === mode && (!state.overviewPeriod || state.overviewPeriod === value) ? "active" : ""}" data-overview-mode="${mode}" data-overview-value="${escapeHtml(value)}" role="tab" aria-selected="${state.overviewMode === mode && (!state.overviewPeriod || state.overviewPeriod === value) ? "true" : "false"}"><strong>${label}</strong><span>${envelope ? money(summary.payableAmount ?? summary.orderAmount) : "—"} · ${envelope ? money(summary.orderCount) + " 单" : "汇总暂不可用"}</span></button>`;
  }).join("");
  const inputType = state.overviewDraftMode === "day" ? "date" : state.overviewDraftMode === "month" ? "month" : "number";
  const inputValue = state.overviewDraftPeriod || (state.overviewDraftMode === "day" ? anchor : periodValue(state.overviewDraftMode, anchor));
  return `<section class="hero-row"><div><h1>经营概览</h1><p>在线显示当天经营数据，离线以最后同步日为准；可切换当月、当年或自定义周期。</p></div><button class="refresh" data-refresh data-focus-key="refresh-overview">立即刷新</button></section>
    <section class="surface overview-controls"><div class="surface-head overview-period-head"><div><h2>经营周期</h2><small>日、月、年快捷查看，或选择自定义周期。</small></div><form class="period-form" data-overview-form><label><span class="sr-only">自定义周期</span><select id="overview-mode" data-overview-mode-select aria-label="自定义周期"><option value="day" ${state.overviewDraftMode === "day" ? "selected" : ""}>某日</option><option value="month" ${state.overviewDraftMode === "month" ? "selected" : ""}>某月</option><option value="year" ${state.overviewDraftMode === "year" ? "selected" : ""}>某年</option></select></label><label><span class="sr-only">周期值</span><input id="overview-period" data-overview-period-input type="${inputType}" value="${escapeHtml(inputValue)}" ${state.overviewDraftMode === "year" ? 'min="2000" max="2100"' : ""} required /></label><button class="secondary-action" type="submit">查看</button></form></div><div class="period-tabs" role="tablist">${periodButtons}</div></section>
    <div class="metrics">${card("库存总量", moduleValue("inventorySituation", inventory.stock), envelopeSource("inventorySituation") === "unavailable" ? "数据暂不可用" : "当前商品库存", "blue", "inventory")}${card("库存预警", moduleValue("inventoryWarn", warn.total || warn.count), envelopeSource("inventoryWarn") === "unavailable" ? "数据暂不可用" : "需要关注的商品", "amber", "inventoryWarn")}${card("销售额", selected ? money(selectedSummary.orderAmount ?? selectedSummary.payableAmount) : "—", selected ? `${state.overviewMode === "day" ? "当日" : state.overviewMode === "month" ? "当月" : "当年"} · ${selectedValue}` : "数据暂不可用", "green", "sales")}${card("应收欠款", selected ? money(selectedSummary.arrearsAmount || 0) : "—", selected ? `${money(selectedSummary.orderCount || 0)} 笔财务有效订单` : "数据暂不可用", "rose")}</div>
    <section class="surface overview-period-summary">${selectedNotice ? '<div class="module-alert" role="status">' + escapeHtml(selectedNotice) + "</div>" : ""}<div class="surface-head"><div><h2>${state.overviewMode === "day" ? "当日" : state.overviewMode === "month" ? "当月" : "当年"}经营汇总</h2><small>${escapeHtml(selectedValue)} · ${sourceLabel((selected?.source || envelopeSource("dailySales")) as Source)}</small></div></div><div class="period-summary-grid"><div><span>订单数</span><strong>${selected ? money(selectedSummary.orderCount) : "—"}</strong></div><div><span>销售数量</span><strong>${selected ? money(selectedSummary.quantity) : "—"}</strong></div><div><span>应收金额</span><strong>${selected ? money(selectedSummary.payableAmount ?? selectedSummary.orderAmount) : "—"}</strong></div><div><span>已收金额</span><strong>${selected ? money(selectedSummary.totalReceived ?? selectedSummary.paidAmount) : "—"}</strong></div></div></section>
    <div class="grid-two"><section class="surface"><div class="surface-head"><div><h2>销售趋势</h2><small>${escapeHtml(selectedValue)} · 按日汇总</small></div><button class="secondary-action" data-open-sales-trend>筛选与明细</button></div>${moduleNotice("dailySales")}${salesTrendChart(selected?.data?.rows || [], "payableAmount")}</section>
      ${rankingMarkup()}</div><section class="attention-strip" aria-label="待关注"><strong>待关注</strong><button data-attention="inventoryWarn">库存预警 <span>查看需补货商品 →</span></button><button data-attention="orders">欠款订单 <span>查看待收账款 →</span></button><button data-attention="customers">客户欠款 <span>查看客户账户 →</span></button></section>`;
}

function inventoryNavigation(current: "inventory" | "inventoryWarn") {
  return `<nav class="inventory-view-tabs" aria-label="库存视图"><button type="button" data-inventory-view="inventory" aria-pressed="${current === "inventory"}">全部库存</button><button type="button" data-inventory-view="inventoryWarn" aria-pressed="${current === "inventoryWarn"}">库存预警</button></nav>`;
}

function inventoryWarningView() {
  return listView("库存预警", "查看库存低于或等于预警线的商品。", "inventoryWarn", [
    ["商品", "name", (row) => row.displayName || row.name || "-"],
    ["颜色", "color", (row) => row.color || "-"],
    ["尺寸", "size", (row) => row.size || "-"],
    ["当前库存", "stock", (row) => money(row.stock ?? row.total)],
    ["预警线", "warn", (row) => money(row.warn)]
  ], inventoryNavigation("inventoryWarn"));
}

function inventoryView() {
  const rows = rowsFor("goodsManage");
  const envelope = state.summary.goodsManage;
  return `<section class="hero-row"><div><h1>库存</h1><p>按商品、颜色和尺寸查看每个规格的实际库存。</p></div><button class="refresh" data-refresh data-focus-key="refresh-inventory">刷新</button></section><section class="surface table-surface"><div class="table-toolbar">${inventoryNavigation("inventory")}${listFiltersMarkup("inventory")}</div><div class="surface-head table-caption"><div><h2>库存明细</h2><small>${sourceLabel(envelopeSource("goodsManage"))} · 数据时间 ${date(dataTimestamp(envelope))}</small></div><span class="row-count">${envelope?.data?.truncated ? "已同步 " : "共 "}${moneyMaybe(envelope?.data?.total)} 个规格</span></div>${moduleNotice("goodsManage")}<div class="table-wrap"><table><thead><tr><th id="inventory-col-name">商品</th><th id="inventory-col-color">颜色</th><th id="inventory-col-size">尺寸</th><th id="inventory-col-stock">库存</th><th id="inventory-col-value">库存价值</th></tr></thead><tbody>${rows.map((row: any) => `<tr data-goods-id="${escapeHtml(row.id)}"><td headers="inventory-col-name" data-label="商品">${escapeHtml(row.displayName || row.name || "-")}</td><td headers="inventory-col-color" data-label="颜色"><span class="spec-chip">${escapeHtml(row.color || "—")}</span></td><td headers="inventory-col-size" data-label="尺寸">${escapeHtml(row.size || "—")}</td><td headers="inventory-col-stock" data-label="库存" class="${Number(row.stock || 0) <= Number(row.warn || 0) ? "warning-text" : ""}">${moneyMaybe(row.stock)}</td><td headers="inventory-col-value" data-label="库存价值">${inventoryValue(row)}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">${envelopeSource("goodsManage") === "unavailable" ? "商品规格明细暂不可用，请连接主电脑或等待同步。" : "暂无匹配的库存商品"}</td></tr>`}</tbody></table></div>${paginationFor("goodsManage")}</section>`;
}

function salesView() {
  const current = state.salesDataKey === salesFilterKey();
  const pending = !current && state.loadingModules.has("dailySales");
  const rows = current ? rowsFor("dailySales") : [];
  const emptyText = !current || envelopeSource("dailySales") === "unavailable" ? "数据暂不可用"
    : "所选日期范围内暂无销售数据，可调整上方筛选条件。";
  const filters = state.salesFiltersDraft;
  return `<section class="hero-row"><div><h1>销售分析</h1><p>最新销售日期优先展示，支持按日期、销售代表和指标筛选趋势。</p></div><button class="refresh" data-refresh data-focus-key="refresh-sales">刷新</button></section><section class="surface sales-filter-panel"><div class="surface-head"><div><h2>筛选条件</h2><small>筛选结果会同时更新趋势图和下方明细。</small></div></div><form class="sales-filter-form" data-sales-filter><label>开始日期<input type="date" name="startDate" value="${escapeHtml(filters.startDate)}" /></label><label>结束日期<input type="date" name="endDate" value="${escapeHtml(filters.endDate)}" /></label><label>销售代表<input type="search" name="salesRep" value="${escapeHtml(filters.salesRep)}" placeholder="全部销售代表" /></label><label>图表指标<select name="metric"><option value="payableAmount" ${filters.metric === "payableAmount" ? "selected" : ""}>应收金额</option><option value="orderAmount" ${filters.metric === "orderAmount" ? "selected" : ""}>订单金额</option><option value="quantity" ${filters.metric === "quantity" ? "selected" : ""}>销售数量</option><option value="orderCount" ${filters.metric === "orderCount" ? "selected" : ""}>订单数</option></select></label><div class="filter-actions"><button class="primary-button compact-button" type="submit">应用筛选</button><button class="secondary-action" type="button" data-sales-reset>重置</button></div></form></section><section class="surface trend-surface" aria-busy="${pending}"><div class="surface-head"><div><h2>销售趋势</h2><small>最新日期在右侧 · ${sourceLabel(envelopeSource("dailySales"))}</small></div></div>${pending ? "" : moduleNotice("dailySales")}${pending ? '<div class="sales-loading" data-sales-loading role="status"><span class="sales-loading-spinner" aria-hidden="true"></span>正在读取所选日期的销售数据…</div>' : rows.length ? salesTrendChart(rows, state.salesFilters.metric) : '<div class="empty sales-empty">' + escapeHtml(emptyText) + "</div>"}</section><section class="surface table-surface"><div class="surface-head"><div><h2>${rows.some((row: any) => row.granularity === "month") ? "月度销售汇总" : "每日销售明细"}</h2><small>按时间倒序排列。</small></div></div><div class="table-wrap"><table><thead><tr><th id="sales-col-date">日期</th><th id="sales-col-orders">订单数</th><th id="sales-col-quantity">数量</th><th id="sales-col-payable">应收金额</th><th id="sales-col-paid">已收金额</th></tr></thead><tbody>${rows.map((row: any) => `<tr><td headers="sales-col-date" data-label="日期">${escapeHtml(salesDateLabel(row))}</td><td headers="sales-col-orders" data-label="订单数">${money(row.orderCount)}</td><td headers="sales-col-quantity" data-label="数量">${money(row.quantity)}</td><td headers="sales-col-payable" data-label="应收金额">${money(row.payableAmount)}</td><td headers="sales-col-paid" data-label="已收金额">${money(row.totalReceived ?? row.paidAmount)}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">${pending ? "正在读取所选日期的数据…" : escapeHtml(emptyText)}</td></tr>`}</tbody></table></div>${current ? paginationFor("dailySales") : ""}</section>`;
}

function listView(title: string, description: string, module: string, columns: Array<[string, string, (row: any) => unknown]>, controls = "") {
  const envelope = state.summary[module];
  const rows = rowsFor(module);
  const numericKeys = new Set(["quantity", "payableAmount", "paidAmount", "arrearsAmount", "deductionAmount", "balance", "base", "commission", "stock", "warn"]);
  const filters = ["inventoryWarn", "orders"].includes(state.active) ? listFiltersMarkup(state.active) : "";
  const sourceTime = `${sourceLabel(envelopeSource(module))} · ${date(dataTimestamp(envelope))}`;
  const count = `${envelope?.data?.truncated ? "已同步 " : "共 "}${moneyMaybe(envelope?.data?.total)} 条`;
  const inlineCaption = Boolean(filters && !controls);
  const toolbar = controls || filters ? `<div class="table-toolbar">${inlineCaption ? `<div class="table-toolbar-title"><h2>${escapeHtml(title)}明细</h2><small>${sourceTime} · ${count}</small></div>` : controls}${filters}</div>` : "";
  const caption = inlineCaption ? "" : `<div class="surface-head table-caption"><div><h2>${escapeHtml(title)}明细</h2><small>${sourceTime}</small></div><span class="row-count">${count}</span></div>`;
  return `<section class="hero-row"><div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div><div class="hero-actions"><button class="refresh secondary-refresh" data-export="${escapeHtml(module)}" data-focus-key="export-${escapeHtml(module)}">导出 CSV</button><button class="refresh" data-refresh data-focus-key="refresh-${escapeHtml(module)}">刷新</button></div></section><section class="surface table-surface">${toolbar}${caption}${moduleNotice(module)}<div class="table-wrap"><table><thead><tr>${columns.map(([label, key], index) => `<th class="${numericKeys.has(key) ? "numeric-cell" : ""}" id="${escapeHtml(module)}-col-${index}">${escapeHtml(label)}</th>`).join("")}</tr></thead><tbody>${rows.map((row: any) => `<tr>${columns.map(([label, key, value], index) => `<td class="${numericKeys.has(key) ? "numeric-cell" : ""}" headers="${escapeHtml(module)}-col-${index}" data-label="${escapeHtml(label)}">${escapeHtml(value(row))}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${columns.length}" class="empty">${envelopeSource(module) === "unavailable" ? "数据暂不可用" : `暂无${escapeHtml(title)}数据`}</td></tr>`}</tbody></table></div>${paginationFor(module)}</section>`;
}

function ordersView() {
  return listView("订单", "查看本单优惠后的应收本金与当前财务状态；优惠不是收款。", "mobileOrders", [
    ["订单号", "orderNo", (row) => row.orderNo || "-"], ["日期", "orderDate", (row) => row.orderDate || row.date || "-"],
    ["客户", "customer", (row) => row.customer || "-"], ["销售代表", "salesRep", (row) => row.salesRep || "-"],
    ["优惠前", "originalAmount", (row) => money(row.originalAmount ?? row.payableAmount)],
    ["商品优惠", "itemDiscountAmount", (row) => money(row.itemDiscountAmount ?? 0)],
    ["整单优惠", "orderDiscountAmount", (row) => money(row.orderDiscountAmount ?? 0)],
    ["应收", "payableAmount", (row) => money(row.payableAmount)], ["已收", "paidAmount", (row) => money(row.paidAmount)],
    ["欠款", "arrearsAmount", (row) => money(row.arrearsAmount)], ["状态", "status", (row) => row.status || "-" ]
  ]);
}

function returnsView() {
  return listView("退货", "查看退货数量、扣款金额与关联订单。", "mobileReturns", [
    ["退货单号", "returnNo", (row) => row.returnNo || "-"], ["日期", "returnDate", (row) => row.returnDate || row.date || "-"],
    ["客户", "customer", (row) => row.customer || "-"], ["销售代表", "salesRep", (row) => row.salesRep || "-"],
    ["数量", "quantity", (row) => money(row.quantity)], ["扣款", "deductionAmount", (row) => money(row.deductionAmount)]
  ]);
}

function customersView() {
  const rows = rowsFor("customerAccounts");
  const envelope = state.summary.customerAccounts;
  const amountHelp = `<section class="surface customer-amount-help"><p>今日、本月、本年与总购买金额会同时显示，无需在设置中开启。统计日期以表格中的“参考日期”为准。</p><details><summary>金额显示为 — 时如何处理</summary><ol><li>在主电脑安装支持新版云端同步的桌面修复版。</li><li>打开“云服务 → 授权与账户”，在“云端只读后台”中重新连接。</li><li>确认同步成功、最后同步时间更新后，再刷新本页面。</li></ol><p>如果桌面提示“缺少主电脑设备签名”，说明当前桌面请求不支持新同步协议，反复重连无法解决。如果检查更新仍提示已是最新版本，请联系软件管理员提供桌面修复版。</p></details></section>`;
  return `<section class="hero-row"><div><h1>客户</h1><p>按累计购买额排行，查看今日、本月、本年与总购买金额。</p></div><div class="hero-actions"><button class="refresh secondary-refresh" data-export="customerAccounts" data-focus-key="export-customerAccounts">导出 CSV</button><button class="refresh" data-refresh data-focus-key="refresh-customers">刷新</button></div></section><section class="surface table-surface"><div class="table-toolbar"><div class="table-toolbar-title"><h2>客户明细</h2><small>${sourceLabel(envelopeSource("customerAccounts"))} · 参考日期 ${escapeHtml(String(envelope?.data?.summary?.referenceDate || latestSalesDate(state.summary.dailySales)))}</small></div>${listFiltersMarkup("customers")}</div>${moduleNotice("customerAccounts")}<div class="table-wrap"><table><thead><tr><th id="customer-col-rank">排名</th><th id="customer-col-name">客户</th><th id="customer-col-rep">销售代表</th><th id="customer-col-count">订单数</th><th id="customer-col-day">今日购买额</th><th id="customer-col-month">本月购买额</th><th id="customer-col-year">本年购买额</th><th id="customer-col-total">总购买额</th><th id="customer-col-arrears">应收欠款</th></tr></thead><tbody>${rows.map((row: any, index: number) => `<tr><td headers="customer-col-rank" data-label="排名">${money((Number(envelope?.data?.page || 1) - 1) * Number(envelope?.data?.pageSize || PAGE_SIZE) + index + 1)}</td><td headers="customer-col-name" data-label="客户">${escapeHtml(row.name || "-")}</td><td headers="customer-col-rep" data-label="销售代表">${escapeHtml(row.salesRep || "-")}</td><td headers="customer-col-count" data-label="订单数">${money(row.orderCount)}</td><td headers="customer-col-day" data-label="今日购买额">${moneyMaybe(row.todayPurchaseAmount)}</td><td headers="customer-col-month" data-label="本月购买额">${moneyMaybe(row.monthPurchaseAmount)}</td><td headers="customer-col-year" data-label="本年购买额">${moneyMaybe(row.yearPurchaseAmount)}</td><td headers="customer-col-total" data-label="总购买额"><strong>${money(row.totalPurchaseAmount ?? row.orderAmount)}</strong></td><td headers="customer-col-arrears" data-label="应收欠款" class="${Number(row.arrearsAmount || 0) > 0 ? "warning-text" : ""}">${moneyMaybe(row.arrearsAmount)}</td></tr>`).join("") || `<tr><td colspan="9" class="empty">${envelopeSource("customerAccounts") === "unavailable" ? "数据暂不可用" : "暂无客户购买数据"}</td></tr>`}</tbody></table></div>${paginationFor("customerAccounts")}</section>${amountHelp}`;
}

function financeView() {
  return listView("财务", "按币种查看资金账户余额与状态。", "financeBalances", [
    ["账户", "name", (row) => row.name || row.accountName || "-"], ["币种", "currency", (row) => row.currency || "-"],
    ["余额", "balance", (row) => moneyMaybe(row.balance ?? row.currentBalance)], ["状态", "status", (row) => row.status || "-" ]
  ]);
}

function commissionView() {
  return listView("佣金", "查看客户佣金和业务员提成统计。", "commissionStats", [
    ["客户", "customer", (row) => row.customer || row.customerName || "-"], ["周期", "period", (row) => row.period || "-"],
    ["基础金额", "base", (row) => moneyMaybe(row.base ?? row.commissionBase)], ["佣金", "commission", (row) => moneyMaybe(row.commission ?? row.earnedAmount)]
  ]);
}

function securityView() {
  const source = currentViewSource();
  const mfa = state.mfa || {};
  const action = state.securityAction;
  const securityForm = action ? `<section class="surface security-action"><div class="surface-head"><div><h2>${action === "enable" ? "开启双重验证" : "关闭双重验证"}</h2><small>${action === "enable" ? "使用验证器保护新的浏览器会话。" : "需要当前密码和验证器验证码。"}</small></div></div>${state.error ? `<div class="error-banner" role="alert">${escapeHtml(state.error)}</div>` : ""}${!state.securityReauthed ? `${passwordField("security-password", "当前密码", "current-password")}<button class="secondary-action" data-security-reauth>验证密码</button>` : action === "enable" && !state.mfaSetupSecret ? `<button class="primary-button compact-button" data-mfa-setup>生成验证器密钥</button>` : action === "enable" ? `<div class="mfa-secret"><span>初始化密钥</span><code>${escapeHtml(state.mfaSetupSecret)}</code><small>将密钥添加到验证器后，输入当前 6 位验证码完成启用。</small></div><label>6 位验证码<input id="security-code" name="security-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" /></label><span class="field-error" data-security-code-error role="alert"></span><button class="primary-button compact-button" data-mfa-confirm>完成启用</button>` : `<label>当前 6 位验证码<input id="security-code" name="security-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" /></label><span class="field-error" data-security-code-error role="alert"></span><button class="primary-button compact-button" data-mfa-confirm>确认关闭</button>`}<button class="link-button" data-security-cancel>取消</button></section>` : "";
  const mfaPanel = mfa.enabled ? `<div class="security-setting"><div><span>双重验证</span><strong class="security-enabled">已启用</strong><small>每次新浏览器会话验证一次。</small></div><button class="secondary-action" data-mfa-disable>关闭</button></div>` : `<div class="security-setting"><div><span>双重验证</span><strong>未启用</strong><small>可选开启，不影响账号密码登录。</small></div><button class="secondary-action" data-mfa-enable>开启</button></div>`;
  const activity = state.activity.length ? state.activity.map((row) => `<li><span>${escapeHtml(activityLabel(row.action))}</span><small>${date(row.createdAt)} · ${escapeHtml(row.deviceLabel || "浏览器")}</small></li>`).join("") : `<li class="activity-empty">暂无安全记录</li>`;
  return `<section class="hero-row"><div><h1>设备与安全</h1><p>管理云账号会话，并查看当前后台连接状态。</p></div></section><section class="surface security-grid"><div><span>数据来源</span><strong>${sourceLabel(source)}</strong></div><div><span>主电脑状态</span><strong>${state.status?.tunnelOnline ? "Tunnel 在线" : "使用云端镜像"}</strong></div><div><span>最后同步</span><strong>${date(state.status?.lastSyncedAt)}</strong></div><div><span>当前版本</span><strong>${state.status?.lastLocalRevision || "—"}</strong></div></section><div class="security-workspace"><div class="security-account"><section class="surface security-panel"><div class="surface-head"><div><h2>账号保护</h2><small>双重验证为可选安全增强。</small></div></div>${mfaPanel}</section>${securityForm}<button class="danger-button" data-logout><span aria-hidden="true">↪</span>退出当前云账号</button></div><section class="surface activity-panel"><div class="surface-head"><div><h2>安全记录</h2><small>仅显示当前云账号的访问和安全操作。</small></div></div><ul class="activity-list">${activity}</ul></section></div>`;
}

function showFieldError(selector: string, message: string) {
  const node = app.querySelector<HTMLElement>(selector);
  if (node) node.textContent = message;
}

function bindSecurityActions() {
  app.querySelector("[data-mfa-enable]")?.addEventListener("click", () => { state.securityAction = "enable"; state.securityReauthed = false; state.mfaSetupSecret = ""; state.error = ""; render(); });
  app.querySelector("[data-mfa-disable]")?.addEventListener("click", () => { state.securityAction = "disable"; state.securityReauthed = false; state.error = ""; render(); });
  app.querySelector("[data-security-cancel]")?.addEventListener("click", () => { state.securityAction = ""; state.securityReauthed = false; state.mfaSetupSecret = ""; state.mfaSetupId = ""; state.error = ""; render(); });
  app.querySelector("[data-security-reauth]")?.addEventListener("click", async (event) => {
    if (sensitiveActionPending) return;
    const password = app.querySelector<HTMLInputElement>("#security-password")?.value || "";
    if (!password) { app.querySelector<HTMLInputElement>("#security-password")?.reportValidity(); return; }
    const epoch = sessionEpoch;
    sensitiveActionPending = true; (event.currentTarget as HTMLButtonElement).disabled = true;
    try { await reauthWithPassword(password); if (epoch !== sessionEpoch) return; state.securityReauthed = true; state.error = ""; render(); }
    catch (error) { if (epoch !== sessionEpoch) return; state.error = error instanceof Error ? error.message : String(error); render(); }
    finally { if (epoch === sessionEpoch) sensitiveActionPending = false; }
  });
  app.querySelector("[data-mfa-setup]")?.addEventListener("click", async (event) => {
    if (sensitiveActionPending) return;
    const epoch = sessionEpoch;
    sensitiveActionPending = true; (event.currentTarget as HTMLButtonElement).disabled = true;
    try { const result = await api("/v1/dashboard/mfa/setup", { method: "POST" }); if (epoch !== sessionEpoch) return; state.mfaSetupSecret = String((result as any).secret || ""); state.mfaSetupId = String((result as any).setupId || ""); state.error = ""; render(); }
    catch (error) { if (epoch !== sessionEpoch) return; if (error instanceof DashboardError && error.code === "DASHBOARD_PASSWORD_REAUTH_REQUIRED") state.securityReauthed = false; state.error = error instanceof Error ? error.message : String(error); render(); }
    finally { if (epoch === sessionEpoch) sensitiveActionPending = false; }
  });
  app.querySelector("[data-mfa-confirm]")?.addEventListener("click", async (event) => {
    if (sensitiveActionPending) return;
    const code = app.querySelector<HTMLInputElement>("#security-code")?.value.trim() || "";
    if (!/^\d{6}$/.test(code)) { showFieldError("[data-security-code-error]", "请输入验证器中完整的 6 位数字验证码。"); return; }
    const epoch = sessionEpoch;
    sensitiveActionPending = true; (event.currentTarget as HTMLButtonElement).disabled = true;
    try {
      if (state.securityAction === "enable") await api("/v1/dashboard/mfa/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, setupId: state.mfaSetupId }) });
      else await api("/v1/dashboard/mfa/disable", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
      if (epoch !== sessionEpoch) return;
      const mfa = await api("/v1/dashboard/mfa/status") as any;
      if (epoch !== sessionEpoch) return;
      state.mfa = mfa;
      state.securityAction = ""; state.securityReauthed = false; state.mfaSetupSecret = ""; state.mfaSetupId = ""; state.error = ""; state.activityLoaded = false;
      await loadActivity(); if (epoch === sessionEpoch) render();
    } catch (error) {
      if (epoch !== sessionEpoch) return;
      if (error instanceof DashboardError && ["DASHBOARD_PASSWORD_REAUTH_REQUIRED", "DASHBOARD_MFA_SETUP_EXPIRED", "DASHBOARD_MFA_SETUP_INVALID"].includes(error.code)) {
        state.securityReauthed = false; state.mfaSetupSecret = ""; state.mfaSetupId = "";
      }
      state.error = error instanceof Error ? error.message : String(error); render();
    }
    finally { if (epoch === sessionEpoch) sensitiveActionPending = false; }
  });
}

function renderChecking() {
  app.innerHTML = `<main class="login-shell"><section class="login-card checking-card" aria-live="polite"><div class="brand-mark">BM</div><div class="checking-spinner" aria-hidden="true"></div><h1>正在验证</h1><p>正在安全连接云端经营后台，请稍候。</p></section></main>`;
}

function renderLoadError() {
  app.innerHTML = `<main class="login-shell"><section class="login-card error-card"><div class="brand-mark">BM</div><h1>暂时无法进入后台</h1><p>${escapeHtml(state.error || "云服务暂时不可用，请检查网络后重试。")}</p><button class="primary-button" data-retry type="button">重新连接</button><button class="link-button" data-logout type="button"><span aria-hidden="true">↪</span>退出账号</button></section></main>`;
  app.querySelector("[data-retry]")?.addEventListener("click", () => void load({ initial: true }));
  app.querySelector("[data-logout]")?.addEventListener("click", () => void logout());
}

function fitWorkspaceTables() {
  resizeTrendCharts();
  app.querySelectorAll<HTMLElement>(".table-surface .table-wrap").forEach((table) => {
    if (window.innerWidth < 768) { table.style.removeProperty("max-height"); return; }
    const footer = table.parentElement?.querySelector<HTMLElement>(".pagination");
    const top = table.getBoundingClientRect().top + window.scrollY;
    const footerHeight = footer ? footer.getBoundingClientRect().height + 16 : 0;
    const room = window.innerHeight - top - footerHeight - 36;
    table.style.maxHeight = `${Math.max(200, room >= 200 ? room : window.innerHeight * .65)}px`;
  });
}

function renderLogin() {
  app.innerHTML = `<main class="login-shell"><div class="login-orb"></div><form class="login-card" data-login-form><div class="brand-mark">BM</div><h1>云端经营后台</h1><p>使用安装软件时注册的公司管理者云账号登录。</p>${state.error ? `<div class="error-banner" role="alert">${escapeHtml(state.error)}</div>` : ""}<label>云账号用户名<input id="username" name="username" value="${escapeHtml(state.loginUsername)}" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="输入用户名" required /></label>${passwordField("password", "密码", "current-password")}<button class="primary-button" data-login type="submit">进入后台</button><small class="login-note">后台只读；业务写入、恢复和安全配置仍保留在桌面端。</small></form></main>`;
  app.querySelectorAll<HTMLButtonElement>("[data-password-toggle]").forEach((toggle) => bindPasswordVisibilityToggle(app.querySelector<HTMLInputElement>(`#${toggle.dataset.passwordToggle}`), toggle));
  app.querySelector("[data-login-form]")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const username = app.querySelector<HTMLInputElement>("#username")!.value.trim();
    const password = app.querySelector<HTMLInputElement>("#password")!.value;
    state.loginUsername = username;
    if (!username || !password || state.loading) return;
    state.loading = true;
    state.error = "";
    state.phase = "checking";
    render();
    try {
      const session = await loginWithPassword(username, password);
      state.token = String(session.accessToken);
      state.refreshToken = String(session.refreshToken || "");
      sessionEpoch += 1;
      sessionStorage.setItem(tokenKey, state.token);
      if (state.refreshToken) sessionStorage.setItem(refreshKey, state.refreshToken);
      state.loading = false;
      await load({ initial: true });
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      state.phase = "login";
      state.loading = false;
      renderLogin();
    }
  });
}

function renderMfa() {
  app.innerHTML = `<main class="login-shell"><section class="login-card"><div class="brand-mark">BM</div><h1>验证管理者身份</h1><p ${state.error ? 'role="alert"' : ""}>${state.error ? escapeHtml(state.error) : "此云账号已启用双重验证，请输入验证器中的 6 位验证码。"}</p><label>6 位验证码<input id="mfa-code" name="mfa-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="000000" required /></label><span class="field-error" data-mfa-code-error role="alert"></span><button class="primary-button" data-mfa type="button">验证并进入</button><button class="link-button" data-logout type="button"><span aria-hidden="true">↪</span>退出账号</button></section></main>`;
  app.querySelector("[data-mfa]")?.addEventListener("click", async (event) => {
    if (sensitiveActionPending) return;
    const code = app.querySelector<HTMLInputElement>("#mfa-code")!.value.trim();
    if (!/^\d{6}$/.test(code)) { showFieldError("[data-mfa-code-error]", "请输入验证器中完整的 6 位数字验证码。"); return; }
    const epoch = sessionEpoch;
    sensitiveActionPending = true; (event.currentTarget as HTMLButtonElement).disabled = true;
    try { await api("/v1/dashboard/mfa/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) }); if (epoch !== sessionEpoch) return; state.error = ""; await load(); }
    catch (error) {
      if (epoch !== sessionEpoch) return;
      if (error instanceof DashboardError && ["DASHBOARD_MFA_NOT_CONFIGURED", "DASHBOARD_MFA_NOT_ENABLED", "DASHBOARD_MFA_STATE_CHANGED"].includes(error.code)) {
        state.error = ""; await load({ initial: true }); return;
      }
      state.error = error instanceof Error ? error.message : String(error); renderMfa();
    }
    finally { if (epoch === sessionEpoch) sensitiveActionPending = false; }
  });
  app.querySelector<HTMLInputElement>("#mfa-code")?.addEventListener("keydown", (event) => { if (event.key === "Enter") app.querySelector<HTMLButtonElement>("[data-mfa]")?.click(); });
  app.querySelector("[data-logout]")?.addEventListener("click", () => void logout());
}

function render(preserveShell = false, keepDrafts = false) {
  deferredRefreshRender = false;
  trendCharts = [];
  const renderId = ++renderSequence;
  requestAnimationFrame(() => { if (renderId === renderSequence) fitWorkspaceTables(); });
  disposeFilterControls();
  disposeGoodsSuggestions();
  document.body.classList.toggle("modal-open", state.phase === "app" && (state.moreOpen || Boolean(state.pendingExport)));
  if (!state.token || state.phase === "login") return renderLogin();
  if (state.phase === "checking") return renderChecking();
  if (state.phase === "mfa") return renderMfa();
  if (state.phase === "error") return renderLoadError();
  const activeSource = currentViewSource();
  const body = state.active === "inventory" ? inventoryView() : state.active === "inventoryWarn" ? inventoryWarningView() : state.active === "sales" ? salesView() : state.active === "ranking" ? rankingView() : state.active === "orders" ? ordersView() : state.active === "returns" ? returnsView() : state.active === "customers" ? customersView() : state.active === "finance" ? financeView() : state.active === "commission" ? commissionView() : state.active === "security" ? securityView() : overview();
  const pageMarkup = `${freshnessBanner()}${state.notice ? `<div class="info-banner" role="status">${escapeHtml(state.notice)}</div>` : ""}${state.error && !state.pendingExport && !state.securityAction ? `<div class="error-banner" role="alert">${escapeHtml(state.error)}</div>` : ""}${body}`;
  const syncMarkup = `<span class="status-dot ${activeSource === "live" ? "live" : activeSource === "mixed" ? "mixed" : "mirror"}"></span>${sourceLabel(activeSource)} · ${date(currentDataTimestamp())}`;
  const existingPage = app.querySelector<HTMLElement>(".page");
  if (preserveShell && existingPage && !state.moreOpen && !state.pendingExport) {
    const drafts = keepDrafts ? [...existingPage.querySelectorAll<HTMLFormElement>("form")].map((form) => [...form.querySelectorAll<HTMLInputElement>("input, select, textarea")].map((field) => ({
      id: field.id, name: field.name, value: field.value, active: document.activeElement === field,
      start: typeof field.selectionStart === "number" ? field.selectionStart : null,
      end: typeof field.selectionEnd === "number" ? field.selectionEnd : null
    }))) : [];
    const windowScroll = { x: window.scrollX, y: window.scrollY };
    const rankScroll = existingPage.querySelector<HTMLElement>(".ranking-scroll");
    if (rankingScrollOverride !== null) { rankingScrollTop = rankingScrollOverride; rankingScrollOverride = null; }
    else if (rankScroll) rankingScrollTop = rankScroll.scrollTop;
    const tableScroll = [...existingPage.querySelectorAll<HTMLElement>(".table-wrap")].map((node) => ({ left: node.scrollLeft, top: node.scrollTop }));
    const focused = app.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const focusKey = focused?.dataset.focusKey || "";
    existingPage.innerHTML = pageMarkup;
    const nextForms = [...existingPage.querySelectorAll<HTMLFormElement>("form")];
    let draftFocus: { node: HTMLInputElement; start: number | null; end: number | null } | null = null;
    drafts.forEach((fields, index) => fields.forEach((field) => {
      const node = field.id ? nextForms[index]?.querySelector<HTMLInputElement>(`#${CSS.escape(field.id)}`)
        : field.name ? nextForms[index]?.querySelector<HTMLInputElement>(`[name="${CSS.escape(field.name)}"]`) : null;
      if (node) { node.value = field.value; if (field.active) draftFocus = { node, start: field.start, end: field.end }; }
    }));
    existingPage.classList.add("is-refresh-update");
    const topbar = app.querySelector<HTMLElement>(".topbar-actions");
    if (topbar) topbar.innerHTML = topbarActions(syncMarkup);
    const foot = app.querySelector<HTMLElement>(".sidebar-foot");
    if (foot) foot.innerHTML = `<span class="status-dot ${activeSource === "live" ? "live" : activeSource === "mixed" ? "mixed" : "mirror"}"></span><div><strong>${sourceLabel(activeSource)}</strong><small>只读安全连接</small></div>`;
    bindDynamicAppActions();
    requestAnimationFrame(() => {
      if (renderId !== renderSequence) return;
      window.scrollTo(windowScroll.x, windowScroll.y);
      [...existingPage.querySelectorAll<HTMLElement>(".table-wrap")].forEach((node, index) => { node.scrollLeft = tableScroll[index]?.left || 0; node.scrollTop = tableScroll[index]?.top || 0; });
      const ranking = existingPage.querySelector<HTMLElement>(".ranking-scroll");
      if (ranking) ranking.scrollTop = rankingScrollTop;
      if (focusKey) [...app.querySelectorAll<HTMLElement>("[data-focus-key]")].find((node) => node.dataset.focusKey === focusKey)?.focus({ preventScroll: true });
      if (draftFocus) {
        draftFocus.node.focus({ preventScroll: true });
        if (draftFocus.start !== null) draftFocus.node.setSelectionRange(draftFocus.start,draftFocus.end);
      }
    });
    return;
  }
  const primaryMobile = navItems.slice(0, 4);
  const extraMobile = navItems.slice(4);
  const activeNav = state.active === "inventoryWarn" ? "inventory" : state.active === "ranking" ? "sales" : state.active;
  const moreActive = extraMobile.some(([id]) => id === activeNav);
  const moreSheet = state.moreOpen ? `<div class="more-backdrop" data-more-close></div><section class="more-sheet" role="dialog" aria-modal="true" aria-label="更多业务入口" tabindex="-1"><button class="sheet-close" data-more-close type="button" aria-label="关闭更多入口">×</button><div class="sheet-handle" aria-hidden="true"></div><h2>更多</h2><div class="more-grid">${extraMobile.map(([id, label, icon]) => `<button class="more-item ${activeNav === id ? "active" : ""}" data-nav="${id}"><i aria-hidden="true">${icon}</i><span>${label}</span></button>`).join("")}</div></section>` : "";
  const reauthModal = state.pendingExport ? `<div class="modal-backdrop" data-reauth-cancel></div><section class="reauth-card" role="dialog" aria-modal="true" aria-labelledby="reauth-title"><h2 id="reauth-title">重新验证密码</h2><p>导出业务明细前，请再次输入当前云账号密码。</p>${state.error ? `<div class="error-banner" role="alert">${escapeHtml(state.error)}</div>` : ""}${passwordField("reauth-password", "当前密码", "current-password")}<div class="modal-actions"><button class="link-button" data-reauth-cancel>取消</button><button class="primary-button compact-button" data-reauth-confirm>验证并导出</button></div></section>` : "";
  app.innerHTML = `<div class="app-shell"><aside class="sidebar"><div class="brand"><div class="brand-mark">${escapeHtml((state.companyName || "BM").slice(0, 2).toUpperCase())}</div><div><strong>${escapeHtml(state.companyName || "经营后台")}</strong><small>云端经营后台</small></div></div><nav aria-label="业务导航">${navItems.map(([id, label, icon]) => `<button class="nav-item ${activeNav === id ? "active" : ""}" data-nav="${id}" ${activeNav === id ? 'aria-current="page"' : ""}><i aria-hidden="true">${icon}</i><span>${label}</span></button>`).join("")}</nav><div class="sidebar-foot"><span class="status-dot ${activeSource === "live" ? "live" : activeSource === "mixed" ? "mixed" : "mirror"}"></span><div><strong>${sourceLabel(activeSource)}</strong><small>只读安全连接</small></div></div></aside><main class="content"><header class="topbar"><div class="topbar-identity"><span class="breadcrumb">${escapeHtml(state.companyName || "云端空间")}</span><strong>管理者视图</strong></div><div class="topbar-actions">${topbarActions(syncMarkup)}</div></header><div class="page">${pageMarkup}</div></main><nav class="bottom-nav" aria-label="手机业务导航">${primaryMobile.map(([id, label, icon]) => `<button class="nav-item ${activeNav === id ? "active" : ""}" data-nav="${id}" ${activeNav === id ? 'aria-current="page"' : ""}><i aria-hidden="true">${icon}</i><span>${label}</span></button>`).join("")}<button class="nav-item ${moreActive ? "active" : ""}" data-more aria-expanded="${state.moreOpen ? "true" : "false"}"><i aria-hidden="true">•••</i><span>更多</span></button></nav>${moreSheet}${reauthModal}</div>`;
  app.querySelectorAll<HTMLElement>("[data-nav]").forEach((node) => node.addEventListener("click", () => {
    navigateToView(node.dataset.nav || "overview");
  }));
  app.querySelector("[data-more]")?.addEventListener("click", () => { state.moreOpen = !state.moreOpen; render(); });
  app.querySelectorAll<HTMLElement>("[data-more-close]").forEach((node) => node.addEventListener("click", () => { state.moreOpen = false; render(); requestAnimationFrame(() => app.querySelector<HTMLElement>("[data-more]")?.focus()); }));
  bindDynamicAppActions();
}

function navigateToView(view: string) {
  state.active = view;
  state.error = ""; state.notice = ""; state.moreOpen = false;
  if (view !== "security") { state.securityAction = ""; state.securityReauthed = false; state.mfaSetupSecret = ""; state.mfaSetupId = ""; }
  state.loadingModules = new Set(modulesForView());
  render();
  window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  const heading = app.querySelector<HTMLElement>(".hero-row h1");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus({ preventScroll: true });
  if (state.loading) queuedViewLoad = true;
  else void load({ initial: false });
  if (view === "security") void loadActivity();
}

function openOverviewSales() {
    const anchor = state.overviewPeriod || periodValue(state.overviewMode, state.overviewAnchorDate || isoToday());
    state.salesFilters = { ...periodRange(state.overviewMode, anchor), salesRep: "", metric: "payableAmount" };
    state.salesFiltersDraft = { ...state.salesFilters };
    state.pages.dailySales = 1;
    navigateToView("sales");
}

function bindDynamicAppActions() {
  disposeFilterControls = mountFilterControls(app);
  disposeGoodsSuggestions = mountGoodsSuggestions(app, async (search, signal) => {
    const result = await api(dashboardBatchUrl(["goodsManage"], 1, 50, { search }), { signal }) as any;
    if (result.mfa?.enabled && !result.mfa?.verified) { state.phase = "mfa"; render(); return { rows: [] }; }
    const envelope = normalizeEnvelope("goodsManage", result.modules?.goodsManage);
    return { rows: envelope.ok === false || envelope.data?.source === "unavailable" ? [] : envelope.data?.rows || [], partial: envelope.data?.truncated === true };
  });
  app.querySelector<HTMLSelectElement>("[data-refresh-mode]")?.addEventListener("change", (event) => {
    state.refreshMode = (event.currentTarget as HTMLSelectElement).value as typeof state.refreshMode;
    localStorage.setItem("bm-dashboard-refresh-mode", state.refreshMode);
    state.unchangedChecks = 0; updateRefreshStatus(); scheduleRefresh();
  });
  app.querySelector<HTMLSelectElement>('[data-money-currency]')?.addEventListener('change',event=>{
    const code=(event.currentTarget as HTMLSelectElement).value;if(!state.supportedCurrencies.includes(code))return;
    exportController?.abort();exportSequence++;exportPending=false;state.pendingExport='';
    state.currencyCode=code;state.pages={};state.summary={};state.overviewPeriods={};state.batchVersions={};state.salesDataKey='';rankingPages.clear();rankingKey='';
    loadSequence++;state.loading=false;void load({preserveDrafts:true});
  });
  app.querySelectorAll<HTMLFormElement>("[data-list-filter]").forEach((form) => form.addEventListener("submit", (event) => {
    event.preventDefault(); const values = new FormData(form);
    const view = form.dataset.listFilter!;
    state.listFilters[view] = { search: String(values.get("search") || ""), arrearsOnly: String(values.get("arrearsOnly") || ""),
      ...(view === "inventory" ? { categoryIds: String(values.get("categoryIds") || "") } : {}) };
    state.goodsSelections[view] = form.dataset.selectedGoods || "";
    state.pages[moduleByView[state.active]] = 1;
    if (state.loading) queuedViewLoad = true; else void load();
  }));
  app.querySelectorAll<HTMLButtonElement>("[data-list-reset]").forEach((button) => button.addEventListener("click", () => {
    delete state.listFilters[button.dataset.listReset!]; delete state.goodsSelections[button.dataset.listReset!];
    state.pages[moduleByView[state.active]] = 1;
    if (state.loading) queuedViewLoad = true; else void load();
  }));
  app.querySelectorAll<HTMLButtonElement>("[data-attention]").forEach((button) => button.addEventListener("click", () => {
    const view = button.dataset.attention!;
    state.listFilters[view] = { search: "", arrearsOnly: view === "inventoryWarn" ? "" : "1" };
    state.pages[moduleByView[view]] = 1; navigateToView(view);
  }));
  app.querySelector("[data-ranking-expand]")?.addEventListener("click", () => navigateToView("ranking"));
  app.querySelector("[data-ranking-back]")?.addEventListener("click", () => navigateToView("overview"));
  app.querySelector("[data-ranking-mode]")?.addEventListener("click", () => {
    state.rankingMode = state.rankingMode === "total" ? "period" : "total";
    rankingPages.clear(); rankingScrollTop = 0; state.rankingPage = 1; render(true);
    if (state.loading) queuedViewLoad = true; else void load();
  });
  app.querySelector<HTMLFormElement>("[data-ranking-search]")?.addEventListener("submit", (event) => {
    event.preventDefault(); state.rankingSearch = String(new FormData(event.currentTarget as HTMLFormElement).get("search") || "");
    rankingPages.clear(); rankingScrollTop = 0; state.rankingPage = 1; void load();
  });
  app.querySelector("[data-ranking-more]")?.addEventListener("click", () => void loadRankingPage(Math.max(1, ...rankingPages.keys()) + 1, true));
  const rankScroll = app.querySelector<HTMLElement>(".ranking-scroll");
  if (rankScroll) {
    rankScroll.scrollTop = rankingScrollTop;
    rankScroll.addEventListener("scroll", () => {
      rankingScrollTop = rankScroll.scrollTop;
      const page = Math.floor(rankingScrollTop / (RANK_ROW_HEIGHT * PAGE_SIZE)) + 1;
      state.rankingPage = Math.min(page, Number(state.summary.salesRanking?.data?.pageCount || 1));
      if (!rankingPages.has(page)) void loadRankingPage(page);
      else if ((rankingScrollTop + rankScroll.clientHeight) / RANK_ROW_HEIGHT > page * PAGE_SIZE - 8) void loadRankingPage(page + 1);
    }, { passive: true });
  }
  app.querySelector("[data-open-sales-trend]")?.addEventListener("click", openOverviewSales);
  app.querySelectorAll<HTMLButtonElement>("[data-metric-target]").forEach((node) => node.addEventListener("click", () => {
    const target = node.dataset.metricTarget;
    if (target === "sales") openOverviewSales();
    else if (target === "inventory" || target === "inventoryWarn") {
      state.pages[moduleByView[target]] = 1;
      navigateToView(target);
    }
  }));
  app.querySelectorAll<HTMLButtonElement>("[data-inventory-view]").forEach((node) => node.addEventListener("click", () => {
    const target = node.dataset.inventoryView;
    if (target === "inventory" || target === "inventoryWarn") {
      state.pages[moduleByView[target]] = 1;
      navigateToView(target);
    }
  }));
  app.querySelectorAll<HTMLButtonElement>("[data-refresh]").forEach((node) => node.addEventListener("click", () => { if (state.loading) return; node.disabled = true; state.unchangedChecks = 0; void load({ initial: false, preserveDrafts: true }); }));
  app.querySelectorAll<HTMLButtonElement>("[data-page-module]").forEach((node) => node.addEventListener("click", () => void loadModulePage(node.dataset.pageModule || "", Number(node.dataset.page || 1))));
  app.querySelectorAll<HTMLButtonElement>("[data-overview-mode]").forEach((node) => node.addEventListener("click", () => {
    state.overviewMode = (node.dataset.overviewMode as "day" | "month" | "year") || "day";
    state.overviewPeriod = "";
    state.overviewDraftMode = state.overviewMode;
    state.overviewDraftPeriod = node.dataset.overviewValue || "";
    state.error = "";
    rankingPages.clear(); rankingScrollTop = 0; state.rankingPage = 1; render(true);
    if (state.loading) queuedViewLoad = true; else void load();
  }));
  app.querySelector("[data-overview-mode-select]")?.addEventListener("change", (event) => {
    const select = event.currentTarget as HTMLSelectElement;
    state.overviewDraftMode = (select.value as "day" | "month" | "year") || "day";
    const input = app.querySelector<HTMLInputElement>("[data-overview-period-input]");
    if (input) {
      setPeriodControlKind(input, state.overviewDraftMode, periodValue(state.overviewDraftMode, state.overviewAnchorDate || isoToday()));
      state.overviewDraftPeriod = input.value;
    }
  });
  bindTrendPoints();
  app.querySelector("[data-overview-form]")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (state.loading) return;
    const mode = state.overviewDraftMode;
    const value = String(app.querySelector<HTMLInputElement>("[data-overview-period-input]")?.value || "").trim();
    const valid = mode === "day" ? /^\d{4}-\d{2}-\d{2}$/.test(value) : mode === "month" ? /^\d{4}-\d{2}$/.test(value) : /^\d{4}$/.test(value);
    if (!valid) { state.error = "请选择有效的日期、月份或年份。"; render(true); return; }
    state.overviewMode = mode;
    state.overviewPeriod = value;
    state.overviewDraftPeriod = value;
    await load({ initial: false });
  });
  app.querySelector<HTMLInputElement>("[data-overview-period-input]")?.addEventListener("input", (event) => {
    state.overviewDraftPeriod = (event.currentTarget as HTMLInputElement).value;
  });
  app.querySelector("[data-sales-filter]")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const values = new FormData(form);
    state.salesFiltersDraft = {
      startDate: String(values.get("startDate") || ""),
      endDate: String(values.get("endDate") || ""),
      salesRep: String(values.get("salesRep") || ""),
      metric: String(values.get("metric") || "payableAmount")
    };
    if (state.salesFiltersDraft.startDate && state.salesFiltersDraft.endDate && state.salesFiltersDraft.startDate > state.salesFiltersDraft.endDate) {
      state.error = "开始日期不能晚于结束日期。"; render(true); return;
    }
    state.salesFilters = { ...state.salesFiltersDraft };
    state.pages.dailySales = 1;
    state.loadingModules = new Set(["dailySales"]);
    render(true);
    if (state.loading) queuedViewLoad = true;
    else void load({ initial: false });
  });
  app.querySelector("[data-sales-reset]")?.addEventListener("click", () => {
    state.salesFilters = { startDate: "", endDate: "", salesRep: "", metric: "payableAmount" };
    state.salesFiltersDraft = { ...state.salesFilters };
    state.pages.dailySales = 1;
    state.loadingModules = new Set(["dailySales"]);
    render(true);
    if (state.loading) queuedViewLoad = true;
    else void load({ initial: false });
  });
  const salesForm = app.querySelector<HTMLFormElement>("[data-sales-filter]");
  salesForm?.addEventListener("input", () => {
    const values = new FormData(salesForm);
    state.salesFiltersDraft = { startDate: String(values.get("startDate") || ""), endDate: String(values.get("endDate") || ""),
      salesRep: String(values.get("salesRep") || ""), metric: String(values.get("metric") || "payableAmount") };
  });
  app.querySelectorAll<HTMLButtonElement>("[data-password-toggle]").forEach((toggle) => bindPasswordVisibilityToggle(app.querySelector<HTMLInputElement>(`#${toggle.dataset.passwordToggle}`), toggle));
  bindSecurityActions();
  app.querySelectorAll<HTMLElement>("[data-export]").forEach((node) => node.addEventListener("click", async () => {
    await exportModule(node.dataset.export || "");
  }));
  app.querySelectorAll("[data-reauth-cancel]").forEach((node) => node.addEventListener("click", () => { const module = state.pendingExport; state.pendingExport = ""; state.error = ""; render(); requestAnimationFrame(() => app.querySelector<HTMLElement>(`[data-export="${module}"]`)?.focus()); }));
  app.querySelector("[data-reauth-confirm]")?.addEventListener("click", async (event) => {
    if (sensitiveActionPending) return;
    const password = app.querySelector<HTMLInputElement>("#reauth-password")?.value || "";
    const module = state.pendingExport;
    const epoch = sessionEpoch;
    if (!password || !module) { app.querySelector<HTMLInputElement>("#reauth-password")?.reportValidity(); return; }
    sensitiveActionPending = true; (event.currentTarget as HTMLButtonElement).disabled = true;
    try { await reauthWithPassword(password); if (epoch !== sessionEpoch) return; state.pendingExport = ""; state.error = ""; render(); await exportModule(module); }
    catch (error) { if (epoch === sessionEpoch) { state.error = error instanceof Error ? error.message : String(error); render(); } }
    finally { if (epoch === sessionEpoch) sensitiveActionPending = false; }
  });
  app.querySelector<HTMLInputElement>("#reauth-password")?.addEventListener("keydown", (event) => { if (event.key === "Enter") app.querySelector<HTMLButtonElement>("[data-reauth-confirm]")?.click(); });
  app.onkeydown = (event) => {
    const modal = app.querySelector<HTMLElement>(".reauth-card, .more-sheet");
    if (event.key === "Tab" && modal) {
      const controls = [...modal.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])")].filter((node) => node.offsetParent !== null);
      if (controls.length) {
        const first = controls[0]; const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
      return;
    }
    if (event.key !== "Escape") return;
    if (state.pendingExport) { const module = state.pendingExport; state.pendingExport = ""; state.error = ""; render(); requestAnimationFrame(() => app.querySelector<HTMLElement>(`[data-export="${module}"]`)?.focus()); }
    else if (state.moreOpen) { state.moreOpen = false; render(); requestAnimationFrame(() => app.querySelector<HTMLElement>("[data-more]")?.focus()); }
  };
  const overlayOpen = Boolean(state.pendingExport || state.moreOpen);
  app.querySelectorAll<HTMLElement>(".content,.sidebar,.bottom-nav").forEach((node) => { node.inert = overlayOpen; });
  const focusSelector = state.pendingExport ? "#reauth-password" : state.moreOpen ? ".more-item" : "";
  if (focusSelector) requestAnimationFrame(() => app.querySelector<HTMLElement>(focusSelector)?.focus());
  app.querySelector("[data-logout]")?.addEventListener("click", () => void logout());
}

async function exportModule(module: string) {
  if (exportPending) return;
  exportPending = true;
  exportController = new AbortController();
  const sequence = ++exportSequence;
  try { await exportModuleRequest(module, true, sessionEpoch, sequence); }
  finally { if (sequence === exportSequence) exportPending = false; }
}

async function exportModuleRequest(module: string, canRefresh: boolean, epoch = sessionEpoch, sequence = exportSequence, capturedParams?: string): Promise<void> {
  const generation = state.status?.ledgerGeneration || "";
  const current = () => epoch === sessionEpoch && sequence === exportSequence && generation === (state.status?.ledgerGeneration || "");
  try {
    const params = capturedParams ? new URLSearchParams(capturedParams) : dashboardFilterParams(module === moduleByView[state.active] ? filtersForView() : module === "customerAccounts" ? { dashboardView: "customer" } : {});
    params.set("limit", "10000");
    const response = await fetchWithTimeout(`/v1/dashboard/export/${encodeURIComponent(module)}?${params}`, { headers: { authorization: `Bearer ${state.token}`, "x-dashboard-ledger-generation": generation }, signal: exportController?.signal }, EXPORT_TIMEOUT_MS, "blob");
    if (!current()) return;
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      if (!current()) return;
      if (payload?.error?.code === "DASHBOARD_PASSWORD_REAUTH_REQUIRED") { state.pendingExport = module; state.error = ""; render(); return; }
      if (payload?.error?.code === "DASHBOARD_MFA_REQUIRED") { state.phase = "mfa"; state.error = ""; render(); return; }
      if (response.status === 401 && canRefresh && await refreshSession()) { if (current()) return exportModuleRequest(module, false, epoch, sequence, params.toString()); return; }
      throw new Error(payload?.error?.message || "导出失败，请稍后重试。");
    }
    const blob = await response.blob();
    if (!current()) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `business-manager-${module}.csv`; link.hidden = true;
    document.body.append(link); link.click(); link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    state.activityLoaded = false;
    if (response.headers.get("x-dashboard-export-truncated") === "1") {
      const rows = response.headers.get("x-dashboard-export-rows") || "10,000";
      const total = response.headers.get("x-dashboard-export-total") || "更多";
      state.notice = `本次已导出 ${rows} 行，云端镜像共 ${total} 行；超过 10,000 行的完整明细请在桌面端导出。`;
      render(true);
    }
  } catch (error) { if (current()) { state.error = error instanceof Error ? error.message : String(error); render(); } }
}

async function revokeCapturedSession(accessToken: string, refreshToken: string) {
  if (!accessToken) return true;
  if (await revokeAccessToken(accessToken)) return true;
  if (!refreshToken) return false;
  try {
    const refreshed = await fetchWithTimeout("/v1/sessions/refresh", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ refreshToken })
    }, LOGOUT_TIMEOUT_MS);
    const payload = await refreshed.json().catch(() => ({}));
    return Boolean(refreshed.ok && payload.session?.accessToken && await revokeAccessToken(String(payload.session.accessToken)));
  } catch (_error) {
    return false;
  }
}

function clearSessionState(error = "") {
  sessionController.abort(); sessionController = new AbortController();
  exportController?.abort(); exportController = null;
  exportSequence += 1; exportPending = false; sensitiveActionPending = false;
  rankingPages.clear(); rankingKey = ""; rankingScrollTop = 0; rankingScrollOverride = null; rankingLoading = false;
  window.clearTimeout(refreshTimer);
  sessionStorage.removeItem(tokenKey); sessionStorage.removeItem(refreshKey);
  sessionEpoch += 1;
  loadSequence += 1;
  queuedViewLoad = false;
  activityLoadPromise = null;
  state.token = ""; state.refreshToken = ""; state.phase = "login"; state.active = "overview";
  state.companyName = ""; state.username = "";
  state.amountFormatVersion=1;state.currencyCode='NGN';state.supportedCurrencies=['NGN'];
  state.summary = {}; state.salesDataKey = ""; state.pages = {}; state.status = null;
  state.batchVersions = {}; state.listFilters = {}; state.goodsSelections = {}; state.trendSelections = {}; state.checkedAt = ""; state.unchangedChecks = 0; state.refreshFailures = 0;
  state.mfa = null; state.activity = []; state.activityLoaded = false;
  state.securityAction = ""; state.securityReauthed = false; state.mfaSetupSecret = ""; state.mfaSetupId = "";
  state.pendingExport = ""; state.moreOpen = false; state.loading = false; state.notice = ""; state.loadingModules.clear();
  state.overviewPeriods = {}; state.overviewMode = "day"; state.overviewPeriod = "";
  state.overviewDraftMode = "day"; state.overviewDraftPeriod = ""; state.overviewAnchorDate = "";
  state.rankingMode = "period"; state.rankingSearch = ""; state.rankingPage = 1;
  state.salesFilters = { startDate: "", endDate: "", salesRep: "", metric: "payableAmount" }; state.salesFiltersDraft = { ...state.salesFilters };
  state.error = error;
  render();
}

function logout() {
  const accessToken = state.token;
  const refreshToken = state.refreshToken;
  clearSessionState();
  const logoutEpoch = sessionEpoch;
  void revokeCapturedSession(accessToken, refreshToken).then((serverRevoked) => {
    if (!serverRevoked && sessionEpoch === logoutEpoch && !state.token) {
      state.error = "本机已经退出，但云端会话撤销失败；下次联网登录后请检查安全记录。";
      renderLogin();
    }
  });
}

async function loadActivity() {
  if (!state.token || state.activityLoaded) return;
  if (activityLoadPromise) return activityLoadPromise;
  const epoch = sessionEpoch;
  activityLoadPromise = (async () => {
    try {
      const result = await api("/v1/dashboard/security/activity?limit=20");
      if (epoch !== sessionEpoch) return;
      state.activity = Array.isArray((result as any).rows) ? (result as any).rows : [];
      state.activityLoaded = true;
      if (state.active === "security" && !state.securityAction) render(true);
    } catch (error) {
      if (epoch !== sessionEpoch) return;
      state.error = error instanceof Error ? error.message : String(error);
      if (state.active === "security" && !state.securityAction) render(true);
    } finally {
      if (epoch === sessionEpoch) activityLoadPromise = null;
    }
  })();
  return activityLoadPromise;
}

async function load({ initial = false, automatic = false, preserveDrafts = automatic }: { initial?: boolean; automatic?: boolean; preserveDrafts?: boolean } = {}) {
  if (state.loading) return;
  const loadId = ++loadSequence;
  const epoch = sessionEpoch;
  const view = state.active;
  const filters = filtersForView(view);
  let filterKey = JSON.stringify(filters);
  state.loading = true;
  state.error = "";
  updateRefreshStatus();
  if (initial) { state.phase = "checking"; render(); }
  try {
    if (initial) {
      const entry = await api("/v1/dashboard/entry");
      const expectedHost = new URL(String((entry as any).dashboardUrl || "")).hostname;
      if (expectedHost && location.hostname !== expectedHost && location.hostname !== "127.0.0.1" && location.hostname !== "localhost") {
        location.href = String((entry as any).dashboardUrl);
        return;
      }
      const bootstrap = await api("/v1/dashboard/bootstrap");
      if (epoch !== sessionEpoch) return;
      state.username = String((bootstrap as any).account?.username || "");
      state.companyName = String((bootstrap as any).account?.companyName || "");
      state.amountFormatVersion=Number((bootstrap as any).account?.amountFormatVersion||1);
      state.currencyCode=String((bootstrap as any).account?.currencyCode||'NGN');
      state.supportedCurrencies=Array.isArray((bootstrap as any).account?.supportedCurrencies)?(bootstrap as any).account.supportedCurrencies:[state.currencyCode];
      filterKey=JSON.stringify(filtersForView(view));
      state.mfa = (bootstrap as any).mfa || null;
      setDashboardStatus({ ...((bootstrap as any).tenant || {}), source: "mirror" } as any);
      if (state.mfa?.enabled && !state.mfa?.verified) {
        state.phase = "mfa";
        render();
        return;
      }
    }
    if (view === "security") {
      const status = await api("/v1/dashboard/status");
      if (epoch !== sessionEpoch) return;
      setDashboardStatus(status);
      state.mfa = (status as any).mfa || state.mfa;
      if (state.mfa?.enabled && !state.mfa?.verified) { state.phase = "mfa"; render(); return; }
    } else {
      const modules = modulesForView(view);
      state.loadingModules = new Set(modules);
      const module = modules.length === 1 ? modules[0] : "";
      const page = module && pagedModules.has(module) ? state.pages[module] || 1 : 1;
      const batch = await fetchWorkspaceBatch(view, automatic);
      if (loadId !== loadSequence || epoch !== sessionEpoch || !currentRequest(view, filterKey)) return;
      state.checkedAt = new Date().toISOString();
      state.refreshFailures = 0;
      if (batch.version) {
        state.batchVersions[batch.cacheKey] = batch.version;
        while (Object.keys(state.batchVersions).length > 64) delete state.batchVersions[Object.keys(state.batchVersions)[0]];
      }
      if (batch.status) setDashboardStatus(batch.status);
      if (batch.mfa) state.mfa = batch.mfa;
      if (batch.unchanged) {
        state.unchangedChecks += 1;
        updateRefreshStatus();
        return;
      }
      state.unchangedChecks = 0;
      Object.assign(state.summary, batch.modules);
      if (batch.modules.dailySales) state.salesDataKey = view === "sales" ? filterKey : "";
      for (const name of modules) {
        if (pagedModules.has(name)) state.pages[name] = Number(batch.modules[name]?.data?.page || page);
      }
      if (view === "overview") {
        const oldDefault = periodValue(state.overviewDraftMode, state.overviewAnchorDate || isoToday());
        state.overviewAnchorDate = batch.anchorDate || latestSalesDate(batch.modules.dailySales);
        if (!state.overviewPeriod && state.overviewDraftMode === state.overviewMode && state.overviewDraftPeriod === oldDefault) {
          state.overviewDraftPeriod = periodValue(state.overviewDraftMode,state.overviewAnchorDate);
          const input = app.querySelector<HTMLInputElement>("[data-overview-period-input]");
          if (input && input.value === oldDefault && !hasActiveEditor()) input.value = state.overviewDraftPeriod;
        }
        state.overviewPeriods = batch.overviewPeriods || {};
      }
      if (batch.modules.salesRanking) {
        acceptRanking(batch.modules.salesRanking);
        const position = Number(batch.modules.salesRanking.data?.anchorRank || 0);
        if (batch.anchor && position && batch.rankingFilterKey === JSON.stringify(rankingFilters())) rankingScrollOverride = Math.max(0, (position - 1) * RANK_ROW_HEIGHT - batch.anchor.offset);
      }
    }
    state.phase = "app";
  } catch (error) {
    if (loadId !== loadSequence || epoch !== sessionEpoch || !currentRequest(view, filterKey)) return;
    if (automatic) state.refreshFailures += 1;
    if (error instanceof DashboardError && error.code === "DASHBOARD_MFA_REQUIRED") {
      state.error = "";
      state.phase = "mfa";
      render();
      return;
    }
    state.error = error instanceof Error ? error.message : String(error);
    if (!state.token) { state.phase = "login"; render(); return; }
    if (initial && state.phase === "checking") { state.phase = "error"; render(); return; }
    state.loadingModules.clear();
    if (!state.securityAction && !state.pendingExport) {
      if (automatic && (hasActiveEditor() || hasOpenFilterPopover())) deferredRefreshRender = true;
      else render(state.phase === "app", preserveDrafts);
    }
    return;
  } finally {
    if (loadId !== loadSequence) return;
    finishLoad(loadId);
    scheduleRefresh();
  }
  if (loadId === loadSequence && state.phase === "app" && !state.securityAction && !state.pendingExport) {
    if (automatic && (hasActiveEditor() || hasOpenFilterPopover())) deferredRefreshRender = true;
    else render(!initial, preserveDrafts);
  }
}

function hasActiveEditor() {
  return Boolean(document.activeElement?.matches("input, textarea, select")
    && document.activeElement.closest("[data-sales-filter], [data-overview-form], [data-list-filter], [data-ranking-search]"));
}

function autoRefreshAllowed() {
  return navigator.onLine && document.visibilityState === "visible" && state.phase === "app" && !state.loading && !rankingLoading && !state.securityAction && !state.pendingExport
    && !hasOpenFilterPopover() && !hasActiveEditor();
}
function resumeRefresh() {
  if (state.refreshMode !== "manual" && autoRefreshAllowed()) { state.unchangedChecks = 0; void load({ automatic: true }); }
}
document.addEventListener("visibilitychange", resumeRefresh);
window.addEventListener("online", resumeRefresh);
document.addEventListener("focusout", () => queueMicrotask(() => {
  if (deferredRefreshRender && state.phase === "app" && !hasActiveEditor() && !hasOpenFilterPopover()) render(true,true);
}));
window.addEventListener("resize", () => { if (state.moreOpen && window.innerWidth >= 768) { state.moreOpen = false; render(); } else requestAnimationFrame(fitWorkspaceTables); });
if (state.token) void load({ initial: true }); else render();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
