const crypto = require("crypto");
const { assertMobileQuote } = require("./mobile-submission");
const { splitMoneyAmount, splitSettlementAmount } = require("./commission-allocation");
const {
  compactGoodsName,
  canonicalGoodsDisplayName
} = require("./goods-name");
const {
  isMoneyStep,
  roundMoney,
  sumMoney,
  normalizeMoneyState,
  strictSafeInteger,
  addSafeIntegers,
  multiplyMinorAmount,
  multiplyMoney,
  DEFAULT_CURRENCY_CODE,
  DEFAULT_CURRENCY_SYMBOL,
  currencyDescriptor,
  currencyFromConfig,
  setActiveCurrency,
  moneyStepFor
} = require("./money");
const { moneyPolicy, checkedMinor, roundMinorRatio } = require("./money");
const { currentMoneyScope } = require("./money-scope");
const { currentOrderPricingProposal } = require('./order-pricing-scope');
const orderPricing = require('./order-pricing');
const { decimalRatio, ratio, addRatio, scaleRatio, parseRatio, serializeRatio, postRatio } = require("./exact-ratio");
const { formatBusinessNo, parseBusinessNo } = require("./business-number");
const {
  UNKNOWN_SIZE,
  MAX_GOODS_SIZE,
  normalizeGoodsSize,
  isValidGoodsSize,
  isHistoricalInvalidGoodsSize,
  goodsSizeIdentityValue
} = require("./goods-size");

const PASSWORD_PREFIX = "pbkdf2";
const HASH_ITERATIONS = 100000;
const HASH_KEY_LENGTH = 32;
const HASH_DIGEST = "sha256";
const DEFAULT_MOBILE_PASSWORD = "123456";
const MAX_MOBILE_CLIENT_ORDER_ID_LENGTH = 128;
const MAX_MOBILE_ORDER_REMARK_LENGTH = 500;
const MAX_MOBILE_ORDER_ITEMS = 200;
const MAX_MOBILE_ITEM_QUANTITY = 100000;
const MAX_DESKTOP_ITEM_QUANTITY = 1000000;
const DEFAULT_MOBILE_PASSWORD_HASH = "pbkdf2:sha256:100000:business-manager-mobile-default-v1:bb62af64a9f2b9ec70282bff9c883d140ba31718d592dee090298fffe6c6c255";
const DEFAULT_CUSTOMER_COMMISSION_RATE = 0.05;
const DEFAULT_SALES_COMMISSION_RATE = 0.003;
const CURRENCY_CODE_CONFIG_CODE = "currency_code";
const CURRENCY_SYMBOL_CONFIG_CODE = "currency_symbol";
const COMPANY_NAME_CONFIG_CODE = "company_name";
const COMPANY_PHONE_CONFIG_CODE = "company_phone";
const ISLAND_CLOCK_TIMEZONES_CONFIG_CODE = "island_clock_timezones";
const DEFAULT_ISLAND_CLOCK_TIMEZONES = [{ label: "北京", timeZone: "Asia/Shanghai" }];
const SYSTEM_CONFIG_DEFINITIONS = [
  { name: "系统配置", code: "sys_default", value: "on", type: "text", remark: "默认配置" },
  { name: "公司名称", code: COMPANY_NAME_CONFIG_CODE, value: "", type: "company", remark: "用于软件标题、登录页和打印单据" },
  { name: "公司联系电话", code: COMPANY_PHONE_CONFIG_CODE, value: "", type: "company", remark: "用于打印订单和退货单，可一行填写一个号码" },
  { name: "时间显示", code: ISLAND_CLOCK_TIMEZONES_CONFIG_CODE, value: JSON.stringify(DEFAULT_ISLAND_CLOCK_TIMEZONES), type: "display", remark: "顶部时间最多显示两个时区，两个时区会交替显示" },
  { name: "货币代码", code: CURRENCY_CODE_CONFIG_CODE, value: DEFAULT_CURRENCY_CODE, type: "display", remark: "账本经营币种；第一笔正式业务后锁定" },
  { name: "货币符号", code: CURRENCY_SYMBOL_CONFIG_CODE, value: DEFAULT_CURRENCY_SYMBOL, type: "display", remark: "由系统业务币种同步，只用于金额显示" }
];
const MOBILE_PERMISSION_IDS = ["mobileOrder", "createOrder", "orderManage", "orderMoney", "arrearsOrder", "customerManage", "accountDetails", "commissionStats"];
const ORDER_PERMISSION_IDS = ["orderManage", "orderMoney", "arrearsOrder"];
const CUSTOMER_PERMISSION_IDS = ["customerManage", "accountDetails"];

