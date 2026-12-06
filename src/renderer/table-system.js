(function initializeRendererTableSystem(global) {
  "use strict";

  function tableRowNumber(pageInfo, rowIndex) {
    return (pageInfo?.start || 0) + rowIndex + 1;
  }

  function setTableColumns(tableHead, widths = [], documentRef = document) {
    const table = tableHead?.closest?.("table");
    if (!table) return;
    table.querySelector("colgroup")?.remove();
    if (!widths.length) return;
    const colgroup = documentRef.createElement("colgroup");
    widths.forEach((width) => {
      const col = documentRef.createElement("col");
      col.style.width = width;
      colgroup.appendChild(col);
    });
    table.insertBefore(colgroup, table.firstChild);
  }

  function fixedLeadTableColumns(fixedWidth, weights = []) {
    const lead = Math.max(0, Number(fixedWidth) || 0);
    const total = weights.reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
    if (!lead || !total) return [];
    return [`${lead}px`, ...weights.map((value) => `${((Math.max(0, Number(value) || 0) / total) * 100).toFixed(6)}%`)];
  }

  function fixedEdgeTableColumns(leadingWidths = [], weights = [], trailingWidths = []) {
    const leading = leadingWidths.map((value) => Math.max(0, Number(value) || 0));
    const trailing = trailingWidths.map((value) => Math.max(0, Number(value) || 0));
    const totalWeight = weights.reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
    if (!totalWeight) return [];
    return [
      ...leading.map((value) => `${value}px`),
      ...weights.map((value) => `${((Math.max(0, Number(value) || 0) / totalWeight) * 100).toFixed(6)}%`),
      ...trailing.map((value) => `${value}px`)
    ];
  }

  function createRowActionsCell(documentRef = document, extraClass = "") {
    const td = documentRef.createElement("td");
    td.className = "row-actions-cell";
    const wrap = documentRef.createElement("div");
    wrap.className = (`row-actions ${extraClass}`).trim();
    td.appendChild(wrap);
    return { td, wrap };
  }

  global.RendererTableSystem = Object.freeze({
    createRowActionsCell,
    fixedEdgeTableColumns,
    fixedLeadTableColumns,
    setTableColumns,
    tableRowNumber
  });
})(window);
