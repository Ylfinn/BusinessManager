const crypto = require("node:crypto");
const { checkedMinor, addMinorAmounts, minorIntegerFromSql } = require("../shared/money");
const { moneyFormatVersion } = require("./money-format");

// V2 source accounting. Installation is deliberately owned by the completed
// schema-18 migration; loading this module never changes a live database.
const CUSTOMER_FUNDS_SOURCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS customer_fund_operation (
  id TEXT PRIMARY KEY,
  ledger_generation TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  customer_id INTEGER NOT NULL,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','posted')),
  created_at TEXT NOT NULL,
  result_json TEXT,
  UNIQUE(ledger_generation, actor_id, request_key),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS customer_fund_source (
  id TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  original_customer_id INTEGER NOT NULL,
  currency_code TEXT NOT NULL CHECK(currency_code='NGN'),
  amount_format_version INTEGER NOT NULL DEFAULT 2 CHECK(amount_format_version=2),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  operation_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  available_minor INTEGER NOT NULL CHECK(available_minor>=0 AND available_minor%100=0),
  reserved_minor INTEGER NOT NULL DEFAULT 0 CHECK(reserved_minor>=0 AND reserved_minor%100=0),
  refundable INTEGER NOT NULL CHECK(refundable IN (0,1)),
  occurred_at TEXT NOT NULL,
  origin_type TEXT NOT NULL,
  origin_id TEXT NOT NULL,
  UNIQUE(source_kind,origin_type,origin_id),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(original_customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_customer_fund_fifo ON customer_fund_source(customer_id,currency_code,source_kind,occurred_at,id) WHERE available_minor>0;
CREATE TABLE IF NOT EXISTS customer_fund_reservation (
  id TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  operation_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  status TEXT NOT NULL CHECK(status IN ('reserved','released','consumed')),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS customer_fund_movement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  movement_kind TEXT NOT NULL CHECK(movement_kind IN ('create','use','reserve','release','refund','reverse')),
  available_delta INTEGER NOT NULL,
  reserved_delta INTEGER NOT NULL DEFAULT 0,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reverses_id INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  FOREIGN KEY(source_id) REFERENCES customer_fund_source(id) ON DELETE RESTRICT,
  FOREIGN KEY(reverses_id) REFERENCES customer_fund_movement(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_customer_fund_movement_source ON customer_fund_movement(source_id,id);
CREATE INDEX IF NOT EXISTS idx_customer_fund_movement_target ON customer_fund_movement(target_type,target_id,movement_kind);
CREATE INDEX IF NOT EXISTS idx_customer_fund_movement_reverse ON customer_fund_movement(reverses_id);
`;

function fail(code, message) { throw Object.assign(new Error(message), { code, status: 409 }); }
function identifier(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 160) fail("CUSTOMER_FUNDS_ID_INVALID", `${label}无效。`);
  return value;
}
function exactTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    fail("CUSTOMER_FUNDS_DATE_INVALID", "资金来源需要有效的 UTC 时间。");
  }
  return value;
}
function amount(value) {
  const result = checkedMinor(value, "客户资金金额");
  if (result <= 0 || result % 100 !== 0) fail("CUSTOMER_FUNDS_AMOUNT_INVALID", "客户资金必须是大于零的整奈拉。");
  return result;
}
function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  fail("CUSTOMER_FUNDS_REQUEST_INVALID", "客户资金请求含无法确认的内容。");
}

function createCustomerFundsSourceStore(db, { rows, scalar, authorize, assertRevision }) {
  if (![rows, scalar, authorize, assertRevision].every(fn => typeof fn === "function")) {
    throw new TypeError("客户资金事务必须提供可信查询、权限和 revision 校验。");
  }
  const meta = key => scalar(db, "SELECT value FROM app_meta WHERE key=$key", { $key: key }, "");
  const activeOperations = new WeakSet();
  function runGuard(guard, action, context) {
    const result = guard === authorize ? guard(db, action, context) : guard(db, context);
    if (result && typeof result.then === "function") {
      Promise.resolve(result).catch(() => {});
      fail("CUSTOMER_FUNDS_ASYNC_TRANSACTION", "客户资金权限和 revision 校验必须同步完成。");
    }
    if (result === false) fail("CUSTOMER_FUNDS_GUARD_REJECTED", "客户资金权限或 revision 校验未通过。");
  }
  const source = (id, context) => {
    const row = rows(db, "SELECT * FROM customer_fund_source WHERE id=$id AND customer_id=$customer", { $id: id, $customer: context.customerId })[0];
    if (!row) fail("CUSTOMER_FUNDS_SOURCE_UNAVAILABLE", "资金来源不存在或不属于当前客户。");
    return row;
  };
  function summary(customerId) {
    const totals = require('./money-projection-support').projectionBuilt(db)
      ? rows(db,'SELECT currency_code,source_kind,available_minor AS available,reserved_minor AS reserved FROM money_fund_balance WHERE customer_id=$customer AND source_count>0',{$customer:customerId})
      : rows(db, `SELECT currency_code,source_kind,
      CAST(SUM(available_minor) AS TEXT) AS available,CAST(SUM(reserved_minor) AS TEXT) AS reserved
      FROM customer_fund_source WHERE customer_id=$customer GROUP BY currency_code,source_kind`, { $customer: customerId });
    return totals.map(row => ({ currencyCode: row.currency_code, sourceKind: row.source_kind,
      availableMinor: minorIntegerFromSql(row.available), reservedMinor: minorIntegerFromSql(row.reserved) }));
  }
  function movement(operation, context, row, kind, availableDelta, reservedDelta, targetType, targetId, reversesId = null) {
    if (!activeOperations.has(operation)) fail("CUSTOMER_FUNDS_TRANSACTION_CLOSED", "客户资金事务已结束。");
    const available = addMinorAmounts([row.available_minor, availableDelta]);
    const reserved = addMinorAmounts([row.reserved_minor, reservedDelta]);
    if (available < 0 || reserved < 0) fail("CUSTOMER_FUNDS_INSUFFICIENT", "资金来源的可用余额不足或已被预占。");
    db.run(`UPDATE customer_fund_source SET available_minor=$available,reserved_minor=$reserved
      WHERE id=$id AND available_minor=$beforeAvailable AND reserved_minor=$beforeReserved`, {
      $available: available, $reserved: reserved, $id: row.id, $beforeAvailable: row.available_minor, $beforeReserved: row.reserved_minor
    });
    if (Number(scalar(db, "SELECT changes()", {}, 0)) !== 1) fail("CUSTOMER_FUNDS_CONFLICT", "资金来源已变化，请重新核对。");
    db.run(`INSERT INTO customer_fund_movement(operation_id,source_id,movement_kind,available_delta,reserved_delta,target_type,target_id,reverses_id,created_at)
      VALUES($op,$source,$kind,$available,$reserved,$type,$target,$reverses,$now)`, {
      $op: operation.id, $source: row.id, $kind: kind, $available: availableDelta, $reserved: reservedDelta,
      $type: identifier(targetType, "资金去向类型"), $target: identifier(targetId, "资金去向编号"), $reverses: reversesId, $now: context.now
    });
    return { id: Number(scalar(db, "SELECT last_insert_rowid()", {}, 0)), sourceId: row.id,
      amountMinor: Math.abs(availableDelta || reservedDelta) };
  }
  function primitives(operation, context) {
    const assertActive = () => { if (!activeOperations.has(operation)) fail("CUSTOMER_FUNDS_TRANSACTION_CLOSED", "客户资金事务已结束。"); };
    function allocate(total, { sourceKind = "prepayment", sourceIds = null, excludeSourceId = null, targetType, targetId, refundableOnly = false, reserve = false } = {}) {
      assertActive();
      let remaining = amount(total), afterTime = "", afterId = "";
      if (!["prepayment", "return_credit"].includes(sourceKind)) fail("CUSTOMER_FUNDS_SOURCE_KIND", "资金来源类型无效。");
      identifier(targetType, "资金去向类型"); identifier(targetId, "资金去向编号");
      const allocations = [];
      if (sourceIds !== null && (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > 1000)) fail("CUSTOMER_FUNDS_SOURCE_UNAVAILABLE", "指定的资金来源无效。");
      const selectedParams = Object.fromEntries((sourceIds || []).map((id, index) => [`$source${index}`, identifier(id, "资金来源编号")]));
      const selectedWhere = sourceIds ? ` AND id IN (${Object.keys(selectedParams).join(",")})` : "";
      const excludedWhere = excludeSourceId ? " AND id<>$excludedSource" : "";
      if (excludeSourceId) selectedParams.$excludedSource = identifier(excludeSourceId, "资金来源编号");
      while (remaining > 0) {
        // Keyset pagination keeps FIFO proportional to sources consumed. Never
        // load an entire customer's history into a renderer or transaction.
        const page = rows(db, `SELECT * FROM customer_fund_source WHERE customer_id=$customer AND currency_code='NGN'
          AND source_kind=$kind AND available_minor>0 AND occurred_at<=$now AND ($refundable=0 OR refundable=1) ${selectedWhere} ${excludedWhere}
          AND (occurred_at>$afterTime OR (occurred_at=$afterTime AND id>$afterId))
          ORDER BY occurred_at,id LIMIT 128`, { $customer: context.customerId, $kind: sourceKind, $now: context.now,
          $refundable: refundableOnly ? 1 : 0, $afterTime: afterTime, $afterId: afterId, ...selectedParams });
        if (!page.length) fail("CUSTOMER_FUNDS_INSUFFICIENT", "客户可用资金不足，不能使用未来到账或已预占的金额。");
        for (const row of page) {
          const take = Math.min(remaining, amount(row.available_minor));
          allocations.push(movement(operation, context, row, reserve ? "reserve" : "use", -take, reserve ? take : 0, targetType, targetId));
          remaining -= take; afterTime = row.occurred_at; afterId = row.id;
          if (!remaining) break;
        }
      }
      return allocations;
    }
    const api = {
      createSource(input) {
        assertActive();
        const value = amount(input.amountMinor);
        const occurredAt = exactTimestamp(input.occurredAt);
        if (occurredAt > context.now) fail("CUSTOMER_FUNDS_DATE_INVALID", "实际到账日期不能晚于当前时间。");
        if (!["prepayment", "return_credit"].includes(input.sourceKind)) fail("CUSTOMER_FUNDS_SOURCE_KIND", "资金来源类型无效。");
        const id = crypto.randomUUID();
        db.run(`INSERT INTO customer_fund_source(id,customer_id,original_customer_id,currency_code,source_kind,operation_id,
          amount_minor,available_minor,reserved_minor,refundable,occurred_at,origin_type,origin_id)
          VALUES($id,$customer,$customer,'NGN',$kind,$op,$amount,0,0,$refundable,$time,$type,$origin)`, {
          $id: id, $customer: context.customerId, $kind: input.sourceKind, $op: operation.id, $amount: value,
          $refundable: input.refundable === true ? 1 : 0, $time: occurredAt,
          $type: identifier(input.originType, "资金来源类型"), $origin: identifier(input.originId, "资金来源编号")
        });
        movement(operation, context, source(id, context), "create", value, 0, input.originType, input.originId);
        return source(id, context);
      },
      allocate,
      reserve(refundId, total, options = {}) {
        assertActive();
        identifier(refundId, "退款编号"); amount(total);
        db.run(`INSERT INTO customer_fund_reservation(id,customer_id,operation_id,amount_minor,status)
          VALUES($id,$customer,$op,$amount,'reserved')`, { $id: refundId, $customer: context.customerId, $op: operation.id, $amount: total });
        const nonCash=checkedMinor(options.nonCashAmount || 0);
        if(nonCash<0 || nonCash>total || nonCash%100)fail('CUSTOMER_FUNDS_AMOUNT_INVALID','追偿预占金额无效。');
        const cash=total-nonCash;
        const allocations=cash?allocate(cash,{...options,refundableOnly:true,reserve:true,targetType:'refund',targetId:refundId}):[];
        if(nonCash)allocations.push(...allocate(nonCash,{...options,refundableOnly:false,reserve:true,targetType:'refund_recovery',targetId:refundId}));
        return allocations;
      },
      finishReservation(refundId, outcome) {
        assertActive();
        if (!["released", "consumed"].includes(outcome)) fail("CUSTOMER_FUNDS_REFUND_STATE", "退款状态无效。");
        const reservation = rows(db, "SELECT * FROM customer_fund_reservation WHERE id=$id AND customer_id=$customer", {
          $id: identifier(refundId, "退款编号"), $customer: context.customerId
        })[0];
        if (!reservation || reservation.status !== "reserved") fail("CUSTOMER_FUNDS_REFUND_STATE", "该退款已处理或不属于当前客户。");
        const held = rows(db, `SELECT source_id,-available_delta AS amount,target_type FROM customer_fund_movement
          WHERE target_type IN ('refund','refund_recovery') AND target_id=$id AND movement_kind='reserve' ORDER BY id`, { $id: refundId });
        if (addMinorAmounts(held.map(row => row.amount)) !== reservation.amount_minor) fail("CUSTOMER_FUNDS_INTEGRITY", "退款预占与资金来源不一致。");
        for (const row of held) movement(operation, context, source(row.source_id, context), outcome === "released" ? "release" : "refund",
          outcome === "released" ? row.amount : 0, -row.amount, row.target_type, refundId);
        db.run("UPDATE customer_fund_reservation SET status=$status WHERE id=$id AND status='reserved'", { $status: outcome, $id: refundId });
        return { refundId, status: outcome, amountMinor: reservation.amount_minor };
      },
      reverseUse(movementId, value, targetId) {
        assertActive();
        amount(value);
        const original = rows(db, `SELECT m.* FROM customer_fund_movement m JOIN customer_fund_source s ON s.id=m.source_id
          WHERE m.id=$id AND s.customer_id=$customer AND m.movement_kind='use'`, { $id: movementId, $customer: context.customerId })[0];
        if (!original) fail("CUSTOMER_FUNDS_REVERSAL_INVALID", "只能通过原业务撤销客户资金使用。");
        const reversed = minorIntegerFromSql(scalar(db, "SELECT CAST(COALESCE(SUM(available_delta),0) AS TEXT) FROM customer_fund_movement WHERE reverses_id=$id", { $id: movementId }, "0"));
        if (value > -original.available_delta - reversed) fail("CUSTOMER_FUNDS_REVERSAL_INVALID", "撤销金额超过尚未撤销的原使用金额。");
        return movement(operation, context, source(original.source_id, context), "reverse", value, 0, "business-reversal", targetId, original.id);
      },
      reverseRefund(refundId,correctionId) {
        assertActive();
        const reservation=rows(db,"SELECT * FROM customer_fund_reservation WHERE id=$id AND customer_id=$customer AND status='consumed'",{$id:refundId,$customer:context.customerId})[0];
        if(!reservation)fail('CUSTOMER_FUNDS_CORRECTION_SOURCE','退款来源没有已完成的预占记录。');
        const consumed=rows(db,"SELECT * FROM customer_fund_movement WHERE target_type IN ('refund','refund_recovery') AND target_id=$id AND movement_kind='refund' ORDER BY id",{$id:refundId});
        if(addMinorAmounts(consumed.map(row=>-row.reserved_delta))!==reservation.amount_minor)fail('CUSTOMER_FUNDS_INTEGRITY','退款与来源扣减不一致，不能猜测更正。');
        for(const row of consumed) {
          if(scalar(db,'SELECT 1 FROM customer_fund_movement WHERE reverses_id=$id',{$id:row.id},0))fail('CUSTOMER_FUNDS_ALREADY_CORRECTED','退款来源已被冲回。');
          movement(operation,context,source(row.source_id,context),'reverse',-row.reserved_delta,0,'refund_correction',correctionId,row.id);
        }
      }
    };
    // A caller may catch a validation failure while coordinating other work.
    // Each primitive must roll back its own partial source changes even then.
    return Object.freeze(Object.fromEntries(Object.entries(api).map(([name, method]) => [name, (...args) => {
      assertActive();
      const point = `fund_primitive_${crypto.randomBytes(8).toString("hex")}`;
      db.run(`SAVEPOINT ${point}`);
      try {
        const result = method(...args);
        db.run(`RELEASE ${point}`);
        return result;
      } catch (error) {
        try { db.run(`ROLLBACK TO ${point}`); db.run(`RELEASE ${point}`); } catch (_rollbackError) {}
        throw error;
      }
    }])));
  }
  function execute(action, request, context, apply) {
    if (typeof apply !== "function") throw new TypeError("客户资金动作缺少事务处理函数。");
    if (apply.constructor?.name === "AsyncFunction") fail("CUSTOMER_FUNDS_ASYNC_TRANSACTION", "客户资金事务不能使用异步处理函数。");
    const savepoint = `customer_funds_${crypto.randomBytes(8).toString("hex")}`;
    context = Object.freeze({ ...context });
    let operation;
    db.run(`SAVEPOINT ${savepoint}`);
    try {
      // Mandatory callbacks are trusted store/main-process functions. They are
      // never accepted from an IPC payload. Authorization precedes replay too.
      runGuard(authorize, action, context);
      if (moneyFormatVersion(db, scalar) !== 2) fail("CUSTOMER_FUNDS_FORMAT_REQUIRED", "客户资金新功能需要已完成的金额 V2 账本。");
      // Existing return-credit settlement stays available when finance linking
      // is off. This internal lifecycle action is never exposed as an IPC action.
      if (meta("finance_link_enabled") !== "1" && !["return-credit-use", "order-funds-release", "order-funds-restore"].includes(action)) fail("CUSTOMER_FUNDS_LINK_REQUIRED", "请先开启资金联动。");
      if (context.currencyCode !== "NGN") fail("CUSTOMER_FUNDS_CURRENCY_UNSUPPORTED", "客户资金新功能本期仅支持奈拉。");
      if (!Number.isSafeInteger(context.customerId) || context.customerId <= 0 || !Number.isSafeInteger(context.actorId) || context.actorId <= 0) {
        fail("CUSTOMER_FUNDS_ID_INVALID", "客户或操作人身份无效。");
      }
      if (meta("ledger_generation") !== identifier(context.ledgerGeneration, "账本代次")) fail("CUSTOMER_FUNDS_LEDGER_CHANGED", "账本已改变，请重新进入页面。");
      exactTimestamp(context.now);
      const key = identifier(request.requestId, "请求编号");
      const hash = crypto.createHash("sha256").update(canonical({ action, customerId: context.customerId, currencyCode: context.currencyCode, payload: request.payload })).digest("hex");
      const previous = rows(db, `SELECT * FROM customer_fund_operation WHERE ledger_generation=$generation AND actor_id=$actor AND request_key=$key`, {
        $generation: context.ledgerGeneration, $actor: context.actorId, $key: key
      })[0];
      if (previous) {
        if (previous.request_hash !== hash) fail("CUSTOMER_FUNDS_IDEMPOTENCY_CONFLICT", "同一请求编号不能用于不同资金操作。");
        if (previous.status !== "posted") fail("CUSTOMER_FUNDS_OPERATION_PENDING", "资金操作尚未完成，请先核对。");
        const result = JSON.parse(previous.result_json);
        db.run(`RELEASE ${savepoint}`);
        return { ...result, balances: summary(context.customerId), replayed: true };
      }
      runGuard(assertRevision, action, context);
      operation = Object.freeze({ id: crypto.randomUUID() });
      activeOperations.add(operation);
      db.run(`INSERT INTO customer_fund_operation(id,ledger_generation,actor_id,request_key,request_hash,customer_id,original_customer_id,action,status,created_at)
        VALUES($id,$generation,$actor,$key,$hash,$customer,$customer,$action,'pending',$now)`, {
        $id: operation.id, $generation: context.ledgerGeneration, $actor: context.actorId, $key: key, $hash: hash,
        $customer: context.customerId, $action: identifier(action, "资金动作"), $now: context.now
      });
      const outcome = apply(primitives(operation, context), operation);
      if (outcome && typeof outcome.then === "function") {
        Promise.resolve(outcome).catch(() => {});
        fail("CUSTOMER_FUNDS_ASYNC_TRANSACTION", "客户资金事务中不能等待外部操作。");
      }
      const result = { ...outcome, operationId: operation.id, balances: summary(context.customerId) };
      db.run("UPDATE customer_fund_operation SET status='posted',result_json=$result WHERE id=$id", { $id: operation.id, $result: canonical(result) });
      db.run(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      try { db.run(`ROLLBACK TO ${savepoint}`); db.run(`RELEASE ${savepoint}`); } catch (_rollbackError) {}
      throw error;
    } finally {
      if (operation) activeOperations.delete(operation);
    }
  }
  function assertCanDisable() {
    const count = Number(scalar(db, `SELECT (SELECT COUNT(*) FROM customer_fund_source WHERE source_kind='prepayment' AND (available_minor>0 OR reserved_minor>0))
      +(SELECT COUNT(*) FROM customer_fund_reservation WHERE status='reserved')
      +(SELECT COUNT(*) FROM customer_fund_operation WHERE status='pending')`, {}, 0));
    if (count) fail("CUSTOMER_FUNDS_DISABLE_BLOCKED", "请先清零客户预收款，并完成或取消待处理退款。");
  }
  return Object.freeze({ execute, summary, assertCanDisable });
}

module.exports = { CUSTOMER_FUNDS_SOURCE_SCHEMA_SQL, createCustomerFundsSourceStore };
