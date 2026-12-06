const fs = require("fs");
const path = require("path");
const { localFileTimestamp } = require("./shared/local-time");
const crypto = require("crypto");
const { fullGoodsDisplayName } = require("./shared/goods-name");
const { currencyFromConfig, currencyDescriptor, addMinorAmounts, minorToDecimal } = require("./shared/money");
const { orderHasFinancialActivity, orderAccountingDate } = require("./shared/mobile-order");

const DAY_MS = 86400000;
const DOCUMENT_PARSER_VERSION = 6;
const MAX_DOCUMENT_ROWS = 2000;
const MAX_DOCUMENT_SHEETS = 20;
const MAX_DOCUMENT_COLUMNS = 80;
const DOCUMENT_HEADER_SCAN_ROWS = 40;
const MAX_DOCUMENT_TEXT_BYTES = 2 * 1024 * 1024;
const DOCUMENT_HEADER_ALIASES = Object.freeze({
  sku: ["sku", "sku no", "sku number", "商品编码", "货品编码", "产品编码", "商品货号", "货号", "款号", "编码", "item no", "item number", "article no", "product code", "style code"],
  name: ["name", "product name", "item name", "description", "product description", "item description", "商品名称", "商品全称", "完整商品名称", "货品名称", "产品名称", "品名", "货名", "款式", "款式名称", "型号", "商品描述", "货品描述", "产品描述", "商品信息", "货品信息", "产品信息", "商品"],
  size: ["size", "size inch", "尺寸", "尺码", "规格", "长度", "英寸", "inch", "inches"],
  color: ["color", "colour", "color code", "colour code", "颜色", "色号", "颜色号", "色码"],
  quantity: ["quantity", "qty", "qty pcs", "quantity pcs", "pieces", "piece", "units", "数量", "件数", "发货数量", "出货数量", "实发数量", "到货数量", "入库数量", "装箱数量", "总数量"]
});

function text(value) { return String(value ?? "").trim(); }
function number(value, fallback = 0) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : fallback; }
function isoDate(value) { const parsed = new Date(value); return Number.isFinite(parsed.getTime()) ? parsed : null; }
function monthKey(value) { const date = isoDate(value); return date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}` : ""; }
function skuKey(item = {}) { return [text(item.name || item.itemName).toLowerCase(), text(item.size).toLowerCase(), text(item.color).toLowerCase()].join("|"); }
function roundQuantity(value) { return Math.max(0, Math.ceil(number(value))); }
function requireFullBusinessInput(state) {
  if (state?.__runtimeOnly) throw Object.assign(new Error('AI业务评估需要数据库分页查询，不能使用运行状态中的空业务列表。'), { code: 'AI_PAGED_QUERY_REQUIRED' });
}

function orderIsActive(order = {}) {
  if (text(order.deletedAt || order.deleted_at)) return false;
  const explicit = order.financialEffective ?? order.financial_effective;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    return explicit === true || explicit === 1 || ["1", "true", "yes"].includes(text(explicit).toLowerCase());
  }
  return orderHasFinancialActivity(order);
}

function financialOrderDate(order = {}) {
  return text(order.accountingDate || order.accounting_date || order.financialDate) || orderAccountingDate(order);
}

function monthlyGoodsSales(state = {}, now = new Date()) {
  const months = [];
  for (let offset = 3; offset >= 1; offset -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    months.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`);
  }
  const rows = new Map();
  for (const order of state.orders || []) {
    const accountingDate = financialOrderDate(order);
    if (!orderIsActive(order) || !months.includes(monthKey(accountingDate))) continue;
    const period = monthKey(accountingDate);
    for (const item of order.items || []) {
      const key = item.goodsId ? `id:${item.goodsId}` : `sku:${skuKey(item)}`;
      const row = rows.get(key) || { goodsId: item.goodsId || null, name: text(item.itemName || item.name), size: text(item.size), color: text(item.color), quantities: Object.fromEntries(months.map((m) => [m, 0])) };
      row.quantities[period] += number(item.quantity);
      rows.set(key, row);
    }
  }
  return { months, rows };
}

function pendingDraftQuantities(state = {}) {
  const totals = new Map();
  for (const move of state.inventoryMoves || []) {
    if (text(move.deletedAt) || !["草稿", "draft"].includes(text(move.status).toLowerCase()) || !["进货", "补货入库", "restock", "in"].includes(text(move.type).toLowerCase())) continue;
    for (const item of move.items || []) {
      const key = item.goodsId ? `id:${item.goodsId}` : `sku:${skuKey(item)}`;
      totals.set(key, number(totals.get(key)) + Math.max(0, number(item.quantity)));
    }
  }
  return totals;
}

function calculateRestockMetrics(quantities, stock, safetyStock, pendingDraft) {
  const weights = [0.2, 0.3, 0.5];
  const forecast = quantities.reduce((sum, quantity, index) => sum + number(quantity) * weights[index], 0);
  const targetStock = forecast * 2 + number(safetyStock);
  return { forecast, targetStock, recommendedQuantity: roundQuantity(targetStock - number(stock) - number(pendingDraft)) };
}

