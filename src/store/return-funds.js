const crypto = require("node:crypto");
const { checkedMinor, addMinorAmounts, minorIntegerFromSql } = require("../shared/money");
const { createCustomerFundsSourceStore } = require("./customer-funds-sources");

function fail(code, message) { throw Object.assign(new Error(message), { code, status: 409 }); }
const sum = values => addMinorAmounts(values);
const dependency = () => fail('RETURN_FUNDS_DEPENDENT_RETURN','本次更正会改变其他退货的资金来源，请先撤销后续关联退货。');

function parseReturnReviewOrigin(originId, operationId) {
  const match = typeof originId === 'string' && /^(.+):([1-9]\d*):(cash|prepayment|return_credit)(?:#([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?$/.exec(originId);
  if (!match || !Number.isSafeInteger(Number(match[2])) || (match[4] && match[4] !== operationId)) return null;
  return {returnNo:match[1],paymentId:Number(match[2]),kind:match[3]};
}

function storedCoverage(record) {
  if (!record) return [];
  if (record.fundsSettlementVersion === 1 && Array.isArray(record.fundsSettlement?.allocations)) {
    return [...record.fundsSettlement.allocations,...(record.fundsSettlement.automaticAllocations || []).map(row=>({...row,kind:'automatic'}))];
  }
  if (Array.isArray(record.paymentCoverage)) return record.paymentCoverage.map(({amount,...row})=>({...row,amountMinor:amount}));
  if (Array.isArray(record.unlinkedReturnSettlement?.allocations)) return record.unlinkedReturnSettlement.allocations;
  if (record.deductionAmount > 0 || record.commissionBenefitRetained > 0) fail('RETURN_FUNDS_HISTORY_REVIEW','原退货缺少可核对的付款来源，请先核对历史账目。');
  return [];
}

function paymentGroups(allocations) {
  const groups = new Map();
  for (const {paymentId,kind,amountMinor} of allocations) {
    const key = `${paymentId}:${kind}`;
    groups.set(key,{paymentId,kind,amountMinor:sum([groups.get(key)?.amountMinor || 0,amountMinor])});
  }
  return groups;
}

function movementKindSql(sourceAlias) {
  return `CASE WHEN ${sourceAlias}.source_kind='return_credit' THEN 'return_credit'
    WHEN ${sourceAlias}.origin_type='receipt' AND EXISTS(SELECT 1 FROM customer_fund_order_application a
      WHERE a.operation_id=${sourceAlias}.operation_id AND a.payment_id=$paymentId) THEN 'cash' ELSE 'prepayment' END`;
}

function storedSalesRate(payment) {
  const value = payment?.sales_commission_rate;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail('RETURN_FUNDS_HISTORY_REVIEW', '原付款销售提成比例无效，请先核对原始付款快照。');
  }
  // SQLite REAL values can use exponent notation when formatted by JavaScript.
  // This is a trusted saved-rate adapter; external money inputs remain decimal-only.
  return require('../shared/exact-ratio').decimalRatio(String(value), { exponent: true });
}

function transactionActor(db, { rows, scalar }, payload, customerId, permission) {
  customerId=require('./customer-funds-merge').ownerId(db,customerId);
  const actor = rows(db, `SELECT u.id,u.username,u.status,u.role_id,r.scope,r.payload_json AS role_json FROM app_user u
    JOIN role r ON r.id=u.role_id WHERE u.id=$id OR ($id=0 AND u.username=$name)`, {
    $id: Number(payload.actorId || 0), $name: String(payload.actorUsername || payload.actor || "") })[0];
  if (!actor || ["disabled", "inactive", "off", "0", "停用", "禁用"].includes(String(actor.status).toLowerCase())) fail("FORBIDDEN", "当前业务操作人已失效。");
  const admin = actor.role_id === Number(scalar(db, "SELECT value FROM app_meta WHERE key='system_admin_role_id'", {}, 0));
  if (!admin && !scalar(db, "SELECT 1 FROM role_permission WHERE role_id=$id AND permission_code=$permission", { $id: actor.role_id, $permission: permission }, 0)) fail("FORBIDDEN", "没有对应的客户资金业务权限。");
  if (!admin && !["all", "全部", "全部数据"].includes(String(actor.scope).toLowerCase())) {
    const customer = rows(db, "SELECT sales_rep FROM customer WHERE id=$id", { $id: customerId })[0];
    const scope = JSON.parse(actor.role_json || "{}");
    if (!customer || !(scope.dataScopeSalesReps || []).some(name => String(name).trim().toLowerCase() === String(customer.sales_rep).trim().toLowerCase())) fail("FORBIDDEN", "客户不在当前业务数据范围。");
  }
  return actor;
}

function sourceTransaction(db, helpers, payload, customerId, permission, action, key, apply) {
  customerId=require('./customer-funds-merge').ownerId(db,customerId);
  const { rows, scalar } = helpers;
  const revision = scalar(db, "SELECT revision FROM dashboard_revision WHERE id=1", {}, 0);
  const actor = transactionActor(db, helpers, payload, customerId, permission);
  const sources = createCustomerFundsSourceStore(db, { rows, scalar,
    authorize: () => transactionActor(db, helpers, payload, customerId, permission),
    assertRevision: () => revision === scalar(db, "SELECT revision FROM dashboard_revision WHERE id=1", {}, 0) });
  return sources.execute(action, { requestId: key, payload: { key } }, {
    actorId: actor.id, customerId, currencyCode: "NGN",
    ledgerGeneration: scalar(db, "SELECT value FROM app_meta WHERE key='ledger_generation'", {}, ""), now: new Date().toISOString()
  }, apply);
}