function text(value) {
  return value === undefined || value === null ? "" : String(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeName(value) {
  return text(value).trim().toLowerCase();
}

function sameName(left, right) {
  return normalizeName(left) === normalizeName(right);
}

function number(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function configValue(data, code, fallback = "") {
  const config = (data?.configs || []).find((item) => text(item?.code).trim() === code);
  return text(config?.value ?? fallback);
}

// Already posted values are copied or negated, never rounded under today's
// company currency. This is also valid for integer minor-unit documents.
function recordedMoney(value) {
  return strictSafeInteger(value ?? 0, { label: "原单金额" });
}

function sumRecordedMoney(values) {
  return values.reduce((total, value) => addSafeIntegers(total, recordedMoney(value), "原单金额累计"), 0);
}

function synchronizeCurrencyConfigs(data) {
  const configs = data.configs || (data.configs = []);
  const codeRow = configs.find((item) => text(item?.code).trim() === CURRENCY_CODE_CONFIG_CODE);
  const symbolRow = configs.find((item) => text(item?.code).trim() === CURRENCY_SYMBOL_CONFIG_CODE);
  const descriptor = currencyDescriptor(codeRow?.value || symbolRow?.value || DEFAULT_CURRENCY_CODE);
  let changed = false;
  const ensure = (definition, value) => {
    let row = configs.find((item) => text(item?.code).trim() === definition.code);
    if (!row) {
      row = { ...definition, id: nextId(configs), value, isSystem: true };
      configs.push(row);
      changed = true;
      return;
    }
    const normalized = { ...row, name: definition.name, code: definition.code, type: definition.type, remark: definition.remark, value, isSystem: true };
    if (JSON.stringify(row) !== JSON.stringify(normalized)) {
      Object.assign(row, normalized);
      changed = true;
    }
  };
  ensure(SYSTEM_CONFIG_DEFINITIONS.find((item) => item.code === CURRENCY_CODE_CONFIG_CODE), descriptor.code);
  ensure(SYSTEM_CONFIG_DEFINITIONS.find((item) => item.code === CURRENCY_SYMBOL_CONFIG_CODE), descriptor.symbol);
  return changed;
}

function currencySymbol(data) {
  return currencyDescriptor(configValue(data, CURRENCY_CODE_CONFIG_CODE)
    || configValue(data, CURRENCY_SYMBOL_CONFIG_CODE, DEFAULT_CURRENCY_SYMBOL)).symbol;
}

function currencyCode(data) {
  return currencyDescriptor(configValue(data, CURRENCY_CODE_CONFIG_CODE)
    || configValue(data, CURRENCY_SYMBOL_CONFIG_CODE, DEFAULT_CURRENCY_SYMBOL)).code;
}

function currencyMoneyStep(data) {
  return moneyStepFor(currencyCode(data));
}

function mobilePublicConfig(data, options = {}) {
  const companyName = configValue(data, COMPANY_NAME_CONFIG_CODE).trim();
  const currency = currencyDescriptor(data.settings?.amountFormatVersion===2?{currencyCode:currencyCode(data),amountFormatVersion:2}:currencyCode(data));
  return {
    companyName,
    brandText: companyName,
    appVersion: text(options.appVersion).trim(),
    currency
  };
}

function boundedNumber(value, min = 0, max = Number.POSITIVE_INFINITY, fallback = 0) {
  const numeric = number(value, fallback);
  return Math.min(max, Math.max(min, numeric));
}

function commissionRate(value, fallback = 0) {
  const rate = number(value, fallback);
  if (rate < 0 || rate > 1) {
    throw new Error(`佣金率必须在0-1之间，当前值：${rate}`);
  }
  return rate;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function nowDateTime() {
  const date = new Date();
  if (currentMoneyScope()?.amountFormatVersion === 2) return require("./business-time").businessDateTime(date, currentMoneyScope().businessTimeZone).dateTime;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatDateTime(value) {
  if (!value) return "";
  const raw = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) return raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw} 00:00:00`;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  if (currentMoneyScope()?.amountFormatVersion === 2) return require("./business-time").businessDateTime(date, currentMoneyScope().businessTimeZone).dateTime;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function compactDate(value = nowDateTime()) {
  return formatDateTime(value).slice(0, 10).replaceAll("-", "");
}

function nextId(list = []) {
  return Math.max(0, ...list.map((item) => number(item.id))) + 1;
}

function businessNoCounterKey(prefix, day) {
  return `${prefix}:${day}`;
}

function businessNoValue(prefix, day, sequence) {
  return formatBusinessNo(prefix, day, sequence);
}

function businessNumbersFor(data, prefix) {
  if (prefix === "SO") return (data.orders || []).map((item) => item.orderNo);
  if (prefix === "RT") return (data.returns || []).map((item) => item.returnNo);
  if (prefix === "SP") return (data.sampleRecords || []).map((item) => item.sampleNo);
  if (prefix === "INV") return (data.inventoryMoves || []).map((item) => item.orderNo);
  return [];
}

function auditBusinessNumbers(data, prefix) {
  const entityType = prefix === "SO" ? "orders" : prefix === "RT" ? "returns" : prefix === "SP" ? "sampleRecords" : "inventoryMoves";
  return (data.auditLog || [])
    .filter((record) => record.entityType === entityType)
    .map((record) => record.entityNo);
}

function businessNoMaxFor(data, prefix, day) {
  return [...businessNumbersFor(data, prefix), ...auditBusinessNumbers(data, prefix)].reduce((current, field) => {
    const parsed = parseBusinessNo(field);
    return parsed?.prefix === prefix && parsed.compactDay === day ? Math.max(current, parsed.sequence) : current;
  }, 0);
}

function rebuildBusinessNoCounters(data) {
  const counters = {};
  for (const prefix of ["SO", "RT", "SP", "INV"]) {
    for (const field of [...businessNumbersFor(data, prefix), ...auditBusinessNumbers(data, prefix)]) {
      const parsed = parseBusinessNo(field);
      if (!parsed || parsed.prefix !== prefix) continue;
      const key = businessNoCounterKey(prefix, parsed.compactDay);
      counters[key] = Math.max(number(counters[key]), parsed.sequence);
    }
  }
  return counters;
}

function repairBusinessNoCounters(data) {
  normalizeDataForMobile(data);
  const before = JSON.stringify(data.settings.businessNoCounters || {});
  const existing = data.settings.businessNoCounters || {};
  const rebuilt = rebuildBusinessNoCounters(data);
  data.settings.businessNoCounters = { ...existing };
  for (const [key, value] of Object.entries(rebuilt)) {
    data.settings.businessNoCounters[key] = Math.max(number(data.settings.businessNoCounters[key]), number(value));
  }
  return before !== JSON.stringify(data.settings.businessNoCounters || {});
}

function nextBusinessNo(data, prefix, value = nowDateTime()) {
  data.settings ||= {};
  data.settings.businessNoCounters ||= {};
  const day = compactDate(value);
  const key = businessNoCounterKey(prefix, day);
  const max = businessNoMaxFor(data, prefix, day);
  const next = Math.max(number(data.settings.businessNoCounters[key]), max) + 1;
  data.settings.businessNoCounters[key] = next;
  return businessNoValue(prefix, day, next);
}

function nextEntityId(data, entityType, list = []) {
  const auditMax = (data.auditLog || [])
    .filter((record) => record.entityType === entityType)
    .reduce((max, record) => Math.max(max, number(record.entityId)), 0);
  return Math.max(nextId(list), auditMax + 1);
}

function hashPassword(password) {
  const raw = text(password);
  if (!raw) return "";
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.pbkdf2Sync(raw, salt, HASH_ITERATIONS, HASH_KEY_LENGTH, HASH_DIGEST).toString("hex");
  return `${PASSWORD_PREFIX}:${HASH_DIGEST}:${HASH_ITERATIONS}:${salt}:${hash}`;
}

function timingSafeHexEqual(left, right) {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  // 恒定时间比较：即使长度不同也执行完整操作避免时序攻击
  if (leftBuffer.length !== rightBuffer.length) {
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function verifyPassword(password, storedHash) {
  const raw = text(password);
  const stored = text(storedHash);
  if (!raw || !stored) return false;
  const parts = stored.split(":");
  if (parts.length === 5 && parts[0] === PASSWORD_PREFIX) {
    const [, digest, iterationsText, salt, expected] = parts;
    const iterations = number(iterationsText);
    if (!digest || !iterations || !salt || !expected) return false;
    const actual = crypto.pbkdf2Sync(raw, salt, iterations, expected.length / 2, digest).toString("hex");
    return timingSafeHexEqual(actual, expected);
  }
  return raw === stored;
}

function verifyPasswordAsync(password, storedHash) {
  const raw = text(password);
  const stored = text(storedHash);
  if (!raw || !stored) return Promise.resolve(false);
  const parts = stored.split(":");
  if (parts.length !== 5 || parts[0] !== PASSWORD_PREFIX) return Promise.resolve(raw === stored);
  const [, digest, iterationsText, salt, expected] = parts;
  const iterations = number(iterationsText);
  if (!digest || !salt || !expected || iterations < 10000 || iterations > 2_000_000) return Promise.resolve(false);
  return new Promise((resolve) => {
    crypto.pbkdf2(raw, salt, iterations, expected.length / 2, digest, (error, actual) => {
      if (error) return resolve(false);
      resolve(timingSafeHexEqual(actual.toString("hex"), expected));
    });
  });
}

function mobileEnabled(record = {}) {
  return Boolean(record.mobileEnabled) && Boolean(record.mobilePasswordHash);
}

function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record || {}, key);
}

function applyMobileLoginDefault(record) {
  if (!record || typeof record !== "object") return false;
  let changed = false;
  const hadEnabled = hasOwn(record, "mobileEnabled");
  const nextEnabled = hadEnabled ? record.mobileEnabled === true : true;
  if (record.mobileEnabled !== nextEnabled) {
    record.mobileEnabled = nextEnabled;
    changed = true;
  }
  if (nextEnabled && !text(record.mobilePasswordHash).trim()) {
    record.mobilePasswordHash = DEFAULT_MOBILE_PASSWORD_HASH;
    changed = true;
  }
  return changed;
}

function normalizeRecordItemOrder(data, record = {}) {
  if (!Array.isArray(record.items) || record.items.length < 2) return false;
  const previous = record.items;
  const sorted = sortOrderItemsForData(data, previous);
  if (sorted.every((item, index) => item === previous[index])) return false;
  record.items = sorted;
  return true;
}

function applyMobileDefaults(data) {
  if (!data || typeof data !== "object") return false;
  normalizeDataForMobile(data);
  const currencyChanged = synchronizeCurrencyConfigs(data);
  setActiveCurrency(currencyFromConfig(data));
  let changed = currencyChanged;
  for (const goods of data.goods || []) {
    for (const key of ["imageUrl", "image", "picture"]) {
      if (!hasOwn(goods, key)) continue;
      delete goods[key];
      changed = true;
    }
  }
  for (const customer of data.customers || []) {
    if (applyMobileLoginDefault(customer)) changed = true;
  }
  for (const rep of data.salesReps || []) {
    if (applyMobileLoginDefault(rep)) changed = true;
  }
  for (let index = 0; index < (data.auditLog || []).length; index += 1) {
    const previous = data.auditLog[index];
    const sanitized = sanitizeAuditRecord(previous);
    if (JSON.stringify(previous) !== JSON.stringify(sanitized)) {
      data.auditLog[index] = sanitized;
      changed = true;
    }
  }
  for (const order of data.orders || []) {
    if (normalizeRecordItemOrder(data, order)) changed = true;
    if (order.deletedAt && order.stockDeducted) {
      order.stockDeducted = false;
      changed = true;
    }
    if (order.customerCommissionRate === undefined || order.customerCommissionRate === null || order.customerCommissionRate === "") {
      const existingRate = (order.paymentRecords || []).find((record) => record?.customerCommissionRate !== undefined && record?.customerCommissionRate !== null && record?.customerCommissionRate !== "")?.customerCommissionRate;
      order.customerCommissionRate = existingRate === undefined ? dataCustomerCommissionRate(data) : number(existingRate);
      changed = true;
    }
    if (order.salesCommissionRate === undefined || order.salesCommissionRate === null || order.salesCommissionRate === "") {
      const existingRate = (order.paymentRecords || []).find((record) => record?.salesCommissionRate !== undefined && record?.salesCommissionRate !== null && record?.salesCommissionRate !== "")?.salesCommissionRate;
      order.salesCommissionRate = existingRate === undefined ? salesRepRateByName(data, order.salesRep) : number(existingRate);
      changed = true;
    }
    if (ensureLegacyPaymentSnapshotRecord(data, order)) changed = true;
    for (const record of order.paymentRecords || []) {
      const before = JSON.stringify({
        customerCommissionRate: record.customerCommissionRate,
        customerCommissionRateLockedAt: record.customerCommissionRateLockedAt,
        salesCommissionRate: record.salesCommissionRate,
        salesCommissionRateLockedAt: record.salesCommissionRateLockedAt
      });
      ensurePaymentCommissionSnapshot(data, order, record);
      const after = JSON.stringify({
        customerCommissionRate: record.customerCommissionRate,
        customerCommissionRateLockedAt: record.customerCommissionRateLockedAt,
        salesCommissionRate: record.salesCommissionRate,
        salesCommissionRateLockedAt: record.salesCommissionRateLockedAt
      });
      if (before !== after) changed = true;
    }
  }
  for (const row of data.returns || []) {
    if (normalizeRecordItemOrder(data, row)) changed = true;
    const before = JSON.stringify({
      customerCommissionRate: row.customerCommissionRate,
      customerCommissionRateLockedAt: row.customerCommissionRateLockedAt,
      salesCommissionRate: row.salesCommissionRate,
      salesCommissionRateLockedAt: row.salesCommissionRateLockedAt
    });
    ensureReturnCommissionSnapshot(data, row);
    const after = JSON.stringify({
      customerCommissionRate: row.customerCommissionRate,
      customerCommissionRateLockedAt: row.customerCommissionRateLockedAt,
      salesCommissionRate: row.salesCommissionRate,
      salesCommissionRateLockedAt: row.salesCommissionRateLockedAt
    });
    if (before !== after) changed = true;
  }
  for (const sample of data.sampleRecords || []) {
    if (normalizeRecordItemOrder(data, sample)) changed = true;
  }
  if (repairBusinessNoCounters(data)) changed = true;
  return changed;
}

function normalizeDataForMobile(data) {
  data.customers ||= [];
  data.salesReps ||= [];
  data.users ||= [];
  data.roles ||= [];
  data.goodsCategories ||= [];
  data.goods ||= [];
  data.dictionaries ||= [];
  data.orders ||= [];
  data.returns ||= [];
  data.sampleRecords ||= [];
  data.inventoryMoves ||= [];
  data.stockHistory ||= [];
  data.auditLog ||= [];
  data.configs ||= [];
  data.settings ||= {};
  const roles = data.roles || [];
  let systemAdminRoleId = number(data.settings.systemAdminRoleId);
  if (!systemAdminRoleId) {
    const legacyAdminRole = roles.find((role) => normalizeName(role.code) === "admin") || roles[0] || null;
    systemAdminRoleId = number(legacyAdminRole?.id);
    if (systemAdminRoleId) data.settings.systemAdminRoleId = systemAdminRoleId;
  }
  for (const user of data.users || []) {
    if (number(user.roleId)) continue;
    const roleValue = text(user.role).trim();
    const role = roles.find((item) => text(item.name).trim() === roleValue || text(item.code).trim() === roleValue);
    if (role) user.roleId = number(role.id);
  }
  data.financialAdjustments ||= [];
  data.settings.customerCommissionRate = commissionRate(data.settings.customerCommissionRate ?? DEFAULT_CUSTOMER_COMMISSION_RATE, DEFAULT_CUSTOMER_COMMISSION_RATE);
  data.settings.salesCommissionRate = commissionRate(data.settings.salesCommissionRate ?? DEFAULT_SALES_COMMISSION_RATE, DEFAULT_SALES_COMMISSION_RATE);
  const initializeGoodsRates = !data.settings.goodsCustomerCommissionRateInitialized;
  for (const goods of data.goods) {
    if (goods.customerCommissionRate === undefined || goods.customerCommissionRate === null || goods.customerCommissionRate === "") {
      goods.customerCommissionRate = initializeGoodsRates ? data.settings.customerCommissionRate : 0;
    } else {
      goods.customerCommissionRate = commissionRate(goods.customerCommissionRate, 0);
    }
  }
  if (initializeGoodsRates && data.goods.length) data.settings.goodsCustomerCommissionRateInitialized = true;
  data.settings.businessNoCounters ||= {};
  return data;
}

const GOODS_DISABLED_STATUS_ALIASES = new Set([
  "disabled",
  "inactive",
  "off",
  "false",
  "0",
  "禁用",
  "下架",
  "停售",
  "停用",
  "绂佺敤",
  "涓嬫灦",
  "鍋滃敭",
  "鍋滅敤"
]);

function goodsStatusDisabled(status) {
  return GOODS_DISABLED_STATUS_ALIASES.has(normalizeName(status));
}

function goodsActive(goods = {}) {
  return !goodsStatusDisabled(goods.status) && !goods.hide && !goods.is_hidden && isValidGoodsSize(goods.size);
}

function historicalInvalidGoodsMessage(data, goods = {}) {
  const name = goods ? fullGoodsDisplayName(data, goods) : "该商品";
  return `商品「${name || goods.id || "该商品"}」使用历史非法尺寸“${text(goods.size)}”，仅供查看，不能用于新的业务。请新建使用 2–${MAX_GOODS_SIZE} 偶数尺寸的商品。`;
}

function goodsDiscountValue(value) {
  return boundedNumber(value, 0, 1, 1);
}


function goodsMoneyContext(goods = {}) {
  return goods.amountFormatVersion === 2 || currentMoneyScope()?.amountFormatVersion === 2
    ? moneyPolicy(goods.currencyCode || currentMoneyScope()?.currencyCode, "business") : null;
}

function roundGoodsPrice(value, context = null) {
  return context ? roundMoney(checkedMinor(value), 0, context) : roundMoney(boundedNumber(value));
}

function discountedGoodsPrice(originalPrice, discount, context) {
  if (!context) return roundGoodsPrice(originalPrice * discount);
  const rate = decimalRatio(String(discount));
  return roundMinorRatio(BigInt(checkedMinor(originalPrice)) * rate.numerator, rate.denominator, context.step);
}

function goodsOriginalPrice(goods = {}) {
  const context = goodsMoneyContext(goods);
  for (const value of [goods.originalPrice, goods.basePrice, goods.listPrice]) {
    if (value === undefined || value === null || value === "") continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return context ? checkedMinor(value, "已确认商品原价") : roundGoodsPrice(numeric);
  }
  const price = context ? checkedMinor(goods.price ?? 0, "已确认商品单价") : roundGoodsPrice(goods.price);
  const discount = goodsDiscountValue(goods.discount);
  if (price > 0 && discount > 0 && discount < 1) {
    if (context) throw userError("商品缺少已确认的原价，请维护当前币种价目后再使用。", 409);
    return roundGoodsPrice(price / discount);
  }
  return price;
}

function normalizedGoodsSnapshot(goods = {}) {
  const context = goodsMoneyContext(goods);
  const originalPrice = goodsOriginalPrice(goods);
  const discount = goodsDiscountValue(goods.discount);
  const price = context && goods.price !== undefined ? checkedMinor(goods.price, "已确认商品单价") : discountedGoodsPrice(originalPrice, discount, context);
  return {
    ...(context ? { currencyCode: context.currencyCode, amountFormatVersion: 2 } : {}),
    id: number(goods.id),
    categoryId: number(goods.categoryId),
    name: text(goods.name),
    size: normalizeGoodsSize(goods.size, { preserveInvalid: true }),
    color: text(goods.color),
    originalPrice,
    price,
    discount,
    stock: boundedNumber(goods.stock),
    promoted: number(goods.promoted),
    priority: number(goods.priority),
    promotedPriority: number(goods.promotedPriority),
    customerCommissionRate: commissionRate(goods.customerCommissionRate ?? 0, 0),
    status: text(goods.status)
  };
}

function mobileHistoryGoodsSnapshot(data, goods = {}) {
  const snapshot = normalizedGoodsSnapshot(goods);
  return {
    goodsId: snapshot.id,
    goodsName: fullGoodsDisplayName(data, snapshot),
    categoryId: snapshot.categoryId,
    categoryName: categoryGoodsName(data, snapshot.categoryId),
    color: snapshot.color,
    size: snapshot.size
  };
}

function appendGoodsPriceHistory(data, before = null, after = null, context = {}) {
  if (!before || !after) return null;
  const currencyProfileCreated=Boolean(goodsMoneyContext(after) && goodsMoneyContext(before)?.currencyCode!==goodsMoneyContext(after).currencyCode);
  const beforeOriginalPrice = currencyProfileCreated ? 0 : goodsOriginalPrice(before);
  const afterOriginalPrice = goodsOriginalPrice(after);
  const beforeDiscount = goodsDiscountValue(before.discount);
  const afterDiscount = goodsDiscountValue(after.discount);
  const beforePrice = currencyProfileCreated ? 0 : goodsMoneyContext(before) ? checkedMinor(before.price) : roundGoodsPrice(before.price);
  const afterPrice = goodsMoneyContext(after) ? checkedMinor(after.price) : roundGoodsPrice(after.price);
  if (!currencyProfileCreated && beforeOriginalPrice === afterOriginalPrice && beforeDiscount === afterDiscount && beforePrice === afterPrice) return null;
  data.goodsPriceHistory ||= [];
  const snapshot = mobileHistoryGoodsSnapshot(data, after);
  const record = {
    id: nextId(data.goodsPriceHistory),
    ...(goodsMoneyContext(after) ? { currencyCode: goodsMoneyContext(after).currencyCode, amountFormatVersion: 2 } : {}),
    ...(currencyProfileCreated ? {beforePriceConfigured:false,currencyProfileCreated:true} : {}),
    changedAt: formatDateTime(context.changedAt || nowDateTime()),
    ...snapshot,
    beforeOriginalPrice,
    afterOriginalPrice,
    beforeDiscount,
    afterDiscount,
    beforePrice,
    afterPrice,
    sourceType: text(context.sourceType || "商品维护"),
    sourceNo: text(context.sourceNo),
    actor: text(context.actor || "desktop"),
    remark: text(context.remark)
  };
  data.goodsPriceHistory.unshift(record);
  return record;
}

function appendMobileStockHistory(data, goods = {}, beforeStock, changeQty, context = {}) {
  const actualChange = strictSafeInteger(changeQty, { label: "库存变动数量" });
  if (!actualChange) return null;
  data.stockHistory ||= [];
  const before = strictSafeInteger(beforeStock, { label: "变动前库存" });
  const after = context.afterStock === undefined
    ? addSafeIntegers(before, actualChange, "库存变动")
    : strictSafeInteger(context.afterStock, { label: "变动后库存" });
  const record = {
    id: nextId(data.stockHistory),
    changedAt: formatDateTime(context.changedAt || nowDateTime()),
    ...mobileHistoryGoodsSnapshot(data, goods),
    beforeStock: before,
    changeQty: actualChange,
    afterStock: after,
    sourceType: text(context.sourceType || "移动订单"),
    sourceNo: text(context.sourceNo),
    customer: text(context.customer),
    salesRep: text(context.salesRep),
    actor: text(context.actor || context.submittedByName || "mobile"),
    remark: text(context.remark)
  };
  data.stockHistory.unshift(record);
  return record;
}

function applyMobileStockDelta(data, goodsId, changeQty, context = {}) {
  const goods = (data.goods || []).find((item) => number(item.id) === number(goodsId));
  if (!goods) return 0;
  const beforeStock = strictSafeInteger(goods.stock, { label: "当前库存", fallback: 0 });
  const delta = strictSafeInteger(changeQty, { label: "库存变动数量" });
  const afterStock = addSafeIntegers(beforeStock, delta, "库存变动");

  // 修复：库存不足时抛出异常而非静默截断
  if (afterStock < 0) {
    throw new Error(`库存不足：商品「${fullGoodsDisplayName(data, goods)}」当前库存${beforeStock}，需要${Math.abs(delta)}，差额${Math.abs(afterStock)}`);
  }

  const actualChange = afterStock - beforeStock;
  goods.stock = afterStock;
  appendMobileStockHistory(data, goods, beforeStock, actualChange, { ...context, afterStock });
  return actualChange;
}

function stockHistoryIdSet(data) {
  return new Set((data.stockHistory || []).map((row) => number(row.id)).filter(Boolean));
}

function stockHistoryIdsAddedSince(data, beforeIds) {
  return (data.stockHistory || [])
    .filter((row) => !beforeIds.has(number(row.id)))
    .map((row) => row.id);
}

function categoryTrail(data, categoryId) {
  const trail = [];
  const guard = new Set();
  let current = (data.goodsCategories || []).find((item) => number(item.id) === number(categoryId));
  while (current && !guard.has(current.id)) {
    guard.add(current.id);
    trail.unshift(current);
    current = (data.goodsCategories || []).find((item) => number(item.id) === number(current.parentId));
  }
  return trail;
}

function prioritySortValue(value) {
  const numeric = number(value);
  return numeric > 0 ? numeric : Number.MAX_SAFE_INTEGER;
}

function categorySortPath(data, categoryId) {
  return categoryTrail(data, categoryId).map((item) => prioritySortValue(item.priority));
}

function colorPriorityMap(data) {
  const dict = (data.dictionaries || []).find((item) => item.code === "wig_color" || item.name === "假发颜色");
  const map = new Map();
  const items = dictionaryItemsForData(dict || {});
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const priority = prioritySortValue(item.priority) === Number.MAX_SAFE_INTEGER
      ? index + 1
      : prioritySortValue(item.priority);
    for (const value of [item.name, item.code]) {
      const key = normalizeName(value);
      if (!key || map.has(key)) continue;
      map.set(key, priority);
    }
  }
  return map;
}

function colorPriorityForGoods(map, color) {
  return map.get(normalizeName(color)) || Number.MAX_SAFE_INTEGER;
}

function categoryGoodsName(data, categoryId) {
  return categoryTrail(data, categoryId).map((item) => text(item.name)).filter(Boolean).join(" ");
}

function fullGoodsDisplayName(data, goods = {}) {
  return canonicalGoodsDisplayName({
    ...goods,
    name: compactGoodsName(goods.name || goods.itemName),
    categoryName: goods.categoryName || categoryGoodsName(data, goods.categoryId)
  });
}

function documentGoodsSnapshot(data, goods, identity, previousItems = [], usedLineIds = new Set()) {
  const candidates = previousItems.filter((item) => number(item.goodsId) === number(identity.goodsId)
    && text(item.size) === text(identity.size) && text(item.color) === text(identity.color)
    && (!Object.hasOwn(identity, "boxNo") || text(item.boxNo) === text(identity.boxNo)));
  const requestedId = text(identity.documentLineId).trim();
  const identified = requestedId ? previousItems.filter(item => text(item.documentLineId) === requestedId) : [];
  if (requestedId && identified.length !== 1) throw userError('商品行身份与当前单据不一致，请刷新后重试。', 409);
  let previousItem = identified[0] || null;
  if (requestedId && (!previousItem || !candidates.includes(previousItem))) throw userError('商品行身份与当前单据不一致，请刷新后重试。', 409);
  if (!previousItem && candidates.length === 1) previousItem = candidates[0];
  if (!previousItem && candidates.length > 1) {
    if (candidates.some(item => text(item.documentLineId))) throw userError('重复商品必须保留本单的行身份，请刷新后重试。', 409);
    const names = new Set(candidates.map(item => text(item.itemName || item.name)));
    if (names.size !== 1) throw userError('重复商品行的历史名称无法唯一确认，请先核对原单明细。', 409);
    previousItem = candidates[0];
  }
  const documentLineId = requestedId || (candidates.length === 1 ? previousItem?.documentLineId : '') || crypto.randomUUID();
  if (usedLineIds.has(documentLineId)) throw userError('同一商品行身份不能重复使用，请刷新后重试。', 409);
  usedLineIds.add(documentLineId);
  return { documentLineId, itemName: fullGoodsDisplayName(data, {
    ...goods,
    snapshotName: previousItem ? text(previousItem.itemName || previousItem.name) : ""
  }) };
}

function sizeSortValue(size) {
  return require("./goods-size").goodsSizeSortValue(size);
}

function compareSortPath(left = [], right = []) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftValue = left[index] ?? Number.MAX_SAFE_INTEGER;
    const rightValue = right[index] ?? Number.MAX_SAFE_INTEGER;
    if (leftValue !== rightValue) return leftValue - rightValue;
  }
  return 0;
}

function compareMobileGoods(left = {}, right = {}) {
    return require("./mobile-goods-order").compareMobileGoods(left, right);
}

function orderItemDisplayName(data, item = {}) {
  if (text(item.itemName).trim()) return canonicalGoodsDisplayName({snapshotName:item.itemName});
  const goods = (data.goods || []).find((record) => number(record.id) === number(item.goodsId));
  if (goods) return fullGoodsDisplayName(data, { ...goods, itemName: item.itemName || item.name });
  return compactGoodsName(item.itemName || item.name);
}

function customerByName(data, name) {
  return (data.customers || []).find((customer) => sameName(customer.name, name)) || null;
}

function customerById(data, id) {
  const customerId = number(id);
  return customerId > 0
    ? (data.customers || []).find((customer) => number(customer.id) === customerId) || null
    : null;
}

function salesRepByName(data, name) {
  return (data.salesReps || []).find((rep) => sameName(rep.name, name)) || null;
}

const USER_DISABLED_STATUS_ALIASES = new Set([
  "disabled",
  "inactive",
  "off",
  "false",
  "0",
  "禁用",
  "停用",
  "终止",
  "绂佺敤"
]);

function userStatusDisabled(status) {
  return USER_DISABLED_STATUS_ALIASES.has(normalizeName(status));
}

function userByUsername(data, username) {
  const value = text(username).trim();
  return (data.users || []).find((user) => text(user.username).trim() === value) || null;
}

function roleForUser(data, user = {}) {
  const roleId = number(user.roleId);
  if (roleId) return (data.roles || []).find((role) => number(role.id) === roleId) || null;
  const roleValue = text(user.role).trim();
  if (!roleValue) return null;
  return (data.roles || []).find((role) => text(role.name).trim() === roleValue || text(role.code).trim() === roleValue) || null;
}

function adminRoleLike(data = {}, role = {}, user = {}) {
  const systemAdminRoleId = number(data.settings?.systemAdminRoleId);
  return systemAdminRoleId > 0 && number(role.id) === systemAdminRoleId && number(user.roleId || role.id) === systemAdminRoleId;
}

function rolePermissions(role = {}) {
  return Array.isArray(role.permissions) ? role.permissions.map((item) => text(item).trim()).filter(Boolean) : [];
}

function normalizedSalesRepScope(role = {}) {
  if (["none","无","无业务数据","禁止业务数据"].includes(normalizeName(role.scope || role.dataScope))) return [];
  const hasExplicitScope = Array.isArray(role.dataScopeSalesReps) || Array.isArray(role.salesReps);
  const rawValues = Array.isArray(role.dataScopeSalesReps)
    ? role.dataScopeSalesReps
    : (Array.isArray(role.salesReps) ? role.salesReps : []);
  if (hasExplicitScope) {
    return [...new Set(rawValues.map((value) => normalizeName(value)).filter(Boolean))];
  }
  const scopeValue = normalizeName(role.scope || role.dataScope);
  if (["all", "全部", "全部数据", "所有", "全量"].includes(scopeValue)) return null;
  return [];
}

function actorSalesRepScope(actor = {}) {
  if (Object.prototype.hasOwnProperty.call(actor || {}, "salesRepScope")) return actor.salesRepScope;
  return actor?.type === "user" ? [] : null;
}

function salesRepScopeAllows(actor = {}, salesRep) {
  const scope = actorSalesRepScope(actor);
  return scope === null || scope.some((value) => value === normalizeName(salesRep));
}

function mobileUserAccess(data, user = {}) {
  const role = roleForUser(data, user) || {};
  const isAdmin = adminRoleLike(data, role, user);
  const permissions = isAdmin ? MOBILE_PERMISSION_IDS : rolePermissions(role);
  const permissionSet = new Set(permissions);
  return {
    role,
    isAdmin,
    permissions,
    canMobileLogin: isAdmin || permissionSet.has("mobileOrder"),
    canOrder: isAdmin || permissionSet.has("createOrder"),
    canViewOrders: isAdmin || ORDER_PERMISSION_IDS.some((id) => permissionSet.has(id)),
    canViewCustomers: isAdmin || CUSTOMER_PERMISSION_IDS.some((id) => permissionSet.has(id)),
    canViewCommission: isAdmin || permissionSet.has("commissionStats"),
    salesRepScope: isAdmin ? null : normalizedSalesRepScope(role)
  };
}

function userActorFromRecord(data, user = {}) {
  const access = mobileUserAccess(data, user);
  return {
    type: "user",
    id: user.id,
    name: text(user.username).trim(),
    username: text(user.username).trim(),
    displayName: text(user.nickname).trim() || text(user.username).trim(),
    phone: user.phone || "",
    role: user.role || "",
    permissions: access.permissions,
    isAdmin: access.isAdmin,
    salesRepScope: access.salesRepScope,
    capabilities: {
      canOrder: access.canOrder,
      canViewOrders: access.canViewOrders,
      canViewCustomers: access.canViewCustomers,
      canViewCommission: access.canViewCommission
    }
  };
}

function freshUserForActor(data, actor = {}) {
  if (actor?.type !== "user") return null;
  return userByUsername(data, actor.username || actor.name);
}

function actorAccess(data, actor = {}) {
  if (!actor) return {
    permissions: [],
    isAdmin: false,
    canOrder: false,
    canViewOrders: false,
    canViewCustomers: false,
    canViewCommission: false,
    salesRepScope: []
  };
  if (actor.type === "customer") {
    return {
      permissions: [],
      isAdmin: false,
      canOrder: true,
      canViewOrders: true,
      canViewCustomers: false,
      canViewCommission: true,
      salesRepScope: null
    };
  }
  if (actor.type === "salesRep") {
    return {
      permissions: [],
      isAdmin: false,
      canOrder: true,
      canViewOrders: true,
      canViewCustomers: true,
      canViewCommission: true,
      salesRepScope: null
    };
  }
  if (actor.type === "user") {
    const user = freshUserForActor(data, actor);
    if (!user || userStatusDisabled(user.status)) {
      return {
        permissions: [],
        isAdmin: false,
        canOrder: false,
        canViewOrders: false,
        canViewCustomers: false,
        canViewCommission: false,
        salesRepScope: []
      };
    }
    const access = mobileUserAccess(data, user);
    if (!access.canMobileLogin) {
      return {
        permissions: access.permissions,
        isAdmin: access.isAdmin,
        canOrder: false,
        canViewOrders: false,
        canViewCustomers: false,
        canViewCommission: false,
        salesRepScope: access.salesRepScope
      };
    }
    return {
      permissions: access.permissions,
      isAdmin: access.isAdmin,
      canOrder: access.canOrder,
      canViewOrders: access.canViewOrders,
      canViewCustomers: access.canViewCustomers,
      canViewCommission: access.canViewCommission,
      salesRepScope: access.salesRepScope
    };
  }
  return {
    permissions: [],
    isAdmin: false,
    canOrder: false,
    canViewOrders: false,
    canViewCustomers: false,
    canViewCommission: false,
    salesRepScope: []
  };
}

function actorWithCapabilities(data, actor = {}) {
  if (!actor) return actor;
  const access = actorAccess(data, actor);
  const next = {
    ...actor,
    permissions: access.permissions || actor.permissions || [],
    isAdmin: Boolean(access.isAdmin),
    salesRepScope: access.salesRepScope,
    capabilities: {
      canOrder: Boolean(access.canOrder),
      canViewOrders: Boolean(access.canViewOrders),
      canViewCustomers: Boolean(access.canViewCustomers),
      canViewCommission: Boolean(access.canViewCommission)
    }
  };
  if (actor.type === "user") {
    const user = freshUserForActor(data, actor);
    if (user) {
      next.id = user.id;
      next.name = text(user.username).trim();
      next.username = text(user.username).trim();
      next.displayName = text(user.nickname).trim() || text(user.username).trim();
      next.phone = user.phone || "";
      next.role = user.role || "";
      next.salesRepScope = access.salesRepScope;
    }
  }
  return next;
}

function expiredSessionError() {
  return userError("登录已过期，请重新登录。", 401, "loginExpired");
}

function refreshMobileActor(data, actor = {}) {
  applyMobileDefaults(data);
  if (!actor?.type) throw expiredSessionError();
  if (actor.type === "user") {
    const user = freshUserForActor(data, actor);
    if (!user || userStatusDisabled(user.status)) throw expiredSessionError();
    const access = mobileUserAccess(data, user);
    if (!access.canMobileLogin) throw expiredSessionError();
    return userActorFromRecord(data, user);
  }
  const record = actor.type === "salesRep"
    ? salesRepByName(data, actor.name)
    : actor.type === "customer"
      ? customerByName(data, actor.name)
      : null;
  if (!record || !mobileEnabled(record)) throw expiredSessionError();
  return {
    type: actor.type,
    id: record.id,
    name: record.name,
    displayName: record.name,
    phone: record.phone || "",
    address: record.address || "",
    salesRep: record.salesRep || "",
    commissionRate: number(record.commissionRate),
    returnBalance: number(record.returnBalance),
    commissionBalance: number(record.commissionBalance),
    capabilities: actor.type === "salesRep"
      ? { canOrder: true, canViewOrders: true, canViewCustomers: true, canViewCommission: true }
      : { canOrder: true, canViewOrders: true, canViewCustomers: false, canViewCommission: true }
  };
}

function actorAllowedCustomer(data, actor, customer) {
  if (!actor || !customer) return false;
  if (actor.type === "customer") return sameName(actor.name, customer.name);
  if (actor.type === "salesRep") return sameName(actor.name, customer.salesRep);
  if (actor.type === "user") return salesRepScopeAllows(actor, customer.salesRep) && actorAccess(data, actor).canOrder;
  return false;
}

function actorCanOrderForCustomer(data, actor, customer) {
  if (!actor || !customer) return false;
  if (actorAllowedCustomer(data, actor, customer)) return actorAccess(data, actor).canOrder;
  if (actor.type === "user") return salesRepScopeAllows(actor, customer.salesRep) && actorAccess(data, actor).canOrder;
  return false;
}

function actorCanViewCustomer(data, actor, customer) {
  if (!actor || !customer) return false;
  if (actorAllowedCustomer(data, actor, customer)) return true;
  if (actor.type === "user") {
    const access = actorAccess(data, actor);
    return salesRepScopeAllows(actor, customer.salesRep) && (access.canViewCustomers || access.canOrder);
  }
  return false;
}

function actorCanViewCustomerSummary(data, actor) {
  if (!actor) return false;
  if (actor.type === "customer" || actor.type === "salesRep") return true;
  if (actor.type === "user") return actorAccess(data, actor).canViewCustomers;
  return false;
}

function actorCanViewOrder(data, actor, order = {}) {
  if (!actor || !order) return false;
  if (actor.type === "user") {
    const customer = customerByName(data, order.customer);
    return salesRepScopeAllows(actor, order.salesRep || customer?.salesRep)
      && actorAccess(data, actor).canViewOrders;
  }
  const customer = customerByName(data, order.customer);
  return actorAllowedCustomer(data, actor, customer);
}

function actorCanUseCatalog(data, actor) {
  return actorAccess(data, actor).canOrder;
}

function loginMobileUser(data, { loginType, account, password }) {
  applyMobileDefaults(data);
  if (loginType === "user") {
    const user = userByUsername(data, account);
    if (!user || userStatusDisabled(user.status) || !verifyPassword(password, user.password)) {
      throw userError("账号或密码不正确。", 401, "invalidLogin");
    }
    const access = mobileUserAccess(data, user);
    if (!access.canMobileLogin) {
      throw userError("当前用户没有移动端下单权限。", 403, "mobilePermissionDenied");
    }
    return userActorFromRecord(data, user);
  }
  const type = loginType === "salesRep" ? "salesRep" : "customer";
  const record = type === "salesRep" ? salesRepByName(data, account) : customerByName(data, account);
  if (!record || !mobileEnabled(record) || !verifyPassword(password, record.mobilePasswordHash)) {
    throw userError("账号或密码不正确，或该账号未启用移动端登录。", 401, "invalidLogin");
  }
  return {
    type,
    id: record.id,
    name: record.name,
    displayName: record.name,
    phone: record.phone || "",
    address: record.address || "",
    salesRep: record.salesRep || "",
    commissionRate: number(record.commissionRate),
    returnBalance: number(record.returnBalance),
    commissionBalance: number(record.commissionBalance),
    capabilities: type === "salesRep"
      ? { canOrder: true, canViewOrders: true, canViewCustomers: true, canViewCommission: true }
      : { canOrder: true, canViewOrders: true, canViewCustomers: false, canViewCommission: true }
  };
}

function mobileLoginSubject(data, { loginType, account } = {}) {
  const type = loginType === "user" ? "user" : loginType === "salesRep" ? "salesRep" : "customer";
  const record = type === "user" ? userByUsername(data, account)
    : type === "salesRep" ? salesRepByName(data, account) : customerByName(data, account);
  if (!record) return { type, id: 0, name: text(account).trim(), fingerprint: "" };
  const role = type === "user" ? roleForUser(data, record) : null;
  return { type, id: record.id, name: text(type === "user" ? record.username : record.name).trim(),
    fingerprint: crypto.createHash("sha256").update(JSON.stringify([
      type, record.id, type === "user" ? record.username : record.name, record.status,
      type === "user" ? record.password : record.mobilePasswordHash,
      type === "user" ? [record.roleId, record.role, role, data.settings?.systemAdminRoleId] : record.mobileEnabled
    ])).digest("hex") };
}

async function loginMobileUserAsync(data, { loginType, account, password }) {
  applyMobileDefaults(data);
  const subject = mobileLoginSubject(data, { loginType, account });
  const assertUnchanged = () => {
    const current = mobileLoginSubject(data, { loginType, account });
    if (!subject.fingerprint || current.fingerprint !== subject.fingerprint) throw expiredSessionError();
  };
  if (loginType === "user") {
    const user = userByUsername(data, account);
    if (!user || userStatusDisabled(user.status) || !(await verifyPasswordAsync(password, user.password))) {
      throw userError("账号或密码不正确。", 401, "invalidLogin");
    }
    assertUnchanged();
    const current = userByUsername(data, account);
    const access = mobileUserAccess(data, current);
    if (!access.canMobileLogin) {
      throw userError("当前用户没有移动端下单权限。", 403, "mobilePermissionDenied");
    }
    return userActorFromRecord(data, current);
  }
  const type = loginType === "salesRep" ? "salesRep" : "customer";
  const record = type === "salesRep" ? salesRepByName(data, account) : customerByName(data, account);
  if (!record || !mobileEnabled(record) || !(await verifyPasswordAsync(password, record.mobilePasswordHash))) {
    throw userError("账号或密码不正确，或该账号未启用移动端登录。", 401, "invalidLogin");
  }
  assertUnchanged();
  return refreshMobileActor(data, { type, id: record.id, name: record.name });
}

function customerOrderSummary(data, customer = {}) {
  const orders = financialOrdersForCustomer(data, customer.name);
  const currencies = [...new Set(orders.map(order => order.currencyCode || order.commissionCurrencyCode).filter(Boolean))];
  const summaryCurrency = currencies.length === 1 ? currencies[0] : currencies.length ? '' : customer.currencyCode || customer.commissionCurrencyCode || currencyCode(data);
  const sorted = [...orders].sort((left, right) => text(orderFinancialDate(right)).localeCompare(text(orderFinancialDate(left))) || number(right.id) - number(left.id));
  const lastOrder = sorted[0] || null;
  const samples = (data.sampleRecords || []).filter((sample) => sameName(sample.customer, customer.name));
  const sampleQuantity = (sample) => {
    const quantity = number(sample.quantity);
    if (quantity > 0) return quantity;
    return (sample.items || []).reduce((sum, item) => sum + number(item.quantity), 0);
  };
  return {
    arrearsAmount: currencies.length > 1 ? null : orders.reduce((sum, order) => sum + number(order.arrearsAmount), 0),
    currencyCode: summaryCurrency,
    multipleCurrencies: currencies.length > 1,
    orderCount: orders.length,
    lastOrderDate: lastOrder ? orderFinancialDate(lastOrder) : "",
    lastOrderNo: lastOrder?.orderNo || "",
    unreturnedSampleQuantity: samples.reduce((sum, sample) => sum + sampleQuantity(sample), 0),
    unreturnedSampleRecordCount: samples.length
  };
}

function customerPayload(customer = {}, data = {}, actor = null) {
  const payload = {
    id: customer.id,
    name: customer.name,
    ...(customer.currencyCode || customer.commissionCurrencyCode ? { currencyCode: customer.currencyCode || customer.commissionCurrencyCode } : {}),
    phone: customer.phone || "",
    address: customer.address || "",
    salesRep: customer.salesRep || ""
  };
  if (actorCanViewCustomerSummary(data, actor)) Object.assign(payload, customerOrderSummary(data, customer));
  if (actor?.type === "customer") {
    payload.returnBalance = number(customer.returnBalance);
    payload.commissionBalance = number(customer.commissionBalance);
  }
  return payload;
}

function customersForActor(data, actor) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  return (data.customers || [])
    .filter((customer) => actorCanViewCustomer(data, hydratedActor, customer))
    .sort((left, right) => text(left.name).localeCompare(text(right.name)))
    .map((customer) => customerPayload(customer, data, hydratedActor));
}

function mobileLoginAccounts(data, loginType = "customer", query = "") {
  applyMobileDefaults(data);
  const needle = normalizeName(query);
  if (!needle) return [];
  if (loginType === "user") {
    return (data.users || [])
      .filter((user) => !userStatusDisabled(user.status))
      .filter((user) => mobileUserAccess(data, user).canMobileLogin)
      .filter((user) => {
        if (!needle) return true;
        return [user.username, user.nickname, user.phone].some((value) => normalizeName(value).includes(needle));
      })
      .map((user) => text(user.username).trim())
      .filter(Boolean)
      .sort((left, right) => left.localeCompare(right))
      .slice(0, 20);
  }
  const type = loginType === "salesRep" ? "salesRep" : "customer";
  const list = type === "salesRep" ? data.salesReps || [] : data.customers || [];
  return list
    .filter((record) => mobileEnabled(record))
    .map((record) => text(record.name).trim())
    .filter(Boolean)
    .filter((name) => !needle || normalizeName(name).includes(needle))
    .sort((left, right) => left.localeCompare(right))
    .slice(0, 20);
}

function buildMobileCatalog(data, actor, options = {}) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  const canUseCatalog = actorCanUseCatalog(data, hydratedActor);
  const includeGoods = options.includeGoods !== false;
  const includeCustomers = options.includeCustomers !== false;
  const colorPriorities = colorPriorityMap(data);
  const goodsPayload = (goods) => {
    const snapshot = normalizedGoodsSnapshot(goods);
    return {
      ...snapshot,
      warn: boundedNumber(goods.warn, 0, Number.POSITIVE_INFINITY, 0),
      categoryName: categoryGoodsName(data, snapshot.categoryId),
      displayName: fullGoodsDisplayName(data, snapshot),
      categorySortPath: categorySortPath(data, snapshot.categoryId),
      colorPriority: colorPriorityForGoods(colorPriorities, snapshot.color)
    };
  };
  const compareGoods = (left, right) => compareMobileGoods(left, right);
  const goodsMeta = (canUseCatalog && includeGoods ? data.goods || [] : []).map((goods) => {
    return {
      ...goodsPayload(goods),
      active: goodsActive(goods)
    };
  }).sort(compareGoods);
  return {
    actor: hydratedActor,
    ledgerIdentity: text(data.settings?.mobileLedgerIdentity),
    customers: includeCustomers ? customersForActor(data, hydratedActor) : [],
    settings: {
      customerCommissionRate: number(data.settings?.customerCommissionRate),
      salesCommissionRate: number(data.settings?.salesCommissionRate),
      currency: currencyDescriptor(data.settings?.amountFormatVersion===2?{currencyCode:currencyCode(data),amountFormatVersion:2}:currencyCode(data)),
      currencyCode: currencyCode(data),
      currencySymbol: currencySymbol(data),
      moneyStep: data.settings?.amountFormatVersion===2?moneyPolicy(currencyCode(data),'business').step:currencyMoneyStep(data),
      ...(data.settings?.amountFormatVersion===2?{amountFormatVersion:2}:{})
    },
    categories: canUseCatalog ? (data.goodsCategories || [])
      .filter((category) => !category.hide)
      .map((category) => ({
        id: number(category.id),
        parentId: number(category.parentId),
        name: text(category.name),
        priority: number(category.priority)
      }))
      .sort((left, right) => number(left.priority) - number(right.priority) || text(left.name).localeCompare(text(right.name))) : [],
    goodsMeta: canUseCatalog && includeGoods ? goodsMeta : [],
    goods: canUseCatalog && includeGoods ? (data.goods || [])
      .filter(goodsActive)
      .map(goodsPayload)
      .sort(compareGoods) : []
  };
}

function orderGoodsQuantityMap(items = []) {
  const map = new Map();
  for (const item of items || []) {
    const goodsId = number(item.goodsId);
    if (!goodsId) continue;
    const quantity = strictSafeInteger(item.quantity, { label: "订单商品数量", min: 1, max: MAX_MOBILE_ITEM_QUANTITY });
    map.set(goodsId, addSafeIntegers(number(map.get(goodsId)), quantity, "订单商品数量累计"));
  }
  return map;
}

function paymentRecordReturnDeduction(record = {}) {
  return number(record.returnDeduction ?? record.returnDeductionAmount ?? record.refundDeduction ?? record.refundDeductionAmount);
}

function paymentRecordCommissionDeduction(record = {}) {
  return number(record.commissionDeduction ?? record.commissionDeductionAmount);
}

function paymentRecordCommissionAutoDeduction(record = {}) {
  const amount = number(record.commissionAutoDeduction ?? record.commission_auto_deduction);
  return record.reversal ? amount : Math.max(0, amount);
}

function paymentRecordCommissionBalanceDeduction(record = {}) {
  const explicit = record.commissionBalanceDeduction ?? record.commission_balance_deduction;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    return record.reversal ? number(explicit) : Math.max(0, number(explicit));
  }
  const amount = paymentRecordCommissionDeduction(record) - paymentRecordCommissionAutoDeduction(record);
  return record.reversal ? amount : Math.max(0, amount);
}

function paymentRecordCashAmount(record = {}) {
  const explicit = record.cashAmount ?? record.actualAmount ?? record.actualPaidAmount;
  if (explicit !== undefined && explicit !== null && explicit !== "") return record.reversal ? number(explicit) : Math.max(0, number(explicit));
  return Math.max(0, number(record.amount) - paymentRecordReturnDeduction(record) - paymentRecordCommissionDeduction(record) - paymentRecordPrepaymentDeduction(record));
}

function paymentRecordPrepaymentDeduction(record = {}) {
  const amount = number(record.prepaymentDeduction ?? record.prepayment_deduction);
  return record.reversal ? amount : Math.max(0, amount);
}

function dataCustomerCommissionRate(data) {
  return commissionRate(data?.settings?.customerCommissionRate ?? DEFAULT_CUSTOMER_COMMISSION_RATE, DEFAULT_CUSTOMER_COMMISSION_RATE);
}

function goodsCustomerCommissionRate(goods = {}, fallback = 0) {
  return commissionRate(goods.customerCommissionRate ?? fallback, fallback);
}

function orderItemCustomerCommissionRate(data, item = {}) {
  if (item.customerCommissionRate !== undefined && item.customerCommissionRate !== null && item.customerCommissionRate !== "") {
    return commissionRate(item.customerCommissionRate, 0);
  }
  const goods = (data?.goods || []).find((row) => number(row.id) === number(item.goodsId));
  return goodsCustomerCommissionRate(goods, dataCustomerCommissionRate(data));
}

function paymentCustomerCommissionAmount(record = {}) {
  if (currentMoneyScope()?.amountFormatVersion === 2) return checkedMinor(record.commissionEarned || 0);
  if (Array.isArray(record.allocations)) {
    return record.allocations.reduce((sum, row) => sum + number(row.commissionAmount), 0);
  }
  return (paymentRecordCashAmount(record) + paymentRecordCommissionDeduction(record)) * number(record.customerCommissionRate);
}

function reversedPaymentAllocations(record = {}, multiplier = -1) {
  return (Array.isArray(record.allocations) ? record.allocations : []).map((row) => ({
    ...row,
    paymentAmount: multiplier * number(row.paymentAmount),
    commissionBase: multiplier * number(row.commissionBase),
    commissionAmount: row.commissionAmount?.encoding === "exact-ratio"
      ? serializeRatio(scaleRatio(parseRatio(row.commissionAmount), BigInt(multiplier))) : multiplier * number(row.commissionAmount),
    commissionEarned: multiplier * number(row.commissionEarned ?? row.commissionAmount),
    commissionDeduction: multiplier * number(row.commissionDeduction),
    commissionWalletCredit: multiplier * number(row.commissionWalletCredit),
    commissionDeferred: multiplier * number(row.commissionDeferred),
    commissionRecoveryApplied: multiplier * number(row.commissionRecoveryApplied)
}));
}

function exactSalesCommissionForRecords(records, currency) {
  let total = ratio(0n);
  for (const record of records) {
    const base = addSafeIntegers(addSafeIntegers(paymentRecordCashAmount(record), paymentRecordPrepaymentDeduction(record)), paymentRecordCommissionDeduction(record));
    // Validated rates can stringify as an exponent; external money stays decimal-only.
    const rawRate = record.salesCommissionRate || 0;
    const numericRate = Number(rawRate);
    if (!Number.isFinite(numericRate) || numericRate < 0 || numericRate > 1) {
      throw Object.assign(new Error("销售提成率快照无效。"), { code: "EXACT_RATIO_INVALID", status: 400 });
    }
    const rate = decimalRatio(String(rawRate), { exponent: true });
    total = addRatio(total, scaleRatio(rate, BigInt(checkedMinor(base))));
  }
  return postRatio(total, moneyPolicy(currency, "business").step);
}

function allocateIntegerAmount(total, weightedRows = [], currency = null) {
  const rows = weightedRows.map((row, index) => ({ ...row, index, weight: Math.max(0, number(row.weight)) }));
  if (!rows.some((row)=>row.weight>0)) return rows.map((row)=>({...row,allocated:0}));
  const shares=splitSettlementAmount(total,rows.map((row)=>row.weight),currency || currencyCode({}));
  return rows.map((row,index)=>({...row,allocated:shares[index]}));
}

function createPaymentItemAllocations(data, order = {}, parts = {}) {
  ensureOrderLineIds(order);
  const currency = parts.currencyCode || order.commissionCurrencyCode || currencyCode(data);
  const previousByLine = new Map();
  for (const record of order.paymentRecords || []) {
    for (const row of Array.isArray(record.allocations) ? record.allocations : []) {
      const key = text(row.orderLineId || row.lineId);
      previousByLine.set(key, number(previousByLine.get(key)) + number(row.paymentAmount));
    }
  }
  const rows = (order.items || []).map((item, index) => {
    const lineId = text(item.lineId);
    const remaining = number(item.amount) - number(previousByLine.get(lineId));
    return { item, index, lineId, weight: Math.max(0, order.pricingVersion === 2 ? checkedMinor(remaining) : roundMoney(remaining, 0, currency)) };
  });
  {
    const returns=(parts.historicalAllocation ? [] : data?.returns || []).filter(row=>row.sourceOrderNo===order.orderNo && !row.deletedAt);
    if (returns.length && returns.every(row=>row.returnSettlementVersion===1 || row.fundsSettlementVersion===1)) {
      const quantities=new Map();
      for (const returned of returns) for (const item of returned.items || []) quantities.set(item.sourceOrderLineId,
        addSafeIntegers(quantities.get(item.sourceOrderLineId) || 0,number(item.quantity)));
      let overflow=0;
      for (const row of rows) {
        const original=checkedMinor(row.item.amount);
        const returned=quantities.get(row.lineId) || 0;
        const remaining=order.pricingVersion === 2 ? orderPricing.retainedNetAmount(row.item,returned,currency)
          : checkedMinor(BigInt(original)*BigInt(row.item.quantity-returned)/BigInt(row.item.quantity));
        const covered=number(previousByLine.get(row.lineId));
        row.weight=Math.max(0,remaining-covered);
        overflow=addSafeIntegers(overflow,Math.max(0,covered-remaining));
      }
      // Keep original payment/rate snapshots. Only relocate their occupied
      // capacity for deciding where a NEW collection may be allocated.
      if (overflow>0) {
        const capacity=rows.reduce((sum,row)=>addSafeIntegers(sum,row.weight),0);
        const relocated=splitMoneyAmount(Math.min(capacity,overflow),rows.map(row=>row.weight),currency);
        rows.forEach((row,index)=>{row.weight-=relocated[index];});
      }
    }
  }
  const paymentRows = allocateIntegerAmount(parts.total, rows, currency);
  // 历史退款余额和佣金账户余额只是支付手段，不是本次新佣金的计佣基数。
  // 同一收款动作新产生的即时佣金会在可信存储事务中另行追加到这些分摊。
  const commissionableRows = allocateIntegerAmount(addSafeIntegers(number(parts.cashAmount), number(parts.prepaymentDeduction)), paymentRows.map((row) => ({ ...row, weight: row.allocated })), currency);
  return paymentRows.map((row, index) => {
    const item = row.item;
    const rate = orderItemCustomerCommissionRate(data, item);
    const exactRate = currentMoneyScope()?.amountFormatVersion === 2 ? decimalRatio(String(rate), { exponent: true }) : null;
    const commissionBase = number(commissionableRows[index]?.allocated);
    return {
      orderLineId: row.lineId,
      goodsId: number(item.goodsId),
      itemName: text(item.itemName || item.name),
      paymentAmount: number(row.allocated),
      commissionBase,
      customerCommissionRate: rate,
      commissionAmount: currentMoneyScope()?.amountFormatVersion === 2
        ? roundMinorRatio(BigInt(checkedMinor(commissionBase)) * exactRate.numerator,
          exactRate.denominator, moneyStepFor(currency))
        : roundMoney(commissionBase * rate, 0, currency)
    };
  });
}

function ensureLegacyPaymentItemAllocations(data, order = {}, records = []) {
  if (!(order.items || []).length || !records.length) return records;
  const allocationOrder = {
    ...order,
    items: (order.items || []).map((item) => ({ ...item })),
    paymentRecords: []
  };
  ensureOrderLineIds(allocationOrder);
  const currency = order.commissionCurrencyCode || currencyCode(data);
  for (const record of records) {
    const hasAllocations = Array.isArray(record.allocations) && record.allocations.length > 0;
    if (!hasAllocations && !record.reversal && !record.restoration && paymentRecordTotal(record) > 0) {
      // Older snapshots sometimes stored only the order-level paid amount. Rebuild the
      // missing line allocation from immutable order-line amounts and rate snapshots so
      // migration does not fall back to an unrelated order/global commission rate.
      const historicalCommissionBase = paymentRecordCashAmount(record)
        + paymentRecordCommissionDeduction(record);
      record.allocations = createPaymentItemAllocations(data, allocationOrder, {
        total: paymentRecordTotal(record),
        cashAmount: historicalCommissionBase,
        currencyCode: currency,
        historicalAllocation: true
      });
      if (record.allocations.length) record.legacyAllocationsSynthesized = true;
    }
    allocationOrder.paymentRecords.push(record);
  }
  return records;
}

function salesRepRateByName(data, name) {
  const rep = (data?.salesReps || []).find((item) => normalizeName(item.name) === normalizeName(name));
  return commissionRate(rep?.commissionRate ?? data?.settings?.salesCommissionRate ?? DEFAULT_SALES_COMMISSION_RATE, DEFAULT_SALES_COMMISSION_RATE);
}

function orderSalesCommissionRate(data, order = {}) {
  if (order.salesCommissionRate !== undefined && order.salesCommissionRate !== null && order.salesCommissionRate !== "") {
    return number(order.salesCommissionRate);
  }
  return salesRepRateByName(data, order.salesRep);
}

function orderCustomerCommissionRate(data, order = {}) {
  if (order.customerCommissionRate !== undefined && order.customerCommissionRate !== null && order.customerCommissionRate !== "") {
    return number(order.customerCommissionRate);
  }
  return dataCustomerCommissionRate(data);
}

function ensurePaymentCommissionSnapshot(data, order = {}, record = {}) {
  if (record.customerCommissionRate === undefined || record.customerCommissionRate === null || record.customerCommissionRate === "") {
    record.customerCommissionRate = orderCustomerCommissionRate(data, order);
  }
  if (!record.customerCommissionRateLockedAt) record.customerCommissionRateLockedAt = formatDateTime(record.time || order.collectionProcessedAt || order.date);
  if (record.salesCommissionRate === undefined || record.salesCommissionRate === null || record.salesCommissionRate === "") {
    record.salesCommissionRate = orderSalesCommissionRate(data, order);
  }
  if (!record.salesCommissionRateLockedAt) record.salesCommissionRateLockedAt = formatDateTime(record.time || order.collectionProcessedAt || order.date);
  return record;
}

function ensureLegacyPaymentSnapshotRecord(data, order = {}) {
  order.paymentRecords ||= [];
  if (order.voidedAt || order.status === "已作废") return null;
  const recordedAmount = order.paymentRecords
    .filter((record) => !record.reversal && !record.restoration)
    .reduce((sum, record) => sum + paymentRecordTotal(record), 0);
  const paidAmount = Math.max(0, number(order.paidAmount));
  const missingAmount = paidAmount - recordedAmount;
  if (missingAmount <= 0) return null;
  const record = {
    time: formatDateTime(order.collectionProcessedAt || order.date),
    amount: missingAmount,
    cashAmount: missingAmount,
    returnDeduction: 0,
    commissionDeduction: 0,
    source: "订单收款",
    method: "历史记录",
    remaining: Math.max(0, number(order.arrearsAmount)),
    legacy: true
  };
  ensurePaymentCommissionSnapshot(data, order, record);
  order.paymentRecords.push(record);
  return record;
}

function firstPaymentSnapshotForOrder(data, order = {}) {
  return normalizedOrderPaymentRecords(order, data)
    .filter(paymentRecordIsFinancialActivity)
    .sort((left, right) => text(left.time).localeCompare(text(right.time)))[0] || null;
}

function customerAccountByName(data, customerName) {
  return (data?.customers || []).find((customer) => sameName(customer.name, customerName)) || null;
}

function customerAccountsByName(data, customerName) {
  return (data?.customers || []).filter((customer) => sameName(customer.name, customerName));
}

function customerAccountBalance(data, customerName, key) {
  return customerAccountsByName(data, customerName).reduce((sum, customer) => sum + Math.max(0, number(customer[key])), 0);
}

function adjustCustomerAccountBalance(data, customerName, key, delta) {
  const customers = customerAccountsByName(data, customerName);
  if (!customers.length) return 0;
  const amount = number(delta);
  if (amount >= 0) {
    customers[0][key] = Math.max(0, addSafeIntegers(number(customers[0][key]), amount, "客户余额"));
    return customerAccountBalance(data, customerName, key);
  }
  let remaining = Math.abs(amount);
  for (const customer of customers) {
    if (remaining <= 0) break;
    const current = Math.max(0, number(customer[key]));
    const used = Math.min(current, remaining);
    customer[key] = addSafeIntegers(current, -used, "客户余额");
    remaining = addSafeIntegers(remaining, -used, "余额抵扣剩余");
  }
  return customerAccountBalance(data, customerName, key);
}

function customerAccountBalanceById(data, customerId, key, fallbackName = "") {
  const customer = customerById(data, customerId);
  return customer ? Math.max(0, number(customer[key])) : customerAccountBalance(data, fallbackName, key);
}

function adjustCustomerAccountBalanceById(data, customerId, key, delta, fallbackName = "") {
  const customer = customerById(data, customerId);
  if (!customer) return adjustCustomerAccountBalance(data, fallbackName, key, delta);
  customer[key] = Math.max(0, addSafeIntegers(number(customer[key]), number(delta), "客户余额"));
  return number(customer[key]);
}

function orderRemainingAmount(order = {}) {
  const afterPayments = addSafeIntegers(number(order.payableAmount), -number(order.paidAmount), "原单剩余应付");
  return Math.max(0, addSafeIntegers(afterPayments, -number(order.returnReceivableReduction), "退货后剩余应付"));
}

function orderCurrencyCode(data, order = {}) {
  const locked = order.currencyCode || order.commissionCurrencyCode || order.commissionRuleSnapshot?.currencyCode;
  if (!locked && data.settings?.currencyHistoryPreserved) throw Object.assign(userError("原单缺少币种证据，请先在历史核对中确认，不能按当前币种收款。", 409), { code: "HISTORICAL_CURRENCY_REQUIRED" });
  return locked ? currencyDescriptor(locked).code : currencyCode(data);
}

function normalizeOrderPaymentParts(data, order = {}, parts = {}, commissionCustomerId = 0, trustedFunds = null) {
  const currency = orderCurrencyCode(data, order);
  if (Number(parts.returnDeduction || 0) > 0 && (customerById(data, order.customerId) || customerByName(data, order.customer))?.returnBalanceReviewRequired) {
    throw Object.assign(userError("历史退货余额的币种或流水待核对，请联系管理员；本次收款未提交。", 409), { code: "RETURN_ACCOUNT_REVIEW_REQUIRED" });
  }
  const maxTotal = orderRemainingAmount(order);
  const returnBalance = customerAccountBalanceById(data, order.customerId, "returnBalance", order.customer);
  const commissionBalance = customerAccountBalanceById(data, commissionCustomerId, "commissionBalance", order.customer);
  const rawValues = {
    prepaymentDeduction: parts.prepaymentDeduction ?? 0,
    returnDeduction: parts.returnDeduction ?? 0,
    commissionDeduction: parts.commissionDeduction ?? 0,
    cashAmount: parts.cashAmount ?? parts.amount ?? 0
  };
  if (number(rawValues.prepaymentDeduction) > 0 && (!trustedFunds || trustedFunds.customerId !== order.customerId
      || trustedFunds.currencyCode !== currency || trustedFunds.amountFormatVersion !== 2)) {
    throw Object.assign(userError("预收核销必须从客户资金账户的受控事务办理。", 409), { code: "CUSTOMER_FUNDS_AUTHORITY_REQUIRED" });
  }
  for (const [field, raw] of Object.entries(rawValues)) {
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw userError(`${field} 必须是大于或等于 0 的有效金额。`, 400);
    const componentCurrency = currentMoneyScope()?.amountFormatVersion === 2 ? moneyPolicy(currency, "cash") : currency;
    if (!isMoneyStep(value, componentCurrency)) {
      const label = ({ returnDeduction: "退款抵扣金额", commissionDeduction: "佣金抵扣金额", cashAmount: "实际支付金额" })[field] || "金额";
      throw userError(`${label}必须是 ${currencyDescriptor(currency).symbol}${moneyStepFor(currency)} 的整数倍。`, 400);
    }
  }
  const componentCurrency = currentMoneyScope()?.amountFormatVersion === 2 ? moneyPolicy(currency, "cash") : currency;
  const returnDeduction = roundMoney(rawValues.returnDeduction, 0, componentCurrency);
  const commissionDeduction = roundMoney(rawValues.commissionDeduction, 0, componentCurrency);
  const cashAmount = roundMoney(rawValues.cashAmount, 0, componentCurrency);
  const prepaymentDeduction = roundMoney(rawValues.prepaymentDeduction, 0, componentCurrency);
  const total = sumMoney([cashAmount, returnDeduction, commissionDeduction, prepaymentDeduction], currency);
  if (currentMoneyScope()?.amountFormatVersion === 2 && total % moneyPolicy(currency, "allocation").step !== 0
      && !((order.moneyMigrationSourceVersion === 1 || pricingTailIsProven(data, order)) && total === maxTotal)) {
    throw userError("核销合计必须符合订单金额步长；有原单分摊或退货依据的尾款可以精确结清。", 400);
  }
  return {
    currencyCode: currency,
    cashAmount,
    prepaymentDeduction,
    prepaymentBalance: trustedFunds?.availableMinor || 0,
    returnDeduction,
    commissionDeduction,
    total,
    maxTotal,
    returnBalance,
    commissionBalance
  };
}

function pricingTailIsProven(data, order) {
  if (order.pricingVersion !== 2 || !order.pricingRevision) return false;
  orderPricing.assertOrderPricing(order);
  const reduction = checkedMinor(order.returnReceivableReduction || 0);
  if (reduction <= 0) return false;
  const returns = (data.returns || []).filter(row => row.sourceOrderNo === order.orderNo && !row.deletedAt);
  return returns.length > 0 && returns.every(row => row.sourcePricingVersion === 2
    && row.sourcePricingRevision === order.pricingRevision && row.fundsSettlementVersion === 1)
    && sumRecordedMoney(returns.map(row => row.receivableReduction || 0)) === reduction;
}

function validateOrderPaymentParts(order = {}, parts = {}, options = {}) {
  if (number(parts.prepaymentDeduction) > number(parts.prepaymentBalance)) return "预收核销不能超过可用的客户资金来源。";
  if (number(parts.total) <= 0 && !options.allowZero) return "支付金额或抵扣金额必须大于 0。";
  if (number(parts.total) > orderRemainingAmount(order)) return "支付与抵扣合计不能超过剩余应付金额。";
  if (number(parts.returnDeduction) > number(parts.returnBalance)) return `退款抵扣不能超过客户 ${parts.currencyCode || "该币种"} 退款余额，其他币种余额不能混用。`;
  if (number(parts.commissionDeduction) > number(parts.commissionBalance)) return "佣金抵扣不能超过客户佣金余额。";
  return "";
}

const ORDER_PAYMENT_METHODS = new Set(["转账", "现金", "刷卡"]);

function normalizeOrderPaymentTenders(data, payload = {}, cashAmount = 0, lockedCurrency = null) {
  const currency = lockedCurrency || currencyCode(data);
  const tenderCurrency = currentMoneyScope()?.amountFormatVersion === 2 ? moneyPolicy(currency, "cash") : currency;
  const target = roundMoney(cashAmount, 0, tenderCurrency);
  const usesLegacyFinanceAllocations = !Array.isArray(payload.paymentTenders)
    && !Array.isArray(payload.paymentSplits)
    && Array.isArray(payload.financeAllocations)
    && payload.financeAllocations.length > 0;
  let rawRows = Array.isArray(payload.paymentTenders)
    ? payload.paymentTenders
    : (Array.isArray(payload.paymentSplits) ? payload.paymentSplits : null);
  if (!rawRows) {
    const legacyAllocations = Array.isArray(payload.financeAllocations) ? payload.financeAllocations : [];
    rawRows = legacyAllocations.length
      ? legacyAllocations.map((row) => ({
        method: payload.method || "转账",
        amount: row.amount,
        financeAccountId: row.accountId ?? row.financeAccountId
      }))
      : (target > 0 ? [{ method: payload.method || "转账", amount: target }] : []);
  }
  if (rawRows.length > 20) throw userError("单次收款最多填写 20 条收款明细。", 400);
  const seen = new Set();
  const rows = rawRows.map((raw, index) => {
    const method = text(raw?.method).trim();
    if (!ORDER_PAYMENT_METHODS.has(method)) throw userError(`第 ${index + 1} 条收款明细的支付方式无效。`, 400);
    const rawAmount = Number(raw?.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0 || !isMoneyStep(rawAmount, tenderCurrency)) {
      throw userError(`第 ${index + 1} 条收款明细金额必须是大于 0 的有效金额，并符合当前币种步长。`, 400);
    }
    const amount = roundMoney(rawAmount, 0, tenderCurrency);
    const financeAccountId = number(raw?.financeAccountId ?? raw?.accountId, null);
    const duplicateKey = `${method}:${financeAccountId || 0}`;
    if (seen.has(duplicateKey)) throw userError("相同支付方式和收款账户不能重复填写。", 400);
    seen.add(duplicateKey);
    return {
      lineIndex: index,
      method,
      amount,
      currency,
      financeAccountId: financeAccountId > 0 ? financeAccountId : null
    };
  });
  const total = sumMoney(rows.map((row) => row.amount), currency);
  if (total !== target) {
    const totalLabel = usesLegacyFinanceAllocations ? "资金分配合计" : "收款明细合计";
    throw userError(`${totalLabel} ${total} 必须等于客户实付 ${target}。`, 400);
  }
  if (target > 0 && !rows.length) throw userError("客户有实付金额时至少需要一条收款明细。", 400);
  if (target === 0 && rows.length) throw userError("本次没有客户实付，不能填写收款明细。", 400);
  return rows;
}

function paymentRecordTenders(record = {}, data = null) {
  const rows = Array.isArray(record.paymentTenders)
    ? record.paymentTenders
    : (Array.isArray(record.paymentSplits) ? record.paymentSplits : []);
  if (rows.length) return rows.map((row, index) => ({
    ...row,
    lineIndex: number(row.lineIndex, index),
    method: text(row.method || record.method || "本地记录"),
    amount: number(row.amount),
    currency: text(row.currency || record.currencyCode || record.commissionCurrencyCode || (data ? currencyCode(data) : "")),
    financeAccountId: number(row.financeAccountId ?? row.accountId, null)
  }));
  const amount = paymentRecordCashAmount(record);
  return amount > 0 ? [{
    lineIndex: 0,
    method: text(record.method || "本地记录"),
    amount,
    currency: record.currencyCode || record.commissionCurrencyCode || (data ? currencyCode(data) : ""),
    financeAccountId: null,
    legacy: true
  }] : [];
}

function orderPaymentMethodSummary(order = {}) {
  const records = Array.isArray(order.paymentRecords) ? order.paymentRecords : [];
  const methods = [...new Set(records.flatMap((record) => {
    const tenderMethods = paymentRecordTenders(record).map((row) => text(row.method).trim()).filter(Boolean);
    return tenderMethods.length ? tenderMethods : [text(record.method).trim()].filter(Boolean);
  }))];
  return methods.join(" / ");
}

const AUDIT_SECRET_VALUE_PATTERN = /pbkdf2:[a-z0-9]+:\d+:[^:\s"',}\]]+:[a-f0-9]+/gi;

function auditKeyIsSensitive(key = "") {
  const normalized = text(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized.includes("password")
    || normalized.includes("credential")
    || normalized.includes("recoverycode")
    || normalized.includes("securityanswer")
    || normalized.includes("apikey")
    || normalized.includes("authorization")
    || normalized.endsWith("token")
    || normalized.endsWith("secret");
}

function sanitizeAuditString(value = "") {
  return text(value).replace(AUDIT_SECRET_VALUE_PATTERN, "[已脱敏]");
}

function sanitizeAuditValue(value) {
  if (typeof value === "string") return sanitizeAuditString(value);
  if (Array.isArray(value)) return value.map(sanitizeAuditValue);
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (auditKeyIsSensitive(key)) continue;
    output[key] = sanitizeAuditValue(entry);
  }
  return output;
}

function parsedAuditJson(value = "") {
  try {
    return JSON.parse(text(value));
  } catch (_error) {
    return null;
  }
}

function sanitizeAuditRecord(record = {}) {
  const beforeSource = record.before ?? parsedAuditJson(record.beforeJson);
  const afterSource = record.after ?? parsedAuditJson(record.afterJson);
  const before = beforeSource === undefined ? null : sanitizeAuditValue(beforeSource);
  const after = afterSource === undefined ? null : sanitizeAuditValue(afterSource);
  return {
    ...record,
    summary: sanitizeAuditString(record.summary),
    before,
    after,
    detail: sanitizeAuditValue(record.detail || {}),
    beforeJson: auditJson(before),
    afterJson: auditJson(after)
  };
}

function appendBusinessAuditLog(data, record = {}) {
  data.auditLog ||= [];
  const before = sanitizeAuditValue(record.before || null);
  const after = sanitizeAuditValue(record.after || null);
  data.auditLog.unshift({
    id: nextId(data.auditLog),
    createdAt: nowDateTime(),
    actorId: record.actorId ?? null,
    actor: text(record.actor || "system"),
    action: text(record.action),
    entityType: text(record.entityType),
    entityId: number(record.entityId),
    entityNo: text(record.entityNo),
    targetName: text(record.targetName),
    summary: sanitizeAuditString(record.summary),
    before,
    after,
    detail: sanitizeAuditValue(record.detail || {}),
    beforeJson: auditJson(before),
    afterJson: auditJson(after)
  });
}

function applyOrderPaymentMutation(data, payload = {}, trustedFunds = null) {
  applyMobileDefaults(data);
  const orderNo = text(payload.orderNo);
  const order = (data.orders || []).find((item) => text(item.orderNo) === orderNo);
  if (!order) throw userError("订单不存在。", 404);
  if (order.deletedAt || order.voidedAt || order.voidReason || order.status === "已删除" || order.status === "已作废") {
    throw userError("已删除或已作废订单不能收款。", 409);
  }
  const source = text(payload.source || "订单收款");
  const paymentTime = formatDateTime(payload.time || nowDateTime());
  const commissionCustomerId = number(payload.commissionCustomerId || order.customerId || customerAccountByName(data, order.customer)?.id);
  const parts = normalizeOrderPaymentParts(data, order, payload.parts || payload, commissionCustomerId, trustedFunds);
  const allowZero = Boolean(payload.allowZero) || (!orderHasFinancialActivity(order) && Boolean(payload.collection));
  const validation = validateOrderPaymentParts(order, parts, { allowZero });
  if (validation) throw userError(validation, 400);
  const paymentTenders = normalizeOrderPaymentTenders(data, payload, parts.cashAmount, parts.currencyCode);
  const method = [...new Set(paymentTenders.map((row) => row.method))].join(" / ") || text(payload.method || "本地记录");

  const before = clone(order);
  order.paymentRecords ||= [];
  const remaining = Math.max(0, addSafeIntegers(orderRemainingAmount(order), -parts.total, "收款后余额"));
  const paymentRecord = {
    customerId: commissionCustomerId,
    currencyCode: parts.currencyCode,
    time: paymentTime,
    amount: parts.total,
    cashAmount: parts.cashAmount,
    ...(currentMoneyScope()?.amountFormatVersion === 2 ? { prepaymentDeduction: parts.prepaymentDeduction, amountFormatVersion: 2 } : {}),
    returnDeduction: parts.returnDeduction,
    commissionDeduction: parts.commissionDeduction,
    commissionBalanceDeduction: parts.commissionDeduction,
    commissionAutoDeduction: 0,
    paymentTenders,
    source,
    method,
    remaining,
    recordedAction: true
  };
  ensurePaymentCommissionSnapshot(data, order, paymentRecord);
  paymentRecord.allocations = createPaymentItemAllocations(data, order, parts);
  order.paymentRecords.push(paymentRecord);
  if (parts.returnDeduction > 0) adjustCustomerAccountBalanceById(data, order.customerId, "returnBalance", -parts.returnDeduction, order.customer);
  if (parts.commissionDeduction > 0) {
    adjustCustomerAccountBalanceById(data, commissionCustomerId, "commissionBalance", -parts.commissionDeduction, order.customer);
  }
  order.paidAmount = addSafeIntegers(number(order.paidAmount), parts.total, "订单已收金额");
  order.arrearsAmount = orderRemainingAmount(order);
  order.paymentMethod = orderPaymentMethodSummary(order);
  order.status = order.arrearsAmount > 0 ? "待付款" : "已结清";
  if (payload.collection) {
    order.collectionProcessed = true;
    order.collectionProcessedAt = paymentTime;
  }
  if (order.salesCommissionRate === undefined || order.salesCommissionRate === null || order.salesCommissionRate === "") {
    order.salesCommissionRate = orderSalesCommissionRate(data, order);
  }
  if (order.customerCommissionRate === undefined || order.customerCommissionRate === null || order.customerCommissionRate === "") {
    order.customerCommissionRate = orderCustomerCommissionRate(data, order);
  }
  const after = clone(order);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: source.includes("还款") ? "订单还款" : "订单收款",
    entityType: "orders",
    entityId: number(order.id),
    entityNo: order.orderNo,
    summary: `${order.orderNo || ""} ${order.customer || ""} ${parts.total}`.trim(),
    before,
    after,
    detail: {
      method,
      source,
      amount: parts.total,
      cashAmount: parts.cashAmount,
      returnDeduction: parts.returnDeduction,
      commissionDeduction: parts.commissionDeduction,
      remaining,
      paymentRecord
    }
  });
  return { orderNo: order.orderNo, customer: order.customer || "", remaining, parts, paymentRecord };
}

function previousOrderItemForPayload(raw = {}, previousItems = []) {
  const lineId = text(raw.lineId || raw.line_id || raw.sourceOrderLineId).trim();
  if (lineId) {
    const byLineId = (previousItems || []).find((item) => text(item.lineId || item.line_id).trim() === lineId);
    if (byLineId) {
      if (number(byLineId.goodsId) !== number(raw.goodsId)) {
        throw Object.assign(userError("订单商品与原单行编号不一致，请重新选择商品。", 409), { code: "ORDER_LINE_IDENTITY_CONFLICT" });
      }
      return byLineId;
    }
  }
  const candidates = (previousItems || []).filter((item) => number(item.goodsId) === number(raw.goodsId)
    && text(item.size) === text(raw.size) && text(item.color) === text(raw.color));
  return candidates.length === 1 ? candidates[0] : null;
}

function normalizeDesktopOrderItems(data, payloadItems = [], options = {}) {
  if (!Array.isArray(payloadItems) || !payloadItems.length) {
    throw userError("请至少添加一个订单商品。", 400);
  }
  const reservedStock = options.reservedStock instanceof Map ? options.reservedStock : new Map();
  const items = [];
  const requested = new Map();
  for (const raw of payloadItems) {
    const goodsId = number(raw.goodsId);
    if (!goodsId) throw userError("订单商品缺少商品编号。", 400);
    const quantity = strictSafeInteger(raw.quantity, {
      label: "订单商品数量",
      min: 1,
      max: MAX_DESKTOP_ITEM_QUANTITY
    });
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    if (!goods) throw userError("商品不存在。", 404);
    requested.set(goodsId, addSafeIntegers(number(requested.get(goodsId)), quantity, "订单商品数量累计"));
    const snapshot = normalizedGoodsSnapshot(goods);
    const previousItem = previousOrderItemForPayload(raw, options.previousItems || []);
    if(!previousItem && snapshot.amountFormatVersion===2 && snapshot.currencyCode!==(options.currencyCode || currencyCode(data))) {
      throw Object.assign(userError(`请先确认商品在 ${options.currencyCode || currencyCode(data)} 下的价格；不会使用其他币种价格下单。`,409),{code:'GOODS_CURRENCY_CONFIGURATION_REQUIRED'});
    }
    if (!previousItem && options.currencyCode && options.currencyCode !== currencyCode(data)) throw userError("当前商品价目币种与原单不同，请使用原单币种的价目后再添加商品。", 409);
    const unitPrice = previousItem ? strictSafeInteger(previousItem.unitPrice, { label: "原单单价" }) : snapshot.price;
    if (unitPrice < 0) throw userError("订单商品单价不能为负数。", 400);
    if (!currentOrderPricingProposal() && raw.unitPrice !== undefined && Number(raw.unitPrice) !== unitPrice) {
      throw Object.assign(userError('订单单价由已确认价目决定，请由管理员通过本单优惠预览后改价。', 403), { code: 'ORDER_PRICE_OVERRIDE_FORBIDDEN' });
    }
    const completeName = fullGoodsDisplayName(data, {
      ...snapshot,
      snapshotName: previousItem ? text(previousItem.itemName || previousItem.name) : "",
      itemName: previousItem ? text(previousItem.itemName || previousItem.name) : snapshot.name
    });
    items.push({
      goodsId,
      categoryId: snapshot.categoryId,
      itemName: completeName,
      size: previousItem ? text(previousItem.size) : snapshot.size,
      color: previousItem ? text(previousItem.color) : snapshot.color,
      lineId: text(previousItem?.lineId || previousItem?.line_id || raw.lineId || raw.line_id).trim(),
      unitPrice,
      quantity,
      amount: strictSafeInteger(unitPrice * quantity, { label: "已确认单价的订单行金额" }),
      ...(previousItem?.pricingVersion === 2 ? {
        pricingVersion: 2, pricingKey: previousItem.pricingKey, baseUnitPrice: previousItem.baseUnitPrice,
        originalAmount: previousItem.originalAmount, linePriceAmount: previousItem.linePriceAmount,
        itemDiscountAmount: previousItem.itemDiscountAmount, orderDiscountAllocated: previousItem.orderDiscountAllocated,
        ...(quantity === previousItem.quantity ? { amount: previousItem.amount } : {})
      } : {}),
      customerCommissionRate: previousItem
        ? orderItemCustomerCommissionRate(data, previousItem)
        : goodsCustomerCommissionRate(goods, dataCustomerCommissionRate(data))
    });
  }
  for (const [goodsId, quantity] of requested.entries()) {
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    const reserved = number(reservedStock.get(goodsId));
    if (isHistoricalInvalidGoodsSize(goods?.size) && quantity > reserved) {
      throw userError(historicalInvalidGoodsMessage(data, goods), 409);
    }
    if (!goodsActive(goods) && quantity > reserved) {
      throw userError(`商品「${goods ? fullGoodsDisplayName(data, goods) : goodsId}」已下架，不能加入订单。`, 409);
    }
    if (number(goods?.stock) + reserved < quantity) {
      throw userError(`商品「${goods ? fullGoodsDisplayName(data, goods) : goodsId}」库存不足，当前库存 ${number(goods?.stock)}。`, 409);
    }
  }
  return sortOrderItemsForData(data, items);
}

function normalizedOrderItemsSignatureForData(items = []) {
  return JSON.stringify((items || [])
    .map((item) => ({
      goodsId: number(item.goodsId),
      size: text(item.size),
      color: text(item.color),
      unitPrice: number(item.unitPrice),
      quantity: number(item.quantity),
      amount: number(item.amount),
      customerCommissionRate: number(item.customerCommissionRate)
    }))
    .sort((left, right) => number(left.goodsId) - number(right.goodsId)
      || text(left.size).localeCompare(text(right.size))
      || text(left.color).localeCompare(text(right.color))
      || number(left.unitPrice) - number(right.unitPrice)));
}

function orderItemsChangedForData(previousOrder = {}, nextOrder = {}) {
  return normalizedOrderItemsSignatureForData(previousOrder.items || []) !== normalizedOrderItemsSignatureForData(nextOrder.items || []);
}

function resolvedOrderPricing(data, payload, items, previousOrder = null, customerId, salesRep) {
  const proposal = currentOrderPricingProposal();
  const requested = payload.pricing !== undefined;
  const previousPriced = previousOrder?.pricingVersion === 2;
  const structural = previousPriced && (Number(previousOrder.customerId) !== Number(customerId)
    || String(previousOrder.salesRep || '') !== String(salesRep || '')
    || JSON.stringify((previousOrder.items || []).map(item => [item.lineId, item.goodsId, item.quantity]))
      !== JSON.stringify(items.map(item => [item.lineId, item.goodsId, item.quantity])));
  if (!proposal) {
    if (requested || structural) throw Object.assign(userError('本单优惠或商品数量变化需要管理员重新预览确认。', 403), { code: 'ORDER_PRICING_CONFIRMATION_REQUIRED' });
    return null;
  }
  if (currentMoneyScope()?.amountFormatVersion !== 2 || Number(proposal.source.order?.id || 0) !== Number(previousOrder?.id || 0)
      || Number(proposal.source.customerId) !== Number(customerId) || proposal.source.salesRep !== salesRep
      || proposal.calculation.items.length !== items.length) throw Object.assign(userError('本单优惠的订单上下文已变化。', 409), { code: 'ORDER_PRICING_PREVIEW_STALE' });
  for (let index = 0; index < items.length; index += 1) {
    const before = items[index], priced = proposal.calculation.items[index];
    if (before.goodsId !== priced.goodsId || before.quantity !== priced.quantity
        || Number(before.pricingVersion === 2 ? before.baseUnitPrice : before.unitPrice) !== priced.baseUnitPrice) {
      throw Object.assign(userError('商品、数量或基准价格已变化，请重新预览优惠。', 409), { code: 'ORDER_PRICING_PREVIEW_STALE' });
    }
    Object.assign(before, priced);
  }
  const summary = {};
  for (const key of ['pricingVersion','originalAmount','linePriceAmount','itemDiscountAmount','orderDiscountAmount','pricingInstructions']) summary[key] = clone(proposal.calculation[key]);
  return { ...summary, pricingRevision: Number(previousOrder?.pricingRevision || 0) + 1,
    pricingFingerprint: proposal.fingerprint, pricingConfirmedBy: proposal.actor.id, pricingConfirmedAt: nowDateTime() };
}

function applyDesktopOrderCreateMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const customer = customerByName(data, payload.customer);
  if (!customer) throw userError("客户不存在。", 404);
  const salesRepName = text(payload.salesRep || customer.salesRep).trim();
  if (salesRepName && !salesRepByName(data, salesRepName)) throw userError("销售代表不存在。", 404);
  const items = normalizeDesktopOrderItems(data, payload.items || []);
  const pricing = resolvedOrderPricing(data, payload, items, null, customer.id, salesRepName);
  const commissionRuleContext = payload.commissionRuleContext && typeof payload.commissionRuleContext === "object"
    ? payload.commissionRuleContext
    : null;
  const date = formatDateTime(payload.date || nowDateTime());
  const quantity = items.reduce((sum, item) => sum + number(item.quantity), 0);
  const orderAmount = sumMoney(items.map((item) => item.amount), currencyCode(data));
  const order = {
    ...(currentMoneyScope()?.amountFormatVersion === 2 ? { amountFormatVersion: 2 } : {}),
    id: nextEntityId(data, "orders", data.orders),
    orderNo: text(payload.orderNo).trim() || nextBusinessNo(data, "SO", date),
    date,
    customer: customer.name,
    customerId: number(customer.id),
    salesRep: salesRepName,
    paidAmount: 0,
    collectionProcessed: false,
    items,
    quantity,
    orderAmount,
    payableAmount: orderAmount,
    arrearsAmount: orderAmount,
    status: "待付款",
    paymentRecords: [],
    paymentMethod: "-",
    stockDeducted: true,
    source: "desktop",
    currencyCode: currencyCode(data),
    customerCommissionExcluded: payload.customerCommissionExcluded === true,
    ...(pricing || {}),
    remark: text(payload.remark).trim()
  };
  if (commissionRuleContext?.version) {
    order.commissionRuleVersionId = number(commissionRuleContext.version.id);
    order.commissionAssignmentId = number(commissionRuleContext.assignmentId) || null;
    order.commissionScopeType = text(commissionRuleContext.scopeType || "company");
    order.commissionScopeName = text(commissionRuleContext.scopeName || "");
    order.commissionGroupId = number(commissionRuleContext.groupId) || null;
    order.commissionCurrencyCode = text(commissionRuleContext.version.currencyCode || currencyCode(data));
    order.commissionBasisType = text(commissionRuleContext.version.basis || "actual_payment");
    order.commissionRuleType = text(commissionRuleContext.version.type || "disabled");
    order.commissionRuleSnapshot = clone(commissionRuleContext.version);
    for (const item of items) {
      item.commissionRuleVersionId = order.commissionRuleVersionId;
      item.commissionEligible = commissionRuleContext.version.type !== "disabled" && !order.customerCommissionExcluded;
      item.commissionSnapshot = {
        ruleVersionId: order.commissionRuleVersionId,
        currencyCode: order.commissionCurrencyCode,
        categoryId: number(item.categoryId),
        customerCommissionRate: number(item.customerCommissionRate),
        rateScale: Math.round(number(item.customerCommissionRate) * 100000000),
        eligible: item.commissionEligible
      };
    }
  }
  ensureOrderLineIds(order);
  order.customerCommissionRate = orderCustomerCommissionRate(data, order);
  order.salesCommissionRate = orderSalesCommissionRate(data, order);

  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  for (const item of items) {
    applyMobileStockDelta(data, item.goodsId, -number(item.quantity), {
      sourceType: "订单创建",
      sourceNo: order.orderNo,
      customer: order.customer,
      salesRep: order.salesRep,
      actor: text(payload.actor || "desktop"),
      remark: "订单创建扣减库存"
    });
  }

  data.orders.unshift(order);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "订单创建",
    entityType: "orders",
    entityId: order.id,
    entityNo: order.orderNo,
    targetName: order.customer,
    summary: `${order.orderNo || ""} ${order.customer || ""} ${order.payableAmount || 0}`.trim(),
    before: null,
    after: clone(order),
    detail: {
      quantity: order.quantity,
      orderAmount: order.orderAmount,
      payableAmount: order.payableAmount,
      arrearsAmount: order.arrearsAmount
    }
  });
  return {
    order: orderDetail(order, data),
    orderNo: order.orderNo,
    goodsIds: [...new Set(items.map((item) => number(item.goodsId)).filter(Boolean))],
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function strictBusinessRecordIndex(list = [], payload = {}, noFields = [], label = "业务记录") {
  const id = number(payload.id || payload.rowId);
  const idSupplied = id > 0;
  const idIndex = idSupplied ? list.findIndex((item) => number(item?.id) === id) : -1;
  if (idSupplied && idIndex < 0) throw userError(`${label}不存在。`, 404);
  const indexes = idSupplied ? [idIndex] : [];
  for (const field of noFields) {
    const raw = text(payload[field]).trim();
    if (!raw) continue;
    const index = list.findIndex((item) => text(item?.[field]).trim() === raw);
    if (index < 0) throw userError(`${label}不存在。`, 404);
    indexes.push(index);
  }
  const unique = [...new Set(indexes)];
  if (unique.length > 1) {
    const error = userError(`${label}的编号与业务单号不一致，已拒绝操作。`, 409);
    error.code = "BUSINESS_RECORD_IDENTITY_CONFLICT";
    throw error;
  }
  return unique[0] ?? -1;
}

function applyDesktopOrderSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const id = number(payload.id);
  const orderNo = text(payload.orderNo).trim();
  const index = strictBusinessRecordIndex(data.orders || [], payload, ["orderNo"], "订单");
  if (index < 0) throw userError("订单不存在。", 404);
  const previousOrder = data.orders[index];
  const customer = customerByName(data, payload.customer || previousOrder.customer);
  if (!customer) throw userError("客户不存在。", 404);
  const requestedSalesRep = currentOrderPricingProposal()?.source.salesRep ?? text(payload.salesRep || customer.salesRep || previousOrder.salesRep).trim();
  if (requestedSalesRep && !salesRepByName(data, requestedSalesRep)) throw userError("销售代表不存在。", 404);
  const requestedRemark = text(payload.remark ?? previousOrder.remark).trim();
  if (requestedRemark.length > MAX_MOBILE_ORDER_REMARK_LENGTH) throw userError(`订单备注不能超过 ${MAX_MOBILE_ORDER_REMARK_LENGTH} 个字符。`, 400);
  if (orderHasFinancialActivity(previousOrder)) {
    if (payload.pricing !== undefined || currentOrderPricingProposal()) throw Object.assign(userError('订单已经财务生效，不能修改本单优惠。', 409), { code: 'ORDER_PRICING_FINANCIAL_LOCKED' });
    const requestedItems = (Array.isArray(payload.items) ? payload.items : (previousOrder.items || [])).map((item) => {
      const previousItem = previousOrderItemForPayload(item, previousOrder.items || []);
      return {
        goodsId: number(item.goodsId),
        size: text(item.size),
        color: text(item.color),
        unitPrice: strictSafeInteger(item.unitPrice, { label: "原单单价" }),
        quantity: number(item.quantity),
        amount: strictSafeInteger(item.amount ?? number(item.unitPrice) * number(item.quantity), { label: "原单行金额" }),
        customerCommissionRate: number(item.customerCommissionRate === undefined
          ? previousItem?.customerCommissionRate : item.customerCommissionRate)
      };
    });
    const immutableItemsChanged = normalizedOrderItemsSignatureForData(requestedItems)
      !== normalizedOrderItemsSignatureForData(previousOrder.items || []);
    if (!sameName(previousOrder.customer, customer.name) || !sameName(previousOrder.salesRep, requestedSalesRep) || immutableItemsChanged) {
      throw userError("已发生收款或抵扣的订单不能修改客户、销售代表、商品、数量或价格；请改用订单垃圾桶流程处理。", 409);
    }
    const before = clone(previousOrder);
    const record = { ...previousOrder, remark: requestedRemark };
    data.orders[index] = record;
    if (text(before.remark) !== text(record.remark)) {
      appendBusinessAuditLog(data, {
        actor: payload.actor,
        action: "订单备注编辑",
        entityType: "orders",
        entityId: number(record.id),
        entityNo: record.orderNo,
        targetName: record.customer,
        summary: `${record.orderNo || ""} remark`.trim(),
        before,
        after: clone(record),
        detail: { remarkOnly: true }
      });
    }
    return { order: orderDetail(record, data), orderNo: record.orderNo, goodsIds: [], stockHistoryIds: [] };
  }
  const reservedStock = previousOrder.stockDeducted ? orderGoodsQuantityMap(previousOrder.items || []) : new Map();
  const lockedCurrency = orderCurrencyCode(data, previousOrder);
  const items = normalizeDesktopOrderItems(data, payload.items || [], { reservedStock, previousItems: previousOrder.items || [], currencyCode: lockedCurrency });
  const pricing = resolvedOrderPricing(data, payload, items, previousOrder, customer.id, requestedSalesRep);
  const quantity = items.reduce((sum, item) => sum + number(item.quantity), 0);
  const orderAmount = items.reduce((total, item) => addSafeIntegers(total, item.amount, "订单行金额累计"), 0);
  const paidAmount = number(previousOrder.paidAmount);
  if (paidAmount > orderAmount) {
      throw userError("已付金额不能大于修改后的应付金额。", 409);
  }
  const record = {
    ...previousOrder,
    customer: customer.name,
    customerId: number(customer.id),
    salesRep: requestedSalesRep,
    remark: requestedRemark,
    items,
    quantity,
    orderAmount,
    payableAmount: orderAmount,
    paidAmount,
    arrearsAmount: Math.max(0, addSafeIntegers(orderAmount, -paidAmount, "订单未收金额")),
    status: orderAmount > paidAmount ? "待付款" : "已结清",
    stockDeducted: true
  };
  if (pricing) Object.assign(record, pricing);
  if (record.pricingVersion === 2) orderPricing.assertOrderPricing(record);
  record.commissionRuleVersionId = previousOrder.commissionRuleVersionId;
  record.commissionAssignmentId = previousOrder.commissionAssignmentId;
  record.commissionScopeType = previousOrder.commissionScopeType;
  record.commissionScopeName = previousOrder.commissionScopeName;
  record.commissionGroupId = previousOrder.commissionGroupId;
  record.commissionCurrencyCode = previousOrder.commissionCurrencyCode;
  record.currencyCode = previousOrder.currencyCode || previousOrder.commissionCurrencyCode;
  record.commissionBasisType = previousOrder.commissionBasisType;
  record.commissionRuleType = previousOrder.commissionRuleType;
  record.commissionRuleSnapshot = previousOrder.commissionRuleSnapshot
    ? clone(previousOrder.commissionRuleSnapshot)
    : previousOrder.commissionRuleSnapshot;
  const previousItemsByLine = new Map((previousOrder.items || []).map((item) => [text(item.lineId), item]));
  record.items = record.items.map((item) => {
    const previousItem = previousItemsByLine.get(text(item.lineId));
    return {
      ...item,
      commissionRuleVersionId: number(previousItem?.commissionRuleVersionId ?? record.commissionRuleVersionId, null),
      commissionEligible: previousItem?.commissionEligible !== false,
      commissionSnapshot: previousItem?.commissionSnapshot ? clone(previousItem.commissionSnapshot) : item.commissionSnapshot
    };
  });
  ensureOrderLineIds(record);
  const customerChanged = !sameName(previousOrder.customer, record.customer);
  if (orderHasFinancialActivity(previousOrder) && customerChanged) {
    throw userError("已有付款流水的订单不能修改客户。", 409);
  }
  const linkedReturns = (data.returns || []).filter((item) => text(item.sourceOrderNo) === text(previousOrder.orderNo) && !item.deletedAt);
  if (linkedReturns.length && (customerChanged || orderItemsChangedForData(previousOrder, record))) {
    throw userError(`订单「${previousOrder.orderNo || ""}」已有退货记录，不能修改客户或商品明细。`, 409);
  }
  if (record.salesCommissionRate === undefined || record.salesCommissionRate === null || record.salesCommissionRate === "") {
    record.salesCommissionRate = orderSalesCommissionRate(data, record);
  }
  if (record.customerCommissionRate === undefined || record.customerCommissionRate === null || record.customerCommissionRate === "") {
    record.customerCommissionRate = orderCustomerCommissionRate(data, record);
  }
  const before = clone(previousOrder);
  const previousQuantities = previousOrder.stockDeducted ? orderGoodsQuantityMap(previousOrder.items || []) : new Map();
  const nextQuantities = orderGoodsQuantityMap(record.items || []);
  const goodsIds = new Set([...previousQuantities.keys(), ...nextQuantities.keys()]);
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  for (const goodsId of goodsIds) {
    const delta = number(previousQuantities.get(goodsId)) - number(nextQuantities.get(goodsId));
    if (!delta) continue;
    applyMobileStockDelta(data, goodsId, delta, {
      sourceType: "订单编辑",
      sourceNo: record.orderNo,
      customer: record.customer,
      salesRep: record.salesRep,
      actor: text(payload.actor || "desktop"),
      remark: "订单修改调整库存"
    });
  }
  data.orders[index] = record;
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "订单编辑",
    entityType: "orders",
    entityId: number(record.id),
    entityNo: record.orderNo,
    targetName: record.customer,
    summary: `${record.orderNo || ""} ${record.customer || ""} ${record.payableAmount || 0}`.trim(),
    before,
    after: clone(record),
    detail: {
      quantity: record.quantity,
      orderAmount: record.orderAmount,
      payableAmount: record.payableAmount,
      arrearsAmount: record.arrearsAmount
    }
  });
  return {
    order: orderDetail(record, data),
    orderNo: record.orderNo,
    goodsIds: [...goodsIds],
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function restoreOrderAccountDeductions(data, order = {}) {
  const totals = (order.paymentRecords || []).reduce((sum, record) => {
    sum.returnDeduction += paymentRecordReturnDeduction(record);
    sum.commissionDeduction += paymentRecordCommissionDeduction(record);
    sum.commissionBalanceDeduction += paymentRecordCommissionBalanceDeduction(record);
    sum.commissionAutoDeduction += paymentRecordCommissionAutoDeduction(record);
    return sum;
  }, { returnDeduction: 0, commissionDeduction: 0, commissionBalanceDeduction: 0, commissionAutoDeduction: 0 });
  if (totals.returnDeduction > 0) adjustCustomerAccountBalanceById(data, order.customerId, "returnBalance", totals.returnDeduction, order.customer);
  if (totals.commissionBalanceDeduction > 0) {
    adjustCustomerAccountBalanceById(
      data,
      order.commissionCustomerId || order.customerId,
      "commissionBalance",
      totals.commissionBalanceDeduction,
      order.customer
    );
  }
  return totals;
}

function returnStockDeleteBlockReason(data, returnOrder = {}) {
  if (!returnOrder.stockReturned) return "";
  const quantities = orderGoodsQuantityMap(returnOrder.items || []);
  for (const [goodsId, quantity] of quantities.entries()) {
    const goods = (data.goods || []).find((item) => number(item.id) === number(goodsId));
    const currentStock = number(goods?.stock);
    const required = number(quantity);
    if (currentStock < required) {
      throw userError(`退货商品「${goods ? fullGoodsDisplayName(data, goods) : goodsId}」当前库存 ${currentStock}，删除退货需要扣回 ${required}，不能删除。`, 409);
    }
  }
  return "";
}

function revertReturnStock(data, returnOrder = {}, context = {}) {
  if (!returnOrder.stockReturned) return false;
  const quantities = orderGoodsQuantityMap(returnOrder.items || []);
  for (const [goodsId, quantity] of quantities.entries()) {
    applyMobileStockDelta(data, goodsId, -number(quantity), {
      sourceType: text(context.sourceType || "退货删除"),
      sourceNo: returnOrder.returnNo,
      customer: returnOrder.customer,
      salesRep: returnOrder.salesRep,
      actor: text(context.actor || "desktop"),
      remark: text(context.remark || "删除退货单扣回库存")
    });
  }
  returnOrder.stockReturned = false;
  return true;
}

function applyDesktopOrderDeleteMutation(data, payload = {}, trustedFundsLifecycle = null) {
  applyMobileDefaults(data);
  const orderNo = text(payload.orderNo).trim();
  const id = number(payload.id);
  const orderIndex = strictBusinessRecordIndex(data.orders || [], payload, ["orderNo"], "订单");
  const order = orderIndex >= 0 ? data.orders[orderIndex] : null;
  if (!order) throw userError("订单不存在。", 404);
  if (order.deletedAt) throw userError(`订单「${order.orderNo || ""}」已在垃圾桶中。`, 409);
  const linkedReturns = (data.returns || []).filter((item) => text(item.sourceOrderNo) === text(order.orderNo) && !item.deletedAt);
  if (linkedReturns.length) {
    throw userError(`订单「${order.orderNo || ""}」已有退货记录，不能删除。`, 409);
  }

  const lockedCurrency = orderCurrencyCode(data, order);
  const before = clone(order);
  const deletedAt = formatDateTime(payload.deletedAt || payload.time || nowDateTime());
  trustedFundsLifecycle?.release(order);
  const actor = text(payload.actor || "desktop");
  const reason = text(payload.reason || payload.deleteReason || payload.summary).trim();
  if (!reason) throw userError("删除原因不能为空。", 400);
  const goodsIds = [...orderGoodsQuantityMap(order.items || []).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  const stockRestored = restoreOrderStock(data, order, {
    sourceType: "订单删除",
    sourceNo: order.orderNo,
    customer: order.customer,
    salesRep: order.salesRep,
    actor,
    remark: "删除订单恢复库存"
  });
  const financial = orderHasFinancialActivity(order);
  const records = financial ? normalizedOrderPaymentRecords(order, data).filter((record) => paymentRecordIsFinancialActivity(record) && !record.reversal && !record.restoration) : [];
  const restored = financial ? restoreOrderAccountDeductions(data, order) : { returnDeduction: 0, commissionDeduction: 0 };
  let adjustment = null;
  if (financial) {
    const totals = records.reduce((sum, record) => {
      const cashAmount = paymentRecordCashAmount(record);
      const returnDeduction = paymentRecordReturnDeduction(record);
      const commissionDeduction = paymentRecordCommissionDeduction(record);
      sum.cashAmount += cashAmount;
      sum.returnDeduction += returnDeduction;
      sum.commissionDeduction += commissionDeduction;
      sum.customerCommissionRaw += paymentCustomerCommissionAmount(record);
      sum.salesCommissionRaw += (cashAmount + commissionDeduction) * number(record.salesCommissionRate);
      return sum;
    }, { cashAmount: 0, returnDeduction: 0, commissionDeduction: 0, customerCommissionRaw: 0, salesCommissionRaw: 0 });
    order.paymentRecords ||= [];
    for (const record of records) {
      order.paymentRecords.push({
        time: deletedAt,
        currencyCode: lockedCurrency,
        amount: -recordedMoney(paymentRecordTotal(record)),
        cashAmount: -recordedMoney(paymentRecordCashAmount(record)),
        returnDeduction: -recordedMoney(paymentRecordReturnDeduction(record)),
        commissionDeduction: -recordedMoney(paymentRecordCommissionDeduction(record)),
        commissionBalanceDeduction: -recordedMoney(paymentRecordCommissionBalanceDeduction(record)),
        commissionAutoDeduction: -recordedMoney(paymentRecordCommissionAutoDeduction(record)),
        commissionEarned: -recordedMoney(number(record.commissionEarned)),
        commissionWalletCredit: -recordedMoney(number(record.commissionWalletCredit)),
        commissionDeferred: -recordedMoney(number(record.commissionDeferred)),
        commissionRecoveryApplied: -recordedMoney(number(record.commissionRecoveryApplied)),
        remaining: 0,
        source: "订单删除调整",
        method: "负向调整",
        customerCommissionRate: number(record.customerCommissionRate),
        salesCommissionRate: number(record.salesCommissionRate),
        allocations: reversedPaymentAllocations(record, -1),
        recordedAction: true,
        reversal: true,
        lifecycleAction: "delete",
        ...(record.returnFundingVersion === 1 ? { returnFundingVersion: 1, returnSourceDeduction: -record.returnSourceDeduction, returnUntrackedDeduction: -record.returnUntrackedDeduction } : {}),
        ...(currentMoneyScope()?.amountFormatVersion === 2 ? { prepaymentDeduction: -recordedMoney(paymentRecordPrepaymentDeduction(record)), amountFormatVersion: 2 } : {}),
        reversalOfTime: text(record.time)
      });
    }
    adjustment = {
      adjustmentNo: `DELETE-${text(order.orderNo)}-${deletedAt.replace(/\D/g, "").slice(0, 14)}-${crypto.randomUUID()}`,
      adjustmentDate: deletedAt,
      currencyCode: lockedCurrency,
      adjustmentType: "order-delete",
      orderId: number(order.id), orderNo: text(order.orderNo), customer: text(order.customer), salesRep: text(order.salesRep),
      orderAmount: -recordedMoney(order.orderAmount), payableAmount: -recordedMoney(order.payableAmount),
      cashAmount: -recordedMoney(totals.cashAmount), returnDeduction: -recordedMoney(totals.returnDeduction),
      commissionDeduction: -recordedMoney(totals.commissionDeduction),
      customerCommission: -(currentMoneyScope()?.amountFormatVersion === 2 ? checkedMinor(totals.customerCommissionRaw) : roundMoney(totals.customerCommissionRaw, 0, lockedCurrency)),
      salesCommission: -(currentMoneyScope()?.amountFormatVersion === 2 ? exactSalesCommissionForRecords(records, lockedCurrency) : roundMoney(totals.salesCommissionRaw, 0, lockedCurrency)),
      ...(currentMoneyScope()?.amountFormatVersion === 2 ? { prepaymentDeduction: -records.reduce((total, record) => addSafeIntegers(total, paymentRecordPrepaymentDeduction(record)), 0), amountFormatVersion: 2 } : {}),
      reason, actor, actorId: payload.actorId ?? null
    };
    const settlementPeriod = text(order.accountingDate || order.financialDate || order.date).slice(0, 7);
    const customerAccount = customerByName(data, order.customer);
    const customerWasSettled = customerAccount && customerCommissionSettlementRecords(customerAccount).some((record) => record.period === settlementPeriod);
    const salesRepAccount = (data.salesReps || []).find((item) => sameName(item.name, order.salesRep));
    const salesRepWasSettled = salesRepAccount && (
      text(salesRepAccount.commissionSettlementPeriod || text(salesRepAccount.commissionSettledAt).slice(0, 7)) === settlementPeriod
      || (salesRepAccount.commissionSettlements || []).some((record) => text(record.period) === settlementPeriod)
    );
    order.customerCommissionRecovery = customerWasSettled ? recordedMoney(adjustment.customerCommission) : 0;
    order.salesCommissionRecovery = salesRepWasSettled ? recordedMoney(adjustment.salesCommission) : 0;
    order.customerCommissionRecoveryOutstanding = order.customerCommissionRecovery;
    order.customerCommissionRecoveryApplied = 0;
    order.salesCommissionRecoveryOutstanding = order.salesCommissionRecovery;
    order.salesCommissionRecoveryApplied = 0;
    if (customerWasSettled && order.customerCommissionRecovery) {
      customerAccount.commissionRecoveryBalance = recordedMoney(number(customerAccount.commissionRecoveryBalance) + order.customerCommissionRecovery);
    }
    if (salesRepWasSettled && order.salesCommissionRecovery) {
      salesRepAccount.commissionRecoveryBalance = recordedMoney(number(salesRepAccount.commissionRecoveryBalance) + order.salesCommissionRecovery);
    }
    data.financialAdjustments.push(adjustment);
  }
  order.deletedPreviousStatus = text(order.status);
  order.deletedPreviousArrearsAmount = recordedMoney(order.arrearsAmount);
  order.deletedAt = deletedAt;
  order.deletedBy = actor;
  order.deletedById = payload.actorId ?? null;
  order.deleteReason = reason;
  order.status = "已删除";
  appendBusinessAuditLog(data, {
    actor,
    action: "订单删除",
    entityType: "orders",
    entityId: number(before.id),
    entityNo: before.orderNo,
    targetName: before.customer,
    summary: text(payload.summary || before.orderNo || before.id),
    before,
    after: clone(order),
    detail: {
      moduleId: text(payload.moduleId || "orderMoney"),
      batch: false,
      deletedCount: 1,
      stockRestored,
      restoredReturnDeduction: restored.returnDeduction,
      restoredCommissionDeduction: restored.commissionDeduction,
      adjustment
    }
  });
  return {
    deleted: true,
    orderNo: before.orderNo,
    id: before.id,
    customer: before.customer || "",
    goodsIds,
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds),
    stockRestored,
    restoredReturnDeduction: restored.returnDeduction,
    restoredCommissionDeduction: restored.commissionDeduction,
    financialAdjustment: adjustment,
    deletedAt
  };
}

function applyDesktopOrderRestoreMutation(data, payload = {}, trustedFundsLifecycle = null) {
  applyMobileDefaults(data);
  const access = trustedDesktopMutationAccess(payload);
  if (access.present && !access.admin
      && !(access.permissions.has("orderManage") && access.permissions.has("orderMoney"))) {
    const error = userError("恢复订单需要同时具备销售订单明细和订单创建与收款权限。", 403);
    error.code = "FORBIDDEN";
    throw error;
  }
  const orderNo = text(payload.orderNo).trim();
  const id = number(payload.id);
  const orderIndex = strictBusinessRecordIndex(data.orders || [], payload, ["orderNo"], "订单");
  const order = orderIndex >= 0 ? data.orders[orderIndex] : null;
  if (!order) throw userError("订单不存在。", 404);
  if (!order.deletedAt) throw userError("订单不在垃圾桶中。", 409);
  const restoreAt = formatDateTime(payload.restoredAt || payload.time || nowDateTime());
  const actor = text(payload.actor || "desktop");
  const reason = text(payload.reason || payload.restoreReason).trim();
  if (!reason) throw userError("恢复原因不能为空。", 400);
  const quantities = orderGoodsQuantityMap(order.items || []);
  for (const [goodsId, quantity] of quantities.entries()) {
    const goods = (data.goods || []).find((item) => number(item.id) === number(goodsId));
    if (!goods) throw userError(`商品 ${goodsId} 不存在，不能恢复订单。`, 409);
    if (number(goods.stock) < number(quantity)) throw userError(`商品「${fullGoodsDisplayName(data, goods)}」库存不足，不能恢复订单。`, 409);
  }
  trustedFundsLifecycle?.restore(order);
  const originalRecords = normalizedOrderPaymentRecords(order, data).filter((record) => paymentRecordIsFinancialActivity(record) && !record.reversal && !record.restoration);
  const lockedCurrency = orderCurrencyCode(data, order);
  const deductions = originalRecords.reduce((sum, record) => ({
    returnDeduction: sum.returnDeduction + paymentRecordReturnDeduction(record),
    commissionDeduction: sum.commissionDeduction + paymentRecordCommissionDeduction(record),
    commissionBalanceDeduction: sum.commissionBalanceDeduction + paymentRecordCommissionBalanceDeduction(record),
    commissionAutoDeduction: sum.commissionAutoDeduction + paymentRecordCommissionAutoDeduction(record)
  }), { returnDeduction: 0, commissionDeduction: 0, commissionBalanceDeduction: 0, commissionAutoDeduction: 0 });
  const customer = customerById(data, order.customerId) || customerByName(data, order.customer);
  const commissionCustomer = customerById(data, order.commissionCustomerId || order.customerId) || customer;
  if (!customer || !commissionCustomer) throw userError("客户不存在，不能恢复订单。", 409);
  if (deductions.returnDeduction > number(customer?.returnBalance)
      || deductions.commissionBalanceDeduction > number(commissionCustomer?.commissionBalance)) {
    throw userError("客户账户余额不足，不能恢复订单。", 409);
  }
  const before = clone(order);
  for (const [goodsId, quantity] of quantities.entries()) applyMobileStockDelta(data, goodsId, -number(quantity), {
    sourceType: "订单恢复", sourceNo: order.orderNo, customer: order.customer, salesRep: order.salesRep, actor, remark: reason
  });
  order.stockDeducted = true;
  if (deductions.returnDeduction) adjustCustomerAccountBalanceById(data, order.customerId, "returnBalance", -deductions.returnDeduction, order.customer);
  if (deductions.commissionBalanceDeduction) {
    adjustCustomerAccountBalanceById(
      data,
      order.commissionCustomerId || order.customerId,
      "commissionBalance",
      -deductions.commissionBalanceDeduction,
      order.customer
    );
  }
  let adjustment = null;
  if (orderHasFinancialActivity(order)) {
    const deleteAdjustment = [...(data.financialAdjustments || [])].reverse().find((item) => text(item.orderNo) === text(order.orderNo) && item.adjustmentType === "order-delete");
    if (deleteAdjustment) {
      adjustment = {
        ...clone(deleteAdjustment),
        adjustmentNo: `RESTORE-${text(order.orderNo)}-${restoreAt.replace(/\D/g, "").slice(0, 14)}-${crypto.randomUUID()}`,
        adjustmentDate: restoreAt,
        adjustmentType: "order-restore",
        orderAmount: -recordedMoney(deleteAdjustment.orderAmount), payableAmount: -recordedMoney(deleteAdjustment.payableAmount),
        cashAmount: -recordedMoney(deleteAdjustment.cashAmount), returnDeduction: -recordedMoney(deleteAdjustment.returnDeduction),
        ...(currentMoneyScope()?.amountFormatVersion === 2 ? { prepaymentDeduction: -recordedMoney(deleteAdjustment.prepaymentDeduction), amountFormatVersion: 2 } : {}),
        commissionDeduction: -recordedMoney(deleteAdjustment.commissionDeduction),
        customerCommission: -recordedMoney(deleteAdjustment.customerCommission), salesCommission: -recordedMoney(deleteAdjustment.salesCommission),
        reason, actor, actorId: payload.actorId ?? null
      };
      data.financialAdjustments.push(adjustment);
      for (const record of originalRecords) order.paymentRecords.push({
        currencyCode: lockedCurrency,
        time: restoreAt, amount: recordedMoney(paymentRecordTotal(record)), cashAmount: recordedMoney(paymentRecordCashAmount(record)),
        returnDeduction: recordedMoney(paymentRecordReturnDeduction(record)), commissionDeduction: recordedMoney(paymentRecordCommissionDeduction(record)),
        commissionBalanceDeduction: recordedMoney(paymentRecordCommissionBalanceDeduction(record)),
        commissionAutoDeduction: recordedMoney(paymentRecordCommissionAutoDeduction(record)),
        commissionEarned: recordedMoney(number(record.commissionEarned)),
        commissionWalletCredit: recordedMoney(number(record.commissionWalletCredit)),
        commissionDeferred: recordedMoney(number(record.commissionDeferred)),
        commissionRecoveryApplied: recordedMoney(number(record.commissionRecoveryApplied)),
        remaining: 0, source: "订单恢复调整", method: "正向调整",
        customerCommissionRate: number(record.customerCommissionRate), salesCommissionRate: number(record.salesCommissionRate),
        allocations: reversedPaymentAllocations(record, 1),
        recordedAction: true, restoration: true, lifecycleAction: "restore", restorationOfTime: text(record.time),
        ...(record.returnFundingVersion === 1 ? { returnFundingVersion: 1, returnSourceDeduction: record.returnSourceDeduction, returnUntrackedDeduction: record.returnUntrackedDeduction } : {}),
        ...(currentMoneyScope()?.amountFormatVersion === 2 ? { prepaymentDeduction: recordedMoney(paymentRecordPrepaymentDeduction(record)), amountFormatVersion: 2 } : {})
      });
    }
  }
  order.status = order.deletedPreviousStatus || (number(order.arrearsAmount) > 0 ? "待付款" : "已结清");
  const customerAccount = customerById(data, order.commissionCustomerId || order.customerId)
    || customerByName(data, order.customer);
  if (customerAccount && number(order.customerCommissionRecovery)) {
    const originalRecovery = Math.abs(Math.min(0, recordedMoney(order.customerCommissionRecovery)));
    const currentAggregateDebt = Math.abs(Math.min(0, recordedMoney(customerAccount.commissionRecoveryBalance)));
    const outstanding = Math.abs(Math.min(0, recordedMoney(order.customerCommissionRecoveryOutstanding ?? -Math.min(originalRecovery, currentAggregateDebt))));
    const applied = Math.max(0, recordedMoney(number(order.customerCommissionRecoveryApplied, originalRecovery - outstanding)));
    customerAccount.commissionRecoveryBalance = Math.min(0, recordedMoney(number(customerAccount.commissionRecoveryBalance) + outstanding));
    if (applied > 0) customerAccount.commissionBalance = recordedMoney(number(customerAccount.commissionBalance) + applied);
    order.customerCommissionRecoveryOutstanding = 0;
    order.customerCommissionRecoveryApplied = applied;
    order.customerCommissionRecoveryRecredited = applied;
  }
  const salesRepAccount = (data.salesReps || []).find((item) => sameName(item.name, order.salesRep));
  if (salesRepAccount && number(order.salesCommissionRecovery)) {
    const outstanding = Math.abs(Math.min(0, recordedMoney(order.salesCommissionRecoveryOutstanding ?? order.salesCommissionRecovery)));
    salesRepAccount.commissionRecoveryBalance = Math.min(0, recordedMoney(number(salesRepAccount.commissionRecoveryBalance) + outstanding));
    order.salesCommissionRecoveryOutstanding = 0;
  }
  order.arrearsAmount = recordedMoney(order.deletedPreviousArrearsAmount ?? order.arrearsAmount);
  order.restoredAt = restoreAt; order.restoredBy = actor; order.restoredById = payload.actorId ?? null; order.restoreReason = reason;
  delete order.deletedAt; delete order.deletedBy; delete order.deletedById; delete order.deleteReason;
  appendBusinessAuditLog(data, { actor, action: "订单恢复", entityType: "orders", entityId: number(order.id), entityNo: order.orderNo,
    targetName: order.customer, summary: `${order.orderNo || ""} ${reason}`.trim(), before, after: clone(order), detail: { adjustment } });
  return { restored: true, orderNo: order.orderNo, customer: order.customer, financialAdjustment: adjustment, restoredAt: restoreAt };
}

function applyDesktopOrderVoidMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const orderIndex = strictBusinessRecordIndex(data.orders || [], payload, ["orderNo"], "订单");
  const order = orderIndex >= 0 ? data.orders[orderIndex] : null;
  if (!order) throw userError("订单不存在。", 404);
  if (order.voidedAt || order.voidReason || order.status === "已作废") {
    throw userError(`订单「${order.orderNo || ""}」已经作废，不能重复作废。`, 409);
  }
  if (!orderHasFinancialActivity(order)) {
    throw userError(`订单「${order.orderNo || ""}」尚未发生财务活动，请使用删除。`, 409);
  }
  const reason = text(payload.reason || payload.voidReason).trim();
  if (!reason) throw userError("作废原因不能为空。", 400);
  const linkedReturns = (data.returns || []).filter((item) => text(item.sourceOrderNo) === text(order.orderNo) && !item.deletedAt);
  if (linkedReturns.length) {
    throw userError(`订单「${order.orderNo || ""}」存在有效退货，必须先处理退货后才能作废。`, 409);
  }

  const lockedCurrency = orderCurrencyCode(data, order);
  const before = clone(order);
  const voidedAt = formatDateTime(payload.voidedAt || nowDateTime());
  const actor = text(payload.actor || "desktop");
  const records = normalizedOrderPaymentRecords(order, data).filter(paymentRecordIsFinancialActivity);
  const totals = records.reduce((sum, record) => {
    sum.cashAmount += paymentRecordCashAmount(record);
    sum.returnDeduction += paymentRecordReturnDeduction(record);
    sum.commissionDeduction += paymentRecordCommissionDeduction(record);
    sum.customerCommissionRaw += paymentCustomerCommissionAmount(record);
    sum.salesCommissionRaw += (paymentRecordCashAmount(record) + paymentRecordCommissionDeduction(record)) * number(record.salesCommissionRate);
    return sum;
  }, { cashAmount: 0, returnDeduction: 0, commissionDeduction: 0, customerCommissionRaw: 0, salesCommissionRaw: 0 });
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  const goodsIds = [...orderGoodsQuantityMap(order.items || []).keys()];
  const stockRestored = restoreOrderStock(data, order, {
    sourceType: "订单作废",
    sourceNo: order.orderNo,
    customer: order.customer,
    salesRep: order.salesRep,
    actor,
    remark: `订单作废恢复库存：${reason}`
  });
  const restored = restoreOrderAccountDeductions(data, order);
  order.paymentRecords ||= [];
  for (const record of records) {
    const cashAmount = paymentRecordCashAmount(record);
    const returnDeduction = paymentRecordReturnDeduction(record);
    const commissionDeduction = paymentRecordCommissionDeduction(record);
    order.paymentRecords.push({
      time: voidedAt,
      currencyCode: lockedCurrency,
      amount: -recordedMoney(cashAmount + returnDeduction + commissionDeduction),
      cashAmount: -recordedMoney(cashAmount),
      returnDeduction: -recordedMoney(returnDeduction),
      commissionDeduction: -recordedMoney(commissionDeduction),
      remaining: 0,
      source: "订单作废冲销",
      method: "负向调整",
      customerCommissionRate: number(record.customerCommissionRate),
      customerCommissionRateLockedAt: voidedAt,
      salesCommissionRate: number(record.salesCommissionRate),
      salesCommissionRateLockedAt: voidedAt,
      allocations: reversedPaymentAllocations(record, -1),
      recordedAction: true,
      reversal: true,
      reversalOfTime: text(record.time)
    });
  }
  order.voidedAt = voidedAt;
  order.voidedBy = actor;
  order.voidReason = reason;
  order.status = "已作废";
  order.arrearsAmount = 0;
  order.stockDeducted = false;
  const adjustment = {
    adjustmentNo: `VOID-${text(order.orderNo)}-${voidedAt.replace(/\D/g, "").slice(0, 14)}`,
    adjustmentDate: voidedAt,
      currencyCode: lockedCurrency,
    orderId: number(order.id),
    orderNo: text(order.orderNo),
    customer: text(order.customer),
    salesRep: text(order.salesRep),
    orderAmount: -recordedMoney(order.orderAmount),
    payableAmount: -recordedMoney(order.payableAmount),
    cashAmount: -recordedMoney(totals.cashAmount),
    returnDeduction: -recordedMoney(totals.returnDeduction),
    commissionDeduction: -recordedMoney(totals.commissionDeduction),
    customerCommission: -roundMoney(totals.customerCommissionRaw, 0, lockedCurrency),
    salesCommission: -roundMoney(totals.salesCommissionRaw, 0, lockedCurrency),
    reason,
    actor
  };
  appendBusinessAuditLog(data, {
    actor,
    action: "订单作废",
    entityType: "orders",
    entityId: number(order.id),
    entityNo: order.orderNo,
    targetName: order.customer,
    summary: `${order.orderNo || ""} ${reason}`.trim(),
    before,
    after: clone(order),
    detail: { adjustment, stockRestored, restoredReturnDeduction: restored.returnDeduction, restoredCommissionDeduction: restored.commissionDeduction }
  });
  return {
    voided: true,
    orderNo: order.orderNo,
    customer: order.customer,
    goodsIds,
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds),
    voidRecord: { orderId: number(order.id), orderNo: order.orderNo, voidedAt, voidedBy: actor, reason },
    financialAdjustment: adjustment
  };
}

function customerBusinessBlockReason(data, customerName) {
  const name = text(customerName).trim();
  if (!name) return "";
  const reasons = [];
  const orders = (data.orders || []).filter((order) => sameName(order.customer, name));
  const returns = (data.returns || []).filter((item) => sameName(item.customer, name));
  const samples = (data.sampleRecords || []).filter((item) => sameName(item.customer, name));
  const customers = (data.customers || []).filter((item) => sameName(item.name, name));
  const returnBalance = customers.reduce((sum, item) => sum + Math.max(0, number(item.returnBalance)), 0);
  const commissionBalance = customers.reduce((sum, item) => sum + Math.max(0, number(item.commissionBalance)), 0);
  const commissionRecovery = customers.some(item => number(item.commissionRecoveryBalance) !== 0);
  if (orders.length) reasons.push(`${orders.length} 笔订单`);
  if (returns.length) reasons.push(`${returns.length} 笔退货`);
  if (samples.length) reasons.push(`${samples.length} 笔样品`);
  if (returnBalance > 0) reasons.push(`退货账户余额 ${returnBalance}`);
  if (commissionBalance > 0) reasons.push(`佣金账户余额 ${commissionBalance}`);
  if (commissionRecovery) reasons.push('存在未清零的佣金追偿债务');
  return reasons.join("; ");
}

function normalizeDesktopCustomerMobileHash(previousCustomer = {}, payload = {}, mobileEnabled = false) {
  const mobilePassword = text(payload.mobilePassword).trim();
  if (mobilePassword) return hashPassword(mobilePassword);
  const suppliedHash = text(payload.mobilePasswordHash).trim();
  if (suppliedHash) {
    return suppliedHash.startsWith(`${PASSWORD_PREFIX}:`) ? suppliedHash : hashPassword(suppliedHash);
  }
  const previousHash = text(previousCustomer.mobilePasswordHash).trim();
  if (previousHash) return previousHash;
  return mobileEnabled ? DEFAULT_MOBILE_PASSWORD_HASH : "";
}

function applyDesktopCustomerSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.customers || (data.customers = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previousCustomer = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previousCustomer) throw userError("客户不存在。", 404);

  const name = text(payload.name).trim();
  if (!name) throw userError("请输入客户名称。", 400);
  const salesRep = salesRepByName(data, payload.salesRep);
  if (!salesRep) throw userError("销售代表不存在。", 404);

  if (previousCustomer && !sameName(previousCustomer.name, name)) {
    const reason = customerBusinessBlockReason(data, previousCustomer.name);
    if (reason) {
      throw userError(`客户「${previousCustomer.name || ""}」已有业务数据，不能改名：${reason}`, 409);
    }
  }

  const duplicated = previousCustomer
    ? (!sameName(previousCustomer.name, name) && list.some((item) => number(item.id) !== number(previousCustomer.id) && sameName(item.name, name)))
    : list.some((item) => sameName(item.name, name));
  if (duplicated) throw userError(`客户「${name}」已存在。`, 409);

  const mobileEnabledValue = hasOwn(payload, "mobileEnabled")
    ? payload.mobileEnabled === true || payload.mobileEnabled === 1 || payload.mobileEnabled === "1"
    : previousCustomer ? previousCustomer.mobileEnabled === true : true;
  const record = {
    ...(previousCustomer || {}),
    name,
    phone: text(payload.phone).trim(),
    address: text(payload.address).trim(),
    salesRep: text(salesRep.name).trim(),
    mobileEnabled: mobileEnabledValue,
    mobilePasswordHash: normalizeDesktopCustomerMobileHash(previousCustomer || {}, payload, mobileEnabledValue),
    returnBalance: previousCustomer ? number(previousCustomer.returnBalance) : 0,
    commissionBalance: previousCustomer ? number(previousCustomer.commissionBalance) : 0
  };
  if (!record.mobileEnabled) record.mobileEnabled = false;
  if (record.mobileEnabled && !text(record.mobilePasswordHash).trim()) throw userError("启用移动端登录前必须设置密码。", 400);
  delete record.mobilePassword;

  const before = previousCustomer ? clone(previousCustomer) : null;
  if (previousCustomer) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "customers", list);
    list.unshift(record);
  }

  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previousCustomer ? "客户编辑" : "客户新增",
    entityType: "customers",
    entityId: number(record.id),
    entityNo: record.name,
    targetName: record.name,
    summary: `${record.name || ""} ${record.salesRep || ""}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "customerManage")
    }
  });
  return {
    row: clone(record),
    id: record.id,
    name: record.name,
    previousName: before?.name || "",
    nameChanged: Boolean(before?.name) && !sameName(before.name, record.name)
  };
}

function applyDesktopCustomerDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.customers || (data.customers = []);
  const id = number(payload.id);
  const name = text(payload.name).trim();
  const target = (id ? list.find(item => number(item.id) === id) : null)
    || (name ? list.find(item => sameName(item.name, name)) : null);
  if (!target) throw userError("客户不存在。", 404);
  const reason = customerBusinessBlockReason(data, target.name);
  if (reason) throw userError(`无法删除客户「${target.name || ""}」：${reason}`, 409);
  const before = clone(target);
  const deletedCount = list.filter((item) => sameName(item.name, target.name)).length;
  data.customers = list.filter((item) => !sameName(item.name, target.name));
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "客户删除",
    entityType: "customers",
    entityId: number(before.id),
    entityNo: before.name,
    targetName: before.name,
    summary: text(payload.summary || before.name || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "customerManage"),
      batch: false,
      deletedCount
    }
  });
  return { deleted: true, id: before.id, name: before.name, deletedCount };
}

function syncSalesRepNameInData(data, previousName, nextName) {
  if (!previousName || sameName(previousName, nextName)) return;
  const renamedOrders = new Set((data.orders || []).filter(order => sameName(order.salesRep, previousName)).map(order => text(order.orderNo)));
  for (const role of data.roles || []) {
    if (Array.isArray(role.dataScopeSalesReps)) {
      role.dataScopeSalesReps = [...new Set(role.dataScopeSalesReps.map((name) => sameName(name, previousName) ? nextName : name))];
    }
  }
  for (const customer of data.customers || []) {
    if (sameName(customer.salesRep, previousName)) customer.salesRep = nextName;
  }
  for (const order of data.orders || []) {
    if (sameName(order.salesRep, previousName)) order.salesRep = nextName;
  }
  for (const returnOrder of data.returns || []) {
    if (sameName(returnOrder.salesRep, previousName)) returnOrder.salesRep = nextName;
  }
  for (const sample of data.sampleRecords || []) {
    if (sameName(sample.salesRep, previousName)) sample.salesRep = nextName;
  }
  for (const adjustment of data.financialAdjustments || []) {
    if (renamedOrders.has(text(adjustment.orderNo)) && sameName(adjustment.salesRep, previousName)) adjustment.salesRep = nextName;
  }
}

