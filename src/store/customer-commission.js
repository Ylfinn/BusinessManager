const crypto = require("crypto");
const { moneyFormatVersion } = require("./money-format");
const {
  COMMISSION_RULE_TYPES,
  commissionSettlementPaymentChannel,
  assertCommissionFinanceSettlementAccess,
  businessPeriod,
  nextNaturalMonth,
  normalizeRuleVersion,
  snapshotRuleVersion,
  calculateCommission,
  calculateMonthlyDelta,
  simulateRuleBoundaries,
  allocateFulfillment
} = require("../shared/customer-commission");
const { normalizeCurrencyCode, moneyContext, moneyStepFor, legacyMoneyStepFor, roundMinorRatio, checkedMinor, addMinorAmounts } = require("../shared/money");
const { decimalRatio } = require('../shared/exact-ratio');
const { formatBusinessNo, counterKey, parseBusinessNo } = require("../shared/business-number");

const LIST_MODULES = new Set([
  "commissionRules",
  "commissionRuleVersions",
  "commissionGroups",
  "commissionCustomers",
  "commissionGroupMembers",
  "commissionAssignments",
  "commissionAccounts",
  "commissionCustomerSummary",
  "commissionLedger",
  "commissionPeriods",
  "commissionPayables",
  "commissionPayableItems",
  "commissionAdjustments",
  "commissionRuleSimulation"
]);

function text(value) {
  return value === undefined || value === null ? "" : String(value);
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value) {
  return value === true || value === 1 || value === "1";
}

function json(value) {
  return JSON.stringify(value === undefined ? null : value);
}