// These functions are called only inside the existing, authorized database
// transaction. Neither the callback nor its computed funding map is an IPC field.
function createReturnFundsLifecycle(db, { rows, scalar, data, payload, commissionContext, readOnlyPreview = false, postFinanceRefund = null, reserveNumber = null }) {
  const meta = key => scalar(db, "SELECT value FROM app_meta WHERE key=$key", { $key: key }, "");
  const amountFormatVersion = meta("amount_format_version");
  const enabled = amountFormatVersion === "2" && meta("finance_link_enabled") === "1";
  const manualOfflineRefundSupported = amountFormatVersion === "2" && meta("finance_link_enabled") !== "1";
  let prepared;
  function activePayments(order) {
    return rows(db, `SELECT * FROM order_payment WHERE order_id=$id AND recorded_action=1 AND COALESCE(deleted_at,'')=''
      AND COALESCE(json_extract(payload_json,'$.reversal'),0)=0 AND COALESCE(json_extract(payload_json,'$.restoration'),0)=0 ORDER BY pay_time,id`, { $id: order.id });
  }
  function otherReturns(order, previous) {
    return rows(db, "SELECT id,payload_json FROM return_order WHERE source_order_no=$no AND COALESCE(deleted_at,'')='' AND id<>$previous ORDER BY id", { $no: order.orderNo, $previous: previous?.id || 0 })
      .map(row=>({...JSON.parse(row.payload_json),id:row.id}));
  }
  function assertReceivableDependency(order, previous, others, newReduction) {
    if (previous && order.arrearsAmount > 0 && previous.receivableReduction > newReduction && others.some(row=>row.id > previous.id && storedCoverage(row).length)) dependency();
  }
  function paidFunding(order, payments, others, previous) {
    if (!commissionContext?.trusted || !commissionContext.paidCoverageFunding) return null;
    return require('./paid-return-commission').remainingPaidReturnFunding(commissionContext.paidCoverageFunding,payments,
      others.flatMap(storedCoverage),storedCoverage(previous),order.currencyCode);
  }
  function previousLinks(previous) {
    if (previous?.fundsSettlementVersion !== 1) return [];
    if (!enabled) fail("CUSTOMER_FUNDS_LINK_REQUIRED", "请先开启资金联动，再更正已联动的退货。");
    if (!readOnlyPreview) transactionActor(db, { rows, scalar }, payload, previous.customerId, "returnService");
    const customerId = require('./customer-funds-merge').ownerId(db,previous.customerId);
    const links = previous.fundsSettlement?.links || [];
    if (new Set(links.map(link=>link.sourceId)).size !== links.length || sum(links.map(link=>link.amountMinor)) !== previous.deductionAmount) {
      fail('RETURN_FUNDS_HISTORY_REVIEW','原退货资金分配与退货金额不一致。');
    }
    return links.map(link=>{
      const source = rows(db, "SELECT * FROM customer_fund_source WHERE id=$id AND customer_id=$customer AND source_kind='return_credit'", { $id: link.sourceId, $customer:customerId })[0];
      if (!source || source.amount_minor !== link.amountMinor || source.available_minor !== link.amountMinor || source.reserved_minor !== 0) fail("RETURN_FUNDS_SOURCE_USED", "此退货的余额已抵扣、退款或预占，请先处理相关分配，不能直接更正。");
      if (link.reviewRequired) {
        const reference = parseReturnReviewOrigin(source.origin_id,source.operation_id);
        if (source.origin_type !== 'return_history_review' || source.refundable !== 0 || !reference || reference.returnNo !== previous.returnNo || reference.paymentId !== link.paymentId) {
          fail('RETURN_FUNDS_HISTORY_REVIEW','原退货缺少可核对的待核对来源。');
        }
        return {link,source,kind:reference.kind};
      }
      const transfer = rows(db, `SELECT transfer.id,transfer.source_id,parent.source_kind,parent.refundable,${movementKindSql('parent')} AS kind
        FROM customer_fund_movement transfer JOIN customer_fund_source parent ON parent.id=transfer.source_id AND parent.customer_id=$customer
        JOIN customer_fund_movement original ON original.id=$original AND original.source_id=transfer.source_id AND original.target_type='order_payment'
          AND original.target_id=$paymentText AND original.movement_kind='use'
        WHERE transfer.id=$transfer AND transfer.target_type='return_reclassification' AND transfer.target_id=$no
          AND transfer.movement_kind='use' AND -transfer.available_delta=$amount AND NOT EXISTS(
            SELECT 1 FROM customer_fund_movement reversal WHERE reversal.reverses_id=transfer.id)`, {
        $customer:customerId,$paymentId:link.paymentId,$paymentText:String(link.paymentId),$original:link.originalMovementId,$transfer:link.transferMovementId,$no:previous.returnNo,$amount:link.amountMinor
      })[0];
      if (!transfer || source.origin_type !== 'return_reclassification' || source.origin_id !== String(transfer.id) || transfer.refundable !== source.refundable) {
        fail('RETURN_FUNDS_HISTORY_REVIEW','退货资金转回证据不一致。');
      }
      return {link,source,transfer,kind:transfer.kind};
    });
  }
  function reversePreviousSources(previous, links) {
    if (!links.length || readOnlyPreview) return;
    sourceTransaction(db, { rows, scalar }, payload, previous.customerId, "returnService", "return-funding-correction", `return-correction:${crypto.randomUUID()}`, api => {
      for (const {link,source,transfer} of links) {
        api.allocate(link.amountMinor, { sourceKind: "return_credit", sourceIds: [source.id], targetType: "return_correction", targetId: previous.returnNo });
        if (transfer) {
          api.reverseUse(transfer.id, link.amountMinor, previous.returnNo);
          api.allocate(link.amountMinor, { sourceKind: transfer.source_kind, sourceIds: [transfer.source_id], targetType: "order_payment", targetId: String(link.paymentId) });
        }
      }
      return { returnNo: previous.returnNo, reversal: true };
    });
  }
  function reversePrevious(previous, order) {
    order.returnReceivableReduction = sum([order.returnReceivableReduction || 0, -(previous?.receivableReduction || 0)]);
    if (order.returnReceivableReduction < 0) fail("RETURN_FUNDS_HISTORY_REVIEW", "原订单应收冲减记录不一致。");
    order.arrearsAmount = Math.max(0, sum([order.payableAmount, -order.paidAmount, -order.returnReceivableReduction]));
    return -(previous?.commissionBalanceRestored ?? previous?.fundsSettlement?.commissionBalanceRestored ?? 0);
  }
  function planLinkedSources(record, previous, allocations) {
    const customerId = require('./customer-funds-merge').ownerId(db,record.customerId);
    const candidates = new Map();
    function movements(paymentId) {
      if (!candidates.has(paymentId)) candidates.set(paymentId,rows(db, `SELECT m.id,m.source_id,s.source_kind,s.refundable,${movementKindSql('s')} AS kind,
        -m.available_delta-COALESCE((SELECT SUM(r.available_delta) FROM customer_fund_movement r WHERE r.reverses_id=m.id),0) AS remaining
        FROM customer_fund_movement m JOIN customer_fund_source s ON s.id=m.source_id
        WHERE m.target_type='order_payment' AND m.target_id=$paymentText AND m.movement_kind='use' AND s.customer_id=$customer ORDER BY m.id`,
        {$paymentId:paymentId,$paymentText:String(paymentId),$customer:customerId}));
      return candidates.get(paymentId);
    }
    const needed = paymentGroups(allocations.filter(row=>row.kind !== 'commission'));
    const old = new Map();
    for (const item of previousLinks(previous)) {
      const key = `${item.link.paymentId}:${item.kind}`;
      if (!old.has(key)) old.set(key,[]);
      old.get(key).push(item);
    }
    const links = [], replace = [], transfers = [], reviews = [];
    let cashRefundableAmount = 0;
    for (const [key,items] of old) {
      if (sum(items.map(item=>item.link.amountMinor)) === needed.get(key)?.amountMinor) {
        needed.delete(key);
        for (const {link,source} of items) {
          links.push(link);
          if (source.refundable === 1) cashRefundableAmount = sum([cashRefundableAmount,link.amountMinor]);
        }
      } else replace.push(...items);
    }
    reversePreviousSources(previous,replace);
    if (readOnlyPreview) {
      for (const {link,transfer} of replace) if (transfer) movements(link.paymentId).push({...transfer,remaining:link.amountMinor});
    }
    for (const {paymentId,kind,amountMinor} of needed.values()) {
      let remaining = amountMinor;
      for (const movement of movements(paymentId)) {
        if (movement.kind !== kind || !movement.remaining) continue;
        const take = Math.min(remaining,checkedMinor(movement.remaining));
        if (take < 0) fail('RETURN_FUNDS_HISTORY_REVIEW','原付款资金流水已超额转回。');
        transfers.push({paymentId,movement,amountMinor:take});
        if (movement.refundable === 1) cashRefundableAmount = sum([cashRefundableAmount,take]);
        remaining -= take;
        if (!remaining) break;
      }
      if (remaining) reviews.push({paymentId,kind,amountMinor:remaining});
    }
    return {links,transfers,reviews,cashRefundableAmount};
  }
  function prepare(record, previous) {
    if (previous?.fundsSettlementVersion === 1 && !enabled) fail("CUSTOMER_FUNDS_LINK_REQUIRED", "请先开启资金联动，再更正已联动的退货。");
    if (previous?.sourceOrderNo && previous.sourceOrderNo !== record.sourceOrderNo) fail("RETURN_SOURCE_ORDER_IMMUTABLE", "已登记的退货不能更换原订单；如需更正，请先撤销原退货再重新登记。");
    record.refundDisposition = record.refundDisposition === "offline" ? "offline" : "return-account";
    record.refundAccountId = Number(record.refundAccountId || 0);
    if (previous?.offlineRefundAmount > 0 || previous?.offlineRefund?.status === "paid") fail("RETURN_FUNDS_SOURCE_USED", "该退货已登记线下实际退款，不能直接修改；请先核对并处理原退款凭证。");
    if (!record.sourceOrderNo) {
      if (record.refundDisposition === "offline" && !readOnlyPreview) fail("RETURN_OFFLINE_REFUND_UNSUPPORTED", "无原订单退货不能推断现金退款来源；请将退货款计入客户退货账户。");
      record.returnSettlementVersion = 1;
      record.salesCommissionSettlement = { baseAmount: 0, raw: require('../shared/exact-ratio').serializeRatio(require('../shared/exact-ratio').ratio(0n)) };
      record.receivableReduction = 0;
      record.cashRefundableAmount = 0;
      record.returnAccountCreditAmount = checkedMinor(record.deductionAmount || 0);
      prepared = { record, cashRefundableAmount: 0 };
      return;
    }
    const order = data.orders.find(row => row.orderNo === record.sourceOrderNo);
    if (!order || order.customerId !== record.customerId) fail("RETURN_FUNDS_IDENTITY", "退货与原订单客户身份不一致。");
    record.returnSettlementVersion = 1;
    const previousReturns = otherReturns(order,previous);
    if (previousReturns.some(row => !Object.prototype.hasOwnProperty.call(row, "receivableReduction"))) fail("RETURN_FUNDS_HISTORY_REVIEW", "原单已有旧版退货，无法确认其是否冲减过欠款；请先核对历史退货与客户余额。");
    if (previous && !Object.prototype.hasOwnProperty.call(previous, "receivableReduction")) fail("RETURN_FUNDS_HISTORY_REVIEW", "此退货缺少原订单应收结算证据，请先核对历史记录。");
    const reversedWallet = reversePrevious(previous, order);
    const priorReduction = sum(previousReturns.map(row => checkedMinor(row.receivableReduction || 0)));
    if (checkedMinor(order.returnReceivableReduction || 0) !== priorReduction) fail("RETURN_FUNDS_HISTORY_REVIEW", "原订单应收冲减与有效退货记录不一致，请先核对历史账目。");
    const remaining = Math.max(0, sum([order.payableAmount, -order.paidAmount, -(order.returnReceivableReduction || 0)]));
    const reduction = Math.min(checkedMinor(record.deductionAmount), remaining);
    let toReturn = sum([record.deductionAmount, -reduction]);
    const settleFunds = enabled && record.currencyCode === "NGN";
    const manualOfflineRefund = manualOfflineRefundSupported && record.currencyCode === "NGN";
    record.receivableReduction = reduction;
    order.returnReceivableReduction = sum([order.returnReceivableReduction || 0, reduction]);
    order.arrearsAmount = remaining - reduction;
    assertReceivableDependency(order,previous,previousReturns,reduction);
    if (record.refundDisposition === "offline" && !settleFunds && !manualOfflineRefund) {
      if (!readOnlyPreview) fail("RETURN_OFFLINE_REFUND_UNSUPPORTED", "当前退货无法核对原订单的 NGN 实收来源，不能登记线下退款。");
      record.cashRefundableAmount = 0;
      record.returnAccountCreditAmount = toReturn;
      prepared = { record, order, walletRestored: reversedWallet, cashRefundableAmount: 0 };
      return;
    }
    if(settleFunds && !readOnlyPreview) transactionActor(db, { rows, scalar }, payload, record.customerId, "returnService");
    const payments = activePayments(order);
    const used = paymentGroups(previousReturns.flatMap(storedCoverage));
    const allocations = [];
    const plannedAutomatic=[];
    const sharedFunding=paidFunding(order,payments,previousReturns,previous);
    // Consume the same original line coverage as the commission calculation.
    // A payment-wide FIFO would refund cash from a retained goods line while
    // leaving that line's earned commission in place.
    if (sharedFunding) {
      for(const entry of sharedFunding) {
        if(entry.kind==='automatic') plannedAutomatic.push(entry);
        else { allocations.push(entry);toReturn-=entry.amountMinor; }
      }
    }
    for (const payment of sharedFunding ? [] : payments) {
      for (const [kind, field] of [["cash", "cash_amount"], ["prepayment", "prepayment_deduction"], ["return_credit", "return_deduction"], ["commission", "commission_balance_deduction"]]) {
        const available = sum([checkedMinor(payment[field] || 0), -(used.get(`${payment.id}:${kind}`)?.amountMinor || 0)]);
        if (available < 0) fail("RETURN_FUNDS_HISTORY_REVIEW", "历史退货分配超过原付款来源，需核对后处理。");
        const amountMinor = Math.min(available, toReturn);
        if (!amountMinor) continue;
        allocations.push({ paymentId: payment.id, kind, amountMinor });
        toReturn -= amountMinor;
      }
      if (!toReturn) break;
    }
    if (toReturn) fail("RETURN_FUNDS_HISTORY_REVIEW", "退货金额超过原单欠款和可退付款来源，请先核对原付款快照。");
    if (!sharedFunding) {
      let automatic = checkedMinor(record.commissionInstantDeductionReversal || 0);
      for (const payment of payments) {
        const available = sum([checkedMinor(payment.commission_auto_deduction || 0),-(used.get(`${payment.id}:automatic`)?.amountMinor || 0)]);
        if (available < 0) fail('RETURN_FUNDS_HISTORY_REVIEW','历史即时佣金退货分配超过原付款来源。');
        const amountMinor = Math.min(automatic,available);
        if (amountMinor) plannedAutomatic.push({paymentId:payment.id,kind:'automatic',amountMinor});
        automatic -= amountMinor;
        if (!automatic) break;
      }
      if (automatic) fail('RETURN_FUNDS_HISTORY_REVIEW','退货当单佣金与原付款来源不一致。');
    }
    const walletRestored = sum(allocations.filter(row => row.kind === 'commission').map(row => row.amountMinor));
    record.commissionBalanceRestored = walletRestored;
    const salesRatios = require('../shared/exact-ratio');
    let earnedSalesRaw = salesRatios.ratio(0n);
    let earnedSalesBase = 0;
    for (const allocation of [...allocations.filter(row => row.kind !== 'return_credit'), ...plannedAutomatic]) {
      const payment = payments.find(row => row.id === allocation.paymentId);
      earnedSalesBase = sum([earnedSalesBase, allocation.amountMinor]);
      earnedSalesRaw = salesRatios.addRatio(earnedSalesRaw, salesRatios.scaleRatio(storedSalesRate(payment), BigInt(allocation.amountMinor)));
    }
    record.salesCommissionSettlement = { baseAmount: earnedSalesBase, raw: salesRatios.serializeRatio(earnedSalesRaw) };
    if (!settleFunds) {
      const cashRefundableAmount = manualOfflineRefund ? sum(allocations.filter(row=>row.kind==='cash').map(row=>row.amountMinor)) : 0;
      const offline = record.refundDisposition === 'offline';
      if (offline && !cashRefundableAmount && !readOnlyPreview) fail('RETURN_REFUND_SOURCE_UNAVAILABLE','原订单没有尚未退还的现金实收。');
      record.paymentCoverage = [...allocations,...plannedAutomatic].map(({amountMinor,...source}) => ({...source,amount:amountMinor}));
      record.deductionAmount = sum([record.deductionAmount,-reduction,-walletRestored]);
      record.cashRefundableAmount = cashRefundableAmount;
      record.offlineRefundRecordOnly = offline;
      record.returnAccountCreditAmount = record.deductionAmount - (offline ? cashRefundableAmount : 0);
      prepared = {record,order,walletRestored:sum([walletRestored,reversedWallet]),cashRefundableAmount,offlineRefundAmount:offline ? cashRefundableAmount : 0};
      return;
    }
    delete record.paymentCoverage;
    delete record.unlinkedReturnSettlement;
    const sourcePlan = planLinkedSources(record,previous,allocations);
    const {cashRefundableAmount} = sourcePlan;
    record.cashRefundableAmount = cashRefundableAmount;
    if (record.refundDisposition === "offline") {
      if (!Number.isSafeInteger(record.refundAccountId) || record.refundAccountId <= 0) {
        if (!readOnlyPreview) fail("RETURN_REFUND_ACCOUNT_REQUIRED", "选择线下退款时必须指定实际付款资金账户。");
      }
      if (cashRefundableAmount <= 0 && !readOnlyPreview) fail("RETURN_REFUND_SOURCE_UNAVAILABLE", "本次退货没有已收取且可现金退还的金额；未收货款只能冲减原欠款。");
      if (!readOnlyPreview && (typeof postFinanceRefund !== "function" || typeof reserveNumber !== "function")) fail("RETURN_OFFLINE_REFUND_UNSUPPORTED", "当前无法登记线下退款资金凭证。");
    }
    const ratios=require('../shared/exact-ratio');
    let salesRaw=ratios.ratio(0n),salesBase=0;
    for(const allocation of allocations.filter(row=>row.kind!=='return_credit')) {
      const payment=payments.find(row=>row.id===allocation.paymentId);
      salesBase=sum([salesBase,allocation.amountMinor]);
      salesRaw=ratios.addRatio(salesRaw,ratios.scaleRatio(storedSalesRate(payment),BigInt(allocation.amountMinor)));
    }
    const automaticAllocations=[...plannedAutomatic];
    if(sum(automaticAllocations.map(row=>row.amountMinor))!==checkedMinor(record.commissionInstantDeductionReversal || 0)) fail('RETURN_FUNDS_HISTORY_REVIEW','退货当单佣金与原付款来源不一致。');
    for(const entry of automaticAllocations) {
      const payment=payments.find(row=>row.id===entry.paymentId);
      salesBase=sum([salesBase,entry.amountMinor]);
      salesRaw=ratios.addRatio(salesRaw,ratios.scaleRatio(storedSalesRate(payment),BigInt(entry.amountMinor)));
    }
    record.deductionAmount = sum([record.deductionAmount, -reduction, -walletRestored]);
    record.fundsSettlementVersion = 1;
    record.fundsSettlement = { allocations, automaticAllocations, salesCommissionBase:salesBase, salesCommissionRaw:ratios.serializeRatio(salesRaw),
      commissionBalanceRestored: walletRestored, currencyCode: "NGN", amountFormatVersion: 2 };
    record.amountFormatVersion = 2;
    // A return does not make an unpaid sale financially effective or fabricate
    // a collection. Original principal and recorded payment amounts stay intact.
    prepared = { record, order, walletRestored: sum([walletRestored, reversedWallet]), cashRefundableAmount, sourcePlan };
  }
  function prepareDelete(previous) {
    if (!previous?.sourceOrderNo) return;
    if (previous?.offlineRefundAmount > 0 || previous?.offlineRefund?.status === "paid") fail("RETURN_FUNDS_SOURCE_USED", "该退货已登记线下实际退款，不能直接删除；请先核对并处理原退款凭证。");
    if (!Object.prototype.hasOwnProperty.call(previous, "receivableReduction")) fail("RETURN_FUNDS_HISTORY_REVIEW", "此退货缺少原订单应收结算证据，不能直接删除；请先核对历史记录。");
    const order = data.orders.find(row => row.orderNo === previous.sourceOrderNo);
    if (!order) fail("RETURN_FUNDS_HISTORY_REVIEW", "原订单不存在。");
    const previousReturns = otherReturns(order,previous);
    if (previousReturns.some(row => !Object.prototype.hasOwnProperty.call(row, "receivableReduction"))) fail("RETURN_FUNDS_HISTORY_REVIEW", "原单已有缺少应收结算证据的旧版退货，不能安全删除。");
    if (commissionContext?.trusted && commissionContext.paidCoverageFunding) {
      const unmatched = paidFunding(order,activePayments(order),previousReturns,null);
      if (unmatched.length) dependency();
    }
    const walletRestored = reversePrevious(previous, order);
    const priorReduction = sum(previousReturns.map(row => checkedMinor(row.receivableReduction || 0)));
    if (checkedMinor(order.returnReceivableReduction || 0) !== priorReduction) fail("RETURN_FUNDS_HISTORY_REVIEW", "原订单应收冲减与有效退货记录不一致，请先核对历史账目。");
    assertReceivableDependency(order,previous,previousReturns,0);
    reversePreviousSources(previous,previousLinks(previous));
    prepared = { record: previous, order, walletRestored, deletion: true };
  }
  function persistOrder() {
    if(readOnlyPreview) fail('RETURN_PREVIEW_READ_ONLY','退货预览不能保存业务记录。');
    if (!prepared || !prepared.record.sourceOrderNo) return;
    const { order } = prepared;
    if (order.collectionProcessed || order.financialActive || order.financialEffective) order.status = order.arrearsAmount > 0 ? '待付款' : '已结清';
    db.run("UPDATE sales_order SET return_receivable_reduction=$amount,arrears_amount=$remaining,status=$status,payload_json=$json WHERE id=$id", {
      $id: order.id, $amount: order.returnReceivableReduction, $remaining: order.arrearsAmount, $status: order.status, $json: JSON.stringify(order) });
  }
  function finish() {
    if(readOnlyPreview) fail('RETURN_PREVIEW_READ_ONLY','退货预览不能保存资金来源。');
    if (!prepared) return null;
    const { record, order } = prepared;
    if (prepared.deletion) return { returnNo: record.returnNo, reversal: true };
    if (record.fundsSettlementVersion !== 1) {
      if (record.refundDisposition === "offline") {
        record.offlineRefundAmount = checkedMinor(prepared.offlineRefundAmount || 0);
        record.offlineRefundAt = new Date().toISOString();
        record.offlineRefundRecordOnly = true;
        record.returnAccountCreditAmount = Math.max(0, checkedMinor(record.deductionAmount || 0) - record.offlineRefundAmount);
      } else {
        record.offlineRefundAmount = 0;
        record.returnAccountCreditAmount = checkedMinor(record.deductionAmount || 0);
      }
      db.run("UPDATE return_order SET receivable_reduction=$amount,payload_json=$json WHERE id=$id", { $id: record.id, $amount: record.receivableReduction || 0, $json: JSON.stringify(record) });
      return { returnNo: record.returnNo, receivableReduction: record.receivableReduction || 0,
        offlineRefundAmount: record.offlineRefundAmount || 0, returnAccountCreditAmount: record.returnAccountCreditAmount || 0 };
    }
    const now = new Date().toISOString();
    const {links,transfers,reviews} = prepared.sourcePlan;
    const outcome = { returnNo: record.returnNo, links, receivableReductionMinor: record.receivableReduction };
    const result = !transfers.length && !reviews.length ? outcome : sourceTransaction(db, { rows, scalar }, payload, record.customerId, "returnService", "return-funding", `return:${record.returnNo}:${crypto.randomUUID()}`, (api,operation) => {
        for (const {paymentId,movement,amountMinor:take} of transfers) {
          api.reverseUse(movement.id, take, record.returnNo);
          const transfer = api.allocate(take, { sourceKind: movement.source_kind, sourceIds: [movement.source_id], targetType: "return_reclassification", targetId: record.returnNo })[0];
          const source = api.createSource({ amountMinor: take, sourceKind: "return_credit", refundable: movement.refundable === 1,
            occurredAt: now, originType: "return_reclassification", originId: String(transfer.id) });
          links.push({ paymentId, originalMovementId: movement.id, transferMovementId: transfer.id, sourceId: source.id, amountMinor: take });
        }
        for (const {paymentId,kind,amountMinor} of reviews) {
          const base = `${record.returnNo}:${paymentId}:${kind}`;
          const revised = scalar(db, "SELECT 1 FROM customer_fund_source WHERE source_kind='return_credit' AND origin_type='return_history_review' AND origin_id=$origin", {$origin:base},0);
          const source = api.createSource({ amountMinor, sourceKind: "return_credit", refundable: false, occurredAt: now,
            originType: "return_history_review", originId: revised ? `${base}#${operation.id}` : base });
          links.push({ paymentId, sourceId: source.id, amountMinor, reviewRequired: true });
        }
        return outcome;
    });
    record.fundsSettlement.links = result.links;
    if (record.refundDisposition === "offline") {
      const refundAmount = checkedMinor(record.cashRefundableAmount || 0);
      const eligibleLinks = result.links.filter(link => !link.reviewRequired && link.amountMinor > 0 && rows(db,
        "SELECT 1 FROM customer_fund_source WHERE id=$id AND customer_id=$customer AND source_kind='return_credit' AND refundable=1",
        { $id: link.sourceId, $customer: require('./customer-funds-merge').ownerId(db, record.customerId) }).length);
      const eligibleAmount = sum(eligibleLinks.map(link => link.amountMinor));
      if (eligibleAmount !== refundAmount || !eligibleLinks.length) fail("RETURN_REFUND_SOURCE_CHANGED", "可现金退款来源已变化，请刷新退货预览后重试。");
      const paidAt = new Date().toISOString();
      const refund = sourceTransaction(db, { rows, scalar }, payload, record.customerId, "returnService", "return-offline-refund",
        `return-offline-refund:${record.returnNo}`, (api, operation) => {
          const refundNo = reserveNumber("RF", paidAt);
          api.reserve(operation.id, refundAmount, { sourceKind: "return_credit", sourceIds: eligibleLinks.map(link => link.sourceId), refundableOnly: true });
          const reason = `退货单 ${record.returnNo} 线下实际退款`;
          const finance = postFinanceRefund({ accountId: record.refundAccountId, amountMinor: refundAmount, occurredAt: paidAt,
            refundId: operation.id, customer: record.customer, reason }, payload);
          api.finishReservation(operation.id, "consumed");
          postReturnCreditRefund(db, { rows, scalar }, record.customerId, refundAmount, finance.occurredAt || paidAt);
          db.run(`INSERT INTO customer_refund(id,refund_no,customer_id,original_customer_id,currency_code,source_kind,amount_minor,recovery_offset_minor,
              status,reason,unsettled_reason,created_at,updated_at,paid_at,finance_transaction_id,voucher)
            VALUES($id,$no,$customer,$customer,'NGN','return_credit',$amount,0,'paid',$reason,'',$now,$now,$paid,$transaction,$voucher)`, {
            $id: operation.id, $no: refundNo, $customer: require('./customer-funds-merge').ownerId(db, record.customerId),
            $amount: refundAmount, $reason: reason, $now: paidAt, $paid: finance.occurredAt || paidAt,
            $transaction: finance.id, $voucher: record.returnNo
          });
          return { refundId: operation.id, refundNo, amountMinor: refundAmount, financeTransactionId: finance.id,
            accountName: finance.accountNameSnapshot || "" };
        });
      record.offlineRefundAmount = refundAmount;
      record.offlineRefundNo = refund.refundNo;
      record.offlineRefundFinanceTransactionId = refund.financeTransactionId;
      record.offlineRefundAccountName = refund.accountName;
      record.offlineRefundAt = paidAt;
      record.offlineRefundRecordOnly = false;
      record.returnAccountCreditAmount = Math.max(0, checkedMinor(record.deductionAmount || 0) - refundAmount);
      const balance = rows(db, `SELECT available_balance FROM customer_return_account WHERE customer_id=$id AND currency_code='NGN'`,
        { $id: require('./customer-funds-merge').ownerId(db, record.customerId) })[0]?.available_balance || 0;
      const customer = (data.customers || []).find(row => Number(row.id) === Number(record.customerId));
      if (customer) {
        customer.returnBalance = balance;
        customer.returnBalanceCurrencyCode = "NGN";
      }
    } else {
      record.offlineRefundAmount = 0;
      record.returnAccountCreditAmount = checkedMinor(record.deductionAmount || 0);
    }
    db.run("UPDATE return_order SET receivable_reduction=$amount,payload_json=$json WHERE id=$id", { $id: record.id, $amount: record.receivableReduction, $json: JSON.stringify(record) });
    return { ...result, offlineRefundAmount: record.offlineRefundAmount || 0, returnAccountCreditAmount: record.returnAccountCreditAmount || 0,
      offlineRefundNo: record.offlineRefundNo || "", offlineRefundFinanceTransactionId: record.offlineRefundFinanceTransactionId || 0 };
  }
  return { enabled, offlineRefundSupported: enabled || manualOfflineRefundSupported, tracksReceivable: true, prepare, prepareDelete, persistOrder, finish, get prepared() { return prepared; } };
}

