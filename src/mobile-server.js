const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const selfsigned = require(path.join(__dirname, "..", "vendor", "mobile-security", "node_modules", "selfsigned"));
const x509 = require(path.join(__dirname, "..", "vendor", "mobile-security", "node_modules", "@peculiar/x509"));

const {
  loginMobileUserAsync,
  mobileLoginSubject,
  refreshMobileActor,
  mobileLoginAccounts,
  mobilePublicConfig,
  buildMobileCatalog,
  customersForActor,
  ordersForActor,
  orderDetail,
  returnsForActor,
  orderForActor,
  createMobileOrder,
  deleteMobileOrder
} = require("./shared/mobile-order");
const { qrSvg } = require("./shared/qr");
const { MOBILE_SUBMISSION_PROTOCOL, normalizedSubmission } = require("./shared/mobile-submission");
const { MOBILE_CLIENT_VERSION, assertMobileIdentity, localReceiverIdentity, identityHeaders } = require("./shared/mobile-identity");
const { canonicalGoodsDisplayName } = require("./shared/goods-name");

const DEFAULT_PORT = 8787;
const MAX_PORT = 8799;
const MOBILE_ROOT = path.join(__dirname, "mobile");
const MOBILE_STATIC_ALIASES = new Map([
  ["ui-motion.js", path.join(__dirname, "shared", "ui-motion.js")],
  ["ui-icons.js", path.join(__dirname, "shared", "ui-icons.js")],
  ["goods-name.js", path.join(__dirname, "shared", "goods-name.js")],
  ["goods-size.js", path.join(__dirname, "shared", "goods-size.js")],
  ["money.js", path.join(__dirname, "shared", "money.js")],
  ["money-wire.js", path.join(__dirname, "shared", "money-wire.js")],
  ["mobile-goods-order.js", path.join(__dirname, "shared", "mobile-goods-order.js")]
]);
const MOBILE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'";
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_LOCK_MS = 60 * 1000;
const LOGIN_ATTEMPT_TTL_MS = LOGIN_LOCK_MS;
const LOGIN_IP_RATE_LIMIT = 10;
const LOGIN_IP_RATE_WINDOW_MS = 60 * 1000;
const MAX_SESSIONS_PER_ACCOUNT = 3;
const SUGGESTION_RATE_LIMIT = 40;
const SUGGESTION_RATE_WINDOW_MS = 60 * 1000;
const ORDER_SUBMISSION_RATE_LIMIT = 20;
const ORDER_SUBMISSION_RATE_WINDOW_MS = 60 * 1000;
const SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
const MAP_CLEANUP_INTERVAL_MS = 60 * 1000;
const DEFAULT_MOBILE_ORDER_PAGE_SIZE = 30;
const DEFAULT_MOBILE_RETURN_PAGE_SIZE = 30;
const MOBILE_TLS_VALID_DAYS = 365;
const MOBILE_TLS_RENEW_BEFORE_DAYS = 30;
const MOBILE_TLS_RENEW_BEFORE_MS = MOBILE_TLS_RENEW_BEFORE_DAYS * 24 * 60 * 60 * 1000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};

function isPrivateIpv4(address) {
  const parts = String(address || "").split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isLinkLocalIpv4(address) {
  return String(address || "").startsWith("169.254.");
}

function isLikelyVirtualInterface(name) {
  const value = String(name || "").toLowerCase();
  return [
    "virtual",
    "vmware",
    "virtualbox",
    "vbox",
    "hyper-v",
    "vether",
    "docker",
    "wsl",
    "loopback",
    "tap",
    "tun",
    "tailscale",
    "zerotier",
    "vpn"
  ].some((token) => value.includes(token));
}

function interfaceScore(name, address) {
  const value = String(name || "").toLowerCase();
  let score = 100;
  if (value.includes("wi-fi") || value.includes("wifi") || value.includes("wlan") || value.includes("wireless") || value.includes("无线")) score -= 40;
  if (value.includes("ethernet") || value.includes("以太网") || value.includes("local area")) score -= 25;
  if (String(address).startsWith("192.168.")) score -= 15;
  if (String(address).startsWith("10.")) score -= 8;
  if (String(address).startsWith("172.")) score += 4;
  if (isLikelyVirtualInterface(name)) score += 200;
  return score;
}

function privateIpv4AddressEntries() {
  const candidates = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (!isPrivateIpv4(entry.address) || isLinkLocalIpv4(entry.address)) continue;
      candidates.push({
        address: entry.address,
        interfaceName: name,
        virtual: isLikelyVirtualInterface(name),
        score: interfaceScore(name, entry.address)
      });
    }
  }
  const preferred = candidates.filter((entry) => !entry.virtual);
  return (preferred.length ? preferred : candidates)
    .sort((left, right) => left.score - right.score || left.address.localeCompare(right.address, undefined, { numeric: true }))
    .map((entry, index) => ({
      address: entry.address,
      interfaceName: entry.interfaceName,
      recommended: index === 0
    }));
}

function statusPayload(serverState) {
  const identity = serverState.identity?.() || {};
  const addressEntries = privateIpv4AddressEntries();
  const urlEntries = serverState.port
    ? addressEntries.map((entry) => {
      const params = new URLSearchParams({ receiver: identity.receiverId || "", ledger: identity.ledgerIdentity || "", v: String(MOBILE_CLIENT_VERSION) });
      const url = `https://${entry.address}:${serverState.port}/mobile/?${params}`;
      return {
        ...entry,
        url,
        qrSvg: qrSvg(url)
      };
    })
    : [];
  const urls = urlEntries.map((entry) => entry.url);
  const primaryUrl = urlEntries[0]?.url || "";
  return {
    ...identity,
    running: Boolean(serverState.server && serverState.port),
    secure: true,
    port: serverState.port,
    urls,
    urlEntries,
    primaryUrl,
    qrSvg: urlEntries[0]?.qrSvg || "",
    certificateFingerprint: serverState.certificateFingerprint || "",
    certificateNotice: "手机首次访问时，请核对页面显示的 SHA-256 证书指纹后再继续。"
  };
}

async function sendJson(res, status, payload, extraHeaders = {}) {
  await res.assertMobileAuthorization?.();
  res.assertMobileIdentity?.();
  const body = JSON.stringify(res.moneyContext?.amountFormatVersion===2
    ? require('./shared/money-wire').envelope(payload,res.moneyContext.currencyCode) : payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": MOBILE_CSP,
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > 1024 * 1024) {
        settled = true;
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(Object.assign(new Error("Invalid JSON body."), { status: 400 }));
      }
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

function parseRequestUrl(req) {
  try {
    const url = new URL(req.url, `https://${req.headers.host || "localhost"}`);
    return { url, pathname: decodeURIComponent(url.pathname) };
  } catch (_error) {
    throw Object.assign(new Error("Invalid request URL."), { status: 400 });
  }
}

function serveStatic(req, res, pathname) {
  const relative = pathname === "/mobile/" || pathname === "/mobile"
    ? "index.html"
    : pathname.replace(/^\/mobile\/?/, "");
  const resolved = MOBILE_STATIC_ALIASES.get(relative) || path.resolve(MOBILE_ROOT, relative);
  const isAllowedAlias = [...MOBILE_STATIC_ALIASES.values()].includes(resolved);
  if (!resolved.startsWith(MOBILE_ROOT) && !isAllowedAlias) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(resolved, (error, data) => {
    if (error) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(resolved).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store",
      "Content-Security-Policy": MOBILE_CSP,
      "X-Content-Type-Options": "nosniff"
    });
    res.end(data);
  });
}

function bearerToken(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1] : "";
}

function atomicWriteSecurityFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, value, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

