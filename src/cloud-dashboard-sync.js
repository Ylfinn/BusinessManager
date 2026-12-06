"use strict";

const crypto = require("crypto");
const { CloudDashboardSalesSync } = require("./cloud-dashboard-sales-sync");
const {
  DASHBOARD_STAT_MODULES,
  DASHBOARD_LIST_MODULES,
  queryDashboardModule
} = require("./cloud-dashboard");
const { dashboardCompanyName, dashboardTimeContext } = require("./cloud-dashboard");

const SYNC_MODULES = Object.freeze([
  ...DASHBOARD_STAT_MODULES,
  ...DASHBOARD_LIST_MODULES
]);
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;
const SNAPSHOT_MAX_BYTES = 1450 * 1024;
const SNAPSHOT_MAX_ROWS_PER_MODULE = 10000;
const SNAPSHOT_MAX_PAGES_PER_MODULE = 50;
const SNAPSHOT_STABILITY_ATTEMPTS = 3;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function syncedRevisionFromStatus(status) {
  const revision = Number(status?.syncedRevision);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
}

function sourceTotal(result, rowCount) {
  const total = Math.trunc(Number(result?.total));
  return Number.isSafeInteger(total) && total >= 0 ? Math.max(total, rowCount) : rowCount;
}

function snapshotResult(result, rows, values = {}) {
  const { availableTotal: _availableTotal, truncated: _truncated, truncationReason: _truncationReason, ...base } = result || {};
  const included = Array.isArray(rows) ? rows.slice(0, SNAPSHOT_MAX_ROWS_PER_MODULE) : [];
  const availableTotal = sourceTotal(result, included.length);
  const truncated = values.truncated === true || included.length < availableTotal;
  return {
    ...base,
    rows: included,
    total: availableTotal,
    availableTotal,
    truncated,
    ...(truncated ? { truncationReason: values.truncationReason || result?.truncationReason || "row-limit" } : {})
  };
}

function fitSnapshotsToBudget(snapshots) {
  while (jsonBytes(snapshots) > SNAPSHOT_MAX_BYTES) {
    const candidates = Object.entries(snapshots)
      .filter(([, value]) => Array.isArray(value?.rows) && value.rows.length)
      .map(([module, value]) => ({ module, value, bytes: jsonBytes(value.rows) }))
      .sort((left, right) => right.bytes - left.bytes);
    if (!candidates.length) {
      const error = new Error("云端镜像元数据超过安全大小限制，无法完整同步所有模块。");
      error.code = "DASHBOARD_SNAPSHOT_TOO_LARGE";
      throw error;
    }
    const { module, value } = candidates[0];
    const keep = Math.max(0, Math.floor(value.rows.length / 2));
    snapshots[module] = snapshotResult(value, value.rows.slice(0, keep), {
      truncated: true,
      truncationReason: "byte-budget"
    });
  }
  return snapshots;
}

class CloudDashboardSync {
  constructor(options = {}) {
    this.cloudService = options.cloudService;
    this.queryDatabaseList = options.queryDatabaseList;
    this.queryDatabaseStats = options.queryDatabaseStats;
    this.queryDatabaseBootstrap = options.queryDatabaseBootstrap;
    this.queryDashboardRevision = options.queryDashboardRevision;
    this.queryLedgerGeneration = options.queryLedgerGeneration;
    this.ledgerGeneration = "";
    this.salesProjection = new CloudDashboardSalesSync({ cloudService: this.cloudService, createSource: options.createSalesProjection,
      minimumIntervalMs: options.salesMinimumIntervalMs, queryLedgerGeneration: this.queryLedgerGeneration });
    this.lastReferenceDate = "";
    this.nextRetryAt = 0;
    this.outboxPending = options.outboxPending;
    this.outboxMarkSent = options.outboxMarkSent;
    this.outboxRecordFailure = options.outboxRecordFailure;
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
    this.intervalMs = Math.max(5000, Number(options.intervalMs || 5000));
    this.heartbeatIntervalMs = Math.max(1000, Number(options.heartbeatIntervalMs || DEFAULT_HEARTBEAT_INTERVAL_MS));
    this.keepAlive = options.keepAlive === true;
    this.timer = null;
    this.running = false;
    this.busy = false;
    this.activeFlush = null;
    this.lastStatus = { state: "idle", pending: 0, lastSyncAt: "", lastError: "" };
    this.lastHeartbeatAt = 0;
    this.initialSnapshotSubmitted = false;
    this.moneyCapabilities = null;
    this.capabilityEpoch = 0;
  }

