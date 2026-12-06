(function initializeRendererCloudPages(global) {
  "use strict";

  function dateTime(value, fallback = "-") {
    if (!String(value || "").trim()) return fallback;
    const date = new Date(global.BusinessUtcTime.utcTimestamp(value));
    return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString("zh-CN", { hour12: false });
  }

  function bytes(value) {
    const amount = Math.max(0, Number(value || 0));
    if (amount < 1024) return `${amount} B`;
    if (amount < 1024 ** 2) return `${(amount / 1024).toFixed(1)} KB`;
    if (amount < 1024 ** 3) return `${(amount / 1024 ** 2).toFixed(1)} MB`;
    return `${(amount / 1024 ** 3).toFixed(2)} GB`;
  }

  function licenseValue(license = {}, camelName, snakeName, fallback = "") {
    return license?.[camelName] ?? license?.[snakeName] ?? fallback;
  }

  function storageUsage(occupied, quota) {
    const known = occupied !== null && occupied !== undefined && quota !== null && quota !== undefined
      && Number.isFinite(Number(occupied)) && Number.isFinite(Number(quota));
    const usedBytes = known ? Math.max(0, Number(occupied)) : 0;
    const quotaBytes = known ? Math.max(0, Number(quota)) : 0;
    const ratio = quotaBytes > 0 ? usedBytes / quotaBytes * 100 : 0;
    return { known, usedBytes, quotaBytes, percent: Math.min(100, Math.max(0, ratio)), ratio, remainingBytes: Math.max(0, quotaBytes - usedBytes),
      overQuota: known && usedBytes > quotaBytes,
      label: !known ? "暂无法读取容量" : quotaBytes === 0 ? "未分配云空间" : (ratio > 0 && ratio < 0.01 ? "<0.01%" : ratio.toFixed(2) + "%") };
  }

  function featureText(license = {}) {
    let features = licenseValue(license, "features", "features_json", []);
    if (typeof features === "string") {
      try { features = JSON.parse(features); } catch (_error) { features = []; }
    }
    const labels = { backup: "云备份", updates: "在线更新", remoteDashboard: "云端只读后台" };
    return (Array.isArray(features) ? features : []).map((item) => labels[item] || item).join("、") || "基础授权";
  }

  function restoreConfirmation(value = {}, fallback = "恢复完成，软件即将重启。") {
    const confirmation = value?.restoreConfirmation || value || {};
    if (confirmation.status !== "pending" && confirmation.status !== "confirmed") return { message: fallback, pending: false, retryAllowed: false, id: "" };
    const pending = confirmation.status === "pending";
    const awaitingLocalCommit = pending && confirmation.localState === "awaiting-local-commit";
    return {
      id: String(confirmation.id || ""), pending,
      retryAllowed: pending && !awaitingLocalCommit && confirmation.localState === "restored",
      message: awaitingLocalCommit ? String(confirmation.message || "本地恢复提交尚待核对，暂不能重试云端确认。")
        : pending ? "账本已恢复，云端确认待重试；无需再次覆盖账本。"
          : String(confirmation.message || "账本已恢复，云端确认已完成。")
    };
  }

  global.RendererCloudPages = Object.freeze({ bytes, dateTime, featureText, licenseValue, storageUsage, restoreConfirmation });
})(window);
