export const SALES_PROJECTION_VERSION = 3;
export const SALES_PROJECTION_MONEY_VERSION = 4;
export const SALES_CHUNK_SIZE = 200;
export const SALES_METRICS = Object.freeze([
  "orderCount", "quantity", "orderAmount", "payableAmount", "arrearsAmount",
  "paidAmount", "pastPayment", "totalReceived", "returnDeduction",
  "commissionDeduction", "returnsAmount", "returnsQty"
]);
export const SALES_MONEY_METRICS=Object.freeze([...SALES_METRICS,'prepaymentDeduction','orderSettlement','receivableReduction','actualReceived','actualRefunded']);
export const SALES_COUNT_METRICS=Object.freeze(['orderCount','quantity','returnsQty']);

export function validSalesDate(value) {
  const text = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(text + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

export function salesDailyFrom(referenceDate) {
  if (!validSalesDate(referenceDate)) throw new Error("Invalid sales reference date.");
  const [year, month] = referenceDate.split("-").map(Number);
  const first = new Date(0);
  first.setUTCFullYear(year, month - 24, 1);
  return first.getUTCFullYear() < 0 ? "0000-01-01" : first.toISOString().slice(0, 10);
}

export function salesScopeKey(kind, period, currencyCode='') { return `${kind}:${period}${currencyCode?':'+currencyCode:''}`; }
export function salesMoneyItem(row){
  const currencyCode=String(row.currencyCode||'');
  if(!/^[A-Z]{3}$/.test(currencyCode)||typeof row.salesAmount!=='string'||!Number.isSafeInteger(row.salesQty))throw Error('Invalid V2 sales item.');
  const result={name:String(row.name||''),size:String(row.size||''),color:String(row.color||''),salesQty:row.salesQty,salesAmount:row.salesAmount,currencyCode};
  return {skuKey:JSON.stringify([result.name,result.size,result.color,currencyCode]),...result};
}
export function salesSkuKey(row) { return JSON.stringify([String(row.name || ""), String(row.size || ""), String(row.color || "")]); }
export function salesItem(row) {
  const result = {
    name: String(row.name || ""), size: String(row.size || ""), color: String(row.color || ""),
    salesQty: Number(row.salesQty || 0), salesAmount: Number(row.salesAmount || 0)
  };
  return { skuKey: salesSkuKey(result), ...result };
}
export function salesScopeDigestInput(scope) {
  return JSON.stringify({ key: scope.key, summary: scope.summary, rowCount: scope.rowCount, chunkHashes: scope.chunkHashes });
}
export function salesManifestDigestInput(manifest) {
  return JSON.stringify({ version: manifest.version || SALES_PROJECTION_VERSION, ...(manifest.version===4?{amountFormatVersion:2}:{}),revision: manifest.revision,
    ...(manifest.orderPricingVersion===2?{orderPricingVersion:2}:{}),
    referenceDate: manifest.referenceDate, dailyFrom: manifest.dailyFrom,
    scopes: manifest.scopes.map(({ key, hash }) => [key, hash]) });
}

export function salesPeriodRange(kind, period) {
  if (kind === "total") return { start: "", end: "" };
  if (kind === "day" && validSalesDate(period)) return { start: period, end: period };
  if (kind === "year" && /^\d{4}$/.test(period)) return { start: `${period}-01-01`, end: `${period}-12-31` };
  if (kind === "month" && /^\d{4}-\d{2}$/.test(period) && validSalesDate(period + "-01")) {
    const [year, month] = period.split("-").map(Number);
    const last = new Date(0);
    last.setUTCFullYear(year, month, 0);
    return { start: period + "-01", end: last.toISOString().slice(0, 10) };
  }
  return null;
}