function restockRecommendationFromAggregate(row, state = {}) {
    const goods = { ...row, id: row.goodsId ?? row.id, stock: row.currentStock ?? row.stock, warn: row.safetyStock ?? row.warn };
    const months = row.months;
    const sold = Object.fromEntries(months.map((month, index) => [month, row.monthQuantities[index]]));
    const stock = number(goods.stock), safetyStock = number(goods.warn || goods.stockWarn), pendingDraft = number(row.pendingDraft);
    const { forecast, recommendedQuantity } = calculateRestockMetrics(row.monthQuantities, stock, safetyStock, pendingDraft);
    const targetStock = forecast * 2 + safetyStock;
    const activeMonths = months.filter((month) => number(sold[month]) > 0).length;
    const confidence = activeMonths === 3 ? "high" : activeMonths === 2 ? "medium" : "low";
    const coverageMonths = forecast > 0 ? stock / forecast : null;
    const limitations = [];
    if (activeMonths < 2) limitations.push("近三个月有效销量较少，建议人工复核新品或断货影响");
    if (stock <= 0) limitations.push("当前已断货，历史销量可能低估真实需求");
    if (!text(goods.sku || goods.code)) limitations.push("商品没有SKU，清单匹配可靠性较低");
    return {
      goodsId: goods.id,
      sku: text(goods.sku || goods.code),
      name: fullGoodsDisplayName(state, goods),
      size: text(goods.size),
      color: text(goods.color),
      months: months.map((month) => ({ month, quantity: number(sold[month]) })),
      forecastMonthlySales: Number(forecast.toFixed(2)),
      currentStock: stock,
      safetyStock,
      pendingDraft,
      targetStock: Number(targetStock.toFixed(2)),
      recommendedQuantity,
      forecastMethod: "M-3×20% + M-2×30% + M-1×50%，目标覆盖2个月并加安全库存",
      confidence,
      coverageMonths: coverageMonths === null ? null : Number(coverageMonths.toFixed(2)),
      limitations
    };
}

function generateRestockRecommendations(state = {}, now = new Date()) {
  requireFullBusinessInput(state);
  const { months, rows: sales } = monthlyGoodsSales(state, now), drafts = pendingDraftQuantities(state);
  return (state.goods || []).map(goods => {
    const key = goods.id ? `id:${goods.id}` : `sku:${skuKey(goods)}`;
    const sold = sales.get(key)?.quantities || {};
    return restockRecommendationFromAggregate({ ...goods, goodsId: goods.id, months,
      monthQuantities: months.map(month => number(sold[month])), pendingDraft: number(drafts.get(key)) }, state);
  }).filter(row => row.recommendedQuantity > 0).sort((a,b) => b.recommendedQuantity-a.recommendedQuantity || a.name.localeCompare(b.name));
}