function normalizeDesktopSalesRepMobileHash(previousRep = {}, payload = {}, mobileEnabled = false) {
  const mobilePassword = text(payload.mobilePassword).trim();
  if (mobilePassword) return hashPassword(mobilePassword);
  const suppliedHash = text(payload.mobilePasswordHash).trim();
  if (suppliedHash) {
    return suppliedHash.startsWith(`${PASSWORD_PREFIX}:`) ? suppliedHash : hashPassword(suppliedHash);
  }
  const previousHash = text(previousRep.mobilePasswordHash).trim();
  if (previousHash) return previousHash;
  return mobileEnabled ? DEFAULT_MOBILE_PASSWORD_HASH : "";
}

function companyPrimaryTimeZone(data = {}) {
  const raw = configValue(data, ISLAND_CLOCK_TIMEZONES_CONFIG_CODE);
  if (raw) {
    try {
      const configured = JSON.parse(raw);
      const timeZone = text(Array.isArray(configured) ? configured[0]?.timeZone : "").trim();
      if (timeZone) {
        new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
        return timeZone;
      }
    } catch (_error) {}
  }
  return text(Intl.DateTimeFormat().resolvedOptions().timeZone).trim() || "UTC";
}

function salesSalaryPeriodForData(data = {}, value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const safeDate = Number.isFinite(date.getTime()) ? date : new Date();
  const timeZone = companyPrimaryTimeZone(data);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit"
    }).formatToParts(safeDate);
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    if (/^\d{4}$/.test(text(year)) && /^\d{2}$/.test(text(month))) return `${year}-${month}`;
  } catch (_error) {}
  return safeDate.toISOString().slice(0, 7);
}

function normalizeSalesRepSalaryHistory(value = [], currency = DEFAULT_CURRENCY_CODE) {
  const byPeriod = new Map();
  const v2=currentMoneyScope()?.amountFormatVersion===2;
  for (const item of Array.isArray(value) ? value : []) {
    const effectivePeriod = text(item?.effectivePeriod || item?.effective_period).trim();
    const baseSalary = Number(item?.baseSalary ?? item?.base_salary);
    if (!/^\d{4}-\d{2}$/.test(effectivePeriod)
        || !Number.isSafeInteger(baseSalary)
        || baseSalary < 0
        || (!v2 && !isMoneyStep(baseSalary, currency))) continue;
    const code=v2 ? (item.currencyCode || currency) : currency;
    byPeriod.set(v2?`${code}:${effectivePeriod}`:effectivePeriod, {
      effectivePeriod,
      baseSalary,
      changedAt: text(item?.changedAt || item?.changed_at).trim(),
      changedBy: text(item?.changedBy || item?.changed_by).trim()
      ,...(v2?{currencyCode:code,amountFormatVersion:2}:{})
    });
  }
  return [...byPeriod.values()].sort((left, right) => left.effectivePeriod.localeCompare(right.effectivePeriod));
}

function applyDesktopSalesRepSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.salesReps || (data.salesReps = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previousRep = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previousRep) throw userError("销售代表不存在。", 404);

  const name = text(payload.name).trim();
  if (!name) throw userError("请输入销售代表名称。", 400);
  if (!hasOwn(payload, "commissionRate") || payload.commissionRate === "" || payload.commissionRate === null) {
    throw userError("请输入销售代表提成比例。", 400);
  }
  const requestedCommissionRate = Number(payload.commissionRate);
  if (!Number.isFinite(requestedCommissionRate) || requestedCommissionRate < 0 || requestedCommissionRate > 1) {
    throw userError("销售代表提成比例必须在 0% 到 100% 之间。", 400);
  }
  const duplicated = previousRep
    ? list.some((item) => number(item.id) !== number(previousRep.id) && sameName(item.name, name))
    : list.some((item) => sameName(item.name, name));
  if (duplicated) throw userError(`销售代表「${name}」已存在。`, 409);

  const salaryWasProvided = hasOwn(payload, "baseSalary")
    && payload.baseSalary !== ""
    && payload.baseSalary !== null
    && payload.baseSalary !== undefined;
  const requestedBaseSalary = salaryWasProvided
    ? Number(payload.baseSalary)
    : previousRep ? Number(previousRep.baseSalary || 0) : 0;
  const v2=currentMoneyScope()?.amountFormatVersion===2;
  const salaryCurrency = v2 && previousRep?.currencyCode && previousRep.currencyCode!==currencyCode(data) && !payload.confirmCurrencyConfiguration
    ? previousRep.currencyCode:currencyCode(data);
  if(v2 && salaryCurrency!==currencyCode(data) && salaryWasProvided && requestedBaseSalary!==Number(previousRep.baseSalary)) throw userError('请明确确认新币种底薪，不会自动换汇。',409);
  if (!Number.isSafeInteger(requestedBaseSalary) || requestedBaseSalary < 0) {
    throw userError("每月基础工资必须是大于或等于 0 的整数金额。", 400);
  }
  if (!isMoneyStep(requestedBaseSalary, salaryCurrency)) {
    throw userError(`每月基础工资必须按 ${currencyMoneyStep(data)} 的整数步长填写。`, 400);
  }
  const salaryHistory = normalizeSalesRepSalaryHistory(previousRep?.salaryHistory, salaryCurrency);
  const salaryChanged = !previousRep || requestedBaseSalary !== Number(previousRep.baseSalary || 0) || (v2 && previousRep.currencyCode!==salaryCurrency);
  if (salaryChanged) {
    const effectivePeriod = salesSalaryPeriodForData(data);
    const nextHistory = {
      effectivePeriod,
      baseSalary: requestedBaseSalary,
      changedAt: new Date().toISOString(),
      changedBy: text(payload.actorUsername || payload.actor).trim()
      ,...(v2?{currencyCode:salaryCurrency,amountFormatVersion:2}:{})
    };
    const previousSalaryIndex = salaryHistory.findIndex((item) => item.effectivePeriod === effectivePeriod && (!v2 || item.currencyCode===salaryCurrency));
    if (previousSalaryIndex >= 0) salaryHistory[previousSalaryIndex] = nextHistory;
    else salaryHistory.push(nextHistory);
    salaryHistory.sort((left, right) => left.effectivePeriod.localeCompare(right.effectivePeriod));
  }

  const mobileEnabledValue = hasOwn(payload, "mobileEnabled")
    ? payload.mobileEnabled === true || payload.mobileEnabled === 1 || payload.mobileEnabled === "1"
    : previousRep ? previousRep.mobileEnabled === true : true;
  const record = {
    ...(previousRep || {}),
    name,
    phone: text(payload.phone).trim(),
    commissionRate: requestedCommissionRate,
    baseSalary: requestedBaseSalary,
    salaryHistory,
    ...(v2?{currencyCode:salaryCurrency,amountFormatVersion:2}:{}),
    mobileEnabled: mobileEnabledValue,
    mobilePasswordHash: normalizeDesktopSalesRepMobileHash(previousRep || {}, payload, mobileEnabledValue)
  };
  if (!record.mobileEnabled) record.mobileEnabled = false;
  if (record.mobileEnabled && !text(record.mobilePasswordHash).trim()) throw userError("启用移动端登录前必须设置密码。", 400);
  delete record.mobilePassword;

  const before = previousRep ? clone(previousRep) : null;
  if (previousRep) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "salesReps", list);
    list.unshift(record);
  }
  syncSalesRepNameInData(data, before?.name, record.name);

  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previousRep ? "销售代表编辑" : "销售代表新增",
    entityType: "salesReps",
    entityId: number(record.id),
    entityNo: record.name,
    targetName: record.name,
    summary: `${record.name || ""} ${record.phone || ""}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "salesRepManage")
    }
  });
  return { row: clone(record), id: record.id, name: record.name };
}

function salesRepBusinessBlockReason(data, salesRepName) {
  const name = text(salesRepName).trim();
  if (!name) return "";
  const reasons = [];
  const customers = (data.customers || []).filter((customer) => sameName(customer.salesRep, name));
  const orders = (data.orders || []).filter((order) => sameName(order.salesRep, name));
  const returns = (data.returns || []).filter((row) => sameName(row.salesRep, name));
  const samples = (data.sampleRecords || []).filter((row) => sameName(row.salesRep, name));
  if (customers.length) reasons.push(`${customers.length} 个客户`);
  if (orders.length) reasons.push(`${orders.length} 笔订单`);
  if (returns.length) reasons.push(`${returns.length} 笔退货`);
  if (samples.length) reasons.push(`${samples.length} 笔样品`);
  return reasons.join("; ");
}

function applyDesktopSalesRepDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.salesReps || (data.salesReps = []);
  const id = number(payload.id);
  const name = text(payload.name).trim();
  const index = list.findIndex((item) => (id && number(item.id) === id) || (name && sameName(item.name, name)));
  if (index < 0) throw userError("销售代表不存在。", 404);
  const target = list[index];
  const reason = salesRepBusinessBlockReason(data, target.name);
  if (reason) throw userError(`无法删除销售代表「${target.name || ""}」：${reason}`, 409);
  const before = clone(target);
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "销售代表删除",
    entityType: "salesReps",
    entityId: number(before.id),
    entityNo: before.name,
    targetName: before.name,
    summary: text(payload.summary || before.name || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "salesRepManage"),
      batch: false,
      deletedCount: 1
    }
  });
  return { deleted: true, id: before.id, name: before.name, deletedCount: 1 };
}

function categoryChildrenForData(data, parentId = 0) {
  return (data.goodsCategories || [])
    .filter((item) => number(item.parentId) === number(parentId))
    .sort((a, b) => number(a.priority) - number(b.priority) || text(a.name).localeCompare(text(b.name)));
}

function categoryHasChildrenForData(data, id) {
  return (data.goodsCategories || []).some((item) => number(item.parentId) === number(id));
}

function categoryDescendantIdsForData(data, id, includeSelf = true) {
  const result = new Set();
  const visit = (categoryId) => {
    for (const child of data.goodsCategories || []) {
      if (number(child.parentId) !== number(categoryId)) continue;
      result.add(number(child.id));
      visit(child.id);
    }
  };
  if (includeSelf) result.add(number(id));
  visit(id);
  return result;
}

function nextCategoryPriorityForData(data, parentId = 0) {
  const siblings = categoryChildrenForData(data, parentId);
  return Math.max(0, ...siblings.map((item) => number(item.priority))) + 1;
}

function normalizeCategoryPrioritiesForData(data, parentId = 0) {
  categoryChildrenForData(data, parentId).forEach((item, index) => {
    item.priority = index + 1;
    normalizeCategoryPrioritiesForData(data, item.id);
  });
}

function categoryOrderSnapshotForData(data, parentId = 0) {
  return categoryChildrenForData(data, parentId).map((item) => ({
    id: item.id,
    parentId: number(item.parentId),
    name: item.name,
    priority: item.priority,
    path: categoryGoodsName(data, item.id) || item.name
  }));
}

function goodsReferenceLabels(data, goods = {}) {
  const goodsId = number(goods.id);
  if (!goodsId) return [];
  const labels = [];
  const orderCount = (data.orders || []).filter((order) => (order.items || []).some((item) => number(item.goodsId) === goodsId)).length;
  const returnCount = (data.returns || []).filter((row) => (row.items || []).some((item) => number(item.goodsId) === goodsId)).length;
  const sampleCount = (data.sampleRecords || []).filter((row) => (row.items || []).some((item) => number(item.goodsId) === goodsId)).length;
  const inventoryCount = (data.inventoryMoves || []).filter((move) => inventoryMoveEditItems(move).some((item) => number(item.goodsId) === goodsId)).length;
  if (orderCount) labels.push(`${orderCount} 笔订单`);
  if (returnCount) labels.push(`${returnCount} 笔退货`);
  if (sampleCount) labels.push(`${sampleCount} 笔样品`);
  if (inventoryCount) labels.push(`${inventoryCount} 条库存记录`);
  return labels;
}

function goodsSkuKeyForData(goods = {}) {
  return [
    number(goods.categoryId),
    goodsSizeIdentityValue(goods.size),
    text(goods.color).trim().toLowerCase()
  ].join("__");
}

function normalizeDesktopGoodsRecord(data, payload = {}, previousGoods = null) {
  const v2=currentMoneyScope()?.amountFormatVersion===2;
  const configuredCurrency=currencyCode(data);
  const priceCurrency=v2 && previousGoods?.currencyCode && previousGoods.currencyCode!==configuredCurrency && !payload.confirmCurrencyConfiguration
    ? previousGoods.currencyCode:configuredCurrency;
  if(v2 && priceCurrency!==configuredCurrency && (payload.originalPrice ?? payload.price)!==undefined
    && Number(payload.originalPrice ?? payload.price)!==Number(previousGoods.originalPrice ?? previousGoods.price)) throw userError('请明确确认新币种价格后再修改金额；不会自动换汇。',409);
  if (previousGoods && isHistoricalInvalidGoodsSize(previousGoods.size)) {
    throw userError(`历史非法尺寸商品“${text(previousGoods.size)}”仅供查看，不能编辑。请新建使用偶数尺寸的商品。`, 409);
  }
  const categoryId = number(payload.categoryId || previousGoods?.categoryId);
  const category = (data.goodsCategories || []).find((item) => number(item.id) === categoryId);
  if (!category) throw userError("商品类别不存在。", 404);
  if (categoryHasChildrenForData(data, categoryId)) throw userError("商品必须归属到末级类别。", 400);
  const color = text(payload.color ?? previousGoods?.color).trim();
  if (!color) throw userError("请选择商品颜色。", 400);
  const rawSize = text(payload.size ?? previousGoods?.size).trim();
  if (!isValidGoodsSize(rawSize)) throw userError(`商品尺寸必须为“-”或 2–${MAX_GOODS_SIZE} 的偶数。`, 400);
  const size = normalizeGoodsSize(rawSize);
  const suppliedPrice = payload.originalPrice ?? payload.price;
  if (suppliedPrice !== undefined && suppliedPrice !== null && suppliedPrice !== "" && !isMoneyStep(suppliedPrice, priceCurrency)) {
    throw userError(`商品原价必须是 ${currencySymbol(data)}${currencyMoneyStep(data)} 的整数倍。`, 400);
  }
  const originalPrice = goodsOriginalPrice({
    originalPrice: payload.originalPrice ?? payload.price ?? previousGoods?.originalPrice,
    price: payload.price ?? previousGoods?.price,
    discount: payload.discount ?? previousGoods?.discount
  });
  const discount = goodsDiscountValue(payload.discount ?? previousGoods?.discount);
  const record = {
    ...(previousGoods || {}),
    categoryId,
    name: text(payload.name || previousGoods?.name || categoryGoodsName(data, categoryId) || category.name).trim(),
    size,
    color,
    originalPrice,
    discount,
    price: discountedGoodsPrice(originalPrice, discount, v2 ? moneyPolicy(priceCurrency,'business'):goodsMoneyContext()),
    stock: boundedNumber(payload.stock ?? previousGoods?.stock, 0, Number.POSITIVE_INFINITY, 0),
    warn: boundedNumber(payload.warn ?? previousGoods?.warn, 0, Number.POSITIVE_INFINITY, 0),
    promoted: (payload.promoted ?? previousGoods?.promoted) ? 1 : 0,
    priority: boundedNumber(payload.priority ?? previousGoods?.priority, 0, Number.POSITIVE_INFINITY, 0),
    promotedPriority: boundedNumber(payload.promotedPriority ?? previousGoods?.promotedPriority, 0, Number.POSITIVE_INFINITY, 0),
    status: text(payload.status || previousGoods?.status || "启用"),
    customerCommissionRate: commissionRate(payload.customerCommissionRate ?? previousGoods?.customerCommissionRate ?? 0, 0)
  };
  delete record.imageUrl;
  delete record.image;
  delete record.picture;
  if (currentMoneyScope()?.amountFormatVersion === 2) {
    record.amountFormatVersion = 2;
    record.currencyCode = priceCurrency;
  }
  return record;
}

function applyDesktopGoodsSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.goods || (data.goods = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previousGoods = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previousGoods) throw userError("商品不存在。", 404);
  const record = normalizeDesktopGoodsRecord(data, payload, previousGoods);

  if (previousGoods) {
    const references = goodsReferenceLabels(data, previousGoods);
    const identityChanged = number(previousGoods.categoryId) !== number(record.categoryId)
      || text(previousGoods.name).trim() !== text(record.name).trim()
      || goodsSizeIdentityValue(previousGoods.size) !== goodsSizeIdentityValue(record.size)
      || text(previousGoods.color).trim() !== text(record.color).trim();
    const historicalSizeCorrection = number(previousGoods.categoryId) === number(record.categoryId)
      && text(previousGoods.name).trim() === text(record.name).trim()
      && text(previousGoods.color).trim() === text(record.color).trim()
      && !isValidGoodsSize(previousGoods.size)
      && isValidGoodsSize(record.size);
    if (references.length && identityChanged && !historicalSizeCorrection) {
      throw userError(`商品「${previousGoods.name || previousGoods.id}」已有业务数据，不能修改类别、名称、尺寸或颜色：${references.join("；")}`, 409);
    }
  }

  const skuChanged = !previousGoods || goodsSkuKeyForData(previousGoods) !== goodsSkuKeyForData(record);
  if (skuChanged) {
    const duplicate = list.find((item) => number(item.id) !== number(previousGoods?.id) && goodsSkuKeyForData(item) === goodsSkuKeyForData(record));
    if (duplicate) throw userError("商品 SKU 已存在。", 409);
  }

  const before = previousGoods ? clone(previousGoods) : null;
  if (previousGoods) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "goods", list);
    list.unshift(record);
  }
  const priceHistory = previousGoods ? appendGoodsPriceHistory(data, before, record, {
    sourceType: "商品维护",
    sourceNo: record.id,
    actor: payload.actor,
    remark: "商品资料编辑"
  }) : null;

  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previousGoods ? "商品编辑" : "商品新增",
    entityType: "goods",
    entityId: number(record.id),
    entityNo: record.id,
    targetName: record.name,
    summary: `${record.name || ""} ${record.size || ""} ${record.color || ""}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "goodsManage"),
      priceHistoryId: priceHistory?.id || null
    }
  });
  return { row: clone(record), id: record.id, priceHistoryIds: priceHistory?.id ? [priceHistory.id] : [] };
}

function applyDesktopGoodsDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.goods || (data.goods = []);
  const id = number(payload.id);
  const index = list.findIndex((item) => number(item.id) === id);
  if (index < 0) throw userError("商品不存在。", 404);
  const record = list[index];
  if (isHistoricalInvalidGoodsSize(record.size)) {
    throw userError(historicalInvalidGoodsMessage(data, record), 409);
  }
  const references = goodsReferenceLabels(data, record);
  if (references.length) {
    throw userError(`商品「${record.name || record.id}」已有业务数据，不能删除：${references.join("；")}`, 409);
  }
  const before = clone(record);
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品删除",
    entityType: "goods",
    entityId: number(before.id),
    entityNo: before.id,
    targetName: before.name,
    summary: text(payload.summary || before.name || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "goodsManage"),
      batch: false,
      deletedCount: 1
    }
  });
  return { deleted: true, id: before.id, deletedCount: 1 };
}

function applyDesktopGoodsCategorySaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.goodsCategories || (data.goodsCategories = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previousCategory = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previousCategory) throw userError("商品类别不存在。", 404);
  const parentId = previousCategory ? number(previousCategory.parentId) : number(payload.parentId);
  if (parentId && !list.some((item) => number(item.id) === parentId)) throw userError("上级商品类别不存在。", 404);
  const isRootCategory = parentId === 0;
  const name = text(payload.name).trim();
  if (!name) throw userError("请输入商品类别名称。", 400);
  const duplicated = list.some((item) => {
    if (previousCategory && number(item.id) === number(previousCategory.id)) return false;
    return number(item.parentId) === parentId && normalizeName(item.name) === normalizeName(name);
  });
  if (duplicated) throw userError("同一上级下已存在相同名称的商品类别。", 409);

  const record = {
    ...(previousCategory || {}),
    parentId,
    name,
    priority: boundedNumber(payload.priority ?? previousCategory?.priority, 1, Number.POSITIVE_INFINITY, nextCategoryPriorityForData(data, parentId)),
    hide: payload.hide === true || payload.hide === 1 || payload.hide === "1" || payload.hide === "隐藏",
    remarks: text(payload.remarks),
    discount: isRootCategory ? goodsDiscountValue(payload.discount ?? previousCategory?.discount) : number(previousCategory?.discount, 1),
    stockWarn: isRootCategory ? number(previousCategory?.stockWarn) : boundedNumber(payload.stockWarn ?? previousCategory?.stockWarn, 0, Number.POSITIVE_INFINITY, 100)
  };
  const before = previousCategory ? clone(previousCategory) : null;
  if (previousCategory) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "goodsCategories", list);
    record.code = text(payload.code || `cat_${record.id}`);
    list.push(record);
  }
  normalizeCategoryPrioritiesForData(data, parentId);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previousCategory ? "商品类别编辑" : "商品类别新增",
    entityType: "goodsCategories",
    entityId: number(record.id),
    entityNo: record.code || record.id,
    targetName: record.name,
    summary: categoryGoodsName(data, record.id) || record.name,
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "goodsType"),
      parentId
    }
  });
  return { row: clone(record), id: record.id, parentId };
}

function applyDesktopGoodsCategoryDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.goodsCategories || (data.goodsCategories = []);
  const id = number(payload.id);
  const index = list.findIndex((item) => number(item.id) === id);
  if (index < 0) throw userError("商品类别不存在。", 404);
  const record = list[index];
  if (categoryHasChildrenForData(data, record.id)) throw userError("该类别下还有子类别，不能删除。", 409);
  if ((data.goods || []).some((item) => number(item.categoryId) === number(record.id))) {
    throw userError("该类别下还有商品，不能删除。", 409);
  }
  const before = clone(record);
  list.splice(index, 1);
  normalizeCategoryPrioritiesForData(data, before.parentId);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品类别删除",
    entityType: "goodsCategories",
    entityId: number(before.id),
    entityNo: before.code || before.id,
    targetName: before.name,
    summary: text(payload.summary || before.name || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "goodsType"),
      batch: false,
      deletedCount: 1,
      parentId: number(before.parentId)
    }
  });
  return { deleted: true, id: before.id, parentId: number(before.parentId), deletedCount: 1 };
}

function applyDesktopGoodsCategoryMoveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const id = number(payload.id);
  const delta = number(payload.delta);
  if (!id || !delta) throw userError("商品类别移动请求无效。", 400);
  const current = (data.goodsCategories || []).find((item) => number(item.id) === id);
  if (!current) throw userError("商品类别不存在。", 404);
  const parentId = number(current.parentId);
  normalizeCategoryPrioritiesForData(data, parentId);
  const siblings = categoryChildrenForData(data, parentId);
  const index = siblings.findIndex((item) => number(item.id) === id);
  const target = siblings[index + (delta < 0 ? -1 : 1)];
  if (index < 0 || !target) throw userError("该类别已经不能继续向这个方向移动。", 409);
  const before = categoryOrderSnapshotForData(data, parentId);
  const targetRecord = (data.goodsCategories || []).find((item) => number(item.id) === number(target.id));
  const currentPriority = current.priority;
  current.priority = targetRecord.priority;
  targetRecord.priority = currentPriority;
  const after = categoryOrderSnapshotForData(data, parentId);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品类别排序",
    entityType: "goodsCategories",
    entityId: number(current.id),
    entityNo: current.code || current.id,
    targetName: current.name,
    summary: `${categoryGoodsName(data, current.id) || current.name} ${delta < 0 ? "up" : "down"}`,
    before,
    after,
    detail: {
      moduleId: text(payload.moduleId || "goodsType"),
      categoryId: current.id,
      targetId: targetRecord.id,
      parentId,
      direction: delta < 0 ? "up" : "down"
    }
  });
  return { id: current.id, parentId, direction: delta < 0 ? "up" : "down" };
}

function batchGoodsAuditSnapshotForData(goods = {}) {
  const context = goodsMoneyContext(goods);
  return {
    ...(context ? { currencyCode: context.currencyCode, amountFormatVersion: 2 } : {}),
    id: goods.id,
    name: goods.name,
    categoryId: goods.categoryId,
    size: normalizeGoodsSize(goods.size, { preserveInvalid: true }),
    color: goods.color,
    originalPrice: goods.originalPrice,
    price: goods.price,
    discount: goods.discount,
    stock: goods.stock,
    warn: goods.warn,
    promoted: goods.promoted,
    priority: goods.priority,
    promotedPriority: goods.promotedPriority,
    status: goods.status,
    customerCommissionRate: goodsCustomerCommissionRate(goods, 0)
  };
}

function batchGoodsLabel(field) {
  return ({ price: "商品价格", warn: "库存预警", discount: "折扣", customerCommissionRate: "客户佣金比例", status: "商品状态" })[field] || field;
}

function applyBatchGoodsValueForData(goods = {}, field = "", adjustment = {}) {
  if (field === "status") {
    goods.status = adjustment.status === "disabled" ? "禁用" : "启用";
    return;
  }
  const value = number(adjustment.value);
  if (field === "price") {
    const context = goodsMoneyContext(goods);
    const currentOriginalPrice = goodsOriginalPrice(goods);
    if (context) {
      const next = text(adjustment.priceMode).trim() === "amount"
        ? ratio(BigInt(currentOriginalPrice) + BigInt(checkedMinor(value)))
        : scaleRatio(decimalRatio(String(value), { exponent: true }), BigInt(currentOriginalPrice));
      goods.originalPrice = roundMinorRatio(next.numerator < 0n ? 0n : next.numerator, next.denominator, context.step);
    } else {
      const nextOriginalPrice = text(adjustment.priceMode).trim() === "amount"
        ? currentOriginalPrice + value : currentOriginalPrice * value;
      goods.originalPrice = roundGoodsPrice(nextOriginalPrice);
    }
    goods.discount = goodsDiscountValue(goods.discount);
    goods.price = discountedGoodsPrice(goods.originalPrice, goods.discount, context);
    return;
  }
  if (field === "discount") {
    const context = goodsMoneyContext(goods);
    const originalPrice = goodsOriginalPrice(goods);
    goods.originalPrice = originalPrice;
    goods.discount = goodsDiscountValue(value);
    goods.price = discountedGoodsPrice(originalPrice, goods.discount, context);
    return;
  }
  if (field === "warn") {
    goods.warn = boundedNumber(value, 0, Number.POSITIVE_INFINITY, 0);
    return;
  }
  if (field === "customerCommissionRate") {
    goods.customerCommissionRate = commissionRate(value, 0);
    return;
  }
  throw userError("不支持的商品批量设置字段。", 400);
}

function applyDesktopGoodsBatchUpdateMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const field = text(payload.field).trim();
  if (!["price", "discount", "warn", "customerCommissionRate", "status"].includes(field)) throw userError("不支持的商品批量设置字段。", 400);
  const ids = [...new Set((Array.isArray(payload.goodsIds) ? payload.goodsIds : []).map((id) => number(id)).filter(Boolean))];
  if (!ids.length) throw userError("请先选择要更新的商品。", 400);
  const goodsById = new Map((data.goods || []).map((goods) => [number(goods.id), goods]));
  const targets = ids.map((id) => goodsById.get(id)).filter(Boolean);
  if (!targets.length) throw userError("未找到已选择的商品。", 404);
  const historicalInvalid = targets.find((goods) => isHistoricalInvalidGoodsSize(goods.size));
  if (historicalInvalid) throw userError(historicalInvalidGoodsMessage(data, historicalInvalid), 409);
  let adjustment;
  if (field === "status") {
    const status = text(payload.adjustment?.status).trim();
    if (!["enabled", "disabled"].includes(status)) throw userError("请选择有效的商品状态。", 400);
    adjustment = { status };
  } else {
    const fixedPrice = field === "price" && text(payload.adjustment?.priceMode).trim() === "amount";
    const v2 = currentMoneyScope()?.amountFormatVersion === 2;
    adjustment = {
      priceMode: text(payload.adjustment?.priceMode).trim() === "amount" ? "amount" : "multiplier",
      value: fixedPrice && v2 ? checkedMinor(payload.adjustment?.value, "商品增减金额") : number(payload.adjustment?.value)
    };
    if (fixedPrice) {
      const policy = v2 ? moneyPolicy(payload.currencyCode || currentMoneyScope().currencyCode, "business") : null;
      if (policy) {
        if (targets.some((goods) => moneyPolicy(goods.currencyCode, "business").currencyCode !== policy.currencyCode)) {
          throw Object.assign(userError(`商品增减金额币种为 ${policy.currencyCode}，所选商品包含其他币种价格，请按币种分别选择商品。`, 409), { code: "GOODS_BATCH_CURRENCY_MISMATCH" });
        }
        adjustment.currencyCode = policy.currencyCode;
      }
      if (!isMoneyStep(adjustment.value, policy || currencyCode(data))) {
        const symbol = policy ? currencyDescriptor(policy.currencyCode).symbol : currencySymbol(data);
        const step = policy ? policy.step / policy.factor : currencyMoneyStep(data);
        throw userError(`商品增减金额必须是 ${symbol}${step} 的整数倍。`, 400);
      }
    }
  }
  if (field === "discount") adjustment.value = goodsDiscountValue(adjustment.value);
  if (field === "warn") adjustment.value = boundedNumber(adjustment.value, 0, Number.POSITIVE_INFINITY, 0);
  if (field === "customerCommissionRate") adjustment.value = commissionRate(adjustment.value, 0);

  const before = targets.map((goods) => batchGoodsAuditSnapshotForData(goods));
  for (const goods of targets) applyBatchGoodsValueForData(goods, field, adjustment);
  const after = targets.map((goods) => batchGoodsAuditSnapshotForData(goods));
  const priceHistoryIds = [];
  if (["price", "discount"].includes(field)) {
    targets.forEach((goods, index) => {
      const priceHistory = appendGoodsPriceHistory(data, before[index], goods, {
        sourceType: text(payload.source || "商品批量设置"),
        sourceNo: "goods_batch",
        actor: payload.actor,
        remark: `批量设置${batchGoodsLabel(field)}`
      });
      if (priceHistory?.id) priceHistoryIds.push(priceHistory.id);
    });
  }
  const label = batchGoodsLabel(field);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品批量设置",
    entityType: "goods",
    entityId: 0,
    entityNo: "goods_batch",
    targetName: label,
    summary: `批量设置${label}，影响 ${after.length} 个商品`,
    before,
    after,
    detail: {
      moduleId: text(payload.moduleId || "goodsMaintain"),
      field,
      label,
      count: after.length,
      source: text(payload.source || "商品批量设置"),
      adjustment
    }
  });
  return { updated: after.length, field, ids, priceHistoryIds };
}

function compareGoodsOrderForData(data, colorMap, left = {}, right = {}) {
  return compareSortPath(categorySortPath(data, left.categoryId), categorySortPath(data, right.categoryId))
    || categoryGoodsName(data, left.categoryId).localeCompare(categoryGoodsName(data, right.categoryId), "zh-Hans-u-co-pinyin", { sensitivity: "base" })
    || colorPriorityForGoods(colorMap, left.color) - colorPriorityForGoods(colorMap, right.color)
    || text(left.color).localeCompare(text(right.color), "zh-Hans-u-co-pinyin", { sensitivity: "base" })
    || sizeSortValue(left.size) - sizeSortValue(right.size)
    || prioritySortValue(left.priority) - prioritySortValue(right.priority)
    || text(left.name).localeCompare(text(right.name), "zh-Hans-u-co-pinyin", { sensitivity: "base" })
    || number(left.id) - number(right.id);
}

function sortOrderItemsForData(data, items = []) {
  const colorMap = colorPriorityMap(data);
  return (items || []).map((item, index) => {
    const goods = (data.goods || []).find((record) => number(record.id) === number(item.goodsId));
    return {
      item,
      index,
      sortGoods: {
        ...(goods || {}),
        id: number(item.goodsId || goods?.id),
        categoryId: number(goods?.categoryId || item.categoryId),
        name: text(item.itemName || item.name || goods?.name),
        color: text(item.color || goods?.color),
        size: text(item.size || goods?.size),
        priority: goods?.priority ?? item.priority
      }
    };
  }).sort((left, right) => {
    return compareGoodsOrderForData(data, colorMap, left.sortGoods, right.sortGoods)
      || left.index - right.index;
  }).map((entry) => entry.item);
}

function sortGoodsForData(data) {
  const colorMap = colorPriorityMap(data);
  data.goods ||= [];
  data.goods.sort((left, right) => compareGoodsOrderForData(data, colorMap, left, right));
}

function applyDesktopGoodsBatchAddMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.goods || (data.goods = []);
  const rows = Array.isArray(payload.records) ? payload.records : [];
  if (!rows.length) throw userError("没有可添加的商品记录。", 400);
  const seen = new Set();
  const created = [];
  for (const row of rows) {
    const record = normalizeDesktopGoodsRecord(data, row, null);
    const skuKey = goodsSkuKeyForData(record);
    if (seen.has(skuKey)) throw userError("批量添加中存在重复商品 SKU。", 409);
    seen.add(skuKey);
    const duplicate = list.find((item) => goodsSkuKeyForData(item) === skuKey);
    if (duplicate) throw userError("商品 SKU 已存在。", 409);
    record.id = nextEntityId(data, "goods", list);
    list.unshift(record);
    created.push(clone(record));
  }
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品批量新增",
    entityType: "goods",
    entityId: 0,
    entityNo: "goods_batch_add",
    targetName: "商品批量新增",
    summary: `批量新增 ${created.length} 个商品`,
    after: created.map(batchGoodsAuditSnapshotForData),
    detail: {
      moduleId: text(payload.moduleId || "goodsManage"),
      count: created.length,
      source: text(payload.source || "商品批量新增")
    }
  });
  return { added: created.length, ids: created.map((item) => item.id) };
}

function applyDesktopGoodsImportMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.goods || (data.goods = []);
  const rows = Array.isArray(payload.records) ? payload.records : [];
  if (!rows.length) throw userError("没有可导入的商品记录。", 400);
  const seen = new Set();
  let added = 0;
  let updated = 0;
  const importedIds = [];
  const beforeRows = [];
  const priceHistoryIds = [];
  const stockHistoryIds = [];
  for (const row of rows) {
    // Match the actual catalog owner before validating or decoding its price.
    const skuKey = goodsSkuKeyForData(row);
    if (seen.has(skuKey)) throw userError("导入文件中存在重复商品 SKU。", 409);
    seen.add(skuKey);
    const matches = list.filter((item) => goodsSkuKeyForData(item) === skuKey);
    if (matches.length > 1) throw userError("系统中已有重复商品 SKU，请先清理后再导入。", 409);
    if (matches.length === 1) {
      const previous = matches[0];
      const index = list.findIndex((item) => number(item.id) === number(previous.id));
      const before = clone(previous);
      beforeRows.push(batchGoodsAuditSnapshotForData(before));
      const record = normalizeDesktopGoodsRecord(data, row, previous);
      list[index] = record;
      const priceHistory = appendGoodsPriceHistory(data, before, record, {
        sourceType: "商品批量导入",
        sourceNo: record.id,
        actor: payload.actor,
        remark: "导入文件覆盖商品资料"
      });
      if (priceHistory?.id) priceHistoryIds.push(priceHistory.id);
      const stockDelta = number(record.stock) - number(before.stock);
      const stockHistory = appendMobileStockHistory(data, record, number(before.stock), stockDelta, {
        sourceType: "商品批量导入",
        sourceNo: record.id,
        actor: payload.actor,
        afterStock: number(record.stock),
        remark: "导入文件覆盖库存"
      });
      if (stockHistory?.id) stockHistoryIds.push(stockHistory.id);
      updated += 1;
      importedIds.push(record.id);
    } else {
      const record = normalizeDesktopGoodsRecord(data, row, null);
      record.id = nextEntityId(data, "goods", list);
      beforeRows.push(null);
      list.unshift(record);
      added += 1;
      importedIds.push(record.id);
    }
  }
  sortGoodsForData(data);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品批量导入",
    entityType: "goods",
    entityId: 0,
    entityNo: "goods_import",
    targetName: "商品批量导入",
    summary: `导入 ${rows.length} 行商品，新增 ${added} 个，更新 ${updated} 个`,
    before: beforeRows,
    after: importedIds.map((id) => batchGoodsAuditSnapshotForData(list.find((row) => number(row.id) === number(id)) || {})),
    detail: {
      moduleId: text(payload.moduleId || "goodsManage"),
      added,
      updated,
      count: rows.length
    }
  });
  return { added, updated, count: rows.length, ids: importedIds, priceHistoryIds, stockHistoryIds };
}

function goodsOrderAuditSnapshotForData(data) {
  return {
    categories: (data.goodsCategories || []).map((category) => ({
      id: category.id,
      parentId: category.parentId,
      name: category.name,
      priority: category.priority
    })),
    goods: (data.goods || []).map(batchGoodsAuditSnapshotForData)
  };
}

function applyDesktopGoodsCategoryApplyMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const categoryId = number(payload.categoryId);
  const category = (data.goodsCategories || []).find((item) => number(item.id) === categoryId);
  if (!category) throw userError("商品类别不存在。", 404);
  const ids = categoryDescendantIdsForData(data, categoryId, true);
  const targets = (data.goods || []).filter((goods) => ids.has(number(goods.categoryId)) && !isHistoricalInvalidGoodsSize(goods.size));
  if (!targets.length) throw userError("该类别下没有商品。", 404);
  const rawApplied = payload.applied || {};
  const applied = {
    warn: rawApplied.warn === null || rawApplied.warn === undefined || rawApplied.warn === "" ? null : boundedNumber(rawApplied.warn, 0, Number.POSITIVE_INFINITY, 0),
    discount: rawApplied.discount === null || rawApplied.discount === undefined || rawApplied.discount === "" ? null : goodsDiscountValue(rawApplied.discount),
    customerCommissionRate: rawApplied.customerCommissionRate === null || rawApplied.customerCommissionRate === undefined || rawApplied.customerCommissionRate === ""
      ? null
      : commissionRate(rawApplied.customerCommissionRate, 0),
    status: text(rawApplied.status || "保持不变")
  };
  const before = targets.map((goods) => batchGoodsAuditSnapshotForData(goods));
  const goodsIds = targets.map((goods) => number(goods.id)).filter(Boolean);
  for (const goods of targets) {
    if (applied.warn !== null) goods.warn = applied.warn;
    if (applied.discount !== null) {
      const originalPrice = goodsOriginalPrice(goods);
      goods.originalPrice = originalPrice;
      goods.discount = applied.discount;
      goods.price = discountedGoodsPrice(originalPrice, applied.discount, goodsMoneyContext(goods));
    }
    if (applied.customerCommissionRate !== null) goods.customerCommissionRate = applied.customerCommissionRate;
    if (["在售", "启用"].includes(applied.status)) goods.status = "启用";
    if (["下架", "禁用"].includes(applied.status)) goods.status = "禁用";
  }
  const after = targets.map((goods) => batchGoodsAuditSnapshotForData(goods));
  const priceHistoryIds = [];
  if (applied.discount !== null) {
    targets.forEach((goods, index) => {
      const priceHistory = appendGoodsPriceHistory(data, before[index], goods, {
        sourceType: "商品类别应用",
        sourceNo: category.id,
        actor: payload.actor,
        remark: categoryGoodsName(data, category.id) || category.name || ""
      });
      if (priceHistory?.id) priceHistoryIds.push(priceHistory.id);
    });
  }
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品类别设置应用",
    entityType: "goods",
    entityId: number(category.id),
    entityNo: categoryGoodsName(data, category.id) || category.name,
    targetName: category.name,
    summary: `应用类别设置到 ${after.length} 个商品`,
    before,
    after,
    detail: {
      moduleId: text(payload.moduleId || "goodsMaintain"),
      categoryId: category.id,
      categoryPath: categoryGoodsName(data, category.id) || category.name,
      count: after.length,
      applied
    }
  });
  return { updated: after.length, categoryId: category.id, ids: goodsIds, priceHistoryIds };
}

function applyDesktopGoodsOrderSyncMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const before = goodsOrderAuditSnapshotForData(data);
  normalizeCategoryPrioritiesForData(data);
  data.goodsCategories ||= [];
  data.goodsCategories.sort((left, right) => {
    return compareSortPath(categorySortPath(data, left.id), categorySortPath(data, right.id))
      || categoryGoodsName(data, left.id).localeCompare(categoryGoodsName(data, right.id), "zh-Hans-u-co-pinyin", { sensitivity: "base" })
      || number(left.id) - number(right.id);
  });
  for (const goods of data.goods || []) {
    goods.priority = boundedNumber(goods.priority, 0, Number.POSITIVE_INFINITY, 0);
    goods.promotedPriority = boundedNumber(goods.promotedPriority, 0, Number.POSITIVE_INFINITY, 0);
  }
  sortGoodsForData(data);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "商品排序同步",
    entityType: "goods",
    entityId: 0,
    entityNo: "goods_order",
    targetName: "商品排序",
    summary: `同步 ${(data.goods || []).length} 个商品排序`,
    before,
    after: goodsOrderAuditSnapshotForData(data),
    detail: {
      moduleId: text(payload.moduleId || "goodsMaintain"),
      goodsCount: (data.goods || []).length,
      categoryCount: (data.goodsCategories || []).length
    }
  });
  return { goodsCount: (data.goods || []).length, categoryCount: (data.goodsCategories || []).length };
}

function customerCommissionSettlementRecords(customer = {}) {
  return (Array.isArray(customer.commissionSettlements) ? customer.commissionSettlements : [])
    .map((record) => ({
      period: text(record.period || record.settlementPeriod).trim(),
      settledAt: text(record.settledAt || record.time || customer.commissionSettledAt).trim(),
      amount: roundMoney(record.amount || record.commission || record.commissionSettlementAmount),
      baseAmount: roundMoney(record.baseAmount || record.commissionBase || record.settlementBase),
      paidAmount: roundMoney(record.paidAmount || record.receivedAmount),
      returnsAmount: roundMoney(record.returnsAmount),
      method: text(record.method || record.type || record.commissionSettlementMethod || customer.commissionSettlementMethod || "佣金结算").trim(),
      creditsAccount: typeof record.creditsAccount === "boolean"
        ? record.creditsAccount
        : typeof record.creditedToAccount === "boolean"
          ? record.creditedToAccount
          : record.targetType
            ? record.targetType === "account"
            : undefined
    }))
    .filter((record) => /^\d{4}-\d{2}$/.test(record.period));
}

function allocateCustomerCommissionRecovery(data, customerName, appliedAmount) {
  let remaining = Math.max(0, roundMoney(appliedAmount));
  if (!remaining) return [];
  const allocations = [];
  const deletedOrders = (data.orders || [])
    .filter((order) => order.deletedAt && sameName(order.customer, customerName) && number(order.customerCommissionRecovery) < 0)
    .sort((left, right) => text(left.deletedAt).localeCompare(text(right.deletedAt)) || number(left.id) - number(right.id));
  for (const order of deletedOrders) {
    if (remaining <= 0) break;
    const original = Math.abs(Math.min(0, roundMoney(order.customerCommissionRecovery)));
    const alreadyApplied = Math.max(0, roundMoney(order.customerCommissionRecoveryApplied));
    const outstanding = Math.abs(Math.min(0, roundMoney(order.customerCommissionRecoveryOutstanding ?? -(original - alreadyApplied))));
    if (!outstanding) continue;
    const applied = Math.min(outstanding, remaining);
    order.customerCommissionRecoveryApplied = roundMoney(alreadyApplied + applied);
    order.customerCommissionRecoveryOutstanding = -roundMoney(outstanding - applied);
    remaining = roundMoney(remaining - applied);
    allocations.push({ orderNo: order.orderNo, amount: applied });
  }
  return allocations;
}

function applyDesktopCommissionSettleMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const period = text(payload.period).trim();
  if (!/^\d{4}-\d{2}$/.test(period)) throw userError("佣金结算周期无效。", 400);
  const targetType = text(payload.targetType).trim() === "account" ? "account" : "offline";
  const grossAmount = roundMoney(boundedNumber(payload.amount, 0, Number.POSITIVE_INFINITY, 0));
  if (grossAmount <= 0) throw userError("佣金结算金额必须大于 0。", 400);
  const customers = data.customers || (data.customers = []);
  const target = customers.find((customer) => number(customer.id) === number(payload.customerId))
    || customerByName(data, payload.customerName);
  if (!target) throw userError("客户不存在。", 404);
  if (customerCommissionSettlementRecords(target).some((record) => record.period === period)) {
    throw userError("该佣金周期已经结算。", 409);
  }
  const method = targetType === "account" ? "充值到佣金账户" : "线下支付给客户";
  const before = clone(target);
  const settledAt = formatDateTime(payload.settledAt || nowDateTime());
  const recoveryBefore = Math.min(0, roundMoney(target.commissionRecoveryBalance));
  const recoveryApplied = Math.min(grossAmount, Math.abs(recoveryBefore));
  const amount = roundMoney(grossAmount - recoveryApplied);
  target.commissionRecoveryBalance = roundMoney(recoveryBefore + recoveryApplied);
  const recoveryAllocations = allocateCustomerCommissionRecovery(data, target.name, recoveryApplied);
  if (targetType === "account") {
    target.commissionBalance = roundMoney(number(target.commissionBalance) + amount);
  }
  target.commissionSettlements = customerCommissionSettlementRecords(target).filter((record) => record.period !== period);
  target.commissionSettlements.push({
    period,
    settledAt,
    amount,
    grossAmount,
    recoveryApplied,
    recoveryAllocations,
    baseAmount: roundMoney(payload.baseAmount),
    paidAmount: roundMoney(payload.paidAmount),
    returnsAmount: roundMoney(payload.returnsAmount),
    method,
    creditsAccount: targetType === "account"
  });
  target.commissionSettlements.sort((left, right) => text(left.period).localeCompare(text(right.period)) || text(left.settledAt).localeCompare(text(right.settledAt)));
  target.commissionSettledAt = settledAt;
  target.commissionSettlementPeriod = period;
  target.commissionSettlementMethod = method;
  target.commissionSettlementAmount = amount;
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "佣金结算",
    entityType: "customers",
    entityId: number(target.id),
    entityNo: target.name,
    targetName: target.name,
    summary: `${target.name || ""} ${period} ${amount}`.trim(),
    before,
    after: clone(target),
    detail: {
      moduleId: text(payload.moduleId || "commissionStats"),
      period,
      targetType,
      amount,
      grossAmount,
      recoveryApplied,
      recoveryAllocations,
      recoveryBalanceAfter: target.commissionRecoveryBalance,
      creditsAccount: targetType === "account"
    }
  });
  return { row: clone(target), customerId: target.id, customerName: target.name, amount, grossAmount, recoveryApplied, recoveryAllocations, period, targetType };
}

function applyDesktopRateSettingMutation(data, payload = {}) {
  applyMobileDefaults(data);
  data.settings ||= {};
  const key = text(payload.key).trim();
  const rateMeta = {
    customerCommissionRate: {
      label: "佣金比例",
      action: "佣金比例设置",
      fallback: DEFAULT_CUSTOMER_COMMISSION_RATE
    },
    salesCommissionRate: {
      label: "销售提成比例",
      action: "销售提成比例设置",
      fallback: DEFAULT_SALES_COMMISSION_RATE
    }
  }[key];
  if (!rateMeta) throw userError("不支持的费率设置。", 400);
  const previousRate = boundedNumber(data.settings[key], 0, 1, rateMeta.fallback);
  const nextRate = boundedNumber(payload.value, 0, 1, previousRate);
  data.settings[key] = nextRate;
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: rateMeta.action,
    entityType: "settings",
    entityId: 0,
    entityNo: key,
    targetName: rateMeta.label,
    summary: `${rateMeta.label} ${previousRate} -> ${nextRate}`,
    before: { [key]: previousRate },
    after: { [key]: nextRate },
    detail: {
      moduleId: text(payload.moduleId || "commissionStats"),
      key,
      beforeRate: previousRate,
      afterRate: nextRate
    }
  });
  return { key, previousRate, nextRate };
}

