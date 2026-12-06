const { moneyContext, moneyPolicy, parseMoneyAmount, checkedMinor, addMinorAmounts, multiplyMinorAmount, roundMinorRatio } = require('./money');
const { decimalRatio } = require('./exact-ratio');
const { splitSettlementAmount } = require('./commission-allocation');

const ORDER_PRICING_VERSION = 2;
const LINE_KINDS = new Set(['unit-price', 'unit-reduction', 'pay-rate']);
const ORDER_KINDS = new Set(['amount', 'pay-rate']);
function fail(code, message) { throw Object.assign(new Error(code + ': ' + message), { code, status: 409 }); }
function integer(value, label, positive = false) {
  if (!Number.isSafeInteger(value) || (positive ? value <= 0 : value < 0)) fail('ORDER_PRICING_INVALID', label + '必须是有效的安全整数。');
  return value;
}
function exactInput(value, label) {
  if (typeof value !== 'string' || value.length > 128 || !/^\d+(?:\.\d+)?$/.test(value.trim())) fail('ORDER_PRICING_INVALID', label + '必须使用十进制字符串。');
  return value.trim();
}
function payRate(value) {
  const input = exactInput(value, '折后比例');
  const rate = decimalRatio(input);
  if (rate.numerator <= 0n || rate.numerator > 100n * rate.denominator) fail('ORDER_PRICING_INVALID', '折后比例必须大于 0 且不超过 100%。');
  return { input, numerator: rate.numerator, denominator: rate.denominator * 100n };
}
function lineKey(item, index = 0) {
  return String(item.pricingKey || item.lineId || 'draft:' + String(index + 1).padStart(6, '0'));
}
function orderPricingInstructions(input = {}, items = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('ORDER_PRICING_INVALID', '本单优惠参数无效。');
  if (input.reset === true) return { reset: true, lines: [], order: null };
  if (input.lines !== undefined && !Array.isArray(input.lines)) fail('ORDER_PRICING_INVALID', '商品优惠必须是数组。');
  const used = new Set();
  const lines = (input.lines || []).map(instruction => {
    if (!instruction || !LINE_KINDS.has(instruction.kind)) fail('ORDER_PRICING_INVALID', '商品优惠方式无效。');
    const requested = String(instruction.lineId || instruction.pricingKey || '');
    const matches = items.map((item, index) => ({ item, key: lineKey(item, index) })).filter(row => requested
      ? row.key === requested || String(row.item.lineId || '') === requested
      : Number(instruction.goodsId) > 0 && Number(row.item.goodsId) === Number(instruction.goodsId));
    if (matches.length !== 1) fail('ORDER_PRICING_LINE_INVALID', '优惠必须关联唯一的本单商品行。');
    const key = matches[0].key;
    if (used.has(key)) fail('ORDER_PRICING_LINE_INVALID', '同一商品行不能重复提交优惠。');
    used.add(key);
    return { pricingKey: key, kind: instruction.kind, value: exactInput(instruction.value, '商品优惠') };
  }).sort((a, b) => a.pricingKey < b.pricingKey ? -1 : a.pricingKey > b.pricingKey ? 1 : 0);
  let order = null;
  if (input.order !== undefined && input.order !== null) {
    if (!ORDER_KINDS.has(input.order.kind)) fail('ORDER_PRICING_INVALID', '整单优惠方式无效。');
    order = { kind: input.order.kind, value: exactInput(input.order.value, '整单优惠') };
  }
  return { reset: false, lines, order };
}

