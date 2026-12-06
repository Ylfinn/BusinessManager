function manualFinancePayload(payload = {}) {
  const type = String(payload.transactionType || payload.type || "").trim();
  const fail = () => { throw Object.assign(new Error("手工资金录入仅允许收入或支出；对账、转账和冲销须使用对应操作。"), { code: "FINANCE_MANUAL_INPUT_INVALID", status: 400 }); };
  if (!["income", "expense"].includes(type)) fail();
  if (payload.transactionType && payload.type && String(payload.transactionType).trim() !== String(payload.type).trim()) fail();
  if (payload.sourceType && String(payload.sourceType).trim() !== "manual") fail();
  for (const key of ["sourceId", "reversalOfId", "transferGroup"]) if (payload[key] !== undefined && payload[key] !== null && payload[key] !== "") fail();
  return { ...payload, transactionType: type, type, sourceType: "manual", sourceId: "", reversalOfId: null, transferGroup: "" };
}
module.exports = { manualFinancePayload };