function certificateFingerprint256(cert) {
  try {
    return new crypto.X509Certificate(cert).fingerprint256 || "";
  } catch (_error) {
    return "";
  }
}

function validateMobileTlsCredentials({ key, cert, meta, addresses, now = Date.now() }) {
  if (!String(key || "").includes("PRIVATE KEY") || !String(cert || "").includes("CERTIFICATE")) return false;
  try {
    const certificate = new crypto.X509Certificate(cert);
    const privateKey = crypto.createPrivateKey(key);
    const validFrom = certificate.validFromDate?.getTime?.() ?? new Date(certificate.validFrom).getTime();
    const validTo = certificate.validToDate?.getTime?.() ?? new Date(certificate.validTo).getTime();
    const fingerprint = String(certificate.fingerprint256 || "");
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || validFrom > now || validTo - now <= MOBILE_TLS_RENEW_BEFORE_MS) return false;
    if (certificate.ca !== false || !certificate.checkPrivateKey(privateKey)) return false;
    if (!fingerprint || fingerprint.toUpperCase() !== String(meta?.fingerprint || "").toUpperCase()) return false;
    if (certificate.checkHost("localhost") !== "localhost") return false;
    for (const address of addresses || []) {
      if (certificate.checkIP(address) !== address) return false;
    }
    const parsed = new x509.X509Certificate(cert);
    const basicConstraints = parsed.getExtension(x509.BasicConstraintsExtension);
    const keyUsage = parsed.getExtension(x509.KeyUsagesExtension);
    const extendedKeyUsage = parsed.getExtension(x509.ExtendedKeyUsageExtension);
    const flags = keyUsage?.usages || 0;
    return basicConstraints?.ca === false
      && (flags & x509.KeyUsageFlags.digitalSignature) !== 0
      && (flags & x509.KeyUsageFlags.keyEncipherment) !== 0
      && (flags & x509.KeyUsageFlags.keyCertSign) === 0
      && extendedKeyUsage?.usages.includes(x509.ExtendedKeyUsage.serverAuth) === true;
  } catch (_error) {
    return false;
  }
}

async function ensureMobileTlsCredentials(securityRoot, addresses = []) {
  const root = path.resolve(securityRoot || path.join(os.tmpdir(), "business-manager-mobile-security"));
  const keyPath = path.join(root, "mobile-server-key.pem");
  const certPath = path.join(root, "mobile-server-cert.pem");
  const metaPath = path.join(root, "mobile-server-cert.json");
  const normalizedAddresses = [...new Set(["127.0.0.1", ...addresses].filter(Boolean))].sort();
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const existingAddresses = Array.isArray(meta.addresses) ? [...meta.addresses].sort() : [];
    if (JSON.stringify(existingAddresses) === JSON.stringify(normalizedAddresses)) {
      const key = fs.readFileSync(keyPath, "utf8");
      const cert = fs.readFileSync(certPath, "utf8");
      if (validateMobileTlsCredentials({ key, cert, meta, addresses: normalizedAddresses })) {
        return { key, cert, fingerprint: certificateFingerprint256(cert) };
      }
    }
  } catch (_error) {}

  const generated = await selfsigned.generate(
    [{ name: "commonName", value: "Business Manager Local Mobile" }],
    {
      notBeforeDate: new Date(),
      notAfterDate: new Date(Date.now() + MOBILE_TLS_VALID_DAYS * 86400000),
      keySize: 2048,
      algorithm: "sha256",
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
        { name: "extKeyUsage", serverAuth: true },
        {
          name: "subjectAltName",
          altNames: [
            { type: 2, value: "localhost" },
            ...normalizedAddresses.map((ip) => ({ type: 7, ip }))
          ]
        }
      ]
    }
  );
  atomicWriteSecurityFile(keyPath, generated.private);
  atomicWriteSecurityFile(certPath, generated.cert);
  const fingerprint = certificateFingerprint256(generated.cert) || generated.fingerprint || "";
  const meta = {
    generatedAt: new Date().toISOString(),
    addresses: normalizedAddresses,
    fingerprint
  };
  if (!validateMobileTlsCredentials({ key: generated.private, cert: generated.cert, meta, addresses: normalizedAddresses })) {
    throw new Error("移动端 HTTPS 证书生成后校验失败。");
  }
  atomicWriteSecurityFile(metaPath, JSON.stringify(meta, null, 2));
  return { key: generated.private, cert: generated.cert, fingerprint };
}

