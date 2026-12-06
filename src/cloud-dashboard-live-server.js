"use strict";

const http = require("http");
const crypto = require("crypto");
const { URL } = require("url");
const { dashboardAllowedModules, buildDashboardSummary, queryDashboardModule, dashboardTimeContext } = require("./cloud-dashboard");

const LIVE_PORT = 8790;
const LIVE_HOST = "127.0.0.1";

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(body);
}

function authorized(req, expected) {
  const supplied = String(req.headers["x-dashboard-live-token"] || "");
  if (!expected || !supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createCloudDashboardLiveServer(options = {}) {
  const queryDatabaseList = options.queryDatabaseList;
  const queryDatabaseStats = options.queryDatabaseStats;
  const queryDatabaseBootstrap = options.queryDatabaseBootstrap;
  const queryDashboardRevision = options.queryDashboardRevision;
  const queryLedgerGeneration = options.queryLedgerGeneration;
  const token = String(options.token || "");
  const isCurrent = typeof options.isCurrent === "function" ? options.isCurrent : null;
  const host = String(options.host || LIVE_HOST);
  const configuredPort = Number.isInteger(Number(options.port)) ? Number(options.port) : LIVE_PORT;
  let server = null;

  async function route(req, res) {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { ok: false, error: { code: "DASHBOARD_READ_ONLY", message: "实时后台接口只读。" } });
      if (isCurrent && !await isCurrent()) return json(res, 409, { ok: false, error: { code: "DASHBOARD_RUNTIME_STALE", message: "云账号已切换，旧实时连接已停用。" } });
      if (!authorized(req, token)) return json(res, 401, { ok: false, error: { code: "DASHBOARD_LIVE_UNAUTHORIZED", message: "实时后台访问未授权。" } });
      const url = new URL(req.url || "/", `http://${host}:${configuredPort || LIVE_PORT}`);
      if (typeof options.queryCloudDashboardSnapshot === 'function') {
        const moduleMatch = /^\/remote\/dashboard\/query\/([^/]+)$/.exec(url.pathname);
        const kind = url.pathname === '/remote/dashboard/bootstrap' ? 'bootstrap' : url.pathname === '/remote/dashboard/summary' ? 'summary' : moduleMatch ? 'query' : '';
        if (!kind) return json(res, 404, { ok: false, error: { code: 'DASHBOARD_QUERY_NOT_FOUND', message: '实时后台查询不存在。' } });
        const snapshot = await options.queryCloudDashboardSnapshot({ kind, module: moduleMatch ? decodeURIComponent(moduleMatch[1]) : '',
          page: url.searchParams.get('page'), pageSize: url.searchParams.get('pageSize'), filters: Object.fromEntries(url.searchParams) });
        if (snapshot.amountFormatVersion === 2 && req.headers['x-dashboard-money-format'] !== '2') return json(res, 409, {
          ok: false, error: { code: 'DASHBOARD_MONEY_UPGRADE_REQUIRED', message: '实时经营后台需要支持新版金额协议后才能读取此账本。' }
        });
        if (queryLedgerGeneration && snapshot.ledgerGeneration !== await queryLedgerGeneration()) return json(res, 409, {
          ok: false, error: { code: 'DASHBOARD_GENERATION_CHANGED', message: '账本已恢复，请重新查询。' }
        });
        if (isCurrent && !await isCurrent()) return json(res, 409, { ok: false, error: { code: 'DASHBOARD_RUNTIME_STALE', message: '当前实时连接已失效。' } });
        return json(res, 200, req.method === 'HEAD' ? {} : { ok: true, source: 'live', generatedAt: new Date().toISOString(),
          localRevision: snapshot.localRevision, ledgerGeneration: snapshot.ledgerGeneration, amountFormatVersion: snapshot.amountFormatVersion,
          businessTimeZone: snapshot.businessTimeZone, referenceDate: snapshot.referenceDate,
          ...(kind === 'bootstrap' ? snapshot.data : { data: snapshot.data }) });
      }
      const revision = typeof queryDashboardRevision === "function" ? await queryDashboardRevision() : 0;
      const ledgerGeneration = queryLedgerGeneration ? await queryLedgerGeneration() : "";
      const bootstrap = typeof queryDatabaseBootstrap === "function" ? await queryDatabaseBootstrap() : {};
      const timeContext = dashboardTimeContext(bootstrap);
      const amountFormatVersion = Number(bootstrap.settings?.amountFormatVersion || bootstrap.amountFormatVersion || 1);
      if(amountFormatVersion===2 && req.headers['x-dashboard-money-format']!=='2') {
        return json(res,409,{ok:false,error:{code:'DASHBOARD_MONEY_UPGRADE_REQUIRED',message:'实时经营后台需要支持新版金额协议后才能读取此账本。'}});
      }
      let payload;
      if (url.pathname === "/remote/dashboard/bootstrap") {
        const company = (bootstrap.configs || []).find((row) => String(row?.code || "") === "company_name");
        const now = new Date();
        payload = { ok: true, source: "live", localRevision: revision, generatedAt: now.toISOString(),
          ...timeContext,
          companyName: String(company?.value || ""), modules: dashboardAllowedModules() };
      } else if (url.pathname === "/remote/dashboard/summary") {
        payload = { ok: true, source: "live", localRevision: revision, generatedAt: new Date().toISOString(), data: await buildDashboardSummary({ queryDatabaseStats, filters: Object.fromEntries(url.searchParams), amountFormatVersion, timeContext }) };
      } else {
        const match = /^\/remote\/dashboard\/query\/([^/]+)$/.exec(url.pathname);
        if (!match) return json(res, 404, { ok: false, error: { code: "DASHBOARD_QUERY_NOT_FOUND", message: "实时后台查询不存在。" } });
        payload = { ok: true, source: "live", localRevision: revision, generatedAt: new Date().toISOString(), data: await queryDashboardModule({
          module: decodeURIComponent(match[1]), page: url.searchParams.get("page"), pageSize: url.searchParams.get("pageSize"),
          filters: Object.fromEntries(url.searchParams), queryDatabaseList, queryDatabaseStats, amountFormatVersion, timeContext
        }) };
      }
      if (queryLedgerGeneration && ledgerGeneration !== await queryLedgerGeneration()) return json(res, 409, { ok: false, error: { code: "DASHBOARD_GENERATION_CHANGED", message: "账本已恢复，请重新查询。" } });
      if (queryDashboardRevision && revision !== await queryDashboardRevision()) return json(res, 409, { ok: false, error: { code: 'DASHBOARD_REVISION_CHANGED', message: '数据已更新，请重新查询。' } });
      if (isCurrent && !await isCurrent()) return json(res, 409, { ok: false, error: { code: "DASHBOARD_RUNTIME_STALE", message: "当前实时连接已失效。" } });
      payload.ledgerGeneration = ledgerGeneration;
      payload.amountFormatVersion = amountFormatVersion;
      if (req.method === "HEAD") return json(res, 200, {});
      return json(res, 200, payload);
    } catch (error) {
      return json(res, Number(error?.status || 500), { ok: false, error: { code: error?.code || "DASHBOARD_LIVE_FAILED", message: error?.message || "实时后台暂时不可用。" } });
    }
  }

  return {
    start() {
      if (!token) return Promise.resolve({ running: false, configured: false, host, port: configuredPort });
      if (server) return Promise.resolve({ running: true, configured: true, host, port: Number(server.address()?.port || configuredPort) });
      server = http.createServer((req, res) => { void route(req, res); });
      return new Promise((resolve, reject) => {
        server.once("error", (error) => { server = null; reject(error); });
        server.listen(configuredPort, host, () => {
          server.removeListener("error", reject);
          resolve({ running: true, configured: true, host, port: Number(server.address()?.port || configuredPort) });
        });
      });
    },
    stop() {
      if (!server) return Promise.resolve();
      const current = server;
      server = null;
      return new Promise((resolve) => current.close(() => resolve()));
    },
    status() { return { running: Boolean(server), configured: Boolean(token), host, port: Number(server?.address()?.port || configuredPort) }; }
  };
}

module.exports = { LIVE_HOST, LIVE_PORT, createCloudDashboardLiveServer };