// Inputs are trusted order/catalog snapshots in minor units. Instructions are
// decimal user inputs, interpreted only in the owning order's currency.
function calculateOrderPricing(sourceItems, currencyCode, input = {}) {
  const context = moneyContext(currencyCode), policy = moneyPolicy(currencyCode, 'business');
  if (!Array.isArray(sourceItems) || !sourceItems.length) fail('ORDER_PRICING_INVALID', '请先添加订单商品。');
  const keys = new Set();
  const basis = sourceItems.map((item, index) => {
    const key = lineKey(item, index);
    if (!key || key.length > 180 || keys.has(key)) fail('ORDER_PRICING_LINE_INVALID', '订单商品行标识重复或无效。');
    keys.add(key);
    const quantity = integer(item.quantity, '商品数量', true);
    const baseUnitPrice = checkedMinor(item.pricingVersion === ORDER_PRICING_VERSION ? item.baseUnitPrice : item.unitPrice, '本单基准价');
    if (baseUnitPrice < 0) fail('ORDER_PRICING_INVALID', '本单基准价不能为负数。');
    if (baseUnitPrice % context.cashStep) fail('ORDER_PRICING_HISTORY_REVIEW', '原单单价不符合资金精度，请先核对原始金额。');
    if (item.pricingVersion !== ORDER_PRICING_VERSION && item.amount !== undefined
        && checkedMinor(item.amount) !== multiplyMinorAmount(baseUnitPrice, quantity)) {
      fail('ORDER_PRICING_HISTORY_REVIEW', '原单单价、数量与行金额不一致，不能将差额猜测为优惠。');
    }
    return { ...item, pricingKey: key, quantity, baseUnitPrice };
  });
  const instructions = orderPricingInstructions(input, basis);
  const byKey = new Map(instructions.lines.map(row => [row.pricingKey, row]));
  const notices = [];
  const items = basis.map(item => {
    const instruction = byKey.get(item.pricingKey);
    let unitPrice = item.baseUnitPrice;
    if (instruction?.kind === 'unit-price') unitPrice = parseMoneyAmount(instruction.value, currencyCode, 'business');
    else if (instruction?.kind === 'unit-reduction') unitPrice = checkedMinor(BigInt(item.baseUnitPrice) - BigInt(parseMoneyAmount(instruction.value, currencyCode, 'business')));
    else if (instruction?.kind === 'pay-rate') {
      const rate = payRate(instruction.value);
      // Selecting 100% preserves a legitimate historical tail unchanged.
      if (rate.numerator !== rate.denominator) {
        unitPrice = roundMinorRatio(BigInt(item.baseUnitPrice) * rate.numerator, rate.denominator, policy.step);
        if (BigInt(item.baseUnitPrice) * rate.numerator !== BigInt(unitPrice) * rate.denominator) notices.push({ type: 'rounded-unit-price', pricingKey: item.pricingKey, rate: rate.input, confirmedUnitPrice: unitPrice });
      }
    }
    if (unitPrice > item.baseUnitPrice) fail('ORDER_PRICING_INCREASE_NOT_ALLOWED', '本单优惠不能高于本单基准价。');
    if (unitPrice < 0 || (item.baseUnitPrice > 0 && unitPrice === 0)) fail('ORDER_PRICING_ZERO_NOT_ALLOWED', '本期优惠不支持将正价商品改成零价或负价。');
    const originalAmount = multiplyMinorAmount(item.baseUnitPrice, item.quantity);
    const linePriceAmount = multiplyMinorAmount(unitPrice, item.quantity);
    return { ...item, pricingVersion: ORDER_PRICING_VERSION, unitPrice, originalAmount, linePriceAmount,
      itemDiscountAmount: checkedMinor(BigInt(originalAmount) - BigInt(linePriceAmount)) };
  });
  const originalAmount = addMinorAmounts(items.map(item => item.originalAmount));
  const linePriceAmount = addMinorAmounts(items.map(item => item.linePriceAmount));
  let orderDiscountAmount = 0;
  if (instructions.order?.kind === 'amount') orderDiscountAmount = parseMoneyAmount(instructions.order.value, currencyCode, 'business');
  else if (instructions.order?.kind === 'pay-rate') {
    const rate = payRate(instructions.order.value);
    const net = rate.numerator === rate.denominator ? linePriceAmount
      : roundMinorRatio(BigInt(linePriceAmount) * rate.numerator, rate.denominator, policy.step);
    orderDiscountAmount = checkedMinor(BigInt(linePriceAmount) - BigInt(net));
    if (BigInt(linePriceAmount) * rate.numerator !== BigInt(net) * rate.denominator) notices.push({ type: 'rounded-order-price', rate: rate.input, confirmedOrderAmount: net });
  }
  if (orderDiscountAmount < 0 || orderDiscountAmount >= linePriceAmount) fail('ORDER_PRICING_ZERO_NOT_ALLOWED', '整单优惠后必须保留正金额，优惠不能超过商品金额。');
  const sorted = items.map((item, index) => ({ item, index })).sort((a, b) => a.item.pricingKey < b.item.pricingKey ? -1 : a.item.pricingKey > b.item.pricingKey ? 1 : 0);
  const shares = splitSettlementAmount(orderDiscountAmount, sorted.map(row => row.item.linePriceAmount), moneyPolicy(currencyCode, 'cash'));
  sorted.forEach((row, index) => {
    row.item.orderDiscountAllocated = shares[index];
    row.item.amount = checkedMinor(BigInt(row.item.linePriceAmount) - BigInt(shares[index]));
    if (row.item.baseUnitPrice > 0 && row.item.amount <= 0) fail('ORDER_PRICING_ZERO_NOT_ALLOWED', '整单优惠使商品行归零，请减少优惠或调整商品优惠。');
  });
  const orderAmount = addMinorAmounts(items.map(item => item.amount));
  const itemDiscountAmount = addMinorAmounts(items.map(item => item.itemDiscountAmount));
  if (addMinorAmounts([itemDiscountAmount, orderDiscountAmount, orderAmount]) !== originalAmount) fail('ORDER_PRICING_CONSERVATION', '订单优惠金额未闭合。');
  return { pricingVersion: ORDER_PRICING_VERSION, currencyCode: context.currencyCode, amountFormatVersion: 2,
    originalAmount, linePriceAmount, itemDiscountAmount, orderDiscountAmount, orderAmount, payableAmount: orderAmount,
    items, pricingInstructions: instructions, notices };
}