function consumeReturnCredit(db, helpers, payload, order, paymentId, amount, previousBalance) {
  const { rows, scalar } = helpers;
  amount = checkedMinor(amount);
  if (!amount || order.currencyCode !== "NGN" || scalar(db, "SELECT value FROM app_meta WHERE key='amount_format_version'", {}, "") !== "2") return;
  const tracked = minorIntegerFromSql(rows(db, `SELECT CAST(COALESCE(SUM(available_minor+reserved_minor),0) AS TEXT) AS total
    FROM customer_fund_source WHERE customer_id=$id AND source_kind='return_credit'`, { $id: require('./customer-funds-merge').ownerId(db,order.customerId) })[0]?.total || "0");
  const legacy = sum([previousBalance, -tracked]);
  if (legacy < 0) fail("RETURN_FUNDS_HISTORY_REVIEW", "退货来源与账户余额不一致，请先核对。");
  const take = Math.max(0, amount - legacy);
  if (!take) return { trackedAmountMinor: 0, legacyAmountMinor: amount };
  return { ...sourceTransaction(db, helpers, payload, order.customerId, "orderMoney", "return-credit-use", `return-use:${paymentId}`, api => ({
    allocations: api.allocate(take, { sourceKind: "return_credit", targetType: "order_payment", targetId: String(paymentId) })
  })), trackedAmountMinor: take, legacyAmountMinor: amount - take };
}