function applyDesktopConfigCacheSyncMutation(data, payload = {}) {
  applyMobileDefaults(data);
  data.settings ||= {};
  const configs = data.configs || [];
  const syncedAt = formatDateTime(payload.syncedAt || nowDateTime());
  const cache = Object.fromEntries(configs.map((item) => [text(item.code), item.value]));
  data.settings.configCache = cache;
  data.settings.configCacheSyncedAt = syncedAt;
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "配置缓存同步",
    entityType: "configs",
    entityId: 0,
    entityNo: "config_cache",
    targetName: "配置缓存",
    summary: `同步 ${configs.length} 项配置`,
    after: { syncedAt, count: configs.length, codes: configs.map((item) => item.code) },
    detail: {
      moduleId: text(payload.moduleId || "configManage"),
      count: configs.length
    }
  });
  return { count: configs.length, syncedAt };
}

function applyDesktopColumnVisibilityMutation(data, payload = {}) {
  applyMobileDefaults(data);
  data.settings ||= {};
  data.settings.columnVisibility ||= {};
  const moduleId = text(payload.moduleId).trim();
  if (!moduleId) throw userError("缺少模块编号。", 400);
  const columns = Array.isArray(payload.columns)
    ? payload.columns.map((item) => text(item).trim()).filter(Boolean)
    : [];
  if (!columns.includes("id")) columns.unshift("id");
  const before = clone(data.settings.columnVisibility[moduleId] || []);
  data.settings.columnVisibility[moduleId] = [...new Set(columns)];
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "列表列显示设置",
    entityType: "settings",
    entityId: 0,
    entityNo: `columnVisibility:${moduleId}`,
    targetName: moduleId,
    summary: `${moduleId} 显示 ${data.settings.columnVisibility[moduleId].length} 列`,
    before,
    after: clone(data.settings.columnVisibility[moduleId]),
    detail: {
      moduleId,
      columns: clone(data.settings.columnVisibility[moduleId])
    }
  });
  return { moduleId, columns: clone(data.settings.columnVisibility[moduleId]) };
}

function userRoleExists(data, roleName) {
  const role = text(roleName).trim();
  if (!role) return false;
  return (data.roles || []).some((item) => text(item.name).trim() === role || text(item.code).trim() === role);
}

function roleByReference(data, value) {
  const roleId = number(value);
  if (roleId) {
    const byId = (data.roles || []).find((item) => number(item.id) === roleId);
    if (byId) return byId;
  }
  const reference = text(value).trim();
  return (data.roles || []).find((item) => text(item.name).trim() === reference || text(item.code).trim() === reference) || null;
}

function hasUsableLoginUser(data, users = data.users || []) {
  return (users || []).some((user) => {
    const username = text(user.username).trim();
    const role = text(user.role).trim();
    return username && !userStatusDisabled(user.status) && userRoleExists(data, role);
  });
}

function normalizeDesktopUserPassword(previousUser = {}, payload = {}) {
  const rawPassword = text(payload.password).trim();
  if (rawPassword) return rawPassword.startsWith(`${PASSWORD_PREFIX}:`) ? rawPassword : hashPassword(rawPassword);
  const suppliedHash = text(payload.passwordHash).trim();
  if (suppliedHash) return suppliedHash.startsWith(`${PASSWORD_PREFIX}:`) ? suppliedHash : hashPassword(suppliedHash);
  const previousPassword = text(previousUser.password).trim();
  if (previousPassword) return previousPassword.startsWith(`${PASSWORD_PREFIX}:`) ? previousPassword : hashPassword(previousPassword);
  return "";
}

function randomTemporaryPassword() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(12);
  return Array.from(bytes, (value) => alphabet[value % alphabet.length]).join("");
}

function payloadCurrentUserMatches(payload = {}, user = {}) {
  const current = payload.currentUser || {};
  return (current.id && number(current.id) === number(user.id))
    || (text(current.username).trim() && text(current.username).trim() === text(user.username).trim());
}

function trustedDesktopMutationAccess(payload = {}) {
  const value = payload.actorAccess;
  if (!value || typeof value !== "object") return { present: false, admin: false, permissions: new Set() };
  return {
    present: true,
    admin: value.admin === true,
    permissions: new Set(normalizePermissionList(value.permissions)),
    dataScope: text(value.dataScope).trim(),
    dataPolicy: text(value.dataPolicy).trim(),
    salesReps: new Set((Array.isArray(value.salesReps) ? value.salesReps : []).map(normalizeName).filter(Boolean)),
    financeAccounts: new Set((Array.isArray(value.financeAccounts) ? value.financeAccounts : []).map(number).filter((id) => id > 0))
  };
}

function normalizedDesktopRoleScope(value) {
  const scope = text(value).trim().toLowerCase();
  if (["all", "全部", "全部数据"].includes(scope)) return "all";
  if (["selected", "team", "本组", "团队", "指定销售代表", "self", "本人", "仅本人", "个人"].includes(scope)) return "selected";
  return "none";
}

function assertRoleGrantWithinActorAccess(role = {}, payload = {}) {
  const access = trustedDesktopMutationAccess(payload);
  if (!access.present || access.admin) return;
  const unauthorizedPermission = normalizePermissionList(role.permissions).find((permission) => !access.permissions.has(permission));
  if (unauthorizedPermission) throw authorizationDenied("不能授予当前操作者自身不具备的权限。");

  const actorScope = access.dataScope || "none";
  const targetScope = normalizedDesktopRoleScope(role.scope);
  if ((actorScope === "none" && targetScope !== "none") || (actorScope === "selected" && targetScope === "all")) {
    throw authorizationDenied("不能把角色的数据范围扩大到当前操作者可访问范围之外。");
  }
  if (actorScope === "selected" && (role.dataScopeSalesReps || []).some((name) => !access.salesReps.has(normalizeName(name)))) {
    throw authorizationDenied("角色包含当前操作者无权访问的销售代表。");
  }
  if ((role.dataScopeFinanceAccounts || []).some((id) => !access.financeAccounts.has(number(id)))) {
    throw authorizationDenied("角色包含当前操作者无权访问的资金账户。");
  }
  const policyRank = { summary: 0, masked: 1, detail: 2 };
  if ((policyRank[text(role.aiDataPolicy).trim()] ?? 0) > (policyRank[access.dataPolicy] ?? 0)) {
    throw authorizationDenied("不能把角色的 AI 数据明细级别提高到当前操作者自身级别以上。");
  }
}

function protectedAdminUser(data = {}, user = {}) {
  return number(user.roleId) > 0 && number(user.roleId) === number(data.settings?.systemAdminRoleId);
}

function assertProtectedAdminMutationAllowed(data = {}, payload = {}, targetUser = null, targetRole = null) {
  const access = trustedDesktopMutationAccess(payload);
  if (!access.present || access.admin) return;
  if ((targetUser && protectedAdminUser(data, targetUser)) || (targetRole && roleIsSystemAdmin(data, targetRole))) {
    throw authorizationDenied("只有系统管理员可以管理受保护的管理员账号和角色。");
  }
}

function applyDesktopUserSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.users || (data.users = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previousUser = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previousUser) throw userError("用户不存在。", 404);

  const record = {
    ...(previousUser || {}),
    nickname: text(payload.nickname).trim(),
    username: text(payload.username).trim(),
    phone: text(payload.phone).trim(),
    role: text(payload.role).trim(),
    roleId: number(payload.roleId || previousUser?.roleId),
    status: text(payload.status || previousUser?.status || "启用"),
    remark: text(payload.remark)
  };
  if (!record.nickname) throw userError("请输入用户昵称。", 400);
  if (!record.username) throw userError("请输入用户名。", 400);
  const selectedRole = roleByReference(data, record.roleId || record.role);
  if (!selectedRole) throw userError("用户角色不存在。", 404);
  assertProtectedAdminMutationAllowed(data, payload, previousUser, selectedRole);
  if (!previousUser || number(previousUser.roleId) !== number(selectedRole.id)) assertRoleGrantWithinActorAccess(selectedRole, payload);
  record.roleId = number(selectedRole.id);
  record.role = text(selectedRole.name || selectedRole.code);
  record.password = normalizeDesktopUserPassword(previousUser || {}, payload);
  if (!previousUser && !record.password) throw userError("请输入密码。", 400);
  if (!record.password) throw userError("请输入密码。", 400);
  if (text(payload.password).trim()) record.mustChangePassword = false;

  const duplicated = list.some((item) => number(item.id) !== number(previousUser?.id) && normalizeName(item.username) === normalizeName(record.username));
  if (duplicated) throw userError(`用户名「${record.username}」已存在。`, 409);
  if (previousUser && payloadCurrentUserMatches(payload, previousUser) && userStatusDisabled(record.status)) {
    throw userError("当前登录用户不能被禁用。", 409);
  }
  if (previousUser && payloadCurrentUserMatches(payload, previousUser) && text(record.role).trim() !== text(previousUser.role).trim()) {
    throw userError("当前登录用户不能修改自己的角色。", 409);
  }
  const systemAdminRoleId = number(data.settings?.systemAdminRoleId);
  const activeSystemAdmins = list.filter((user) => number(user.roleId) === systemAdminRoleId && !userStatusDisabled(user.status));
  if (previousUser && number(previousUser.roleId) === systemAdminRoleId && activeSystemAdmins.length <= 1
      && (userStatusDisabled(record.status) || number(record.roleId) !== systemAdminRoleId)) {
    throw userError("系统必须保留至少一个可登录的管理员。", 409);
  }

  const before = previousUser ? clone(previousUser) : null;
  if (previousUser) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "users", list);
    record.createdAt = nowDateTime();
    list.unshift(record);
  }
  if (!hasUsableLoginUser(data, list)) {
    if (previousUser) list[previousIndex] = previousUser;
    else list.shift();
    throw userError("系统至少需要保留一个可登录用户。", 409);
  }
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previousUser ? "用户编辑" : "用户新增",
    entityType: "users",
    entityId: number(record.id),
    entityNo: record.username,
    targetName: record.username,
    summary: `${record.username || ""} ${record.role || ""}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "userManage")
    }
  });
  return { row: clone(record), id: record.id, username: record.username };
}

function applyDesktopUserResetPasswordMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const id = number(payload.id);
  const username = text(payload.username).trim();
  const user = (data.users || []).find((item) => (id && number(item.id) === id) || (username && text(item.username).trim() === username));
  if (!user) throw userError("用户不存在。", 404);
  assertProtectedAdminMutationAllowed(data, payload, user, null);
  const before = clone(user);
  const temporaryPassword = randomTemporaryPassword();
  user.password = hashPassword(temporaryPassword);
  user.mustChangePassword = true;
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "用户重置密码",
    entityType: "users",
    entityId: number(user.id),
    entityNo: user.username,
    targetName: user.username,
    summary: `用户 ${user.username} 密码已重置为随机临时密码`,
    before,
    after: clone(user),
    detail: {
      moduleId: text(payload.moduleId || "userManage"),
      temporaryPasswordIssued: true
    }
  });
  return { id: user.id, username: user.username, temporaryPassword };
}

function applyDesktopUserChangePasswordMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const currentUser = payload.currentUser || {};
  const actorId = number(payload.actorId || currentUser.id);
  const actorUsername = text(payload.actorUsername || payload.actor || currentUser.username).trim();
  const user = (data.users || []).find((item) => (actorId && number(item.id) === actorId)
    || (actorUsername && text(item.username).trim() === actorUsername));
  if (!user) throw userError("当前登录用户不存在。", 404);
  if ((number(payload.id) && number(payload.id) !== number(user.id))
      || (text(payload.username).trim() && text(payload.username).trim() !== text(user.username).trim())) {
    throw userError("只能修改当前登录账号的密码。", 403);
  }
  const newPassword = text(payload.newPassword);
  if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    throw userError("新密码至少 8 位，并同时包含字母和数字。", 400);
  }
  if (verifyPassword(newPassword, user.password)) throw userError("新密码不能与当前密码相同。", 409);
  if (!user.mustChangePassword && !verifyPassword(text(payload.currentPassword), user.password)) {
    throw userError("当前密码不正确。", 401);
  }
  const before = clone(user);
  user.password = hashPassword(newPassword);
  user.mustChangePassword = false;
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "用户修改密码",
    entityType: "users",
    entityId: number(user.id),
    entityNo: user.username,
    targetName: user.username,
    summary: `用户 ${user.username} 已修改登录密码`,
    before: { id: before.id, username: before.username, mustChangePassword: Boolean(before.mustChangePassword) },
    after: { id: user.id, username: user.username, mustChangePassword: false },
    detail: { moduleId: "accountSecurity", forcedChange: Boolean(before.mustChangePassword) }
  });
  return { id: user.id, username: user.username, passwordChanged: true, mustChangePassword: false };
}

function applyDesktopUserDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.users || (data.users = []);
  const id = number(payload.id);
  const username = text(payload.username).trim();
  const index = list.findIndex((item) => (id && number(item.id) === id) || (username && text(item.username).trim() === username));
  if (index < 0) throw userError("用户不存在。", 404);
  const user = list[index];
  assertProtectedAdminMutationAllowed(data, payload, user, null);
  if (payloadCurrentUserMatches(payload, user)) throw userError("当前登录用户不能删除自己。", 409);
  if (number(user.roleId) === number(data.settings?.systemAdminRoleId)
      && list.filter((item) => number(item.roleId) === number(data.settings?.systemAdminRoleId) && !userStatusDisabled(item.status)).length <= 1) {
    throw userError("系统必须保留至少一个可登录的管理员。", 409);
  }
  if (list.length <= 1) throw userError("系统至少需要保留一个用户。", 409);
  const before = clone(user);
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "用户删除",
    entityType: "users",
    entityId: number(before.id),
    entityNo: before.username,
    targetName: before.username,
    summary: text(payload.summary || before.username || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "userManage"),
      batch: false,
      deletedCount: 1
    }
  });
  return { deleted: true, id: before.id, username: before.username, deletedCount: 1 };
}

function roleIsSystemAdmin(data = {}, role = {}) {
  return number(role.id) > 0 && number(role.id) === number(data.settings?.systemAdminRoleId);
}

function normalizePermissionList(value = []) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((item) => text(item).trim())
    .filter(Boolean))];
}

function applyDesktopRoleSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.roles || (data.roles = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previousRole = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previousRole) throw userError("角色不存在。", 404);

  const name = text(payload.name).trim();
  const code = text(payload.code).trim();
  if (!name || !code) throw userError("请输入角色名称和角色编码。", 400);
  const isSystemAdminRole = roleIsSystemAdmin(data, previousRole || { id, name, code });
  assertProtectedAdminMutationAllowed(data, payload, null, previousRole || (isSystemAdminRole ? { id } : null));
  if (previousRole && roleIsSystemAdmin(data, previousRole) && (name !== text(previousRole.name).trim() || code !== text(previousRole.code).trim())) {
    throw userError("管理员角色的名称或编码不能修改。", 409);
  }
  const duplicatedName = list.some((item) => number(item.id) !== number(previousRole?.id) && normalizeName(item.name) === normalizeName(name));
  if (duplicatedName) throw userError(`角色名称「${name}」已存在。`, 409);
  const duplicatedCode = list.some((item) => number(item.id) !== number(previousRole?.id) && normalizeName(item.code) === normalizeName(code));
  if (duplicatedCode) throw userError(`角色编码「${code}」已存在。`, 409);

  const allPermissions = normalizePermissionList(payload.allPermissions);
  const permissions = isSystemAdminRole
    ? (allPermissions.length ? allPermissions : normalizePermissionList(previousRole?.permissions))
    : normalizePermissionList(payload.permissions);
  const currentUserRoleId = number(payload.currentUser?.roleId);
  const currentUserUsesRole = previousRole && payload.currentUser && (
    (currentUserRoleId > 0 && currentUserRoleId === number(previousRole.id))
    || (!currentUserRoleId && (text(payload.currentUser.role).trim() === text(previousRole.name).trim() || text(payload.currentUser.role).trim() === text(previousRole.code).trim()))
  );
  if (currentUserUsesRole && !permissions.includes("roleManage")) {
    throw userError("当前登录用户所属角色必须保留角色管理权限。", 409);
  }

  const explicitSalesRepScope = Array.isArray(payload.dataScopeSalesReps)
    ? [...new Set(payload.dataScopeSalesReps.map((value) => text(value).trim()).filter(Boolean))]
    : null;
  const record = {
    ...(previousRole || {}),
    name,
    code,
    remark: text(payload.remark),
    scope: text(payload.scope),
    aiDataPolicy: ["summary", "masked", "detail"].includes(text(payload.aiDataPolicy)) ? text(payload.aiDataPolicy) : "summary",
    dataScopeFinanceAccounts: [...new Set((Array.isArray(payload.dataScopeFinanceAccounts) ? payload.dataScopeFinanceAccounts : [])
      .map((value) => number(value))
      .filter((value) => Number.isSafeInteger(value) && value > 0))],
    permissions
  };
  if (isSystemAdminRole || explicitSalesRepScope === null) delete record.dataScopeSalesReps;
  else record.dataScopeSalesReps = explicitSalesRepScope;
  assertRoleGrantWithinActorAccess(record, payload);
  const knownSalesReps = new Set((data.salesReps || []).map((salesRep) => normalizeName(salesRep.name)).filter(Boolean));
  if ((record.dataScopeSalesReps || []).some((salesRep) => !knownSalesReps.has(normalizeName(salesRep)))) {
    throw userError("AI指定销售代表范围中包含不存在的销售代表。", 400);
  }
  const before = previousRole ? clone(previousRole) : null;
  let reassignedUserCount = 0;
  if (previousRole) {
    list[previousIndex] = record;
    if (text(previousRole.name).trim() !== record.name || text(previousRole.code).trim() !== record.code) {
      for (const user of data.users || []) {
        if (text(user.role).trim() === text(previousRole.name).trim() || text(user.role).trim() === text(previousRole.code).trim()) {
          user.role = record.name;
          reassignedUserCount += 1;
        }
      }
    }
  } else {
    record.id = nextEntityId(data, "roles", list);
    list.unshift(record);
  }

  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previousRole ? "角色编辑" : "角色新增",
    entityType: "roles",
    entityId: number(record.id),
    entityNo: record.code,
    targetName: record.name,
    summary: `${record.name || ""} ${record.code || ""}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "roleManage"),
      permissionCount: record.permissions.length,
      reassignedUserCount
    }
  });
  return { row: clone(record), id: record.id, reassignedUserCount };
}

function applyDesktopRoleDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.roles || (data.roles = []);
  const id = number(payload.id);
  const code = text(payload.code).trim();
  const name = text(payload.name).trim();
  const index = list.findIndex((item) => (id && number(item.id) === id) || (code && text(item.code).trim() === code) || (name && text(item.name).trim() === name));
  if (index < 0) throw userError("角色不存在。", 404);
  const role = list[index];
  assertProtectedAdminMutationAllowed(data, payload, null, role);
  if (roleIsSystemAdmin(data, role)) throw userError("管理员角色不能删除。", 409);
  const usedBy = (data.users || []).filter((user) => number(user.roleId) === number(role.id) || text(user.role).trim() === text(role.name).trim() || text(user.role).trim() === text(role.code).trim());
  if (usedBy.length) throw userError(`角色「${role.name || role.code}」已有 ${usedBy.length} 个用户使用，不能删除。`, 409);
  const before = clone(role);
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "角色删除",
    entityType: "roles",
    entityId: number(before.id),
    entityNo: before.code,
    targetName: before.name,
    summary: text(payload.summary || before.name || before.code || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "roleManage"),
      batch: false,
      deletedCount: 1
    }
  });
  return { deleted: true, id: before.id, name: before.name, code: before.code, deletedCount: 1 };
}

function systemConfigDefinition(code) {
  const value = text(code).trim();
  return SYSTEM_CONFIG_DEFINITIONS.find((item) => item.code === value) || null;
}

function normalizeCompanyPhoneValue(value) {
  return text(value).split(/\r?\n|[,;，；]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function normalizeClockTimeZones(value) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
    throw userError("时区配置无效。", 400);
    }
  }
  if (!Array.isArray(parsed)) throw userError("时区配置无效。", 400);
  const zones = [];
  for (const item of parsed) {
    const label = text(item?.label).trim();
    const timeZone = text(item?.timeZone).trim();
    if (!label || !timeZone) continue;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    } catch {
      throw userError(`无效时区：${timeZone}`, 400);
    }
    zones.push({ label, timeZone });
    if (zones.length >= 2) break;
  }
  return JSON.stringify(zones.length ? zones : DEFAULT_ISLAND_CLOCK_TIMEZONES);
}

function normalizeConfigValue(record = {}) {
  const code = text(record.code).trim();
  if (code === COMPANY_NAME_CONFIG_CODE) record.value = text(record.value).trim();
  if (code === COMPANY_PHONE_CONFIG_CODE) record.value = normalizeCompanyPhoneValue(record.value);
  if (code === ISLAND_CLOCK_TIMEZONES_CONFIG_CODE) record.value = normalizeClockTimeZones(record.value);
  if (code === CURRENCY_CODE_CONFIG_CODE) record.value = currencyDescriptor(record.value).code;
  if (code === CURRENCY_SYMBOL_CONFIG_CODE) record.value = currencyDescriptor(record.value).symbol;
  return record;
}

function applyDesktopSystemRecordSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const entity = text(payload.entity).trim();
  if (!["configs", "dictionaries", "devices"].includes(entity)) throw userError("不支持的系统记录类型。", 400);
  const list = data[entity] || (data[entity] = []);
  const id = number(payload.id);
  const previousIndex = id ? list.findIndex((item) => number(item.id) === id) : -1;
  const previous = previousIndex >= 0 ? list[previousIndex] : null;
  if (id && !previous) throw userError("系统记录不存在。", 404);

  let record;
  if (entity === "configs") {
    const definition = systemConfigDefinition(previous?.code || payload.code);
    record = {
      ...(previous || {}),
      name: text(payload.name).trim(),
      code: text(payload.code).trim(),
      value: text(payload.value),
      type: text(payload.type).trim() || "text",
      remark: text(payload.remark)
    };
    if (definition) {
      record.name = definition.name;
      record.code = definition.code;
      record.type = definition.type;
      record.remark = definition.remark;
      record.isSystem = true;
    }
  if (!record.name || !record.code) throw userError("请输入配置名称和配置编码。", 400);
    const duplicated = list.some((item) => number(item.id) !== number(previous?.id) && text(item.code).trim() === record.code);
  if (duplicated) throw userError(`配置编码「${record.code}」已存在。`, 409);
    normalizeConfigValue(record);
  } else if (entity === "dictionaries") {
    record = {
      ...(previous || {}),
      name: text(payload.name).trim(),
      code: text(payload.code).trim(),
      priority: boundedNumber(payload.priority ?? previous?.priority, 0, Number.POSITIVE_INFINITY, 0),
      remark: text(payload.remark),
      items: Array.isArray(previous?.items) ? previous.items : []
    };
  if (!record.name || !record.code) throw userError("请输入颜色名称和颜色编码。", 400);
    const duplicated = list.some((item) => number(item.id) !== number(previous?.id) && text(item.code).trim() === record.code);
  if (duplicated) throw userError(`颜色编码「${record.code}」已存在。`, 409);
  } else {
    record = {
      ...(previous || {}),
      deviceId: text(payload.deviceId).trim(),
      name: text(payload.name).trim()
    };
  if (!record.deviceId || !record.name) throw userError("请输入设备 ID 和设备名称。", 400);
    const duplicated = list.some((item) => number(item.id) !== number(previous?.id) && text(item.deviceId).trim() === record.deviceId);
  if (duplicated) throw userError(`设备 ID「${record.deviceId}」已存在。`, 409);
  }

  const before = previous ? clone(previous) : null;
  const currencyCodeChanged = entity === "configs"
    && record.code === CURRENCY_CODE_CONFIG_CODE
    && previous
    && currencyDescriptor(previous.value).code !== currencyDescriptor(record.value).code;
  if (currencyCodeChanged && (data.settings.businessCurrencyLocked === true
      || (data.orders || []).length || (data.returns || []).length || (data.sampleRecords || []).length
      || (data.inventoryMoves || []).some(row => !['草稿', 'draft', '未提交'].includes(text(row.status))))) {
    throw Object.assign(userError('账本已有正式业务，经营币种已锁定，不能修改。', 409), { code: 'BUSINESS_CURRENCY_LOCKED' });
  }
  if (previous) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, entity, list);
    if (entity === "configs") record.createdAt = nowDateTime();
    list.unshift(record);
  }
  if (entity === "configs") {
    if (currencyCodeChanged) {
      data.settings.currencyHistoryPreserved = true;
      data.settings.currencyChangedAt = nowDateTime();
    }
    synchronizeCurrencyConfigs(data);
    setActiveCurrency(currencyFromConfig(data));
  }
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: ({ configs: "配置保存", dictionaries: "颜色配置保存", devices: "设备保存" })[entity],
    entityType: entity,
    entityId: number(record.id),
    entityNo: record.code || record.deviceId || record.name,
    targetName: record.name || record.deviceId || record.code,
    summary: text(payload.summary || record.name || record.code || record.deviceId),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || entity)
    }
  });
  return { row: clone(record), id: record.id, entity };
}

function applyDesktopSystemRecordDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const entity = text(payload.entity).trim();
  if (!["configs", "dictionaries", "devices"].includes(entity)) throw userError("不支持的系统记录类型。", 400);
  const list = data[entity] || (data[entity] = []);
  const id = number(payload.id);
  const index = list.findIndex((item) => number(item.id) === id);
  if (index < 0) throw userError("系统记录不存在。", 404);
  const record = list[index];
  if (entity === "configs" && systemConfigDefinition(record.code)) throw userError("系统内置配置不能删除。", 409);
  if (entity === "dictionaries" && (text(record.code).trim() === "wig_color" || text(record.name).trim() === "假发颜色")) {
    throw userError("颜色管理配置不能删除。", 409);
  }
  const before = clone(record);
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: ({ configs: "配置删除", dictionaries: "颜色配置删除", devices: "设备删除" })[entity],
    entityType: entity,
    entityId: number(before.id),
    entityNo: before.code || before.deviceId || before.name,
    targetName: before.name || before.deviceId || before.code,
    summary: text(payload.summary || before.name || before.code || before.deviceId || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || entity),
      batch: false,
      deletedCount: 1
    }
  });
  return { deleted: true, entity, id: before.id, deletedCount: 1 };
}

function dictionaryItemsForData(dict = {}) {
  return [...(dict.items || [])].sort((left, right) => {
    return number(left.priority) - number(right.priority)
      || number(left.id) - number(right.id)
      || text(left.name || left.code).localeCompare(text(right.name || right.code));
  });
}

function renumberDictionaryItemsForData(dict = {}) {
  dict.items = dictionaryItemsForData(dict).map((item, index) => ({ ...item, priority: index + 1 }));
}

function dictionaryIsColorDict(dict = {}) {
  return text(dict.code).trim() === "wig_color" || text(dict.name).trim() === "假发颜色";
}

function dictionaryItemValueSet(item = {}) {
  return new Set([item.name, item.code].map((value) => text(value).trim()).filter(Boolean));
}

function dictionaryItemDisplayValue(item = {}) {
  return text(item.name || item.code || item.id).trim();
}

function dictionaryItemUsage(data, dict = {}, item = {}) {
  if (!dictionaryIsColorDict(dict)) return [];
  const values = dictionaryItemValueSet(item);
  if (!values.size) return [];
  return (data.goods || []).filter((goods) => values.has(text(goods.color).trim()));
}

function assertDictionaryItemMutationAllowed(data, dict = {}, item = {}, nextRecord = null, actionLabel = "update") {
  const usedGoods = dictionaryItemUsage(data, dict, item);
  if (!usedGoods.length) return;
  if (!nextRecord) throw userError(`颜色「${dictionaryItemDisplayValue(item)}」已有 ${usedGoods.length} 个商品使用，不能${actionLabel}。`, 409);
  if (dictionaryItemDisplayValue(nextRecord) !== dictionaryItemDisplayValue(item)) {
    throw userError(`颜色「${dictionaryItemDisplayValue(item)}」已有 ${usedGoods.length} 个商品使用，不能改名。`, 409);
  }
}

function applyDesktopDictionaryItemSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const dictId = number(payload.dictId);
  const dict = (data.dictionaries || []).find((item) => number(item.id) === dictId);
  if (!dict) throw userError("颜色管理配置不存在。", 404);
  dict.items ||= [];
  const itemId = number(payload.itemId || payload.id);
  const previousIndex = itemId ? dict.items.findIndex((item) => number(item.id) === itemId) : -1;
  const previous = previousIndex >= 0 ? dict.items[previousIndex] : null;
  if (itemId && !previous) throw userError("颜色不存在。", 404);
  const name = text(payload.name).trim();
  const code = text(payload.code || payload.name).trim();
  if (!name) throw userError("请输入颜色名称。", 400);
  const duplicated = (dict.items || []).some((entry) => {
    if (previous && number(entry.id) === number(previous.id)) return false;
    return normalizeName(entry.name) === normalizeName(name) || normalizeName(entry.code) === normalizeName(code);
  });
  if (duplicated) throw userError("颜色已存在。", 409);
  const record = {
    ...(previous || {}),
    name,
    code,
    priority: boundedNumber(payload.priority ?? previous?.priority, 1, Number.POSITIVE_INFINITY, dictionaryItemsForData(dict).length + 1),
    remark: text(payload.remark)
  };
  if (previous) assertDictionaryItemMutationAllowed(data, dict, previous, record, "updated");
  const before = previous ? clone(previous) : null;
  if (previous) dict.items[previousIndex] = record;
  else {
    record.id = nextId(dict.items);
    dict.items.push(record);
  }
  renumberDictionaryItemsForData(dict);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: previous ? "颜色编辑" : "颜色新增",
    entityType: "dictionaries",
    entityId: number(dict.id),
    entityNo: dict.code,
    targetName: dict.name,
    summary: `${dict.name || dict.code || ""} / ${record.name || record.code || record.id || ""}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "dictManage"),
      dictId: dict.id,
      itemId: record.id
    }
  });
  return { row: clone(record), dictId: dict.id, itemId: record.id };
}

function applyDesktopDictionaryItemDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const dictId = number(payload.dictId);
  const itemId = number(payload.itemId || payload.id);
  const dict = (data.dictionaries || []).find((item) => number(item.id) === dictId);
  if (!dict) throw userError("颜色管理配置不存在。", 404);
  const index = (dict.items || []).findIndex((item) => number(item.id) === itemId);
  if (index < 0) throw userError("颜色不存在。", 404);
  const item = dict.items[index];
  assertDictionaryItemMutationAllowed(data, dict, item, null, "deleted");
  const before = clone(item);
  dict.items.splice(index, 1);
  renumberDictionaryItemsForData(dict);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "颜色删除",
    entityType: "dictionaries",
    entityId: number(dict.id),
    entityNo: dict.code,
    targetName: dict.name,
    summary: `${dict.name || dict.code || ""} / ${item.name || item.code || item.id || ""}`.trim(),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "dictManage"),
      dictId: dict.id,
      itemId: item.id
    }
  });
  return { deleted: true, dictId: dict.id, itemId: before.id };
}

function applyDesktopDictionaryItemMoveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const dictId = number(payload.dictId);
  const itemId = number(payload.itemId || payload.id);
  const delta = number(payload.delta);
  const dict = (data.dictionaries || []).find((item) => number(item.id) === dictId);
  if (!dict) throw userError("颜色管理配置不存在。", 404);
  const items = dictionaryItemsForData(dict);
  const index = items.findIndex((item) => number(item.id) === itemId);
  const target = items[index + (delta < 0 ? -1 : 1)];
  if (index < 0 || !target) throw userError("该颜色已经不能继续向这个方向移动。", 409);
  const before = dictionaryItemsForData(dict).map((entry) => ({ id: entry.id, name: entry.name, code: entry.code, priority: entry.priority }));
  [items[index], items[index + (delta < 0 ? -1 : 1)]] = [items[index + (delta < 0 ? -1 : 1)], items[index]];
  dict.items = items.map((entry, orderIndex) => ({ ...entry, priority: orderIndex + 1 }));
  const after = dictionaryItemsForData(dict).map((entry) => ({ id: entry.id, name: entry.name, code: entry.code, priority: entry.priority }));
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "颜色排序",
    entityType: "dictionaries",
    entityId: number(dict.id),
    entityNo: dict.code,
    targetName: dict.name,
    summary: `${dict.name || dict.code || ""} / ${items[index + (delta < 0 ? -1 : 1)]?.name || itemId || ""} ${delta < 0 ? "up" : "down"}`.trim(),
    before,
    after,
    detail: {
      moduleId: text(payload.moduleId || "dictManage"),
      dictId: dict.id,
      itemId,
      direction: delta < 0 ? "up" : "down"
    }
  });
  return { dictId: dict.id, itemId, direction: delta < 0 ? "up" : "down" };
}

function applyDesktopReturnDeleteMutation(data, payload = {}, trustedLifecycle = null) {
  applyMobileDefaults(data);
  const index = strictBusinessRecordIndex(data.returns || [], payload, ["returnNo"], "退货记录");
  if (index < 0) throw userError("退货单不存在。", 404);
  const returnOrder = data.returns[index];
  if (returnOrder.deletedAt) throw userError("该退货已经撤销。", 409);
  trustedLifecycle?.prepareDelete(returnOrder);
  const deductionAmount = number(returnOrder.deductionAmount);
  const returnCreditAmount = returnOrder.offlineRefundRecordOnly
    ? number(returnOrder.returnAccountCreditAmount)
    : deductionAmount;
  const balance = customerAccountBalanceById(data, returnOrder.customerId, "returnBalance", returnOrder.customer);
  if (returnCreditAmount > 0 && balance < returnCreditAmount) {
    const currency = orderCurrencyCode(data, returnOrder);
    const used = currentMoneyScope()?.amountFormatVersion === 2 ? require('./money').minorToDecimal(returnCreditAmount - balance, currency) : String(returnCreditAmount - balance);
    throw userError(`已有 ${currency} ${used} 退货余额被使用，该退货单不能删除。`, 409);
  }
  returnStockDeleteBlockReason(data, returnOrder);

  const before = clone(returnOrder);
  const goodsIds = [...orderGoodsQuantityMap(returnOrder.items || []).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  const stockReverted = revertReturnStock(data, returnOrder, {
    sourceType: "退货删除",
    sourceNo: returnOrder.returnNo,
    customer: returnOrder.customer,
    salesRep: returnOrder.salesRep,
    actor: text(payload.actor || "desktop"),
    remark: "删除退货单扣回库存"
  });
  adjustCustomerAccountBalanceById(data, returnOrder.customerId, "returnBalance", -returnCreditAmount, returnOrder.customer);
  if (payload.commissionReturnContext?.algorithmVersion !== 2 && number(returnOrder.commissionWalletBalanceDebit) > 0) {
    adjustCustomerAccountBalanceById(
      data,
      returnOrder.commissionCustomerId,
      "commissionBalance",
      number(returnOrder.commissionWalletBalanceDebit),
      returnOrder.customer
    );
  }
  if (returnOrder.fundsSettlementVersion === 1) {
    returnOrder.deletedAt = nowDateTime();
    returnOrder.deletedBy = text(payload.actor);
    returnOrder.deleteReason = text(payload.reason || "退货联动撤销");
    returnOrder.fundsSettlementReversed = true;
  } else data.returns.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "退货删除",
    entityType: "returns",
    entityId: number(before.id),
    entityNo: before.returnNo,
    targetName: before.customer,
    summary: text(payload.summary || before.returnNo || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "returnService"),
      batch: false,
      deletedCount: 1,
      stockReverted,
      deductionAmount,
      commissionWalletBalanceRestored: number(returnOrder.commissionWalletBalanceDebit),
      commissionRestoration: number(returnOrder.commissionReversal)
    }
  });
  return {
    deleted: true,
    returnNo: before.returnNo,
    id: before.id,
    customer: before.customer || "",
    goodsIds,
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds),
    stockReverted,
    deductionAmount
  };
}

function returnItemKey(item = {}) {
  const lineId = text(item.sourceOrderLineId || item.lineId).trim();
  if (lineId) return `line:${lineId}`;
  return [number(item.goodsId), text(item.size), text(item.color)].join("|");
}

function ensureOrderLineIds(order = {}) {
  const orderNo = text(order.orderNo).trim() || `order-${number(order.id) || "draft"}`;
  order.items = (order.items || []).map((item, index) => ({
    ...item,
    lineId: text(item.lineId || item.line_id).trim() || `${orderNo}:${index + 1}`
  }));
  return order.items;
}

function returnQuantityMap(items = []) {
  const map = new Map();
  for (const item of items || []) {
    const goodsId = number(item.goodsId);
    if (!goodsId) continue;
    const key = returnItemKey(item);
    map.set(key, number(map.get(key)) + number(item.quantity));
  }
  return map;
}

function normalizeDesktopReturnItems(data, payloadItems = [], options = {}) {
  if (!Array.isArray(payloadItems) || !payloadItems.length) {
    throw userError("请至少添加一个退货商品。", 400);
  }
  const usedLineIds = new Set();
  const items = payloadItems.map((raw) => {
    const goodsId = number(raw.goodsId);
    if (!goodsId) throw userError("退货商品缺少商品编号。", 400);
    const quantity = strictSafeInteger(raw.quantity, {
      label: "退货商品数量",
      min: 1,
      max: MAX_DESKTOP_ITEM_QUANTITY
    });
    const returnCurrency = options.currencyCode || currencyCode(data);
    const rawUnitPrice = Number(raw.manualUnitPrice ?? raw.unitPrice ?? 0);
    if (!Number.isFinite(rawUnitPrice) || rawUnitPrice < 0) throw userError("退货商品单价必须是大于或等于 0 的有效金额。", 400);
    if (!options.sourceOrder && !isMoneyStep(rawUnitPrice, returnCurrency)) throw userError(`退货商品单价必须是 ${currencyDescriptor(returnCurrency).symbol}${moneyStepFor(returnCurrency)} 的整数倍。`, 400);
    // Linked returns copy confirmed historical prices, including legacy prices off the new posting step.
    const unitPrice = options.sourceOrder ? recordedMoney(rawUnitPrice) : roundMoney(rawUnitPrice, 0, returnCurrency);
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    return {
      goodsId,
      ...documentGoodsSnapshot(data, goods, { goodsId, size: raw.size, color: raw.color, documentLineId: raw.documentLineId }, options.previousItems, usedLineIds),
      size: text(raw.size),
      color: text(raw.color),
      sourceOrderLineId: text(raw.sourceOrderLineId || raw.lineId).trim(),
      currentUnitPrice: options.sourceOrder ? recordedMoney(raw.currentUnitPrice ?? raw.unitPrice) : roundMoney(raw.currentUnitPrice ?? raw.unitPrice, 0, returnCurrency),
      manualUnitPrice: unitPrice,
      priceOverrideReason: text(raw.priceOverrideReason).trim(),
      unitPrice,
      quantity,
      amount: multiplyMinorAmount(unitPrice, quantity),
      customerCommissionRate: commissionRate(raw.customerCommissionRate ?? goods?.customerCommissionRate ?? 0, 0)
    };
  });
  return sortOrderItemsForData(data, items);
}

function applyReturnSourceOrderPricing(data, record = {}) {
  const sourceOrder = (data.orders || []).find((order) => text(order.orderNo) === text(record.sourceOrderNo));
  if (!sourceOrder) return record;
  ensureOrderLineIds(sourceOrder);
  const currency = orderCurrencyCode(data, sourceOrder);
  const priorLines = (data.returns || []).filter(row => row.sourceOrderNo === sourceOrder.orderNo && !row.deletedAt
    && !(record.id && row.id === record.id) && row.returnNo !== record.returnNo).flatMap(row => row.items || []);
  const usedLines = new Set();
  if (sourceOrder.pricingVersion === 2) {
    orderPricing.assertOrderPricing(sourceOrder);
    record.sourcePricingVersion = 2;
    record.sourcePricingRevision = sourceOrder.pricingRevision;
  }
  record.items = (record.items || []).map((item) => {
    let sourceItem = item.sourceOrderLineId
      ? sourceOrder.items.find((row) => text(row.lineId) === text(item.sourceOrderLineId))
      : null;
    if (item.sourceOrderLineId && !sourceItem) throw userError("退货订单行不存在，请重新选择原订单商品。", 409);
    if (!sourceItem) {
      const candidates = sourceOrder.items.filter((row) => number(row.goodsId) === number(item.goodsId)
        && text(row.size) === text(item.size) && text(row.color) === text(item.color));
      if (candidates.length === 1) sourceItem = candidates[0];
    }
    if (!sourceItem) return item;
    if (number(item.goodsId) !== number(sourceItem.goodsId)
      || (text(item.size) && text(item.size) !== text(sourceItem.size))
      || (text(item.color) && text(item.color) !== text(sourceItem.color))) {
      throw userError("退货商品、颜色或尺寸与原订单行不匹配。", 409);
    }
    const unitPrice = recordedMoney(sourceItem.unitPrice);
    const quantity = number(item.quantity);
    if (usedLines.has(sourceItem.lineId)) throw userError("同一原订单行不能重复退货，请合并数量后提交。", 409);
    usedLines.add(sourceItem.lineId);
    const prior = priorLines.filter(row => row.sourceOrderLineId === sourceItem.lineId);
    const amount = sourceOrder.pricingVersion === 2 ? orderPricing.incrementalNetReturn(sourceItem,
      prior.reduce((sum,row) => addSafeIntegers(sum,number(row.quantity)),0), sumRecordedMoney(prior.map(row => row.amount)),quantity,currency)
      : multiplyMinorAmount(unitPrice, quantity);
    return {
      ...item,
      goodsId: number(sourceItem.goodsId),
      size: text(sourceItem.size),
      color: text(sourceItem.color),
      sourceOrderLineId: sourceItem.lineId,
      itemName: fullGoodsDisplayName(data, {
        ...((data.goods || []).find((goods) => number(goods.id) === number(item.goodsId)) || {}),
        snapshotName: sourceItem.itemName || sourceItem.name,
        itemName: sourceItem.itemName || sourceItem.name || item.itemName
      }),
      currentUnitPrice: unitPrice,
      manualUnitPrice: unitPrice,
      unitPrice,
      amount,
      ...(sourceOrder.pricingVersion === 2 ? { sourcePricingVersion: 2, sourcePricingRevision: sourceOrder.pricingRevision } : {}),
      customerCommissionRate: orderItemCustomerCommissionRate(data, sourceItem)
    };
  });
  record.currencyCode = orderCurrencyCode(data, sourceOrder);
  record.deductionAmount = sumRecordedMoney((record.items || []).map((item) => item.amount));
  return record;
}

function validateDesktopReturnAgainstSource(data, record = {}, previousReturn = null, allowUnpaid = false) {
  if (!text(record.sourceOrderNo).trim()) {
    if (!text(record.priceOverrideReason).trim()) throw userError('无原单退货必须填写退货原因或业务说明。', 400);
    for (const item of record.items || []) {
      const goods = (data.goods || []).find((row) => number(row.id) === number(item.goodsId));
      if (!goods) throw userError("退货商品不存在。", 404);
      const currentPrice = normalizedGoodsSnapshot(goods).price;
      item.currentUnitPrice = currentPrice;
      item.unitPrice = roundMoney(item.manualUnitPrice ?? item.unitPrice ?? currentPrice, 0, record.currencyCode);
      item.amount = multiplyMinorAmount(item.unitPrice, number(item.quantity));
      if (item.unitPrice !== currentPrice && !text(item.priceOverrideReason || record.priceOverrideReason).trim()) {
        throw userError("无原单退货修改当前售价时必须填写改价原因。", 400);
      }
    }
    record.unlinkedReturn = true;
    record.deductionAmount = sumRecordedMoney((record.items || []).map((item) => item.amount));
    return;
  }
  const sourceOrder = (data.orders || []).find((order) => text(order.orderNo) === text(record.sourceOrderNo));
  if (!sourceOrder) throw userError("原订单不存在。", 404);
  if (sourceOrder.deletedAt || sourceOrder.status === "已删除") {
    throw Object.assign(userError("原订单已删除，不能登记退货。请重新选择有效订单。", 409), { code: "RETURN_SOURCE_INACTIVE" });
  }
  if (sourceOrder.voidedAt || sourceOrder.status === "已作废") throw userError("已作废订单不能登记退货。", 409);
  if (!orderHasFinancialActivity(sourceOrder) && !allowUnpaid) {
    throw userError("原订单尚未发生收款或抵扣，不能登记退货。", 409);
  }
  if (!sameName(sourceOrder.customer, record.customer)) {
    throw userError("退货客户必须与原订单客户一致。", 409);
  }
  ensureOrderLineIds(sourceOrder);
  if ((record.items || []).some((item) => !text(item.sourceOrderLineId).trim())) {
    throw userError("请选择需要退货的具体订单行。", 409);
  }
  const sourceMap = returnQuantityMap(sourceOrder.items || []);
  const returnedMap = new Map();
  for (const item of data.returns || []) {
    if (text(item.deletedAt || item.deleted_at)) continue;
    if (previousReturn?.id && number(item.id) === number(previousReturn.id)) continue;
    if (!previousReturn?.id && previousReturn?.returnNo && text(item.returnNo) === text(previousReturn.returnNo)) continue;
    if (text(item.sourceOrderNo) !== text(record.sourceOrderNo)) continue;
    for (const [key, quantity] of returnQuantityMap(item.items || []).entries()) {
      returnedMap.set(key, number(returnedMap.get(key)) + number(quantity));
    }
  }
  for (const [key, quantity] of returnQuantityMap(record.items || []).entries()) {
    const sourceQuantity = number(sourceMap.get(key));
    if (sourceQuantity <= 0) throw userError("退货商品必须来自所选原订单。", 409);
    const totalReturned = number(returnedMap.get(key)) + number(quantity);
    if (totalReturned > sourceQuantity) {
    throw userError(`退货数量不能超过原订单数量，当前累计 ${totalReturned}/${sourceQuantity}。`, 409);
    }
  }
}

function assertReturnCreditCanChange(data, returnOrder = {}) {
  const amount = returnOrder.offlineRefundRecordOnly
    ? number(returnOrder.returnAccountCreditAmount)
    : number(returnOrder.deductionAmount);
  if (amount <= 0) return;
  const balance = customerAccountBalanceById(data, returnOrder.customerId, "returnBalance", returnOrder.customer);
  if (balance < amount) {
    const currency = orderCurrencyCode(data, returnOrder);
    const used = currentMoneyScope()?.amountFormatVersion === 2 ? require('./money').minorToDecimal(amount - balance, currency) : String(amount - balance);
    throw userError(`已有 ${currency} ${used} 退货余额被使用，该退货单不能修改。`, 409);
  }
}

function assertReturnStockCanChange(data, previousReturn = {}, nextReturn = null) {
  if (!previousReturn?.stockReturned) return;
  const previous = orderGoodsQuantityMap(previousReturn.items || []);
  const next = nextReturn ? orderGoodsQuantityMap(nextReturn.items || []) : new Map();
  const goodsIds = new Set([...previous.keys(), ...next.keys()]);
  for (const goodsId of goodsIds) {
    const delta = number(next.get(goodsId)) - number(previous.get(goodsId));
    if (delta >= 0) continue;
    const goods = (data.goods || []).find((item) => number(item.id) === number(goodsId));
    const currentStock = number(goods?.stock);
    const required = Math.abs(delta);
    if (currentStock < required) {
      throw userError(`退货商品「${goods ? fullGoodsDisplayName(data, goods) : goodsId}」当前库存 ${currentStock}，需要扣回 ${required}，不能修改。`, 409);
    }
  }
}

function applyReturnStockChange(data, previousReturn = null, nextReturn = null, context = {}) {
  const previous = previousReturn?.stockReturned ? orderGoodsQuantityMap(previousReturn.items || []) : new Map();
  const next = nextReturn ? orderGoodsQuantityMap(nextReturn.items || []) : new Map();
  const goodsIds = new Set([...previous.keys(), ...next.keys()]);
  for (const goodsId of goodsIds) {
    const delta = number(next.get(goodsId)) - number(previous.get(goodsId));
    if (!delta) continue;
    applyMobileStockDelta(data, goodsId, delta, {
      sourceType: text(context.sourceType || "退货登记"),
      sourceNo: text(context.sourceNo || nextReturn?.returnNo || previousReturn?.returnNo),
      customer: text(context.customer || nextReturn?.customer || previousReturn?.customer),
      salesRep: text(context.salesRep || nextReturn?.salesRep || previousReturn?.salesRep),
      actor: text(context.actor || "desktop"),
      remark: text(context.remark)
    });
  }
  if (previousReturn && previousReturn !== nextReturn) previousReturn.stockReturned = false;
  if (nextReturn) nextReturn.stockReturned = true;
}

function applyDesktopReturnSaveMutation(data, payload = {}, trustedLifecycle = null) {
  applyMobileDefaults(data);
  const id = number(payload.id);
  const returnNo = text(payload.returnNo).trim();
  const list = data.returns || (data.returns = []);
  const previousIndex = strictBusinessRecordIndex(list, payload, ["returnNo"], "退货记录");
  const previousReturn = previousIndex >= 0 ? list[previousIndex] : null;
  const isEdit = Boolean(previousReturn);
  if (previousReturn?.associationPending || (previousReturn?.items || []).some((item) => item.associationStatus === "pending-confirmation")) {
    throw userError("该历史退货单的原订单行关联待确认，人工确认前禁止编辑。", 409);
  }
  const sourceOrder = (data.orders || []).find(order => text(order.orderNo) === text(payload.sourceOrderNo).trim());
  const customerId = sourceOrder?.customerId || previousReturn?.customerId;
  const customer = customerId ? customerById(data, customerId) : customerByName(data, payload.customer);
  if (!customer) throw userError("客户不存在。", 404);
  if (!sameName(customer.name, payload.customer)) throw userError("退货客户必须与原单客户身份一致。", 409);
  const returnCurrency = sourceOrder ? orderCurrencyCode(data, sourceOrder)
    : previousReturn ? orderCurrencyCode(data, previousReturn) : currencyCode(data);
  const items = normalizeDesktopReturnItems(data, payload.items || [], {
    currencyCode: returnCurrency, sourceOrder, previousItems: previousReturn?.items || []
  });
  const date = isEdit ? formatDateTime(previousReturn.date).slice(0, 10) : nowDateTime().slice(0, 10);
  const record = {
    ...(previousReturn || {}),
    returnNo: isEdit ? text(previousReturn.returnNo).trim() : nextBusinessNo(data, "RT", date),
    date,
    sourceOrderNo: text(payload.sourceOrderNo).trim(),
    createdAt: previousReturn?.createdAt || nowDateTime(),
    currencyCode: returnCurrency,
    customer: customer.name,
    customerId: number(customer.id),
    salesRep: text(payload.salesRep || customer.salesRep),
    quantity: items.reduce((sum, item) => sum + number(item.quantity), 0),
    deductionAmount: sumRecordedMoney(items.map((item) => item.amount)),
    priceOverrideReason: text(payload.priceOverrideReason).trim(),
    refundDisposition: payload.refundDisposition === "offline" ? "offline" : "return-account",
    refundAccountId: number(payload.refundAccountId),
    unlinkedReturn: !text(payload.sourceOrderNo).trim(),
    items
  };
  applyReturnSourceOrderPricing(data, record);
  const commissionContext = payload.commissionReturnContext?.trusted === true
    ? payload.commissionReturnContext : null;
  record.grossReturnAmount = sumRecordedMoney((record.items || []).map((item) => item.amount));
  record.salesCommissionAlgorithmVersion = 2;
  if (commissionContext) {
    record.commissionAlgorithmVersion = commissionContext.algorithmVersion || 1;
    const snapshotByLine = new Map((commissionContext.lineSnapshots || [])
      .map((snapshot) => [text(snapshot.sourceOrderLineId), snapshot]));
    record.items = (record.items || []).map((item) => {
      const snapshot = snapshotByLine.get(text(item.sourceOrderLineId)) || {};
      return {
        ...item,
        originalCommissionEarned: number(snapshot.earned),
        commissionReversal: number(snapshot.earned),
        commissionSnapshot: {
          sourceOrderLineId: text(item.sourceOrderLineId),
          returnedQuantity: number(snapshot.returnedQuantity),
          sourceQuantity: number(snapshot.sourceQuantity),
          grossAmount: number(snapshot.grossAmount),
          eligibleBase: number(snapshot.eligibleBase),
          earned: number(snapshot.earned),
          instantDeduction: number(snapshot.instantDeduction),
          walletCredit: number(snapshot.walletCredit),
          deferred: number(snapshot.deferred)
        }
      };
    });
    record.grossReturnAmount = number(commissionContext.grossReturnAmount);
    record.deductionAmount = number(commissionContext.customerCreditAmount);
    record.commissionBenefitRetained = number(commissionContext.commissionBenefitRetained);
    record.commissionReversal = number(commissionContext.commissionAmount);
    record.commissionReturnedEligibleBase = number(commissionContext.returnedEligibleBase);
    record.commissionInstantDeductionReversal = number(commissionContext.instantDeductionReversal);
    record.commissionWalletCreditReversal = number(commissionContext.walletCreditReversal);
    record.commissionDeferredReversal = number(commissionContext.deferredReversal);
    record.commissionWalletBalanceDebit = number(commissionContext.walletBalanceDebit);
    record.commissionRecovery = number(commissionContext.recoveryAmount);
    record.commissionEventKey = text(commissionContext.eventKey);
    record.commissionPeriod = text(commissionContext.period);
    record.commissionReturnEventType = text(commissionContext.eventType);
    record.commissionOccurredAt = text(commissionContext.occurredAt);
    record.commissionSourceOrderId = number(commissionContext.sourceOrderId);
    record.commissionCustomerId = number(commissionContext.customerId);
    record.commissionRuleVersionId = number(commissionContext.ruleVersionId);
    record.commissionCurrencyCode = text(commissionContext.currencyCode);
  }
  ensureReturnCommissionSnapshot(data, record);
  validateDesktopReturnAgainstSource(data, record, previousReturn, Boolean(trustedLifecycle?.tracksReceivable));
  trustedLifecycle?.prepare(record, previousReturn);
  if (previousReturn) {
    assertReturnCreditCanChange(data, previousReturn);
    assertReturnStockCanChange(data, previousReturn, record);
  }

  const before = previousReturn ? clone(previousReturn) : null;
  const previousGoodsIds = previousReturn ? [...orderGoodsQuantityMap(previousReturn.items || []).keys()] : [];
  const nextGoodsIds = [...orderGoodsQuantityMap(record.items || []).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  const previousDeduction = previousReturn?.offlineRefundRecordOnly
    ? number(previousReturn.returnAccountCreditAmount)
    : number(previousReturn?.deductionAmount);
  if (previousDeduction > 0) adjustCustomerAccountBalanceById(data, previousReturn.customerId, "returnBalance", -previousDeduction, previousReturn.customer);
  const previousCommissionWalletDebit = number(previousReturn?.commissionWalletBalanceDebit);
  if (commissionContext?.algorithmVersion !== 2 && previousCommissionWalletDebit > 0) {
    adjustCustomerAccountBalanceById(
      data,
      previousReturn.commissionCustomerId,
      "commissionBalance",
      previousCommissionWalletDebit,
      previousReturn.customer
    );
  }
  applyReturnStockChange(data, previousReturn, record, {
    sourceType: isEdit ? "退货编辑" : "退货登记",
    sourceNo: record.returnNo,
    customer: record.customer,
    salesRep: record.salesRep,
    actor: text(payload.actor || "desktop"),
    remark: isEdit ? "退货修改调整库存" : "退货登记回补库存"
  });
  const returnCreditAmount = record.offlineRefundRecordOnly ? number(record.returnAccountCreditAmount) : number(record.deductionAmount);
  adjustCustomerAccountBalanceById(data, record.customerId, "returnBalance", returnCreditAmount, record.customer);
  if (commissionContext?.algorithmVersion !== 2 && number(record.commissionWalletBalanceDebit) > 0) {
    adjustCustomerAccountBalanceById(
      data,
      record.commissionCustomerId,
      "commissionBalance",
      -number(record.commissionWalletBalanceDebit),
      record.customer
    );
  }
  if (isEdit) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "returns", list);
    list.unshift(record);
  }
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: isEdit ? "退货编辑" : "退货登记",
    entityType: "returns",
    entityId: number(record.id),
    entityNo: record.returnNo,
    targetName: record.customer,
    summary: `${record.returnNo || ""} ${record.customer || ""} ${record.deductionAmount || 0}`.trim(),
    before,
    after: clone(record),
    detail: {
      sourceOrderNo: record.sourceOrderNo,
      unlinkedReturn: record.unlinkedReturn,
      priceOverrideReason: record.priceOverrideReason,
      priceOverrides: record.items.filter((item) => recordedMoney(item.unitPrice) !== recordedMoney(item.currentUnitPrice)).map((item) => ({
        goodsId: item.goodsId,
        currentUnitPrice: recordedMoney(item.currentUnitPrice),
        manualUnitPrice: recordedMoney(item.unitPrice),
        difference: addSafeIntegers(item.unitPrice, -item.currentUnitPrice, "退货改价差额"),
        reason: item.priceOverrideReason || record.priceOverrideReason
      })),
      quantity: record.quantity,
      grossReturnAmount: record.grossReturnAmount,
      deductionAmount: record.deductionAmount,
      commissionBenefitRetained: record.commissionBenefitRetained,
      commissionReversal: record.commissionReversal,
      commissionRecovery: record.commissionRecovery
    }
  });
  return {
    returnNo: record.returnNo,
    row: clone(record),
    created: !isEdit,
    goodsIds: [...new Set([...previousGoodsIds, ...nextGoodsIds])],
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function applyDesktopReturnAssociationConfirmMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const confirmations = Array.isArray(payload.confirmations) ? payload.confirmations : [payload];
  const results = [];
  for (const confirmation of confirmations) {
    const returnIndex = strictBusinessRecordIndex(data.returns || [], {
      id: confirmation.returnId ?? confirmation.id,
      returnNo: confirmation.returnNo
    }, ["returnNo"], "退货记录");
    const returnOrder = returnIndex >= 0 ? data.returns[returnIndex] : null;
    if (!returnOrder) throw userError("退货单不存在。", 404);
    if (returnOrder.commissionMigrationCustomerPending) {
      const customerId = number(confirmation.customerId);
      const customer = (data.customers || []).find((row) => number(row.id) === customerId);
      if (!customer) throw userError("请选择现有客户。", 400);
      const customerKey = text(returnOrder.customerKey || returnOrder.customer).trim().toLowerCase();
      const salesRepKey = text(returnOrder.salesRepKey || returnOrder.salesRep).trim().toLowerCase();
      if (!customerKey || text(customer.name).trim().toLowerCase() !== customerKey) {
        throw userError("所选客户与历史退货名称不一致，不能确认。", 409);
      }
      if (salesRepKey && text(customer.salesRep).trim().toLowerCase() !== salesRepKey) {
        throw userError("所选客户的销售代表与历史退货不一致，不能确认。", 409);
      }
      const sameLegacyCustomer = (row = {}) => (
        text(row.customerKey || row.customer).trim().toLowerCase() === customerKey
        && text(row.salesRepKey || row.salesRep).trim().toLowerCase() === salesRepKey
        && number(row.customerId) <= 0
      );
      const before = clone(returnOrder);
      const updatedOrderNos = [];
      const updatedReturnNos = [];
      for (const order of data.orders || []) {
        if (!sameLegacyCustomer(order)) continue;
        order.customerId = customerId;
        order.commissionCustomerId = customerId;
        for (const item of order.items || []) item.customerId = customerId;
        for (const payment of order.paymentRecords || []) payment.customerId = customerId;
        updatedOrderNos.push(text(order.orderNo));
      }
      for (const legacyReturn of data.returns || []) {
        if (!sameLegacyCustomer(legacyReturn)) continue;
        legacyReturn.customerId = customerId;
        legacyReturn.commissionCustomerId = customerId;
        for (const item of legacyReturn.items || []) item.customerId = customerId;
        delete legacyReturn.commissionMigrationCustomerPending;
        delete legacyReturn.commissionMigrationIssue;
        updatedReturnNos.push(text(legacyReturn.returnNo));
      }
      if (!updatedReturnNos.length) throw userError("没有找到待确认的历史退货。", 409);
      data.auditLog ||= [];
      const auditId = Math.max(0, ...data.auditLog.map((row) => number(row.id))) + 1;
      const now = nowDateTime();
      data.auditLog.unshift({
        id: auditId,
        createdAt: now,
        actor: text(payload.actor || "desktop"),
        action: "历史客户身份确认",
        entityType: "returns",
        entityId: number(returnOrder.id),
        entityNo: text(returnOrder.returnNo),
        targetName: text(customer.name),
        summary: `将 ${updatedOrderNos.length} 笔订单和 ${updatedReturnNos.length} 笔退货关联到客户 ${customer.name}`,
        before,
        after: { customerId, updatedOrderNos, updatedReturnNos },
        detail: { customerId, customerKey, salesRepKey, updatedOrderNos, updatedReturnNos },
        beforeJson: JSON.stringify(before),
        afterJson: JSON.stringify({ customerId, updatedOrderNos, updatedReturnNos })
      });
      results.push({
        returnNo: returnOrder.returnNo,
        customerId,
        confirmed: true,
        legacyCustomerIdentityResolved: true,
        updatedOrderNos,
        updatedReturnNos
      });
      continue;
    }
    if (!returnOrder.associationPending && !(returnOrder.items || []).some((item) => item.associationStatus === "pending-confirmation")) {
      throw userError(`退货单「${returnOrder.returnNo || ""}」已完成关联确认。`, 409);
    }
    const sourceOrder = (data.orders || []).find((order) => text(order.orderNo) === text(returnOrder.sourceOrderNo));
    if (!sourceOrder) throw userError("原订单不存在。", 409);
    const itemLinks = Array.isArray(confirmation.items) ? confirmation.items : [];
    const before = clone(returnOrder);
    for (const link of itemLinks) {
      const item = (returnOrder.items || [])[number(link.itemIndex, -1)]
        || (returnOrder.items || []).find((row) => text(row.sourceOrderLineId) === text(link.previousSourceOrderLineId));
      if (!item || item.associationStatus !== "pending-confirmation") continue;
      const sourceLine = (sourceOrder.items || []).find((line) => text(line.lineId) === text(link.sourceOrderLineId));
      if (!sourceLine) throw userError("选择的原订单行不存在。", 409);
      if (number(sourceLine.goodsId) !== number(item.goodsId)) throw userError("退货商品与原订单行不一致。", 409);
      if (text(sourceLine.size) !== text(item.size) || text(sourceLine.color) !== text(item.color)) {
        throw userError("所选原订单商品行的尺寸或颜色不一致。", 409);
      }
      if (recordedMoney(sourceLine.unitPrice) !== recordedMoney(item.unitPrice)) {
        throw userError("所选原订单商品行的历史成交价不一致。", 409);
      }
      item.sourceOrderLineId = text(sourceLine.lineId);
      item.associationStatus = "linked";
    }
    if ((returnOrder.items || []).some((item) => item.associationStatus === "pending-confirmation")) {
      throw userError("退货单仍有未确认的原订单行。", 409);
    }
    validateDesktopReturnAgainstSource(data, returnOrder, returnOrder);
    returnOrder.associationPending = false;
    returnOrder.associationConfirmedAt = nowDateTime();
    returnOrder.associationConfirmedBy = text(payload.actor || "desktop");
    appendBusinessAuditLog(data, {
      actor: payload.actor, action: "退货关联确认", entityType: "returns", entityId: number(returnOrder.id),
      entityNo: returnOrder.returnNo, targetName: returnOrder.customer, summary: `${returnOrder.returnNo || ""} ${returnOrder.sourceOrderNo || ""}`.trim(),
      before, after: clone(returnOrder), detail: { sourceOrderNo: returnOrder.sourceOrderNo, itemLinks: clone(itemLinks) }
    });
    results.push({ returnNo: returnOrder.returnNo, confirmed: true });
  }
  const legacyCustomerIdentityResolved = results.some((row) => row.legacyCustomerIdentityResolved);
  return { confirmed: results.length, rows: results, legacyCustomerIdentityResolved };
}

function sampleAuditItems(items = []) {
  return (items || []).map((item) => ({
    goodsId: number(item.goodsId),
    itemName: text(item.itemName),
    size: text(item.size),
    color: text(item.color),
    quantity: number(item.quantity)
  }));
}

function normalizeDesktopSampleItems(data, payloadItems = [], previousSample = null) {
  if (!Array.isArray(payloadItems) || !payloadItems.length) {
    throw userError("请至少添加一个样品商品。", 400);
  }
  const previousQuantities = previousSample?.stockDeducted ? orderGoodsQuantityMap(previousSample.items || []) : new Map();
  const sampleCurrency=previousSample?.currencyCode || currencyCode(data);
  const requested = new Map();
  const usedLineIds = new Set();
  const items = [];
  for (const raw of payloadItems) {
    const goodsId = number(raw.goodsId);
    if (!goodsId) throw userError("样品商品缺少商品编号。", 400);
    const quantity = strictSafeInteger(raw.quantity, {
      label: "样品商品数量",
      min: 1,
      max: MAX_DESKTOP_ITEM_QUANTITY
    });
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    if (!goods) throw userError("商品不存在。", 404);
    if(currentMoneyScope()?.amountFormatVersion===2 && goods.currencyCode!==sampleCurrency && (raw.unitPrice===undefined || !previousSample)) {
      throw Object.assign(userError('请先完成当前币种商品价格配置。',409),{code:'GOODS_CURRENCY_CONFIGURATION_REQUIRED'});
    }
    requested.set(goodsId, addSafeIntegers(number(requested.get(goodsId)), quantity, "样品商品数量累计"));
    const previousQuantity = number(previousQuantities.get(goodsId));
    if (isHistoricalInvalidGoodsSize(goods.size) && number(requested.get(goodsId)) > previousQuantity) {
      throw userError(historicalInvalidGoodsMessage(data, goods), 409);
    }
    if (!goodsActive(goods) && number(requested.get(goodsId)) > previousQuantity) {
      throw userError("已下架商品不能新增到样品登记。", 409);
    }
    const unitPrice = roundMoney(raw.unitPrice === undefined || raw.unitPrice === null || raw.unitPrice === ""
      ? goods.price
      : raw.unitPrice,0,sampleCurrency);
    items.push({
      goodsId,
      ...documentGoodsSnapshot(data, goods, {
        goodsId, size: raw.size || goods.size, color: raw.color || goods.color, documentLineId: raw.documentLineId
      }, previousSample?.items, usedLineIds),
      size: text(raw.size || goods.size),
      color: text(raw.color || goods.color),
      unitPrice,
      quantity,
      amount: currentMoneyScope()?.amountFormatVersion===2?multiplyMinorAmount(unitPrice,quantity):multiplyMoney(unitPrice, quantity, { label: "样品行金额" })
    });
  }
  for (const [goodsId, quantity] of requested.entries()) {
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    const available = number(goods?.stock) + number(previousQuantities.get(goodsId));
    if (available <= 0) throw userError(`商品「${goods ? fullGoodsDisplayName(data, goods) : goodsId}」无可用库存，不能登记样品。`, 409);
    if (quantity > available) throw userError(`商品「${goods ? fullGoodsDisplayName(data, goods) : goodsId}」库存不足，当前可用库存 ${available}。`, 409);
  }
  return sortOrderItemsForData(data, items);
}

function applySampleStockChange(data, previousSample = null, nextSample = null, context = {}) {
  const previous = previousSample?.stockDeducted ? orderGoodsQuantityMap(previousSample.items || []) : new Map();
  const next = nextSample ? orderGoodsQuantityMap(nextSample.items || []) : new Map();
  const goodsIds = new Set([...previous.keys(), ...next.keys()]);
  for (const goodsId of goodsIds) {
    const delta = number(previous.get(goodsId)) - number(next.get(goodsId));
    if (!delta) continue;
    applyMobileStockDelta(data, goodsId, delta, {
      sourceType: text(context.sourceType || "样品登记"),
      sourceNo: text(context.sourceNo || nextSample?.sampleNo || previousSample?.sampleNo),
      customer: text(context.customer || nextSample?.customer || previousSample?.customer),
      salesRep: text(context.salesRep || nextSample?.salesRep || previousSample?.salesRep),
      actor: text(context.actor || nextSample?.owner || previousSample?.owner || "desktop"),
      remark: text(context.remark)
    });
  }
  if (previousSample && previousSample !== nextSample) previousSample.stockDeducted = false;
  if (nextSample) nextSample.stockDeducted = true;
}

function applyDesktopSampleSaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.sampleRecords || (data.sampleRecords = []);
  const previousIndex = strictBusinessRecordIndex(list, payload, ["sampleNo"], "样品记录");
  const previousSample = previousIndex >= 0 ? list[previousIndex] : null;
  if (payload.id && !previousSample) throw userError("样品记录不存在。", 404);
  const isEdit = Boolean(previousSample);
  const customer = customerByName(data, payload.customer);
  if (!customer) throw userError("客户不存在。", 404);
  const salesRep = text(payload.salesRep || customer.salesRep).trim();
  if (!(data.salesReps || []).some((rep) => sameName(rep.name, salesRep))) {
    throw userError("销售代表不存在。", 404);
  }
  const owner = text(payload.owner || "desktop").trim();
  if (!owner) throw userError("请输入样品负责人。", 400);
  const items = normalizeDesktopSampleItems(data, payload.items || [], previousSample);
  const record = {
    ...(previousSample || {}),
    ...(currentMoneyScope()?.amountFormatVersion===2?{currencyCode:currentMoneyScope().currencyCode,amountFormatVersion:2}:{}),
    sampleNo: isEdit ? text(previousSample.sampleNo).trim() : nextBusinessNo(data, "SP", nowDateTime()),
    date: isEdit ? formatDateTime(previousSample.date) : nowDateTime(),
    customer: customer.name,
    salesRep,
    owner,
    remark: text(payload.remark).trim(),
    items,
    quantity: items.reduce((sum, item) => sum + number(item.quantity), 0),
    stockDeducted: true
  };
  const before = previousSample ? clone(previousSample) : null;
  const previousGoodsIds = previousSample ? [...orderGoodsQuantityMap(previousSample.items || []).keys()] : [];
  const nextGoodsIds = [...orderGoodsQuantityMap(record.items || []).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  applySampleStockChange(data, previousSample, record, {
    sourceType: isEdit ? "样品编辑" : "样品登记",
    sourceNo: record.sampleNo,
    customer: record.customer,
    salesRep: record.salesRep,
    actor: record.owner || text(payload.actor || "desktop"),
    remark: isEdit ? "样品修改调整库存" : "样品登记扣减库存"
  });
  if (isEdit) {
    list[previousIndex] = record;
  } else {
    record.id = nextEntityId(data, "sampleRecords", list);
    list.unshift(record);
  }
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: isEdit ? "样品编辑" : "样品登记",
    entityType: "sampleRecords",
    entityId: number(record.id),
    entityNo: record.sampleNo,
    targetName: record.customer,
    summary: `${record.sampleNo || ""} ${record.customer || ""} ${record.quantity || 0}`.trim(),
    before,
    after: clone(record),
    detail: {
      moduleId: text(payload.moduleId || "sampleRegister"),
      customer: record.customer,
      salesRep: record.salesRep,
      owner: record.owner,
      sampleNo: record.sampleNo,
      quantity: record.quantity,
      itemCount: items.length,
      stockEffect: "扣减库存",
      items: sampleAuditItems(items)
    }
  });
  return {
    sampleNo: record.sampleNo,
    row: clone(record),
    created: !isEdit,
    goodsIds: [...new Set([...previousGoodsIds, ...nextGoodsIds])],
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function applyDesktopSampleDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.sampleRecords || (data.sampleRecords = []);
  const index = strictBusinessRecordIndex(list, payload, ["sampleNo"], "样品记录");
  if (index < 0) throw userError("样品记录不存在。", 404);
  const sample = list[index];
  const before = clone(sample);
  const goodsIds = [...orderGoodsQuantityMap(sample.items || []).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  applySampleStockChange(data, sample, null, {
    sourceType: "样品删除",
    sourceNo: sample.sampleNo,
    customer: sample.customer,
    salesRep: sample.salesRep,
    actor: text(payload.actor || sample.owner || "desktop"),
    remark: "删除样品登记恢复库存"
  });
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "样品删除",
    entityType: "sampleRecords",
    entityId: number(before.id),
    entityNo: before.sampleNo,
    targetName: before.customer,
    summary: text(payload.summary || before.sampleNo || before.id),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "sampleRegister"),
      batch: false,
      deletedCount: 1,
      stockEffect: "恢复库存",
      quantity: number(before.quantity),
      itemCount: (before.items || []).length,
      items: sampleAuditItems(before.items || [])
    }
  });
  return {
    deleted: true,
    id: before.id,
    sampleNo: before.sampleNo,
    customer: before.customer || "",
    goodsIds,
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function inventoryMoveEditItems(move = {}) {
  if (Array.isArray(move.items) && move.items.length) return move.items;
  if (!move.goodsId && !move.goodsName) return [];
  return [{
    goodsId: move.goodsId,
    itemName: move.goodsName,
    size: move.size,
    color: move.color,
    quantity: move.quantity,
    boxNo: move.boxNo
  }];
}

function inventoryMoveIncludesBox(move = {}) {
  return inventoryMoveEditItems(move).some((item) => item.boxNo !== undefined && item.boxNo !== null && item.boxNo !== "");
}

function inventoryMoveIsRestock(move = {}, fallbackDirection = 0) {
  if (!move) return number(fallbackDirection) > 0;
  const type = text(move.type).trim();
  const remark = text(move.remark);
  if (["进货", "补货", "入库"].includes(type) || remark.includes("补货")) return true;
  if (["库存", "扣减", "盘点调整"].includes(type) || remark.includes("盘点")) return false;
  return inventoryMoveIncludesBox(move);
}

function inventoryMoveIsDraft(row = {}) {
  return ["草稿", "draft", "未提交"].includes(normalizeName(row.status));
}

function normalizeInventoryMoveType(value) {
  const raw = text(value).trim();
  return raw === "入库" ? "库存" : raw;
}

function inventoryMoveStockDeltas(move = {}) {
  const lines = inventoryMoveEditItems(move);
  const type = normalizeInventoryMoveType(move.type);
  const isAdjustment = text(move.remark).includes("盘点") || ["库存", "盘点调整"].includes(type);
  const direction = ["扣减"].includes(type) ? -1 : 1;
  const deltas = new Map();
  for (const line of lines) {
    const goodsId = number(line.goodsId);
    if (!goodsId) continue;
    const quantity = number(line.quantity);
    if (!quantity) continue;
    const delta = isAdjustment ? quantity : direction * Math.abs(quantity);
    deltas.set(goodsId, number(deltas.get(goodsId)) + delta);
  }
  return deltas;
}

function normalizeDesktopInventoryItems(data, payloadItems = [], options = {}) {
  if (!Array.isArray(payloadItems) || !payloadItems.length) {
    throw userError("请至少添加一个库存商品。", 400);
  }
  const usedLineIds = new Set();
  const items = payloadItems.map((raw) => {
    const goodsId = number(raw.goodsId);
    if (!goodsId) throw userError("库存商品缺少商品编号。", 400);
    const quantity = strictSafeInteger(raw.quantity, {
      label: "库存商品数量",
      min: options.allowNegative ? -MAX_DESKTOP_ITEM_QUANTITY : 1,
      max: MAX_DESKTOP_ITEM_QUANTITY
    });
    if (!quantity || (!options.allowNegative && quantity <= 0)) {
      throw userError(options.allowNegative ? "库存商品数量必须是非零整数。" : "补货数量必须是正整数。", 400);
    }
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    if (!goods) throw userError("商品不存在。", 404);
    if (isHistoricalInvalidGoodsSize(goods.size)) {
      throw userError(historicalInvalidGoodsMessage(data, goods), 409);
    }
    return {
      goodsId,
      ...documentGoodsSnapshot(data, goods, {
        goodsId, size: raw.size, color: raw.color, boxNo: raw.boxNo, documentLineId: raw.documentLineId
      }, options.previousItems, usedLineIds),
      size: text(raw.size),
      color: text(raw.color),
      quantity,
      boxNo: raw.boxNo === undefined || raw.boxNo === null ? "" : raw.boxNo
    };
  });
  return items;
}

function validateInventoryMoveQuantities(move = {}) {
  const isRestock = inventoryMoveIsRestock(move);
  for (const item of inventoryMoveEditItems(move)) {
    const quantity = strictSafeInteger(item.quantity, { label: "库存商品数量", min: -MAX_DESKTOP_ITEM_QUANTITY, max: MAX_DESKTOP_ITEM_QUANTITY });
    if (!quantity || (isRestock && quantity <= 0)) {
      throw userError(isRestock ? "补货数量必须是正整数。" : "库存商品数量必须是非零整数。", 400);
    }
  }
}

function assertInventoryMoveStockAvailable(data, move = {}) {
  for (const [goodsId, delta] of inventoryMoveStockDeltas(move).entries()) {
    if (delta >= 0) continue;
    const goods = (data.goods || []).find((item) => number(item.id) === number(goodsId));
    if (!goods) continue;
    const currentStock = number(goods.stock);
    if (currentStock + delta < 0) {
      throw userError(`商品「${fullGoodsDisplayName(data, goods)}」库存不足，当前库存 ${currentStock}，本次扣减 ${Math.abs(delta)}。`, 409);
    }
  }
}

function applyInventoryMoveStock(data, move = {}) {
  for (const [goodsId, delta] of inventoryMoveStockDeltas(move).entries()) {
    applyMobileStockDelta(data, goodsId, delta, {
      sourceType: inventoryMoveIsRestock(move) ? "补货提交" : "盘点提交",
      sourceNo: move.orderNo,
      actor: move.owner || "",
      remark: move.remark || ""
    });
  }
}

function buildDesktopInventoryMove(data, payload = {}, previousMove = null) {
  const isRestock = payload.isRestock !== undefined
    ? Boolean(payload.isRestock)
    : inventoryMoveIsRestock({ ...(previousMove || {}), ...payload }, payload.direction);
  const items = normalizeDesktopInventoryItems(data, payload.items || [], {
    allowNegative: !isRestock, previousItems: inventoryMoveEditItems(previousMove || {})
  });
  const first = items[0] || {};
  const totalQuantity = items.reduce((sum, item) => sum + number(item.quantity), 0);
  const date = previousMove?.date || nowDateTime();
  return {
    ...(previousMove || {}),
    ...(currentMoneyScope()?.amountFormatVersion===2?{currencyCode:currentMoneyScope().currencyCode,amountFormatVersion:2}:{}),
    id: previousMove?.id || 0,
    date: formatDateTime(date),
    orderNo: text(previousMove?.orderNo || payload.orderNo).trim(),
    goodsId: first.goodsId,
    goodsName: first.itemName,
    type: isRestock ? "进货" : "库存",
    status: payload.asDraft ? "草稿" : "已提交",
    owner: text(payload.owner || previousMove?.owner || payload.actor || "desktop").trim(),
    remark: text(payload.remark || previousMove?.remark || (isRestock ? "补货登记" : "盘点调整")).trim(),
    quantity: totalQuantity,
    boxNo: first.boxNo || "",
    items
  };
}

function applyDesktopInventorySaveMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.inventoryMoves || (data.inventoryMoves = []);
  const previousIndex = strictBusinessRecordIndex(list, payload, ["orderNo"], "库存记录");
  const previousMove = previousIndex >= 0 ? list[previousIndex] : null;
  if (previousMove && !inventoryMoveIsDraft(previousMove)) throw userError("已提交的库存记录不能编辑。", 409);
  const move = buildDesktopInventoryMove(data, payload, previousMove);
  validateInventoryMoveQuantities(move);
  if (!move.owner) throw userError("请输入库存负责人。", 400);
  if (!move.orderNo) move.orderNo = nextBusinessNo(data, "INV", move.date || nowDateTime());
  if (!payload.asDraft) assertInventoryMoveStockAvailable(data, move);
  const before = previousMove ? clone(previousMove) : null;
  const goodsIds = [...inventoryMoveStockDeltas(move).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  if (!payload.asDraft) applyInventoryMoveStock(data, move);
  if (previousMove) {
    list[previousIndex] = move;
  } else {
    move.id = nextEntityId(data, "inventoryMoves", list);
    list.unshift(move);
  }
  const isRestock = inventoryMoveIsRestock(move);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: payload.asDraft ? "库存草稿暂存" : (isRestock ? "补货提交" : "盘点提交"),
    entityType: "inventoryMoves",
    entityId: number(move.id),
    entityNo: move.orderNo,
    summary: `${move.orderNo || ""} ${move.type || ""} ${move.status || ""} ${move.quantity || 0}`.trim(),
    before,
    after: clone(move),
    detail: {
      type: move.type,
      status: move.status,
      owner: move.owner,
      quantity: move.quantity,
      itemCount: move.items?.length || 0
    }
  });
  return {
    orderNo: move.orderNo,
    row: clone(move),
    submitted: !payload.asDraft,
    goodsIds,
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function applyDesktopInventorySubmitMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.inventoryMoves || (data.inventoryMoves = []);
  const index = strictBusinessRecordIndex(list, payload, ["orderNo"], "库存草稿");
  if (index < 0) throw userError("库存草稿不存在。", 404);
  const move = list[index];
  if (!inventoryMoveIsDraft(move)) throw userError("已提交的库存记录不能重复提交。", 409);
  validateInventoryMoveQuantities(move);
  if (payload.owner !== undefined) move.owner = text(payload.owner).trim();
  if (payload.remark) move.remark = text(payload.remark).trim();
  if (!move.owner) throw userError("请输入库存负责人。", 400);
  if (!move.orderNo) move.orderNo = nextBusinessNo(data, "INV", move.date || nowDateTime());
  assertInventoryMoveStockAvailable(data, move);
  const before = clone(move);
  const goodsIds = [...inventoryMoveStockDeltas(move).keys()];
  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  applyInventoryMoveStock(data, move);
  move.status = "已提交";
  const isRestock = inventoryMoveIsRestock(move);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: isRestock ? "补货提交" : "盘点提交",
    entityType: "inventoryMoves",
    entityId: number(move.id),
    entityNo: move.orderNo,
    summary: `${move.orderNo || ""} ${move.type || ""} ${move.status || ""} ${move.quantity || 0}`.trim(),
    before,
    after: clone(move),
    detail: {
      type: move.type,
      status: move.status,
      owner: move.owner,
      quantity: move.quantity,
      itemCount: move.items?.length || 0
    }
  });
  return {
    orderNo: move.orderNo,
    row: clone(move),
    submitted: true,
    goodsIds,
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)
  };
}

function applyDesktopInventoryDeleteMutation(data, payload = {}) {
  applyMobileDefaults(data);
  const list = data.inventoryMoves || (data.inventoryMoves = []);
  const index = strictBusinessRecordIndex(list, payload, ["orderNo"], "库存记录");
  if (index < 0) throw userError("库存记录不存在。", 404);
  const move = list[index];
  if (!inventoryMoveIsDraft(move)) throw userError("已提交的库存记录不能删除。", 409);
  const before = clone(move);
  list.splice(index, 1);
  appendBusinessAuditLog(data, {
    actor: payload.actor,
    action: "库存记录删除",
    entityType: "inventoryMoves",
    entityId: number(before.id),
    entityNo: before.orderNo,
    targetName: before.orderNo,
    summary: text(payload.summary || `${before.orderNo || ""} ${before.type || ""} ${before.status || ""}`.trim()),
    before,
    after: { deleted: true },
    detail: {
      moduleId: text(payload.moduleId || "inventoryMaintain"),
      status: before.status,
      owner: before.owner,
      quantity: before.quantity,
      itemCount: before.items?.length || 0
    }
  });
  return { deleted: true, id: before.id, orderNo: before.orderNo };
}

function ensureReturnCommissionSnapshot(data, row = {}) {
  const sourceOrder = (data?.orders || []).find((order) => text(order.orderNo) === text(row.sourceOrderNo));
  const payment = sourceOrder ? firstPaymentSnapshotForOrder(data, sourceOrder) : null;
  if (row.customerCommissionRate === undefined || row.customerCommissionRate === null || row.customerCommissionRate === "") {
    row.customerCommissionRate = payment ? number(payment.customerCommissionRate) : dataCustomerCommissionRate(data);
  }
  if (!row.customerCommissionRateLockedAt) row.customerCommissionRateLockedAt = formatDateTime(row.date);
  if (Array.isArray(row.items)) {
    for (const item of row.items) {
      if (item.customerCommissionRate !== undefined && item.customerCommissionRate !== null && item.customerCommissionRate !== "") continue;
      const sourceItem = sourceOrder?.items?.find((candidate) => text(candidate.lineId) === text(item.sourceOrderLineId));
      item.customerCommissionRate = sourceItem
        ? orderItemCustomerCommissionRate(data, sourceItem)
        : number(row.customerCommissionRate);
    }
  }
  if (row.salesCommissionRate === undefined || row.salesCommissionRate === null || row.salesCommissionRate === "") {
    row.salesCommissionRate = payment ? number(payment.salesCommissionRate) : (sourceOrder ? orderSalesCommissionRate(data, sourceOrder) : salesRepRateByName(data, row.salesRep));
  }
  if (!row.salesCommissionRateLockedAt) row.salesCommissionRateLockedAt = formatDateTime(row.date);
  return row;
}

function paymentRecordTotal(record = {}) {
  if (record.reversal) return number(record.amount);
  const explicit = Math.max(0, number(record.amount));
  const components = Math.max(0, paymentRecordCashAmount(record))
    + Math.max(0, paymentRecordPrepaymentDeduction(record))
    + Math.max(0, paymentRecordReturnDeduction(record))
    + Math.max(0, paymentRecordCommissionDeduction(record));
  return Math.max(explicit, components);
}

function paymentRecordHasRecordedAction(record = {}) {
  const keys = [
    "amount",
    "cashAmount",
    "actualAmount",
    "actualPaidAmount",
    "returnDeduction",
    "returnDeductionAmount",
    "refundDeduction",
    "refundDeductionAmount",
    "commissionDeduction",
    "commissionDeductionAmount",
    "remaining"
  ];
  return keys.some((key) => record[key] !== undefined && record[key] !== null && record[key] !== "")
    || Boolean(text(record.time).trim() || text(record.source).trim() || text(record.method).trim());
}

function paymentRecordIsFinancialActivity(record = {}) {
  return paymentRecordTotal(record) > 0 || Boolean(record.recordedAction);
}

function normalizedOrderPaymentRecords(order = {}, data = null) {
  const records = (order.paymentRecords || [])
    .map((record) => {
      if (data) ensurePaymentCommissionSnapshot(data, order, record);
      const amount = paymentRecordTotal(record);
      const recordedAction = paymentRecordHasRecordedAction(record);
      return {
        ...record,
        time: formatDateTime(record.time || order.date),
        amount,
        cashAmount: paymentRecordCashAmount(record),
        returnDeduction: paymentRecordReturnDeduction(record),
        commissionDeduction: paymentRecordCommissionDeduction(record),
        paymentTenders: paymentRecordTenders({ ...record, currencyCode: record.currencyCode || record.commissionCurrencyCode
          || order.currencyCode || order.commissionCurrencyCode || order.commissionRuleSnapshot?.currencyCode }, data),
        source: record.source || "订单收款",
        method: record.method || "本地记录",
        remaining: record.remaining === undefined || record.remaining === null || record.remaining === '' ? null : number(record.remaining),
        customerCommissionRate: number(record.customerCommissionRate),
        customerCommissionRateLockedAt: record.customerCommissionRateLockedAt || "",
        salesCommissionRate: number(record.salesCommissionRate),
        salesCommissionRateLockedAt: record.salesCommissionRateLockedAt || "",
        recordedAction
      };
    })
    .filter(paymentRecordIsFinancialActivity);
  const recordedAmount = records
    .filter((record) => !record.reversal && !record.restoration)
    .reduce((sum, record) => sum + number(record.amount), 0);
  const paidAmount = number(order.paidAmount);
  if (!order.voidedAt && order.status !== "已作废" && paidAmount > recordedAmount) {
    records.push({
      time: formatDateTime(order.date),
      amount: paidAmount - recordedAmount,
      cashAmount: paidAmount - recordedAmount,
      returnDeduction: 0,
      commissionDeduction: 0,
      source: "订单收款",
      method: "历史记录",
      remaining: number(order.arrearsAmount),
      customerCommissionRate: data ? dataCustomerCommissionRate(data) : number(order.customerCommissionRate),
      customerCommissionRateLockedAt: formatDateTime(order.date),
      salesCommissionRate: data ? orderSalesCommissionRate(data, order) : number(order.salesCommissionRate),
      salesCommissionRateLockedAt: formatDateTime(order.date),
      legacy: true,
      recordedAction: true
    });
  }
  return ensureLegacyPaymentItemAllocations(data, order, records);
}

function orderHasFinancialActivity(order = {}) {
  if (!order) return false;
  if (number(order.paidAmount) > 0) return true;
  if (order.collectionProcessed || order.collectionProcessedAt) return true;
  return normalizedOrderPaymentRecords(order).some(paymentRecordIsFinancialActivity);
}

function orderAccountingDate(order = {}) {
  const records = normalizedOrderPaymentRecords(order)
    .filter(paymentRecordIsFinancialActivity)
    .sort((left, right) => text(formatDateTime(left.time || order.date)).localeCompare(text(formatDateTime(right.time || order.date))));
  if (records.length) return formatDateTime(records[0].time || order.date);
  if (number(order.paidAmount) > 0) return formatDateTime(order.date);
  if (order.collectionProcessedAt) return formatDateTime(order.collectionProcessedAt);
  if (order.collectionProcessed) return formatDateTime(order.date);
  return "";
}

function withOrderAccountingFields(order = {}) {
  const accountingDate = orderAccountingDate(order);
  return accountingDate ? { ...order, accountingDate, financialDate: accountingDate } : { ...order };
}

function financialOrders(data = {}) {
  return (data.orders || []).filter((order) => !order.deletedAt).filter(orderHasFinancialActivity).map(withOrderAccountingFields);
}

function financialOrdersForCustomer(data = {}, customerName = "") {
  return financialOrders(data).filter((order) => sameName(order.customer, customerName));
}

function orderFinancialDate(order = {}) {
  return formatDateTime(order.accountingDate || order.financialDate || orderAccountingDate(order) || order.date);
}

function orderHasLinkedReturns(data, order = {}) {
  return (data.returns || []).some((item) => text(item.sourceOrderNo) === text(order.orderNo));
}

function orderHasBlockingAudit(data, order = {}) {
  const blockingActions = new Set(["订单编辑", "订单收款", "订单还款", "订单删除", "移动端订单删除"]);
  const orderCreatedAt = formatDateTime(order.date);
  return (data.auditLog || []).some((record) => {
    if (record.entityType !== "orders") return false;
    if (orderCreatedAt && formatDateTime(record.createdAt) < orderCreatedAt) return false;
    const sameOrder = (order.id && number(record.entityId) === number(order.id))
      || (text(record.entityNo) && text(record.entityNo) === text(order.orderNo));
    if (!sameOrder) return false;
    return blockingActions.has(text(record.action));
  });
}

function paymentMethodIsEmpty(value) {
  const method = normalizeName(value);
  return !method || ["-", "unsettled", "未结算", "未收款", "待付款", "none", "no"].includes(method);
}

function mobileOrderDeleteBlockReason(data, order = {}) {
  if (!order?.orderNo) return "订单不存在，不能删除。";
  if (number(order.arrearsAmount) <= 0) return "该订单没有待收款金额，不能在移动端删除。";
  const status = normalizeName(order.status);
  if (["已结清", "已完成", "完成", "paid", "settled", "completed"].includes(status)) {
    return "已完成订单不能在移动端删除。";
  }
  if (number(order.paidAmount) > 0) return "该订单已有收款金额，不能在移动端删除。";
  const paymentRecords = Array.isArray(order.paymentRecords) ? order.paymentRecords : [];
  if (paymentRecords.length || paymentRecords.some((record) => paymentRecordTotal(record) > 0)) {
    return "该订单已有付款流水，不能在移动端删除。";
  }
  if (!paymentMethodIsEmpty(order.paymentMethod)) {
    return "该订单已有付款方式记录，不能在移动端删除。";
  }
  if (order.collectionProcessed || order.collectionProcessedAt) {
    return "该订单已经在订单收款中处理过，不能在移动端删除。";
  }
  if (orderHasLinkedReturns(data, order)) return "该订单已有退货记录，不能在移动端删除。";
  if (orderHasBlockingAudit(data, order)) return "该订单已有后续操作记录，不能在移动端删除。";
  return "";
}

function orderDetail(order = {}, data = null) {
  const deleteBlockReason = data ? mobileOrderDeleteBlockReason(data, order) : "缺少订单状态，不能删除。";
  const paymentRecords = normalizedOrderPaymentRecords(order, data);
  const accountingDate = orderAccountingDate(order);
  const financialActive = orderHasFinancialActivity(order);
  return {
    id: order.id,
    currencyCode:order.currencyCode || order.commissionCurrencyCode || currencyCode(data),
    amountFormatVersion:order.amountFormatVersion || data?.settings?.amountFormatVersion || 1,
    ...(order.pricingVersion===2 ? {pricingVersion:2,pricingRevision:order.pricingRevision,originalAmount:order.originalAmount,
      linePriceAmount:order.linePriceAmount,itemDiscountAmount:order.itemDiscountAmount,orderDiscountAmount:order.orderDiscountAmount,
      pricingInstructions:order.pricingInstructions} : {}),
    orderNo: order.orderNo,
    date: formatDateTime(order.date),
    accountingDate,
    financialDate: accountingDate,
    financialActive,
    customer: order.customer,
    salesRep: order.salesRep,
    quantity: number(order.quantity),
    orderAmount: number(order.orderAmount),
    payableAmount: number(order.payableAmount),
    paidAmount: number(order.paidAmount),
    arrearsAmount: number(order.arrearsAmount),
    returnReceivableReduction:number(order.returnReceivableReduction),
    status: order.status || "",
    paymentMethod: order.paymentMethod || "",
    source: order.source || "desktop",
    submittedByType: order.submittedByType || "",
    submittedByName: order.submittedByName || "",
    remark: order.remark || "",
    items: (data ? sortOrderItemsForData(data, order.items || []) : order.items || []).map((item) => ({
      goodsId: item.goodsId,
      itemName: data ? orderItemDisplayName(data, item) : item.itemName || item.name || "",
      size: item.size || "",
      color: item.color || "",
      unitPrice: number(item.unitPrice),
      ...(item.pricingVersion===2 ? {pricingVersion:2,lineId:item.lineId,pricingKey:item.pricingKey,baseUnitPrice:item.baseUnitPrice,originalAmount:item.originalAmount,linePriceAmount:item.linePriceAmount,
        itemDiscountAmount:item.itemDiscountAmount,orderDiscountAllocated:item.orderDiscountAllocated} : {}),
      quantity: number(item.quantity),
      amount: number(item.amount)
    })),
    paymentRecords: paymentRecords.map((record) => ({
      time: record.time || "",
      amount: number(record.amount),
      cashAmount: number(record.cashAmount),
      prepaymentDeduction:number(record.prepaymentDeduction),
      returnDeduction: number(record.returnDeduction),
      commissionDeduction: number(record.commissionDeduction),
      customerCommissionRate: number(record.customerCommissionRate),
      customerCommissionRateLockedAt: record.customerCommissionRateLockedAt || "",
      salesCommissionRate: number(record.salesCommissionRate),
      salesCommissionRateLockedAt: record.salesCommissionRateLockedAt || "",
      allocations: Array.isArray(record.allocations) ? clone(record.allocations) : undefined,
      method: record.method || "",
      source: record.source || "",
      remaining: record.remaining === null ? null : number(record.remaining)
    })),
    canDelete: !deleteBlockReason,
    deleteBlockReason
  };
}

function ordersForActor(data, actor) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  return (data.orders || [])
    .filter((order) => !order.deletedAt)
    .filter((order) => actorCanViewOrder(data, hydratedActor, order))
    .sort((left, right) => text(formatDateTime(right.date)).localeCompare(text(formatDateTime(left.date))) || number(right.id) - number(left.id))
    .map((order) => orderDetail(order, data));
}

function actorCanViewReturn(data, actor, row = {}) {
  if (!actor || !row) return false;
  if (actor.type === "user") {
    const access = actorAccess(data, actor);
    const customer = customerByName(data, row.customer);
    return Boolean(access.canViewOrders || access.canViewCustomers)
      && salesRepScopeAllows(actor, row.salesRep || customer?.salesRep);
  }
  if (actor.type === "customer") return sameName(actor.name, row.customer);
  if (actor.type === "salesRep") {
    if (sameName(actor.name, row.salesRep)) return true;
    const customer = customerByName(data, row.customer);
    return actorAllowedCustomer(data, actor, customer);
  }
  return false;
}

function returnsForActor(data, actor) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  return (data.returns || [])
    .filter((row) => actorCanViewReturn(data, hydratedActor, row))
    .sort((left, right) => text(formatDateTime(right.date)).localeCompare(text(formatDateTime(left.date))) || number(right.id) - number(left.id))
    .map((row) => {
      ensureReturnCommissionSnapshot(data, row);
      return {
      id: row.id,
      returnNo: row.returnNo || "",
      date: formatDateTime(row.date),
      customer: row.customer || "",
      salesRep: row.salesRep || "",
      sourceOrderNo: row.sourceOrderNo || "",
      deductionAmount: number(row.deductionAmount),
      items: (row.items || []).map((item) => ({
        goodsId: number(item.goodsId),
        itemName: text(item.itemName || item.name),
        amount: number(item.amount),
        customerCommissionRate: number(item.customerCommissionRate)
      })),
      customerCommissionRate: number(row.customerCommissionRate),
      customerCommissionRateLockedAt: row.customerCommissionRateLockedAt || "",
      salesCommissionRate: number(row.salesCommissionRate),
      salesCommissionRateLockedAt: row.salesCommissionRateLockedAt || "",
      quantity: number(row.quantity)
    };
    });
}

function orderForActor(data, actor, orderNo) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  const order = (data.orders || []).find((item) => !item.deletedAt && text(item.orderNo) === text(orderNo));
  if (!order) return null;
  return actorCanViewOrder(data, hydratedActor, order) ? orderDetail(order, data) : null;
}

function auditJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function appendMobileAuditLog(data, actor, order) {
  data.auditLog ||= [];
  const record = {
    id: nextId(data.auditLog),
    createdAt: order.date || nowDateTime(),
    actorId: null,
    actor: `${actor.type}:${actor.name}`,
    action: "移动端订单创建",
    entityType: "orders",
    entityId: order.id,
    entityNo: order.orderNo,
    targetName: order.customer,
    summary: `${order.orderNo} ${order.customer} ${order.payableAmount}`,
    detail: {
      source: order.source,
      submittedByType: order.submittedByType,
      submittedByName: order.submittedByName,
      clientOrderId: order.clientOrderId,
      quantity: order.quantity,
      payableAmount: order.payableAmount
    },
    beforeJson: "",
    afterJson: auditJson(order)
  };
  data.auditLog.unshift(record);
}

function appendMobileDeleteAuditLog(data, actor, order, detail = {}) {
  data.auditLog ||= [];
  const record = {
    id: nextId(data.auditLog),
    createdAt: nowDateTime(),
    actorId: null,
    actor: `${actor.type}:${actor.name}`,
    action: "移动端订单删除",
    entityType: "orders",
    entityId: order.id,
    entityNo: order.orderNo,
    targetName: order.customer,
    summary: `${order.orderNo} ${order.customer}`.trim(),
    detail,
    beforeJson: auditJson(order),
    afterJson: auditJson({ deleted: true })
  };
  data.auditLog.unshift(record);
}

function userError(message, status = 400, localizedKey = "") {
  const error = new Error(message);
  error.status = status;
  if (localizedKey) error.localizedKey = localizedKey;
  return error;
}

function authorizationDenied(message) {
  const error = userError(message, 403);
  error.code = "AUTHORIZATION_ESCALATION_DENIED";
  return error;
}

function createMobileOrder(data, actor, payload = {}, trusted = {}) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  const clientOrderId = text(payload.clientOrderId).trim();
  if (!clientOrderId) throw userError("缺少客户端订单编号，请刷新页面后重试。");
  if (clientOrderId.length > MAX_MOBILE_CLIENT_ORDER_ID_LENGTH) throw userError("客户端订单编号过长，请刷新页面后重试。", 400);
  const existing = (data.orders || []).find((order) => text(order.clientOrderId) === clientOrderId);
  if (existing) {
    const existingCustomer = customerByName(data, existing.customer);
    if (!actorCanOrderForCustomer(data, hydratedActor, existingCustomer) && !actorCanViewOrder(data, hydratedActor, existing)) {
      throw userError("当前账号没有查看该订单的权限。", 403);
    }
    return { order: orderDetail(existing, data), duplicate: true };
  }

  const customerName = hydratedActor.type === "customer" ? hydratedActor.name : payload.customerName;
  const customer = Number(payload.submissionProtocol) >= 4
    ? (data.customers || []).find(row => Number(row.id) === Number(payload.customerId))
    : customerByName(data, customerName);
  if (!customer || !actorCanOrderForCustomer(data, hydratedActor, customer)) {
    throw Object.assign(userError(customer ? "当前账号没有给该客户下单的权限，请重新选择客户。" : "客户不存在或已失效，不能提交订单，请重新选择客户。", customer ? 403 : 404), { code: "MOBILE_CUSTOMER_INVALID" });
  }

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  if (rawItems.length > MAX_MOBILE_ORDER_ITEMS) throw userError(`单笔订单最多包含 ${MAX_MOBILE_ORDER_ITEMS} 行商品。`, 413);
  const requested = orderGoodsQuantityMap(rawItems);
  if (!requested.size) throw userError("购物车为空，请先添加商品。");
  if (requested.size > MAX_MOBILE_ORDER_ITEMS) throw userError(`单笔订单最多包含 ${MAX_MOBILE_ORDER_ITEMS} 种商品。`, 413);

  let items = [];
  for (const [goodsId, quantity] of requested.entries()) {
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > MAX_MOBILE_ITEM_QUANTITY) {
      throw userError(`商品数量必须是 1 到 ${MAX_MOBILE_ITEM_QUANTITY} 之间的整数。`);
    }
    const goods = (data.goods || []).find((item) => number(item.id) === goodsId);
    if (!goods || !goodsActive(goods)) throw userError("商品不存在或已下架，不能提交订单。", 409);
    if(goods.amountFormatVersion===2 && goods.currencyCode!==currencyCode(data)) throw Object.assign(userError('请先完成当前币种商品价格配置。',409),{code:'GOODS_CURRENCY_CONFIGURATION_REQUIRED'});
    if (number(goods.stock) < quantity) throw userError(`商品 ${fullGoodsDisplayName(data, goods)} 库存不足，当前库存 ${number(goods.stock)}。`, 409);
    const snapshot = normalizedGoodsSnapshot(goods);
    const unitPrice = Number(payload.submissionProtocol) >= 4 ? number(goods.price) : snapshot.price;
    items.push({
      goodsId: snapshot.id,
      categoryId: snapshot.categoryId,
      itemName: fullGoodsDisplayName(data, snapshot),
      size: snapshot.size,
      color: snapshot.color,
      unitPrice,
      quantity,
      amount: currentMoneyScope()?.amountFormatVersion===2?multiplyMinorAmount(unitPrice,quantity):roundMoney(unitPrice * quantity),
      customerCommissionRate: goodsCustomerCommissionRate(goods, dataCustomerCommissionRate(data))
    });
  }
  items = sortOrderItemsForData(data, items);

  assertMobileQuote(payload, items, currencyCode(data));
  const date = trusted.submittedAt instanceof Date ? formatDateTime(trusted.submittedAt) : nowDateTime();
  const quantity = items.reduce((sum, item) => sum + number(item.quantity), 0);
  const orderAmount = sumMoney(items.map((item) => item.amount),currencyCode(data));
  const remark = text(payload.remark).trim();
  if (remark.length > MAX_MOBILE_ORDER_REMARK_LENGTH) throw userError(`订单备注不能超过 ${MAX_MOBILE_ORDER_REMARK_LENGTH} 个字符。`, 400);
  const order = {
    id: nextEntityId(data, "orders", data.orders),
    orderNo: trusted.reserveBusinessNo?.() || text(payload.orderNo).trim() || nextBusinessNo(data, "SO", date),
    date,
    customer: customer.name,
    customerId: number(customer.id),
    salesRep: customer.salesRep || (hydratedActor.type === "salesRep" ? hydratedActor.name : ""),
    quantity,
    orderAmount,
    payableAmount: orderAmount,
    paidAmount: 0,
    arrearsAmount: orderAmount,
    status: "待付款",
    paymentRecords: [],
    paymentMethod: "",
    collectionProcessed: false,
    stockDeducted: true,
    items,
    remark,
    source: hydratedActor.type === "user" ? "mobile_user" : (hydratedActor.type === "customer" ? "mobile_customer" : "mobile_sales_rep"),
    currencyCode: currencyCode(data),
    submittedByType: hydratedActor.type,
    submittedByName: hydratedActor.displayName || hydratedActor.name,
    clientOrderId
  };
  const commissionRuleContext = payload.commissionRuleContext && typeof payload.commissionRuleContext === "object"
    ? payload.commissionRuleContext
    : null;
  if (commissionRuleContext?.version) {
    order.commissionRuleVersionId = number(commissionRuleContext.version.id);
    order.commissionAssignmentId = number(commissionRuleContext.assignmentId) || null;
    order.commissionScopeType = text(commissionRuleContext.scopeType || "company");
    order.commissionScopeName = text(commissionRuleContext.scopeName || "");
    order.commissionGroupId = number(commissionRuleContext.groupId) || null;
    order.commissionCurrencyCode = text(commissionRuleContext.version.currencyCode || currencyCode(data));
    order.commissionBasisType = text(commissionRuleContext.version.basis || "actual_payment");
    order.commissionRuleType = text(commissionRuleContext.version.type || "disabled");
    order.commissionRuleSnapshot = clone(commissionRuleContext.version);
    for (const item of items) {
      item.commissionRuleVersionId = order.commissionRuleVersionId;
      item.commissionEligible = commissionRuleContext.version.type !== "disabled";
      item.commissionSnapshot = {
        ruleVersionId: order.commissionRuleVersionId,
        currencyCode: order.commissionCurrencyCode,
        categoryId: number(item.categoryId),
        customerCommissionRate: number(item.customerCommissionRate),
        rateScale: Math.round(number(item.customerCommissionRate) * 100000000)
      };
    }
  }
  ensureOrderLineIds(order);
  order.customerCommissionRate = orderCustomerCommissionRate(data, order);
  order.salesCommissionRate = orderSalesCommissionRate(data, order);

  const stockHistoryBeforeIds = stockHistoryIdSet(data);
  for (const item of items) {
    applyMobileStockDelta(data, item.goodsId, -number(item.quantity), {
      sourceType: "移动订单创建",
      sourceNo: order.orderNo,
      customer: order.customer,
      salesRep: order.salesRep,
      actor: order.submittedByName,
      remark: "移动端提交订单扣减库存"
    });
  }

  data.orders.unshift(order);
  appendMobileAuditLog(data, hydratedActor, order);
  return {
    order: orderDetail(order, data),
    orderNo: order.orderNo,
    goodsIds: [...new Set(items.map((item) => number(item.goodsId)).filter(Boolean))],
    stockHistoryIds: stockHistoryIdsAddedSince(data, stockHistoryBeforeIds),
    duplicate: false
  };
}

function restoreOrderStock(data, order = {}, context = {}) {
  if (!order.stockDeducted) return false;
  const quantities = orderGoodsQuantityMap(order.items || []);
  for (const [goodsId, quantity] of quantities.entries()) {
    applyMobileStockDelta(data, goodsId, number(quantity), {
      sourceType: text(context.sourceType || "移动订单删除"),
      sourceNo: order.orderNo,
      customer: order.customer,
      salesRep: order.salesRep,
      actor: context.actor || order.submittedByName || "",
      remark: text(context.remark || "移动端删除订单恢复库存")
    });
  }
  order.stockDeducted = false;
  return true;
}

function deleteMobileOrder(data, actor, orderNo) {
  applyMobileDefaults(data);
  const hydratedActor = actorWithCapabilities(data, actor);
  const index = (data.orders || []).findIndex((item) => text(item.orderNo) === text(orderNo));
  if (index < 0) throw userError("订单不存在或没有删除权限。", 404);
  const order = data.orders[index];
  if (!actorCanViewOrder(data, hydratedActor, order)) throw userError("订单不存在或没有删除权限。", 404);
  const blockReason = mobileOrderDeleteBlockReason(data, order);
  if (blockReason) throw userError(blockReason, 409);

  return applyDesktopOrderDeleteMutation(data, {
    orderNo: order.orderNo,
    reason: "移动端删除订单",
    actor: hydratedActor.displayName || hydratedActor.name,
    actorId: hydratedActor.id || null,
    moduleId: "mobileOrders"
  });
}

module.exports = {
  pricingTailIsProven,
  orderSalesCommissionRate,
  exactSalesCommissionForRecords,
  DEFAULT_MOBILE_PASSWORD,
  DEFAULT_MOBILE_PASSWORD_HASH,
  applyMobileDefaults,
  repairBusinessNoCounters,
  hashPassword,
  verifyPassword,
  verifyPasswordAsync,
  normalizeDataForMobile,
  refreshMobileActor,
  loginMobileUser,
  loginMobileUserAsync,
  mobileLoginSubject,
  mobileLoginAccounts,
  mobilePublicConfig,
  buildMobileCatalog,
  customersForActor,
  ordersForActor,
  orderDetail,
  returnsForActor,
  orderForActor,
  orderHasFinancialActivity,
  orderAccountingDate,
  orderPaymentMethodSummary,
  normalizedOrderPaymentRecords,
  ORDER_PAYMENT_METHODS,
  normalizeOrderPaymentTenders,
  paymentRecordTenders,
  paymentRecordPrepaymentDeduction,
  applyOrderPaymentMutation,
  applyDesktopOrderCreateMutation,
  normalizeDesktopOrderItems,
  applyDesktopOrderSaveMutation,
  applyDesktopOrderDeleteMutation,
  applyDesktopOrderRestoreMutation,
  applyDesktopOrderVoidMutation,
  applyDesktopCustomerSaveMutation,
  applyDesktopCustomerDeleteMutation,
  applyDesktopSalesRepSaveMutation,
  salesSalaryPeriodForData,
  applyDesktopSalesRepDeleteMutation,
  applyDesktopGoodsSaveMutation,
  applyDesktopGoodsDeleteMutation,
  applyDesktopGoodsCategorySaveMutation,
  applyDesktopGoodsCategoryDeleteMutation,
  applyDesktopGoodsCategoryMoveMutation,
  applyDesktopGoodsBatchUpdateMutation,
  applyDesktopGoodsBatchAddMutation,
  applyDesktopGoodsImportMutation,
  applyDesktopGoodsCategoryApplyMutation,
  applyDesktopGoodsOrderSyncMutation,
  applyDesktopCommissionSettleMutation,
  applyDesktopRateSettingMutation,
  applyDesktopConfigCacheSyncMutation,
  applyDesktopColumnVisibilityMutation,
  applyDesktopUserSaveMutation,
  applyDesktopUserResetPasswordMutation,
  applyDesktopUserChangePasswordMutation,
  applyDesktopUserDeleteMutation,
  applyDesktopRoleSaveMutation,
  applyDesktopRoleDeleteMutation,
  applyDesktopSystemRecordSaveMutation,
  applyDesktopSystemRecordDeleteMutation,
  applyDesktopDictionaryItemSaveMutation,
  applyDesktopDictionaryItemDeleteMutation,
  applyDesktopDictionaryItemMoveMutation,
  applyDesktopReturnSaveMutation,
  applyDesktopReturnAssociationConfirmMutation,
  applyDesktopReturnDeleteMutation,
  applyDesktopSampleSaveMutation,
  applyDesktopSampleDeleteMutation,
  applyDesktopInventorySaveMutation,
  applyDesktopInventorySubmitMutation,
  applyDesktopInventoryDeleteMutation,
  createMobileOrder,
  deleteMobileOrder
};