function positiveInteger(value, fallback = 0) {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function mobileNumber(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function mobileText(value) {
  return String(value ?? "").trim();
}

function mobilePaymentCashAmount(record = {}) {
  const explicit = record.cashAmount ?? record.actualAmount ?? record.actualPaidAmount;
  if (explicit !== undefined && explicit !== null && explicit !== "") return Math.max(0, mobileNumber(explicit));
  return Math.max(0, mobileNumber(record.amount) - mobileNumber(record.returnDeduction) - mobileNumber(record.commissionDeduction));
}

function mobilePaymentTotalAmount(record = {}) {
  return Math.max(
    mobileNumber(record.amount),
    mobilePaymentCashAmount(record) + mobileNumber(record.returnDeduction) + mobileNumber(record.commissionDeduction)
  );
}

function mobilePaymentCustomerCommission(record = {}) {
  if (Array.isArray(record.allocations)) {
    return record.allocations.reduce((sum, row) => sum + mobileNumber(row.commissionAmount), 0);
  }
  return (mobilePaymentCashAmount(record) + mobileNumber(record.commissionDeduction)) * mobileNumber(record.customerCommissionRate);
}

function mobileReturnCustomerCommission(row = {}) {
  if (Array.isArray(row.items) && row.items.some((item) => item.customerCommissionRate !== undefined)) {
    return row.items.reduce((sum, item) => sum + mobileNumber(item.amount) * mobileNumber(item.customerCommissionRate), 0);
  }
  return mobileNumber(row.deductionAmount) * mobileNumber(row.customerCommissionRate);
}

function buildMobileCommissionFallback(data, actor, period, pageValue = 1, pageSizeValue = 100) {
  const page = positiveInteger(pageValue, 1);
  const pageSize = positiveInteger(pageSizeValue, 100);
  if (!/^\d{4}-\d{2}$/.test(period) || actor?.type !== "customer") {
    return { rows: [], total: 0, page, pageSize, pageCount: 1, summary: { period, payable: 0, base: 0, commissionDeduction: 0, returnsAmount: 0, commission: 0, effectiveCommissionCount: 0, noCommissionCount: 0 } };
  }
  const orders = ordersForActor(data, actor);
  const financialOrders = orders.filter((order) => order.financialActive);
  const payable = financialOrders
    .filter((order) => mobileText(order.accountingDate || order.financialDate || order.date).slice(0, 7) === period)
    .reduce((sum, order) => sum + mobileNumber(order.payableAmount), 0);
  const payments = financialOrders.flatMap((order) => (order.paymentRecords || [])
    .filter((record) => mobilePaymentTotalAmount(record) > 0 || record.time)
    .filter((record) => mobileText(record.time || order.accountingDate || order.financialDate || order.date).slice(0, 7) === period)
    .map((record) => ({ order, record })));
  const returns = returnsForActor(data, actor).filter((row) => mobileText(row.date).slice(0, 7) === period);
  const base = payments.reduce((sum, { record }) => sum + mobilePaymentCashAmount(record) + mobileNumber(record.commissionDeduction), 0);
  const commissionDeduction = payments.reduce((sum, { record }) => sum + mobileNumber(record.commissionDeduction), 0);
  const returnsAmount = returns.reduce((sum, row) => sum + mobileNumber(row.deductionAmount), 0);
  const paymentCommission = payments.reduce((sum, { record }) => {
    return sum + mobilePaymentCustomerCommission(record);
  }, 0);
  const returnCommission = returns.reduce((sum, row) => sum + mobileReturnCustomerCommission(row), 0);
  const rows = payments.map(({ order, record }) => ({
    time: record.time || order.accountingDate || order.financialDate || order.date || "",
    orderNo: order.orderNo || "",
    amount: mobilePaymentTotalAmount(record),
    method: record.method || record.source || "unsettled",
    label: "Effective commission"
  }));
  const result = pagedArray(rows, page, pageSize);
  return {
    rows: result.rows,
    total: result.total ?? rows.length,
    page: result.page || page,
    pageSize: result.pageSize || pageSize,
    pageCount: result.pageCount || Math.max(1, Math.ceil(rows.length / pageSize)),
    summary: {
      period,
      payable,
      base,
      commissionDeduction,
      returnsAmount,
      commission: paymentCommission - returnCommission,
      effectiveCommissionCount: payments.filter(({ record }) => mobilePaymentCustomerCommission(record) !== 0).length,
      noCommissionCount: payments.filter(({ record }) => mobilePaymentCustomerCommission(record) === 0).length
    }
  };
}

function pagedArray(rows = [], pageValue = 0, pageSizeValue = 0) {
  const page = positiveInteger(pageValue, 0);
  const pageSize = positiveInteger(pageSizeValue, 0);
  if (!page || !pageSize) return { rows, paged: false };
  const safePageSize = Math.min(200, pageSize);
  const total = rows.length;
  const pageCount = Math.max(1, Math.ceil(total / safePageSize));
  const currentPage = Math.min(page, pageCount);
  const start = (currentPage - 1) * safePageSize;
  return {
    rows: rows.slice(start, start + safePageSize),
    paged: true,
    total,
    page: currentPage,
    pageSize: safePageSize,
    pageCount
  };
}

function mobileOrderListSummary(order) {
  if (order?.detailsDeferred === true) return order;
  const keys = ['id','orderNo','date','accountingDate','financialDate','financialActive','customer','customerId','salesRep','quantity',
    'orderAmount','payableAmount','paidAmount','arrearsAmount','returnReceivableReduction','status','canDelete','deleteBlockReason',
    'currencyCode','commissionCurrencyCode','amountFormatVersion','pricingVersion'];
  const itemPreviews = (Array.isArray(order?.items) ? order.items : []).map(item => {
    const itemName = item?.itemName || item?.goodsName || item?.goods?.name || item?.name || '';
    return {
      itemName: canonicalGoodsDisplayName({
        itemName: item?.itemName || item?.name,
        goodsName: item?.goodsName || item?.goods?.name || item?.name || itemName,
        categoryName: item?.categoryName || item?.categoryPath || item?.goods?.categoryName || item?.goods?.categoryPath
      }),
      size: String(item?.size || item?.goods?.size || '').trim(),
      color: String(item?.color || item?.goods?.color || '').trim()
    };
  }).filter(item => item.itemName).slice(0, 5);
  const visibleItemPreviews = itemPreviews.slice(0, 4);
  const itemPreviewMore = (Array.isArray(order?.items) ? order.items.length : 0) > visibleItemPreviews.length;
  const itemNamesPreview = visibleItemPreviews.map(item => item.itemName).join(' · ') + (itemPreviewMore ? ' …' : '');
  return { ...Object.fromEntries(keys.filter(key => Object.hasOwn(order, key)).map(key => [key, order[key]])),
    itemPreviews: visibleItemPreviews, itemPreviewMore, itemNamesPreview, detailsDeferred: true };
}

async function queryMobileOrdersPayloadFromDb({ queryDatabaseList, getState, actor, filters = {}, page = 0, pageSize = 0, summaryOnly = false }) {
  if (typeof queryDatabaseList !== "function") return null;
  const state = getState();
  const queryPage = positiveInteger(page, 1);
  const queryPageSize = positiveInteger(pageSize, DEFAULT_MOBILE_ORDER_PAGE_SIZE);
  const dbResult = await queryDatabaseList({ module: "mobileOrders", actor, page: queryPage, pageSize: queryPageSize, filters, ...(summaryOnly ? { summaryOnly: true } : {}) });
  return {
    orders: (dbResult.rows || []).map((order) => summaryOnly
      ? mobileOrderListSummary(order.detailsDeferred ? order : orderDetail(order, state)) : orderDetail(order, state)),
    total: dbResult.total || 0,
    page: dbResult.page || queryPage,
    pageSize: dbResult.pageSize || queryPageSize,
    pageCount: dbResult.pageCount || 1,
    source: dbResult.source,
    engine: dbResult.engine
  };
}

function requestAddress(req) {
  return String(req.socket?.remoteAddress || req.connection?.remoteAddress || "").replace(/^::ffff:/, "");
}

function loginAttemptKey(req, body = {}) {
  return [
    requestAddress(req),
    String(body.loginType || "customer").trim(),
    String(body.account || "").trim().toLowerCase()
  ].join("|");
}

function loginLockedError(until) {
  const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
  const error = new Error(`登录失败次数过多，请 ${seconds} 秒后再试。`);
  error.status = 429;
  error.retryAfter = seconds;
  return error;
}

function assertIpLoginAllowed(req, buckets) {
  const key = requestAddress(req);
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || now - current.startedAt >= LOGIN_IP_RATE_WINDOW_MS) {
    buckets.set(key, { count: 1, startedAt: now });
    return;
  }
  if (current.count >= LOGIN_IP_RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((current.startedAt + LOGIN_IP_RATE_WINDOW_MS - now) / 1000));
    const error = new Error(`登录请求过于频繁，请 ${retryAfter} 秒后再试。`);
    error.status = 429;
    error.retryAfter = retryAfter;
    throw error;
  }
  current.count += 1;
}

function mobileDatabaseUnavailableError(scope, error) {
  if ([401, 403].includes(error?.status) || error?.code === "MOBILE_READ_CONTEXT_CHANGED" || error?.code === "MOBILE_IDENTITY_MISMATCH") return error;
  console.warn(`Mobile ${scope} database query failed:`, error.message);
  const next = new Error("数据库暂时不可用，请稍后重试。");
  next.status = 503;
  next.localizedKey = "databaseUnavailable";
  return next;
}

function assertLoginAllowed(req, body, attempts) {
  const key = loginAttemptKey(req, body);
  const record = attempts.get(key);
  const now = Date.now();
  if (record?.lockedUntil && record.lockedUntil > now) throw loginLockedError(record.lockedUntil);
  if (record?.lockedUntil || (record?.updatedAt && now - record.updatedAt > LOGIN_ATTEMPT_TTL_MS)) attempts.delete(key);
  return key;
}

function recordLoginFailure(attempts, key) {
  const now = Date.now();
  const current = attempts.get(key) || { count: 0, lockedUntil: 0, updatedAt: now };
  const next = { count: current.count + 1, lockedUntil: 0, updatedAt: now };
  if (next.count >= LOGIN_FAILURE_LIMIT) next.lockedUntil = now + LOGIN_LOCK_MS;
  attempts.set(key, next);
  if (next.lockedUntil) throw loginLockedError(next.lockedUntil);
}

function clearLoginFailure(attempts, key) {
  attempts.delete(key);
}

function assertSuggestionAllowed(req, buckets) {
  const key = requestAddress(req);
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || now - current.startedAt > SUGGESTION_RATE_WINDOW_MS) {
    buckets.set(key, { count: 1, startedAt: now });
    return;
  }
  current.count += 1;
  if (current.count > SUGGESTION_RATE_LIMIT) {
    const error = new Error("账号联想请求过于频繁，请稍后再试。");
    error.status = 429;
    error.retryAfter = Math.max(1, Math.ceil((current.startedAt + SUGGESTION_RATE_WINDOW_MS - now) / 1000));
    throw error;
  }
}

