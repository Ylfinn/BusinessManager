(function initializeRendererOrderPages(global) {
  "use strict";

  function hasFinancialActivity(order, records = [], isFinancialRecord = () => false) {
    if (!order) return false;
    if (order.detailsDeferred === true && (order.financialActive !== undefined || order.financialEffective !== undefined)) {
      return Boolean(order.financialActive ?? order.financialEffective);
    }
    if (Number(order.paidAmount || 0) > 0) return true;
    if (order.collectionProcessed || order.collectionProcessedAt) return true;
    return records.some(isFinancialRecord);
  }

  function accountingDate(order, records = [], isFinancialRecord = () => false, format = (value) => String(value || "")) {
    if (order?.detailsDeferred === true) return format(order.accountingDate || order.financialDate || "");
    const financialRecords = records
      .filter(isFinancialRecord)
      .sort((left, right) => String(format(left.time || order?.date || "")).localeCompare(String(format(right.time || order?.date || ""))));
    if (financialRecords.length) return format(financialRecords[0].time || order?.date);
    if (Number(order?.paidAmount || 0) > 0) return format(order?.date || "");
    if (order?.collectionProcessedAt) return format(order.collectionProcessedAt);
    if (order?.collectionProcessed) return format(order?.date || "");
    return "";
  }

  function paymentMethodSummary(records = [], fallback = "本地记录") {
    const methods = [...new Set(records.map((record) => String(record?.method || fallback)).filter(Boolean))];
    return methods.length ? methods.join("、") : "-";
  }

  function isFinancialArrears(order, active) {
    return Boolean(active) && Number(order?.arrearsAmount || 0) > 0;
  }

  global.RendererOrderPages = Object.freeze({ accountingDate, hasFinancialActivity, isFinancialArrears, paymentMethodSummary });
})(window);