  enabled() {
    return Boolean(this.cloudService?.enabled?.() && this.cloudService?.secure?.accessToken);
  }

  accountKey() { return String(this.cloudService?.secure?.account?.id || this.cloudService?.secure?.accessToken || ""); }

  assertAccount(expected) {
    if (this.accountKey() !== expected) {
      const error = new Error("云账号已切换，旧账号的同步已停止。");
      error.code = "DASHBOARD_ACCOUNT_CHANGED";
      throw error;
    }
  }

  status() {
    return { ...this.lastStatus, running: this.running, enabled: this.enabled() };
  }

  publish(next = {}) {
    this.lastStatus = { ...this.lastStatus, ...next };
    this.onStatus(this.status());
  }

  start() {
    if (this.timer || this.running) return;
    this.running = true;
    this.publish({ state: "starting" });
    this.timer = setInterval(() => { this.flush().catch(() => {}); }, this.intervalMs);
    if (!this.keepAlive) this.timer.unref?.();
    this.flush().catch(() => {});
  }

  async stop(options = {}) {
    this.capabilityEpoch += 1;
    this.moneyCapabilities = null;
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.activeFlush) await this.activeFlush.catch(() => {});
    if (options.flush !== false) await this.flush();
    this.lastHeartbeatAt = 0;
    this.initialSnapshotSubmitted = false;
    this.salesProjection.reset();
    this.lastReferenceDate = "";
    this.nextRetryAt = 0;
    this.moneyCapabilities = null;
  }

  async collectSnapshotModules() {
    const snapshots = {};
    let timeContext = dashboardTimeContext();
    if (typeof this.queryDatabaseBootstrap === "function") {
      const bootstrap = await this.queryDatabaseBootstrap();
      timeContext = dashboardTimeContext(bootstrap);
      this.amountFormatVersion=Number(bootstrap.settings?.amountFormatVersion||bootstrap.amountFormatVersion||1);
      this.orderPricingVersion=Number(bootstrap.settings?.orderPricingVersion || 1);
      snapshots.dashboardBootstrap = { companyName: dashboardCompanyName(bootstrap), schemaVersion: bootstrap.schemaVersion || 0, ...timeContext,
        ...(this.amountFormatVersion===2?{amountFormatVersion:2,orderPricingVersion:this.orderPricingVersion,amountEncoding:'decimal',currencyCode:(bootstrap.configs||[]).find(row=>row.code==='currency_code')?.value||'NGN'}:{}),
        availableTotal: 1, truncated: false };
    } else {
      snapshots.dashboardBootstrap = { companyName: "", schemaVersion: 0, availableTotal: 0, truncated: false };
    }
    const paging = [];
    for (const module of SYNC_MODULES) {
      const snapshotFilters = module === "customerAccounts"
        ? { dashboardView: "customer" }
        : module === "dailySales"
          ? { sortOrder: "desc" }
          : {};
      let result;
      try {
        result = await queryDashboardModule({
          module,
          amountFormatVersion:this.amountFormatVersion||1,
          timeContext,
          page: 1,
          pageSize: 200,
          filters: snapshotFilters,
          queryDatabaseList: this.queryDatabaseList,
          queryDatabaseStats: this.queryDatabaseStats
        });
      } catch (error) {
        // Keep the rest of the mirror useful when one optional module is not
        // available on an older/local schema. The error marker is non-secret
        // and lets the Dashboard render the affected module as unavailable.
        snapshots[module] = snapshotResult({
          module,
          rows: [],
          total: 0,
          page: 1,
          pageSize: 200,
          pageCount: 1,
          summary: {},
          source: "unavailable",
          ...(this.amountFormatVersion===2?{amountFormatVersion:2,amountEncoding:'decimal',currencyCode:null}:{}),
          errorCode: String(error?.code || "DASHBOARD_QUERY_FAILED").slice(0, 80)
        }, []);
        continue;
      }
      const firstRows = Array.isArray(result.rows) ? result.rows : [];
      snapshots[module] = snapshotResult(result, firstRows);
      paging.push({ module, firstRowCount: firstRows.length,
        pages: Math.min(Math.max(1, Number(result.pageCount || 1)), SNAPSHOT_MAX_PAGES_PER_MODULE) });
    }
    fitSnapshotsToBudget(snapshots);
    for (const plan of paging) {
      let current = snapshots[plan.module];
      if (!current || current.rows.length < plan.firstRowCount || plan.pages <= 1) continue;
      for (let page = 2; page <= plan.pages && current.rows.length < SNAPSHOT_MAX_ROWS_PER_MODULE; page += 1) {
        try {
          const pageResult = await queryDashboardModule({
            module: plan.module, page, pageSize: 200,
            amountFormatVersion:this.amountFormatVersion||1,
            timeContext,
            filters: plan.module === "customerAccounts"
              ? { dashboardView: "customer" }
              : plan.module === "dailySales"
                ? { sortOrder: "desc" }
                : {},
            queryDatabaseList: this.queryDatabaseList,
            queryDatabaseStats: this.queryDatabaseStats
          });
          const nextRows = Array.isArray(pageResult.rows) ? pageResult.rows : [];
          if (!nextRows.length) break;
          const candidateRows = [...current.rows, ...nextRows].slice(0, SNAPSHOT_MAX_ROWS_PER_MODULE);
          const candidate = snapshotResult({ ...current, total: Math.max(current.availableTotal, sourceTotal(pageResult, candidateRows.length)) }, candidateRows);
          const previous = snapshots[plan.module];
          snapshots[plan.module] = candidate;
          if (jsonBytes(snapshots) > SNAPSHOT_MAX_BYTES) {
            snapshots[plan.module] = snapshotResult(previous, previous.rows, { truncated: true, truncationReason: "byte-budget" });
            break;
          }
          current = candidate;
        } catch (error) {
          snapshots[plan.module] = snapshotResult(current, current.rows, {
            truncated: true,
            truncationReason: `page-error:${String(error?.code || "DASHBOARD_QUERY_FAILED").slice(0, 80)}`
          });
          break;
        }
      }
    }
    return fitSnapshotsToBudget(snapshots);
  }

  async snapshotModules() {
    for (let attempt = 1; attempt <= SNAPSHOT_STABILITY_ATTEMPTS; attempt += 1) {
      const generation = await this.currentGeneration();
      const beforeRevision = await this.cloudServiceRevision();
      const snapshots = await this.collectSnapshotModules();
      const afterRevision = await this.cloudServiceRevision();
      if (Number.isSafeInteger(beforeRevision) && beforeRevision >= 0 && beforeRevision === afterRevision && generation === await this.currentGeneration()) {
        return { snapshots, revision: afterRevision, ledgerGeneration: generation, attempts: attempt,
          referenceDate: snapshots.dashboardBootstrap?.referenceDate || dashboardTimeContext().referenceDate };
      }
    }
    const error = new Error("采集云端镜像期间业务数据持续变化，请稍后重试。");
    error.code = "DASHBOARD_SNAPSHOT_UNSTABLE";
    throw error;
  }

  async flush() {
    if (this.activeFlush) return this.activeFlush;
    if (!this.enabled() || typeof this.outboxPending !== "function") return this.status();
    const operation = this.flushOnce();
    this.activeFlush = operation;
    try {
      return await operation;
    } finally {
      if (this.activeFlush === operation) this.activeFlush = null;
    }
  }

  async flushOnce() {
    const generation = await this.currentGeneration();
    if (generation !== this.ledgerGeneration) {
      this.ledgerGeneration = generation; this.initialSnapshotSubmitted = false; this.lastHeartbeatAt = 0;
      this.nextRetryAt = 0; this.salesProjection.reset(); this.moneyCapabilities = null;
    }
    if (Date.now() < this.nextRetryAt) return this.status();
    const account = this.accountKey();
    this.busy = true;
    let pendingForFailure = [];
    try {
      let pending = await this.outboxPending({ limit: 20 });
      this.assertAccount(account);
      pendingForFailure = pending;
      let remoteStatus = null;
      const referenceDate = dashboardTimeContext(this.queryDatabaseBootstrap ? await this.queryDatabaseBootstrap() : {}).referenceDate;
      const dateChanged = this.salesProjection.createSource && this.lastReferenceDate !== referenceDate;
      if (!this.initialSnapshotSubmitted || pending.length || dateChanged) {
        remoteStatus = await this.cloudService.request("/v1/dashboard/status");
      }
      const localRevision = await this.cloudServiceRevision();
      this.assertAccount(account);
      await this.assertGeneration(generation);
      if (generation && (remoteStatus ? remoteStatus.ledgerGeneration !== generation : !this.initialSnapshotSubmitted)) remoteStatus = await this.registerGeneration(remoteStatus, generation, localRevision);
      // Generation is control metadata: invalidate the old mirror even when
      // this server cannot yet accept the new ledger's business money data.
      remoteStatus = await this.assertMoneyCompatibility(remoteStatus);
      this.assertAccount(account);
      await this.assertGeneration(generation);
      if (Date.now() - this.lastHeartbeatAt >= this.heartbeatIntervalMs) {
        await this.cloudService.dashboardRequest("/v1/dashboard/heartbeat", {
          method: "POST",
          json: { revision: localRevision, ledgerGeneration: generation }
        });
        this.lastHeartbeatAt = Date.now();
      }
      this.assertAccount(account);
      const remoteSyncedRevision = syncedRevisionFromStatus(remoteStatus);
      const mirroredModules = new Set(Array.isArray(remoteStatus?.snapshots)
        ? remoteStatus.snapshots.map((item) => String(item?.module || "")).filter(Boolean) : []);
      const initialMirror = remoteSyncedRevision === 0
        && mirroredModules.size === 0;
      const mirrorMissingModules = remoteSyncedRevision !== null
        && ["dashboardBootstrap", ...SYNC_MODULES].some((module) => !mirroredModules.has(module));
      const staleMirrorWithoutOutbox = remoteSyncedRevision !== null && !pending.length && localRevision > remoteSyncedRevision;
      const customerDate = remoteStatus?.snapshots?.find((row) => row.module === "customerAccounts")?.referenceDate;
      const customerVersion = Number(remoteStatus?.snapshots?.find((row) => row.module === "customerAccounts")?.queryVersion || 0);
      const dateCalibration = dateChanged && remoteStatus && (customerDate !== referenceDate || customerVersion < 3);
      if (remoteStatus?.ledgerGenerationReady === false || (initialMirror && !this.initialSnapshotSubmitted) || staleMirrorWithoutOutbox || (!pending.length && mirrorMissingModules) || dateCalibration) {
        return await this.submitFullCalibration(pending, remoteStatus);
      }
      if (remoteSyncedRevision !== null) this.initialSnapshotSubmitted = true;
      this.publish({ state: pending.length ? "syncing" : "idle", pending: pending.length });
      if (!pending.length) {
        await this.salesProjection.sync(localRevision, referenceDate, remoteStatus?.salesProjection, generation);
        this.lastReferenceDate = referenceDate;
        return this.status();
      }
      const firstRevision = Number(pending[0].revision || 0);
      if (remoteSyncedRevision !== null && remoteSyncedRevision !== firstRevision - 1) {
        return await this.submitFullCalibration(pending, remoteStatus);
      }
      const stableSnapshot = await this.snapshotModules();
      this.assertAccount(account);
      await this.assertGeneration(generation);
      const finalPendingRevision = Number(pending[pending.length - 1]?.revision || 0);
      if (stableSnapshot.revision !== finalPendingRevision) {
        return await this.submitFullCalibration(pending, remoteStatus, stableSnapshot);
      }
      const events = pending.map((row, index) => ({
        idempotencyKey: crypto.createHash("sha256").update(`${row.id}:${row.revision}:delta`).digest("hex"),
        revision: Number(row.revision),
        eventType: row.eventType,
        snapshots: index === pending.length - 1 ? stableSnapshot.snapshots : {}
      }));
      await this.cloudService.dashboardRequest("/v1/dashboard/sync/batch", {
        method: "POST",
        json: { events, baseRevision: firstRevision - 1, ledgerGeneration: generation,...(this.amountFormatVersion===2?{amountFormatVersion:2,orderPricingVersion:this.orderPricingVersion || 1}:{}) }
      });
      this.assertAccount(account);
      await this.assertGeneration(generation);
      await this.salesProjection.sync(stableSnapshot.revision, referenceDate, remoteStatus?.salesProjection, generation);
      this.lastReferenceDate = referenceDate;
      await this.outboxMarkSent(pending.map((row) => row.id), { generation });
      this.publish({ state: "idle", pending: 0, lastSyncAt: new Date().toISOString(), lastError: "" });
      return this.status();
    } catch (error) {
      this.nextRetryAt = Date.now() + 30_000;
      if (error?.code === "DASHBOARD_SYNC_GAP") {
        try {
          return await this.submitFullCalibration(pendingForFailure);
        } catch (calibrationError) {
          error = calibrationError;
        }
      }
      const pending = await this.outboxPending({ limit: 1 }).catch(() => []);
      if (pending[0]) {
        const delay = Math.min(5 * 60 * 1000, 5000 * (2 ** Math.min(6, Number(pending[0].attemptCount || 0))));
        await this.outboxRecordFailure(pending[0].id, error?.message || String(error), delay, { generation }).catch(() => {});
      }
      this.publish({ state: "error", lastError: error?.message || String(error) });
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  async cloudServiceRevision() {
    if (typeof this.queryDashboardRevision === "function") return Number(await this.queryDashboardRevision() || 0);
    const rows = await this.outboxPending({ limit: 1 });
    return Number(rows[0]?.revision || 0);
  }

  async submitFullCalibration(pending = [], knownStatus = null, preparedSnapshot = null) {
    const account = this.accountKey();
    let remoteStatus = knownStatus;
    if (syncedRevisionFromStatus(remoteStatus) === null) {
      remoteStatus = await this.cloudService.request("/v1/dashboard/status");
    }
    const generation = await this.currentGeneration();
    if (generation && remoteStatus?.ledgerGeneration !== generation) remoteStatus = await this.registerGeneration(remoteStatus, generation, await this.cloudServiceRevision());
    await this.assertMoneyCompatibility(remoteStatus);
    this.assertAccount(account);
    await this.assertGeneration(generation);
    const baseRevision = syncedRevisionFromStatus(remoteStatus);
    this.assertAccount(account);
    if (baseRevision === null) {
      const error = new Error("云端镜像未返回有效的同步版本。");
      error.code = "DASHBOARD_SYNC_STATUS_INVALID";
      throw error;
    }
    const stableSnapshot = preparedSnapshot || await this.snapshotModules();
    this.assertAccount(account);
    await this.assertGeneration(generation);
    if (stableSnapshot.ledgerGeneration !== undefined && stableSnapshot.ledgerGeneration !== generation) throw Object.assign(new Error("账本已改变，请重新采集镜像。"), { code: "DASHBOARD_GENERATION_CHANGED" });
    const revision = stableSnapshot.revision;
    const snapshots = stableSnapshot.snapshots;
    const referenceDate = stableSnapshot.referenceDate || snapshots.dashboardBootstrap?.referenceDate || dashboardTimeContext(this.queryDatabaseBootstrap ? await this.queryDatabaseBootstrap() : {}).referenceDate;
    const idempotencyKey = crypto.createHash("sha256")
      .update(`full-calibration:${generation}:${baseRevision}:${revision}:${referenceDate}`)
      .digest("hex");
    await this.cloudService.dashboardRequest("/v1/dashboard/sync/batch", {
      method: "POST",
      json: {
        fullCalibration: true,
        ledgerGeneration: generation,
        ...(this.amountFormatVersion===2?{amountFormatVersion:2,orderPricingVersion:this.orderPricingVersion || 1}:{}),
        events: [{ idempotencyKey, revision, eventType: "full-calibration", snapshots }],
        baseRevision
      }
    });
    this.assertAccount(account);
    await this.assertGeneration(generation);
    await this.salesProjection.sync(revision, referenceDate, remoteStatus?.salesProjection, generation);
    this.lastReferenceDate = referenceDate;
    if (pending.length) await this.outboxMarkSent(pending.map((row) => row.id), { generation });
    this.initialSnapshotSubmitted = true;
    this.publish({ state: "idle", pending: 0, lastSyncAt: new Date().toISOString(), lastError: "" });
    return this.status();
  }

  async currentGeneration() { return this.queryLedgerGeneration ? String(await this.queryLedgerGeneration()) : ""; }

  async assertMoneyCompatibility(status) {
    const account = this.accountKey(), epoch = this.capabilityEpoch, generation = await this.currentGeneration();
    const bootstrap = this.queryDatabaseBootstrap ? await this.queryDatabaseBootstrap() : {};
    const format = Number(bootstrap.settings?.amountFormatVersion || bootstrap.amountFormatVersion || 1);
    const pricing=Number(bootstrap.settings?.orderPricingVersion || 1);
    const key = JSON.stringify([this.cloudService?.config?.apiBaseUrl || '', account, generation, format, pricing, epoch]);
    if (format === 1) return status;
    if (!status && this.moneyCapabilities?.key === key && this.moneyCapabilities.expiresAt > Date.now()) return null;
    if (!status) status = await this.cloudService.request('/v1/dashboard/status');
    this.assertAccount(account);
    await this.assertGeneration(generation);
    if (epoch !== this.capabilityEpoch) throw Object.assign(new Error('同步会话已结束，旧能力响应已失效。'), { code: 'DASHBOARD_ACCOUNT_CHANGED' });
    this.moneyCapabilities = null;
    if (!status?.moneyCapabilities?.amountFormatVersions?.includes(format)) {
      throw Object.assign(new Error('云端尚未支持当前账本的金额格式，业务数据同步已停止；旧镜像不能代替当前账本。'),
        {code:'DASHBOARD_MONEY_UPGRADE_REQUIRED'});
    }
    if(pricing===2 && !status?.moneyCapabilities?.orderPricingVersions?.includes(2)) throw Object.assign(new Error('云端尚未支持本单优惠定价，相关同步已暂停；请升级云服务后重建当前账本镜像。'),{code:'DASHBOARD_PRICING_UPGRADE_REQUIRED'});
    this.moneyCapabilities = { key, expiresAt: Date.now() + 5 * 60 * 1000 };
    return status;
  }

  async assertGeneration(generation) {
    if (generation !== await this.currentGeneration()) throw Object.assign(new Error("账本已恢复，旧同步任务已失效。"), { code: "DASHBOARD_GENERATION_CHANGED" });
  }

  async registerGeneration(status, generation, revision) {
    if (!status) status = await this.cloudService.request("/v1/dashboard/status");
    await this.assertGeneration(generation);
    if (status?.ledgerGeneration === generation) return status;
    const result = await this.cloudService.dashboardRequest("/v1/dashboard/generation", { method: "POST", json: {
      ledgerGeneration: generation, previousGeneration: String(status?.ledgerGeneration || ""), revision
    } });
    await this.assertGeneration(generation);
    this.initialSnapshotSubmitted = false;
    this.salesProjection.reset();
    return { ...status, ...result, snapshots: result.snapshots || [], salesProjection: null };
  }
}

module.exports = { CloudDashboardSync, SYNC_MODULES };