function assertOrderSubmissionAllowed(actor, buckets) {
  const key = actorSessionKey(actor);
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || now - current.startedAt >= ORDER_SUBMISSION_RATE_WINDOW_MS) {
    buckets.set(key, { count: 1, startedAt: now });
    return;
  }
  if (current.count >= ORDER_SUBMISSION_RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((current.startedAt + ORDER_SUBMISSION_RATE_WINDOW_MS - now) / 1000));
    const error = new Error(`下单请求过于频繁，请 ${retryAfter} 秒后再试。`);
    error.status = 429;
    error.retryAfter = retryAfter;
    throw error;
  }
  current.count += 1;
}

function createSessionRecord(actor, previous = null, now = Date.now(), credentialMarker = "", authorizationFingerprint = "") {
  return {
    sessionId: previous?.sessionId || crypto.randomUUID(),
    controller: previous?.controller || new AbortController(),
    identity: previous?.identity || null,
    actor,
    createdAt: Number(previous?.createdAt || now),
    lastSeen: now,
    credentialMarker: credentialMarker || previous?.credentialMarker || "",
    authorizationFingerprint: authorizationFingerprint || previous?.authorizationFingerprint || ""
  };
}

function invalidateMobileSession(sessions, token, reason = sessionExpiredError()) {
  sessions.get(token)?.controller?.abort(reason);
  sessions.delete(token);
}

function actorSessionKey(actor = {}) {
  return `${String(actor.type || "").trim()}|${String(actor.id || actor.username || actor.name || "").trim().toLowerCase()}`;
}

function enforceSessionLimit(sessions, actor) {
  const key = actorSessionKey(actor);
  const matches = [...sessions.entries()]
    .filter(([, record]) => actorSessionKey(sessionActor(record)) === key)
    .sort((left, right) => Number(left[1]?.createdAt || 0) - Number(right[1]?.createdAt || 0));
  while (matches.length >= MAX_SESSIONS_PER_ACCOUNT) {
    const [oldestToken] = matches.shift();
    invalidateMobileSession(sessions, oldestToken);
  }
}

function sessionActor(record) {
  return record?.actor || record || null;
}

function actorCredentialMarker(data = {}, actor = {}) {
  const type = String(actor.type || "").trim();
  const id = Number(actor.id || 0);
  const list = type === "user" ? data.users || [] : type === "salesRep" ? data.salesReps || [] : data.customers || [];
  const record = list.find((item) => id > 0 && Number(item.id) === id)
    || list.find((item) => String(item.username || item.name || "").trim().toLowerCase() === String(actor.username || actor.name || "").trim().toLowerCase());
  if (!record) return "";
  return String(type === "user" ? record.password : record.mobilePasswordHash || "");
}

function mobileAccessFingerprint(actor = {}) {
  return crypto.createHash("sha256").update(JSON.stringify([
    actorSessionKey(actor), actor.name, actor.username, actor.isAdmin === true,
    [...(actor.permissions || [])].sort(), actor.salesRepScope === null ? null : [...(actor.salesRepScope || [])].sort(),
    actor.capabilities || {}
  ])).digest("hex");
}

async function authenticationData(getState, provider, actor = {}) {
  if (typeof provider !== "function") return getState();
  const data = await provider({ type: actor.type, account: actor.username || actor.name || actor.account || "", actorId: actor.id || actor.actorId || 0 });
  if (!data || typeof data !== "object") throw sessionExpiredError();
  return data;
}

function captureMobileSession(req, sessions, getState, actor, getAuthenticationState) {
  const token = bearerToken(req), record = sessions.get(token);
  if (!record?.sessionId || !record.controller) throw sessionExpiredError();
  const sessionId = record?.sessionId, credentialMarker = record?.credentialMarker;
  const fingerprint = mobileAccessFingerprint(actor);
  const assertCurrent = async () => {
    const current = sessions.get(token);
    if (!current || current.sessionId !== sessionId || sessionIsExpired(current)) throw sessionExpiredError();
    const data = await authenticationData(getState, getAuthenticationState, current.actor);
    if (sessions.get(token)?.sessionId !== sessionId) throw sessionExpiredError();
    if (!credentialMarker || actorCredentialMarker(data, current.actor) !== credentialMarker) throw sessionExpiredError();
    const fresh = refreshMobileActor(data, current.actor);
    if (mobileAccessFingerprint(fresh) !== fingerprint) {
      throw Object.assign(new Error("账号权限已变化，请刷新后重新查询。"), { code: "MOBILE_READ_CONTEXT_CHANGED", status: 409 });
    }
    return fresh;
  };
  assertCurrent.authority = Object.freeze({ type: "mobile", actor: Object.freeze({ type: actor.type, id: Number(actor.id) }),
    credentialFingerprint: crypto.createHash("sha256").update(String(credentialMarker)).digest("hex"),
    authorizationFingerprint: record.authorizationFingerprint });
  assertCurrent.sessionGeneration = sessionId;
  assertCurrent.signal = record.controller.signal;
  return assertCurrent;
}

function sessionIsExpired(record, now = Date.now()) {
  if (!record) return true;
  if (record.controller?.signal.aborted) return true;
  if (!record.actor) return false;
  const createdAt = Number(record.createdAt || now);
  const lastSeen = Number(record.lastSeen || createdAt);
  return now - createdAt > SESSION_ABSOLUTE_TTL_MS || now - lastSeen > SESSION_IDLE_TTL_MS;
}

function sessionExpiredError() {
  const error = new Error("登录已过期，请重新登录。");
  error.status = 401;
  error.localizedKey = "loginExpired";
  return error;
}

function cleanupMobileServerMaps({ sessions, loginAttempts, loginIpBuckets, suggestionBuckets, orderSubmissionBuckets }, now = Date.now()) {
  for (const [token, record] of sessions.entries()) {
    if (sessionIsExpired(record, now)) invalidateMobileSession(sessions, token);
  }
  for (const [key, record] of loginAttempts.entries()) {
    const lockedExpired = record?.lockedUntil && record.lockedUntil <= now;
    const stale = !record?.lockedUntil && record?.updatedAt && now - record.updatedAt > LOGIN_ATTEMPT_TTL_MS;
    if (lockedExpired || stale) loginAttempts.delete(key);
  }
  for (const [key, bucket] of suggestionBuckets.entries()) {
    if (!bucket?.startedAt || now - bucket.startedAt > SUGGESTION_RATE_WINDOW_MS) suggestionBuckets.delete(key);
  }
  for (const [key, bucket] of loginIpBuckets.entries()) {
    if (!bucket?.startedAt || now - bucket.startedAt > LOGIN_IP_RATE_WINDOW_MS) loginIpBuckets.delete(key);
  }
  for (const [key, bucket] of orderSubmissionBuckets.entries()) {
    if (!bucket?.startedAt || now - bucket.startedAt > ORDER_SUBMISSION_RATE_WINDOW_MS) orderSubmissionBuckets.delete(key);
  }
}

async function requireActor(req, sessions, getState, identity = null, getAuthenticationState = null) {
  const token = bearerToken(req);
  const record = token ? sessions.get(token) : null;
  const actor = sessionActor(record);
  if (!actor) {
    const error = new Error("请先登录。");
    error.status = 401;
    error.localizedKey = "loginExpired";
    throw error;
  }
  if (sessionIsExpired(record)) {
    invalidateMobileSession(sessions, token);
    throw sessionExpiredError();
  }
  try {
    if (identity) assertMobileIdentity(record.identity || {}, identity);
    const state = await authenticationData(getState, getAuthenticationState, actor);
    if (sessions.get(token)?.sessionId !== record.sessionId) throw sessionExpiredError();
    const currentMarker = actorCredentialMarker(state, actor);
    if (!currentMarker || currentMarker !== String(record?.credentialMarker || "")) throw sessionExpiredError();
    const refreshed = refreshMobileActor(state, actor);
    const subject = mobileLoginSubject(state, { loginType: refreshed.type, account: refreshed.username || refreshed.name });
    sessions.set(token, createSessionRecord(refreshed, record, Date.now(), currentMarker, subject.fingerprint));
    return refreshed;
  } catch (error) {
    if (token) invalidateMobileSession(sessions, token, error);
    throw error;
  }
}

