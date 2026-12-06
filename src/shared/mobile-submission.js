const crypto = require("crypto");

const MOBILE_SUBMISSION_PROTOCOL = 4;
function submissionError(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}
function submissionOwner(actor = {}) {
  if (!["customer", "salesRep", "user"].includes(actor.type) || !Number.isSafeInteger(Number(actor.id)) || Number(actor.id) <= 0) {
    throw submissionError("SUBMISSION_ACTOR_INVALID", "请重新登录后确认订单提交结果。", 401);
  }
  return { $actorType: actor.type, $actorId: Number(actor.id) };
}
function normalizedSubmission(actor, payload = {}) {
  submissionOwner(actor);
  if (Number(payload.submissionProtocol) !== MOBILE_SUBMISSION_PROTOCOL) throw submissionError("MOBILE_UPGRADE_REQUIRED", "移动页面已升级，请刷新后重新核对订单。", 426);
  const receiverId = String(payload.receiverId || ""), ledgerIdentity = String(payload.ledgerIdentity || "");
  if (![receiverId, ledgerIdentity].every((value) => /^[A-Za-z0-9_.:-]{1,128}$/.test(value))) throw submissionError("MOBILE_BINDING_REQUIRED", "订单缺少收单公司身份，请重新扫描二维码。", 409);
  const clientOrderId = String(payload.clientOrderId || "").trim();
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(clientOrderId)) throw submissionError("SUBMISSION_ID_INVALID", "提交编号无效，请刷新移动页面。", 400);
  if (!Array.isArray(payload.items) || !payload.items.length || payload.items.length > 200) throw submissionError("SUBMISSION_ITEMS_INVALID", "商品行数量无效。", 400);
  const quantities = new Map();
  for (const item of payload.items) {
    const id = Number(item.goodsId), quantity = Number(item.quantity);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 100000) throw submissionError("SUBMISSION_ITEMS_INVALID", "商品编号或数量无效。", 400);
    const total = (quantities.get(id) || 0) + quantity;
    if (total > 100000) throw submissionError("SUBMISSION_ITEMS_INVALID", "同一商品的数量超过上限。", 400);
    quantities.set(id, total);
  }
  const customerName = String(actor.type === "customer" ? actor.name : payload.customerName || "").trim();
  const remark = String(payload.remark || "").trim();
  if (remark.length > 500) throw submissionError("SUBMISSION_REMARK_INVALID", "订单备注不能超过 500 个字符。", 400);
  const customerId = Number(payload.customerId);
  if (!Number.isSafeInteger(customerId) || customerId <= 0 || actor.type === "customer" && customerId !== Number(actor.id)) {
    throw submissionError("MOBILE_CUSTOMER_INVALID", "客户身份无效，请重新选择客户。", 409);
  }
  // Price assertions do not participate in the logical order identity. A lost
  // response must resolve to its receipt even after catalog prices change.
  return { submissionProtocol: MOBILE_SUBMISSION_PROTOCOL, receiverId, ledgerIdentity, clientOrderId, customerId, customerName, remark,
    ...(payload.amountFormatVersion!==undefined?{amountFormatVersion:payload.amountFormatVersion}:{}),
    confirmedCurrency: payload.confirmedCurrency, confirmedTotal: payload.confirmedTotal,
    items: [...quantities].sort(([a], [b]) => a - b).map(([goodsId, quantity]) => ({ goodsId, quantity,
      confirmedUnitPrice: payload.items.filter(item => Number(item.goodsId) === goodsId).every(item => item.confirmedUnitPrice === payload.items.find(row => Number(row.goodsId) === goodsId)?.confirmedUnitPrice)
        ? payload.items.find(item => Number(item.goodsId) === goodsId)?.confirmedUnitPrice : undefined })) };
}
function submissionHash(payload) {
  const content = Number(payload.submissionProtocol) >= 4
    ? { customerId: payload.customerId, remark: payload.remark, items: payload.items.map(({ goodsId, quantity }) => ({ goodsId, quantity })) }
    : { customerName: payload.customerName, remark: payload.remark, items: payload.items };
  if (Number(payload.submissionProtocol) >= 3) Object.assign(content, { receiverId: payload.receiverId, ledgerIdentity: payload.ledgerIdentity });
  return crypto.createHash("sha256").update(JSON.stringify(content)).digest("hex");
}
function assertMobileQuote(payload, items, currency) {
  if (Number(payload.submissionProtocol) !== 4) return;
  const validAmount = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!validAmount(payload.confirmedTotal) || !/^[A-Z]{3}$/.test(String(payload.confirmedCurrency || ""))
      || !payload.items.every(item => validAmount(item.confirmedUnitPrice))) {
    throw submissionError("MOBILE_QUOTE_REQUIRED", "请刷新商品价格并重新确认订单金额。", 409);
  }
  const changes = items.map(item => {
    const confirmed = payload.items.find(row => Number(row.goodsId) === Number(item.goodsId));
    return { goodsId: item.goodsId, name: item.itemName, quantity: item.quantity, confirmedUnitPrice: confirmed?.confirmedUnitPrice, unitPrice: item.unitPrice };
  }).filter(item => item.confirmedUnitPrice !== item.unitPrice);
  const total = items.reduce((sum, item) => sum + item.amount, 0);
  if (changes.length || payload.confirmedCurrency !== currency || payload.confirmedTotal !== total) {
    throw Object.assign(submissionError("MOBILE_PRICE_CHANGED", "商品价格或币种已变化，本次尚未下单。请核对最新金额后重新确认。"), {
      priceChange: { changes, confirmedCurrency: payload.confirmedCurrency, currency, confirmedTotal: payload.confirmedTotal, total }
    });
  }
}
module.exports = { MOBILE_SUBMISSION_PROTOCOL, submissionError, submissionOwner, normalizedSubmission, submissionHash, assertMobileQuote };
