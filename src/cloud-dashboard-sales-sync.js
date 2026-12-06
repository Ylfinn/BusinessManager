"use strict";
const crypto = require("node:crypto");

class CloudDashboardSalesSync {
  constructor({ cloudService, createSource, minimumIntervalMs = 2200, queryLedgerGeneration = null }) {
    this.cloudService = cloudService;
    this.createSource = createSource;
    this.minimumIntervalMs = minimumIntervalMs;
    this.lastRequestAt = 0;
    this.revision = -1;
    this.referenceDate = "";
    this.account = "";
    this.queryLedgerGeneration = queryLedgerGeneration;
    this.ledgerGeneration = "";
  }

  accountKey() { return String(this.cloudService.secure?.account?.id || this.cloudService.secure?.accessToken || ""); }

  reset() { this.revision = -1; this.referenceDate = ""; this.account = ""; }

  async send(operation, account = this.account, generation = this.ledgerGeneration) {
    const delay = Math.max(0, this.lastRequestAt + this.minimumIntervalMs - Date.now());
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (account !== this.accountKey()) throw new Error("云账号已切换，旧销售同步已停止。");
    if (this.queryLedgerGeneration && generation !== await this.queryLedgerGeneration()) throw new Error("账本已恢复，旧销售同步已停止。");
    this.lastRequestAt = Date.now();
    return this.cloudService.dashboardRequest("/v1/dashboard/sync/batch", {
      method: "POST", json: { salesProjection: operation, ledgerGeneration: generation,...(this.amountFormatVersion===2?{amountFormatVersion:2,orderPricingVersion:this.orderPricingVersion || 1}:{}) }
    });
  }

  async sync(revision, referenceDate, remote = undefined, generation = "") {
    if (typeof this.createSource !== "function") return;
    const account = this.accountKey();
    if (account !== this.account || generation !== this.ledgerGeneration) { this.reset(); this.account = account; this.ledgerGeneration = generation; }
    if (remote?.generation && !remote.generation.startsWith("ledger:") && remote.revision === revision && remote.referenceDate === referenceDate) {
      this.revision = revision; this.referenceDate = referenceDate; return;
    }
    if (remote !== undefined && !remote?.generation) { this.revision = -1; this.referenceDate = ""; }
    if (this.revision === revision && this.referenceDate === referenceDate) return;
    const source = await this.createSource({ referenceDate });
    try {
      const manifest = source.manifest;
      this.amountFormatVersion=manifest.amountFormatVersion||1;
      this.orderPricingVersion=manifest.orderPricingVersion || 1;
      const uploadId = "sp-" + (generation ? crypto.createHash("sha256").update(`${generation}:${manifest.hash}`).digest("hex") : manifest.hash);
      const started = await this.send({ op: "begin", uploadId, manifest }, account, generation);
      if (!started.committed) {
        const changed = new Set(started.changed || []);
        const received = new Set((started.received || []).map((chunk) => `${chunk.scopeKey}:${chunk.chunkIndex}`));
        let chunks = [];
        let bytes = 0;
        const flush = async () => {
          if (!chunks.length) return;
          await this.send({ op: "chunks", uploadId, chunks }, account, generation);
          chunks = []; bytes = 0;
        };
        for (const scope of manifest.scopes) {
          if (!changed.has(scope.key)) continue;
          for (let index = 0; index < scope.chunkHashes.length; index += 1) {
            if (received.has(`${scope.key}:${index}`)) continue;
            const chunk = { scopeKey: scope.key, chunkIndex: index, rows: await source.readChunk(scope.key, index) };
            const size = Buffer.byteLength(JSON.stringify(chunk));
            if (chunks.length && (chunks.length >= 8 || bytes + size > 1000 * 1024)) await flush();
            chunks.push(chunk); bytes += size;
          }
        }
        await flush();
        const result = await this.send({ op: "commit", uploadId }, account, generation);
        if (!result.committed) throw new Error("销售镜像尚未完成提交。");
      }
      if (account !== this.accountKey()) throw new Error("云账号已切换，旧销售同步已停止。");
      if (this.queryLedgerGeneration && generation !== await this.queryLedgerGeneration()) throw new Error("账本已恢复，旧销售同步已停止。");
      this.revision = manifest.revision;
      this.referenceDate = manifest.referenceDate;
    } finally { await source.close(); }
  }
}

module.exports = { CloudDashboardSalesSync };