async function listenOnAvailablePort(server, startPort = DEFAULT_PORT, listenHost = "0.0.0.0") {
  for (let port = startPort; port <= MAX_PORT; port += 1) {
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          server.off("error", onError);
          server.off("listening", onListening);
        };
        const finish = (handler, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          handler(value);
        };
        const onError = (error) => {
          finish(reject, error);
        };
        const onListening = () => {
          finish(resolve);
        };
        const timer = setTimeout(() => {
          const error = new Error(`Timed out while listening on mobile server port ${port}.`);
          error.code = "ETIMEDOUT";
          try {
            server.close();
          } catch (_closeError) {}
          finish(reject, error);
        }, 1500);
        timer.unref?.();
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, listenHost);
      });
      return server.address().port;
    } catch (error) {
      try {
        if (server.listening) server.close();
      } catch (_closeError) {}
      if (!["EADDRINUSE", "ETIMEDOUT"].includes(error.code) || port === MAX_PORT) throw error;
    }
  }
  throw new Error("没有可用的移动端服务端口。");
}

function createMobileServer({ getState, getAuthenticationState, queryLoginAccounts, queryDatabaseList, queryDatabaseDetail, onQuery, mutateState, saveState, onStateChanged, onMobileEvent, isFeatureEnabled, securityRoot, installationId, appVersion, listenPort = DEFAULT_PORT, listenHost = "0.0.0.0" } = {}) {
  const receiver = localReceiverIdentity(securityRoot || path.join(process.env.BUSINESS_MANAGER_USER_DATA || os.tmpdir(), "mobile-security"), installationId);
  function identity() {
    const data = getState();
    const ledgerIdentity = String(data?.settings?.mobileLedgerIdentity || receiver.fallbackLedger);
    const receiverId = receiver.receiverId;
    return { receiverId, ledgerIdentity, companyName: mobilePublicConfig(data, { appVersion }).companyName,
      connectionCode: crypto.createHash("sha256").update(receiverId + ":" + ledgerIdentity).digest("hex").slice(0, 8).toUpperCase(),
      minimumClientVersion: MOBILE_CLIENT_VERSION, submissionProtocol: MOBILE_SUBMISSION_PROTOCOL };
  }
  const catalog = (actor) => ({ ...buildMobileCatalog(getState(), actor, { includeGoods: false, includeCustomers: false }), ...identity() });
  const sessions = new Map();
  const pendingLogins = new Set();
  const loginAttempts = new Map();
  const loginIpBuckets = new Map();
  const suggestionBuckets = new Map();
  const orderSubmissionBuckets = new Map();
  const serverState = { server: null, port: null, certificateFingerprint: "", identity };
  let cleanupTimer = null;

  function mobileFeatureEnabled() {
    return typeof isFeatureEnabled !== "function" || isFeatureEnabled("mobile") !== false;
  }

  function assertMobileFeatureEnabled() {
    if (mobileFeatureEnabled()) return;
    const error = new Error("当前卡密未包含移动端功能。");
    error.status = 403;
    error.localizedKey = "mobileFeatureDisabled";
    throw error;
  }

  async function route(req, res) {
    try {
      cleanupMobileServerMaps({ sessions, loginAttempts, loginIpBuckets, suggestionBuckets, orderSubmissionBuckets });
      const { url, pathname } = parseRequestUrl(req);
      const requestIdentity = identity();
      const currentData=getState();
      if(currentData?.settings?.amountFormatVersion===2) {
        res.moneyContext={amountFormatVersion:2,currencyCode:require('./shared/money').currencyFromConfig(currentData).code};
        if(/^\/mobile\/(?:catalog|customers|orders|order-submissions|returns|commission|customer-funds)(?:\/|$)/.test(pathname)
          && req.headers['x-mobile-money-format']!=='2') throw Object.assign(new Error('账本金额格式已升级，请刷新移动页面后重试。'),{code:'MOBILE_MONEY_UPGRADE_REQUIRED',localizedKey:'mobileUpgradeRequired',status:426});
      }
      requestIdentity.moneyProtocolVersion=Number(req.headers['x-mobile-money-format'] || 1);
      res.assertMobileIdentity = () => assertMobileIdentity(requestIdentity, identity());
      Object.entries(identityHeaders(requestIdentity)).forEach(([name, value]) => res.setHeader(name, value));
      if (req.method === "GET" && pathname === "/mobile") {
        res.writeHead(308, { Location: "/mobile/" + url.search, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (req.method === "GET" && pathname === "/mobile/status") {
        await sendJson(res, 200, { ...statusPayload(serverState), featureEnabled: mobileFeatureEnabled() });
        return;
      }
      assertMobileFeatureEnabled();
      if (req.method === "GET" && pathname === "/mobile/public-config") {
        await sendJson(res, 200, { ...mobilePublicConfig(getState(), { appVersion }), ...requestIdentity });
        return;
      }
      const isStatic = req.method === "GET" && ["/mobile/", "/mobile/mobile.css", "/mobile/workspace.css", "/mobile/mobile.js", "/mobile/ui-motion.js", "/mobile/ui-icons.js", "/mobile/goods-name.js", "/mobile/goods-size.js", "/mobile/mobile-goods-order.js", "/mobile/money.js", "/mobile/money-wire.js"].includes(pathname);
      if (!isStatic) {
        const binding = { receiverId: String(req.headers["x-mobile-receiver-id"] || ""), ledgerIdentity: String(req.headers["x-mobile-ledger-id"] || "") };
        assertMobileIdentity(binding, requestIdentity);
      }
      if (req.method === "GET" && pathname === "/mobile/auth/accounts") {
        assertSuggestionAllowed(req, suggestionBuckets);
        const query = (url.searchParams.get("q") || "").trim();
        const requestedType = url.searchParams.get("type");
        const type = ["salesRep", "user"].includes(requestedType) ? requestedType : "customer";
        const accounts = !query ? [] : typeof queryLoginAccounts === "function"
          ? await queryLoginAccounts({ type, query })
          : mobileLoginAccounts(getState(), url.searchParams.get("type"), url.searchParams.get("q"));
        await sendJson(res, 200, {
          accounts: (Array.isArray(accounts) ? accounts : []).filter(value => typeof value === "string").slice(0, 20)
        });
        return;
      }
      if (req.method === "POST" && pathname === "/mobile/auth/login") {
        if (getState()?.settings?.initialAdminSetupRequired === true) {
          const error = new Error("请先在桌面端完成管理员账号设置。");
          error.status = 503;
          error.localizedKey = "initialAdminSetupRequired";
          throw error;
        }
        const body = await readBody(req);
        assertMobileIdentity(body, requestIdentity);
        if (!Number.isSafeInteger(Number(body.clientVersion)) || Number(body.clientVersion) < MOBILE_CLIENT_VERSION) { await sendJson(res, 426, { code: "MOBILE_UPGRADE_REQUIRED", error: "请刷新移动页面后重新登录。" }); return; }
        assertIpLoginAllowed(req, loginIpBuckets);
        const attemptKey = assertLoginAllowed(req, body, loginAttempts);
        if (pendingLogins.size >= 64) throw Object.assign(new Error("登录请求过多，请稍后重试。"), { status: 429 });
        const pendingLogin = { subject: { type: body.loginType === "user" ? "user" : body.loginType === "salesRep" ? "salesRep" : "customer", name: String(body.account || ""), id: 0 }, revoked: false };
        pendingLogins.add(pendingLogin);
        let actor;
        try {
          const loginData = await authenticationData(getState, getAuthenticationState, pendingLogin.subject);
          if (pendingLogin.revoked) throw sessionExpiredError();
          const authenticating = loginMobileUserAsync(loginData, body);
          // The shared login applies the documented mobile defaults synchronously.
          pendingLogin.subject = mobileLoginSubject(loginData, body);
          actor = await authenticating;
          const freshData = await authenticationData(getState, getAuthenticationState, actor);
          const freshSubject = mobileLoginSubject(freshData, body);
          if (pendingLogin.revoked || !pendingLogin.subject.fingerprint || freshSubject.fingerprint !== pendingLogin.subject.fingerprint) throw sessionExpiredError();
          assertMobileFeatureEnabled();
          actor = refreshMobileActor(freshData, actor);
          pendingLogin.credentialMarker = actorCredentialMarker(freshData, actor);
          clearLoginFailure(loginAttempts, attemptKey);
        } catch (error) {
          if (error.status === 401 || error.status === 403) recordLoginFailure(loginAttempts, attemptKey);
          throw error;
        } finally { pendingLogins.delete(pendingLogin); }
        const token = crypto.randomBytes(24).toString("hex");
        assertMobileIdentity(requestIdentity, identity());
        enforceSessionLimit(sessions, actor);
        sessions.set(token, { ...createSessionRecord(actor, null, Date.now(), pendingLogin.credentialMarker, pendingLogin.subject.fingerprint), identity: requestIdentity });
        onMobileEvent?.({
          type: "mobile-login",
          time: new Date().toISOString(),
          actorType: actor.type,
          actorName: actor.displayName || actor.name || actor.username || ""
        });
        await sendJson(res, 200, { token, actor, ...requestIdentity, catalog: catalog(actor) });
        return;
      }
      if (req.method === "GET" && [
        "/mobile/", "/mobile/mobile.css", "/mobile/workspace.css", "/mobile/mobile.js", "/mobile/ui-motion.js", "/mobile/ui-icons.js", "/mobile/goods-name.js", "/mobile/goods-size.js", "/mobile/mobile-goods-order.js", "/mobile/money.js", "/mobile/money-wire.js"
      ].includes(pathname)) {
        serveStatic(req, res, pathname);
        return;
      }

      if (req.method === "POST" && pathname === "/mobile/auth/logout") {
        const token = bearerToken(req);
        const actor = await requireActor(req, sessions, getState, requestIdentity, getAuthenticationState);
        invalidateMobileSession(sessions, token);
        onMobileEvent?.({
          type: "mobile-logout",
          time: new Date().toISOString(),
          actorType: actor.type,
          actorName: actor.displayName || actor.name || actor.username || ""
        });
        await sendJson(res, 200, { loggedOut: true });
        return;
      }

      const actor = await requireActor(req, sessions, getState, requestIdentity, getAuthenticationState);
      const assertSessionCurrent = captureMobileSession(req, sessions, getState, actor, getAuthenticationState);
      const assertRequestCurrent = async () => {
        assertMobileIdentity(requestIdentity, identity());
        assertMobileFeatureEnabled();
        const fresh = await assertSessionCurrent();
        assertMobileIdentity(requestIdentity, identity());
        assertMobileFeatureEnabled();
        return fresh;
      };
      res.assertMobileAuthorization = assertRequestCurrent;
      const trustedContext = { authority: assertSessionCurrent.authority, sessionGeneration: assertSessionCurrent.sessionGeneration,
        signal: assertSessionCurrent.signal, assertCurrent: assertRequestCurrent };
      res.mobileSessionSignal = trustedContext.signal;
      const queryList = typeof onQuery === "function" ? options => onQuery("list", options, trustedContext) : queryDatabaseList;
      const queryDetail = typeof onQuery === "function" ? options => onQuery("detail", options, trustedContext) : queryDatabaseDetail;
      if(req.method==='GET' && pathname==='/mobile/customer-funds') {
        if(actor.type!=='customer') throw Object.assign(new Error('移动客户只能查看本人客户资金。'),{status:403,code:'FORBIDDEN'});
        if(typeof queryList!=='function')throw mobileDatabaseUnavailableError('customer funds',new Error('SQLite query required'));
        const result=await queryList({module:'mobileCustomerFunds',actor,identity:requestIdentity,page:positiveInteger(url.searchParams.get('page'),1),pageSize:20,filters:{view:url.searchParams.get('view')}});
        await sendJson(res,200,result);return;
      }
      if (req.method === "GET" && pathname === "/mobile/catalog") {
        await sendJson(res, 200, catalog(actor));
        return;
      }
      if (req.method === "GET" && pathname === "/mobile/catalog/goods") {
        if (!actor.capabilities?.canOrder) {
          await sendJson(res, 200, { goods: [], total: 0, page: 1, pageSize: 30, pageCount: 1, colors: [] });
          return;
        }
        const page = positiveInteger(url.searchParams.get("page"), 1);
        const pageSize = positiveInteger(url.searchParams.get("pageSize"), 30);
        const filters = {
          search: url.searchParams.get("search") || "",
          color: url.searchParams.get("color") || "",
          categoryIds: url.searchParams.get("categoryIds") || "",
          goodsIds: url.searchParams.get("goodsIds") || ""
        };
        if (typeof queryList === "function") {
          try {
            const dbResult = await queryList({ module: "mobileCatalogGoods", actor, page, pageSize, filters });
            await sendJson(res, 200, {
              goods: dbResult.rows || [],
              total: dbResult.total || 0,
              page: dbResult.page || page,
              pageSize: dbResult.pageSize || pageSize,
              pageCount: dbResult.pageCount || 1,
              colors: dbResult.summary?.colors || [],
              source: dbResult.source,
              engine: dbResult.engine
            });
            return;
          } catch (error) {
            throw mobileDatabaseUnavailableError("catalog goods", error);
          }
        }
        const catalog = buildMobileCatalog(getState(), actor);
        const normalizedSearch = filters.search.trim().toLowerCase();
        const categoryIdSet = new Set(filters.categoryIds.split(",").map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0));
        const goodsIdSet = new Set(filters.goodsIds.split(",").map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0));
        const filtered = (catalog.goods || []).filter((item) => {
          if (goodsIdSet.size && !goodsIdSet.has(Number(item.id))) return false;
          if (categoryIdSet.size && !categoryIdSet.has(Number(item.categoryId))) return false;
          if (filters.color && item.color !== filters.color) return false;
          if (!normalizedSearch) return true;
          return [item.name, item.size, item.color, item.categoryName].some((value) => String(value || "").toLowerCase().includes(normalizedSearch));
        });
        const colors = [...new Set((catalog.goods || [])
          .filter((item) => {
            if (categoryIdSet.size && !categoryIdSet.has(Number(item.categoryId))) return false;
            if (!normalizedSearch) return true;
            return [item.name, item.size, item.color, item.categoryName].some((value) => String(value || "").toLowerCase().includes(normalizedSearch));
          })
          .map((item) => String(item.color || "").trim())
          .filter(Boolean))].slice(0, 24);
        const result = pagedArray(filtered, page, pageSize);
        await sendJson(res, 200, {
          goods: result.rows,
          total: result.total ?? filtered.length,
          page: result.page || page,
          pageSize: result.pageSize || pageSize,
          pageCount: result.pageCount || Math.max(1, Math.ceil(filtered.length / pageSize)),
          colors
        });
        return;
      }
      if (req.method === "GET" && pathname === "/mobile/customers") {
        if (typeof queryList === "function") {
          const page = positiveInteger(url.searchParams.get("page"), 1);
          const pageSize = positiveInteger(url.searchParams.get("pageSize"), 500);
          const filters = { search: url.searchParams.get("search") || "", customerId: url.searchParams.get("customerId") || "",
            segment: url.searchParams.get('segment') || '', sort: url.searchParams.get('sort') || '' };
          try {
            const dbResult = await queryList({ module: "mobileCustomers", actor, page, pageSize, filters, includeDetails: url.searchParams.get('includeDetails') !== '0' });
            await sendJson(res, 200, {
              customers: dbResult.rows || [],
              total: dbResult.total || 0,
              page: dbResult.page || page,
              pageSize: dbResult.pageSize || pageSize,
              pageCount: dbResult.pageCount || 1,
              summary: dbResult.summary || {},
              source: dbResult.source,
              engine: dbResult.engine
            });
            return;
          } catch (error) {
            throw mobileDatabaseUnavailableError("customers", error);
          }
        }
        const customers = customersForActor(getState(), actor).filter(row => !url.searchParams.has("customerId") || Number(row.id) === Number(url.searchParams.get("customerId")));
        const currencies = [...new Set(customers.map(row => row.currencyCode).filter(Boolean))];
        const multipleCurrencies = currencies.length > 1 || customers.some(row => row.multipleCurrencies);
        await sendJson(res, 200, { customers, total: customers.length, summary: { total: customers.length,
          owingCustomers: customers.filter(row => Number(row.arrearsAmount) > 0).length,
          arrearsAmount: !multipleCurrencies ? customers.reduce((sum, row) => sum + Number(row.arrearsAmount || 0), 0) : null,
          currencyCode: currencies.length === 1 ? currencies[0] : res.moneyContext?.currencyCode, multipleCurrencies } });
        return;
      }
      if (req.method === "GET" && pathname === "/mobile/orders") {
        const summaryOnly = url.searchParams.get('summaryOnly') === '1';
        const page = positiveInteger(url.searchParams.get("page"), 1);
        const pageSize = positiveInteger(url.searchParams.get("pageSize"), DEFAULT_MOBILE_ORDER_PAGE_SIZE);
        const filters = {
          search: url.searchParams.get("search") || "",
          startDate: url.searchParams.get("startDate") || "",
          endDate: url.searchParams.get("endDate") || ""
        };
        if (url.searchParams.has('customerId')) {
          const customerId = Number(url.searchParams.get('customerId'));
          if (!Number.isSafeInteger(customerId) || customerId <= 0) { await sendJson(res, 400, { message: 'Invalid customer identifier' }); return; }
          filters.customerId = customerId;
          filters.customerOrderStatus = url.searchParams.get('customerOrderStatus') || '';
        }
        if (typeof queryList === "function") {
          try {
            const payload = await queryMobileOrdersPayloadFromDb({ queryDatabaseList: queryList, getState, actor, filters, page, pageSize, summaryOnly });
            await sendJson(res, 200, payload);
            return;
          } catch (error) {
            throw mobileDatabaseUnavailableError("orders", error);
          }
        }
        const normalizedSearch = String(filters.search || "").trim().toLowerCase();
        const selectedCustomer = filters.customerId ? customersForActor(getState(), actor).find(row => Number(row.id) === filters.customerId) : null;
        const fallbackRows = ordersForActor(getState(), actor).filter((order) => {
          if (filters.customerId && (!selectedCustomer || String(order.customer).trim() !== String(selectedCustomer.name).trim())) return false;
          if (filters.customerOrderStatus === 'arrears' && (!order.financialActive || Number(order.arrearsAmount || 0) <= 0)) return false;
          if (filters.customerOrderStatus === 'pending' && order.financialActive) return false;
          const date = String(order.date || "").slice(0, 10);
          if (filters.startDate && date < String(filters.startDate).slice(0, 10)) return false;
          if (filters.endDate && date > String(filters.endDate).slice(0, 10)) return false;
          if (!normalizedSearch) return true;
          return [order.orderNo, order.customer, order.salesRep, order.status].some((value) => String(value || "").toLowerCase().includes(normalizedSearch))
            || (order.items || []).some((item) => [item.itemName, item.size, item.color].some((value) => String(value || "").toLowerCase().includes(normalizedSearch)));
        });
        const result = pagedArray(fallbackRows, page, pageSize);
        if (summaryOnly) result.rows = result.rows.map(mobileOrderListSummary);
        await sendJson(res, 200, result.paged
          ? { orders: result.rows, total: result.total, page: result.page, pageSize: result.pageSize, pageCount: result.pageCount }
          : { orders: result.rows });
        return;
      }
      if (req.method === "GET" && pathname === "/mobile/returns") {
        const page = positiveInteger(url.searchParams.get("page"), 1);
        const pageSize = positiveInteger(url.searchParams.get("pageSize"), DEFAULT_MOBILE_RETURN_PAGE_SIZE);
        const filters = {
          search: url.searchParams.get("search") || "",
          startDate: url.searchParams.get("startDate") || "",
          endDate: url.searchParams.get("endDate") || ""
        };
        if (typeof queryList === "function") {
          try {
            const dbResult = await queryList({ module: "mobileReturns", actor, page, pageSize, filters });
            await sendJson(res, 200, {
              returns: dbResult.rows || [],
              total: dbResult.total || 0,
              page: dbResult.page || page,
              pageSize: dbResult.pageSize || pageSize,
              pageCount: dbResult.pageCount || 1,
              summary: dbResult.summary || {},
              source: dbResult.source,
              engine: dbResult.engine
            });
            return;
          } catch (error) {
            throw mobileDatabaseUnavailableError("returns", error);
          }
        }
        const normalizedSearch = String(filters.search || "").trim().toLowerCase();
        const fallbackRows = returnsForActor(getState(), actor).filter((row) => {
          const date = String(row.date || "").slice(0, 10);
          if (filters.startDate && date < String(filters.startDate).slice(0, 10)) return false;
          if (filters.endDate && date > String(filters.endDate).slice(0, 10)) return false;
          if (!normalizedSearch) return true;
          return [row.returnNo, row.sourceOrderNo, row.customer, row.salesRep].some((value) => String(value || "").toLowerCase().includes(normalizedSearch));
        });
        const summary = {
          total: fallbackRows.length,
          quantity: fallbackRows.reduce((sum, row) => sum + mobileNumber(row.quantity), 0),
          deductionAmount: fallbackRows.reduce((sum, row) => sum + mobileNumber(row.deductionAmount), 0)
        };
        const result = pagedArray(fallbackRows, page, pageSize);
        await sendJson(res, 200, result.paged
          ? { returns: result.rows, total: result.total, page: result.page, pageSize: result.pageSize, pageCount: result.pageCount, summary }
          : { returns: result.rows, summary });
        return;
      }
      if (req.method === "GET" && pathname === "/mobile/commission") {
        const period = (url.searchParams.get("month") || url.searchParams.get("period") || "").slice(0, 7);
        const page = positiveInteger(url.searchParams.get("page"), 1);
        const pageSize = positiveInteger(url.searchParams.get("pageSize"), 100);
        if (typeof queryList === "function") {
          try {
            const dbResult = await queryList({ module: "mobileCommission", actor, page, pageSize, filters: { period } });
            await sendJson(res, 200, {
              rows: dbResult.rows || [],
              summary: dbResult.summary || {},
              total: dbResult.total || 0,
              page: dbResult.page || page,
              pageSize: dbResult.pageSize || pageSize,
              pageCount: dbResult.pageCount || 1,
              source: dbResult.source,
              engine: dbResult.engine
            });
            return;
          } catch (error) {
            throw mobileDatabaseUnavailableError("commission", error);
          }
        }
        const fallback = buildMobileCommissionFallback(getState(), actor, period, page, pageSize);
        await sendJson(res, 200, fallback);
        return;
      }
      if (req.method === "GET" && pathname.startsWith("/mobile/order-submissions/")) {
        const submissionId = decodeURIComponent(pathname.slice("/mobile/order-submissions/".length));
        if (typeof queryDetail !== "function") {
          await sendJson(res, 503, { code: "SUBMISSION_STATUS_UNAVAILABLE", error: "请使用同一提交编号重试确认订单。" });
          return;
        }
        const result = await queryDetail({ module: "mobileOrderSubmission", actor, submissionId, identity: requestIdentity, submissionProtocol: Number(url.searchParams.get("protocol") || MOBILE_SUBMISSION_PROTOCOL) });
        await sendJson(res, 200, result);
        return;
      }
      if (req.method === "GET" && pathname.startsWith("/mobile/orders/")) {
        const orderNo = pathname.slice("/mobile/orders/".length);
        let order = null;
        let detailQueriedFromDatabase = false;
        if (typeof queryDetail === "function") {
          try {
            detailQueriedFromDatabase = true;
            const state = await authenticationData(getState, getAuthenticationState, actor);
            const dbResult = await queryDetail({ module: "orders", businessNo: orderNo });
            if (dbResult?.row) {
              const customerState = typeof getAuthenticationState === 'function'
                ? await authenticationData(getState, getAuthenticationState, { type: 'customer', id: dbResult.row.customerId, name: dbResult.row.customer }) : state;
              order = orderForActor({ ...state, customers: customerState.customers || [], orders: [dbResult.row] }, actor, orderNo);
            }
          } catch (error) {
            throw mobileDatabaseUnavailableError("order detail", error);
          }
        }
        if (!order && !detailQueriedFromDatabase) order = orderForActor(getState(), actor, orderNo);
        if (!order) {
          await sendJson(res, 404, { error: "订单不存在或没有查看权限。" });
          return;
        }
        await sendJson(res, 200, { order });
        return;
      }
      if (req.method === "DELETE" && pathname.startsWith("/mobile/orders/")) {
        const orderNo = pathname.slice("/mobile/orders/".length);
        const result = typeof mutateState === "function"
          ? await mutateState("mobile-order-delete", async (data) => { await assertRequestCurrent(); return deleteMobileOrder(data, actor, orderNo); }, { ...trustedContext, actor, orderNo, identity: requestIdentity })
          : deleteMobileOrder(getState(), actor, orderNo);
        if (typeof mutateState !== "function") {
          await saveState("mobile-order-delete");
          onStateChanged?.("mobile-order-delete");
        }
        onMobileEvent?.({
          type: "mobile-order-deleted",
          time: new Date().toISOString(),
          actorType: actor.type,
          actorName: actor.displayName || actor.name || actor.username || "",
          orderNo: result.orderNo,
          customer: result.customer || ""
        });
        await sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && pathname === "/mobile/orders") {
        assertOrderSubmissionAllowed(actor, orderSubmissionBuckets);
        const input = await readBody(req);
        assertMobileIdentity(input, requestIdentity);
        assertMobileIdentity(requestIdentity, identity());
        await requireActor(req, sessions, getState, requestIdentity, getAuthenticationState);
        await assertRequestCurrent();
        if (input.submissionProtocol !== MOBILE_SUBMISSION_PROTOCOL) {
          await sendJson(res, 426, { code: "MOBILE_UPGRADE_REQUIRED", localizedKey: "mobileUpgradeRequired", error: "移动页面已升级，请刷新后再提交订单。" });
          return;
        }
        const body = normalizedSubmission(actor, input);
        const result = typeof mutateState === "function"
          ? await mutateState("mobile-order", async (data) => { await assertRequestCurrent(); return createMobileOrder(data, actor, body); }, { ...trustedContext, actor, payload: body, identity: requestIdentity })
          : createMobileOrder(getState(), actor, body);
        if (!result.duplicate) {
          if (typeof mutateState !== "function") {
            await saveState("mobile-order");
            onStateChanged?.("mobile-order");
          }
          onMobileEvent?.({
            type: "mobile-order-created",
            time: new Date().toISOString(),
            actorType: actor.type,
            actorName: actor.displayName || actor.name || actor.username || "",
            orderNo: result.order?.orderNo || "",
            customer: result.order?.customer || "",
            amount: result.order?.payableAmount || result.order?.orderAmount || 0
          });
        }
        await sendJson(res, 200, result);
        return;
      }
      await sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (res.mobileSessionSignal?.aborted) error = sessionExpiredError();
      res.assertMobileIdentity = null;
      res.assertMobileAuthorization = null;
      if (error.code === "MOBILE_IDENTITY_MISMATCH") Object.entries(identityHeaders(identity())).forEach(([name, value]) => res.setHeader(name, value));
      await sendJson(
        res,
        error.status || 500,
        { error: error.message || "Server error", code: error.code || "", localizedKey: error.localizedKey || "", ...(error.priceChange ? { priceChange: error.priceChange } : {}) },
        error.retryAfter ? { "Retry-After": String(error.retryAfter) } : {}
      );
    }
  }

  return {
    identity,
    async start() {
      assertMobileFeatureEnabled();
      if (serverState.server) return statusPayload(serverState);
      const addressEntries = privateIpv4AddressEntries();
      const credentials = await ensureMobileTlsCredentials(
        securityRoot || path.join(process.env.BUSINESS_MANAGER_USER_DATA || os.tmpdir(), "mobile-security"),
        addressEntries.map((entry) => entry.address)
      );
      const server = https.createServer({ key: credentials.key, cert: credentials.cert }, (req, res) => {
        route(req, res);
      });
      serverState.server = server;
      serverState.certificateFingerprint = credentials.fingerprint;
      serverState.port = await listenOnAvailablePort(server, listenPort, listenHost);
      cleanupTimer = setInterval(() => cleanupMobileServerMaps({ sessions, loginAttempts, loginIpBuckets, suggestionBuckets, orderSubmissionBuckets }), MAP_CLEANUP_INTERVAL_MS);
      cleanupTimer.unref?.();
      return statusPayload(serverState);
    },
    stop() {
      for (const pending of pendingLogins) pending.revoked = true;
      if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
      }
      if (serverState.server) serverState.server.close();
      serverState.server = null;
      serverState.port = null;
      serverState.certificateFingerprint = "";
      for (const token of sessions.keys()) invalidateMobileSession(sessions, token);
      loginAttempts.clear();
      loginIpBuckets.clear();
      suggestionBuckets.clear();
      orderSubmissionBuckets.clear();
    },
    status() {
      return { ...statusPayload(serverState), featureEnabled: mobileFeatureEnabled() };
    },
    invalidateAllSessions() { for (const token of sessions.keys()) invalidateMobileSession(sessions, token); for (const pending of pendingLogins) pending.revoked = true; },
    invalidateActorSessions(actor = {}) {
      const expected = actorSessionKey(actor);
      for (const pending of pendingLogins) if (pending.subject && (actorSessionKey(pending.subject) === expected
        || (!pending.subject.id && pending.subject.type === actor.type))) pending.revoked = true;
      let invalidated = 0;
      for (const [token, record] of sessions.entries()) {
        if (actorSessionKey(sessionActor(record)) !== expected) continue;
        invalidateMobileSession(sessions, token);
        invalidated += 1;
      }
      return invalidated;
    }
  };
}

module.exports = {
  MOBILE_TLS_VALID_DAYS,
  MOBILE_TLS_RENEW_BEFORE_DAYS,
  createMobileServer,
  ensureMobileTlsCredentials,
  validateMobileTlsCredentials
};