function assertOrderPricing(order) {
  if (order?.pricingVersion !== ORDER_PRICING_VERSION) return;
  const context = moneyContext(order.currencyCode || order.commissionCurrencyCode);
  const keys=new Set();
  for (const item of order.items || []) {
    if(!item.pricingKey || keys.has(item.pricingKey))fail('ORDER_PRICING_CONSERVATION','订单定价行标识缺失或重复。');
    keys.add(item.pricingKey);
    if (item.pricingVersion !== ORDER_PRICING_VERSION) fail('ORDER_PRICING_CONSERVATION', '订单与商品行定价版本不一致。');
    const quantity = integer(item.quantity, '商品数量', true);
    const base = checkedMinor(item.baseUnitPrice), price = checkedMinor(item.unitPrice);
    const original = checkedMinor(item.originalAmount), subtotal = checkedMinor(item.linePriceAmount);
    const ownDiscount = checkedMinor(item.itemDiscountAmount), allocated = checkedMinor(item.orderDiscountAllocated), net = checkedMinor(item.amount);
    if (base < 0 || price < 0 || price > base || allocated < 0 || ownDiscount < 0 || net < 0
        || (base > 0 && net === 0) || original !== multiplyMinorAmount(base, quantity)
        || subtotal !== multiplyMinorAmount(price, quantity) || original - subtotal !== ownDiscount
        || subtotal - allocated !== net || net % context.cashStep) fail('ORDER_PRICING_CONSERVATION', '订单商品行优惠与净成交金额不一致。');
  }
  const sum = key => addMinorAmounts((order.items || []).map(item => checkedMinor(item[key])));
  if (!order.items?.length || sum('amount') !== order.orderAmount || order.payableAmount !== order.orderAmount
      || sum('originalAmount') !== order.originalAmount || sum('linePriceAmount') !== order.linePriceAmount
      || sum('itemDiscountAmount') !== order.itemDiscountAmount || sum('orderDiscountAllocated') !== order.orderDiscountAmount
      || order.orderAmount <= 0) fail('ORDER_PRICING_CONSERVATION', '订单优惠汇总与商品净额不一致。');
}

function cumulativeNetReturn(line, cumulativeQuantity, currencyCode) {
  const quantity = integer(line.quantity ?? line.orderedQuantity, '原单数量', true);
  integer(cumulativeQuantity, '累计退货数量');
  if (cumulativeQuantity > quantity) fail('RETURN_QUANTITY_EXCEEDED', '累计退货数量超过原订单数量。');
  const total = checkedMinor(line.amount ?? line.lineAmount, '原单净成交额');
  const context = moneyContext(currencyCode);
  if (total < 0 || total % context.cashStep) fail('ORDER_PRICING_CONSERVATION', '原单净成交额不符合币种结算精度。');
  return cumulativeQuantity === quantity ? total : roundMinorRatio(BigInt(total) * BigInt(cumulativeQuantity), BigInt(quantity), context.cashStep);
}

function retainedNetAmount(line, returnedQuantity, currencyCode) {
  return checkedMinor(BigInt(line.amount ?? line.lineAmount) - BigInt(cumulativeNetReturn(line, returnedQuantity, currencyCode)));
}

function incrementalNetReturn(line, previousQuantity, previousAmount, quantity, currencyCode) {
  integer(quantity, '本次退货数量', true);
  const prior = cumulativeNetReturn(line, previousQuantity, currencyCode);
  if (checkedMinor(previousAmount) !== prior) fail('ORDER_PRICING_RETURN_REVIEW', '此前退货净额与原单累计分摊不一致，请先核对原始退货记录。');
  return checkedMinor(BigInt(cumulativeNetReturn(line, previousQuantity + quantity, currencyCode)) - BigInt(prior));
}

module.exports = { ORDER_PRICING_VERSION, lineKey, orderPricingInstructions, calculateOrderPricing, assertOrderPricing, cumulativeNetReturn, retainedNetAmount, incrementalNetReturn };