function parseJson(value, fallback = {}) {
  try {
    const parsed = JSON.parse(text(value) || "null");
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch (_error) {
    return fallback;
  }
}

function rows(db, sql, params = {}) {
  const result = db.exec(sql, params);
  if (!result.length) return [];
  const columns = result[0].columns || [];
  return (result[0].values || []).map((values) => Object.fromEntries(
    columns.map((column, index) => [column, values[index]])
  ));
}

function scalar(db, sql, params = {}, fallback = null) {
  const result = rows(db, sql, params);
  if (!result.length) return fallback;
  const values = Object.values(result[0]);
  return values.length ? values[0] : fallback;
}

const commissionNumberReservations = new WeakMap();
function withCommissionNumberReservation(db, reserve, callback) {
  if(!db || typeof reserve!=='function' || typeof callback!=='function'
      || reserve.constructor?.name==='AsyncFunction' || callback.constructor?.name==='AsyncFunction') {
    throw new TypeError('Commission number reservation requires trusted synchronous database callbacks');
  }
  const previous=commissionNumberReservations.get(db);
  commissionNumberReservations.set(db,reserve);
  try {
    const result=callback();
    if(result && typeof result.then==='function'){
      Promise.resolve(result).catch(()=>{});
      throw new TypeError('Commission number reservation cannot outlive its database transaction');
    }
    return result;
  }finally{if(previous)commissionNumberReservations.set(db,previous);else commissionNumberReservations.delete(db);}
}
function reserveCommissionBusinessNo(db, prefix, occurredAt = new Date().toISOString()) {
  const day = text(occurredAt).slice(0, 10).replaceAll("-", "");
  const reserve=commissionNumberReservations.get(db);
  if(reserve) {
    // The caller installs this only after calibrating CP/CA and inside the
    // final SQLite transaction. Preserve the existing UTC calendar-day rule.
    const reserved=reserve({prefix,day:`${day.slice(0,4)}-${day.slice(4,6)}-${day.slice(6,8)}`,occurredAt});
    if(reserved && typeof reserved.then==='function'){
      Promise.resolve(reserved).catch(()=>{});
      throw new TypeError('Commission number reservation must finish synchronously');
    }
    const businessNo=typeof reserved==='string'?reserved:reserved?.businessNo;
    const parsed=parseBusinessNo(businessNo);
    if(!parsed || parsed.prefix!==prefix || parsed.compactDay!==day || parsed.sequence<1
        || formatBusinessNo(prefix,day,parsed.sequence)!==businessNo) {
      throw new Error('Trusted commission number reservation returned an inconsistent business number');
    }
    return businessNo;
  }
  const key = counterKey(prefix, day);
  let current = number(scalar(db,
    "SELECT max_no FROM business_no_counter WHERE counter_key = $key LIMIT 1",
    { $key: key }, 0));
  const sourceTable = prefix === "CP" ? "customer_commission_payable" : "customer_commission_adjustment";
  const sourceColumn = prefix === "CP" ? "payable_no" : "adjustment_no";
  for (const row of rows(db, `SELECT ${sourceColumn} AS businessNo FROM ${sourceTable}
    WHERE ${sourceColumn} LIKE $prefix`, { $prefix: `${prefix}-${day}-%` })) {
    const parsed = parseBusinessNo(row.businessNo);
    if (parsed?.prefix === prefix && parsed.compactDay === day) current = Math.max(current, number(parsed.sequence));
  }
  const next = current + 1;
  const businessNo = formatBusinessNo(prefix, day, next);
  db.run(`INSERT INTO business_no_counter
    (counter_key, prefix, business_date, max_no, payload_json, updated_at)
    VALUES ($key, $prefix, $businessDate, $maxNo, $payload, $updatedAt)
    ON CONFLICT(counter_key) DO UPDATE SET
      max_no = CASE WHEN excluded.max_no > max_no THEN excluded.max_no ELSE max_no END,
      payload_json = excluded.payload_json, updated_at = excluded.updated_at`, {
    $key: key, $prefix: prefix, $businessDate: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`,
    $maxNo: next, $payload: json({ prefix, day, sequence: next }), $updatedAt: text(occurredAt)
  });
  return businessNo;
}

function error(code, message, status = 400, detail = {}) {
  const target = new Error(message);
  target.code = code;
  target.status = status;
  target.detail = detail;
  return target;
}

function requirePositiveId(value, label) {
  const id = Math.trunc(number(value));
  if (id <= 0) throw error("COMMISSION_RECORD_REQUIRED", `缺少${label}。`);
  return id;
}

function pageValue(value) {
  return Math.max(1, Math.trunc(number(value, 1)) || 1);
}

function pageSizeValue(value) {
  return Math.min(500, Math.max(1, Math.trunc(number(value, 30)) || 30));
}

function likeValue(value) {
  return `%${text(value).replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

function paged(db, selectSql, countSql, params, options, map = (row) => row) {
  const v2=moneyFormatVersion(db,scalar)===2;
  if(v2)selectSql=selectSql.replace(/\bSUM\(/g,'money_sum(');
  const page = pageValue(options.page);
  const pageSize = pageSizeValue(options.pageSize);
  const queryParams = { ...params, $limit: pageSize, $offset: (page - 1) * pageSize };
  const total = number(scalar(db, countSql, params, 0));
  return {
    rows: rows(db, `${selectSql} LIMIT $limit OFFSET $offset`, queryParams).map(map).map(row=>v2?{...row,amountFormatVersion:2}:row),
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
    ...(v2?{amountFormatVersion:2,amountEncoding:'minor-integer',currencyCode:null}:{})
  };
}

function customerById(db, customerId) {
  return rows(db, "SELECT id, name, sales_rep AS salesRep FROM customer WHERE id = $id LIMIT 1", { $id: customerId })[0] || null;
}

function trustedCommissionSalesScope(payload = {}) {
  if (!Object.prototype.hasOwnProperty.call(payload, "scopeSalesReps") || payload.scopeSalesReps === null) return null;
  return Array.isArray(payload.scopeSalesReps)
    ? [...new Set(payload.scopeSalesReps.map((value) => text(value).trim().toLowerCase()).filter(Boolean))]
    : [];
}

function assertCommissionCustomerScope(db, customerId, payload = {}) {
  const scope = trustedCommissionSalesScope(payload);
  if (scope === null) return;
  const customer = customerById(db, customerId);
  if (!customer || !scope.includes(text(customer.salesRep).trim().toLowerCase())) {
    throw error("COMMISSION_DATA_SCOPE_FORBIDDEN", "该客户不在当前账号被授权的销售代表范围内。", 403);
  }
}

function assertCommissionGlobalScope(payload = {}) {
  if (trustedCommissionSalesScope(payload) !== null) {
    throw error("COMMISSION_GLOBAL_SCOPE_REQUIRED", "该操作会影响多个客户，只允许拥有全部业务数据范围的账号执行。", 403);
  }
}

function currentCommissionCurrencyCode(db) {
  const code = text(scalar(db, "SELECT value FROM system_config WHERE code = 'currency_code' LIMIT 1", {}, ""));
  const symbol = text(scalar(db, "SELECT value FROM system_config WHERE code = 'currency_symbol' LIMIT 1", {}, ""));
  return normalizeCurrencyCode(code || symbol || "NGN");
}

function commissionAccountRow(db, customerId, currencyCode) {
  return rows(db, `SELECT customer_id AS customerId, currency_code AS currencyCode,
      available_balance AS availableBalance, recovery_balance AS recoveryBalance,
      created_at AS createdAt, updated_at AS updatedAt, payload_json AS payloadJson
    FROM customer_commission_account
    WHERE customer_id = $customerId AND currency_code = $currencyCode LIMIT 1`, {
    $customerId: customerId,
    $currencyCode: currencyCode
  })[0] || null;
}

function ensureCustomerCommissionAccount(db, customerIdValue, currencyValue) {
  const customerId = requirePositiveId(customerIdValue, "客户");
  const currencyCode = normalizeCurrencyCode(currencyValue || currentCommissionCurrencyCode(db));
  const existing = commissionAccountRow(db, customerId, currencyCode);
  if (existing) return {
    ...existing,
    customerId: number(existing.customerId),
    currencyCode,
    availableBalance: Math.max(0, Math.round(number(existing.availableBalance))),
    recoveryBalance: Math.max(0, Math.round(number(existing.recoveryBalance)))
  };
  const customer = rows(db, "SELECT commission_balance, payload_json FROM customer WHERE id = $customerId LIMIT 1", {
    $customerId: customerId
  })[0];
  if (!customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  const compatibility = parseJson(customer.payload_json, {});
  // The compatibility column is one view of an existing currency account.
  // Switching the company currency must not copy that credit into a new wallet.
  const hasCurrencyAccount = number(scalar(db, "SELECT COUNT(*) FROM customer_commission_account WHERE customer_id=$customerId", { $customerId: customerId }, 0)) > 0;
  const useCompatibility = !hasCurrencyAccount && currencyCode === currentCommissionCurrencyCode(db);
  const availableBalance = useCompatibility ? Math.max(0, Math.round(number(customer.commission_balance))) : 0;
  const recoveryBalance = useCompatibility
    ? Math.max(0, Math.abs(Math.round(number(compatibility.commissionRecoveryBalance)))) : 0;
  const now = new Date().toISOString();
  db.run(`INSERT INTO customer_commission_account (
    customer_id, currency_code, available_balance, recovery_balance,
    created_at, updated_at, payload_json
  ) VALUES ($customerId, $currencyCode, $availableBalance, $recoveryBalance,
    $now, $now, $payload)`, {
    $customerId: customerId,
    $currencyCode: currencyCode,
    $availableBalance: availableBalance,
    $recoveryBalance: recoveryBalance,
    $now: now,
    $payload: json({ createdFromCompatibilityBalance: useCompatibility })
  });
  return commissionAccountRow(db, customerId, currencyCode);
}

function setCustomerCommissionAccount(db, customerIdValue, currencyValue, values = {}) {
  const account = ensureCustomerCommissionAccount(db, customerIdValue, currencyValue);
  const customerId = number(account.customerId);
  const currencyCode = normalizeCurrencyCode(account.currencyCode);
  const availableBalance = Math.round(number(values.availableBalance, account.availableBalance));
  const recoveryBalance = Math.round(number(values.recoveryBalance, account.recoveryBalance));
  if (!Number.isSafeInteger(availableBalance) || availableBalance < 0
      || !Number.isSafeInteger(recoveryBalance) || recoveryBalance < 0) {
    throw error("COMMISSION_ACCOUNT_BALANCE_INVALID", "客户佣金账户余额无效，已拒绝写入。", 409,
      { customerId, currencyCode, availableBalance, recoveryBalance });
  }
  const now = text(values.occurredAt) || new Date().toISOString();
  db.run(`UPDATE customer_commission_account SET
      available_balance = $availableBalance,
      recovery_balance = $recoveryBalance,
      updated_at = $now,
      payload_json = $payload
    WHERE customer_id = $customerId AND currency_code = $currencyCode`, {
    $availableBalance: availableBalance,
    $recoveryBalance: recoveryBalance,
    $now: now,
    $payload: json(values.payload || parseJson(account.payloadJson, {})),
    $customerId: customerId,
    $currencyCode: currencyCode
  });
  if (currencyCode === currentCommissionCurrencyCode(db)) {
    const customer = rows(db, "SELECT payload_json FROM customer WHERE id = $customerId LIMIT 1", {
      $customerId: customerId
    })[0];
    const payload = parseJson(customer?.payload_json, {});
    payload.commissionBalance = availableBalance;
    payload.commissionRecoveryBalance = recoveryBalance;
    db.run("UPDATE customer SET commission_balance = $balance, payload_json = $payload WHERE id = $customerId", {
      $balance: availableBalance,
      $payload: json(payload),
      $customerId: customerId
    });
  }
  return {
    customerId,
    currencyCode,
    availableBalance,
    recoveryBalance,
    updatedAt: now
  };
}

function adjustCustomerCommissionAccount(db, customerId, currencyCode, deltas = {}) {
  const account = ensureCustomerCommissionAccount(db, customerId, currencyCode);
  return setCustomerCommissionAccount(db, customerId, currencyCode, {
    availableBalance: number(account.availableBalance) + number(deltas.availableDelta),
    recoveryBalance: number(account.recoveryBalance) + number(deltas.recoveryDelta),
    occurredAt: deltas.occurredAt,
    payload: deltas.payload || parseJson(account.payloadJson, {})
  });
}

function canonicalCommissionCustomerId(db, customerIdValue) {
  let customerId = requirePositiveId(customerIdValue, "客户");
  const visited = new Set();
  for (let depth = 0; depth < 32; depth += 1) {
    if (visited.has(customerId)) throw error("COMMISSION_CUSTOMER_MERGE_CYCLE", "客户合并关系存在循环，已停止处理。", 409);
    visited.add(customerId);
    const next = number(scalar(db, `SELECT target_customer_id FROM customer_commission_merge
      WHERE source_customer_id = $customerId AND status = 'completed'
      ORDER BY id DESC LIMIT 1`, { $customerId: customerId }, 0));
    if (next <= 0) return customerId;
    customerId = next;
  }
  throw error("COMMISSION_CUSTOMER_MERGE_DEPTH", "客户合并链超过安全上限，已停止处理。", 409);
}

function commissionCustomerCanonicalCteDefinitions() {
  return `commission_latest_merge AS (
      SELECT source_customer_id AS sourceCustomerId, MAX(id) AS mergeId
      FROM customer_commission_merge
      WHERE status = 'completed'
      GROUP BY source_customer_id
    ),
    commission_customer_chain(sourceCustomerId, currentCustomerId, depth, path) AS (
      SELECT c.id, c.id, 0, ',' || CAST(c.id AS TEXT) || ','
      FROM customer c
      UNION ALL
      SELECT chain.sourceCustomerId, merge_row.target_customer_id, chain.depth + 1,
        chain.path || CAST(merge_row.target_customer_id AS TEXT) || ','
      FROM commission_customer_chain chain
      JOIN commission_latest_merge latest
        ON latest.sourceCustomerId = chain.currentCustomerId
      JOIN customer_commission_merge merge_row ON merge_row.id = latest.mergeId
      WHERE chain.depth < 32
        AND instr(chain.path, ',' || CAST(merge_row.target_customer_id AS TEXT) || ',') = 0
    ),
    commission_customer_canonical AS (
      SELECT chain.sourceCustomerId,
        chain.currentCustomerId AS canonicalCustomerId
      FROM commission_customer_chain chain
      LEFT JOIN commission_latest_merge latest
        ON latest.sourceCustomerId = chain.currentCustomerId
      WHERE latest.mergeId IS NULL
    )`;
}

function commissionBusinessDate(value, timeZone = "Africa/Lagos") {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) throw error("COMMISSION_PERIOD_INVALID", "业务时间无效。");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function scheduleBoundary(value) {
  const normalized = text(value).trim();
  if (normalized) {
    try { require('../shared/business-time').businessInstant(normalized, 'UTC'); }
    catch { throw error('COMMISSION_EFFECTIVE_DATE_INVALID', '佣金生效或截止日期不存在，请核对日历日期。', 409); }
  }
  return normalized ? normalized.slice(0, 10) : "";
}

function subtractScheduleIntervals(startValue, endValue, blockingRows = []) {
  const start = scheduleBoundary(startValue);
  const end = scheduleBoundary(endValue);
  if (!start || (end && start >= end)) return [];
  const blocks = (blockingRows || []).map((row) => ({
    start: scheduleBoundary(row.effective_from ?? row.effectiveFrom),
    end: scheduleBoundary(row.effective_to ?? row.effectiveTo)
  })).filter((row) => row.start && (!row.end || row.start < row.end))
    .sort((left, right) => left.start.localeCompare(right.start) || left.end.localeCompare(right.end));
  const segments = [];
  let cursor = start;
  for (const block of blocks) {
    if (block.end && block.end <= cursor) continue;
    if (end && block.start >= end) break;
    if (block.start > cursor) {
      const segmentEnd = end && end < block.start ? end : block.start;
      if (cursor < segmentEnd) segments.push({ start: cursor, end: segmentEnd });
    }
    if (!block.end) return segments;
    if (block.end > cursor) cursor = block.end;
    if (end && cursor >= end) return segments;
  }
  if (!end || cursor < end) segments.push({ start: cursor, end: end || null });
  return segments;
}

function currentGroupMemberSql(alias, at = "$today") {
  // An older open-ended row from an out-of-order legacy schedule must never
  // become current again after a later membership has ended. Select the last
  // started assignment first, then apply its own end boundary.
  return `${alias}.effective_from <= ${at}
    AND (${alias}.effective_to IS NULL OR ${alias}.effective_to = '' OR ${alias}.effective_to > ${at})
    AND NOT EXISTS (SELECT 1 FROM customer_commission_group_member newer_member
      WHERE newer_member.customer_id = ${alias}.customer_id AND newer_member.effective_from <= ${at}
        AND (newer_member.effective_from, newer_member.id) > (${alias}.effective_from, ${alias}.id))`;
}

function groupMemberScheduleRows(db, customerId, from) {
  // Merge copies the effective schedule, not an obsolete open-ended overlap.
  // The next stored appointment also ends an older row when that appointment
  // has since expired. Keep the source rows unchanged until the normal merge
  // transaction closes them; only these in-memory interval copies are clipped.
  return rows(db, `SELECT m.*,
      (SELECT next_member.effective_from FROM customer_commission_group_member next_member
       WHERE next_member.customer_id=m.customer_id
         AND (next_member.effective_from,next_member.id)>(m.effective_from,m.id)
       ORDER BY next_member.effective_from,next_member.id LIMIT 1) AS next_effective_from
    FROM customer_commission_group_member m WHERE m.customer_id=$customerId
      AND (m.effective_to IS NULL OR m.effective_to='' OR m.effective_to>$from)
    ORDER BY m.effective_from,m.id`, { $customerId: customerId, $from: from }).map(row => ({
      ...row,
      effective_to: row.next_effective_from && (!row.effective_to || row.next_effective_from < row.effective_to)
        ? row.next_effective_from : row.effective_to
    })).filter(row => !row.effective_to || row.effective_to > from);
}

function sameRuleAssignmentScopeSql(db, current, next) {
  const currencyMatch = moneyFormatVersion(db, scalar) === 2
    ? `AND (SELECT currency_code FROM commission_rule_version WHERE id = ${next}.rule_version_id)
        = (SELECT currency_code FROM commission_rule_version WHERE id = ${current}.rule_version_id)`
    : "";
  return `${next}.scope_type = ${current}.scope_type
    AND ${next}.customer_id IS ${current}.customer_id
    AND ${next}.group_id IS ${current}.group_id ${currencyMatch}`;
}

function currentRuleAssignmentSql(db, alias, at = "$today") {
  return `${alias}.effective_from <= ${at}
    AND (${alias}.effective_to IS NULL OR ${alias}.effective_to = '' OR ${alias}.effective_to > ${at})
    AND NOT EXISTS (SELECT 1 FROM commission_rule_assignment newer_assignment
      WHERE ${sameRuleAssignmentScopeSql(db, alias, "newer_assignment")}
        AND newer_assignment.effective_from <= ${at}
        AND (newer_assignment.effective_from, newer_assignment.id) > (${alias}.effective_from, ${alias}.id))`;
}

function ruleAssignmentScheduleSource(db) {
  // Historical out-of-order appointments can have open overlapping intervals.
  // The next appointment ends the previous one even when it later expires or
  // is cancelled. Read the effective schedule without rewriting saved history.
  return `(SELECT stored_assignment.id, stored_assignment.scope_type, stored_assignment.group_id,
      stored_assignment.customer_id, stored_assignment.customer_name_snapshot,
      stored_assignment.rule_version_id, stored_assignment.effective_from,
      COALESCE((SELECT MIN(next_assignment.effective_from,
          COALESCE(NULLIF(stored_assignment.effective_to, ''), next_assignment.effective_from))
         FROM commission_rule_assignment next_assignment
         WHERE ${sameRuleAssignmentScopeSql(db, "stored_assignment", "next_assignment")}
           AND (next_assignment.effective_from, next_assignment.id)
             > (stored_assignment.effective_from, stored_assignment.id)
         ORDER BY next_assignment.effective_from, next_assignment.id LIMIT 1),
        stored_assignment.effective_to) AS effective_to,
      stored_assignment.reason, stored_assignment.actor, stored_assignment.created_at, stored_assignment.payload_json
    FROM commission_rule_assignment stored_assignment)`;
}

function ruleById(db, ruleId) {
  return rows(db, "SELECT * FROM commission_rule WHERE id = $id LIMIT 1", { $id: ruleId })[0] || null;
}

function versionRowById(db, versionId) {
  return rows(db, `
    SELECT v.*, r.code AS rule_code, r.name AS rule_name, r.description AS rule_description,
      r.is_system AS rule_is_system
    FROM commission_rule_version v
    JOIN commission_rule r ON r.id = v.rule_id
    WHERE v.id = $id
    LIMIT 1
  `, { $id: versionId })[0] || null;
}

function goodsScopeForVersion(db, versionId) {
  const scope = {
    includeGoodsIds: [], excludeGoodsIds: [], includeCategoryIds: [], excludeCategoryIds: []
  };
  for (const row of rows(db, `
    SELECT target_type AS targetType, target_id AS targetId, included
    FROM commission_rule_goods_scope
    WHERE rule_version_id = $versionId
    ORDER BY target_type, target_id
  `, { $versionId: versionId })) {
    const prefix = bool(row.included) ? "include" : "exclude";
    const suffix = row.targetType === "category" ? "CategoryIds" : "GoodsIds";
    scope[`${prefix}${suffix}`].push(number(row.targetId));
  }
  return scope;
}

function commissionRuleVersionFromDb(db, versionId) {
  const row = versionRowById(db, requirePositiveId(versionId, "佣金规则版本"));
  if (!row) throw error("COMMISSION_RULE_VERSION_NOT_FOUND", "佣金规则版本不存在。", 404);
  const format = moneyFormatVersion(db, scalar);
  const savedContract = parseJson(row.snapshot_json, {});
  const preserveLegacyRounding = format === 2 && savedContract.roundingPolicy === "legacy-major";
  const tiers = rows(db, `
    SELECT id, min_amount AS minAmount, max_amount AS maxAmount,
      rate_scale AS rateScale, bonus_amount AS bonusAmount, label
    FROM commission_rule_tier
    WHERE rule_version_id = $versionId
    ORDER BY line_index, id
  `, { $versionId: row.id });
  const components = rows(db, `
    SELECT id, component_type AS type, rate_scale AS rateScale, amount,
      threshold_amount AS threshold, label
    FROM commission_rule_component
    WHERE rule_version_id = $versionId
    ORDER BY line_index, id
  `, { $versionId: row.id });
  return normalizeRuleVersion({
    ...(format === 2 ? { amountFormatVersion: 2, roundingPolicy: preserveLegacyRounding ? "legacy-major" : "currency-minor", moneyStep: row.money_step } : {}),
    id: number(row.id),
    ruleId: number(row.rule_id),
    versionNo: number(row.version_no),
    code: row.rule_code,
    name: row.rule_name,
    description: row.rule_description,
    status: row.status,
    type: row.rule_type,
    basis: row.basis_type,
    tierAlgorithm: row.tier_algorithm,
    fulfillmentType: row.fulfillment_type,
    deductionRateScale: number(row.deduction_rate_scale),
    currencyCode: row.currency_code,
    businessTimeZone: row.business_time_zone,
    customerVisible: bool(row.customer_visible),
    progressVisible: bool(row.progress_visible),
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    createdAt: row.created_at,
    tiers,
    components,
    goodsScope: goodsScopeForVersion(db, number(row.id))
  }, { amountFormatVersion: format, preserveLegacyRounding });
}

function resolveActiveRuleForCustomer(db, options = {}) {
  const customerId = requirePositiveId(options.customerId, "客户");
  const customer = customerById(db, customerId);
  if (!customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  const requestedAt = text(options.at || new Date().toISOString());
  const businessTimeZone = text(scalar(db, "SELECT value FROM app_meta WHERE key='commission_business_time_zone'", {}, "Africa/Lagos"));
  const at = /^\d{4}-\d{2}-\d{2}$/.test(requestedAt) ? requestedAt : commissionBusinessDate(requestedAt, businessTimeZone);
  const currencyCode = options.currencyCode ? normalizeCurrencyCode(options.currencyCode) : "";
  const params = { $customerId: customerId, $at: at };
  const currencyWhere = currencyCode ? "AND v.currency_code = $currencyCode" : "";
  if (currencyCode) params.$currencyCode = currencyCode;
  const activeVersionWhere = `v.status IN ('active', 'scheduled', 'retired')
    AND v.effective_from IS NOT NULL AND v.effective_from <= $at
    ${currencyWhere}`;
  const pick = (scopeSql, extra = {}) => rows(db, `
    SELECT a.id AS assignment_id, a.scope_type, a.group_id, a.customer_id,
      v.id AS version_id
    FROM commission_rule_assignment a
    JOIN commission_rule_version v ON v.id = a.rule_version_id
    WHERE ${scopeSql}
      AND ${currentRuleAssignmentSql(db, "a", "$at")}
      AND ${activeVersionWhere}
    ORDER BY a.effective_from DESC, a.id DESC
    LIMIT 1
  `, { ...params, ...extra })[0] || null;
  let selected = pick("a.scope_type = 'customer' AND a.customer_id = $customerId");
  let groupId = null;
  if (!selected) {
    const membership = rows(db, `
      SELECT m.group_id FROM customer_commission_group_member m
      WHERE m.customer_id = $customerId AND ${currentGroupMemberSql('m', '$at')}
      ORDER BY m.effective_from DESC, m.id DESC LIMIT 1
    `, params)[0];
    if (membership) {
      selected = pick("a.scope_type = 'group' AND a.group_id = $groupId", { $groupId: number(membership.group_id) });
      if (selected) groupId = number(membership.group_id);
    }
  }
  if (!selected) selected = pick("a.scope_type = 'company'");
  if (!selected) return null;
  const version = commissionRuleVersionFromDb(db, selected.version_id);
  const scopeName = text(selected.scope_type) === "customer" ? customer.name
    : text(selected.scope_type) === "group"
      ? text(scalar(db, "SELECT name FROM customer_commission_group WHERE id = $id LIMIT 1", { $id: number(selected.group_id) }, ""))
      : "公司默认";
  return {
    assignmentId: number(selected.assignment_id),
    scopeType: text(selected.scope_type),
    scopeName,
    groupId: groupId || number(selected.group_id) || null,
    customerId,
    currencyCode: version.currencyCode,
    versionId: version.id,
    version
  };
}

function writeVersionChildren(db, versionId, rule) {
  db.run("DELETE FROM commission_rule_tier WHERE rule_version_id = $versionId", { $versionId: versionId });
  db.run("DELETE FROM commission_rule_component WHERE rule_version_id = $versionId", { $versionId: versionId });
  db.run("DELETE FROM commission_rule_goods_scope WHERE rule_version_id = $versionId", { $versionId: versionId });
  rule.tiers.forEach((tier, index) => db.run(`
    INSERT INTO commission_rule_tier (
      rule_version_id, line_index, min_amount, max_amount, rate_scale,
      bonus_amount, label, payload_json
    ) VALUES ($versionId, $lineIndex, $minAmount, $maxAmount, $rateScale,
      $bonusAmount, $label, $payload)
  `, {
    $versionId: versionId, $lineIndex: index + 1, $minAmount: tier.minAmount,
    $maxAmount: tier.maxAmount, $rateScale: tier.rateScale,
    $bonusAmount: tier.bonusAmount, $label: tier.label, $payload: json(tier)
  }));
  rule.components.forEach((component, index) => db.run(`
    INSERT INTO commission_rule_component (
      rule_version_id, line_index, component_type, rate_scale, amount,
      threshold_amount, label, payload_json
    ) VALUES ($versionId, $lineIndex, $type, $rateScale, $amount,
      $threshold, $label, $payload)
  `, {
    $versionId: versionId, $lineIndex: index + 1, $type: component.type,
    $rateScale: component.rateScale, $amount: component.amount,
    $threshold: component.threshold, $label: component.label, $payload: json(component)
  }));
  const entries = [
    ["goods", true, rule.goodsScope.includeGoodsIds],
    ["goods", false, rule.goodsScope.excludeGoodsIds],
    ["category", true, rule.goodsScope.includeCategoryIds],
    ["category", false, rule.goodsScope.excludeCategoryIds]
  ];
  for (const [targetType, included, ids] of entries) {
    for (const targetId of ids) {
      if (targetType === "goods") {
        const goods = rows(db, `
          SELECT id, size, name
          FROM goods
          WHERE id = $id
          LIMIT 1
        `, { $id: targetId })[0];
        if (!goods) throw error("COMMISSION_GOODS_NOT_FOUND", `佣金范围中的商品 #${targetId} 不存在。`, 404);
        const rawSize = text(goods.size).trim();
        const validSize = rawSize === "-" || (
          /^\d+$/.test(rawSize)
          && Number(rawSize) >= 2
          && Number(rawSize) <= 100
          && Number(rawSize) % 2 === 0
        );
        if (!validSize) {
          throw error("COMMISSION_HISTORICAL_INVALID_GOODS", `商品“${text(goods.name) || targetId}”使用历史非法尺寸“${rawSize}”，不能加入新的佣金商品范围。`, 409);
        }
      }
      db.run(`
        INSERT INTO commission_rule_goods_scope (
          rule_version_id, target_type, target_id, included, payload_json
        ) VALUES ($versionId, $targetType, $targetId, $included, '{}')
      `, {
        $versionId: versionId, $targetType: targetType, $targetId: targetId,
        $included: included ? 1 : 0
      });
    }
  }
}

function audit(db, payload, action, entityType, entityId, entityNo, summary, before, after, detail = {}) {
  const now = new Date().toISOString();
  const actor = text(payload.actorUsername || payload.actor || "system");
  const auditPayload = {
    id: number(scalar(db, "SELECT COALESCE(MAX(id), 0) + 1 FROM audit_log", {}, 1)),
    createdAt: now,
    actorId: number(payload.actorId, null),
    actor,
    actorUsername: actor,
    actorNickname: text(payload.actorNickname),
    action,
    entityType,
    entityId,
    entityNo: text(entityNo),
    targetName: text(after?.name || before?.name || entityNo),
    summary,
    before: before ?? null,
    after: after ?? null,
    detail
  };
  db.run(`
    INSERT INTO audit_log (
      id, created_at, actor, action, entity_type, entity_id, entity_no,
      summary, payload_json
    ) VALUES ($id, $createdAt, $actor, $action, $entityType, $entityId,
      $entityNo, $summary, $payload)
  `, {
    $id: auditPayload.id,
    $createdAt: now,
    $actor: actor,
    $action: action,
    $entityType: entityType,
    $entityId: entityId,
    $entityNo: text(entityNo),
    $summary: summary,
    $payload: json(auditPayload)
  });
  return auditPayload.id;
}

function nextRuleCode() {
  return `customer-commission-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
}

function saveRuleDraft(db, payload = {}) {
  const now = new Date().toISOString();
  const requestedVersionId = number(payload.versionId || payload.id);
  const existingVersion = requestedVersionId > 0 ? versionRowById(db, requestedVersionId) : null;
  if (requestedVersionId > 0 && !existingVersion) {
    throw error("COMMISSION_RULE_VERSION_NOT_FOUND", "佣金规则草稿不存在。", 404);
  }
  if (existingVersion && existingVersion.status !== "draft") {
    throw error("COMMISSION_RULE_VERSION_IMMUTABLE", "已预约、已启用或已停用的规则版本不可编辑，请创建新版本。", 409);
  }
  let ruleId = number(existingVersion?.rule_id || payload.ruleId);
  let ruleRow = ruleId > 0 ? ruleById(db, ruleId) : null;
  if (ruleId > 0 && !ruleRow) throw error("COMMISSION_RULE_NOT_FOUND", "佣金规则不存在。", 404);
  const name = text(payload.name || payload.rule?.name || ruleRow?.name).trim();
  if (!name) throw error("COMMISSION_RULE_NAME_REQUIRED", "请输入佣金规则名称。");
  if (!ruleRow) {
    const code = text(payload.code).trim() || nextRuleCode();
    db.run(`
      INSERT INTO commission_rule (
        code, name, description, is_system, created_by, created_at, updated_at, payload_json
      ) VALUES ($code, $name, $description, 0, $actor, $now, $now, $payload)
    `, {
      $code: code, $name: name, $description: text(payload.description).trim(),
      $actor: text(payload.actorUsername || payload.actor), $now: now,
      $payload: json({ source: "rule-editor" })
    });
    ruleId = number(scalar(db, "SELECT last_insert_rowid()", {}, 0));
    ruleRow = ruleById(db, ruleId);
  } else {
    db.run(`
      UPDATE commission_rule
      SET name = $name, description = $description, updated_at = $now
      WHERE id = $ruleId
    `, {
      $name: name,
      $description: text(payload.description ?? ruleRow.description).trim(),
      $now: now,
      $ruleId: ruleId
    });
  }
  const versionNo = existingVersion
    ? number(existingVersion.version_no)
    : number(scalar(db, "SELECT COALESCE(MAX(version_no), 0) + 1 FROM commission_rule_version WHERE rule_id = $ruleId", { $ruleId: ruleId }, 1));
  const normalized = normalizeRuleVersion({
    ...(payload.rule || payload),
    id: existingVersion?.id || null,
    ruleId,
    versionNo,
    name,
    code: ruleRow.code,
    status: "draft"
  }, { amountFormatVersion: moneyFormatVersion(db, scalar),
    preserveLegacyRounding: Boolean(existingVersion && parseJson(existingVersion.snapshot_json, {}).roundingPolicy === "legacy-major") });
  let versionId = number(existingVersion?.id);
  if (!versionId) {
    db.run(`
      INSERT INTO commission_rule_version (
        rule_id, version_no, status, rule_type, basis_type, tier_algorithm,
        fulfillment_type, deduction_rate_scale, currency_code, money_step,
        business_time_zone, customer_visible, progress_visible, effective_from,
        effective_to, change_reason, snapshot_json, created_by, created_at,
        updated_at, payload_json
      ) VALUES (
        $ruleId, $versionNo, 'draft', $type, $basis, $tierAlgorithm,
        $fulfillmentType, $deductionRateScale, $currencyCode, $moneyStep,
        $businessTimeZone, $customerVisible, $progressVisible, NULL,
        NULL, $changeReason, '{}', $actor, $now, $now, $payload
      )
    `, {
      $ruleId: ruleId, $versionNo: versionNo, $type: normalized.type,
      $basis: normalized.basis, $tierAlgorithm: normalized.tierAlgorithm,
      $fulfillmentType: normalized.fulfillmentType,
      $deductionRateScale: normalized.deductionRateScale,
      $currencyCode: normalized.currencyCode, $moneyStep: normalized.moneyStep,
      $businessTimeZone: normalized.businessTimeZone,
      $customerVisible: normalized.customerVisible ? 1 : 0,
      $progressVisible: normalized.progressVisible ? 1 : 0,
      $changeReason: text(payload.changeReason).trim(),
      $actor: text(payload.actorUsername || payload.actor), $now: now,
      $payload: json({ editorVersion: 1 })
    });
    versionId = number(scalar(db, "SELECT last_insert_rowid()", {}, 0));
  } else {
    db.run(`
      UPDATE commission_rule_version SET
        rule_type = $type, basis_type = $basis, tier_algorithm = $tierAlgorithm,
        fulfillment_type = $fulfillmentType, deduction_rate_scale = $deductionRateScale,
        currency_code = $currencyCode, money_step = $moneyStep,
        business_time_zone = $businessTimeZone, customer_visible = $customerVisible,
        progress_visible = $progressVisible, change_reason = $changeReason,
        updated_at = $now
      WHERE id = $versionId AND status = 'draft'
    `, {
      $type: normalized.type, $basis: normalized.basis,
      $tierAlgorithm: normalized.tierAlgorithm,
      $fulfillmentType: normalized.fulfillmentType,
      $deductionRateScale: normalized.deductionRateScale,
      $currencyCode: normalized.currencyCode, $moneyStep: normalized.moneyStep,
      $businessTimeZone: normalized.businessTimeZone,
      $customerVisible: normalized.customerVisible ? 1 : 0,
      $progressVisible: normalized.progressVisible ? 1 : 0,
      $changeReason: text(payload.changeReason).trim(), $now: now,
      $versionId: versionId
    });
  }
  normalized.id = versionId;
  writeVersionChildren(db, versionId, normalized);
  const snapshot = snapshotRuleVersion(normalized);
  db.run("UPDATE commission_rule_version SET snapshot_json = $snapshot, payload_json = $payload WHERE id = $id", {
    $snapshot: json(snapshot), $payload: json({ ...snapshot, description: text(payload.description) }), $id: versionId
  });
  const after = commissionRuleVersionFromDb(db, versionId);
  audit(db, payload, existingVersion ? "客户佣金规则草稿编辑" : "客户佣金规则草稿创建",
    "commissionRules", versionId, `${ruleRow.code}:v${versionNo}`,
    existingVersion ? "编辑客户佣金规则草稿" : "创建客户佣金规则草稿",
    existingVersion ? parseJson(existingVersion.snapshot_json, null) : null, after,
    { ruleId, versionId, versionNo });
  return { ruleId, versionId, versionNo, version: after };
}

function deleteRuleDraft(db, payload = {}) {
  const versionId = requirePositiveId(payload.versionId || payload.id, "佣金规则版本");
  const row = versionRowById(db, versionId);
  if (!row) throw error("COMMISSION_RULE_VERSION_NOT_FOUND", "佣金规则草稿不存在。", 404);
  if (row.status !== "draft") {
    throw error("COMMISSION_RULE_VERSION_IMMUTABLE", "只有草稿版本可以删除；已发布版本请使用归档。", 409);
  }
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "删除规则草稿必须填写原因。");
  const ruleId = number(row.rule_id);
  const before = commissionRuleVersionFromDb(db, versionId);
  db.run("DELETE FROM commission_rule_goods_scope WHERE rule_version_id = $versionId", { $versionId: versionId });
  db.run("DELETE FROM commission_rule_component WHERE rule_version_id = $versionId", { $versionId: versionId });
  db.run("DELETE FROM commission_rule_tier WHERE rule_version_id = $versionId", { $versionId: versionId });
  db.run("DELETE FROM commission_rule_version WHERE id = $versionId AND status = 'draft'", { $versionId: versionId });
  const remainingVersions = number(scalar(db,
    "SELECT COUNT(*) FROM commission_rule_version WHERE rule_id = $ruleId", { $ruleId: ruleId }, 0));
  if (!remainingVersions && !bool(row.rule_is_system)) {
    db.run("DELETE FROM commission_rule WHERE id = $ruleId", { $ruleId: ruleId });
  }
  audit(db, payload, "客户佣金规则草稿删除", "commissionRules", versionId,
    `${row.rule_code}:v${row.version_no}`, "删除客户佣金规则草稿", before, null,
    { ruleId, versionId, versionNo: number(row.version_no), reason, ruleDeleted: !remainingVersions && !bool(row.rule_is_system) });
  const previousSetup = commissionSetupState(db);
  const setup = number(previousSetup.draftVersionId) === versionId
    ? writeCommissionSetup(db, previousSetup.previousConfirmed || { status: "pending" }) : null;
  return {
    ...(setup ? { setup } : {}),
    ruleId,
    versionId,
    versionNo: number(row.version_no),
    ruleDeleted: !remainingVersions && !bool(row.rule_is_system)
  };
}

function firstDayOfNextPeriod(now, timeZone) {
  return `${nextNaturalMonth(businessPeriod(now, timeZone))}-01`;
}

const INITIAL_SETUP_AUTHORITY = Symbol("commission-initial-setup");
const SETUP_REPAIR_AUTHORITY = Symbol("commission-setup-repair");

function eligibleSetupReturns(db) {
  if (["sales_order", "order_payment", "customer_commission_ledger", "customer_commission_payable", "customer_commission_adjustment"]
    .some(table => number(scalar(db, `SELECT COUNT(*) FROM ${table}`, {}, 0)))) return false;
  return number(scalar(db, "SELECT COUNT(*) FROM return_order", {}, 0)) > 0
    && !number(scalar(db, `SELECT COUNT(*) FROM return_order WHERE COALESCE(source_order_no,'')<>''
      OR (customer_commission_rate<>0 AND NOT EXISTS(SELECT 1 FROM return_order_item i WHERE i.return_id=return_order.id))
      OR sales_commission_rate<>0 OR commission_reversal<>0 OR commission_recovery<>0`, {}, 0))
    && !number(scalar(db, `SELECT COUNT(*) FROM return_order_item WHERE COALESCE(source_order_line_id,'')<>''
      OR customer_commission_rate<>0 OR original_commission_earned<>0 OR commission_reversal<>0`, {}, 0));
}

function initialSetupAllowed(db, payload) {
  return payload[INITIAL_SETUP_AUTHORITY] === true && (!hasCommissionBusinessReferences(db)
    || (payload[SETUP_REPAIR_AUTHORITY] === true && eligibleSetupReturns(db)));
}

function diagnoseBlockedCommissionSetup(db) {
  const settings=parseJson(scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'",{},'{}'));
  const currency=currentCommissionCurrencyCode(db);
  if (!settings.commissionSetup?.status && !settings.commissionSetupsByCurrency?.[currency]?.status
    && hasCommissionBusinessReferences(db,currency)) {
    const at=commissionBusinessDate(new Date().toISOString(),text(scalar(db,"SELECT value FROM app_meta WHERE key='commission_business_time_zone'",{},'Africa/Lagos')));
    const assignments=rows(db,`SELECT a.*,r.code AS rule_code FROM commission_rule_assignment a
      JOIN commission_rule_version v ON v.id=a.rule_version_id JOIN commission_rule r ON r.id=v.rule_id
      WHERE a.scope_type='company' AND ${currentRuleAssignmentSql(db,'a','$at')} AND v.status='active'
        AND v.effective_from <= $at AND v.currency_code=$currency ORDER BY a.id LIMIT 2`,{$currency:currency,$at:at});
    if (assignments.length===1 && assignments[0].rule_code==='legacy-product-rate-monthly') {
      const rule=commissionRuleVersionFromDb(db,assignments[0].rule_version_id);
      if (rule?.currencyCode===currency && rule.type==='product_rate' && rule.fulfillmentType==='monthly') return {key:'commission-setup:1',kind:'commission-setup',
        evidence:{setup:{status:'legacy-unconfirmed'},rule,assignment:assignments[0],currency},
        proposal:{type:'commission-setup-completion',legacyConfirmation:true,money:false,versionId:rule.id,rule,
          before:{status:'legacy-unconfirmed'},after:{status:'confirmed',effectiveFrom:rule.effectiveFrom}},
        reason:'旧版已经使用此商品比例月结规则，但缺少新版确认记录。管理员明确确认沿用既有默认规则，历史费率、金额、规则生效日期和已保存的适用关系保持不变。'};
    }
    return {key:'commission-setup:1',kind:'commission-setup',evidence:{setup:{status:'legacy-unconfirmed'},assignments,currency},proposal:null,
      reason:'无法唯一证明当前已生效的旧版默认佣金规则，请先核对规则和适用日期；不会按历史交易自动确认公司默认设置。'};
  }
  const setup = commissionSetupState(db);
  const rule = setup.draftVersionId ? commissionRuleVersionFromDb(db, setup.draftVersionId) : null;
  const evidence = { setup, rule, returns: rows(db, "SELECT * FROM return_order ORDER BY id"), items: rows(db, "SELECT * FROM return_order_item ORDER BY id"),
    eligible: eligibleSetupReturns(db), currency: currentCommissionCurrencyCode(db) };
  const allowed = setup.status === "draft" && rule?.status === "draft" && evidence.eligible && rule.currencyCode === evidence.currency;
  return { key: "commission-setup:1", kind: "commission-setup", evidence,
    proposal: allowed ? { type: "commission-setup-completion", money: false, versionId: rule.id,
      before: { status: setup.status }, after: { status: "confirmed", effectiveFrom: commissionBusinessDate(new Date().toISOString(), rule.businessTimeZone) }, rule } : null,
    reason: allowed ? "确认首次佣金草稿并从当前业务日期启用；原无佣金退货、库存和余额保持不变。" : "已有订单、佣金处理或不完整草稿，不能使用配置前退货的受控完成路径。" };
}

function completeBlockedCommissionSetup(db, versionId, actor) {
  const diagnosis = diagnoseBlockedCommissionSetup(db);
  if (!diagnosis.proposal || number(diagnosis.proposal.versionId) !== number(versionId)) throw error("COMMISSION_INITIAL_SETUP_CONFLICT", diagnosis.reason, 409);
  if (diagnosis.proposal.legacyConfirmation) {
    const setup=writeCommissionSetup(db,{status:'confirmed',ruleId:diagnosis.proposal.rule.ruleId,
      confirmedVersionId:diagnosis.proposal.versionId,confirmedAt:new Date().toISOString(),confirmedBy:actor,legacyCarryForward:true});
    return {setup,versionId:diagnosis.proposal.versionId,legacyConfirmation:true};
  }
  return confirmCommissionSetup(db, { versionId, confirmed: true, actorUsername: actor, [SETUP_REPAIR_AUTHORITY]: true });
}

function hasCommissionBusinessReferences(db, currency = currentCommissionCurrencyCode(db)) {
  if (moneyFormatVersion(db,scalar) === 2) {
    return ["sales_order","order_payment","return_order","customer_commission_ledger","customer_commission_payable","customer_commission_adjustment"].some(table => {
      const column = ["customer_commission_ledger","customer_commission_payable","customer_commission_adjustment"].includes(table) ? "currency_code"
        : "COALESCE(money_currency_code,json_extract(payload_json,'$.currencyCode'),json_extract(payload_json,'$.commissionCurrencyCode'))";
      return number(scalar(db,`SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${column}=$currency)`,{$currency:currency},0))>0;
    });
  }
  return ["sales_order", "order_payment", "return_order", "customer_commission_ledger", "customer_commission_payable", "customer_commission_adjustment"]
    .some((table) => number(scalar(db, `SELECT EXISTS(SELECT 1 FROM ${table} LIMIT 1)`, {}, 0)) > 0);
}

function commissionSetupState(db, currency = currentCommissionCurrencyCode(db)) {
  const settings = parseJson(scalar(db, "SELECT value FROM app_meta WHERE key = 'settings_json'", {}, "{}"));
  if (moneyFormatVersion(db,scalar) === 2) {
    const saved = settings.commissionSetupsByCurrency?.[currency];
    if (saved) return saved;
    const original = settings.commissionSetup;
    const versionId=original?.confirmedVersionId || original?.draftVersionId;
    const originalCurrency=versionId ? scalar(db,"SELECT currency_code FROM commission_rule_version WHERE id=$id",{$id:versionId},"") : "";
    if(originalCurrency===currency) return {...original,currencyCode:currency};
    return {status:"pending",currencyCode:currency};
  }
  if (["pending", "draft", "confirmed"].includes(settings.commissionSetup?.status)) return settings.commissionSetup;
  // Old configured ledgers remain usable; a newly cleared ledger has no such evidence.
  const previous = rows(db, `SELECT v.id AS versionId, v.rule_id AS ruleId FROM commission_rule_version v
    JOIN commission_rule r ON r.id = v.rule_id WHERE r.code = 'company-default-customer-commission'
    AND v.status IN ('active', 'scheduled') ORDER BY v.id DESC LIMIT 1`)[0];
  const configured = hasCommissionBusinessReferences(db) || Boolean(previous)
    || number(scalar(db, "SELECT COUNT(*) FROM app_onboarding WHERE id = 1 AND status = 'completed'", {}, 0)) > 0;
  return { status: configured ? "confirmed" : "pending", legacy: configured, ruleId: previous?.ruleId, confirmedVersionId: previous?.versionId };
}

function writeCommissionSetup(db, setup) {
  const settings = parseJson(scalar(db, "SELECT value FROM app_meta WHERE key = 'settings_json'", {}, "{}"));
  if (moneyFormatVersion(db,scalar) === 2) {
    settings.commissionSetupsByCurrency ||= {};
    const previous=settings.commissionSetup, id=previous?.confirmedVersionId || previous?.draftVersionId;
    const oldCurrency=id?scalar(db,"SELECT currency_code FROM commission_rule_version WHERE id=$id",{$id:id},""):"";
    if(oldCurrency && !settings.commissionSetupsByCurrency[oldCurrency]) settings.commissionSetupsByCurrency[oldCurrency]={...previous,currencyCode:oldCurrency};
    setup={...setup,currencyCode:currentCommissionCurrencyCode(db)};
    settings.commissionSetupsByCurrency[setup.currencyCode]=setup;
  }
  settings.commissionSetup = { ...setup, updatedAt: new Date().toISOString() };
  db.run("INSERT INTO app_meta(key,value) VALUES ('settings_json',$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value", { $value: json(settings) });
  return settings.commissionSetup;
}

function assertCommissionSetupReady(db, currency) {
  if (commissionSetupState(db,currency).status !== "confirmed") {
    throw error("COMMISSION_SETUP_REQUIRED", "请先完成客户佣金设置；如不支付佣金，请明确确认不启用客户佣金。", 409);
  }
}

function confirmCommissionSetup(db, payload) {
  const setup = commissionSetupState(db);
  const versionId = requirePositiveId(payload.versionId, "首次配置草稿");
  if (setup.status === "confirmed" && number(setup.confirmedVersionId) === versionId) return { setup, versionId, idempotent: true };
  if (setup.status !== "draft" || number(setup.draftVersionId) !== versionId
    || (hasCommissionBusinessReferences(db) && !(payload[SETUP_REPAIR_AUTHORITY] === true && eligibleSetupReturns(db)))) {
    throw error("COMMISSION_INITIAL_SETUP_CONFLICT", "当前规则已被业务使用或首次配置状态已变化，请刷新；已有业务应使用正常规则变更流程。", 409);
  }
  if (payload.confirmed !== true) throw error("COMMISSION_SETUP_CONFIRMATION_REQUIRED", "请核对规则摘要后确认启用。", 409);
  if (payload.draft) saveRuleDraft(db, { ...payload.draft, versionId, actorUsername: payload.actorUsername, actor: payload.actor });
  const rule = commissionRuleVersionFromDb(db, versionId);
  if (rule.currencyCode !== currentCommissionCurrencyCode(db)) {
    throw error("COMMISSION_SETUP_CURRENCY_MISMATCH", "首次公司默认佣金规则必须使用当前公司币种，请修改草稿后重新确认。", 409);
  }
  const effectiveFrom = commissionBusinessDate(new Date().toISOString(), rule.businessTimeZone);
  const trusted = { ...payload, [INITIAL_SETUP_AUTHORITY]: true, versionId, effectiveFrom, reason: "首次佣金配置确认", scopeType: "company", replaceSameEffective: true };
  const activated = activateRuleVersion(db, trusted);
  const assignment = saveAssignment(db, trusted);
  db.run("INSERT INTO app_meta(key,value) VALUES('commission_business_time_zone',$zone) ON CONFLICT(key) DO UPDATE SET value=excluded.value", { $zone: rule.businessTimeZone });
  const confirmed = writeCommissionSetup(db, { status: "confirmed", mode: setup.mode, ruleId: setup.ruleId, confirmedVersionId: versionId, effectiveFrom });
  audit(db, payload, "首次佣金配置确认", "commissionRules", versionId, "", "首次佣金配置已确认并立即启用", null, null, { versionId, effectiveFrom });
  return { ...activated, assignmentId: assignment.assignmentId, setup: confirmed };
}

function reviseUnusedCommissionSetup(db, payload) {
  const setup = commissionSetupState(db);
  if (setup.status !== "confirmed" || !setup.confirmedVersionId || hasCommissionBusinessReferences(db)) {
    throw error("COMMISSION_INITIAL_SETUP_CONFLICT", "只有尚未被业务使用的公司默认规则可以立即修订。", 409);
  }
  const version = commissionRuleVersionFromDb(db, setup.confirmedVersionId);
  const editable = { ...version };
  if (moneyFormatVersion(db, scalar) === 2) { delete editable.moneyStep; delete editable.roundingPolicy; }
  const saved = saveRuleDraft(db, { ruleId: version.ruleId, name: version.name, rule: editable, actorUsername: payload.actorUsername, actor: payload.actor });
  const next = writeCommissionSetup(db, { status: "draft", mode: setup.mode || "advanced", ruleId: saved.ruleId, draftVersionId: saved.versionId, previousConfirmed: setup });
  return { ...saved, setup: next, requiresEditor: true };
}

function normalizeEffectiveFrom(rule, value, now, options = {}) {
  const raw = text(value).trim();
  const currentBusinessDate = commissionBusinessDate(now, rule.businessTimeZone);
  let date = currentBusinessDate;
  if (raw) {
    try { date = require('../shared/business-time').calendarDate(raw); }
    catch { throw error('COMMISSION_EFFECTIVE_DATE_INVALID', '佣金生效日期不存在，请核对日历日期。', 409); }
  }
  const nextMonth = firstDayOfNextPeriod(now, rule.businessTimeZone);
  if ((rule.type === "monthly_tier" || options.monthBoundary === true) && options.initialSetup !== true) {
    if (date < nextMonth || !date.endsWith("-01")) {
      throw error("COMMISSION_EFFECTIVE_DATE_INVALID", `月累计规则和客户分组变更最早只能从 ${nextMonth} 生效，且必须是自然月首日。`, 409,
        { earliestEffectiveFrom: nextMonth });
    }
  } else if (date < currentBusinessDate) {
    throw error("COMMISSION_EFFECTIVE_DATE_INVALID", "规则生效日期不能早于当前业务日期。", 409);
  }
  return date;
}

function activateRuleVersion(db, payload = {}) {
  const versionId = requirePositiveId(payload.versionId || payload.id, "佣金规则版本");
  const row = versionRowById(db, versionId);
  if (number(commissionSetupState(db).draftVersionId) === versionId && payload[INITIAL_SETUP_AUTHORITY] !== true) {
    throw error("COMMISSION_SETUP_CONFIRMATION_REQUIRED", "请打开首次配置草稿，核对后点击确认并立即启用。", 409);
  }
  if (!row) throw error("COMMISSION_RULE_VERSION_NOT_FOUND", "佣金规则版本不存在。", 404);
  if (!text(payload.reason || payload.changeReason).trim()) {
    throw error("COMMISSION_CHANGE_REASON_REQUIRED", "启用或预约佣金规则必须填写原因。");
  }
  if (row.status !== "draft") {
    throw error("COMMISSION_RULE_VERSION_IMMUTABLE", "该规则版本已处理，不能重复启用或预约。", 409);
  }
  const now = new Date().toISOString();
  const rule = commissionRuleVersionFromDb(db, versionId);
  const boundarySimulation = simulateRuleBoundaries(rule);
  const initialSetup = initialSetupAllowed(db, payload);
  const effectiveFrom = normalizeEffectiveFrom(rule, payload.effectiveFrom, now, { initialSetup });
  const status = effectiveFrom > commissionBusinessDate(now, rule.businessTimeZone) ? "scheduled" : "active";
  const snapshot = snapshotRuleVersion({ ...rule, status, effectiveFrom });
  db.run(`
    UPDATE commission_rule_version SET status = $status, effective_from = $effectiveFrom,
      activated_at = $now, activated_by = $actor, change_reason = $reason,
      snapshot_json = $snapshot, updated_at = $now
    WHERE id = $versionId AND status = 'draft'
  `, {
    $status: status, $effectiveFrom: effectiveFrom, $now: now,
    $actor: text(payload.actorUsername || payload.actor),
    $reason: text(payload.reason || payload.changeReason).trim(),
    $snapshot: json(snapshot), $versionId: versionId
  });
  const after = commissionRuleVersionFromDb(db, versionId);
  audit(db, payload, status === "active" ? "客户佣金规则启用" : "客户佣金规则预约",
    "commissionRules", versionId, `${row.rule_code}:v${row.version_no}`,
    status === "active" ? "启用客户佣金规则" : "预约客户佣金规则",
    parseJson(row.snapshot_json, null), after, {
      effectiveFrom,
      reason: text(payload.reason || payload.changeReason),
      boundarySimulation
    });
  return { versionId, status, effectiveFrom, version: after, boundarySimulation };
}

function archiveRuleVersion(db, payload = {}) {
  const versionId = requirePositiveId(payload.versionId || payload.id, "佣金规则版本");
  const row = versionRowById(db, versionId);
  if (!row) throw error("COMMISSION_RULE_VERSION_NOT_FOUND", "佣金规则版本不存在。", 404);
  if (!["active", "scheduled"].includes(row.status)) {
    throw error("COMMISSION_RULE_STATUS_INVALID", "只有已发布可用的规则版本可以归档。", 409);
  }
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "归档佣金规则必须填写原因。");
  const now = new Date().toISOString();
  const version = commissionRuleVersionFromDb(db, versionId);
  const versionPayload = parseJson(row.payload_json, {});
  const snapshot = snapshotRuleVersion({ ...version, status: "retired" });
  db.run(`UPDATE commission_rule_version SET status = 'retired',
    change_reason = $reason, snapshot_json = $snapshot, payload_json = $payload,
    updated_at = $now WHERE id = $versionId`, {
    $reason: reason,
    $snapshot: json(snapshot),
    $payload: json({
      ...versionPayload,
      archivedAt: now,
      archivedBy: text(payload.actorUsername || payload.actor),
      archiveReason: reason
    }),
    $now: now,
    $versionId: versionId
  });
  const after = commissionRuleVersionFromDb(db, versionId);
  audit(db, payload, "客户佣金规则归档", "commissionRules", versionId,
    `${row.rule_code}:v${row.version_no}`, "归档客户佣金规则版本",
    parseJson(row.snapshot_json, null), after,
    { reason, existingApplicationsPreserved: true });
  return { versionId, status: "retired", version: after };
}

function retireRuleVersion(db, payload = {}) {
  return archiveRuleVersion(db, payload);
}

function restoreRuleVersion(db, payload = {}) {
  const versionId = requirePositiveId(payload.versionId || payload.id, "佣金规则版本");
  const row = versionRowById(db, versionId);
  if (!row) throw error("COMMISSION_RULE_VERSION_NOT_FOUND", "佣金规则版本不存在。", 404);
  if (row.status !== "retired") {
    throw error("COMMISSION_RULE_STATUS_INVALID", "只有已归档的规则版本可以恢复可用。", 409);
  }
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "恢复规则版本必须填写原因。");
  const now = new Date().toISOString();
  const version = commissionRuleVersionFromDb(db, versionId);
  const status = text(row.effective_from) > commissionBusinessDate(now, version.businessTimeZone) ? "scheduled" : "active";
  const versionPayload = parseJson(row.payload_json, {});
  const snapshot = snapshotRuleVersion({ ...version, status, effectiveTo: "" });
  db.run(`UPDATE commission_rule_version SET status = $status, effective_to = NULL,
    change_reason = $reason, snapshot_json = $snapshot, payload_json = $payload,
    updated_at = $now WHERE id = $versionId AND status = 'retired'`, {
    $status: status,
    $reason: reason,
    $snapshot: json(snapshot),
    $payload: json({
      ...versionPayload,
      restoredAt: now,
      restoredBy: text(payload.actorUsername || payload.actor),
      restoreReason: reason
    }),
    $now: now,
    $versionId: versionId
  });
  const after = commissionRuleVersionFromDb(db, versionId);
  audit(db, payload, "客户佣金规则恢复", "commissionRules", versionId,
    `${row.rule_code}:v${row.version_no}`, "恢复客户佣金规则版本可用",
    parseJson(row.snapshot_json, null), after, { reason, status });
  return { versionId, status, version: after };
}

function saveGroup(db, payload = {}) {
  const id = number(payload.id || payload.groupId);
  const previous = id > 0 ? rows(db, "SELECT * FROM customer_commission_group WHERE id = $id", { $id: id })[0] : null;
  if (id > 0 && !previous) throw error("COMMISSION_GROUP_NOT_FOUND", "客户佣金分组不存在。", 404);
  const name = text(payload.name || previous?.name).trim();
  if (!name) throw error("COMMISSION_GROUP_NAME_REQUIRED", "请输入客户佣金分组名称。");
  const code = text(payload.code || previous?.code).trim() || `group-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const status = text(payload.status || previous?.status || "active").trim();
  if (!["active", "inactive"].includes(status)) throw error("COMMISSION_GROUP_STATUS_INVALID", "客户佣金分组状态无效。");
  const now = new Date().toISOString();
  if (previous) {
    db.run(`UPDATE customer_commission_group SET name = $name, description = $description,
      status = $status, updated_at = $now WHERE id = $id`, {
      $name: name, $description: text(payload.description ?? previous.description).trim(),
      $status: status, $now: now, $id: id
    });
  } else {
    db.run(`INSERT INTO customer_commission_group (
      code, name, status, description, created_by, created_at, updated_at, payload_json
    ) VALUES ($code, $name, $status, $description, $actor, $now, $now, '{}')`, {
      $code: code, $name: name, $status: status,
      $description: text(payload.description).trim(),
      $actor: text(payload.actorUsername || payload.actor), $now: now
    });
  }
  const groupId = previous ? id : number(scalar(db, "SELECT last_insert_rowid()", {}, 0));
  const after = rows(db, "SELECT * FROM customer_commission_group WHERE id = $id", { $id: groupId })[0];
  audit(db, payload, previous ? "客户佣金分组编辑" : "客户佣金分组创建",
    "commissionGroups", groupId, code, name, previous, after, {});
  return { groupId, row: after };
}

function normalizedCommissionCustomerIds(value) {
  const source = Array.isArray(value) ? value : [value];
  const ids = [...new Set(source.map((item) => Math.trunc(number(item))).filter((id) => id > 0))];
  if (!ids.length) throw error("COMMISSION_CUSTOMER_REQUIRED", "请至少选择一位客户。");
  if (ids.length > 500) throw error("COMMISSION_CUSTOMER_BATCH_TOO_LARGE", "一次最多安排 500 位客户，请分批处理。", 409);
  return ids;
}

function scheduleGroupMemberAssignment(db, payload = {}, options = {}) {
  const groupId = requirePositiveId(payload.groupId, "客户佣金分组");
  const customerId = requirePositiveId(payload.customerId, "客户");
  if (canonicalCommissionCustomerId(db, customerId) !== customerId) {
    throw error("COMMISSION_CUSTOMER_MERGED", "该客户已合并，请在目标客户上安排佣金分组。", 409);
  }
  assertCommissionCustomerScope(db, customerId, payload);
  const group = rows(db, "SELECT * FROM customer_commission_group WHERE id = $id AND status = 'active'", { $id: groupId })[0];
  if (!group) throw error("COMMISSION_GROUP_NOT_FOUND", "可用的客户佣金分组不存在。", 404);
  const customer = customerById(db, customerId);
  if (!customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "调整客户佣金分组必须填写原因。");
  const now = text(options.now || new Date().toISOString());
  const effectiveFrom = text(options.effectiveFrom || normalizeEffectiveFrom({ businessTimeZone: text(payload.businessTimeZone || "Africa/Lagos"), type: "monthly_tier" }, payload.effectiveFrom, now, { monthBoundary: true }));
  const memberConflict = rows(db, `SELECT id FROM customer_commission_group_member
    WHERE customer_id = $customerId AND effective_from = $effectiveFrom LIMIT 1`, {
    $customerId: customerId, $effectiveFrom: effectiveFrom
  })[0];
  if (memberConflict) throw error("COMMISSION_ASSIGNMENT_CONFLICT", "该客户在同一生效月份已有分组安排，请编辑原安排或选择其他生效月份。", 409);
  const effectiveTo = scalar(db, `SELECT effective_from FROM customer_commission_group_member
    WHERE customer_id = $customerId AND effective_from > $effectiveFrom
    ORDER BY effective_from, id LIMIT 1`, { $customerId: customerId, $effectiveFrom: effectiveFrom }, null);
  db.run(`UPDATE customer_commission_group_member SET effective_to = $effectiveFrom
    WHERE customer_id = $customerId AND effective_from < $effectiveFrom
      AND (effective_to IS NULL OR effective_to = '' OR effective_to > $effectiveFrom)`, {
    $effectiveFrom: effectiveFrom, $customerId: customerId
  });
  db.run(`INSERT INTO customer_commission_group_member (
    group_id, customer_id, customer_name_snapshot, effective_from, effective_to,
    reason, actor, created_at, payload_json
  ) VALUES ($groupId, $customerId, $customer, $effectiveFrom, $effectiveTo,
    $reason, $actor, $now, '{}')`, {
    $groupId: groupId, $customerId: customerId, $customer: customer.name,
    $effectiveFrom: effectiveFrom, $effectiveTo: effectiveTo, $reason: reason,
    $actor: text(payload.actorUsername || payload.actor), $now: now
  });
  const memberId = number(scalar(db, "SELECT last_insert_rowid()", {}, 0));
  audit(db, payload, "客户佣金分组成员预约", "commissionGroups", groupId,
    group.code, customer.name, null, { memberId, groupId, customerId, effectiveFrom, effectiveTo }, { reason });
  return { memberId, groupId, customerId, effectiveFrom, effectiveTo };
}

function saveGroupMember(db, payload = {}) {
  return scheduleGroupMemberAssignment(db, payload);
}

function scheduleGroupMemberRemoval(db, payload = {}, options = {}) {
  const groupId = requirePositiveId(payload.groupId, "客户佣金分组");
  const customerId = requirePositiveId(payload.customerId, "客户");
  if (canonicalCommissionCustomerId(db, customerId) !== customerId) {
    throw error("COMMISSION_CUSTOMER_MERGED", "该客户已合并，请在目标客户上安排佣金分组。", 409);
  }
  assertCommissionCustomerScope(db, customerId, payload);
  const group = rows(db, "SELECT * FROM customer_commission_group WHERE id = $id LIMIT 1", { $id: groupId })[0];
  if (!group) throw error("COMMISSION_GROUP_NOT_FOUND", "客户佣金分组不存在。", 404);
  const customer = customerById(db, customerId);
  if (!customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "调整客户佣金分组必须填写原因。");
  const now = text(options.now || new Date().toISOString());
  const effectiveFrom = text(options.effectiveFrom || normalizeEffectiveFrom({ businessTimeZone: text(payload.businessTimeZone || "Africa/Lagos"), type: "monthly_tier" }, payload.effectiveFrom, now, { monthBoundary: true }));
  const futureConflict = rows(db, `SELECT id FROM customer_commission_group_member
    WHERE customer_id = $customerId AND effective_from = $effectiveFrom LIMIT 1`, {
    $customerId: customerId, $effectiveFrom: effectiveFrom
  })[0];
  if (futureConflict) throw error("COMMISSION_ASSIGNMENT_CONFLICT", "该客户在同一生效月份已有分组安排，请先处理原安排。", 409);
  const current = rows(db, `SELECT m.* FROM customer_commission_group_member m
    WHERE m.group_id = $groupId AND m.customer_id = $customerId
      AND m.effective_from < $effectiveFrom AND ${currentGroupMemberSql('m', '$effectiveFrom')}
    ORDER BY m.effective_from DESC, m.id DESC LIMIT 1`, {
    $groupId: groupId, $customerId: customerId, $effectiveFrom: effectiveFrom
  })[0];
  if (!current) {
    throw error("COMMISSION_GROUP_MEMBER_NOT_CURRENT", "该客户不是此分组的当前成员，或已经预约了移除/转组。", 409);
  }
  db.run(`UPDATE customer_commission_group_member
    SET effective_to = $effectiveFrom, reason = CASE WHEN TRIM(COALESCE(reason, '')) = '' THEN $reason ELSE reason || '；移除：' || $reason END
    WHERE id = $id`, { $effectiveFrom: effectiveFrom, $reason: reason, $id: number(current.id) });
  const after = { ...current, effective_to: effectiveFrom, removalReason: reason };
  audit(db, payload, "客户佣金分组成员移除预约", "commissionGroups", groupId,
    group.code, customer.name, current, after, { customerId, effectiveFrom, reason });
  return { memberId: number(current.id), groupId, customerId, effectiveFrom, operation: "remove" };
}

function scheduleGroupMembers(db, payload = {}) {
  const operation = text(payload.operation || payload.mode || "assign").trim();
  if (!["assign", "remove"].includes(operation)) {
    throw error("COMMISSION_GROUP_OPERATION_INVALID", "客户分组批量操作无效。");
  }
  const customerIds = normalizedCommissionCustomerIds(payload.customerIds || payload.customerId);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "调整客户佣金分组必须填写原因。");
  const now = new Date().toISOString();
  const effectiveFrom = normalizeEffectiveFrom({
    businessTimeZone: text(payload.businessTimeZone || "Africa/Lagos"),
    type: "monthly_tier"
  }, payload.effectiveFrom, now, { monthBoundary: true });
  const nextMonth = firstDayOfNextPeriod(now, text(payload.businessTimeZone || "Africa/Lagos"));
  if (effectiveFrom !== nextMonth) {
    throw error("COMMISSION_EFFECTIVE_DATE_INVALID", `批量加入、转组和移除统一从 ${nextMonth} 生效。`, 409,
      { earliestEffectiveFrom: nextMonth, requiredEffectiveFrom: nextMonth });
  }
  const schedule = operation === "assign" ? scheduleGroupMemberAssignment : scheduleGroupMemberRemoval;
  const results = customerIds.map((customerId) => schedule(db, {
    ...payload,
    customerId,
    reason
  }, { now, effectiveFrom }));
  return { operation, groupId: number(payload.groupId), customerIds, effectiveFrom, count: results.length, results };
}

function saveAssignment(db, payload = {}) {
  const versionId = requirePositiveId(payload.versionId || payload.ruleVersionId, "佣金规则版本");
  const version = commissionRuleVersionFromDb(db, versionId);
  const versionRow = versionRowById(db, versionId);
  if (!["active", "scheduled"].includes(versionRow.status)) {
    throw error("COMMISSION_RULE_STATUS_INVALID", "只能分配已启用或已预约的佣金规则。", 409);
  }
  const scopeType = text(payload.scopeType || "company").trim();
  if (!["company", "group", "customer"].includes(scopeType)) {
    throw error("COMMISSION_SCOPE_INVALID", "佣金规则作用范围无效。");
  }
  const groupId = scopeType === "group" ? requirePositiveId(payload.groupId, "客户佣金分组") : null;
  const customerId = scopeType === "customer" ? requirePositiveId(payload.customerId, "客户") : null;
  if (customerId && canonicalCommissionCustomerId(db, customerId) !== customerId) {
    throw error("COMMISSION_CUSTOMER_MERGED", "该客户已合并，请在目标客户上分配佣金规则。", 409);
  }
  if (customerId) assertCommissionCustomerScope(db, customerId, payload);
  else assertCommissionGlobalScope(payload);
  const customer = customerId ? customerById(db, customerId) : null;
  if (customerId && !customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  if (groupId && !rows(db, "SELECT id FROM customer_commission_group WHERE id = $id AND status = 'active'", { $id: groupId }).length) {
    throw error("COMMISSION_GROUP_NOT_FOUND", "可用的客户佣金分组不存在。", 404);
  }
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "分配佣金规则必须填写原因。");
  const now = new Date().toISOString();
  const initialSetup = initialSetupAllowed(db, payload);
  const effectiveFrom = normalizeEffectiveFrom(
    version,
    payload.effectiveFrom || version.effectiveFrom,
    now,
    { initialSetup }
  );
  if (text(version.effectiveFrom) && effectiveFrom < text(version.effectiveFrom)) {
    throw error("COMMISSION_ASSIGNMENT_BEFORE_PUBLICATION", `该规则版本从 ${version.effectiveFrom} 起才可用，规则应用不能更早生效。`, 409,
      { versionEffectiveFrom: version.effectiveFrom, effectiveFrom });
  }
  let scopeWhere = scopeType === "company" ? "scope_type = 'company'"
    : scopeType === "group" ? "scope_type = 'group' AND group_id = $scopeId"
      : "scope_type = 'customer' AND customer_id = $scopeId";
  const assignmentCurrency = moneyFormatVersion(db,scalar)===2 ? {$assignmentCurrency:version.currencyCode} : {};
  if(moneyFormatVersion(db,scalar)===2) scopeWhere += " AND rule_version_id IN (SELECT id FROM commission_rule_version WHERE currency_code=$assignmentCurrency)";
  const assignmentConflict = rows(db, `SELECT id, rule_version_id AS ruleVersionId,
      payload_json AS payloadJson FROM commission_rule_assignment
    WHERE ${scopeWhere} AND effective_from = $effectiveFrom ORDER BY id DESC LIMIT 1`, {
    $effectiveFrom: effectiveFrom, $scopeId: groupId || customerId, ...assignmentCurrency
  })[0];
  if (assignmentConflict && initialSetup && bool(payload.replaceSameEffective)) {
    db.run(`UPDATE commission_rule_assignment SET rule_version_id = $versionId,
      customer_name_snapshot = $customer, reason = $reason, actor = $actor,
      created_at = $now, payload_json = $payload WHERE id = $id`, {
      $versionId: versionId,
      $customer: customer?.name || null,
      $reason: reason,
      $actor: text(payload.actorUsername || payload.actor),
      $now: now,
      $payload: json({ replacedDuringInitialSetup: true }),
      $id: number(assignmentConflict.id)
    });
    if(moneyFormatVersion(db,scalar)===2) db.run("UPDATE commission_rule_assignment SET money_currency_code=$currency WHERE id=$id",{$currency:version.currencyCode,$id:assignmentConflict.id});
    audit(db, payload, "客户佣金规则分配替换", "commissionRules", versionId,
      `${version.code}:v${version.versionNo}`, version.name, null,
      { assignmentId: number(assignmentConflict.id), scopeType, groupId, customerId, effectiveFrom }, { reason });
    return {
      assignmentId: number(assignmentConflict.id), versionId, scopeType,
      groupId, customerId, effectiveFrom, replaced: true
    };
  }
  if (assignmentConflict && bool(payload.replaceSameEffective)) {
    const conflictPayload = parseJson(assignmentConflict.payloadJson, {});
    db.run(`UPDATE commission_rule_assignment SET effective_to = $effectiveFrom,
      payload_json = $payload WHERE id = $id`, {
      $effectiveFrom: effectiveFrom,
      $payload: json({
        ...conflictPayload,
        supersededAt: now,
        supersededByVersionId: versionId,
        supersededBy: text(payload.actorUsername || payload.actor)
      }),
      $id: number(assignmentConflict.id)
    });
  } else if (assignmentConflict) {
    throw error("COMMISSION_ASSIGNMENT_CONFLICT", "该作用范围在同一生效日期已有规则应用；如需当天替换，请从现有应用执行“替换”。", 409);
  }
  const effectiveTo = scalar(db, `SELECT effective_from FROM commission_rule_assignment
    WHERE ${scopeWhere} AND effective_from > $effectiveFrom
    ORDER BY effective_from, id LIMIT 1`, {
    $effectiveFrom: effectiveFrom, $scopeId: groupId || customerId, ...assignmentCurrency
  }, null);
  db.run(`UPDATE commission_rule_assignment SET effective_to = $effectiveFrom
    WHERE ${scopeWhere} AND effective_from < $effectiveFrom
      AND (effective_to IS NULL OR effective_to = '' OR effective_to > $effectiveFrom)`, {
    $effectiveFrom: effectiveFrom, $scopeId: groupId || customerId, ...assignmentCurrency
  });
  db.run(`INSERT INTO commission_rule_assignment (
    scope_type, group_id, customer_id, customer_name_snapshot,
    rule_version_id, effective_from, effective_to, reason, actor,
    created_at, payload_json
  ) VALUES ($scopeType, $groupId, $customerId, $customer,
    $versionId, $effectiveFrom, $effectiveTo, $reason, $actor, $now, $payload)`, {
    $scopeType: scopeType, $groupId: groupId, $customerId: customerId,
    $customer: customer?.name || null, $versionId: versionId,
    $effectiveFrom: effectiveFrom, $effectiveTo: effectiveTo, $reason: reason,
    $actor: text(payload.actorUsername || payload.actor), $now: now,
    $payload: json({
      createdFrom: text(payload.createdFrom || "rule-application"),
      replacedSameEffectiveAssignmentId: assignmentConflict && bool(payload.replaceSameEffective)
        ? number(assignmentConflict.id) : null
    })
  });
  const assignmentId = number(scalar(db, "SELECT last_insert_rowid()", {}, 0));
  if(moneyFormatVersion(db,scalar)===2) db.run("UPDATE commission_rule_assignment SET money_currency_code=$currency WHERE id=$id",{$currency:version.currencyCode,$id:assignmentId});
  audit(db, payload, "客户佣金规则分配", "commissionRules", versionId,
    `${version.code}:v${version.versionNo}`, version.name, null,
    { assignmentId, scopeType, groupId, customerId, effectiveFrom, effectiveTo }, { reason });
  return { assignmentId, versionId, scopeType, groupId, customerId, effectiveFrom, effectiveTo };
}

function endAssignment(db, payload = {}) {
  const assignmentId = requirePositiveId(payload.assignmentId || payload.id, "规则应用");
  const row = rows(db, `SELECT a.*, v.version_no AS version_no, r.code AS rule_code,
      r.name AS rule_name, g.name AS group_name,
      COALESCE(c.name, a.customer_name_snapshot, '') AS customer_name
    FROM commission_rule_assignment a
    JOIN commission_rule_version v ON v.id = a.rule_version_id
    JOIN commission_rule r ON r.id = v.rule_id
    LEFT JOIN customer_commission_group g ON g.id = a.group_id
    LEFT JOIN customer c ON c.id = a.customer_id
    WHERE a.id = $id LIMIT 1`, { $id: assignmentId })[0];
  if (!row) throw error("COMMISSION_ASSIGNMENT_NOT_FOUND", "规则应用不存在。", 404);
  if (text(row.scope_type) === "company") {
    throw error("COMMISSION_COMPANY_ASSIGNMENT_REQUIRED", "公司默认规则不能单独终止，请使用“替换”原子切换到另一个可用版本。", 409);
  }
  if (number(row.customer_id) > 0) assertCommissionCustomerScope(db, number(row.customer_id), payload);
  else assertCommissionGlobalScope(payload);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "终止规则应用必须填写原因。");
  const now = new Date().toISOString();
  const today = commissionBusinessDate(now, text(payload.businessTimeZone || "Africa/Lagos"));
  const requestedEnd = scheduleBoundary(payload.effectiveTo || today);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedEnd)) {
    throw error("COMMISSION_EFFECTIVE_DATE_INVALID", "规则应用终止日期无效。");
  }
  if (requestedEnd < today) {
    throw error("COMMISSION_EFFECTIVE_DATE_INVALID", "规则应用不能追溯终止，请选择今天或未来日期。", 409);
  }
  const existingEnd = scheduleBoundary(row.effective_to);
  if (existingEnd && existingEnd <= today) {
    throw error("COMMISSION_ASSIGNMENT_ALREADY_ENDED", "该规则应用已经失效，不能重复终止。", 409);
  }
  const effectiveFrom = scheduleBoundary(row.effective_from);
  const canceledBeforeStart = requestedEnd <= effectiveFrom;
  const effectiveTo = canceledBeforeStart ? effectiveFrom
    : (existingEnd && existingEnd < requestedEnd ? existingEnd : requestedEnd);
  const beforePayload = parseJson(row.payload_json, {});
  const manualTermination = {
    requestedAt: now,
    requestedEffectiveTo: requestedEnd,
    effectiveTo,
    reason,
    actor: text(payload.actorUsername || payload.actor),
    canceledBeforeStart
  };
  db.run(`UPDATE commission_rule_assignment SET effective_to = $effectiveTo,
    payload_json = $payload WHERE id = $id`, {
    $effectiveTo: effectiveTo,
    $payload: json({ ...beforePayload, manualTermination }),
    $id: assignmentId
  });
  audit(db, payload, canceledBeforeStart ? "客户佣金规则应用取消" : "客户佣金规则应用终止",
    "commissionRules", assignmentId, `${row.rule_code}:v${row.version_no}`,
    canceledBeforeStart ? "取消待生效规则应用" : "终止客户佣金规则应用",
    row, { ...row, effective_to: effectiveTo, payload_json: json({ ...beforePayload, manualTermination }) },
    { assignmentId, effectiveTo, requestedEnd, reason, fallback: text(row.scope_type) === "customer" ? "客户分组或公司默认" : "公司默认" });
  return {
    assignmentId,
    scopeType: text(row.scope_type),
    effectiveTo,
    canceledBeforeStart,
    fallback: text(row.scope_type) === "customer" ? "group-or-company" : "company"
  };
}

function simulateRule(db, payload = {}) {
  const source = payload.versionId
    ? commissionRuleVersionFromDb(db, payload.versionId)
    : normalizeRuleVersion(payload.rule || payload, { amountFormatVersion: moneyFormatVersion(db, scalar) });
  const calculation = source.type === "monthly_tier" && (payload.previousBase !== undefined || payload.nextBase !== undefined)
    ? calculateMonthlyDelta(source, payload)
    : calculateCommission(source, payload);
  const amount = Number(calculation.amount ?? calculation.next?.amount ?? 0);
  const fulfillmentAmount = Math.max(0, amount);
  return {
    currencyCode:source.currencyCode,
    amountFormatVersion:moneyFormatVersion(db,scalar),
    rule: source,
    calculation,
    boundarySimulation: simulateRuleBoundaries(source),
    fulfillment: allocateFulfillment(fulfillmentAmount, source, {
      remainingReceivable: payload.remainingReceivable
    })
  };
}

function commissionPresetDefinition(modeValue, currencyValue, timeZoneValue) {
  const mode = text(modeValue || "disabled").trim();
  const currencyCode = normalizeCurrencyCode(currencyValue || "NGN");
  const businessTimeZone = text(timeZoneValue || "Africa/Lagos").trim();
  const common = {
    currencyCode,
    businessTimeZone,
    customerVisible: true,
    progressVisible: false,
    tierAlgorithm: "volume",
    deductionPercent: 50,
    goodsScope: {},
    tiers: [],
    components: []
  };
  const monthlyTiers = [
    { minAmount: 0, maxAmount: 10000000, ratePercent: 3, label: "未满一千万" },
    { minAmount: 10000000, maxAmount: 50000000, ratePercent: 5, label: "一千万至五千万" },
    { minAmount: 50000000, maxAmount: null, ratePercent: 8, label: "五千万及以上" }
  ];
  const orderTiers = [
    { minAmount: 0, maxAmount: 1000000, ratePercent: 3, label: "未满一百万" },
    { minAmount: 1000000, maxAmount: null, ratePercent: 5, label: "一百万及以上" }
  ];
  const definitions = {
    disabled: {
      name: "暂不启用客户佣金",
      description: "新订单不产生客户佣金。",
      rule: { ...common, type: "disabled", basis: "actual_payment", fulfillmentType: "monthly" }
    },
    product_monthly: {
      name: "商品比例月末结算",
      description: "按订单行商品佣金比例和实际收款对应金额计佣，月末生成应付。",
      rule: { ...common, type: "product_rate", basis: "actual_payment", fulfillmentType: "monthly" }
    },
    monthly_tier: {
      name: "客户月累计阶梯结算",
      description: "按客户自然月累计计佣基数整档计算，月末生成应付。",
      rule: {
        ...common,
        type: "monthly_tier",
        basis: "actual_payment",
        fulfillmentType: "monthly",
        progressVisible: true,
        tiers: monthlyTiers
      }
    },
    order_tier_instant: {
      name: "单笔订单阶梯即时抵扣",
      description: "首次正金额收款时按整单金额进入阶梯，本单佣金直接抵扣应收。",
      rule: {
        ...common,
        type: "order_tier",
        basis: "full_order_first_positive_payment",
        fulfillmentType: "instant_deduction",
        tiers: orderTiers
      }
    },
    monthly_tier_instant: {
      name: "月累计阶梯即时抵扣及补差",
      description: "按客户月累计金额计算差额，升档补差即时抵扣，超出应收进入佣金账户。",
      rule: {
        ...common,
        type: "monthly_tier",
        basis: "actual_payment",
        fulfillmentType: "instant_deduction",
        progressVisible: true,
        tiers: monthlyTiers
      }
    },
    advanced: {
      name: "高级自定义客户佣金",
      description: "已建立草稿，请在规则管理中配置组件、范围和兑现方式后启用。",
      rule: { ...common, type: "custom", basis: "actual_payment", fulfillmentType: "monthly" },
      draftOnly: true
    }
  };
  const definition = definitions[mode];
  if (!definition) throw error("COMMISSION_PRESET_INVALID", "客户佣金预设模式无效。", 400, { mode });
  return { mode, ...definition };
}

function applyCommissionPreset(db, payload = {}) {
  assertCommissionGlobalScope(payload);
  const definition = commissionPresetDefinition(
    payload.mode || payload.presetMode,
    payload.currencyCode || currentCommissionCurrencyCode(db),
    payload.businessTimeZone || "Africa/Lagos"
  );
  const setup = commissionSetupState(db);
  if (hasCommissionBusinessReferences(db)) throw error("COMMISSION_INITIAL_SETUP_CONFLICT", "已有业务不能重新初始化佣金规则，请使用规则管理安排后续变更。", 409);
  if (setup.status === "draft" && setup.mode === definition.mode) {
    return { ...setup, setup, versionId: setup.draftVersionId, requiresEditor: true, idempotent: true };
  }
  const modeDrafts = { ...(setup.modeDrafts || {}) };
  if (setup.status === "draft" && setup.draftVersionId) modeDrafts[setup.mode] = commissionRuleVersionFromDb(db, setup.draftVersionId);
  const savedDraft = saveRuleDraft(db, {
    ...payload,
    versionId: setup.status === "draft" ? setup.draftVersionId : undefined,
    ruleId: setup.ruleId || undefined,
    code: moneyFormatVersion(db,scalar)===2 ? `company-default-customer-commission-${currentCommissionCurrencyCode(db).toLowerCase()}` : "company-default-customer-commission",
    name: definition.name,
    description: definition.description,
    rule: modeDrafts[definition.mode] || definition.rule
  });
  const nextSetup = writeCommissionSetup(db, { status: "draft", mode: definition.mode, ruleId: savedDraft.ruleId, draftVersionId: savedDraft.versionId, modeDrafts,
    previousConfirmed: setup.status === "confirmed" ? setup : setup.previousConfirmed });
  return { ...savedDraft, status: "draft", setup: nextSetup, mode: definition.mode, requiresEditor: true };
}


function customerSnapshot(db, customerId) {
  const row = rows(db, "SELECT * FROM customer WHERE id = $id LIMIT 1", { $id: customerId })[0];
  if (!row) return null;
  const payload = parseJson(row.payload_json, {});
  const settlements = rows(db, `SELECT id, period, settled_at AS settledAt, amount, payload_json AS payloadJson
    FROM customer_commission_settlement WHERE customer_id = $customerId ORDER BY settled_at, id`, { $customerId: customerId })
    .map((settlement) => ({
      ...parseJson(settlement.payloadJson, {}),
      id: number(settlement.id),
      period: text(settlement.period),
      settledAt: text(settlement.settledAt),
      amount: number(settlement.amount)
    }));
  return {
    ...payload,
    id: number(row.id),
    name: text(row.name),
    phone: text(row.phone),
    address: text(row.address),
    salesRep: text(row.sales_rep),
    returnBalance: number(row.return_balance),
    commissionBalance: number(row.commission_balance),
    commissionSettlements: settlements
  };
}

function strictLegacySettlementCustomer(db, payload = {}) {
  const customerId = requirePositiveId(payload.customerId, "客户");
  const customer = customerSnapshot(db, customerId);
  if (!customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  const suppliedName = text(payload.customerName || payload.name).trim();
  if (suppliedName && suppliedName.toLowerCase() !== text(customer.name).trim().toLowerCase()) {
    throw error("CUSTOMER_ID_NAME_CONFLICT", "客户 ID 与名称不一致，拒绝结算。", 409,
      { customerId, customerName: customer.name, suppliedName });
  }
  return { customerId, customer };
}

function roundMoneyForCurrency(value, currencyCode, { legacyMajor = false, amountFormatVersion = 1 } = {}) {
  if (legacyMajor) {
    const step = legacyMoneyStepFor(currencyCode) * (amountFormatVersion === 2 ? moneyContext(currencyCode).factor : 1);
    const ratio = amountFormatVersion === 2 ? { numerator: BigInt(checkedMinor(value)), denominator: 1n }
      : decimalRatio(value, { legacyNumber: true, exponent: true });
    const divisor = ratio.denominator * BigInt(step);
    // The archived monthly entry used Math.round, whose negative half ties go
    // toward positive infinity. Retain that detail for old return buckets too.
    const rounded = roundMinorRatio(ratio.numerator, ratio.denominator, step);
    return ratio.numerator < 0n && (-ratio.numerator % divisor) * 2n === divisor
      ? addMinorAmounts([rounded, step]) : rounded;
  }
  const step = moneyStepFor(currencyCode);
  return Math.round(number(value) / step) * step;
}

function legacySettlementAmount(db, customerId, period, currencyCode, { withEvidence = false } = {}) {
  const payable = rows(db, `SELECT *
    FROM customer_commission_payable
    WHERE customer_id = $customerId AND period = $period AND currency_code = $currencyCode AND status <> 'void'
    ORDER BY id DESC LIMIT 1`, {
    $customerId: customerId, $period: period, $currencyCode: currencyCode
  })[0];
  const canonicalCustomerId = canonicalCommissionCustomerId(db, customerId);
  const aggregate = commissionPeriodCanonicalAggregates(db, period)
    .find(row => row.customerId === canonicalCustomerId && row.currencyCode === currencyCode);
  const result = amount => withEvidence ? { amount, aggregate, payable } : amount;
  if (payable) {
    if (normalizeCurrencyCode(payable.currency_code) !== currencyCode) {
      throw error("COMMISSION_CURRENCY_CONFLICT", "佣金应付单币种不一致，拒绝结算。", 409);
    }
    if (['paid','credited'].includes(payable.status)) throw error('COMMISSION_ALREADY_SETTLED','该客户在此周期已结算佣金。',409);
    assertCommissionPayableBasis(db, payable, aggregate);
    return result(Math.max(0, number(payable.net_payable)));
  }
  if (aggregate) return result(Math.max(0, number(aggregate.deferredAmount) - Math.max(0, number(aggregate.recoveryAmount))));
  const paymentAmount = number(scalar(db, `SELECT COALESCE(SUM(
      COALESCE((SELECT SUM(a.commission_earned) FROM order_payment_item_allocation a WHERE a.payment_id = p.id),
        ROUND((COALESCE(p.cash_amount, 0) + COALESCE(p.commission_deduction, 0)) * COALESCE(p.customer_commission_rate, 0)))
    ), 0)
    FROM order_payment p
    LEFT JOIN sales_order s ON s.order_no = p.order_no
    WHERE (p.customer_id = $customerId OR s.customer_id = $customerId)
      AND substr(p.pay_time, 1, 7) = $period
      AND (p.deleted_at IS NULL OR p.deleted_at = '')
      AND (p.recorded_action = 1 OR p.amount <> 0 OR p.cash_amount <> 0
        OR p.commission_deduction <> 0)`, { $customerId: customerId, $period: period }, 0));
  return result(Math.max(0, roundMoneyForCurrency(paymentAmount, currencyCode)));
}

function settleLegacyCommissionCompatibility(db, payload = {}) {
  const { customerId, customer } = strictLegacySettlementCustomer(db, payload);
  assertCommissionCustomerScope(db, customerId, payload);
  const currencyCode = normalizeCurrencyCode(payload.currencyCode || "NGN");
  const period = text(payload.period).trim();
  if (!/^\d{4}-\d{2}$/.test(period)) throw error("COMMISSION_PERIOD_INVALID", "佣金周期无效。", 400);
  const nowPeriod = businessPeriod(new Date().toISOString(), text(payload.businessTimeZone || "Africa/Lagos"));
  if (period >= nowPeriod) throw error("COMMISSION_PERIOD_NOT_CLOSED", "当前佣金周期尚未关闭。", 409);
  const existing = rows(db, `SELECT id FROM customer_commission_settlement
    WHERE customer_id = $customerId AND period = $period LIMIT 1`, { $customerId: customerId, $period: period })[0];
  if (existing) throw error("COMMISSION_ALREADY_SETTLED", "该客户在此周期已结算佣金。", 409);
  const settlementBasis = legacySettlementAmount(db, customerId, period, currencyCode, { withEvidence: true });
  const amount = settlementBasis.amount;
  if(number(settlementBasis.aggregate?.recoveryAmount)>0)throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED',
    '该月结涉及追偿债务，请通过佣金应付单复核及结算，旧入口不能省略追偿账户处理。',409);
  if (amount <= 0) throw error("COMMISSION_NOT_SETTLEABLE", "当前周期没有可结算的佣金。", 409);
  const targetType = text(payload.targetType || payload.type || "offline") === "account" ? "account" : "offline";
  const settledAt = new Date().toISOString();
  const creditsAccount = targetType === "account";
  const before = customerSnapshot(db, customerId);
  if (creditsAccount) {
    adjustCustomerCommissionAccount(db, customerId, currencyCode, {
      availableDelta: amount,
      occurredAt: settledAt,
      payload: { source: "legacy-settlement", period }
    });
  }
  const settlementPayload = {
    migratedCompatibility: true,
    creditsAccount,
    targetType,
    customerId,
    customerName: customer.name,
    period,
    amount,
    ...(settlementBasis.aggregate ? {
      deferredAmount: settlementBasis.aggregate.deferredAmount,
      rawEntitlement: String(settlementBasis.aggregate.rawDeferredAmount),
      entitlementStorageFormatVersion: moneyFormatVersion(db, scalar),
      ...(settlementBasis.aggregate.legacyMonthlyPolicy ? { legacyMonthlyPolicy: settlementBasis.aggregate.legacyMonthlyPolicy } : {})
    } : {}),
    currencyCode,
    settledAt,
    reason: text(payload.reason || "兼容旧版佣金结算入口")
  };
  db.run(`INSERT INTO customer_commission_settlement
    (customer_id, customer_name, period, settled_at, amount, payload_json)
    VALUES ($customerId, $customerName, $period, $settledAt, $amount, $payload)`, {
    $customerId: customerId,
    $customerName: customer.name,
    $period: period,
    $settledAt: settledAt,
    $amount: amount,
    $payload: json(settlementPayload)
  });
  if (settlementBasis.payable) db.run(`UPDATE customer_commission_payable
    SET status=$status,settlement_type=$type,settlement_reason=$reason,
      wallet_credited=wallet_credited+$wallet,offline_paid=offline_paid+$offline,
      settled_at=$now,settled_by=$actor,updated_at=$now WHERE id=$id`, {
    $status: creditsAccount ? 'credited' : 'paid', $now: settledAt,
    $type: creditsAccount?'wallet_credited':'offline_paid',$reason:settlementPayload.reason,
    $wallet:creditsAccount?amount:0,$offline:creditsAccount?0:amount,
    $actor: text(payload.actorUsername || payload.actor || 'system'), $id: settlementBasis.payable.id
  });
  const eventKey = `customer-commission:legacy-settlement:${customerId}:${period}`;
  db.run(`INSERT INTO customer_commission_ledger (
    event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
    currency_code, wallet_amount, offline_amount, balance_delta, status,
    source_type, source_id, adjustment_reason, actor, created_at, payload_json
  ) VALUES ($eventKey, $customerId, $customerName, $period, 'settlement', $settledAt,
    $currencyCode, $walletAmount, $offlineAmount, $balanceDelta, 'settled',
    'customer_commission_settlement', $sourceId, $reason, $actor, $settledAt, $payload)`, {
    $eventKey: eventKey,
    $customerId: customerId,
    $customerName: customer.name,
    $period: period,
    $settledAt: settledAt,
    $currencyCode: currencyCode,
    $walletAmount: creditsAccount ? amount : 0,
    $offlineAmount: creditsAccount ? 0 : amount,
    $balanceDelta: creditsAccount ? amount : 0,
    $sourceId: `${customerId}:${period}`,
    $reason: settlementPayload.reason,
    $actor: text(payload.actorUsername || payload.actor || "system"),
    $payload: json(settlementPayload)
  });
  const after = customerSnapshot(db, customerId);
  const auditId = audit(db, payload, "佣金结算", "customers", customerId, customer.name,
    `${customer.name} ${period} ${amount}`, before, after,
    { period, targetType, amount, creditsAccount, compatibility: true });
  const auditRows = rows(db, "SELECT id, created_at AS createdAt, actor, action, entity_type AS entityType, entity_id AS entityId, entity_no AS entityNo, summary, payload_json AS payloadJson FROM audit_log WHERE id = $id", { $id: auditId })
    .map((row) => {
      const detail = parseJson(row.payloadJson, {});
      return {
        ...row,
        before: detail.before ?? null,
        after: detail.after ?? null,
        detail: detail.detail || {},
        beforeJson: JSON.stringify(detail.before ?? null),
        afterJson: JSON.stringify(detail.after ?? null)
      };
    });
  return {
    customerId,
    customerName: customer.name,
    amount,
    period,
    targetType,
    row: after,
    auditLogIds: [auditId],
    auditRows
  };
}

function mutateCustomerCommission(db, action, payload = {}) {
  if (action === "desktop-commission-setup-confirm") return confirmCommissionSetup(db, payload);
  if (action === "desktop-commission-setup-revise") return reviseUnusedCommissionSetup(db, payload);
  if (action === "desktop-commission-rule-save") return saveRuleDraft(db, payload);
  if (action === "desktop-commission-rule-draft-delete") return deleteRuleDraft(db, payload);
  if (action === "desktop-commission-rule-activate") return activateRuleVersion(db, payload);
  if (action === "desktop-commission-rule-publish") return activateRuleVersion(db, payload);
  if (action === "desktop-commission-rule-retire") return retireRuleVersion(db, payload);
  if (action === "desktop-commission-rule-archive") return archiveRuleVersion(db, payload);
  if (action === "desktop-commission-rule-restore") return restoreRuleVersion(db, payload);
  if (action === "desktop-commission-group-save") return saveGroup(db, payload);
  if (action === "desktop-commission-group-member-save") return saveGroupMember(db, payload);
  if (action === "desktop-commission-group-members-schedule") return scheduleGroupMembers(db, payload);
  if (action === "desktop-commission-assignment-save") return saveAssignment(db, payload);
  if (action === "desktop-commission-assignment-end") return endAssignment(db, payload);
  if (action === "desktop-commission-period-generate") return generateCommissionPeriod(db, payload);
  if (action === "desktop-commission-period-review") return reviewCommissionPeriod(db, payload);
  if (action === "desktop-commission-payable-settle") return settleCommissionPayable(db, payload);
  if (action === "desktop-commission-payment-reverse") return reverseCommissionPayment(db, payload);
  if (action === "desktop-commission-adjustment-save") return saveCommissionAdjustment(db, payload);
  if (action === "desktop-commission-customer-merge") return mergeCommissionCustomers(db, payload);
  if (action === "desktop-commission-period-close") return closeCommissionPeriod(db, payload);
  if (action === "desktop-commission-preset-apply") return applyCommissionPreset(db, payload);
  if (action === "desktop-commission-rule-simulate") return simulateRule(db, payload);
  throw error("COMMISSION_ACTION_UNSUPPORTED", `不支持的客户佣金动作：${action}`, 400);
}

function listRules(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (text(filters.search)) {
    where.push("(r.name LIKE $search ESCAPE '\\' OR r.code LIKE $search ESCAPE '\\')");
    params.$search = likeValue(filters.search);
  }
  if (text(filters.currencyCode)) {
    where.push("v.currency_code = $currencyCode");
    params.$currencyCode = normalizeCurrencyCode(filters.currencyCode);
  }
  if (text(filters.status)) {
    where.push("v.status = $status");
    params.$status = text(filters.status);
  }
  if (text(filters.type) && COMMISSION_RULE_TYPES.includes(text(filters.type))) {
    where.push("v.rule_type = $type");
    params.$type = text(filters.type);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM commission_rule r
    LEFT JOIN commission_rule_version v ON v.id = (
      SELECT id FROM commission_rule_version x WHERE x.rule_id = r.id
      ORDER BY x.version_no DESC LIMIT 1
    ) ${whereSql}`;
  return paged(db, `SELECT r.id, r.code, r.name, r.description,
      r.is_system AS isSystem, r.created_at AS createdAt, r.updated_at AS updatedAt,
      v.id AS latestVersionId, v.version_no AS latestVersionNo, v.status,
      v.rule_type AS type, v.basis_type AS basis, v.fulfillment_type AS fulfillmentType,
      v.currency_code AS currencyCode, v.money_step AS moneyStep,
      v.effective_from AS effectiveFrom, v.effective_to AS effectiveTo,
      (SELECT COUNT(*) FROM commission_rule_version c WHERE c.rule_id = r.id) AS versionCount,
      (SELECT COUNT(*) FROM commission_rule_version c WHERE c.rule_id = r.id AND c.status = 'draft') AS draftCount,
      (SELECT COUNT(*) FROM commission_rule_version c WHERE c.rule_id = r.id AND c.status IN ('active', 'scheduled')) AS availableVersionCount,
      (SELECT COUNT(*) FROM commission_rule_version c WHERE c.rule_id = r.id AND c.status = 'retired') AS archivedVersionCount
    ${from} ORDER BY r.updated_at DESC, r.id DESC`, `SELECT COUNT(*) ${from}`, params, options,
  (row) => ({ ...row, isSystem: bool(row.isSystem) }));
}

function listVersions(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {
    $today: commissionBusinessDate(filters.at || new Date().toISOString(), text(filters.businessTimeZone || "Africa/Lagos"))
  };
  const assignmentVisibility = commissionAssignmentVisibilitySql(params, "a", filters);
  if (number(filters.ruleId) > 0) { where.push("v.rule_id = $ruleId"); params.$ruleId = number(filters.ruleId); }
  if (text(filters.status)) { where.push("v.status = $status"); params.$status = text(filters.status); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM commission_rule_version v JOIN commission_rule r ON r.id = v.rule_id ${whereSql}`;
  return paged(db, `SELECT v.id, v.rule_id AS ruleId, r.code, r.name,
      v.version_no AS versionNo, v.status, v.rule_type AS type,
      v.basis_type AS basis, v.tier_algorithm AS tierAlgorithm,
      v.fulfillment_type AS fulfillmentType, v.currency_code AS currencyCode,
      v.money_step AS moneyStep, v.business_time_zone AS businessTimeZone,
      v.customer_visible AS customerVisible, v.progress_visible AS progressVisible,
      v.effective_from AS effectiveFrom, v.effective_to AS effectiveTo,
      v.activated_at AS activatedAt, v.activated_by AS activatedBy,
      v.change_reason AS changeReason, v.snapshot_json AS snapshotJson,
      v.payload_json AS payloadJson, v.created_at AS createdAt, v.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM commission_rule_tier t WHERE t.rule_version_id = v.id) AS tierCount,
      (SELECT COUNT(*) FROM commission_rule_component c WHERE c.rule_version_id = v.id) AS componentCount,
      (SELECT COUNT(*) FROM commission_rule_goods_scope s WHERE s.rule_version_id = v.id) AS goodsScopeCount,
      (SELECT COUNT(*) FROM commission_rule_assignment a
        WHERE a.rule_version_id = v.id AND ${assignmentVisibility}) AS assignmentCount,
      (SELECT COUNT(*) FROM commission_rule_assignment a WHERE a.rule_version_id = v.id AND ${assignmentVisibility}
        AND ${currentRuleAssignmentSql(db, "a")}) AS currentAssignmentCount
    ${from} ORDER BY v.rule_id, v.version_no DESC`, `SELECT COUNT(*) ${from}`, params, options,
  (row) => ({
    ...row,
    customerVisible: bool(row.customerVisible),
    progressVisible: bool(row.progressVisible),
    snapshot: parseJson(row.snapshotJson, {}),
    payload: parseJson(row.payloadJson, {}),
    availabilityStatus: text(row.status) === "draft" ? "draft"
      : text(row.status) === "retired" ? "archived" : "available"
  }));
}

function listGroups(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (text(filters.search)) { where.push("(g.name LIKE $search ESCAPE '\\' OR g.code LIKE $search ESCAPE '\\')"); params.$search = likeValue(filters.search); }
  if (text(filters.status)) { where.push("g.status = $status"); params.$status = text(filters.status); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const businessTimeZone = text(filters.businessTimeZone || "Africa/Lagos");
  const today = commissionBusinessDate(filters.at || new Date().toISOString(), businessTimeZone);
  params.$today = today;
  const memberScope = commissionCustomerVisibilitySql(params, "m.customer_id", filters);
  const from = `FROM customer_commission_group g ${whereSql}`;
  return paged(db, `SELECT g.id, g.code, g.name, g.status, g.description,
      g.created_at AS createdAt, g.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM customer_commission_group_member m
       WHERE m.group_id = g.id AND ${currentGroupMemberSql('m')} AND ${memberScope}) AS memberCount,
      (SELECT COUNT(*) FROM customer_commission_group_member m
       WHERE m.group_id = g.id AND m.effective_from > $today AND ${memberScope}) AS pendingJoinCount,
      (SELECT COUNT(*) FROM customer_commission_group_member m
       WHERE m.group_id = g.id AND ${currentGroupMemberSql('m')} AND ${memberScope}
         AND m.effective_to IS NOT NULL AND m.effective_to <> '' AND m.effective_to > $today) AS pendingExitCount
    ${from} ORDER BY g.name, g.id`, `SELECT COUNT(*) ${from}`, params, options);
}

function listCommissionCustomers(db, options = {}) {
  const filters = options.filters || {};
  const where = ["NOT EXISTS (SELECT 1 FROM customer_commission_merge merge_row WHERE merge_row.source_customer_id = c.id AND merge_row.status = 'completed')"];
  const params = {};
  const search = text(filters.search || filters.keyword).trim();
  if (search) {
    params.$search = likeValue(search);
    where.push(`(c.name LIKE $search ESCAPE '\\' OR c.phone LIKE $search ESCAPE '\\'
      OR c.sales_rep LIKE $search ESCAPE '\\' OR CAST(c.id AS TEXT) LIKE $search ESCAPE '\\')`);
  }
  const exactName = text(filters.exactName).trim();
  if (exactName) {
    where.push("lower(trim(COALESCE(c.name_key, c.name, ''))) = lower(trim($exactName))");
    params.$exactName = exactName;
  }
  if (number(filters.customerId) > 0) {
    where.push("c.id = $customerId");
    params.$customerId = number(filters.customerId);
  }
  appendCommissionSalesScope(where, params, "c.id", filters);
  const businessTimeZone = text(filters.businessTimeZone || "Africa/Lagos");
  params.$today = commissionBusinessDate(filters.at || new Date().toISOString(), businessTimeZone);
  const whereSql = `WHERE ${where.join(" AND ")}`;
  const from = `FROM customer c ${whereSql}`;
  return paged(db, `SELECT c.id, c.name, c.phone, c.sales_rep AS salesRep,
      (SELECT m.group_id FROM customer_commission_group_member m
       WHERE m.customer_id = c.id AND ${currentGroupMemberSql('m')}
       ORDER BY m.effective_from DESC, m.id DESC LIMIT 1) AS currentGroupId,
      (SELECT g.name FROM customer_commission_group_member m
       JOIN customer_commission_group g ON g.id = m.group_id
       WHERE m.customer_id = c.id AND ${currentGroupMemberSql('m')}
       ORDER BY m.effective_from DESC, m.id DESC LIMIT 1) AS currentGroupName,
      (SELECT m.effective_from FROM customer_commission_group_member m
       WHERE m.customer_id = c.id AND m.effective_from > $today
       ORDER BY m.effective_from, m.id LIMIT 1) AS pendingEffectiveFrom,
      (SELECT g.name FROM customer_commission_group_member m
       JOIN customer_commission_group g ON g.id = m.group_id
       WHERE m.customer_id = c.id AND m.effective_from > $today
       ORDER BY m.effective_from, m.id LIMIT 1) AS pendingGroupName
    ${from} ORDER BY c.name COLLATE NOCASE, c.id`, `SELECT COUNT(*) ${from}`, params, options);
}

function listCommissionGroupMembers(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (number(filters.groupId) > 0) {
    where.push("m.group_id = $groupId");
    params.$groupId = number(filters.groupId);
  }
  if (number(filters.customerId) > 0) {
    where.push("m.customer_id = $customerId");
    params.$customerId = number(filters.customerId);
  }
  const search = text(filters.search || filters.keyword).trim();
  if (search) {
    params.$search = likeValue(search);
    where.push(`(COALESCE(c.name, m.customer_name_snapshot) LIKE $search ESCAPE '\\'
      OR c.phone LIKE $search ESCAPE '\\' OR c.sales_rep LIKE $search ESCAPE '\\')`);
  }
  appendCommissionSalesScope(where, params, "m.customer_id", filters);
  const businessTimeZone = text(filters.businessTimeZone || "Africa/Lagos");
  const today = commissionBusinessDate(filters.at || new Date().toISOString(), businessTimeZone);
  params.$today = today;
  const mode = text(filters.mode || "current");
  if (mode === "current") {
    where.push(currentGroupMemberSql('m'));
  } else if (mode === "pending") {
    where.push(`(m.effective_from > $today OR
      (m.effective_from <= $today AND m.effective_to IS NOT NULL AND m.effective_to <> '' AND m.effective_to > $today))`);
  } else if (mode === "history") {
    where.push("m.effective_to IS NOT NULL", "m.effective_to <> ''", "m.effective_to <= $today");
  } else {
    throw error("COMMISSION_GROUP_MEMBER_MODE_INVALID", "分组成员查询状态无效。");
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM customer_commission_group_member m
    JOIN customer_commission_group g ON g.id = m.group_id
    LEFT JOIN customer c ON c.id = m.customer_id ${whereSql}`;
  return paged(db, `SELECT m.id, m.group_id AS groupId, g.name AS groupName,
      m.customer_id AS customerId, COALESCE(c.name, m.customer_name_snapshot) AS customerName,
      c.phone, c.sales_rep AS salesRep, m.effective_from AS effectiveFrom,
      m.effective_to AS effectiveTo, m.reason, m.actor, m.created_at AS createdAt,
      (SELECT next_m.group_id FROM customer_commission_group_member next_m
       WHERE next_m.customer_id = m.customer_id AND next_m.effective_from = m.effective_to
       ORDER BY next_m.id DESC LIMIT 1) AS nextGroupId,
      (SELECT next_g.name FROM customer_commission_group_member next_m
       JOIN customer_commission_group next_g ON next_g.id = next_m.group_id
       WHERE next_m.customer_id = m.customer_id AND next_m.effective_from = m.effective_to
       ORDER BY next_m.id DESC LIMIT 1) AS nextGroupName
    ${from} ORDER BY CASE WHEN m.effective_from > $today THEN m.effective_from ELSE COALESCE(m.effective_to, '9999-12-31') END,
      COALESCE(c.name, m.customer_name_snapshot) COLLATE NOCASE, m.id`, `SELECT COUNT(*) ${from}`, params, options,
  (row) => ({
    ...row,
    transitionType: text(row.effectiveFrom) > today ? "assign"
      : (text(row.effectiveTo) > today ? (row.nextGroupId ? "transfer" : "remove") : "history")
  }));
}

function listAssignments(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const today = commissionBusinessDate(filters.at || new Date().toISOString(), text(filters.businessTimeZone || "Africa/Lagos"));
  const params = { $today: today };
  const visibilityParams = { $today: today };
  const assignmentVisibility = commissionAssignmentVisibilitySql(visibilityParams, "a", filters);
  Object.assign(params, visibilityParams);
  where.push(assignmentVisibility);
  const memberScope = commissionCustomerVisibilitySql(params, "gm.customer_id", filters);
  const customerScope = commissionCustomerVisibilitySql(params, "customer_count.id", filters);
  const assignmentSource = ruleAssignmentScheduleSource(db);
  if (text(filters.scopeType)) { where.push("a.scope_type = $scopeType"); params.$scopeType = text(filters.scopeType); }
  if (number(filters.customerId) > 0) { where.push("a.customer_id = $customerId"); params.$customerId = number(filters.customerId); }
  if (number(filters.groupId) > 0) { where.push("a.group_id = $groupId"); params.$groupId = number(filters.groupId); }
  if (number(filters.ruleVersionId) > 0) { where.push("a.rule_version_id = $ruleVersionId"); params.$ruleVersionId = number(filters.ruleVersionId); }
  const search = text(filters.search || filters.keyword).trim();
  if (search) {
    where.push(`(r.name LIKE $search ESCAPE '\\' OR r.code LIKE $search ESCAPE '\\'
      OR COALESCE(g.name, '') LIKE $search ESCAPE '\\'
      OR COALESCE(c.name, a.customer_name_snapshot, '') LIKE $search ESCAPE '\\')`);
    params.$search = likeValue(search);
  }
  const status = text(filters.status || filters.mode).trim();
  if (status === "active") {
    where.push("a.effective_from <= $today", "(a.effective_to IS NULL OR a.effective_to = '' OR a.effective_to > $today)");
  } else if (status === "pending") {
    where.push("a.effective_from > $today", "(a.effective_to IS NULL OR a.effective_to = '' OR a.effective_to > a.effective_from)", "a.payload_json NOT LIKE '%\"manualTermination\"%'");
  } else if (status === "expired") {
    where.push("a.effective_to IS NOT NULL", "a.effective_to <> ''", "a.effective_to <= $today", "a.payload_json NOT LIKE '%\"manualTermination\"%'");
  } else if (status === "terminated") {
    where.push("a.effective_to IS NOT NULL", "a.effective_to <> ''", "(a.effective_to <= $today OR a.effective_to <= a.effective_from)", "a.payload_json LIKE '%\"manualTermination\"%'");
  } else if (status === "history") {
    where.push("a.effective_to IS NOT NULL", "a.effective_to <> ''", "(a.effective_to <= $today OR (a.effective_to <= a.effective_from AND a.payload_json LIKE '%\"manualTermination\"%'))");
  } else if (status && status !== "all") {
    throw error("COMMISSION_ASSIGNMENT_STATUS_INVALID", "规则应用查询状态无效。");
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM ${assignmentSource} a
    JOIN commission_rule_version v ON v.id = a.rule_version_id
    JOIN commission_rule r ON r.id = v.rule_id
    LEFT JOIN customer_commission_group g ON g.id = a.group_id
    LEFT JOIN customer c ON c.id = a.customer_id ${whereSql}`;
  const result = paged(db, `SELECT a.id, a.scope_type AS scopeType, a.group_id AS groupId,
      COALESCE(g.name, '') AS groupName, a.customer_id AS customerId,
      COALESCE(c.name, a.customer_name_snapshot, '') AS customerName,
      a.rule_version_id AS ruleVersionId, r.code AS ruleCode, r.name AS ruleName,
      v.version_no AS versionNo, v.status AS versionStatus,
      v.rule_type AS ruleType, v.currency_code AS currencyCode,
      a.effective_from AS effectiveFrom, a.effective_to AS effectiveTo,
      a.reason, a.actor, a.created_at AS createdAt, a.payload_json AS payloadJson,
      CASE a.scope_type WHEN 'customer' THEN 1 WHEN 'group' THEN 2 ELSE 3 END AS priority,
      CASE a.scope_type
        WHEN 'customer' THEN 1
        WHEN 'group' THEN (SELECT COUNT(*) FROM customer_commission_group_member gm
          WHERE gm.group_id = a.group_id AND ${currentGroupMemberSql('gm')} AND ${memberScope})
        ELSE (SELECT COUNT(*) FROM customer customer_count
          WHERE ${customerScope} AND NOT EXISTS (SELECT 1 FROM customer_commission_merge merge_row
            WHERE merge_row.source_customer_id = customer_count.id AND merge_row.status = 'completed'))
      END AS affectedCustomerCount
    ${from} ORDER BY
      CASE WHEN a.effective_from > $today THEN 0
        WHEN a.effective_to IS NULL OR a.effective_to = '' OR a.effective_to > $today THEN 1 ELSE 2 END,
      a.effective_from DESC, a.id DESC`, `SELECT COUNT(*) ${from}`, params, options,
  (row) => {
    const payload = parseJson(row.payloadJson, {});
    const manualTermination = payload.manualTermination && typeof payload.manualTermination === "object"
      ? payload.manualTermination : null;
    const effectiveFrom = scheduleBoundary(row.effectiveFrom);
    const effectiveTo = scheduleBoundary(row.effectiveTo);
    const canceledBeforeStart = Boolean(manualTermination?.canceledBeforeStart) || Boolean(effectiveTo && effectiveTo <= effectiveFrom);
    const applicationStatus = canceledBeforeStart ? "terminated"
      : effectiveFrom > today ? "pending"
        : (!effectiveTo || effectiveTo > today) ? "active"
        : manualTermination ? "terminated" : "expired";
    return {
      ...row,
      payload,
      manualTermination,
      applicationStatus,
      terminationScheduled: Boolean(manualTermination && effectiveTo > today),
      scopeLabel: text(row.scopeType) === "customer" ? "单客户"
        : text(row.scopeType) === "group" ? "客户分组" : "公司默认",
      targetName: text(row.scopeType) === "customer" ? text(row.customerName)
        : text(row.scopeType) === "group" ? text(row.groupName) : "全公司",
      affectedCustomerCount: number(row.affectedCustomerCount),
      priority: number(row.priority)
    };
  });
  const summary = rows(db, `SELECT
      SUM(CASE WHEN effective_from <= $today
        AND (effective_to IS NULL OR effective_to = '' OR effective_to > $today) THEN 1 ELSE 0 END) AS activeCount,
      SUM(CASE WHEN effective_from > $today
        AND (effective_to IS NULL OR effective_to = '' OR effective_to > effective_from)
        AND payload_json NOT LIKE '%"manualTermination"%' THEN 1 ELSE 0 END) AS pendingCount,
      SUM(CASE WHEN effective_to IS NOT NULL AND effective_to <> ''
        AND (effective_to <= $today OR (effective_to <= effective_from AND payload_json LIKE '%"manualTermination"%')) THEN 1 ELSE 0 END) AS historyCount,
      SUM(CASE WHEN effective_to IS NOT NULL AND effective_to <> '' AND (effective_to <= $today OR effective_to <= effective_from)
        AND payload_json LIKE '%"manualTermination"%' THEN 1 ELSE 0 END) AS terminatedCount
    FROM ${assignmentSource} a WHERE ${assignmentVisibility}`, visibilityParams)[0] || {};
  result.summary = {
    activeCount: number(summary.activeCount),
    pendingCount: number(summary.pendingCount),
    historyCount: number(summary.historyCount),
    terminatedCount: number(summary.terminatedCount)
  };
  return result;
}

function listCommissionAccounts(db, options = {}) {
  const rollup=moneyFormatVersion(db,scalar)===2 && require('./money-projection-support').projectionReady(db);
  const ledgerSource=rollup?'money_commission_rollup':'customer_commission_ledger';
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (number(filters.customerId) > 0) {
    where.push("a.customer_id = $customerId");
    params.$customerId = canonicalCommissionCustomerId(db, number(filters.customerId));
  }
  if (text(filters.currencyCode)) { where.push("a.currency_code = $currencyCode"); params.$currencyCode = normalizeCurrencyCode(filters.currencyCode); }
  if (text(filters.search)) {
    where.push("(c.name LIKE $search ESCAPE '\\' OR c.phone LIKE $search ESCAPE '\\')");
    params.$search = likeValue(filters.search);
  }
  appendCommissionSalesScope(where, params, "a.customer_id", filters);
  where.push("a.customer_id = COALESCE(cc.canonicalCustomerId, a.customer_id)");
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const cte = `WITH RECURSIVE ${commissionCustomerCanonicalCteDefinitions()}`;
  const from = `FROM customer_commission_account a
    LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId = a.customer_id
    JOIN customer c ON c.id = a.customer_id ${whereSql}`;
  return paged(db, `${cte} SELECT a.customer_id AS customerId, c.name AS customerName,
      c.sales_rep AS salesRep, c.phone, a.currency_code AS currencyCode,
      a.available_balance AS availableBalance, a.recovery_balance AS recoveryBalance,
      a.created_at AS createdAt, a.updated_at AS updatedAt,
      (SELECT ${rollup?'COALESCE(SUM(l.event_count),0)':'COUNT(*)'} FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code) AS ledgerCount,
      (SELECT COALESCE(SUM(l.earned_amount), 0) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled')) AS lifetimeEarned
    ${from} ORDER BY c.name, a.currency_code, a.customer_id`, `${cte} SELECT COUNT(*) ${from}`, params, options);
}

function commissionLedgerEntitlementPeriodSql(alias = "l") {
  return `(CASE WHEN ${alias}.source_type='historical_repair' AND ${alias}.event_type='settlement'
    THEN COALESCE(json_extract(${alias}.payload_json,'$.sourcePeriod'),${alias}.period) ELSE ${alias}.period END)`;
}

function listCustomerCommissionSummary(db, options = {}) {
  const rollup=moneyFormatVersion(db,scalar)===2 && require('./money-projection-support').projectionReady(db);
  const ledgerSource=rollup?'money_commission_rollup':'customer_commission_ledger';
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (number(filters.customerId) > 0) {
    where.push("a.customer_id = $customerId");
    params.$customerId = canonicalCommissionCustomerId(db, number(filters.customerId));
  }
  if (text(filters.currencyCode)) { where.push("a.currency_code = $currencyCode"); params.$currencyCode = normalizeCurrencyCode(filters.currencyCode); }
  if (text(filters.search)) {
    where.push("(c.name LIKE $search ESCAPE '\\' OR c.phone LIKE $search ESCAPE '\\')");
    params.$search = likeValue(filters.search);
  }
  appendCommissionSalesScope(where, params, "a.customer_id", filters);
  const period = text(filters.period).trim();
  params.$period = period;
  const periodFilter = period ? `AND ${rollup?'l.entitlement_period':commissionLedgerEntitlementPeriodSql()} = $period` : "";
  const payablePeriodFilter = period ? "AND p.period = $period" : "";
  const salesPeriodFilter = period ? `AND substr(o.${rollup?'event_date':'accounting_date'}, 1, 7) = $period` : "";
  where.push("a.customer_id = COALESCE(cc.canonicalCustomerId, a.customer_id)");
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const cte = `WITH RECURSIVE ${commissionCustomerCanonicalCteDefinitions()}`;
  const from = `FROM customer_commission_account a
    LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId = a.customer_id
    JOIN customer c ON c.id = a.customer_id ${whereSql}`;
  return paged(db, `${cte} SELECT a.customer_id AS customerId, c.name AS customerName,
      c.sales_rep AS salesRep, a.currency_code AS currencyCode,
      a.available_balance AS availableBalance, a.recovery_balance AS recoveryBalance,
      COALESCE((SELECT SUM(o.${rollup?'active_order_amount':'order_amount'}) FROM ${rollup?'money_financial_customer_month_rollup':'sales_order'} o
        WHERE o.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND ${rollup?'o.currency_code':"COALESCE(NULLIF(o.commission_currency_code, ''), 'NGN')"} = a.currency_code
          ${rollup?"AND o.event_type='order'":"AND o.financial_effective = 1 AND COALESCE(o.deleted_at, '') = ''"} ${salesPeriodFilter}), 0) AS salesAmount,
      COALESCE((SELECT SUM(l.base_amount) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled') ${periodFilter}), 0) AS commissionBase,
      COALESCE((SELECT SUM(l.earned_amount) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled') ${periodFilter}), 0) AS earnedAmount,
      COALESCE((SELECT SUM(l.deduction_amount) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled') ${periodFilter}), 0) AS instantDeduction,
      COALESCE((SELECT SUM(l.wallet_amount) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled') ${periodFilter}), 0) AS walletAmount,
      COALESCE((SELECT SUM(l.deferred_amount) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled') ${periodFilter}), 0) AS deferredAmount,
      COALESCE((SELECT SUM(l.offline_amount) FROM ${ledgerSource} l
        WHERE l.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled') ${periodFilter}), 0) AS offlineAmount,
      COALESCE((SELECT SUM(p.net_payable) FROM customer_commission_payable p
        WHERE p.customer_id IN (SELECT a.customer_id UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=a.customer_id)
          AND p.currency_code = a.currency_code
          AND p.status IN ('draft', 'reviewed') ${payablePeriodFilter}), 0) AS netPayable
    ${from} ORDER BY c.name, a.currency_code, a.customer_id`, `${cte} SELECT COUNT(*) ${from}`, params, options);
}

function listLedger(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (number(filters.customerId) > 0) {
    where.push("l.customer_id IN (SELECT $customerId UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=$customerId)");
    params.$customerId = canonicalCommissionCustomerId(db, number(filters.customerId));
  }
  if (text(filters.period)) { where.push("l.period = $period"); params.$period = text(filters.period); }
  if (text(filters.eventType)) { where.push("l.event_type = $eventType"); params.$eventType = text(filters.eventType); }
  if (number(filters.settlementPayableId) > 0) {
    where.push("l.source_type='commission_payable' AND l.source_id=$settlementPayableId AND l.event_type='settlement' AND json_extract(l.payload_json,'$.reversalOfLedgerId') IS NULL");
    params.$settlementPayableId = String(number(filters.settlementPayableId));
  }
  if (text(filters.currencyCode)) { where.push("l.currency_code = $currencyCode"); params.$currencyCode = normalizeCurrencyCode(filters.currencyCode); }
  if (text(filters.exactCustomer)) {
    where.push("lower(trim(COALESCE(canonical_customer.name, l.customer_name_snapshot))) = lower(trim($exactCustomer))");
    params.$exactCustomer = text(filters.exactCustomer);
  } else if (text(filters.customer || filters.search)) {
    where.push("COALESCE(canonical_customer.name, l.customer_name_snapshot) LIKE $customerSearch ESCAPE '\\'");
    params.$customerSearch = likeValue(filters.customer || filters.search);
  }
  appendCommissionSalesScope(where, params, "COALESCE(cc.canonicalCustomerId, l.customer_id)", filters);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const cte = `WITH RECURSIVE ${commissionCustomerCanonicalCteDefinitions()}`;
  const from = `FROM customer_commission_ledger l
    LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId = l.customer_id
    LEFT JOIN customer canonical_customer
      ON canonical_customer.id = COALESCE(cc.canonicalCustomerId, l.customer_id) ${whereSql}`;
  return paged(db, `${cte} SELECT l.id, l.event_key AS eventKey,
      l.customer_id AS sourceCustomerId,
      COALESCE(cc.canonicalCustomerId, l.customer_id) AS customerId,
      l.customer_name_snapshot AS customerName,
      l.customer_name_snapshot AS customerNameSnapshot,
      COALESCE(canonical_customer.name, l.customer_name_snapshot) AS canonicalCustomerName,
      l.period, l.event_type AS eventType,
      occurred_at AS occurredAt, order_id AS orderId, order_no AS orderNo,
      order_line_id AS orderLineId, payment_id AS paymentId, return_id AS returnId,
      return_no AS returnNo, rule_version_id AS ruleVersionId,
      currency_code AS currencyCode, base_amount AS baseAmount,
      earned_amount AS earnedAmount, deduction_amount AS deductionAmount,
      wallet_amount AS walletAmount, offline_amount AS offlineAmount,
      deferred_amount AS deferredAmount, recovery_amount AS recoveryAmount,
      balance_delta AS balanceDelta, recovery_delta AS recoveryDelta,
      status, source_type AS sourceType, source_id AS sourceId,
      adjustment_reason AS adjustmentReason, actor, created_at AS createdAt,
      json_extract(l.payload_json,'$.paymentChannel') AS paymentChannel,
      json_extract(l.payload_json,'$.financeTransactionId') AS financeTransactionId,
      EXISTS (SELECT 1 FROM customer_commission_ledger reversal WHERE reversal.event_key='customer-commission:settlement-reversal:' || l.id) AS paymentReversed
    ${from} ORDER BY l.occurred_at DESC, l.id DESC`, `${cte} SELECT COUNT(*) ${from}`, params, options);
}

function commissionCustomerVisibilitySql(params, customerIdColumn, filters) {
  const where = [];
  appendCommissionSalesScope(where, params, customerIdColumn, filters);
  return where.length ? where.join(" AND ") : "1 = 1";
}

function commissionAssignmentVisibilitySql(params, alias, filters) {
  // Shared rule/group configuration is visible to eligible scoped users, while
  // personal appointments and customer counts obey the trusted sales scope.
  const where = [];
  appendCommissionSalesScope(where, params, `${alias}.customer_id`, filters);
  return where.length ? `(${alias}.scope_type <> 'customer' OR (${where.join(" AND ")}))` : "1 = 1";
}

function appendCommissionSalesScope(where, params, customerIdColumn, filters = {}) {
  if (!Object.prototype.hasOwnProperty.call(filters, "__scopeSalesReps")) return;
  const scope = Array.isArray(filters.__scopeSalesReps)
    ? [...new Set(filters.__scopeSalesReps.map((value) => text(value).trim().toLowerCase()).filter(Boolean))]
    : [];
  if (!scope.length) {
    where.push("1 = 0");
    return;
  }
  const placeholders = scope.map((value, index) => {
    const key = `$commissionScope${index}`;
    params[key] = value;
    return key;
  });
  where.push(`EXISTS (SELECT 1 FROM customer c_scope WHERE c_scope.id = ${customerIdColumn}
    AND lower(trim(COALESCE(c_scope.sales_rep, ''))) IN (${placeholders.join(", ")}))`);
}

function listPeriods(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (text(filters.status)) { where.push("status = $status"); params.$status = text(filters.status); }
  if (text(filters.period)) { where.push("period = $period"); params.$period = text(filters.period); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM customer_commission_period ${whereSql}`;
  return paged(db, `SELECT id, period, business_time_zone AS businessTimeZone,
      status, generated_at AS generatedAt, generated_by AS generatedBy,
      reviewed_at AS reviewedAt, reviewed_by AS reviewedBy,
      closed_at AS closedAt, closed_by AS closedBy, revision
    ${from} ORDER BY period DESC, id DESC`, `SELECT COUNT(*) ${from}`, params, options);
}

function listPayables(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if(text(filters.currencyCode)) {where.push('p.currency_code=$currencyCode');params.$currencyCode=normalizeCurrencyCode(filters.currencyCode);}
  if (text(filters.period)) { where.push("p.period = $period"); params.$period = text(filters.period); }
  if (text(filters.status)) { where.push("p.status = $status"); params.$status = text(filters.status); }
  if (number(filters.customerId) > 0) {
    where.push("COALESCE(cc.canonicalCustomerId, p.customer_id) = $customerId");
    params.$customerId = canonicalCommissionCustomerId(db, number(filters.customerId));
  }
  if (text(filters.exactCustomer)) {
    where.push("lower(trim(COALESCE(canonical_customer.name, p.customer_name_snapshot))) = lower(trim($exactCustomer))");
    params.$exactCustomer = text(filters.exactCustomer);
  } else if (text(filters.customer || filters.search)) {
    where.push("COALESCE(canonical_customer.name, p.customer_name_snapshot) LIKE $customerSearch ESCAPE '\\'");
    params.$customerSearch = likeValue(filters.customer || filters.search);
  }
  appendCommissionSalesScope(where, params, "COALESCE(cc.canonicalCustomerId, p.customer_id)", filters);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const cte = `WITH RECURSIVE ${commissionCustomerCanonicalCteDefinitions()}`;
  const from = `FROM customer_commission_payable p
    LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId = p.customer_id
    LEFT JOIN customer canonical_customer
      ON canonical_customer.id = COALESCE(cc.canonicalCustomerId, p.customer_id) ${whereSql}`;
  return paged(db, `${cte} SELECT p.id, p.payable_no AS payableNo, p.period_id AS periodId,
      p.period, p.customer_id AS sourceCustomerId,
      COALESCE(cc.canonicalCustomerId, p.customer_id) AS customerId,
      p.customer_name_snapshot AS customerNameSnapshot,
      COALESCE(canonical_customer.name, p.customer_name_snapshot) AS customerName,
      currency_code AS currencyCode, status, base_amount AS baseAmount,
      gross_earned AS grossEarned, instant_deduction AS instantDeduction,
      wallet_credited AS walletCredited, offline_paid AS offlinePaid,
      recovery_amount AS recoveryAmount, adjustment_amount AS adjustmentAmount,
      json_extract(p.payload_json,'$.deferredAmount') AS grossDeferred,
      json_extract(p.payload_json,'$.recoveryOffset') AS recoveryOffset,
      MAX(0,recovery_amount-json_extract(p.payload_json,'$.recoveryOffset')) AS remainingRecovery,
      net_payable AS netPayable, settlement_type AS settlementType,
      reviewed_at AS reviewedAt, reviewed_by AS reviewedBy,
      settled_at AS settledAt, settled_by AS settledBy,
      settlement_reason AS settlementReason, revision,
      created_at AS createdAt, updated_at AS updatedAt
    ${from} ORDER BY p.period DESC, p.id DESC`, `${cte} SELECT COUNT(*) ${from}`, params, options);
}

function listPayableItems(db, options = {}) {
  const filters = options.filters || {};
  const payableId = number(filters.payableId || options.payableId);
  const where = [];
  const params = {};
  if (payableId > 0) { where.push("i.payable_id = $payableId"); params.$payableId = payableId; }
  if (text(filters.eventType)) { where.push("l.event_type = $eventType"); params.$eventType = text(filters.eventType); }
  const requestedCustomerId = number(filters.customerId);
  if (requestedCustomerId > 0) {
    where.push("COALESCE(cc.canonicalCustomerId, p.customer_id) = $customerId");
    params.$customerId = canonicalCommissionCustomerId(db, requestedCustomerId);
  }
  appendCommissionSalesScope(where, params, "COALESCE(cc.canonicalCustomerId, p.customer_id)", filters);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const cte = `WITH RECURSIVE ${commissionCustomerCanonicalCteDefinitions()}`;
  const from = `FROM customer_commission_payable_item i
    JOIN customer_commission_payable p ON p.id = i.payable_id
    LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId = p.customer_id
    JOIN customer_commission_ledger l ON l.id = i.ledger_id ${whereSql}`;
  return paged(db, `${cte} SELECT i.id, i.payable_id AS payableId, p.payable_no AS payableNo,
      p.currency_code AS currencyCode,
      i.ledger_id AS ledgerId, i.line_index AS lineIndex, i.amount,
      l.event_key AS eventKey, l.event_type AS eventType, l.occurred_at AS occurredAt,
      l.order_no AS orderNo, l.return_no AS returnNo, l.base_amount AS baseAmount,
      l.earned_amount AS earnedAmount, l.deferred_amount AS deferredAmount,
      l.recovery_delta AS recoveryDelta, l.adjustment_reason AS adjustmentReason
    ${from} ORDER BY i.line_index, i.id`, `${cte} SELECT COUNT(*) ${from}`, params, options);
}

function listAdjustments(db, options = {}) {
  const filters = options.filters || {};
  const where = [];
  const params = {};
  if (number(filters.customerId) > 0) {
    where.push("COALESCE(cc.canonicalCustomerId, a.customer_id) = $customerId");
    params.$customerId = canonicalCommissionCustomerId(db, number(filters.customerId));
  }
  if (text(filters.period)) { where.push("a.period = $period"); params.$period = text(filters.period); }
  if (text(filters.currencyCode)) { where.push("a.currency_code = $currencyCode"); params.$currencyCode = normalizeCurrencyCode(filters.currencyCode); }
  appendCommissionSalesScope(where, params, "COALESCE(cc.canonicalCustomerId, a.customer_id)", filters);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const cte = `WITH RECURSIVE ${commissionCustomerCanonicalCteDefinitions()}`;
  const from = `FROM customer_commission_adjustment a
    LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId = a.customer_id
    LEFT JOIN customer canonical_customer
      ON canonical_customer.id = COALESCE(cc.canonicalCustomerId, a.customer_id) ${whereSql}`;
  return paged(db, `${cte} SELECT a.id, a.adjustment_no AS adjustmentNo,
      a.customer_id AS sourceCustomerId,
      COALESCE(cc.canonicalCustomerId, a.customer_id) AS customerId,
      a.customer_name_snapshot AS customerNameSnapshot,
      COALESCE(canonical_customer.name, a.customer_name_snapshot) AS customerName,
      a.period, a.currency_code AS currencyCode, a.amount,
      a.adjustment_type AS adjustmentType, a.source_type AS sourceType,
      a.source_id AS sourceId, a.rule_version_id AS ruleVersionId,
      a.reason, a.actor, a.created_at AS createdAt, a.ledger_id AS ledgerId
    ${from} ORDER BY a.created_at DESC, a.id DESC`, `${cte} SELECT COUNT(*) ${from}`, params, options);
}

function commissionPeriodValue(value, timeZone = "Africa/Lagos") {
  const raw = text(value).trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return businessPeriod(raw || new Date().toISOString(), timeZone);
}

function trustedCommissionNow(payload = {}) {
  if (process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES === "1" && text(payload.testNow).trim()) {
    const parsed = new Date(text(payload.testNow));
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function commissionPeriodRow(db, period) {
  return rows(db, "SELECT * FROM customer_commission_period WHERE period = $period LIMIT 1", { $period: period })[0] || null;
}

function ensureCommissionPeriod(db, period, timeZone, actor) {
  const now = new Date().toISOString();
  db.run(`INSERT OR IGNORE INTO customer_commission_period
    (period, business_time_zone, status, generated_by, generated_at, revision, payload_json)
    VALUES ($period, $timeZone, 'open', $actor, $now, 0, '{}')`, {
    $period: period, $timeZone: timeZone, $actor: actor, $now: now
  });
  return commissionPeriodRow(db, period);
}

function legacyMonthlySqlPolicy(v2) {
  const legacyStep=legacyMoneyStepFor('NGN')*(v2?moneyContext('NGN').factor:1);
  const legacyMarker=`CASE WHEN l.currency_code='NGN'
    AND ((l.event_type='legacy_payment_earned' AND l.source_type='order_payment')
      OR (l.event_type='legacy_return_reversal' AND l.source_type='return_order')) THEN 1 ELSE 0 END`;
  const legacyPolicy=`CASE WHEN (${legacyMarker})=1 AND l.actor='system-migration' AND r.code='legacy-product-rate-monthly'
    AND v.version_no=1 AND v.created_by='system-migration'
    AND v.rule_type='product_rate' AND v.basis_type='actual_payment' AND v.fulfillment_type='monthly'
    AND v.currency_code='NGN' AND v.money_step=${legacyStep}
    AND json_valid(v.snapshot_json) AND json_extract(v.snapshot_json,'$.code')='legacy-product-rate-monthly-v1'
    AND json_extract(v.snapshot_json,'$.type')='product_rate' AND json_extract(v.snapshot_json,'$.basis')='actual_payment'
    AND json_extract(v.snapshot_json,'$.fulfillmentType')='monthly' AND json_extract(v.snapshot_json,'$.currencyCode')='NGN'
    AND json_extract(v.snapshot_json,'$.moneyStep')=${legacyStep}
    AND json_valid(l.payload_json) AND json_extract(l.payload_json,'$.migrated')=1
    AND l.earned_amount=l.deferred_amount AND l.deduction_amount=0 AND l.wallet_amount=0
    AND l.offline_amount=0 AND l.recovery_delta=0 THEN 1 ELSE 0 END`;
  return {legacyStep,legacyMarker,legacyPolicy};
}

function commissionPeriodCanonicalAggregates(db, period) {
  const v2=moneyFormatVersion(db,scalar)===2;
  const query=(sql,params)=>rows(db,v2?sql.replace(/\bSUM\(/g,'money_sum('):sql,params);
  const posted=value=>v2?checkedMinor(value):Math.round(value);
  const {legacyStep,legacyMarker,legacyPolicy}=legacyMonthlySqlPolicy(v2);
  const canonicalByCustomerId = new Map();
  const canonicalId = (customerIdValue) => {
    const customerId = number(customerIdValue);
    if (!canonicalByCustomerId.has(customerId)) {
      canonicalByCustomerId.set(customerId, canonicalCommissionCustomerId(db, customerId));
    }
    return canonicalByCustomerId.get(customerId);
  };
  const byKey = new Map();
  const ensureAggregate = (customerIdValue, currencyCodeValue, customerNameValue = "") => {
    const sourceCustomerId = number(customerIdValue);
    const customerId = canonicalId(sourceCustomerId);
    const currencyCode = normalizeCurrencyCode(currencyCodeValue);
    const key = `${customerId}:${currencyCode}`;
    if (!byKey.has(key)) {
      const customer = customerById(db, customerId);
      byKey.set(key, {
        key,
        customerId,
        customerName: text(customer?.name || customerNameValue),
        currencyCode,
        baseAmount: 0,
        grossEarned: 0,
        instantDeduction: 0,
        walletCredited: 0,
        offlinePaid: 0,
        deferredAmount: 0,
        legacyDeferredAmount: 0,
        legacyDeferredByCustomer: new Map(),
        ordinaryDeferredByCustomer: new Map(),
        hasLegacyMonthlyPolicy: false,
        recoveryAmount: 0,
        adjustmentAmount: 0,
        sourceCustomerIds: new Set(),
        ledgerRevision: 0,
        ledgerRows: []
      });
    }
    const aggregate = byKey.get(key);
    aggregate.sourceCustomerIds.add(sourceCustomerId);
    return aggregate;
  };

  const periodRows = query( `SELECT l.customer_id AS customerId,
      MAX(l.customer_name_snapshot) AS customerName, l.currency_code AS currencyCode,
      (${legacyMarker}) AS legacyMarker, (${legacyPolicy}) AS legacyPolicy,
      MIN(l.rule_version_id) AS legacyRuleVersionId,
      COALESCE(SUM(l.base_amount), 0) AS baseAmount,
      COALESCE(SUM(l.earned_amount), 0) AS grossEarned,
      COALESCE(SUM(l.deduction_amount), 0) AS instantDeduction,
      COALESCE(SUM(l.wallet_amount), 0) AS walletCredited,
      COALESCE(SUM(l.offline_amount), 0) AS offlinePaid,
      COALESCE(SUM(l.deferred_amount), 0) AS deferredAmount,
      COALESCE(SUM(CASE WHEN l.event_type = 'adjustment' THEN l.earned_amount ELSE 0 END), 0) AS adjustmentAmount
    FROM customer_commission_ledger l
    LEFT JOIN commission_rule_version v ON v.id=l.rule_version_id
    LEFT JOIN commission_rule r ON r.id=v.rule_id
    WHERE l.period = $period AND l.status IN ('posted', 'settled') AND l.event_type <> 'settlement'
    GROUP BY l.customer_id, l.currency_code,legacyMarker,legacyPolicy`, { $period: period });
  for (const row of periodRows) {
    if(row.legacyMarker && !row.legacyPolicy) throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED',
      '旧月结佣金缺少完整冻结规则或历史渠道证据，不能推测舍入规则。请核对原始台账及迁移凭证。',409,
      {period,customerId:row.customerId,currencyCode:row.currencyCode});
    const aggregate = ensureAggregate(row.customerId, row.currencyCode, row.customerName);
    aggregate.baseAmount = v2 ? addMinorAmounts([aggregate.baseAmount,number(row.baseAmount)]) : aggregate.baseAmount+number(row.baseAmount);
    aggregate.grossEarned = v2 ? addMinorAmounts([aggregate.grossEarned,number(row.grossEarned)]) : aggregate.grossEarned+number(row.grossEarned);
    aggregate.instantDeduction = v2 ? addMinorAmounts([aggregate.instantDeduction,number(row.instantDeduction)]) : aggregate.instantDeduction+number(row.instantDeduction);
    aggregate.walletCredited = v2 ? addMinorAmounts([aggregate.walletCredited,number(row.walletCredited)]) : aggregate.walletCredited+number(row.walletCredited);
    aggregate.offlinePaid = v2 ? addMinorAmounts([aggregate.offlinePaid,number(row.offlinePaid)]) : aggregate.offlinePaid+number(row.offlinePaid);
    aggregate.deferredAmount = v2 ? addMinorAmounts([aggregate.deferredAmount,number(row.deferredAmount)]) : aggregate.deferredAmount+number(row.deferredAmount);
    if(row.legacyPolicy){
      aggregate.hasLegacyMonthlyPolicy=true;
      aggregate.legacyRuleVersionIds ||= new Set();aggregate.legacyRuleVersionIds.add(number(row.legacyRuleVersionId));
      const original=number(row.customerId),previous=aggregate.legacyDeferredByCustomer.get(original)||0;
      aggregate.legacyDeferredByCustomer.set(original,v2?addMinorAmounts([previous,number(row.deferredAmount)]):previous+number(row.deferredAmount));
      aggregate.legacyDeferredAmount=v2?addMinorAmounts([aggregate.legacyDeferredAmount,number(row.deferredAmount)])
        :aggregate.legacyDeferredAmount+number(row.deferredAmount);
    }else{const original=number(row.customerId),previous=aggregate.ordinaryDeferredByCustomer.get(original)||0;
      aggregate.ordinaryDeferredByCustomer.set(original,v2?addMinorAmounts([previous,number(row.deferredAmount)]):previous+number(row.deferredAmount));}
    aggregate.adjustmentAmount = v2 ? addMinorAmounts([aggregate.adjustmentAmount,number(row.adjustmentAmount)]) : aggregate.adjustmentAmount+number(row.adjustmentAmount);
  }

  const recoveryRows = query( `SELECT customer_id AS customerId, currency_code AS currencyCode,
      COALESCE(SUM(recovery_delta), 0) AS recoveryAmount, MAX(id) AS ledgerRevision
    FROM customer_commission_ledger
    WHERE status IN ('posted', 'settled')
    GROUP BY customer_id, currency_code`, {});
  for (const row of recoveryRows) {
    const aggregate = ensureAggregate(row.customerId, row.currencyCode);
    aggregate.recoveryAmount = v2 ? addMinorAmounts([aggregate.recoveryAmount,number(row.recoveryAmount)]) : aggregate.recoveryAmount+number(row.recoveryAmount);
    aggregate.ledgerRevision = Math.max(aggregate.ledgerRevision, number(row.ledgerRevision));
  }

  const itemRows = query( `SELECT id, customer_id AS customerId,
      currency_code AS currencyCode, occurred_at AS occurredAt,
      (CASE WHEN period = $period THEN deferred_amount ELSE 0 END) - recovery_delta AS amount
    FROM customer_commission_ledger
    WHERE status IN ('posted', 'settled')
      AND ((period = $period AND deferred_amount <> 0 AND event_type <> 'settlement')
        OR recovery_delta <> 0)
    ORDER BY occurred_at, id`, { $period: period });
  for (const row of itemRows) {
    const aggregate = ensureAggregate(row.customerId, row.currencyCode);
    if (number(row.amount) !== 0) aggregate.ledgerRows.push({...row,amount:posted(number(row.amount))});
  }

  return [...byKey.values()].map((aggregate) => {
    const rawDeferredAmount=v2?checkedMinor(aggregate.deferredAmount):aggregate.deferredAmount;
    const buckets=[...aggregate.legacyDeferredByCustomer].sort(([a],[b])=>a-b).map(([customerId,raw])=>({customerId,raw,
      posted:roundMoneyForCurrency(raw,aggregate.currencyCode,{legacyMajor:true,amountFormatVersion:v2?2:1})}));
    const legacyPosted=v2?addMinorAmounts(buckets.map(bucket=>bucket.posted)):buckets.reduce((sum,bucket)=>sum+bucket.posted,0);
    const ordinaryDeferred=v2?addMinorAmounts([rawDeferredAmount,-aggregate.legacyDeferredAmount])
      :posted(rawDeferredAmount-aggregate.legacyDeferredAmount);
    const deferredAmount=v2?addMinorAmounts([ordinaryDeferred,legacyPosted]):ordinaryDeferred+legacyPosted;
    const delta=deferredAmount-rawDeferredAmount;
    const legacyMonthlyPolicy=aggregate.hasLegacyMonthlyPolicy?{version:1,currencyCode:aggregate.currencyCode,
      ruleVersionIds:[...aggregate.legacyRuleVersionIds].sort((a,b)=>a-b),
      storageFormatVersion:v2?2:1,moneyStep:String(legacyStep),rawDeferred:String(aggregate.legacyDeferredAmount),
      buckets:buckets.map(bucket=>({customerId:bucket.customerId,rawDeferred:String(bucket.raw),postedDeferred:String(bucket.posted)})),
      postedDeferred:String(legacyPosted),rawEntitlement:String(rawDeferredAmount),postedEntitlement:String(deferredAmount),roundingDifference:String(delta)}:null;
    return {
    ...aggregate,
    baseAmount: posted(aggregate.baseAmount),
    grossEarned: posted(aggregate.grossEarned),
    instantDeduction: posted(aggregate.instantDeduction),
    walletCredited: posted(aggregate.walletCredited),
    offlinePaid: posted(aggregate.offlinePaid),
    rawDeferredAmount,
    ordinaryDeferredAmount:ordinaryDeferred,
    deferredAmount,
    ...(legacyMonthlyPolicy?{legacyMonthlyPolicy}:{}),
    recoveryAmount: Math.max(0, posted(aggregate.recoveryAmount)),
    adjustmentAmount: posted(aggregate.adjustmentAmount),
    sourceCustomerIds: [...aggregate.sourceCustomerIds].sort((left, right) => left - right),
    ledgerRows: aggregate.ledgerRows.sort((left, right) =>
      text(left.occurredAt).localeCompare(text(right.occurredAt)) || number(left.id) - number(right.id))
  };}).filter((aggregate) => aggregate.deferredAmount !== 0 || aggregate.recoveryAmount > 0);
}

function commissionPayableBasis(aggregate = {}) {
  const basis = {
    customerId:number(aggregate.customerId),currencyCode:text(aggregate.currencyCode),
    sourceCustomerIds:aggregate.sourceCustomerIds || [],
    ledgerRevision:number(aggregate.ledgerRevision),
    baseAmount:number(aggregate.baseAmount),grossEarned:number(aggregate.grossEarned),
    instantDeduction:number(aggregate.instantDeduction),walletCredited:number(aggregate.walletCredited),offlinePaid:number(aggregate.offlinePaid),
    deferredAmount:number(aggregate.deferredAmount),recoveryAmount:number(aggregate.recoveryAmount),
    ledgerRows:(aggregate.ledgerRows || []).map(row=>[number(row.id),number(row.amount)])
  };
  if(aggregate.legacyMonthlyPolicy)basis.legacyMonthlyPolicy=aggregate.legacyMonthlyPolicy;
  return {...basis,fingerprint:crypto.createHash('sha256').update(JSON.stringify(basis)).digest('hex')};
}

function assertCommissionPayableBasis(db, payable, aggregate) {
  const basis = commissionPayableBasis(aggregate || {customerId:payable.customer_id,currencyCode:payable.currency_code});
  const saved = parseJson(payable.payload_json, {});
  if(saved.basisReviewRequired===true || (saved.sourceBasisFingerprint && !saved.basisFingerprint))
    throw error('COMMISSION_PAYABLE_STALE','金额单位已升级，请重新计算应付单并复核后再结算。',409);
  const legacyItems = saved.basisFingerprint ? null : rows(db,`SELECT ledger_id AS id,amount FROM customer_commission_payable_item
    WHERE payable_id=$id ORDER BY line_index`,{$id:payable.id}).map(row=>[number(row.id),number(row.amount)]);
  const unchanged = saved.basisFingerprint ? saved.basisFingerprint === basis.fingerprint
    : JSON.stringify(legacyItems) === JSON.stringify(basis.ledgerRows)
      && number(payable.net_payable) === Math.max(0,basis.deferredAmount-basis.recoveryAmount)
      && number(payable.recovery_amount) === basis.recoveryAmount
      && number(payable.gross_earned) === basis.grossEarned;
  if (!unchanged) throw error('COMMISSION_PAYABLE_STALE','应付依据已变化，请重新计算未结算单并复核后再结算。',409);
  return basis;
}

function rawSettlementEntitlement(db, saved, currencyCode, postedAmount, {aggregate=null,sourceBuckets=null,sourceCustomerId=null} = {}) {
  if(saved.rawEntitlement===undefined || ![1,2].includes(saved.entitlementStorageFormatVersion))return null;
  const version=moneyFormatVersion(db,scalar),sourceVersion=saved.entitlementStorageFormatVersion;
  const convert=value=>{
    // New snapshots preserve decimal strings. Registered V1 backup amounts
    // become checked integers during V2 conversion, so both exact forms are
    // valid evidence in the active snapshot.
    if(typeof value==='number'){
      if(!Number.isSafeInteger(value))throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','原月结金额证据不是安全整数。',409);
      value=String(value);
    }
    if(typeof value!=='string')throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','原月结金额证据不是精确金额。',409);
    decimalRatio(value,{exponent:true});
    if(sourceVersion===version){
      if(sourceVersion===2 && !/^-?\d+$/.test(value))throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','最小单位权益证据必须为整数。',409);
      return sourceVersion===2?checkedMinor(BigInt(value)):number(value);
    }
    if(sourceVersion===1 && version===2)return require('../shared/money').decimalToMinor(value,currencyCode,{posting:false});
    throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','原月结金额证据的单位与当前账本不一致。',409);
  };
  const raw=convert(saved.rawEntitlement);
  if(saved.legacyMonthlyPolicy){
    const policy=saved.legacyMonthlyPolicy;
    if(policy.version!==1 || policy.currencyCode!==currencyCode || policy.storageFormatVersion!==sourceVersion
      || String(policy.moneyStep)!==String(legacyMoneyStepFor(currencyCode)*(sourceVersion===2?moneyContext(currencyCode).factor:1)))
      throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结取整规则证据不完整。',409);
    let trustedBuckets=null;
    if(aggregate?.legacyMonthlyPolicy){
      trustedBuckets=new Map((aggregate.legacyMonthlyPolicy.buckets||[]).map(bucket=>[bucket.customerId,bucket]));
      const ownSources=saved.sourceCustomerIds===undefined?[sourceCustomerId]:saved.sourceCustomerIds;
      if(!Array.isArray(policy.buckets)||!policy.buckets.length || !Array.isArray(ownSources)||!ownSources.length
        || ownSources.some(id=>!Number.isSafeInteger(id)||id<=0) || new Set(ownSources).size!==ownSources.length
        || policy.buckets.some(bucket=>!trustedBuckets.has(bucket.customerId)||!ownSources.includes(bucket.customerId))
        || sourceBuckets && (policy.buckets.length!==sourceBuckets.size||policy.buckets.some(bucket=>!sourceBuckets.has(bucket.customerId))))
        throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结取整凭证的原客户身份与持久化来源不一致。',409);
      const neededRules=new Set(sourceBuckets?[...sourceBuckets.values()].flatMap(bucket=>[...bucket.ruleVersionIds]):aggregate.legacyMonthlyPolicy.ruleVersionIds);
      if(!Array.isArray(policy.ruleVersionIds)||!policy.ruleVersionIds.length||new Set(policy.ruleVersionIds).size!==policy.ruleVersionIds.length
        || policy.ruleVersionIds.some(id=>!Number.isSafeInteger(id)||id<=0||!neededRules.has(id))||policy.ruleVersionIds.length!==neededRules.size)
        throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结取整凭证的冻结规则与持久化来源不一致。',409);
    }
    const originalLegacy=convert(policy.rawDeferred),roundedLegacy=convert(policy.postedDeferred);
    let bucketRaw=originalLegacy,bucketPosted=roundMoneyForCurrency(originalLegacy,currencyCode,{legacyMajor:true,amountFormatVersion:version});
    if(policy.buckets){
      if(!Array.isArray(policy.buckets)||!policy.buckets.length||new Set(policy.buckets.map(bucket=>bucket.customerId)).size!==policy.buckets.length
        ||policy.buckets.some(bucket=>!Number.isSafeInteger(bucket.customerId)||bucket.customerId<=0))
        throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结原客户分组证据不完整。',409);
      const rawValues=[],postedValues=[];
      for(const bucket of policy.buckets){const original=convert(bucket.rawDeferred),posted=convert(bucket.postedDeferred);
        const trusted=sourceBuckets?.get(bucket.customerId)||trustedBuckets?.get(bucket.customerId);
        if(trusted && (original!==number(trusted.rawDeferred)||posted!==number(trusted.postedDeferred)))
          throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结原客户金额与持久化来源不一致。',409);
        if(roundMoneyForCurrency(original,currencyCode,{legacyMajor:true,amountFormatVersion:version})!==posted)
          throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结原客户分组取整证据不一致。',409);
        rawValues.push(original);postedValues.push(posted);}
      bucketRaw=version===2?addMinorAmounts(rawValues):rawValues.reduce((sum,value)=>sum+value,0);
      bucketPosted=version===2?addMinorAmounts(postedValues):postedValues.reduce((sum,value)=>sum+value,0);
    }
    const roundingDifference=convert(policy.roundingDifference),expectedDifference=version===2?addMinorAmounts([bucketPosted,-bucketRaw]):bucketPosted-bucketRaw;
    if(bucketRaw!==originalLegacy || bucketPosted!==roundedLegacy || roundingDifference!==expectedDifference
      || convert(policy.rawEntitlement)!==raw || convert(policy.postedEntitlement)!==number(saved.deferredAmount)
      || (version===2?addMinorAmounts([raw,roundingDifference]):raw+roundingDifference)!==number(saved.deferredAmount))
      throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧月结原始权益与取整依据不一致。',409);
  }else if(raw!==number(saved.deferredAmount))throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','结算的原始权益与支付依据存在差额，但缺少取整凭证。',409);
  if(number(saved.deferredAmount)<number(postedAmount))throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','已支付金额超过原月结结算依据。',409);
  return raw;
}

function legacyPaidSettlementEvidence(db,payable,aggregate) {
  const saved=parseJson(payable.payload_json,{}),ids=saved.legacySettlementIds;
  if(saved.migrated!==true || !Array.isArray(ids) || !ids.length || ids.some(id=>!Number.isSafeInteger(id)||id<=0)
    || new Set(ids).size!==ids.length || payable.settled_by!=='system-migration'
    || payable.payable_no!==`LEGACY-${payable.period.replace('-','')}-${payable.customer_id}`
    || !aggregate?.legacyMonthlyPolicy || number(aggregate.ordinaryDeferredByCustomer?.get(payable.customer_id))!==0)return null;
  const bucket=aggregate.legacyMonthlyPolicy.buckets?.find(item=>item.customerId===payable.customer_id);
  const originalRaw=bucket?number(bucket.rawDeferred):aggregate.rawDeferredAmount;
  const originalPosted=bucket?number(bucket.postedDeferred):aggregate.deferredAmount;
  if(aggregate.legacyMonthlyPolicy.buckets && !bucket)return null;
  const items=rows(db,`SELECT i.amount,s.id AS settlementId,s.customer_id AS customerId,s.period,s.amount AS sourceAmount,s.payload_json AS sourcePayload,
      l.source_id AS sourceId,l.source_type AS sourceType,l.event_type AS eventType,l.actor,l.rule_version_id AS ruleVersionId,
      l.currency_code AS currencyCode,l.status,l.wallet_amount AS walletAmount,l.offline_amount AS offlineAmount,l.payload_json AS ledgerPayload
    FROM customer_commission_payable_item i JOIN customer_commission_ledger l ON l.id=i.ledger_id
    JOIN customer_commission_settlement s ON CAST(s.id AS TEXT)=l.source_id
    WHERE i.payable_id=$id ORDER BY i.line_index`,{$id:payable.id});
  if(items.length!==ids.length)return null;
  const versions=new Set(aggregate.legacyMonthlyPolicy.ruleVersionIds),found=new Set(),v2=moneyFormatVersion(db,scalar)===2;let total=0;
  for(const item of items){
    const source=parseJson(item.sourcePayload,{}),ledger=parseJson(item.ledgerPayload,{});
    const evidenceObjects=[source,ledger.legacySettlement];
    for(const evidence of evidenceObjects){
      if(!evidence || typeof evidence!=='object' || Array.isArray(evidence)
        || Object.hasOwn(evidence,'currencyCode') && evidence.currencyCode!==item.currencyCode
        || Object.hasOwn(evidence,'commissionCurrencyCode') && evidence.commissionCurrencyCode!==item.currencyCode
        || Object.hasOwn(evidence,'amountFormatVersion') && evidence.amountFormatVersion!==(v2?2:1))
        throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧佣金结算凭证的币种或金额单位与关系台账不一致，请核对原始凭证。',409);
      if(['rawEntitlement','entitlementStorageFormatVersion','legacyMonthlyPolicy'].some(field=>Object.hasOwn(evidence,field))){
        if(evidence.rawEntitlement===undefined||![1,2].includes(evidence.entitlementStorageFormatVersion)
          || !evidence.legacyMonthlyPolicy||evidence.legacyMonthlyPolicy.version!==1||!Number.isSafeInteger(evidence.deferredAmount))
          throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧结算显式原权益凭证不完整，不能忽略该凭证。',409);
        const scoped={...aggregate,legacyMonthlyPolicy:{...aggregate.legacyMonthlyPolicy,buckets:[{customerId:payable.customer_id,
          rawDeferred:String(originalRaw),postedDeferred:String(originalPosted)}]}};
        const raw=rawSettlementEntitlement(db,evidence,item.currencyCode,item.sourceAmount,{aggregate:scoped,sourceCustomerId:payable.customer_id});
        if(raw!==originalRaw || evidence.deferredAmount!==originalPosted || item.sourceAmount!==originalPosted)
          throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧结算显式原权益与原客户实际支付依据不一致。',409);
      }
    }
    const comparedSource={...source};
    // V2 conversion stamps root payload metadata; it need not repeat those
    // stamps inside the older immutable legacySettlement copy.
    if(ledger.legacySettlement && typeof ledger.legacySettlement==='object'){
      if(!Object.hasOwn(ledger.legacySettlement,'currencyCode') && source.currencyCode===item.currencyCode)delete comparedSource.currencyCode;
      if(!Object.hasOwn(ledger.legacySettlement,'amountFormatVersion') && source.amountFormatVersion===(v2?2:1))delete comparedSource.amountFormatVersion;
    }
    if(!ids.includes(item.settlementId) || found.has(item.settlementId) || item.customerId!==payable.customer_id || item.period!==payable.period
      || item.sourceType!=='legacy_settlement' || item.actor!=='system-migration' || !versions.has(item.ruleVersionId)
      || !['legacy_offline_payment','legacy_wallet_credit'].includes(item.eventType) || item.currencyCode!==payable.currency_code
      || !['posted','settled'].includes(item.status)
      || ledger.migrated!==true || !require('node:util').isDeepStrictEqual(ledger.legacySettlement,comparedSource)
      || item.amount!==item.sourceAmount || item.amount!==number(item.walletAmount)+number(item.offlineAmount))return null;
    found.add(item.settlementId);total=v2?addMinorAmounts([total,item.amount]):total+item.amount;
  }
  if(total!==originalPosted || total!==number(payable.wallet_credited)+number(payable.offline_paid))return null;
  return {raw:originalRaw,posted:originalPosted};
}

function settledLegacyPolicySources(db,{period=null,customerId=null}={}){
  const v2=moneyFormatVersion(db,scalar)===2,{legacyPolicy}=legacyMonthlySqlPolicy(v2),result=new Map();
  if(period===null&&customerId===null)throw error('COMMISSION_SOURCE_SCOPE_REQUIRED','佣金来源核对必须限定周期或客户。',409);
  const filters=[],params={};
  if(period!==null){filters.push('p.period=$period');params.$period=period;}
  if(customerId!==null){filters.push('p.customer_id=$customerId');params.$customerId=customerId;}
  const scope=filters.join(' AND ');
  const grouped=rows(db,`SELECT i.payable_id,l.customer_id,l.rule_version_id,COALESCE(${v2?'money_sum':'SUM'}(l.deferred_amount),0) AS rawDeferred
    FROM customer_commission_payable_item i JOIN customer_commission_payable p ON p.id=i.payable_id
    JOIN customer_commission_ledger l ON l.id=i.ledger_id LEFT JOIN commission_rule_version v ON v.id=l.rule_version_id
    LEFT JOIN commission_rule r ON r.id=v.rule_id WHERE p.status IN ('paid','credited')
      AND ${scope}
      AND l.period=p.period AND l.currency_code=p.currency_code AND (${legacyPolicy})=1
    GROUP BY i.payable_id,l.customer_id,l.rule_version_id`,params);
  for(const row of grouped){
    if(!result.has(row.payable_id))result.set(row.payable_id,new Map());const buckets=result.get(row.payable_id);
    if(!buckets.has(row.customer_id))buckets.set(row.customer_id,{rawDeferred:0,ruleVersionIds:new Set()});
    const bucket=buckets.get(row.customer_id);bucket.rawDeferred=v2?addMinorAmounts([bucket.rawDeferred,number(row.rawDeferred)]):bucket.rawDeferred+number(row.rawDeferred);
    bucket.ruleVersionIds.add(row.rule_version_id);
  }
  for(const buckets of result.values())for(const bucket of buckets.values())bucket.postedDeferred=roundMoneyForCurrency(bucket.rawDeferred,'NGN',{legacyMajor:true,amountFormatVersion:v2?2:1});
  return result;
}

function settledCommissionDeferredAmount(db, payable, { rawEntitlement=false,aggregate=null,legacyEvidence=undefined,legacyPolicyRequired=false,sourceBuckets=null } = {}) {
  const saved = parseJson(payable.payload_json, {});
  if(saved.migrated===true && saved.legacySettlementIds){
    const evidence=legacyEvidence===undefined?legacyPaidSettlementEvidence(db,payable,aggregate):legacyEvidence;
    return evidence?(rawEntitlement?evidence.raw:evidence.posted):null;
  }
  const requirePolicy=legacyPolicyRequired || Boolean(aggregate?.legacyMonthlyPolicy);
  if(requirePolicy && (saved.rawEntitlement===undefined || ![1,2].includes(saved.entitlementStorageFormatVersion)
    || !saved.legacyMonthlyPolicy || typeof saved.legacyMonthlyPolicy!=='object' || Array.isArray(saved.legacyMonthlyPolicy)
    || saved.legacyMonthlyPolicy.version!==1 || !Number.isSafeInteger(saved.deferredAmount)))
    throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','已结算旧佣金缺少完整的原始权益、金额单位或取整凭证，不能推测已结覆盖。',409);
  if(saved.rawEntitlement!==undefined){
    const raw=rawSettlementEntitlement(db,saved,payable.currency_code,payable.net_payable,{aggregate:requirePolicy?aggregate:null,
      sourceBuckets:requirePolicy?(sourceBuckets||new Map()):sourceBuckets,sourceCustomerId:payable.customer_id});
    if(requirePolicy && raw===null)throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','已结算旧佣金的原始权益依据待核对。',409);
    if(rawEntitlement)return raw;
  }
  if (Number.isSafeInteger(saved.deferredAmount)) return saved.deferredAmount;
  const settlement = rows(db, `SELECT payload_json FROM customer_commission_ledger
    WHERE event_key = $eventKey AND status IN ('posted', 'settled')`, {
    $eventKey: `customer-commission:settlement:${payable.id}`
  })[0];
  const settled = parseJson(settlement?.payload_json, {});
  if (Number.isSafeInteger(settled.grossDeferred)) return settled.grossDeferred;
  // Older payables have no basis snapshot. Their saved source items, rather
  // than today's recovery balance or net payment, establish the deferred base.
  const items = rows(db, `SELECT l.period, l.event_type, l.deferred_amount
    FROM customer_commission_payable_item i
    JOIN customer_commission_ledger l ON l.id = i.ledger_id
    WHERE i.payable_id = $id`, { $id: payable.id });
  if (!items.length) return null;
  return items.filter(item => item.period === payable.period && item.event_type !== 'settlement')
    .reduce((sum, item) => sum + number(item.deferred_amount), 0);
}

function customerCommissionDeletionBlockReason(db, customerIdValue) {
  const customerId = requirePositiveId(customerIdValue, '客户');
  const params = { $customerId: customerId };
  const customer = rows(db, 'SELECT commission_balance,payload_json FROM customer WHERE id=$customerId', params)[0];
  if (!customer) return '';
  if (number(customer.commission_balance) !== 0 || number(parseJson(customer.payload_json, {}).commissionRecoveryBalance) !== 0
      || scalar(db, `SELECT 1 FROM customer_commission_account WHERE customer_id=$customerId
        AND (available_balance<>0 OR recovery_balance<>0) LIMIT 1`, params, 0)) {
    return '存在未清零的佣金余额或追偿债务';
  }
  // These identities are already protected by RESTRICT foreign keys. Keep
  // preflight consistent with that protection and preserve merged history.
  if (scalar(db, `SELECT 1 FROM customer_commission_merge WHERE source_customer_id=$customerId
      OR target_customer_id=$customerId LIMIT 1`, params, 0)) return '存在关联的客户合并历史';
  const payables = rows(db, 'SELECT * FROM customer_commission_payable WHERE customer_id=$customerId AND status<>\'void\' ORDER BY id', params);
  if (payables.some(row => ['draft', 'reviewed'].includes(row.status))) return '存在尚未结算的佣金应付单';
  const v2=moneyFormatVersion(db, scalar) === 2, sum = v2 ? 'money_sum' : 'SUM';
  const {legacyMarker,legacyPolicy}=legacyMonthlySqlPolicy(v2);
  const buckets = rows(db, `SELECT l.period,l.currency_code,${sum}(l.deferred_amount) AS amount,
      ${sum}(CASE WHEN (${legacyPolicy})=1 THEN l.deferred_amount ELSE 0 END) AS legacyAmount,
      SUM(CASE WHEN (${legacyMarker})=1 AND (${legacyPolicy})=0 THEN 1 ELSE 0 END) AS missingProof,
      MAX(CASE WHEN (${legacyPolicy})=1 THEN l.rule_version_id ELSE NULL END) AS legacyRuleVersionId
    FROM customer_commission_ledger l LEFT JOIN commission_rule_version v ON v.id=l.rule_version_id
    LEFT JOIN commission_rule r ON r.id=v.rule_id WHERE l.customer_id=$customerId
      AND l.status IN ('posted','settled') AND l.event_type<>'settlement'
    GROUP BY l.period,l.currency_code`, params);
  if(buckets.some(row=>row.missingProof))return '佣金历史结算依据待核对';
  const key = row => `${row.period}:${row.currency_code}`;
  const legacyBuckets=new Set(buckets.filter(row=>row.legacyRuleVersionId).map(key));
  const legacyAggregates=new Map(buckets.filter(row=>row.legacyRuleVersionId && !row.missingProof).map(row=>{
    const ordinary=v2?addMinorAmounts([row.amount,-row.legacyAmount]):row.amount-row.legacyAmount,
      postedLegacy=roundMoneyForCurrency(row.legacyAmount,row.currency_code,{legacyMajor:true,amountFormatVersion:v2?2:1});return [key(row),{
    rawDeferredAmount:row.amount,ordinaryDeferredAmount:ordinary,ordinaryDeferredByCustomer:new Map([[customerId,ordinary]]),recoveryAmount:0,
    deferredAmount:v2?addMinorAmounts([ordinary,postedLegacy]):ordinary+postedLegacy,
    legacyMonthlyPolicy:{ruleVersionIds:[row.legacyRuleVersionId],buckets:[{customerId,rawDeferred:String(row.legacyAmount),
      postedDeferred:String(roundMoneyForCurrency(row.legacyAmount,row.currency_code,{legacyMajor:true,amountFormatVersion:v2?2:1}))}]}
  }];}));
  const sourceBuckets=legacyBuckets.size?settledLegacyPolicySources(db,{customerId}):new Map();
  const deferred = new Map(buckets.map(row => [key(row), BigInt(Math.round(number(row.amount)))]));
  const paid = new Map();
  const coveredLegacySettlementIds=new Set();
  for (const payable of payables) {
    const savedPayable=parseJson(payable.payload_json,{});
    let amount;
    try{amount=settledCommissionDeferredAmount(db, payable, {rawEntitlement:true,aggregate:legacyAggregates.get(key(payable)),
      legacyPolicyRequired:legacyBuckets.has(key(payable)),sourceBuckets:sourceBuckets.get(payable.id)||null});}
    catch(problem){if(problem.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED')return '佣金历史结算依据待核对';throw problem;}
    if (amount === null || !Number.isSafeInteger(Math.round(amount))) return '佣金历史结算依据待核对';
    const bucket = key(payable);
    paid.set(bucket, (paid.get(bucket) || 0n) + BigInt(Math.round(amount)));
    if(savedPayable.migrated===true)for(const id of savedPayable.legacySettlementIds||[])coveredLegacySettlementIds.add(id);
  }
  const paidPayableKeys=new Set(payables.filter(row=>['paid','credited'].includes(row.status)).map(key));
  for(const settlement of rows(db,'SELECT * FROM customer_commission_settlement WHERE customer_id=$customerId ORDER BY id',params)){
    if(coveredLegacySettlementIds.has(settlement.id))continue;
    const saved=parseJson(settlement.payload_json,{}),currencyCode=text(saved.currencyCode);
    const bucket=`${settlement.period}:${currencyCode}`;
    if(paidPayableKeys.has(bucket))continue;
    let amount;
    try{amount=rawSettlementEntitlement(db,saved,currencyCode,settlement.amount);}
    catch(problem){if(problem.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED')return '佣金历史结算依据待核对';throw problem;}
    if(amount===null)return '佣金历史结算依据待核对';
    paid.set(bucket,(paid.get(bucket)||0n)+BigInt(Math.round(amount)));
  }
  for (const bucket of new Set([...deferred.keys(), ...paid.keys()])) {
    if ((deferred.get(bucket) || 0n) !== (paid.get(bucket) || 0n)) return '存在未结清或待核对的佣金权益';
  }
  return '';
}

function assertCommissionPeriodPayableCoverage(db, period, aggregates, requireComplete = true) {
  const sourceBuckets=aggregates.some(row=>row.legacyMonthlyPolicy)?settledLegacyPolicySources(db,{period}):new Map();
  const canonicalIds = new Map();
  const keyFor = (customerId, currencyCode) => {
    const id = number(customerId);
    if (!canonicalIds.has(id)) canonicalIds.set(id, canonicalCommissionCustomerId(db, id));
    return `${canonicalIds.get(id)}:${normalizeCurrencyCode(currencyCode)}`;
  };
  const current = new Map(aggregates.map(item => [keyFor(item.customerId, item.currencyCode), item]));
  const groups = new Map();
  for (const payable of rows(db, `SELECT * FROM customer_commission_payable
    WHERE period = $period AND status <> 'void' ORDER BY id`, { $period: period })) {
    const key = keyFor(payable.customer_id, payable.currency_code);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(payable);
  }
  const settledKeys = new Set();
  for(const settlement of rows(db,'SELECT * FROM customer_commission_settlement WHERE period=$period ORDER BY id',{$period:period})){
    const saved=parseJson(settlement.payload_json,{}),currencyCode=text(saved.currencyCode),key=keyFor(settlement.customer_id,currencyCode);
    if(groups.has(key))continue;
    const aggregate=current.get(key),raw=rawSettlementEntitlement(db,saved,currencyCode,settlement.amount);
    if(raw===null || raw!==number(aggregate?.rawDeferredAmount) || number(settlement.amount)!==number(aggregate?.deferredAmount))
      throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','旧结算凭证与本月原始权益不一致，不能生成重复应付单。',409,
        {period,customerId:settlement.customer_id,currencyCode});
    settledKeys.add(key);
  }
  for (const [key, payables] of groups) {
    const settled = payables.filter(payable => ['paid', 'credited'].includes(payable.status));
    const aggregate = current.get(key);
    if (settled.length) {
      if(aggregate?.legacyMonthlyPolicy && settled.some(payable=>{const saved=parseJson(payable.payload_json,{});return !saved.legacyMonthlyPolicy && !saved.legacySettlementIds;}))
        throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','已结算旧佣金缺少原始权益与取整凭证，不能推测已结覆盖。',409);
      const proven=new Map(settled.map(payable=>[payable.id,parseJson(payable.payload_json,{}).legacySettlementIds
        ?legacyPaidSettlementEvidence(db,payable,aggregate):undefined]));
      const deferred = settled.map(payable => settledCommissionDeferredAmount(db, payable,{aggregate,legacyEvidence:proven.get(payable.id),sourceBuckets:sourceBuckets.get(payable.id)||null}));
      const originalDeferred=aggregate?.legacyMonthlyPolicy?settled.map(payable=>settledCommissionDeferredAmount(db,payable,
        {rawEntitlement:true,aggregate,legacyEvidence:proven.get(payable.id),sourceBuckets:sourceBuckets.get(payable.id)||null})):null;
      const expectedDeferred = deferred.reduce((sum, amount) => sum + number(amount), 0);
      const currentDeferred = number(aggregate?.deferredAmount);
      // Settlement itself changes the ledger revision and may clear recovery.
      // Only the immutable deferred entitlement is compared after settlement;
      // later-period recovery and historical settlement-offset entries are not
      // new deferred earnings for this period.
      if (settled.length !== payables.length || deferred.includes(null) || expectedDeferred !== currentDeferred
        || originalDeferred && (originalDeferred.includes(null) || originalDeferred.reduce((sum,value)=>sum+number(value),0)!==aggregate.rawDeferredAmount)) {
        throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED',
          '已结算应付单与账本待付权益不一致，不能重新生成、复核或关闭周期。请管理员核对历史结算凭证并补正遗漏。', 409,
          { period, customerId: canonicalIds.get(number(payables[0].customer_id)),
            currencyCode: payables[0].currency_code, payableIds: settled.map(payable => number(payable.id)),
            expectedDeferred, currentDeferred });
      }
      settledKeys.add(key);
    } else if (requireComplete) {
      if (payables.length !== 1) throw error('COMMISSION_PAYABLE_STALE', '客户合并后应付覆盖已变化，请重新计算未结算单并复核。', 409);
      assertCommissionPayableBasis(db, payables[0], aggregate);
    }
  }
  if (requireComplete) for (const [key, aggregate] of current) {
    if (!groups.has(key) && !settledKeys.has(key)) throw error('COMMISSION_PAYABLE_STALE',
      '存在尚未纳入应付单的客户或币种，请重新计算未结算单并复核后再关闭周期。', 409,
      { period, customerId: aggregate.customerId, currencyCode: aggregate.currencyCode });
  }
  return settledKeys;
}

function generateCommissionPeriod(db, payload = {}) {
  assertCommissionGlobalScope(payload);
  const actor = text(payload.actorUsername || payload.actor || "system");
  const timeZone = text(payload.businessTimeZone || "Africa/Lagos");
  const period = commissionPeriodValue(payload.period, timeZone);
  const now = trustedCommissionNow(payload);
  const currentBusinessPeriod = businessPeriod(now, timeZone);
  if (period >= currentBusinessPeriod) {
    throw error("COMMISSION_PERIOD_NOT_ENDED", "只能为已经结束的自然月生成佣金应付单。", 409,
      { period, currentBusinessPeriod });
  }
  const current = ensureCommissionPeriod(db, period, timeZone, actor);
  const reopening = text(current.status) === "reviewed" && payload.reopenReviewed === true;
  if (reopening && !text(payload.reason).trim()) throw error("COMMISSION_CHANGE_REASON_REQUIRED","重新计算未结算单必须填写原因。",400);
  if (!["open", "generated"].includes(text(current.status)) && !reopening) {
    throw error("COMMISSION_PERIOD_CLOSED", "已复核或已关闭的佣金周期不可重新生成。", 409);
  }
  const aggregates = commissionPeriodCanonicalAggregates(db, period);
  const settledKeys = assertCommissionPeriodPayableCoverage(db, period, aggregates, false);
  db.run("UPDATE customer_commission_payable SET status = 'void', reviewed_at=NULL, reviewed_by=NULL, updated_at = $now WHERE period_id = $periodId AND (status = 'draft' OR ($reopening=1 AND status='reviewed'))", {
    $now: now, $periodId: number(current.id), $reopening:reopening?1:0
  });
  let generatedCount=0;
  for (const aggregate of aggregates) {
    if (settledKeys.has(aggregate.key)) continue;
    const recoveryAmount = number(aggregate.recoveryAmount);
    const adjustmentAmount = number(aggregate.adjustmentAmount);
    const netPayable = Math.max(0, number(aggregate.deferredAmount) - Math.max(0, recoveryAmount));
    const existing = rows(db, `SELECT status, payable_no AS payableNo
      FROM customer_commission_payable
      WHERE period_id = $periodId AND customer_id = $customerId
        AND currency_code = $currencyCode LIMIT 1`, {
      $periodId: number(current.id), $customerId: number(aggregate.customerId),
      $currencyCode: text(aggregate.currencyCode)
    })[0];
    generatedCount+=1;
    if (existing && !["draft", "void"].includes(text(existing.status)) && !(reopening && existing.status === 'reviewed')) {
      throw error("COMMISSION_PAYABLE_LOCKED", "已复核或已结算的佣金应付单不可重新生成。", 409);
    }
    const payableNo = text(existing?.payableNo) || reserveCommissionBusinessNo(db, "CP", now);
    db.run(`INSERT INTO customer_commission_payable (
      payable_no, period_id, period, customer_id, customer_name_snapshot, currency_code,
      status, base_amount, gross_earned, instant_deduction, wallet_credited, offline_paid,
      recovery_amount, adjustment_amount, net_payable, revision, created_at, updated_at, payload_json
    ) VALUES ($payableNo, $periodId, $period, $customerId, $customerName, $currencyCode,
      'draft', $baseAmount, $grossEarned, $instantDeduction, $walletCredited, $offlinePaid,
      $recoveryAmount, $adjustmentAmount, $netPayable, 0, $now, $now, $payload)
    ON CONFLICT(period_id, customer_id, currency_code) DO UPDATE SET
      customer_name_snapshot = excluded.customer_name_snapshot,
      status = 'draft', reviewed_at = NULL, reviewed_by = NULL,
      base_amount = excluded.base_amount,
      gross_earned = excluded.gross_earned,
      instant_deduction = excluded.instant_deduction,
      wallet_credited = excluded.wallet_credited,
      offline_paid = excluded.offline_paid,
      recovery_amount = excluded.recovery_amount,
      adjustment_amount = excluded.adjustment_amount,
      net_payable = excluded.net_payable,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json`, {
      $payableNo: payableNo, $periodId: number(current.id), $period: period,
      $customerId: number(aggregate.customerId), $customerName: text(aggregate.customerName),
      $currencyCode: text(aggregate.currencyCode), $baseAmount: number(aggregate.baseAmount),
      $grossEarned: number(aggregate.grossEarned), $instantDeduction: number(aggregate.instantDeduction),
      $walletCredited: number(aggregate.walletCredited), $offlinePaid: number(aggregate.offlinePaid),
      $recoveryAmount: recoveryAmount, $adjustmentAmount: adjustmentAmount,
      $netPayable: netPayable, $now: now,
      $payload: json({
        source: "commission-period-generate",
        period,
        canonicalCustomerId: number(aggregate.customerId),
        sourceCustomerIds: aggregate.sourceCustomerIds,
        basisFingerprint:commissionPayableBasis(aggregate).fingerprint,
        deferredAmount:number(aggregate.deferredAmount),
        ...(aggregate.legacyMonthlyPolicy?{rawEntitlement:String(aggregate.rawDeferredAmount),entitlementStorageFormatVersion:moneyFormatVersion(db,scalar),
          legacyMonthlyPolicy:aggregate.legacyMonthlyPolicy}:{}),
        recoveryOffset:Math.min(Math.max(0,number(aggregate.deferredAmount)),Math.max(0,recoveryAmount))
      })
    });
    const payable = rows(db, `SELECT id FROM customer_commission_payable
      WHERE period_id = $periodId AND customer_id = $customerId
        AND currency_code = $currencyCode`, {
      $periodId: number(current.id), $customerId: number(aggregate.customerId),
      $currencyCode: text(aggregate.currencyCode)
    })[0];
    db.run("DELETE FROM customer_commission_payable_item WHERE payable_id = $payableId", { $payableId: number(payable?.id) });
    aggregate.ledgerRows.forEach((ledger, index) => db.run(`INSERT OR IGNORE INTO customer_commission_payable_item
      (payable_id, ledger_id, line_index, amount, payload_json)
      VALUES ($payableId, $ledgerId, $lineIndex, $amount, '{}')`, {
      $payableId: number(payable?.id), $ledgerId: number(ledger.id),
      $lineIndex: index + 1, $amount: number(ledger.amount)
    }));
  }
  db.run(`UPDATE customer_commission_period SET status = 'generated', generated_at = $now,
    generated_by = $actor, revision = revision + 1 WHERE id = $id`, {
    $now: now, $actor: actor, $id: number(current.id)
  });
  const after = commissionPeriodRow(db, period);
  audit(db, payload, "客户佣金周期生成", "commissionPeriods", number(current.id), period,
    `生成 ${period} 客户佣金应付单`, current, after, { payableCount: generatedCount });
  return { period, periodId: number(current.id), status: "generated", payableCount: generatedCount };
}

function reviewCommissionPeriod(db, payload = {}) {
  assertCommissionGlobalScope(payload);
  const period = commissionPeriodValue(payload.period, payload.businessTimeZone);
  const row = commissionPeriodRow(db, period);
  if (!row || text(row.status) !== "generated") throw error("COMMISSION_PERIOD_STATUS_INVALID", "佣金周期必须先生成应付单后才能复核。", 409);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "复核佣金周期必须填写原因。");
  const aggregates = commissionPeriodCanonicalAggregates(db,period);
  assertCommissionPeriodPayableCoverage(db, period, aggregates);
  const now = new Date().toISOString();
  db.run("UPDATE customer_commission_payable SET status = CASE WHEN status = 'draft' THEN 'reviewed' ELSE status END, reviewed_at = $now, reviewed_by = $actor, updated_at = $now WHERE period_id = $periodId AND status IN ('draft', 'reviewed')", {
    $now: now, $actor: text(payload.actorUsername || payload.actor), $periodId: number(row.id)
  });
  db.run("UPDATE customer_commission_period SET status = 'reviewed', reviewed_at = $now, reviewed_by = $actor, revision = revision + 1 WHERE id = $id", {
    $now: now, $actor: text(payload.actorUsername || payload.actor), $id: number(row.id)
  });
  const after = commissionPeriodRow(db, period);
  audit(db, payload, "客户佣金周期复核", "commissionPeriods", number(row.id), period,
    `复核 ${period} 客户佣金应付单`, row, after, { reason });
  return { period, periodId: number(row.id), status: "reviewed" };
}

function settleCommissionPayable(db, payload = {}) {
  assertCommissionFinanceSettlementAccess(payload);
  const id = number(payload.payableId || payload.id);
  const payable = id > 0
    ? rows(db, "SELECT * FROM customer_commission_payable WHERE id = $id LIMIT 1", { $id: id })[0]
    : rows(db, "SELECT * FROM customer_commission_payable WHERE payable_no = $no LIMIT 1", { $no: text(payload.payableNo) })[0];
  if (!payable) throw error("COMMISSION_PAYABLE_NOT_FOUND", "佣金应付单不存在。", 404);
  const beneficiaryCustomerId = canonicalCommissionCustomerId(db, number(payable.customer_id));
  assertCommissionCustomerScope(db, beneficiaryCustomerId, payload);
  const beneficiary = customerById(db, beneficiaryCustomerId);
  if (text(payable.status) !== "reviewed") throw error("COMMISSION_PAYABLE_STATUS_INVALID", "只有已复核的佣金应付单可以结算，且不可重复结算。", 409);
  const basis = assertCommissionPayableBasis(db,payable,commissionPeriodCanonicalAggregates(db,text(payable.period))
    .find(item=>item.customerId===beneficiaryCustomerId && item.currencyCode===payable.currency_code));
  const recoveryOffset = Math.min(Math.max(0,basis.deferredAmount),Math.max(0,basis.recoveryAmount));
  const accountBefore = ensureCustomerCommissionAccount(db,beneficiaryCustomerId,text(payable.currency_code));
  if (number(accountBefore.recoveryBalance) < recoveryOffset) throw error('HISTORICAL_COMMISSION_REVIEW_REQUIRED','追偿账户与应付依据不一致，请先进行历史检查。',409);
  const settlementType = text(payload.settlementType || payload.type || "offline_paid");
  if (!["offline_paid", "wallet_credited"].includes(settlementType)) throw error("COMMISSION_SETTLEMENT_TYPE_INVALID", "佣金结算方式无效。", 400);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "结算佣金必须填写原因。");
  const paymentChannel = commissionSettlementPaymentChannel(payload);
  if (settlementType === "offline_paid" && !["finance_account", "external"].includes(paymentChannel)) {
    throw error("COMMISSION_PAYMENT_CHANNEL_INVALID", "线下支付方式无效。", 400);
  }
  if (settlementType === "offline_paid" && paymentChannel === "finance_account" && number(payload.financeAccountId) <= 0) {
    throw error("COMMISSION_FINANCE_ACCOUNT_REQUIRED", "从系统资金账户支付佣金时必须选择资金账户。", 400);
  }
  const externalReference = text(payload.externalPaymentReference || payload.paymentReference).trim();
  if (settlementType === "offline_paid" && paymentChannel === "external" && !externalReference) {
    throw error("COMMISSION_EXTERNAL_REFERENCE_REQUIRED", "标记外部支付时必须填写支付凭证号。", 400);
  }
  const now = new Date().toISOString();
  const amount = Math.max(0, number(payable.net_payable));
  if (recoveryOffset > 0) adjustCustomerCommissionAccount(db,beneficiaryCustomerId,text(payable.currency_code),{
    recoveryDelta:-recoveryOffset,occurredAt:now,payload:{source:'commission-payable-recovery',payableId:number(payable.id)}
  });
  if (settlementType === "wallet_credited" && amount > 0) {
    adjustCustomerCommissionAccount(db, beneficiaryCustomerId, text(payable.currency_code), {
      availableDelta: amount,
      occurredAt: now,
      payload: { source: "commission-payable", payableId: number(payable.id) }
    });
  }
  const firstEventKey = `customer-commission:settlement:${payable.id}`;
  const eventKey = scalar(db, "SELECT id FROM customer_commission_ledger WHERE event_key=$key", { $key: firstEventKey })
    ? `${firstEventKey}:revision:${payable.revision}` : firstEventKey;
  db.run(`INSERT INTO customer_commission_ledger (
    event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
    currency_code, wallet_amount, offline_amount, balance_delta, deferred_amount, recovery_delta, status,
    source_type, source_id, adjustment_reason, actor, created_at, payload_json
  ) VALUES ($eventKey, $customerId, $customerName, $period, 'settlement', $now,
    $currencyCode, $walletAmount, $offlineAmount, $balanceDelta, $deferredDelta, $recoveryDelta, 'settled',
    'commission_payable', $sourceId, $reason, $actor, $now, $payload)`, {
    $eventKey: eventKey,
    $customerId: beneficiaryCustomerId,
    $customerName: text(beneficiary?.name || payable.customer_name_snapshot),
    $period: text(payable.period),
    $now: now,
    $currencyCode: text(payable.currency_code),
    $walletAmount: settlementType === "wallet_credited" ? amount : 0,
    $offlineAmount: settlementType === "offline_paid" ? amount : 0,
    $balanceDelta: settlementType === "wallet_credited" ? amount : 0,
    $deferredDelta:-recoveryOffset,
    $recoveryDelta:-recoveryOffset,
    $sourceId: String(payable.id),
    $reason: reason,
    $actor: text(payload.actorUsername || payload.actor),
    $payload: json({
      payableId: number(payable.id),
      payableCustomerId: number(payable.customer_id),
      beneficiaryCustomerId,
      settlementType,
      recoveryOffset,
      grossDeferred:basis.deferredAmount,
      paymentChannel,
      externalReference
    })
  });
  db.run(`UPDATE customer_commission_payable SET status = $status,
    ${settlementType === "wallet_credited" ? "wallet_credited = wallet_credited + $amount," : "offline_paid = offline_paid + $amount,"}
    settlement_type = $settlementType, settled_at = $now, settled_by = $actor,
    settlement_reason = $reason, revision = revision + 1, updated_at = $now
    WHERE id = $id AND status = 'reviewed'`, {
    $status: settlementType === "wallet_credited" ? "credited" : "paid",
    $amount: amount, $settlementType: settlementType, $now: now,
    $actor: text(payload.actorUsername || payload.actor), $reason: reason, $id: number(payable.id)
  });
  const after = rows(db, "SELECT * FROM customer_commission_payable WHERE id = $id", { $id: number(payable.id) })[0];
  const settlementLedgerId = number(scalar(db, "SELECT id FROM customer_commission_ledger WHERE event_key=$key", { $key: eventKey }));
  audit(db, payload, "客户佣金应付单结算", "commissionPayables", number(payable.id), text(payable.payable_no),
    `结算 ${payable.payable_no}`, payable, after, { settlementType, amount, reason });
  return {
    payableId: number(payable.id), payableNo: text(payable.payable_no), status: after.status,
    amount, recoveryOffset, settlementType, paymentChannel, externalReference, settlementLedgerId,
    financeRequest: settlementType === "offline_paid" && paymentChannel === "finance_account" && amount > 0
      ? {
        accountId: number(payload.financeAccountId), amount,
        currencyCode: text(payable.currency_code), customerId: beneficiaryCustomerId,
        customerName: text(beneficiary?.name || payable.customer_name_snapshot), payableNo: text(payable.payable_no),
        occurredAt: now, reason
      }
      : null
  };
}

function reverseCommissionPayment(db, payload = {}) {
  const payable = rows(db, "SELECT * FROM customer_commission_payable WHERE id=$id", { $id: number(payload.payableId) })[0];
  if (!payable) throw error("COMMISSION_PAYABLE_NOT_FOUND", "佣金应付单不存在。", 404);
  const customerId = canonicalCommissionCustomerId(db, number(payable.customer_id));
  assertCommissionCustomerScope(db, customerId, payload);
  const payment = rows(db, "SELECT * FROM customer_commission_ledger WHERE id=$id AND event_type='settlement' AND source_type='commission_payable' AND source_id=$payableId", {
    $id: number(payload.settlementLedgerId), $payableId: String(payable.id)
  })[0];
  const source = parseJson(payment?.payload_json, {});
  if (!payment || source.reversalOfLedgerId || source.settlementType !== "offline_paid") throw error("COMMISSION_PAYMENT_NOT_FOUND", "请选择该应付单的线下支付登记。", 404);
  const reversalKey = `customer-commission:settlement-reversal:${payment.id}`;
  if (scalar(db, "SELECT id FROM customer_commission_ledger WHERE event_key=$key", { $key: reversalKey })) return { payableId: payable.id, alreadyReversed: true };
  if (number(payload.payableRevision, -1) !== number(payable.revision)) throw error("REVISION_CONFLICT", "应付单已变化，请刷新后重试。", 409);
  if (commissionPeriodRow(db, payable.period)?.status === "closed") throw error("COMMISSION_PERIOD_CLOSED", "佣金周期已关闭，请先按账期管理流程重新打开。", 409);
  if (payable.status !== "paid" || number(payable.offline_paid) !== number(payment.offline_amount)) throw error("HISTORICAL_COMMISSION_REVIEW_REQUIRED", "支付登记与应付单金额不一致，请先进行历史核对。", 409);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "撤销支付登记必须填写原因。", 400);
  let financeTransactionId = 0;
  if (source.paymentChannel === "finance_account" && number(payment.offline_amount) > 0) {
    const candidates = rows(db, `SELECT * FROM finance_transaction WHERE source_type='customer_commission_payable' AND source_id=$source
      ${number(source.financeTransactionId) > 0 ? "AND id=$transactionId" : ""}`, {
      $source: payable.payable_no, ...(number(source.financeTransactionId) > 0 ? { $transactionId: number(source.financeTransactionId) } : {})
    });
    if (candidates.length !== 1 || candidates[0].status !== "posted" || candidates[0].currency !== payable.currency_code || number(candidates[0].amount) !== number(payment.offline_amount)) {
      throw error("HISTORICAL_COMMISSION_REVIEW_REQUIRED", "历史支付与资金关联不唯一或已经冲销，请先人工核对。", 409);
    }
    financeTransactionId = number(candidates[0].id);
  } else if (!["external", "finance_account"].includes(source.paymentChannel)) throw error("HISTORICAL_COMMISSION_REVIEW_REQUIRED", "原支付缺少渠道证据，不能自动撤销。", 409);
  const now = new Date().toISOString();
  const recoveryOffset = number(source.recoveryOffset);
  if (recoveryOffset > 0) adjustCustomerCommissionAccount(db, customerId, payable.currency_code, { recoveryDelta: recoveryOffset, occurredAt: now, payload: { source: "commission-payment-reversal", settlementLedgerId: payment.id } });
  db.run(`INSERT INTO customer_commission_ledger(event_key,customer_id,customer_name_snapshot,period,event_type,occurred_at,currency_code,
    offline_amount,deferred_amount,recovery_delta,status,source_type,source_id,adjustment_reason,actor,created_at,payload_json)
    VALUES($key,$customer,$name,$period,'settlement',$now,$currency,$amount,$deferred,$recovery,'settled','commission_payable',$payable,$reason,$actor,$now,$payload)`, {
    $key: reversalKey, $customer: customerId, $name: payment.customer_name_snapshot, $period: payable.period, $now: now, $currency: payable.currency_code,
    $amount: -number(payment.offline_amount), $deferred: -number(payment.deferred_amount), $recovery: -number(payment.recovery_delta),
    $payable: String(payable.id), $reason: reason, $actor: text(payload.actorUsername || payload.actor),
    $payload: json({ reversalOfLedgerId: payment.id, financeTransactionId, paymentChannel: source.paymentChannel })
  });
  db.run("UPDATE customer_commission_payable SET status='draft',offline_paid=offline_paid-$amount,settlement_type=NULL,settled_at=NULL,settled_by=NULL,settlement_reason=NULL,reviewed_at=NULL,reviewed_by=NULL,revision=revision+1,updated_at=$now WHERE id=$id", {
    $amount: number(payment.offline_amount), $now: now, $id: payable.id
  });
  audit(db, payload, "撤销客户佣金支付登记", "commissionPayables", payable.id, payable.payable_no, reason, payable,
    rows(db, "SELECT * FROM customer_commission_payable WHERE id=$id", { $id: payable.id })[0], { settlementLedgerId: payment.id, financeTransactionId, reason });
  return { payableId: payable.id, customerId, settlementLedgerId: payment.id, status: "draft", amount: number(payment.offline_amount),
    financeReversalRequest: financeTransactionId ? { transactionId: financeTransactionId, reason, payableNo: payable.payable_no, occurredAt: now } : null };
}

function saveCommissionAdjustment(db, payload = {}) {
  const requestedCustomerId = requirePositiveId(payload.customerId, "客户");
  const customerId = canonicalCommissionCustomerId(db, requestedCustomerId);
  assertCommissionCustomerScope(db, customerId, payload);
  const customer = customerById(db, customerId);
  if (!customer) throw error("CUSTOMER_NOT_FOUND", "客户不存在。", 404);
  const amount = number(payload.amount, NaN);
  if (!Number.isSafeInteger(amount) || amount === 0) throw error("COMMISSION_ADJUSTMENT_INVALID", "佣金调整金额必须是非零整数。", 400);
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "佣金例外调整必须填写原因。");
  const timeZone = text(payload.businessTimeZone || "Africa/Lagos");
  const period = commissionPeriodValue(payload.period, timeZone);
  const periodRow = ensureCommissionPeriod(db, period, timeZone, text(payload.actorUsername || payload.actor));
  if (periodRow.status === "closed") throw error("COMMISSION_PERIOD_CLOSED", "已关闭周期只能在当前未关闭周期创建追补调整。", 409);
  const currencyCode = moneyFormatVersion(db, scalar) === 2
    ? moneyContext(payload.currencyCode || currentCommissionCurrencyCode(db)).currencyCode
    : normalizeCurrencyCode(payload.currencyCode || "NGN");
  if (amount > 0) {
    const settled = rows(db, `SELECT customer_id FROM customer_commission_payable
      WHERE period = $period AND currency_code = $currencyCode AND status IN ('paid', 'credited')`, {
      $period: period, $currencyCode: currencyCode
    }).some(payable => canonicalCommissionCustomerId(db, number(payable.customer_id)) === customerId);
    if (settled) throw error('COMMISSION_PAYABLE_LOCKED',
      '该客户此币种在所选周期已结算，不能追加待付佣金。请选择尚未结算的开放周期登记追补。', 409,
      { customerId, currencyCode, period });
  }
  const now = new Date().toISOString();
  const step = moneyStepFor(currencyCode);
  if (amount % step !== 0) {
    throw error("COMMISSION_MONEY_STEP_INVALID", `佣金调整金额必须是 ${step} 的整数倍。`, 400,
      { amount, currencyCode, moneyStep: step });
  }
  const adjustmentNo = reserveCommissionBusinessNo(db, "CA", now);
  const versionId = number(payload.ruleVersionId || payload.versionId) || null;
  const account = ensureCustomerCommissionAccount(db, customerId, currencyCode);
  const decreaseAmount = Math.max(0, -amount);
  const walletDebit = Math.min(number(account.availableBalance), decreaseAmount);
  const recoveryIncrease = decreaseAmount - walletDebit;
  db.run(`INSERT INTO customer_commission_adjustment (
    adjustment_no, customer_id, customer_name_snapshot, period, currency_code, amount, adjustment_type,
    source_type, source_id, rule_version_id, reason, actor, created_at, payload_json
  ) VALUES ($no, $customerId, $customerName, $period, $currencyCode, $amount, $type,
    $sourceType, $sourceId, $versionId, $reason, $actor, $now, $payload)`, {
    $no: adjustmentNo, $customerId: customerId, $customerName: customer.name,
    $period: period, $currencyCode: currencyCode, $amount: amount, $type: amount > 0 ? "increase" : "decrease",
    $sourceType: text(payload.sourceType || "manual"), $sourceId: text(payload.sourceId),
    $versionId: versionId, $reason: reason, $actor: text(payload.actorUsername || payload.actor), $now: now,
    $payload: json({ adjustment: true })
  });
  const eventKey = `customer-commission:adjustment:${adjustmentNo}`;
  db.run(`INSERT INTO customer_commission_ledger (
    event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
    rule_version_id, currency_code, earned_amount, deferred_amount, recovery_amount,
    balance_delta, recovery_delta,
    status, source_type, source_id, adjustment_reason, actor, created_at, payload_json
  ) VALUES ($eventKey, $customerId, $customerName, $period, 'adjustment', $now, $versionId,
    $currencyCode, $earned, $deferred, $recovery, $balanceDelta, $recoveryDelta,
    'posted', 'adjustment', $sourceId,
    $reason, $actor, $now, $payload)`, {
    $eventKey: eventKey, $customerId: customerId, $customerName: customer.name,
    $period: period, $now: now, $versionId: versionId, $currencyCode: currencyCode,
    $earned: amount, $deferred: Math.max(0, amount),
    $recovery: recoveryIncrease,
    $balanceDelta: -walletDebit,
    $recoveryDelta: recoveryIncrease,
    $sourceId: adjustmentNo, $reason: reason, $actor: text(payload.actorUsername || payload.actor),
    $payload: json({ adjustmentNo, amount, walletDebit, recoveryIncrease })
  });
  if (walletDebit || recoveryIncrease) {
    adjustCustomerCommissionAccount(db, customerId, currencyCode, {
      availableDelta: -walletDebit,
      recoveryDelta: recoveryIncrease,
      occurredAt: now,
      payload: { source: "commission-adjustment", adjustmentNo }
    });
  }
  const after = rows(db, "SELECT * FROM customer_commission_adjustment WHERE adjustment_no = $no", { $no: adjustmentNo })[0];
  audit(db, payload, "客户佣金例外调整", "commissionAdjustments", number(after?.id), adjustmentNo,
    `佣金例外调整 ${adjustmentNo}`, null, after, { amount, reason });
  return {
    adjustmentNo,
    adjustmentId: number(after?.id),
    amount,
    period,
    currencyCode,
    requestedCustomerId,
    customerId,
    walletDebit,
    recoveryIncrease
  };
}

function mergeCommissionCustomers(db, payload = {}) {
  const sourceCustomerId = requirePositiveId(payload.sourceCustomerId, "被合并客户");
  const requestedTargetId = requirePositiveId(payload.targetCustomerId, "目标客户");
  const targetCustomerId = canonicalCommissionCustomerId(db, requestedTargetId);
  if (sourceCustomerId === targetCustomerId) {
    throw error("COMMISSION_CUSTOMER_MERGE_SAME", "被合并客户和目标客户不能相同。", 409);
  }
  assertCommissionCustomerScope(db, sourceCustomerId, payload);
  assertCommissionCustomerScope(db, targetCustomerId, payload);
  const source = customerById(db, sourceCustomerId);
  const target = customerById(db, targetCustomerId);
  if (!source || !target) throw error("CUSTOMER_NOT_FOUND", "被合并客户或目标客户不存在。", 404);
  const previousMerge = rows(db, `SELECT * FROM customer_commission_merge
    WHERE source_customer_id = $sourceCustomerId AND status = 'completed'
    ORDER BY id DESC LIMIT 1`, { $sourceCustomerId: sourceCustomerId })[0];
  if (previousMerge) {
    if (canonicalCommissionCustomerId(db,previousMerge.target_customer_id) !== targetCustomerId) {
      throw error("COMMISSION_CUSTOMER_ALREADY_MERGED", "该客户已经合并到其他客户，不能重复迁移。", 409);
    }
    return {
      mergeId: number(previousMerge.id),
      mergeKey: text(previousMerge.merge_key),
      sourceCustomerId,
      targetCustomerId,
      idempotent: true,
      detail: parseJson(previousMerge.payload_json, {})
    };
  }
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "客户合并必须填写原因。", 400);
  if(moneyFormatVersion(db,scalar)===2)require('./customer-funds-merge').assertMergeReady(db,{rows},sourceCustomerId,targetCustomerId,payload.actorId);
  const actor = text(payload.actorUsername || payload.actor || "system");
  const occurredAt = new Date().toISOString();
  const businessTimeZone = text(payload.businessTimeZone
    || scalar(db, "SELECT value FROM app_meta WHERE key = 'commission_business_time_zone' LIMIT 1", {}, "Africa/Lagos")
    || "Africa/Lagos");
  const period = businessPeriod(occurredAt, businessTimeZone);
  const mergeEffectiveFrom = commissionBusinessDate(occurredAt, businessTimeZone);
  const mergeKey = text(payload.mergeKey).trim()
    || `customer-commission:merge:${sourceCustomerId}:${targetCustomerId}`;
  const duplicateKey = rows(db, "SELECT * FROM customer_commission_merge WHERE merge_key = $mergeKey LIMIT 1", {
    $mergeKey: mergeKey
  })[0];
  if (duplicateKey) {
    if (number(duplicateKey.source_customer_id) === sourceCustomerId
        && number(duplicateKey.target_customer_id) === targetCustomerId) {
      return {
        mergeId: number(duplicateKey.id), mergeKey, sourceCustomerId, targetCustomerId,
        idempotent: true, detail: parseJson(duplicateKey.payload_json, {})
      };
    }
    throw error("COMMISSION_CUSTOMER_MERGE_KEY_CONFLICT", "客户合并请求键已被其他合并使用。", 409);
  }

  const currencyRows = rows(db, `SELECT currency_code AS currencyCode
    FROM customer_commission_account
    WHERE customer_id IN ($sourceCustomerId, $targetCustomerId)
    GROUP BY currency_code ORDER BY currency_code`, {
    $sourceCustomerId: sourceCustomerId,
    $targetCustomerId: targetCustomerId
  });
  if (!currencyRows.length) currencyRows.push({ currencyCode: currentCommissionCurrencyCode(db) });
  const transfers = [];
  for (const currency of currencyRows) {
    const currencyCode = normalizeCurrencyCode(currency.currencyCode);
    const sourceAccount = ensureCustomerCommissionAccount(db, sourceCustomerId, currencyCode);
    const targetAccount = ensureCustomerCommissionAccount(db, targetCustomerId, currencyCode);
    const availableBalance = Math.max(0, Math.round(number(sourceAccount.availableBalance)));
    const recoveryBalance = Math.max(0, Math.round(number(sourceAccount.recoveryBalance)));
    if (availableBalance || recoveryBalance) {
      const eventPayload = { mergeKey, sourceCustomerId, targetCustomerId, currencyCode, availableBalance, recoveryBalance };
      db.run(`INSERT INTO customer_commission_ledger (
        event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
        currency_code, balance_delta, recovery_delta, status, source_type, source_id,
        adjustment_reason, actor, created_at, payload_json
      ) VALUES ($eventKey, $customerId, $customerName, $period, $eventType, $occurredAt,
        $currencyCode, $balanceDelta, $recoveryDelta, 'posted', 'customer_merge',
        $sourceId, $reason, $actor, $occurredAt, $payload)`, {
        $eventKey: `${mergeKey}:${currencyCode}:out`,
        $customerId: sourceCustomerId,
        $customerName: source.name,
        $period: period,
        $eventType: "customer_merge_out",
        $occurredAt: occurredAt,
        $currencyCode: currencyCode,
        $balanceDelta: -availableBalance,
        $recoveryDelta: -recoveryBalance,
        $sourceId: mergeKey,
        $reason: reason,
        $actor: actor,
        $payload: json(eventPayload)
      });
      db.run(`INSERT INTO customer_commission_ledger (
        event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
        currency_code, balance_delta, recovery_delta, status, source_type, source_id,
        adjustment_reason, actor, created_at, payload_json
      ) VALUES ($eventKey, $customerId, $customerName, $period, $eventType, $occurredAt,
        $currencyCode, $balanceDelta, $recoveryDelta, 'posted', 'customer_merge',
        $sourceId, $reason, $actor, $occurredAt, $payload)`, {
        $eventKey: `${mergeKey}:${currencyCode}:in`,
        $customerId: targetCustomerId,
        $customerName: target.name,
        $period: period,
        $eventType: "customer_merge_in",
        $occurredAt: occurredAt,
        $currencyCode: currencyCode,
        $balanceDelta: availableBalance,
        $recoveryDelta: recoveryBalance,
        $sourceId: mergeKey,
        $reason: reason,
        $actor: actor,
        $payload: json(eventPayload)
      });
    }
    setCustomerCommissionAccount(db, sourceCustomerId, currencyCode, {
      availableBalance: 0,
      recoveryBalance: 0,
      occurredAt,
      payload: { mergedIntoCustomerId: targetCustomerId, mergeKey }
    });
    setCustomerCommissionAccount(db, targetCustomerId, currencyCode, {
      availableBalance: number(targetAccount.availableBalance) + availableBalance,
      recoveryBalance: number(targetAccount.recoveryBalance) + recoveryBalance,
      occurredAt,
      payload: { mergedFromCustomerId: sourceCustomerId, mergeKey }
    });
    transfers.push({ currencyCode, availableBalance, recoveryBalance });
  }

  const cumulativeBuckets = rows(db, `SELECT l.period,
      l.rule_version_id AS ruleVersionId,
      l.currency_code AS currencyCode,
      COALESCE(SUM(l.base_amount), 0) AS baseAmount
    FROM customer_commission_ledger l
    LEFT JOIN customer_commission_period p ON p.period = l.period
    WHERE l.customer_id = $sourceCustomerId
      AND l.status IN ('posted', 'settled')
      AND COALESCE(p.status, 'open') <> 'closed'
    GROUP BY l.period, l.rule_version_id, l.currency_code
    HAVING COALESCE(SUM(l.base_amount), 0) <> 0
    ORDER BY l.period, l.rule_version_id, l.currency_code`, {
    $sourceCustomerId: sourceCustomerId
  }).map((bucket) => ({
    period: text(bucket.period),
    ruleVersionId: number(bucket.ruleVersionId) || null,
    currencyCode: normalizeCurrencyCode(bucket.currencyCode),
    baseAmount: Math.round(number(bucket.baseAmount))
  }));
  for (const bucket of cumulativeBuckets) {
    const bucketKey = `${mergeKey}:bucket:${bucket.period}:${bucket.ruleVersionId || 0}:${bucket.currencyCode}`;
    const bucketPayload = {
      mergeKey,
      sourceCustomerId,
      targetCustomerId,
      bucketTransfer: true,
      ...bucket
    };
    for (const direction of [
      { suffix: "out", customerId: sourceCustomerId, customerName: source.name, baseAmount: -bucket.baseAmount, eventType: "customer_merge_out" },
      { suffix: "in", customerId: targetCustomerId, customerName: target.name, baseAmount: bucket.baseAmount, eventType: "customer_merge_in" }
    ]) {
      db.run(`INSERT OR IGNORE INTO customer_commission_ledger (
        event_key, customer_id, customer_name_snapshot, period, event_type,
        occurred_at, rule_version_id, currency_code, base_amount, status,
        source_type, source_id, adjustment_reason, actor, created_at, payload_json
      ) VALUES ($eventKey, $customerId, $customerName, $period, $eventType,
        $occurredAt, $ruleVersionId, $currencyCode, $baseAmount, 'posted',
        'customer_merge', $sourceId, $reason, $actor, $occurredAt, $payload)`, {
        $eventKey: `${bucketKey}:${direction.suffix}`,
        $customerId: direction.customerId,
        $customerName: direction.customerName,
        $period: bucket.period,
        $eventType: direction.eventType,
        $occurredAt: occurredAt,
        $ruleVersionId: bucket.ruleVersionId,
        $currencyCode: bucket.currencyCode,
        $baseAmount: direction.baseAmount,
        $sourceId: mergeKey,
        $reason: reason,
        $actor: actor,
        $payload: json(bucketPayload)
      });
    }
  }

  const assignmentSource = ruleAssignmentScheduleSource(db);
  const sourceAssignments = rows(db, `SELECT *, (SELECT currency_code FROM commission_rule_version WHERE id=rule_version_id) AS assignmentCurrency FROM ${assignmentSource}
    WHERE scope_type = 'customer' AND customer_id = $sourceCustomerId
      AND (effective_to IS NULL OR effective_to = '' OR effective_to > $mergeEffectiveFrom)
    ORDER BY effective_from, id`, {
    $sourceCustomerId: sourceCustomerId, $mergeEffectiveFrom: mergeEffectiveFrom
  });
  const targetAssignmentBlocks = rows(db, `SELECT effective_from,effective_to,(SELECT currency_code FROM commission_rule_version WHERE id=rule_version_id) AS assignmentCurrency FROM ${assignmentSource}
    WHERE scope_type = 'customer' AND customer_id = $targetCustomerId
      AND (effective_to IS NULL OR effective_to = '' OR effective_to > $mergeEffectiveFrom)
    ORDER BY effective_from, id`, {
    $targetCustomerId: targetCustomerId, $mergeEffectiveFrom: mergeEffectiveFrom
  });
  const migratedAssignments = [];
  const skippedAssignments = [];
  for (const assignment of sourceAssignments) {
    const sourceStart = scheduleBoundary(assignment.effective_from);
    const start = sourceStart < mergeEffectiveFrom ? mergeEffectiveFrom : sourceStart;
    const segments = subtractScheduleIntervals(start, assignment.effective_to, moneyFormatVersion(db,scalar)===2?targetAssignmentBlocks.filter(row=>row.assignmentCurrency===assignment.assignmentCurrency):targetAssignmentBlocks);
    if (!segments.length) {
      skippedAssignments.push({ sourceAssignmentId: number(assignment.id), reason: "target-schedule-precedence" });
      continue;
    }
    for (const segment of segments) {
      const inheritedPayload = {
        mergeKey,
        inheritedFromCustomerId: sourceCustomerId,
        sourceAssignmentId: number(assignment.id)
      };
      db.run(`INSERT INTO commission_rule_assignment (
        scope_type, customer_id, customer_name_snapshot, rule_version_id,
        effective_from, effective_to, reason, actor, created_at, payload_json
      ) VALUES ('customer', $targetCustomerId, $targetName, $ruleVersionId,
        $effectiveFrom, $effectiveTo, $reason, $actor, $occurredAt, $payload)`, {
        $targetCustomerId: targetCustomerId,
        $targetName: target.name,
        $ruleVersionId: number(assignment.rule_version_id),
        $effectiveFrom: segment.start,
        $effectiveTo: segment.end,
        $reason: `客户合并继承：${reason}`,
        $actor: actor,
        $occurredAt: occurredAt,
        $payload: json(inheritedPayload)
      });
      const migrated = {
        sourceAssignmentId: number(assignment.id),
        targetAssignmentId: number(scalar(db, "SELECT last_insert_rowid()", {}, 0)),
        ruleVersionId: number(assignment.rule_version_id),
        effectiveFrom: segment.start,
        effectiveTo: segment.end
      };
      if(moneyFormatVersion(db,scalar)===2)db.run('UPDATE commission_rule_assignment SET money_currency_code=$currency WHERE id=$id',{$currency:assignment.assignmentCurrency,$id:migrated.targetAssignmentId});
      migratedAssignments.push(migrated);
      targetAssignmentBlocks.push({ effective_from: segment.start, effective_to: segment.end,assignmentCurrency:assignment.assignmentCurrency });
    }
  }
  db.run(`UPDATE commission_rule_assignment
    SET effective_to = CASE WHEN effective_from > $mergeEffectiveFrom THEN effective_from ELSE $mergeEffectiveFrom END
    WHERE scope_type = 'customer' AND customer_id = $sourceCustomerId
      AND (effective_to IS NULL OR effective_to = '' OR effective_to > $mergeEffectiveFrom)`, {
    $sourceCustomerId: sourceCustomerId, $mergeEffectiveFrom: mergeEffectiveFrom
  });

  const sourceMembers = groupMemberScheduleRows(db, sourceCustomerId, mergeEffectiveFrom);
  const targetMemberBlocks = groupMemberScheduleRows(db, targetCustomerId, mergeEffectiveFrom);
  const migratedGroupMemberships = [];
  const skippedGroupMemberships = [];
  for (const membership of sourceMembers) {
    const sourceStart = scheduleBoundary(membership.effective_from);
    const start = sourceStart < mergeEffectiveFrom ? mergeEffectiveFrom : sourceStart;
    const segments = subtractScheduleIntervals(start, membership.effective_to, targetMemberBlocks);
    if (!segments.length) {
      skippedGroupMemberships.push({ sourceMemberId: number(membership.id), reason: "target-schedule-precedence" });
      continue;
    }
    for (const segment of segments) {
      db.run(`INSERT INTO customer_commission_group_member (
        group_id, customer_id, customer_name_snapshot, effective_from,
        effective_to, reason, actor, created_at, payload_json
      ) VALUES ($groupId, $targetCustomerId, $targetName, $effectiveFrom,
        $effectiveTo, $reason, $actor, $occurredAt, $payload)`, {
        $groupId: number(membership.group_id),
        $targetCustomerId: targetCustomerId,
        $targetName: target.name,
        $effectiveFrom: segment.start,
        $effectiveTo: segment.end,
        $reason: `客户合并继承：${reason}`,
        $actor: actor,
        $occurredAt: occurredAt,
        $payload: json({
          mergeKey,
          inheritedFromCustomerId: sourceCustomerId,
          sourceMemberId: number(membership.id)
        })
      });
      const migrated = {
        sourceMemberId: number(membership.id),
        targetMemberId: number(scalar(db, "SELECT last_insert_rowid()", {}, 0)),
        groupId: number(membership.group_id),
        effectiveFrom: segment.start,
        effectiveTo: segment.end
      };
      migratedGroupMemberships.push(migrated);
      targetMemberBlocks.push({ effective_from: segment.start, effective_to: segment.end });
    }
  }
  db.run(`UPDATE customer_commission_group_member
    SET effective_to = CASE WHEN effective_from > $mergeEffectiveFrom THEN effective_from ELSE $mergeEffectiveFrom END
    WHERE customer_id = $sourceCustomerId
      AND (effective_to IS NULL OR effective_to = '' OR effective_to > $mergeEffectiveFrom)`, {
    $sourceCustomerId: sourceCustomerId, $mergeEffectiveFrom: mergeEffectiveFrom
  });

  const sourceRow = rows(db, "SELECT payload_json FROM customer WHERE id = $customerId", {
    $customerId: sourceCustomerId
  })[0];
  const sourcePayload = parseJson(sourceRow?.payload_json, {});
  sourcePayload.mergedIntoCustomerId = targetCustomerId;
  sourcePayload.mergedAt = occurredAt;
  sourcePayload.mergedReason = reason;
  sourcePayload.mobileEnabled = false;
  db.run("UPDATE customer SET mobile_enabled = 0, payload_json = $payload WHERE id = $customerId", {
    $payload: json(sourcePayload), $customerId: sourceCustomerId
  });

  const detail = {
    sourceCustomerId,
    targetCustomerId,
    transfers,
    cumulativeBuckets,
    businessTimeZone,
    mergeEffectiveFrom,
    inheritedRuleVersionId: migratedAssignments[0]?.ruleVersionId || null,
    inheritedGroupId: migratedGroupMemberships[0]?.groupId || null,
    migratedAssignments,
    skippedAssignments,
    migratedGroupMemberships,
    skippedGroupMemberships,
    openPayableCount: number(scalar(db, `SELECT COUNT(*) FROM customer_commission_payable
      WHERE customer_id = $sourceCustomerId AND status IN ('draft', 'reviewed')`, {
      $sourceCustomerId: sourceCustomerId
    }, 0))
  };
  db.run(`INSERT INTO customer_commission_merge (
    merge_key, source_customer_id, target_customer_id, source_name_snapshot,
    target_name_snapshot, status, reason, actor, occurred_at, payload_json
  ) VALUES ($mergeKey, $sourceCustomerId, $targetCustomerId, $sourceName,
    $targetName, 'completed', $reason, $actor, $occurredAt, $payload)`, {
    $mergeKey: mergeKey,
    $sourceCustomerId: sourceCustomerId,
    $targetCustomerId: targetCustomerId,
    $sourceName: source.name,
    $targetName: target.name,
    $reason: reason,
    $actor: actor,
    $occurredAt: occurredAt,
    $payload: json(detail)
  });
  const mergeId = number(scalar(db, "SELECT last_insert_rowid()", {}, 0));
  if(moneyFormatVersion(db,scalar)===2) {
    detail.fundTransfers=require('./customer-funds-merge').transferCustomerFunds(db,{rows,scalar},{sourceId:sourceCustomerId,targetId:targetCustomerId,mergeId,occurredAt,actorId:payload.actorId});
    db.run('UPDATE customer_commission_merge SET payload_json=$payload WHERE id=$id',{$payload:json(detail),$id:mergeId});
  }
  audit(db, payload, "客户佣金账户合并", "commissionAccounts", targetCustomerId,
    mergeKey, `${source.name} → ${target.name}`, null, detail, { reason });
  return { mergeId, mergeKey, sourceCustomerId, targetCustomerId, idempotent: false, detail };
}

function closeCommissionPeriod(db, payload = {}) {
  assertCommissionGlobalScope(payload);
  const period = commissionPeriodValue(payload.period, payload.businessTimeZone);
  const row = commissionPeriodRow(db, period);
  if (!row) throw error("COMMISSION_PERIOD_NOT_FOUND", "佣金周期不存在。", 404);
  if (row.status === "closed") throw error("COMMISSION_PERIOD_CLOSED", "佣金周期已经关闭，不可重复关闭。", 409);
  if (row.status !== "reviewed") throw error("COMMISSION_PERIOD_STATUS_INVALID", "只有已复核的佣金周期可以关闭。", 409);
  const openPayables = number(scalar(db, "SELECT COUNT(*) FROM customer_commission_payable WHERE period_id = $periodId AND status NOT IN ('paid', 'credited', 'void')", { $periodId: number(row.id) }, 0));
  if (openPayables > 0) throw error("COMMISSION_PAYABLE_UNSETTLED", "仍有未完成复核或结算的佣金应付单，不能关闭周期。", 409, { openPayables });
  assertCommissionPeriodPayableCoverage(db, period, commissionPeriodCanonicalAggregates(db, period));
  const reason = text(payload.reason).trim();
  if (!reason) throw error("COMMISSION_CHANGE_REASON_REQUIRED", "关闭佣金周期必须填写原因。");
  const now = new Date().toISOString();
  db.run("UPDATE customer_commission_period SET status = 'closed', closed_at = $now, closed_by = $actor, revision = revision + 1 WHERE id = $id AND status <> 'closed'", {
    $now: now, $actor: text(payload.actorUsername || payload.actor), $id: number(row.id)
  });
  const after = commissionPeriodRow(db, period);
  audit(db, payload, "客户佣金周期关闭", "commissionPeriods", number(row.id), period,
    `关闭 ${period} 客户佣金周期`, row, after, { reason });
  return { period, periodId: number(row.id), status: "closed" };
}

function queryCustomerCommissionList(db, module, options = {}) {
  if (module === "commissionRules") {
    const setup = commissionSetupState(db);
    return { ...listRules(db, options), setup, canReviseSetup: setup.status === "confirmed" && Boolean(setup.confirmedVersionId) && !hasCommissionBusinessReferences(db) };
  }
  if (module === "commissionRuleVersions") return listVersions(db, options);
  if (module === "commissionGroups") return listGroups(db, options);
  if (module === "commissionCustomers") return listCommissionCustomers(db, options);
  if (module === "commissionGroupMembers") return listCommissionGroupMembers(db, options);
  if (module === "commissionAssignments") return listAssignments(db, options);
  if (module === "commissionAccounts") return listCommissionAccounts(db, options);
  if (module === "commissionCustomerSummary") return listCustomerCommissionSummary(db, options);
  if (module === "commissionLedger") return listLedger(db, options);
  if (module === "commissionPeriods") return listPeriods(db, options);
  if (module === "commissionPayables") return listPayables(db, options);
  if (module === "commissionPayableItems") return listPayableItems(db, options);
  if (module === "commissionAdjustments") return listAdjustments(db, options);
  if (module === "commissionRuleSimulation") return simulateRule(db, options);
  return null;
}

module.exports = {
  withCommissionNumberReservation,
  diagnoseBlockedCommissionSetup,
  completeBlockedCommissionSetup,
  commissionSetupState,
  assertCommissionSetupReady,
  syncCommissionCurrencySetup: db => writeCommissionSetup(db,commissionSetupState(db)),
  LIST_MODULES,
  commissionRuleVersionFromDb,
  canonicalCommissionCustomerId,
  commissionCustomerCanonicalCteDefinitions,
  commissionLedgerEntitlementPeriodSql,
  resolveActiveRuleForCustomer,
  ensureCustomerCommissionAccount,
  setCustomerCommissionAccount,
  adjustCustomerCommissionAccount,
  customerCommissionDeletionBlockReason,
  queryCustomerCommissionList,
  mutateCustomerCommission,
  simulateRule
};
