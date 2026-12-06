function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clampPage(value) {
  return Math.max(1, Math.trunc(number(value, 1)) || 1);
}

function clampPageSize(value) {
  const parsed = Math.trunc(number(value, 30)) || 30;
  return Math.min(500, Math.max(1, parsed));
}

function databaseStatsResult(rows = [], summary = {}, options = {}) {
  const total = rows.length;
  const shouldPage = options.page !== undefined || options.pageSize !== undefined;
  const requestedPage = shouldPage ? clampPage(options.page) : 1;
  const pageSize = shouldPage ? clampPageSize(options.pageSize) : Math.max(1, total || 1);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  if (requestedPage > pageCount && options.pagePolicy === "strict") throw Object.assign(new Error("导出期间记录页数发生变化，请重新导出。"), { code: "REPORT_DATA_CHANGED" });
  const page = Math.min(requestedPage, pageCount);
  const pageRows = shouldPage ? rows.slice((page - 1) * pageSize, page * pageSize) : rows;
  return {
    rows: pageRows,
    total,
    page,
    pageSize,
    pageCount,
    summary: { ...summary, total: number(summary.total ?? total) }
  };
}

module.exports = { databaseStatsResult };