function consumePrepayment(db, helpers, payload, order, paymentId, amount) {
  amount = checkedMinor(amount);
  if (!amount) return { amountMinor: 0, allocations: [] };
  if (order.currencyCode !== "NGN" || helpers.scalar(db, "SELECT value FROM app_meta WHERE key='amount_format_version'", {}, "") !== "2") {
    fail("CUSTOMER_FUNDS_PREPAYMENT_UNSUPPORTED", "预收核销目前仅支持 NGN 金额 V2 订单。");
  }
  if (helpers.scalar(db, "SELECT value FROM app_meta WHERE key='finance_link_enabled'", {}, "") !== "1") {
    fail("CUSTOMER_FUNDS_LINK_REQUIRED", "请先开启资金联动，再使用客户预收款。");
  }
  const customerId = require('./customer-funds-merge').ownerId(db, order.customerId);
  const result = sourceTransaction(db, helpers, payload, customerId, "customerFundsAllocate", "order-payment-prepayment",
    `order-prepayment-use:${paymentId}`, (api, operation) => {
      const allocations = api.allocate(amount, { sourceKind: "prepayment", targetType: "order_payment", targetId: String(paymentId) });
      db.run("INSERT INTO customer_fund_order_application(operation_id,payment_id,customer_id,amount_minor) VALUES($op,$payment,$customer,$amount)", {
        $op: operation.id, $payment: paymentId, $customer: customerId, $amount: amount
      });
      return { paymentId, amountMinor: amount, allocations };
    });
  return { ...result, amountMinor: amount };
}