function reminderPeriod(now = new Date()) { return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`; }

function arrearsReminders(state = {}, now = new Date()) {
  requireFullBusinessInput(state);
  const grouped = new Map();
  const v2=state.settings?.amountFormatVersion===2;
  for (const order of state.orders || []) {
    const arrears = number(order.arrearsAmount ?? order.arrears_amount);
    if (!orderIsActive(order) || arrears <= 0) continue;
    const date = isoDate(financialOrderDate(order));
    if (!date) continue;
    const customer = text(order.customer || order.customerName) || "未命名客户";
    const currencyCode = currencyDescriptor(order.currencyCode || order.commissionCurrencyCode || currencyFromConfig(state)).code;
    const key = `${customer.toLowerCase()}:${currencyCode}`;
    const row = grouped.get(key) || { customer, currencyCode, customerId: order.customerId || null, salesRep: text(order.salesRep), amount: 0, oldest: date, orderCount: 0 };
    row.amount = v2?addMinorAmounts([row.amount,arrears]):row.amount+arrears;
    row.orderCount += 1;
    if (date < row.oldest) row.oldest = date;
    grouped.set(key, row);
  }
  return [...grouped.values()].map(row => arrearsReminderFromAggregate(row,state,now)).filter(Boolean);
}

function arrearsReminderFromAggregate(row, state = {}, now = new Date()) {
    const period = reminderPeriod(now), v2 = state.settings?.amountFormatVersion === 2;
    row = { ...row, customer: row.customer || row.name, customerId: row.customerId ?? row.sourceCustomerId,
      amount: row.amount ?? row.arrearsAmount, oldest: isoDate(row.oldest || row.oldestDate || row.oldestArrearsDate) };
    if (!row.oldest || !(row.amount > 0)) return null;
    const days = Math.max(0, Math.floor((now.getTime() - row.oldest.getTime()) / DAY_MS));
    if (days < 30) return null;
    const severity = days >= 90 ? "critical" : days >= 60 ? "high" : "normal";
    const amountText=v2?minorToDecimal(row.amount,row.currencyCode).replace(/\B(?=(\d{3})+(?!\d))/g,',').replace(/\.00$/,''):row.amount.toLocaleString('en-US',{maximumFractionDigits:2});
    return {
      fingerprint: `arrears:${text(row.customerId || row.customer).toLowerCase()}:${row.currencyCode}:${severity}:${period}`,
      type: "ai-arrears-reminder",
      severity,
      entityType: "customer",
      entityId: text(row.customerId || row.customer),
      title: severity === "critical" ? "严重欠款提醒" : severity === "high" ? "高风险欠款提醒" : "欠款提醒",
      message: `${row.customer} 已有欠款 ${days} 天，当前欠款 ${row.currencyCode} ${amountText}，涉及 ${row.orderCount} 笔订单。`,
      target: { moduleId: "customerArrears", customer: row.customer, salesRep: row.salesRep },
      period,
      days,
      currencyCode: row.currencyCode,
      ...(v2?{amountFormatVersion:2,amountEncoding:'minor-integer'}:{}),
      amount: row.amount
    };
}

function inventoryReminders(state = {}, now = new Date()) {
  const recommendations = new Map(generateRestockRecommendations(state, now).map((row) => [row.goodsId ? `id:${row.goodsId}` : `sku:${skuKey(row)}`, row]));
  const period = reminderPeriod(now);
  return (state.goods || []).map((goods) => {
    const key = goods.id ? `id:${goods.id}` : `sku:${skuKey(goods)}`;
    const recommendation = recommendations.get(key);
    return inventoryReminderFromAggregate(goods, recommendation, state, now);
  }).filter(Boolean);
}

function inventoryReminderFromAggregate(goods, recommendation, state = {}, now = new Date()) {
    const period = reminderPeriod(now), key = goods.id ? `id:${goods.id}` : `sku:${skuKey(goods)}`;
    const stock = number(goods.stock ?? goods.currentStock);
    const warn = number(goods.safetyStock ?? (goods.warn || goods.stockWarn));
    if (stock > warn && !recommendation) return null;
    const coverageMonths = recommendation?.forecastMonthlySales > 0 ? stock / recommendation.forecastMonthlySales : null;
    const severity = stock <= 0 ? "critical" : (coverageMonths !== null && coverageMonths < 1) || recommendation?.recommendedQuantity > Math.max(10, stock * 2) ? "high" : "normal";
    const fullName = fullGoodsDisplayName(state, goods);
    const label = [fullName, text(goods.size), text(goods.color)].filter(Boolean).join(" / ");
    return {
      fingerprint: `stock:${text(goods.id || key)}:${severity}:${period}`,
      type: "ai-stock-risk",
      severity,
      entityType: "goods",
      entityId: text(goods.id || key),
      title: stock <= 0 ? "商品已断货" : severity === "high" ? "严重库存风险" : "库存预警",
      message: `${label} 当前库存 ${stock}，预警值 ${warn}${coverageMonths !== null ? `，预计可售 ${coverageMonths.toFixed(1)} 个月` : ""}${recommendation ? `，建议补货 ${recommendation.recommendedQuantity}` : ""}。`,
      target: { moduleId: "inventoryWarn", goodsId: goods.id, name: fullName, size: goods.size, color: goods.color },
      period
    };
}

async function persistReminderRun(state, mutateStore, now = new Date(), queryStore = null) {
  requireFullBusinessInput(state);
  const reminders = [...arrearsReminders(state, now), ...inventoryReminders(state, now)];
  if (typeof queryStore === "function") {
    const active = await queryStore("reminders", { status: "active" });
    const detected = new Set(reminders.map((row) => row.fingerprint));
    for (const previous of active) if (!detected.has(previous.fingerprint)) await mutateStore("reminder-status", { id: previous.id, status: "resolved" });
  }
  for (const reminder of reminders) await mutateStore("reminder-upsert", { reminder });
  return reminders;
}

function requireXlsx() {
  return require("../vendor/ai-runtime/node_modules/@e965/xlsx");
}

function exportRestockWorkbook(rows, outputRoot, now = new Date()) {
  const XLSX = requireXlsx();
  const dir = path.join(outputRoot, "AI补货建议");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = localFileTimestamp(now);
  const filePath = path.join(dir, `AI补货建议-${stamp}.xlsx`);
  const sheetRows = rows.map((row, index) => ({
    序号: index + 1, SKU: row.sku, 商品名称: row.name, 尺寸: row.size, 颜色: row.color,
    三个月前销量: row.months[0]?.quantity || 0, 两个月前销量: row.months[1]?.quantity || 0, 上月销量: row.months[2]?.quantity || 0,
    预测月销量: row.forecastMonthlySales, 当前库存: row.currentStock, 安全库存: row.safetyStock,
    未提交草稿: row.pendingDraft, 目标库存: row.targetStock, 建议补货: row.recommendedQuantity,
    可信度: ({ high: "高", medium: "中", low: "低" })[row.confidence] || row.confidence,
    预计可售月数: row.coverageMonths ?? "无法估算", 风险说明: (row.limitations || []).join("；")
  }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(sheetRows), "补货建议");
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

function parseDelimited(textValue, delimiter) {
  const lines = String(textValue || "").split(/\r?\n/);
  if (delimiter instanceof RegExp) return lines.map((line) => line.split(delimiter).map((cell) => cell.trim()));
  const { parse } = require("../vendor/ai-runtime/node_modules/csv-parse/dist/cjs/sync.cjs");
  return parse(String(textValue || ""), {
    bom: true,
    delimiter,
    relax_column_count: true,
    skip_empty_lines: false,
    trim: true,
    max_record_size: 1024 * 1024
  });
}

function normalizedDocumentText(value) {
  return text(value).normalize("NFKC").toLowerCase();
}

function compactDocumentText(value) {
  return normalizedDocumentText(value).replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

const DOCUMENT_HEADER_ALIAS_INDEX = Object.entries(DOCUMENT_HEADER_ALIASES).flatMap(([field, aliases]) => aliases.map((alias) => ({
  field,
  alias: compactDocumentText(alias)
}))).sort((left, right) => right.alias.length - left.alias.length);

function documentHeaderField(value) {
  const normalized = compactDocumentText(value);
  if (!normalized || ["序号", "行号", "no", "number"].includes(normalized)) return "";
  const exact = DOCUMENT_HEADER_ALIAS_INDEX.find((entry) => normalized === entry.alias);
  if (exact) return exact.field;
  const decorated = DOCUMENT_HEADER_ALIAS_INDEX.find((entry) => entry.alias.length >= 3
    && (normalized.startsWith(entry.alias) || normalized.endsWith(entry.alias)));
  return decorated?.field || "";
}

function inspectDocumentHeader(cells = []) {
  const indexes = { sku: -1, name: -1, size: -1, color: -1, quantity: -1 };
  for (let index = 0; index < cells.length; index += 1) {
    const field = documentHeaderField(cells[index]);
    if (field && indexes[field] < 0) indexes[field] = index;
  }
  const fields = Object.entries(indexes).filter(([, index]) => index >= 0).map(([field]) => field);
  const hasIdentifier = indexes.sku >= 0 || indexes.name >= 0;
  const valid = indexes.quantity >= 0 && hasIdentifier;
  return {
    indexes,
    fields,
    valid,
    score: (indexes.quantity >= 0 ? 12 : 0) + (hasIdentifier ? 8 : 0) + fields.length * 2
  };
}

function detectDocumentHeader(matrix = []) {
  let best = null;
  const limit = Math.min(matrix.length, DOCUMENT_HEADER_SCAN_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const inspected = inspectDocumentHeader(matrix[index]);
    if (!inspected.valid) continue;
    const candidate = { ...inspected, index };
    if (!best || candidate.score > best.score) best = candidate;
  }
  return best;
}

function parseDocumentQuantity(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  let normalized = normalizedDocumentText(value).trim();
  if (!normalized) return NaN;
  normalized = normalized
    .replace(/^(?:qty|quantity|数量|件数|发货数量|出货数量|实发数量|到货数量|入库数量)\s*[:：=]?\s*/i, "")
    .replace(/\s*(?:pcs?|pieces?|units?|件|个|条|顶|套)\s*$/i, "")
    .trim();
  if (normalized.includes(",")) {
    if (!/^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(normalized)) return NaN;
    normalized = normalized.replace(/,/g, "");
  }
  return /^[-+]?\d+(?:\.\d+)?$/.test(normalized) ? Number(normalized) : NaN;
}

function documentQuantityValidation(quantity, hasContent = true) {
  if (!hasContent) return "";
  if (!Number.isFinite(quantity) || quantity <= 0) return "数量必须是大于0的数字";
  if (!Number.isInteger(quantity)) return "数量必须是正整数";
  if (quantity > 1000000) return "单行数量超过1,000,000，请人工复核";
  return "";
}

function documentSummaryRow(cells = []) {
  const first = cells.map(text).find(Boolean);
  const normalized = compactDocumentText(first);
  return ["合计", "总计", "小计", "subtotal", "total", "grandtotal"].includes(normalized);
}

function rowRawText(cells = []) {
  return cells.map(text).filter(Boolean).join(" | ");
}

function structuredDocumentRow(cells, indexes, context = {}) {
  const rawQuantity = indexes.quantity >= 0 ? cells[indexes.quantity] : "";
  const quantity = parseDocumentQuantity(rawQuantity);
  const sku = indexes.sku >= 0 ? text(cells[indexes.sku]) : "";
  const name = indexes.name >= 0 ? text(cells[indexes.name]) : "";
  const size = indexes.size >= 0 ? text(cells[indexes.size]) : "";
  const color = indexes.color >= 0 ? text(cells[indexes.color]) : "";
  return {
    line: context.sourceLine,
    sourceLine: context.sourceLine,
    sheetName: context.sheetName || "",
    sku,
    name,
    size,
    color,
    rawText: rowRawText(cells),
    rawQuantity: text(rawQuantity),
    quantity: Number.isFinite(quantity) ? quantity : 0,
    validationError: documentQuantityValidation(quantity)
  };
}

function looksLikeDocumentSku(value) {
  const normalized = normalizedDocumentText(value);
  return /^[a-z0-9][a-z0-9._/-]{1,}$/i.test(normalized) && /\d|[-_/]/.test(normalized);
}

function headerlessDocumentRow(cells, context = {}) {
  const values = cells.map(text);
  const nonEmpty = values.map((value, index) => ({ value, index })).filter((entry) => entry.value);
  if (!nonEmpty.length) return null;
  if (nonEmpty.length === 1) return {
    line: context.sourceLine, sourceLine: context.sourceLine, sheetName: context.sheetName || "",
    sku: "", name: nonEmpty[0].value, size: "", color: "", rawText: rowRawText(values), rawQuantity: "",
    quantity: 0, validationError: "未识别到数量，请核对原始行；不能省略该行生成草稿"
  };
  const quantityEntry = nonEmpty[nonEmpty.length - 1];
  const quantity = parseDocumentQuantity(quantityEntry.value);
  let parts = nonEmpty.slice(0, -1).map((entry) => entry.value);
  if (parts.length >= 4 && /^\d+$/.test(parts[0])) parts = parts.slice(1);
  let sku = "";
  if (parts.length >= 4 && looksLikeDocumentSku(parts[0])) sku = parts.shift();
  const name = parts[0] || "";
  const size = parts.length >= 3 ? parts[parts.length - 2] : (parts.length === 2 ? parts[1] : "");
  const color = parts.length >= 3 ? parts[parts.length - 1] : "";
  if (!sku && !name) return null;
  return {
    line: context.sourceLine,
    sourceLine: context.sourceLine,
    sheetName: context.sheetName || "",
    sku,
    name,
    size,
    color,
    rawText: rowRawText(values.slice(0, quantityEntry.index)),
    rawQuantity: quantityEntry.value,
    quantity: Number.isFinite(quantity) ? quantity : 0,
    validationError: documentQuantityValidation(quantity)
  };
}

function rowsFromMatrix(matrix, options = {}) {
  if (!matrix.length) return [];
  if (matrix.length > MAX_DOCUMENT_ROWS + DOCUMENT_HEADER_SCAN_ROWS + 50) throw documentLimitError('原始行数', MAX_DOCUMENT_ROWS + DOCUMENT_HEADER_SCAN_ROWS + 50);
  options.sourceEvidence?.ranges.push({ sheetIndex: options.sheetIndex || 0, rowOffset: options.rowOffset || 0, rowCount: matrix.length });
  let header = null;
  const rows = [];
  for (let index = 0; index < matrix.length; index += 1) {
    const cells = matrix[index] || [];
    if (cells.length > MAX_DOCUMENT_COLUMNS) throw documentLimitError("列数", MAX_DOCUMENT_COLUMNS);
    const sourceLine = Number(options.rowOffset || 0) + index + 1;
    const context = { sourceLine, sheetName: options.sheetName || "" };
    const sourceId = `${options.sheetIndex || 0}:${sourceLine}`;
    const rawCells = cells.map(text), inspected = inspectDocumentHeader(cells);
    const nonEmpty = rawCells.filter(Boolean);
    let ignored = !nonEmpty.length ? 'blank' : inspected.valid ? 'header' : '';
    if (!ignored && documentSummaryRow(cells) && nonEmpty.slice(1).every(value => Number.isFinite(parseDocumentQuantity(value)))) ignored = 'summary';
    if (!ignored && nonEmpty.length === 1 && /^(?:.{0,60}(?:工厂发货清单|发货清单|装箱单)|.{0,60}\b(?:packing|shipment|shipping)\s+list)$/i.test(nonEmpty[0])) ignored = 'title';
    if (!ignored && !header && nonEmpty.length === 2 && /^(?:shipment\s*(?:no\.?|number)|packing\s*list\s*(?:no\.?|number)|发货单号|装箱单号)$/i.test(nonEmpty[0])) ignored = 'document-number';
    if (inspected.valid) header = inspected;
    const evidence = { sourceId, ...context, rawCells, sourceHash: documentRowsFingerprint(rawCells), classification: ignored ? 'ignored' : 'data', reason: ignored };
    options.sourceEvidence?.records.push(evidence);
    if (ignored) continue;
    const row = header
      ? structuredDocumentRow(cells, header.indexes, context)
      : headerlessDocumentRow(cells, context);
    if (!row) throw Object.assign(new Error('清单非空行无法解释，请核对原文件。'), { code: 'AI_DOCUMENT_CONFIRMATION_REQUIRED' });
    evidence.rawQuantity = row.rawQuantity;
    evidence.quantity = row.quantity;
    evidence.classification = row.validationError ? 'needs-review' : 'data';
    rows.push({ ...row, sourceId, sourceHash: evidence.sourceHash });
    if (rows.length > MAX_DOCUMENT_ROWS) throw documentLimitError("商品行数", MAX_DOCUMENT_ROWS);
  }
  return rows;
}

function finalizeDocumentRows(rows = []) {
  if (rows.length > MAX_DOCUMENT_ROWS) throw documentLimitError("商品行数", MAX_DOCUMENT_ROWS);
  return rows.map((row, index) => ({ ...row, line: index + 1 }));
}

function documentLimitError(label, limit) {
  const error = new Error(`清单${label}超过 ${limit}，请拆分文件后重试；未生成部分草稿。`);
  error.code = "AI_DOCUMENT_LIMIT_EXCEEDED";
  return error;
}

function decodeDocumentText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le");
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer.subarray(2));
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch (_error) {
    try { return new TextDecoder("gb18030", { fatal: true }).decode(buffer); }
    catch (_decodeError) { return buffer.toString("utf8"); }
  }
}

function unquotedDelimiterCount(line, delimiter) {
  let quoted = false;
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') {
      if (quoted && line[index + 1] === '"') index += 1;
      else quoted = !quoted;
    } else if (!quoted && line[index] === delimiter) count += 1;
  }
  return count;
}

function detectDocumentDelimiter(content) {
  const lines = String(content || "").split(/\r?\n/).filter((line) => line.trim()).slice(0, 30);
  let best = null;
  for (const delimiter of ["\t", ",", ";", "|"]) {
    const counts = lines.map((line) => unquotedDelimiterCount(line, delimiter));
    const populated = counts.filter((count) => count > 0);
    if (!populated.length) continue;
    const score = populated.length * 100 + populated.reduce((sum, count) => sum + count, 0);
    if (!best || score > best.score) best = { delimiter, score };
  }
  return best?.delimiter || /\s{2,}/;
}

function limitedSheetMatrix(XLSX, sheet) {
  if (!sheet?.["!ref"]) return { matrix: [], rowOffset: 0 };
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const fullRange = XLSX.utils.decode_range(sheet["!fullref"] || sheet["!ref"]);
  if (fullRange.e.r > range.e.r) throw documentLimitError("工作表行数", MAX_DOCUMENT_ROWS);
  if (fullRange.e.c - fullRange.s.c + 1 > MAX_DOCUMENT_COLUMNS) throw documentLimitError("列数", MAX_DOCUMENT_COLUMNS);
  const rowOffset = range.s.r;
  return {
    matrix: XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", blankrows: true, range }),
    rowOffset
  };
}

function assertSpreadsheetSignature(filePath, extension) {
  const handle = fs.openSync(filePath, "r");
  const signature = Buffer.alloc(8);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(handle, signature, 0, signature.length, 0);
  } finally {
    fs.closeSync(handle);
  }
  const valid = extension === ".xlsx"
    ? bytesRead >= 4 && signature[0] === 0x50 && signature[1] === 0x4b && signature[2] === 0x03 && signature[3] === 0x04
    : bytesRead >= 8 && signature.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  if (!valid) {
    const error = new Error("电子表格文件损坏或格式与扩展名不一致。");
    error.code = "AI_DOCUMENT_CORRUPT";
    throw error;
  }
}

async function parseDocumentFile(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  const size = fs.statSync(filePath).size;
  if (size > 25 * 1024 * 1024) {
    const error = new Error("清单文件不能超过 25MB。");
    error.code = "AI_DOCUMENT_FILE_TOO_LARGE";
    throw error;
  }
  const sourceEvidence = { version: 1, parserVersion: DOCUMENT_PARSER_VERSION, kind: 'structured', ranges: [], records: [] };
  if ([".png", ".jpg", ".jpeg", ".webp"].includes(extension)) return { type: "image", rows: [], needsVision: true };
  if ([".xlsx", ".xls"].includes(extension)) {
    assertSpreadsheetSignature(filePath, extension);
    const XLSX = requireXlsx();
    const workbook = XLSX.readFile(filePath, {
      cellDates: false,
      dense: true,
      sheetRows: MAX_DOCUMENT_ROWS + DOCUMENT_HEADER_SCAN_ROWS + 50
    });
    if (!Array.isArray(workbook.SheetNames) || !workbook.SheetNames.length) {
      const error = new Error("电子表格中没有可读取的工作表。");
      error.code = "AI_DOCUMENT_CORRUPT";
      throw error;
    }
    const rows = [];
    const parsedSheets = [];
    if (workbook.SheetNames.length > MAX_DOCUMENT_SHEETS) throw documentLimitError("工作表数", MAX_DOCUMENT_SHEETS);
    for (const [sheetIndex, sheetName] of workbook.SheetNames.entries()) {
      const { matrix, rowOffset } = limitedSheetMatrix(XLSX, workbook.Sheets[sheetName]);
      const sheetRows = rowsFromMatrix(matrix, { sheetName, sheetIndex, rowOffset, sourceEvidence });
      if (sheetRows.length) parsedSheets.push(sheetName);
      rows.push(...sheetRows);
      if (rows.length > MAX_DOCUMENT_ROWS) throw documentLimitError("商品行数", MAX_DOCUMENT_ROWS);
    }
    const finalized = finalizeDocumentRows(rows);
    return { type: "spreadsheet", rows: finalized, sourceEvidence, needsVision: false, requiresConfirmation: finalized.length === 0, parsedSheets };
  }
  if ([".csv", ".tsv", ".txt"].includes(extension)) {
    const content = decodeDocumentText(fs.readFileSync(filePath));
    const delimiter = extension === ".tsv" ? "\t" : detectDocumentDelimiter(content);
    const rows = finalizeDocumentRows(rowsFromMatrix(parseDelimited(content, delimiter), { sourceEvidence }));
    return { type: "text", rows, sourceEvidence, needsVision: false, requiresConfirmation: rows.length === 0 };
  }
  if (extension === ".pdf") {
    const { PDFParse } = require("../vendor/ai-runtime/node_modules/pdf-parse");
    const parser = new PDFParse({ data: fs.readFileSync(filePath) });
    try {
      const result = await parser.getText();
      const content = text(result?.text);
      if (!content) return { type: "pdf", rows: [], needsVision: true };
      if (Buffer.byteLength(content, "utf8") > MAX_DOCUMENT_TEXT_BYTES) {
        const error = new Error("PDF 提取文本超过 2MB，请拆分文件后重试。");
        error.code = "AI_DOCUMENT_TEXT_TOO_LARGE";
        throw error;
      }
      return { type: "pdf", rows: finalizeDocumentRows(rowsFromMatrix(parseDelimited(content, /\s{2,}|\t/), { sourceEvidence })), sourceEvidence, needsVision: false, rawText: content.slice(0, 20000) };
    } finally { await parser.destroy?.(); }
  }
  const error = new Error(`不支持的文件类型：${extension || "未知"}`);
  error.code = "AI_DOCUMENT_UNSUPPORTED";
  throw error;
}

function documentSku(value) {
  return compactDocumentText(value);
}

function documentName(value) {
  return compactDocumentText(value);
}

function documentSize(value) {
  const normalized = normalizedDocumentText(value)
    .replace(/(?:inches?|inch|英寸|寸|\")/g, "")
    .trim();
  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? String(numeric) : compactDocumentText(normalized);
}

function documentColor(value) {
  return compactDocumentText(value);
}

function documentExactKey(name, size, color) {
  return [documentName(name), documentSize(size), documentColor(color)].join("|");
}

function documentWords(value) {
  return new Set(normalizedDocumentText(value).split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean));
}

function descriptorMatchesGoods(row, entry, prepared = null) {
  const raw = text(row.rawText || [row.name, row.size, row.color, row.sku].filter(Boolean).join(" "));
  const compact = prepared?.compact ?? compactDocumentText(raw);
  const words = prepared?.words ?? documentWords(raw);
  const nameMatches = entry.names.some((name) => name && compact.includes(name));
  const sizeMatches = !entry.size || words.has(entry.size) || entry.names.some((name) => compact.includes(`${name}${entry.size}`));
  const colorMatches = !entry.color
    || words.has(entry.color)
    || (entry.color.length > 2 && compact.includes(entry.color));
  if (nameMatches && sizeMatches && colorMatches) return true;
  return entry.signatures.some((signature) => signature && compact.includes(signature));
}

function matchDocumentRows(rows = [], goodsRows = [], data = {}) {
  const catalog = { ...data, goods: goodsRows };
  const bySku = new Map();
  const byExact = new Map();
  const searchEntries = goodsRows.map((goods) => {
    const names = [...new Set([fullGoodsDisplayName(catalog, goods), goods.name].map(documentName).filter(Boolean))];
    const size = documentSize(goods.size);
    const color = documentColor(goods.color);
    const signatures = names.flatMap((name) => [
      `${name}${size}${color}`,
      `${name}${color}${size}`,
      `${size}${name}${color}`,
      `${color}${name}${size}`
    ]).filter(Boolean);
    return { goods, names, size, color, signatures, available: new Set(compactDocumentText(`${fullGoodsDisplayName(catalog, goods)} ${goods.size} ${goods.color}`)) };
  });
  for (const entry of searchEntries) {
    const { goods } = entry;
    const sku = documentSku(goods.sku || goods.code);
    if (sku) {
      const list = bySku.get(sku) || []; list.push(goods); bySku.set(sku, list);
    }
    for (const name of [goods.name, fullGoodsDisplayName(catalog, goods)]) {
      const key = documentExactKey(name, goods.size, goods.color);
      const list = byExact.get(key) || [];
      if (!list.includes(goods)) list.push(goods);
      byExact.set(key, list);
    }
  }
  return rows.map((sourceRow) => {
    const parsedQuantity = parseDocumentQuantity(sourceRow.quantity);
    const row = {
      ...sourceRow,
      quantity: Number.isFinite(parsedQuantity) ? parsedQuantity : 0,
      validationError: sourceRow.validationError || documentQuantityValidation(parsedQuantity)
    };
    let skuMatches = row.sku ? (bySku.get(documentSku(row.sku)) || []) : [];
    const exactMatches = row.name ? (byExact.get(documentExactKey(row.name, row.size, row.color)) || []) : [];
    if (skuMatches.length > 1 && (row.name || row.size || row.color)) {
      const narrowed = skuMatches.filter((goods) => !row.name || [goods.name, fullGoodsDisplayName(catalog, goods)].some((name) => documentName(name) === documentName(row.name)))
        .filter((goods) => !row.size || documentSize(goods.size) === documentSize(row.size))
        .filter((goods) => !row.color || documentColor(goods.color) === documentColor(row.color));
      if (narrowed.length) skuMatches = narrowed;
    }
    const descriptorMatches = !skuMatches.length && !exactMatches.length
      ? searchEntries.filter((entry) => descriptorMatchesGoods(row, entry)).map((entry) => entry.goods)
      : [];
    const matches = skuMatches.length ? skuMatches : exactMatches.length ? exactMatches : descriptorMatches;
    if (matches.length === 1) return { ...row, status: "matched", goodsId: matches[0].id, match: { id: matches[0].id, name: fullGoodsDisplayName(catalog, matches[0]), size: matches[0].size, color: matches[0].color } };
    if (matches.length > 1) return { ...row, status: "ambiguous", candidates: matches.slice(0, 10).map((goods) => ({ id: goods.id, name: fullGoodsDisplayName(catalog, goods), size: goods.size, color: goods.color })) };
    const wanted = new Set(compactDocumentText(row.rawText || `${row.name} ${row.size} ${row.color}`).split(""));
    const candidates = searchEntries.map((entry) => {
      const intersection = [...wanted].filter((char) => entry.available.has(char)).length;
      const union = new Set([...wanted, ...entry.available]).size || 1;
      return { goods: entry.goods, score: intersection / union };
    }).filter((candidate) => candidate.score >= 0.3).sort((left, right) => right.score - left.score).slice(0, 5)
      .map(({ goods, score }) => ({ id: goods.id, name: fullGoodsDisplayName(catalog, goods), size: goods.size, color: goods.color, confidence: Number(score.toFixed(2)) }));
    return { ...row, status: "unmatched", candidates };
  });
}

function documentHash(filePath) { return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex"); }

function createPagedDocumentMatcher(rows = [], data = {}) {
  if (!Array.isArray(rows) || rows.length > MAX_DOCUMENT_ROWS) throw documentLimitError('商品行数', MAX_DOCUMENT_ROWS);
  const bucket = () => ({ count: 0, values: [] });
  const add = (target, value) => { target.count++; if (target.values.length < 10) target.values.push(value); };
  const states = rows.map(source => {
    const quantity = parseDocumentQuantity(source.quantity);
    const row = { ...source, quantity: Number.isFinite(quantity) ? quantity : 0, validationError: source.validationError || documentQuantityValidation(quantity) };
    const description = text(row.rawText || [row.name,row.size,row.color,row.sku].filter(Boolean).join(' '));
    return { row, sku: bucket(), narrowed: bucket(), exact: bucket(), descriptor: bucket(), fuzzy: [], description:{compact:compactDocumentText(description),words:documentWords(description)},
      wanted: new Set(compactDocumentText(row.rawText || `${row.name} ${row.size} ${row.color}`).split('')) };
  });
  let position = 0;
  return {
    addPage(goodsRows) {
      if (!Array.isArray(goodsRows) || goodsRows.length > 200) throw documentLimitError('商品分页', 200);
      for (const goods of goodsRows) {
        const fullName = fullGoodsDisplayName(data, goods), names = [...new Set([fullName, goods.name].map(documentName).filter(Boolean))];
        const size = documentSize(goods.size), color = documentColor(goods.color);
        const entry = { goods, names, size, color, signatures: names.flatMap(name=>[`${name}${size}${color}`,`${name}${color}${size}`,`${size}${name}${color}`,`${color}${name}${size}`]).filter(Boolean),
          available: new Set(compactDocumentText(`${fullName} ${goods.size} ${goods.color}`)) };
        const candidate = { id: goods.id, name: fullName, size: goods.size, color: goods.color };
        for (const state of states) {
          const row = state.row;
          if (documentSku(row.sku) && documentSku(row.sku) === documentSku(goods.sku || goods.code)) {
            add(state.sku, candidate);
            if ((!row.name || names.includes(documentName(row.name))) && (!row.size || size === documentSize(row.size)) && (!row.color || color === documentColor(row.color))) add(state.narrowed, candidate);
          }
          if (row.name && [goods.name, fullName].some(name=>documentExactKey(name, goods.size, goods.color)===documentExactKey(row.name,row.size,row.color))) add(state.exact,candidate);
          if (descriptorMatchesGoods(row,entry,state.description)) add(state.descriptor,candidate);
          const intersection = [...state.wanted].filter(char=>entry.available.has(char)).length;
          const score = intersection/(new Set([...state.wanted,...entry.available]).size || 1);
          if (score >= 0.3) {
            state.fuzzy.push({ candidate, score, position });
            state.fuzzy.sort((left,right)=>right.score-left.score || left.position-right.position);state.fuzzy.length=Math.min(5,state.fuzzy.length);
          }
        }
        position++;
      }
    },
    finish() {
      return states.map(state=>{
        let sku=state.sku;
        if(sku.count>1 && (state.row.name || state.row.size || state.row.color) && state.narrowed.count)sku=state.narrowed;
        const selected=sku.count?sku:state.exact.count?state.exact:state.descriptor;
        if(selected.count===1)return {...state.row,status:'matched',goodsId:selected.values[0].id,match:selected.values[0]};
        if(selected.count>1)return {...state.row,status:'ambiguous',candidates:selected.values};
        return {...state.row,status:'unmatched',candidates:state.fuzzy.map(({candidate,score})=>({...candidate,confidence:Number(score.toFixed(2))}))};
      });
    }
  };
}

function documentRowsFingerprint(rows) {
  return crypto.createHash("sha256").update(JSON.stringify(rows || [])).digest("hex");
}

function visionDocumentEvidence(inputRows) {
  const rows = finalizeDocumentRows(inputRows).map(row => ({ ...row, sourceId: `vision:${row.line}`, rawQuantity: text(row.rawQuantity ?? row.quantity),
    sourceHash: documentRowsFingerprint([row.sku, row.name, row.size, row.color, row.quantity]) }));
  return { rows, sourceEvidence: { version: 1, parserVersion: DOCUMENT_PARSER_VERSION, kind: 'vision',
    records: rows.map(row => ({ sourceId: row.sourceId, sourceHash: row.sourceHash, classification: 'data', rawQuantity: row.rawQuantity, quantity: row.quantity })) } };
}

function assertDocumentRowConservation(result, options = {}) {
  const evidence = result?.sourceEvidence, rows = result?.rows;
  const fail = message => { throw Object.assign(new Error(message), { code: 'AI_DOCUMENT_REPARSE_REQUIRED' }); };
  if (result?.parserVersion !== DOCUMENT_PARSER_VERSION || evidence?.parserVersion !== DOCUMENT_PARSER_VERSION || evidence?.version !== 1
    || !['structured','vision'].includes(evidence.kind) || !Array.isArray(evidence.records) || !Array.isArray(rows)) fail('旧清单缺少完整来源证据，请重新选择原文件解析核对。');
  if (evidence.kind === 'vision' && options.sourceFileReviewed !== true) throw Object.assign(new Error('视觉识别无法自动证明没有漏行，请先逐行核对原文件并确认。'), { code: 'AI_DOCUMENT_SOURCE_REVIEW_REQUIRED' });
  const ids = new Set(), expected = new Map();
  if (evidence.kind === 'structured') {
    if (!Array.isArray(evidence.ranges)) fail('清单缺少原始扫描范围。');
    const scanned = new Set();
    for (const range of evidence.ranges) {
      if (![range.sheetIndex, range.rowOffset, range.rowCount].every(value => Number.isSafeInteger(value) && value >= 0) || range.rowCount > MAX_DOCUMENT_ROWS + DOCUMENT_HEADER_SCAN_ROWS + 50) fail('清单扫描范围无效。');
      for (let line = 1; line <= range.rowCount; line++) scanned.add(`${range.sheetIndex}:${range.rowOffset + line}`);
    }
    if (scanned.size !== evidence.records.length || evidence.records.some(record => !scanned.has(record.sourceId))) fail('清单扫描范围存在未解释的来源行。');
  }
  for (const record of evidence.records) {
    if (typeof record.sourceId !== 'string' || ids.has(record.sourceId)) fail('清单来源行重复或不完整，请重新解析。');
    ids.add(record.sourceId);
    if (evidence.kind === 'structured' && documentRowsFingerprint(record.rawCells) !== record.sourceHash) fail('清单原始内容证据已变化。');
    if (record.classification === 'ignored') {
      if (!['blank','header','summary','title','document-number'].includes(record.reason)) fail('忽略来源行缺少明确依据。');
    } else if (['data','needs-review'].includes(record.classification)) expected.set(record.sourceId, record);
    else fail('清单来源行状态无效。');
  }
  if (rows.length !== expected.size || !rows.length || rows.length > MAX_DOCUMENT_ROWS) fail('清单业务行有遗漏或重复，请重新核对原文件。');
  const expectedOrder = [...expected.keys()];
  rows.forEach((row, index) => {
    const record = expected.get(row.sourceId);
    if (!record || row.sourceId !== expectedOrder[index] || row.line !== index + 1 || row.sourceHash !== record.sourceHash || text(row.rawQuantity) !== text(record.rawQuantity)
      || row.quantity !== record.quantity) fail('清单行身份、顺序或原始数量已变化。');
    const parsed = parseDocumentQuantity(record.rawQuantity);
    if (!row.validationError && (!Number.isFinite(parsed) || parsed !== row.quantity)) fail('清单数量与原始证据不一致。');
    expected.delete(row.sourceId);
  });
  return true;
}

function confirmDocumentRows(rows, choices, state) {
  if (!Array.isArray(rows) || !rows.length) throw Object.assign(new Error("清单没有可核对的商品行。"), { code: "AI_DOCUMENT_ROWS_EMPTY" });
  if (rows.length > MAX_DOCUMENT_ROWS) throw documentLimitError("商品行数", MAX_DOCUMENT_ROWS);
  const available = (state.goods || []).filter((goods) => goods.active !== false && !["禁用", "停用", "disabled", "inactive"].includes(text(goods.status).toLowerCase()));
  const explicit = new Map();
  for (const choice of choices || []) {
    const line = Number(choice.line), goodsId = Number(choice.goodsId);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(goodsId) || goodsId <= 0 || explicit.has(line)
      || !rows.some((row) => Number(row.line) === line)) throw Object.assign(new Error("清单人工选择无效，请重新核对。"), { code: "AI_DOCUMENT_CONFIRMATION_REQUIRED" });
    explicit.set(line, goodsId);
  }
  const rematched = matchDocumentRows(rows, available, state);
  return rows.map((row, index) => {
    if (row.validationError || documentQuantityValidation(Number(row.quantity))) throw Object.assign(new Error("清单存在无效数量，请先核对原文件。"), { code: "AI_DOCUMENT_QUANTITY_INVALID" });
    const chosenId = explicit.get(Number(row.line));
    const match = rematched[index];
    const goodsId = chosenId || (match.status === "matched" && Number(match.goodsId) === Number(row.goodsId) ? Number(match.goodsId) : 0);
    const goods = available.find((item) => Number(item.id) === goodsId);
    if (!goods) throw Object.assign(new Error(`第 ${row.line} 行商品已变化、不可用或匹配不唯一，请重新人工核对。`), { code: "AI_DOCUMENT_CONFIRMATION_REQUIRED" });
    return { ...row, status: "matched", goodsId, match: { id: goodsId, name: fullGoodsDisplayName(state, goods), size: goods.size, color: goods.color } };
  });
}

module.exports = {
  DOCUMENT_PARSER_VERSION,
  monthlyGoodsSales,
  generateRestockRecommendations,
  calculateRestockMetrics,
  restockRecommendationFromAggregate,
  arrearsReminderFromAggregate,
  inventoryReminderFromAggregate,
  arrearsReminders,
  inventoryReminders,
  persistReminderRun,
  exportRestockWorkbook,
  parseDocumentFile,
  matchDocumentRows,
  createPagedDocumentMatcher,
  confirmDocumentRows,
  documentRowsFingerprint,
  visionDocumentEvidence,
  assertDocumentRowConservation,
  parseDocumentQuantity,
  documentQuantityValidation,
  documentHash
};
