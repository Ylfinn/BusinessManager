(function initializeRendererReportPages(global) {
  "use strict";

  function column(key, label, options = {}) {
    return { key, label, ...options };
  }

  function columnsFromTuples(tuples = []) {
    return tuples
      .filter(([key]) => !/password|passwd|pwd/i.test(key))
      .map(([key, label, formatter]) => column(key, label, { formatter }));
  }

  function rowsWithTotal(rows = [], total = rows.length) {
    const list = Array.isArray(rows) ? rows : [];
    Object.defineProperty(list, "__total", {
      value: Number(total ?? list.length) || 0,
      enumerable: false,
      configurable: true
    });
    return list;
  }

  function rowsTotal(rows = []) {
    return Number(rows?.__total ?? rows.length ?? 0) || 0;
  }

  global.RendererReportPages = Object.freeze({ column, columnsFromTuples, rowsTotal, rowsWithTotal });
})(window);