function recordLinkedOrderReceipts(db, helpers, payload, order, paymentId, transactions, reserveNumber) {
  if (order.currencyCode !== "NGN" || helpers.scalar(db, "SELECT value FROM app_meta WHERE key='amount_format_version'", {}, "") !== "2") return;
  for (const transaction of transactions) {
    sourceTransaction(db, helpers, payload, order.customerId, "orderMoney", "order-receipt", `order-receipt:${transaction.id}`, (api, operation) => {
      const now = new Date().toISOString();
      const occurredAt = require("../shared/business-time").businessInstant(transaction.occurredAt,
        helpers.scalar(db, "SELECT value FROM app_meta WHERE key='commission_business_time_zone'", {}, "Africa/Lagos"));
      const receiptNo = reserveNumber("CR", occurredAt);
      db.run(`INSERT INTO customer_receipt(id,receipt_no,operation_id,customer_id,original_customer_id,currency_code,amount_minor,finance_transaction_id,occurred_at,recorded_at,voucher)
        VALUES($id,$no,$id,$customer,$customer,'NGN',$amount,$transaction,$occurred,$now,'')`, {
        $id: operation.id, $no: receiptNo, $customer: require('./customer-funds-merge').ownerId(db,order.customerId), $amount: transaction.amount, $transaction: transaction.id, $occurred: occurredAt, $now: now });
      const source = api.createSource({ amountMinor: transaction.amount, sourceKind: "prepayment", refundable: true,
        occurredAt, originType: "receipt", originId: operation.id });
      const allocations = api.allocate(transaction.amount, { sourceIds: [source.id], targetType: "order_payment", targetId: String(paymentId) });
      db.run("INSERT INTO customer_fund_order_application(operation_id,payment_id,customer_id,amount_minor) VALUES($op,$payment,$customer,$amount)", {
        $op: operation.id, $payment: paymentId, $customer: require('./customer-funds-merge').ownerId(db,order.customerId), $amount: transaction.amount });
      return { receiptNo, receiptId: operation.id, paymentId, allocations };
    });
  }
}

function returnCreditHeld(db, rows, customerId, currency) {
  customerId=require('./customer-funds-merge').ownerId(db,customerId);
  if (currency !== "NGN") return 0;
  return minorIntegerFromSql(rows(db, `SELECT CAST(COALESCE(SUM(reserved_minor),0) AS TEXT) AS held FROM customer_fund_source
    WHERE customer_id=$id AND source_kind='return_credit'`, { $id: customerId })[0]?.held || "0");
}

function postReturnCreditRefund(db, { rows, scalar }, customerId, amount, now) {
  customerId=require('./customer-funds-merge').ownerId(db,customerId);
  amount = checkedMinor(amount);
  const account = rows(db, `SELECT a.*,s.status FROM customer_return_account a JOIN customer_return_account_state s ON s.customer_id=a.customer_id
    WHERE a.customer_id=$id AND a.currency_code='NGN'`, { $id: customerId })[0];
  if (!account || account.status !== "ready" || account.amount_format_version !== 2 || account.available_balance < amount
      || account.available_balance < returnCreditHeld(db, rows, customerId, "NGN")) fail("RETURN_ACCOUNT_INSUFFICIENT", "退货账户余额或退款预占不一致，未登记退款。");
  const balance = sum([account.available_balance, -amount]);
  db.run("UPDATE customer_return_account SET available_balance=$balance,updated_at=$now WHERE customer_id=$id AND currency_code='NGN'", {
    $id: customerId, $balance: balance, $now: now });
  if (scalar(db, "SELECT value FROM system_config WHERE code='currency_code'", {}, "") === "NGN") {
    db.run("UPDATE customer SET return_balance=$balance,payload_json=json_set(payload_json,'$.returnBalance',$balance) WHERE id=$id", { $id: customerId, $balance: balance });
  }
}

function createOrderFundsLifecycle(db, helpers, payload) {
  const { rows, scalar } = helpers;
  const meta = key => scalar(db, "SELECT value FROM app_meta WHERE key=$key", { $key: key }, "");
  const enabled = order => meta("amount_format_version") === "2" && order.currencyCode === "NGN";
  return {
    release(order) {
      if (!enabled(order)) return;
      const movements = rows(db, `SELECT m.*,s.source_kind,
        -m.available_delta-COALESCE((SELECT SUM(r.available_delta) FROM customer_fund_movement r WHERE r.reverses_id=m.id),0) AS remaining
        FROM customer_fund_movement m JOIN customer_fund_source s ON s.id=m.source_id JOIN order_payment p ON CAST(p.id AS TEXT)=m.target_id
        WHERE m.target_type='order_payment' AND m.movement_kind='use' AND p.order_id=$order AND s.customer_id=$customer ORDER BY m.id`,
      { $order: order.id, $customer: require('./customer-funds-merge').ownerId(db,order.customerId) }).filter(row => row.remaining > 0);
      if (!movements.length) return;
      if (meta("finance_link_enabled") !== "1" && movements.some(row => row.source_kind === "prepayment")) fail("CUSTOMER_FUNDS_LINK_REQUIRED", "删除此订单会将原收款转回预收余额，请先开启资金联动；尚未向客户退款。");
      const result = sourceTransaction(db, helpers, payload, order.customerId, "orderMoney", "order-funds-release", `order-release:${crypto.randomUUID()}`, api => ({
        links: movements.map(row => ({ originalMovementId: row.id, paymentId: Number(row.target_id), sourceId: row.source_id, sourceKind: row.source_kind,
          amountMinor: row.remaining, reversalId: api.reverseUse(row.id, row.remaining, order.orderNo).id }))
      }));
      order.fundsRelease = { version: 1, operationId: result.operationId, links: result.links, status: "released", refunded: false };
    },
    restore(order) {
      if (!enabled(order)) return;
      const released = rows(db, `SELECT r.id AS reversalId,r.operation_id AS operationId,r.source_id AS sourceId,r.available_delta AS amountMinor,
        m.id AS originalMovementId,p.id AS paymentId,s.source_kind AS sourceKind
        FROM customer_fund_movement r JOIN customer_fund_movement m ON m.id=r.reverses_id
        JOIN order_payment p ON CAST(p.id AS TEXT)=m.target_id JOIN customer_fund_source s ON s.id=r.source_id
        JOIN customer_fund_operation op ON op.id=r.operation_id
        WHERE p.order_id=$id AND m.target_type='order_payment' AND r.movement_kind='reverse'
          AND r.target_type='business-reversal' AND r.target_id=$no AND op.action='order-funds-release' ORDER BY r.id`, { $id: order.id, $no: order.orderNo });
      if (!released.length) {
        if (scalar(db, "SELECT COUNT(*) FROM customer_fund_order_application a JOIN order_payment p ON p.id=a.payment_id WHERE p.order_id=$id", { $id: order.id }, 0)) fail("CUSTOMER_FUNDS_RESTORE_EVIDENCE", "订单存在资金核销，但缺少释放记录，不能按旧订单直接恢复。");
        return;
      }
      const operationId = released.at(-1).operationId;
      const links = released.filter(row => row.operationId === operationId);
      const savedLinks = new Map((order.fundsRelease?.links || []).map(link => [link.reversalId, link]));
      if (order.fundsRelease?.status !== "released" || order.fundsRelease.operationId !== operationId
          || order.fundsRelease.links?.length !== links.length || savedLinks.size !== links.length || links.some(link =>
            !["reversalId", "originalMovementId", "paymentId", "sourceId", "sourceKind", "amountMinor"].every(key => savedLinks.get(link.reversalId)?.[key] === link[key]))) {
        fail("CUSTOMER_FUNDS_RESTORE_EVIDENCE", "原订单释放资金的快照与关系流水不一致，不能恢复。");
      }
      if (meta("finance_link_enabled") !== "1" && links.some(row => row.sourceKind === "prepayment")) fail("CUSTOMER_FUNDS_LINK_REQUIRED", "请先开启资金联动，再恢复原收款分配。");
      transactionActor(db, helpers, payload, order.customerId, "orderManage");
      sourceTransaction(db, helpers, payload, order.customerId, "orderMoney", "order-funds-restore", `order-restore:${crypto.randomUUID()}`, api => {
        for (const link of links) {
          const evidence = rows(db, `SELECT r.* FROM customer_fund_movement r JOIN customer_fund_movement m ON m.id=r.reverses_id
            WHERE r.id=$id AND r.source_id=$source AND r.available_delta=$amount AND r.target_type='business-reversal' AND r.target_id=$order
            AND m.id=$original AND m.target_type='order_payment' AND m.target_id=$payment`, {
            $id: link.reversalId, $source: link.sourceId, $amount: link.amountMinor, $order: order.orderNo,
            $original: link.originalMovementId, $payment: String(link.paymentId) })[0];
          if (!evidence) fail("CUSTOMER_FUNDS_RESTORE_EVIDENCE", "原订单释放资金的证据不一致，不能恢复。");
          api.allocate(link.amountMinor, { sourceKind: link.sourceKind, sourceIds: [link.sourceId], targetType: "order_payment", targetId: String(link.paymentId) });
        }
        return { restored: true, orderNo: order.orderNo };
      });
      order.fundsRelease.status = "restored";
    }
  };
}

module.exports = { createReturnFundsLifecycle, createOrderFundsLifecycle, parseReturnReviewOrigin, returnCreditHeld, postReturnCreditRefund, consumeReturnCredit, consumePrepayment, recordLinkedOrderReceipts };
