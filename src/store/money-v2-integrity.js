const { checkedMinor, addMinorAmounts, moneyContext } = require("../shared/money");
const { isRawCalculationField } = require("../shared/money-contract");
const { parseRatio, ratio, decimalRatio, addRatio, scaleRatio, ratioEqual } = require("../shared/exact-ratio");
const fields = require("../shared/money-fields.json").sql;
const validation = require('./backup-validation-store');
const { parseReturnReviewOrigin } = require('./return-funds');

function invalid(message) { throw Object.assign(new Error(message), { code: "BACKUP_INTEGRITY_INVALID", status: 400 }); }
function money(value, label, { nonnegative = false, naira = false } = {}) {
  const amount = checkedMinor(value, label);
  if ((nonnegative && amount < 0) || (naira && amount % 100)) invalid(`${label} 的金额范围或整奈拉精度无效。`);
  return amount;
}
function exact(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return;
  parseRatio(typeof value === "string" ? JSON.parse(value) : value);
}
function validateV2NumericRow(table, record, columns) {
  if (table === "historical_repair" && record.source_amount_format_version !== undefined && ![0,1,2].includes(record.source_amount_format_version)) invalid("历史修复来源金额格式无效。");
  for (const column of columns) {
    const value = record[column.name];
    if (value === undefined || value === null) {
      if (value === null && column.notnull) invalid(`${table}.${column.name} 不能为空。`);
      continue;
    }
    if (isRawCalculationField(table, column.name)) {
      try { exact(value); } catch { invalid(`${table}.${column.name} 缺少有效的精确原始计算值。`); }
    } else if (/INT/i.test(column.type) || (fields[table] || []).includes(column.name)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) invalid(`${table}.${column.name} 必须是安全的最小单位整数。`);
    } else if (/REAL|FLOAT|DOUBLE|NUMERIC/i.test(column.type) && (typeof value !== "number" || !Number.isFinite(value))) {
      invalid(`${table}.${column.name} 不是有限数。`);
    }
    if (column.name === "amount_format_version" && value !== 2) invalid(`${table} 混入了旧金额格式。`);
  }
  if (record.payload_json) {
    let payload;
    try { payload = JSON.parse(record.payload_json); } catch { invalid(`${table} 的业务快照损坏。`); }
    for (const field of fields[table] || []) {
      const property = field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
      if (isRawCalculationField(table, field) || payload[property] === undefined || record[field] == null) continue;
      if (payload[property] !== record[field]) invalid(`${table}.${field} 与业务快照金额不一致。`);
    }
    for (const [field, property] of [["prepayment_deduction", "prepaymentDeduction"], ["return_receivable_reduction", "returnReceivableReduction"], ["receivable_reduction", "receivableReduction"],
      ["return_source_deduction", "returnSourceDeduction"], ["return_untracked_deduction", "returnUntrackedDeduction"]]) {
      if (record[field] !== undefined && record[field] !== (payload[property] || 0)) invalid(`${table}.${field} 与资金快照不一致。`);
    }
  }
}

function validateV2FundsTables(tables) {
  const map = entries => validation.accumulatorMap(tables, entries);
  const set = values => validation.accumulatorSet(tables, values);
  validateV2CurrencyProfiles(tables);
  validateV2ReturnTargets(tables);
  validateV2PaymentLedgers(tables);
  validateV2DocumentCurrencies(tables);
  const mergeRows=validation.rowIndex(tables,'customer_commission_merge');
  const links=map();
  for(const row of validation.orderedRows(tables,'customer_commission_merge'))if(row.status==='completed')links.set(row.source_customer_id,row.target_customer_id);
  const canonical=id=>{const seen=new Set();while(links.has(id)){if(seen.has(id) || seen.size>=32)invalid('客户资金合并关系存在循环或过长链条。');seen.add(id);id=links.get(id);}return id;};
  const sameOwner=(a,b)=>Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&a>0&&b>0&&canonical(a)===canonical(b);
  const mergeKeys=set();
  for(const transfer of tables.customer_fund_merge_transfer || []) {
    const merged=mergeRows.get(transfer.merge_id),key=`${transfer.merge_id}:${transfer.currency_code}`;
    moneyContext(transfer.currency_code);money(transfer.return_amount_minor,'合并退货余额',{nonnegative:true});money(transfer.prepayment_amount_minor,'合并预收余额',{nonnegative:true,naira:transfer.currency_code==='NGN'});
    let evidence;try{evidence=JSON.parse(merged?.payload_json || '{}').fundTransfers?.find(row=>row.currencyCode===transfer.currency_code);}catch{invalid('客户资金合并证据无效。');}
    if(!merged || merged.status!=='completed' || merged.source_customer_id!==transfer.source_customer_id || merged.target_customer_id!==transfer.target_customer_id
      || mergeKeys.has(key) || !evidence || evidence.returnBalance!==transfer.return_amount_minor || evidence.prepayment!==transfer.prepayment_amount_minor
      || (transfer.currency_code!=='NGN' && transfer.prepayment_amount_minor!==0))invalid('客户资金转移与原合并记录不一致。');
    mergeKeys.add(key);
  }
  // Check both directions: deleting transfer rows must not erase the original
  // merge's account history while leaving an otherwise valid signed backup.
  const firstFundsOperation=(tables.customer_fund_operation || []).reduce((first,row)=>first===null || row.created_at<first ? row.created_at:first,null);
  for (const merged of mergeRows.values()) {
    let evidence;
    try { evidence = JSON.parse(merged.payload_json || '{}').fundTransfers; }
    catch { invalid('客户资金合并证据无效。'); }
    if (evidence === undefined) {
      // Funds operations only exist in V2. A merge performed after one cannot
      // be downgraded to a legacy merge by stripping its JSON evidence.
      if (firstFundsOperation!==null && firstFundsOperation<=merged.occurred_at) invalid('客户资金合并转移证据缺失，不能将金额 V2 合并解释为旧合并。');
      continue;
    }
    if (!Array.isArray(evidence) || merged.status !== 'completed') invalid('客户资金合并证据无效。');
    const currencies = new Set();
    for (const entry of evidence) {
      if (!entry || currencies.has(entry.currencyCode) || !mergeKeys.has(`${merged.id}:${entry.currencyCode}`)) invalid('客户资金合并转移证据缺失或重复。');
      currencies.add(entry.currencyCode);
    }
  }
  const sources = validation.rowIndex(tables,'customer_fund_source');
  const operations = validation.rowIndex(tables,'customer_fund_operation');
  const transactions = validation.rowIndex(tables,'finance_transaction');
  const movements = validation.rowIndex(tables,'customer_fund_movement');
  const orders = validation.rowIndex(tables,'sales_order');
  const receipts = validation.rowIndex(tables,'customer_receipt');
  const returns = validation.rowIndex(tables,'return_order','return_no');
  const refunds = validation.rowIndex(tables,'customer_refund');
  const openings = validation.rowIndex(tables,'customer_fund_opening');
  const offsets=validation.rowIndex(tables,'customer_fund_recovery_offset');
  const corrections=validation.rowIndex(tables,'customer_fund_correction');
  for(const table of ['customer_fund_operation','customer_receipt','customer_refund','customer_fund_recovery_offset','customer_fund_correction'])for(const row of tables[table] || []) {
    if(!Number.isSafeInteger(row.original_customer_id) || row.original_customer_id<=0 || canonical(row.original_customer_id)!==row.customer_id)invalid('客户资金原始身份与当前合并归属不一致。');
    if (table !== 'customer_fund_operation' && operations.get(row.operation_id || row.id)?.original_customer_id !== row.original_customer_id) invalid('客户资金原始身份与原操作凭证不一致。');
  }
  const correctedSources=map();
  const offsetByRefund=validation.rowIndex(tables,'customer_fund_recovery_offset','refund_id',{filter:row=>Boolean(row.refund_id),where:"refund_id IS NOT NULL AND refund_id<>''"});
  const offsetUses=map(),offsetRefunded=map();
  const payments = validation.rowIndex(tables,'order_payment');
  const paymentLines = validation.groupRows(tables, 'order_payment_item_allocation', 'payment_id', {stringKeys:false});
  const applications = map(), usedByPayment = map(), returnedByPayment = map(), reversedByMovement = map(), releasesByOrder = map();
  const usedReturnByPayment = map(), returnedCreditByPayment = map(), retiredSources = map(), returnSourceClaims = map();
  const reviewCreations = set(), latestReviewSources = map();
  for (const operation of operations.values()) {
    if (operation.action !== 'return-funding') continue;
    let result;
    try { result = JSON.parse(operation.result_json); } catch { invalid('退货资金操作缺少成功记录。'); }
    const seen = new Set();
    for (const link of Array.isArray(result?.links) ? result.links : []) {
      if (link?.reviewRequired !== true) continue;
      const source = sources.get(link.sourceId);
      const origin = source?.origin_type === 'return_history_review' && parseReturnReviewOrigin(source.origin_id, source.operation_id);
      if (!origin || operation.status !== 'posted' || operation.customer_id !== source.customer_id || result.operationId !== operation.id
          || result.returnNo !== origin.returnNo || typeof operation.request_key !== 'string' || !operation.request_key.startsWith(`return:${origin.returnNo}:`)
          || link.paymentId !== origin.paymentId || link.amountMinor !== source.amount_minor || seen.has(source.id)
          || link.originalMovementId != null || link.transferMovementId != null) invalid('待核对来源与幂等资金操作的成功记录不一致。');
      seen.add(source.id);
      if (source.operation_id === operation.id) reviewCreations.add(source.id);
    }
  }
  for (const returned of returns.values()) {
    const record = JSON.parse(returned.payload_json);
    for (const link of record.fundsSettlement?.links || []) {
      if (returnSourceClaims.has(link.sourceId)) invalid("多个退货明细重复声明同一资金来源。");
      returnSourceClaims.set(link.sourceId, { returned: { id: returned.id, customer_id: returned.customer_id }, link });
    }
  }
  const totals = map(), created = map(), holds = map(), refunded = map(), receiptSources = map(), paymentCoverageClaims = map();
  for (const movement of validation.orderedRows(tables,'customer_fund_movement')) {
    const source = sources.get(movement.source_id), operation = operations.get(movement.operation_id);
    if (!source || !operation || operation.customer_id !== source.customer_id || operation.status !== "posted") invalid("客户资金流水的来源或成功事务不一致。");
    const delta = movement.available_delta, reservedDelta = movement.reserved_delta;
    const signs = { create: delta > 0 && reservedDelta === 0, use: delta < 0 && reservedDelta === 0,
      reverse: delta > 0 && reservedDelta === 0, reserve: delta < 0 && reservedDelta === -delta,
      release: delta > 0 && reservedDelta === -delta, refund: delta === 0 && reservedDelta < 0 };
    if (signs[movement.movement_kind] !== true) invalid("客户资金流水方向不符合其动作类型。");
    if (movement.movement_kind === "reverse") {
      const original = movements.get(movement.reverses_id);
      if (!original || original.id >= movement.id || !['use','refund'].includes(original.movement_kind) || original.source_id !== source.id) invalid("客户资金反向流水缺少原使用记录。");
      const reversed = addMinorAmounts([reversedByMovement.get(original.id) || 0, delta]);
      if (reversed > -(original.movement_kind==='refund'?original.reserved_delta:original.available_delta)) invalid("原客户资金使用被超额撤销。");
      reversedByMovement.set(original.id, reversed);
      if(original.movement_kind==='refund') {
        const correction=corrections.get(movement.target_id);
        if(movement.target_type!=='refund_correction' || correction?.kind!=='refund' || correction.id!==operation.id
          || correction.customer_id!==source.customer_id || correction.refund_id!==original.target_id)invalid('退款更正缺少原退款来源和当前更正凭证。');
        correctedSources.set(correction.id,addMinorAmounts([correctedSources.get(correction.id)||0,delta]));
      }
      if (original.target_type === "order_payment" && source.source_kind === "prepayment") {
        const paymentId = Number(original.target_id);
        usedByPayment.set(paymentId, addMinorAmounts([usedByPayment.get(paymentId) || 0, -delta]));
      }
      if (original.target_type === "order_payment" && source.source_kind === "return_credit") {
        const paymentId = Number(original.target_id);
        usedReturnByPayment.set(paymentId, addMinorAmounts([usedReturnByPayment.get(paymentId) || 0, -delta]));
      }
      if (original.target_type === "return_correction") retiredSources.set(source.id, addMinorAmounts([retiredSources.get(source.id) || 0, -delta]));
      if (original.target_type === "order_payment" && operation.action === "order-funds-release") {
        const payment = payments.get(Number(original.target_id));
        const order = orders.get(payment?.order_id);
        if (!order || movement.target_id !== order.order_no || movement.target_type !== "business-reversal") invalid("订单资金释放没有对应原付款。");
        let release = releasesByOrder.get(order.id);
        if (!release || release.operationId !== operation.id) {
          release = { operationId: operation.id, links: [] }; releasesByOrder.set(order.id, release);
        }
        release.links.push({ originalMovementId: original.id, paymentId: payment.id, sourceId: source.id, sourceKind: source.source_kind,
          amountMinor: delta, reversalId: movement.id });
        releasesByOrder.set(order.id, release);
      }
    } else if (movement.reverses_id != null) invalid("非反向资金流水不能指定撤销对象。");
    if (movement.movement_kind === "use" && movement.target_type === "order_payment" && source.source_kind === "prepayment") {
      const payment = payments.get(Number(movement.target_id));
      if (!payment || !sameOwner(payment.customer_id,source.customer_id)) invalid("客户资金使用与付款身份不一致。");
      usedByPayment.set(payment.id, addMinorAmounts([usedByPayment.get(payment.id) || 0, -delta]));
    }
    if (movement.movement_kind === "use" && movement.target_type === "order_payment" && source.source_kind === "return_credit") {
      const payment = payments.get(Number(movement.target_id));
      if (!payment || !sameOwner(payment.customer_id,source.customer_id)) invalid("退货余额使用与付款身份不一致。");
      usedReturnByPayment.set(payment.id, addMinorAmounts([usedReturnByPayment.get(payment.id) || 0, -delta]));
    }
    if (movement.movement_kind === "use" && movement.target_type === "return_correction") {
      if (source.origin_type === 'return_history_review') {
        const origin = parseReturnReviewOrigin(source.origin_id, source.operation_id);
        let result;
        try { result = JSON.parse(operation.result_json); } catch { invalid('待核对来源缺少原退货的冲销凭证。'); }
        if (!origin || movement.target_id !== origin.returnNo || operation.action !== 'return-funding-correction'
            || result?.operationId !== operation.id || result.returnNo !== origin.returnNo || result.reversal !== true
            || -delta !== source.amount_minor) invalid('待核对来源缺少原退货的等额冲销凭证。');
      }
      retiredSources.set(source.id, addMinorAmounts([retiredSources.get(source.id) || 0, -delta]));
    }
    if(movement.target_type==='receipt_correction') {
      const correction=corrections.get(movement.target_id);
      if(movement.movement_kind!=='use' || correction?.kind!=='receipt' || correction.id!==operation.id || correction.customer_id!==source.customer_id
        || source.origin_type!=='receipt' || source.origin_id!==correction.receipt_id)invalid('收款更正与原资金来源不一致。');
      correctedSources.set(correction.id,addMinorAmounts([correctedSources.get(correction.id)||0,-delta]));
    }
    const current = totals.get(source.id) || [0, 0];
    current[0] = addMinorAmounts([current[0], money(movement.available_delta, "来源可用变动", { naira: true })]);
    current[1] = addMinorAmounts([current[1], money(movement.reserved_delta, "来源预占变动", { naira: true })]);
    if (current.some(value => value < 0)) invalid("客户资金历史出现负可用余额或负预占余额。");
    totals.set(source.id, current);
    if (movement.movement_kind === "create") {
      if (created.has(source.id) || movement.available_delta !== source.amount_minor || movement.reserved_delta !== 0) invalid("客户资金来源被重复建立或金额不一致。");
      if (source.origin_type === 'return_history_review') {
        const origin = parseReturnReviewOrigin(source.origin_id, source.operation_id);
        if (!origin || !reviewCreations.has(source.id)) invalid('待核对来源缺少对应的幂等创建凭证。');
        const base = `${origin.returnNo}:${origin.paymentId}:${origin.kind}`, previous = latestReviewSources.get(base);
        if (previous ? source.origin_id === base || retiredSources.get(previous.id) !== previous.amount : source.origin_id !== base) {
          invalid('待核对来源的首次建立或冲销重建顺序不一致。');
        }
        latestReviewSources.set(base, {id:source.id, amount:source.amount_minor});
      }
      created.set(source.id, movement);
    }
    if(movement.target_type==='commission_recovery') {
      const offset=offsets.get(movement.target_id);
      if(!offset || offset.refund_id || offset.id!==operation.id || offset.customer_id!==source.customer_id || offset.source_kind!==source.source_kind || movement.movement_kind!=='use')invalid('追偿抵消缺少对应的客户资金来源。');
      offsetUses.set(offset.id,addMinorAmounts([offsetUses.get(offset.id)||0,-delta]));
    }
    if (["refund","refund_recovery"].includes(movement.target_type)) {
      const refund = refunds.get(movement.target_id);
      if (!refund || source.customer_id !== refund.customer_id || source.source_kind !== refund.source_kind || (movement.target_type==='refund' && source.refundable !== 1)) invalid("退款分配超出客户、来源类别或可退款权益。");
      holds.set(movement.target_id, addMinorAmounts([holds.get(movement.target_id) || 0, movement.reserved_delta]));
      if (movement.movement_kind === "refund") {
        const amounts=movement.target_type==='refund_recovery'?offsetRefunded:refunded;
        amounts.set(movement.target_id,addMinorAmounts([amounts.get(movement.target_id)||0,-movement.reserved_delta]));
      }
    }
  }
  for (const source of sources.values()) {
    if(canonical(source.original_customer_id)!==source.customer_id)invalid('客户资金来源所有权与合并历史不一致。');
    if (operations.get(source.operation_id)?.original_customer_id !== source.original_customer_id) invalid('客户资金来源原始身份与原操作凭证不一致。');
    if (!["receipt", "return_reclassification", "return_history_review", "opening"].includes(source.origin_type)) invalid("客户资金来源缺少受支持的原始业务凭证。");
    if (source.origin_type === "receipt") {
      if (receiptSources.has(source.origin_id)) invalid("客户到账被重复建立资金来源。");
      receiptSources.set(source.origin_id, source);
    }
    if (source.currency_code !== "NGN" || source.amount_format_version !== 2 || ![0, 1].includes(source.refundable)) invalid("客户资金来源币种或退款属性无效。");
    const amount = money(source.amount_minor, "客户资金原始金额", { nonnegative: true, naira: true });
    const available = money(source.available_minor, "客户资金余额", { nonnegative: true, naira: true });
    const reserved = money(source.reserved_minor, "客户资金预占", { nonnegative: true, naira: true });
    if (source.source_kind === "return_credit" && source.origin_type!=='opening') {
      const claim = returnSourceClaims.get(source.id);
      if ((!claim || claim.link.amountMinor !== amount || !sameOwner(claim.returned.customer_id,source.customer_id))
          && !(available === 0 && reserved === 0 && retiredSources.get(source.id) === amount)) invalid("退货资金来源未被真实退货的等额分配唯一覆盖。");
    }
    if (!amount || !created.has(source.id) || addMinorAmounts([available, reserved]) > amount
        || totals.get(source.id)?.[0] !== available || totals.get(source.id)?.[1] !== reserved) invalid("客户资金来源余额与流水不守恒。");
    const creation = created.get(source.id);
    if (creation.operation_id !== source.operation_id || creation.target_type !== source.origin_type || creation.target_id !== source.origin_id) invalid("客户资金来源与建立凭证不一致。");
    if(source.origin_type==='opening') {
      const opening=openings.get(source.origin_id);
      if(!opening || opening.source_id!==source.id || opening.id!==source.operation_id || opening.customer_id!==source.customer_id
        || opening.source_kind!==source.source_kind || opening.amount_minor!==amount || opening.refundable!==source.refundable
        || opening.occurred_at!==source.occurred_at || !opening.evidence?.trim() || !/^[a-f0-9]{64}$/.test(opening.evidence_fingerprint)
        || !/^[a-f0-9]{64}$/.test(opening.backup_hash))invalid('客户资金期初缺少一致的核对、来源或备份证据。');
      let proposal,result;
      try {proposal=JSON.parse(opening.proposal_json);result=JSON.parse(operations.get(source.operation_id)?.result_json);}catch{invalid('客户资金期初核对方案或成功记录缺失。');}
      if(require('./business-backup').checksum(proposal)!==opening.evidence_fingerprint || proposal.amountMinor!==amount
        || proposal.customerId!==source.original_customer_id || proposal.sourceKind!==source.source_kind || proposal.refundable!==Boolean(source.refundable)
        || proposal.occurredAt!==source.occurred_at || proposal.evidence!==opening.evidence || !Number.isSafeInteger(proposal.revision)
        || result.openingAmountMinor!==amount || result.openingId!==opening.id || result.sourceId!==source.id
        || result.evidenceFingerprint!==opening.evidence_fingerprint || result.bankChanged!==false
        || operations.get(source.operation_id)?.action!=='desktop-customer-funds-opening')invalid('客户资金期初金额与已确认方案或成功记录不一致。');
    }
    if (source.origin_type === "receipt") {
      const receipt = receipts.get(source.origin_id);
      if (!receipt || source.source_kind !== "prepayment" || source.refundable !== 1 || source.amount_minor !== receipt.amount_minor
          || source.customer_id !== receipt.customer_id || source.original_customer_id!==receipt.original_customer_id || source.operation_id !== receipt.operation_id) invalid("预收来源没有对应的真实到账凭证。");
    }
    if (source.origin_type === "return_reclassification") {
      const transfer = movements.get(Number(source.origin_id)), parent = sources.get(transfer?.source_id);
      if (!transfer || transfer.movement_kind !== "use" || transfer.target_type !== "return_reclassification" || -transfer.available_delta !== amount
          || !parent || parent.customer_id !== source.customer_id || parent.refundable !== source.refundable || source.source_kind !== "return_credit"
          || !returns.has(transfer.target_id)) invalid("退货资金来源没有等额的原付款转入，或改变了可退款属性。");
    } else if (source.origin_type === "return_history_review") {
      const reference = parseReturnReviewOrigin(source.origin_id, source.operation_id);
      const returned = returns.get(reference.returnNo), payment = payments.get(reference.paymentId);
      const column = {cash:'cash_amount', prepayment:'prepayment_deduction', return_credit:'return_deduction'}[reference.kind];
      const claim = returnSourceClaims.get(source.id), retired = available === 0 && reserved === 0 && retiredSources.get(source.id) === amount;
      if (source.refundable !== 0 || source.source_kind !== 'return_credit' || !returned || !payment || payment[column] < amount
          || !sameOwner(returned.customer_id,source.customer_id) || !sameOwner(payment.customer_id,source.customer_id) || payment.order_no !== returned.source_order_no
          || (claim && (claim.returned.id !== returned.id || claim.link.paymentId !== reference.paymentId || claim.link.amountMinor !== amount
              || claim.link.reviewRequired !== true || claim.link.originalMovementId != null || claim.link.transferMovementId != null))
          || (claim && !returned.deleted_at ? retired : !retired)) invalid('待核对来源与退货认领、付款或冲销状态不一致，或被改为可退款权益。');
    }
  }
  for (const row of tables.return_order || []) {
    const record = JSON.parse(row.payload_json);
    if (!row.deleted_at && record.salesCommissionSettlement) {
      const coverage = record.fundsSettlementVersion === 1
        ? [...(record.fundsSettlement?.allocations || []), ...(record.fundsSettlement?.automaticAllocations || []).map(entry => ({ ...entry, kind: 'automatic' }))]
        : (record.paymentCoverage || []).map(entry => ({ ...entry, amountMinor: entry.amount }));
      let base = 0, raw = ratio(0n);
      for (const entry of coverage.filter(entry => entry.kind !== 'return_credit')) {
        const payment = payments.get(entry.paymentId);
        if (!payment || payment.order_no !== row.source_order_no || payment.money_currency_code !== row.money_currency_code) invalid('退货销售提成缺少原付款依据。');
        const amount = money(entry.amountMinor, '退货销售提成基数', { nonnegative: true });
        base = addMinorAmounts([base, amount]);
        raw = addRatio(raw, scaleRatio(decimalRatio(String(payment.sales_commission_rate), { exponent: true }), BigInt(amount)));
      }
      if (record.salesCommissionSettlement.baseAmount !== base || !ratioEqual(parseRatio(record.salesCommissionSettlement.raw), raw)) invalid('退货销售提成与原付款权益和费率不一致。');
    }
    if (record.returnSettlementVersion === 1 && !row.deleted_at && row.source_order_no && record.fundsSettlementVersion !== 1) {
      const coverage=record.paymentCoverage;
      if(!Array.isArray(coverage))invalid('未联动退货缺少原付款来源快照。');
      let covered=0,automaticCoverage=0;
      for(const entry of coverage) {
        const payment=payments.get(entry.paymentId);
        const column={cash:'cash_amount',prepayment:'prepayment_deduction',return_credit:'return_deduction',commission:'commission_balance_deduction',automatic:'commission_auto_deduction'}[entry.kind];
        if(!column || !payment || !row.money_currency_code || payment.money_currency_code!==row.money_currency_code || payment.order_no!==row.source_order_no || !sameOwner(payment.customer_id,row.customer_id)
            || (entry.sourceOrderLineId && !(paymentLines.get(payment.id)||[]).some(allocation=>allocation.order_line_id===entry.sourceOrderLineId))) invalid('未联动退货的付款来源与客户、币种、原单或商品行不一致。');
        const amount=money(entry.amount,'退货原付款来源',{nonnegative:true,naira:payment.money_currency_code==='NGN'});
        const claimKey=`${payment.id}:${entry.kind}`;
        const claimed=addMinorAmounts([paymentCoverageClaims.get(claimKey)||0,amount]);
        if(claimed>payment[column])invalid('未联动退货累计退还超过原付款来源金额。');
        paymentCoverageClaims.set(claimKey,claimed);covered=addMinorAmounts([covered,amount]);
        if(entry.kind==='automatic')automaticCoverage=addMinorAmounts([automaticCoverage,amount]);
      }
      const returnedPrincipal=addMinorAmounts([record.grossReturnAmount,-record.receivableReduction]);
      const expectedBalanceCoverage=addMinorAmounts([record.returnAccountCreditAmount,record.offlineRefundAmount||0,record.commissionBalanceRestored||0]);
      if(covered!==returnedPrincipal || automaticCoverage!==(record.commissionBenefitRetained||0)
          || addMinorAmounts([covered,-automaticCoverage])!==expectedBalanceCoverage) {
        invalid('未联动退货付款来源与商品金额、应收冲减、佣金权益及客户余额不守恒。');
      }
    }
    if (record.returnSettlementVersion === 1 && !row.deleted_at) {
      const amounts = [record.receivableReduction,record.commissionBenefitRetained ?? 0,record.commissionBalanceRestored ?? 0,record.returnAccountCreditAmount,record.offlineRefundAmount];
      for (const amount of amounts) money(amount,'退货结算金额',{nonnegative:true});
      if (amounts[0] !== row.receivable_reduction || addMinorAmounts(amounts) !== record.grossReturnAmount
          || addMinorAmounts(amounts.slice(3)) !== row.deduction_amount
          || (!row.source_order_no && (amounts[0] || amounts[1] || amounts[2] || amounts[4]))) invalid('退货结算分项与退货商品总额或原单关系不一致。');
    }
    if (record.fundsSettlementVersion !== 1 || row.deleted_at) continue;
    const allocations = record.fundsSettlement?.allocations || [], links = record.fundsSettlement?.links || [];
    const linkedCoverage = new Map();
    const allocated = addMinorAmounts(allocations.map(entry => money(entry.amountMinor, "退货付款来源", { nonnegative: true, naira: true })));
    const wallet = money(record.fundsSettlement.commissionBalanceRestored || 0, "退回佣金余额", { nonnegative: true });
    if (allocated !== addMinorAmounts([row.deduction_amount, wallet])
        || record.grossReturnAmount !== addMinorAmounts([row.receivable_reduction, row.deduction_amount, wallet, record.commissionBenefitRetained || 0])) invalid("退货应收冲减、余额和原付款来源不守恒。");
    if (addMinorAmounts(links.map(link => link.amountMinor)) !== row.deduction_amount) invalid("退货余额缺少等额的资金来源明细。");
    for (const allocation of allocations) {
      const payment = payments.get(allocation.paymentId);
      const sourceColumn = { cash: 'cash_amount', prepayment: 'prepayment_deduction', return_credit: 'return_deduction', commission: 'commission_balance_deduction' }[allocation.kind];
      if (!sourceColumn || !payment || !sameOwner(payment.customer_id,row.customer_id) || payment.order_no !== row.source_order_no
        || payment.money_currency_code !== row.money_currency_code) invalid("退货付款来源不属于原订单、客户或币种。");
      const claimKey = `${payment.id}:${allocation.kind}`;
      const claimed = addMinorAmounts([paymentCoverageClaims.get(claimKey) || 0, allocation.amountMinor]);
      if (claimed > payment[sourceColumn]) invalid('退货累计退还超过原付款对应类别的金额。');
      paymentCoverageClaims.set(claimKey, claimed);
      const key = `${payment.id}:${allocation.kind}`;
      linkedCoverage.set(key, addMinorAmounts([linkedCoverage.get(key) || 0, allocation.amountMinor]));
      if (["cash", "prepayment"].includes(allocation.kind)) returnedByPayment.set(payment.id, addMinorAmounts([returnedByPayment.get(payment.id) || 0, allocation.amountMinor]));
    }
    if (addMinorAmounts(allocations.filter(entry => entry.kind === 'commission').map(entry => entry.amountMinor)) !== wallet) invalid('退回佣金余额与原付款佣金来源不一致。');
    let automatic = 0;
    for (const allocation of record.fundsSettlement.automaticAllocations || []) {
      const payment = payments.get(allocation.paymentId);
      const value = money(allocation.amountMinor, '退货即时佣金来源', { nonnegative: true });
      if (!payment || payment.order_no !== row.source_order_no || payment.money_currency_code !== row.money_currency_code
          || !sameOwner(payment.customer_id, row.customer_id)) invalid('退货即时佣金不属于原订单、客户或币种。');
      const key = `${payment.id}:automatic`;
      const claimed = addMinorAmounts([paymentCoverageClaims.get(key) || 0, value]);
      if (claimed > payment.commission_auto_deduction) invalid('退货即时佣金累计超过原付款已发生权益。');
      paymentCoverageClaims.set(key, claimed);
      automatic = addMinorAmounts([automatic, value]);
    }
    if (automatic !== (record.commissionBenefitRetained || 0)) invalid('退货即时佣金分配与原权益回收不一致。');
    for (const link of links) {
      const source = sources.get(link.sourceId);
      if (!source || !sameOwner(source.customer_id,row.customer_id) || source.amount_minor !== link.amountMinor) invalid("退货明细与来源金额不一致。");
      let kind;
      if (link.reviewRequired === true) {
        const origin = source.origin_type === 'return_history_review' && parseReturnReviewOrigin(source.origin_id, source.operation_id);
        if (!origin) invalid('待核对退货来源缺少原付款类别证据。');
        kind = origin.kind;
      }
      if (link.originalMovementId) {
        const original = movements.get(link.originalMovementId), originalSource = sources.get(original?.source_id);
        const transfer = movements.get(link.transferMovementId);
        if (!original || original.movement_kind !== 'use' || original.target_type !== "order_payment" || Number(original.target_id) !== link.paymentId
          || !sameOwner(originalSource?.customer_id,row.customer_id) || source.origin_type !== 'return_reclassification'
          || Number(source.origin_id) !== transfer?.id || transfer.source_id !== original.source_id || transfer.target_id !== row.return_no) invalid("退货来源没有对应的原付款分配。");
        kind = originalSource.source_kind === 'return_credit' ? 'return_credit'
          : originalSource.origin_type === 'receipt' && (tables.customer_fund_order_application || []).some(application => application.operation_id === originalSource.operation_id && application.payment_id === link.paymentId) ? 'cash' : 'prepayment';
        if (originalSource.source_kind === "return_credit") returnedCreditByPayment.set(link.paymentId, addMinorAmounts([returnedCreditByPayment.get(link.paymentId) || 0, link.amountMinor]));
      }
      const key = `${link.paymentId}:${kind}`, available = linkedCoverage.get(key) || 0;
      if (!kind || link.amountMinor > available) invalid('退货资金流水与原付款对应来源类别不一致。');
      linkedCoverage.set(key, available - link.amountMinor);
    }
    if ([...linkedCoverage].some(([key, remaining]) => !key.endsWith(':commission') && remaining !== 0)) invalid('退货付款分配缺少同类别的实际资金来源。');
  }
  for (const application of tables.customer_fund_order_application || []) {
    const payment = payments.get(application.payment_id), operation = operations.get(application.operation_id);
    if (!payment || !sameOwner(payment.customer_id,application.customer_id) || operation?.customer_id !== application.customer_id) invalid("客户资金核销的身份引用不一致。");
    applications.set(payment.id, addMinorAmounts([applications.get(payment.id) || 0, application.amount_minor]));
  }
  for (const [paymentId, applied] of applications) {
    const payment = payments.get(paymentId), order = orders.get(payment.order_id);
    if (applied !== addMinorAmounts([payment.cash_amount, payment.prepayment_deduction || 0])) invalid("客户资金核销与原付款的现金、预收组成不一致。");
    const expected = order?.deleted_at ? 0 : addMinorAmounts([applied, -(returnedByPayment.get(paymentId) || 0)]);
    if (expected < 0 || (usedByPayment.get(paymentId) || 0) !== expected) invalid("订单付款与客户资金来源净分配不守恒。");
  }
  for (const order of orders.values()) {
    const release = releasesByOrder.get(order.id), record = JSON.parse(order.payload_json);
    if (!order.deleted_at || !release) continue;
    const savedLinks = new Map((record.fundsRelease?.links || []).map(link => [link.reversalId, link]));
    if (record.fundsRelease?.status !== "released" || record.fundsRelease.operationId !== release.operationId
        || record.fundsRelease.links?.length !== release.links.length || savedLinks.size !== release.links.length || release.links.some(link =>
          !Object.keys(link).every(key => link[key] === savedLinks.get(link.reversalId)?.[key]))) invalid("已删除订单的资金释放快照与原流水不一致。");
  }
  for (const [paymentId, used] of usedByPayment) if (used && !applications.has(paymentId)) invalid("订单使用客户资金但缺少对应核销记录。");
  for (const payment of payments.values()) {
    const record = JSON.parse(payment.payload_json), used = usedReturnByPayment.get(payment.id) || 0;
    if (record.returnFundingVersion !== 1) {
      if (used) invalid("退货余额抵扣缺少来源分配快照。");
      continue;
    }
    if (addMinorAmounts([payment.return_source_deduction, payment.return_untracked_deduction]) !== payment.return_deduction) invalid("退货余额抵扣与已跟踪、历史来源组成不一致。");
    if (record.reversal || record.restoration) continue;
    const order = orders.get(payment.order_id);
    const expected = order?.deleted_at ? 0 : addMinorAmounts([payment.return_source_deduction, -(returnedCreditByPayment.get(payment.id) || 0)]);
    if (expected < 0 || used !== expected) invalid("订单退货余额抵扣与来源净分配不守恒。");
  }
  const receiptTransactions = set();
  for (const receipt of tables.customer_receipt || []) {
    const transaction = transactions.get(receipt.finance_transaction_id), operation = operations.get(receipt.operation_id);
    if (!transaction || transaction.transaction_type !== "income" || transaction.currency !== "NGN" || transaction.amount !== receipt.amount_minor
        || !operation || operation.customer_id !== receipt.customer_id || operation.status !== "posted"
        || receiptTransactions.has(transaction.id)) invalid("客户到账单与银行收入重复或不一致。");
    receiptTransactions.add(transaction.id);
    const origin = receiptSources.get(receipt.id);
    if (!origin || origin.amount_minor !== receipt.amount_minor || origin.customer_id !== receipt.customer_id) invalid("客户到账单缺少唯一且等额的资金来源。");
  }
  const reservations = validation.rowIndex(tables,'customer_fund_reservation');
  const refundTransactions = set();
  for (const refund of tables.customer_refund || []) {
    const reservation = reservations.get(refund.id), held = holds.get(refund.id) || 0;
    const offset=money(refund.recovery_offset_minor || 0,'退款中的追偿抵消',{nonnegative:true,naira:true}),reservedAmount=addMinorAmounts([refund.amount_minor,offset]);
    if (reservation && (reservation.customer_id !== refund.customer_id || reservation.amount_minor !== reservedAmount
        || operations.get(reservation.operation_id)?.customer_id !== refund.customer_id)) invalid("退款单与来源预占的身份或金额不一致。");
    if (refund.status === "reserved" && (!reservation || reservation.status !== "reserved" || held !== reservedAmount)) invalid("待退款金额与来源预占不一致。");
    if (refund.status !== "reserved" && held !== 0) invalid("已处理退款仍有来源预占。");
    if (refund.status === "paid") {
      const transaction = transactions.get(refund.finance_transaction_id);
      if (!reservation || reservation.status !== "consumed" || refunded.get(refund.id) !== refund.amount_minor || !transaction
          || transaction.transaction_type !== "expense" || transaction.currency !== "NGN" || transaction.amount !== refund.amount_minor
          || transaction.source_type !== "customer_refund" || transaction.source_id !== refund.id
          || refundTransactions.has(transaction.id)) invalid("已支付退款与来源或银行支出不一致。");
      refundTransactions.add(transaction.id);
      if ((offsetRefunded.get(refund.id)||0)!==offset || (offsetByRefund.get(refund.id)?.amount_minor||0)!==offset)invalid('退款追偿抵消与预占或抵消记录不一致。');
    } else if(offsetByRefund.has(refund.id))invalid('未支付退款不能提前抵消追偿。');
  }
  const ledger=validation.rowIndex(tables,'customer_commission_ledger');
  const offsetLedgerIds=set();
  for(const offset of offsets.values()) {
    const entry=ledger.get(offset.commission_ledger_id),operation=operations.get(offset.id);
    const amount=money(offset.amount_minor,'客户追偿抵消',{nonnegative:true,naira:true}),refund=refunds.get(offset.refund_id);
    const expectedAction=offset.refund_id?'desktop-customer-funds-refund-pay':'desktop-customer-funds-offset-recovery';
    if(!amount || !['prepayment','return_credit'].includes(offset.source_kind) || !offset.reason?.trim()
      || (offset.refund_id && (!refund || refund.status!=='paid' || refund.customer_id!==offset.customer_id || refund.source_kind!==offset.source_kind || refund.recovery_offset_minor!==amount))
      || !entry || entry.currency_code!=='NGN' || entry.customer_id!==offset.original_customer_id || entry.recovery_delta!==-amount
      || entry.earned_amount!==0 || entry.balance_delta!==0 || entry.source_type!=='customer_fund_offset' || entry.source_id!==offset.id
      || entry.event_type!=='recovery_offset' || entry.status!=='posted' || offsetLedgerIds.has(entry.id)
      || !operation || operation.status!=='posted' || operation.action!==expectedAction || operation.customer_id!==offset.customer_id
      || (!offset.refund_id && offsetUses.get(offset.id)!==amount))invalid('客户资金抵消与佣金追偿账本不守恒。');
    let result;try{result=JSON.parse(operation.result_json);}catch{invalid('客户追偿抵消缺少成功记录。');}
    if(result.recoveryOffsetMinor!==amount || (offset.refund_id && (result.refundId!==refund.id || result.status!=='paid'))
      || (!offset.refund_id && result.bankChanged!==false))invalid('客户追偿抵消与成功记录不一致。');
    offsetLedgerIds.add(entry.id);
  }
  for (const entry of ledger.values()) if(entry.source_type==='customer_fund_offset' && !offsetLedgerIds.has(entry.id))invalid('佣金追偿抵消缺少客户资金来源。');
  const offsetCustomers=set(),recoveryBalances=map();
  for(const row of offsets.values())offsetCustomers.add(row.customer_id);
  for(const row of corrections.values())if(row.recovery_offset_minor)offsetCustomers.add(row.customer_id);
  const affectedOwners=set();for(const id of offsetCustomers)affectedOwners.add(canonical(id));
  for(const entry of ledger.values())if(affectedOwners.has(canonical(entry.customer_id)))offsetCustomers.add(entry.customer_id);
  for(const entry of validation.orderedRows(tables,'customer_commission_ledger')) {
    if(!offsetCustomers.has(entry.customer_id) || entry.currency_code!=='NGN' || !['posted','settled'].includes(entry.status))continue;
    const next=addMinorAmounts([recoveryBalances.get(entry.customer_id)||0,entry.recovery_delta]);
    if(next<0)invalid('追偿抵消超过已存在的债权，追偿历史余额不能为负。');
    recoveryBalances.set(entry.customer_id,next);
  }
  for(const customerId of offsetCustomers) {
    const account=validation.lookupRow(tables,'customer_commission_account',['customer_id','currency_code'],[customerId,'NGN']);
    if(!account || account.recovery_balance!==(recoveryBalances.get(customerId)||0))invalid('追偿抵消后的账户与追偿历史账本不一致。');
  }
  for (const opening of openings.values()) if(sources.get(opening.source_id)?.origin_id!==opening.id)invalid('客户资金期初缺少对应来源。');
  const correctedDocuments=set(),correctionTransactions=set(),correctionLedgers=set();
  for(const correction of corrections.values()) {
    const cash=money(correction.amount_minor,'更正金额',{nonnegative:true,naira:true}),recovery=money(correction.recovery_offset_minor,'更正追偿',{nonnegative:true,naira:true});
    const isReceipt=correction.kind==='receipt',original=isReceipt?receipts.get(correction.receipt_id):refunds.get(correction.refund_id);
    const documentKey=`${correction.kind}:${original?.id}`,operation=operations.get(correction.id),transaction=transactions.get(correction.finance_transaction_id);
    const originalTransaction=transactions.get(original?.finance_transaction_id);
    if(!['receipt','refund'].includes(correction.kind) || !cash || !original || original.customer_id!==correction.customer_id || original.amount_minor!==cash
      || (!isReceipt && (original.status!=='paid' || original.recovery_offset_minor!==recovery)) || (isReceipt && recovery)
      || correctedDocuments.has(documentKey) || !correction.reason?.trim() || operation?.status!=='posted' || operation.customer_id!==correction.customer_id
      || operation.action!==`desktop-customer-funds-${correction.kind}-reverse` || correctedSources.get(correction.id)!==addMinorAmounts([cash,recovery])
      || !transaction || !originalTransaction || transaction.transaction_type!=='reversal' || transaction.status!=='posted' || transaction.currency!=='NGN'
      || transaction.amount!==(isReceipt?-cash:cash) || transaction.account_id!==originalTransaction.account_id || transaction.reversal_of_id!==originalTransaction.id
      || transaction.source_type!=='customer_funds_correction' || transaction.source_id!==correction.id || correctionTransactions.has(transaction.id))invalid('客户资金更正与原单、来源或银行反向记录不守恒。');
    let result;try{result=JSON.parse(operation.result_json);}catch{invalid('客户资金更正缺少成功记录。');}
    if(result.correctionId!==correction.id || result.amountMinor!==cash || result.recoveryOffsetMinor!==recovery || result.financeTransactionId!==transaction.id)invalid('客户资金更正与成功记录不一致。');
    if(recovery) {
      const entry=ledger.get(correction.commission_ledger_id);
      if(!entry || entry.status!=='posted' || entry.customer_id!==correction.original_customer_id || entry.currency_code!=='NGN' || entry.recovery_delta!==recovery || entry.balance_delta!==0
        || entry.earned_amount!==0 || entry.event_type!=='recovery_offset_reversal' || entry.source_type!=='customer_fund_offset_reversal' || entry.source_id!==correction.id
        || ['base_amount','deduction_amount','wallet_amount','deferred_amount','offline_amount','recovery_amount'].some(field=>entry[field]!==0)
        || correctionLedgers.has(entry.id))invalid('退款更正未准确恢复原追偿。');
      correctionLedgers.add(entry.id);
    } else if(correction.commission_ledger_id!=null)invalid('无追偿的更正不能变动佣金台账。');
    correctedDocuments.add(documentKey);correctionTransactions.add(transaction.id);
  }
  for(const transaction of transactions.values())if(transaction.source_type==='customer_funds_correction' && !correctionTransactions.has(transaction.id))invalid('资金更正流水缺少客户资金凭证。');
  for(const entry of ledger.values())if(entry.source_type==='customer_fund_offset_reversal' && !correctionLedgers.has(entry.id))invalid('追偿更正台账缺少客户资金凭证。');
}

function validateV2PaymentLedgers(tables) {
  const payments=validation.rowIndex(tables,'order_payment');
  const ledgers=validation.rowIndex(tables,'customer_commission_ledger','event_key');
  const paymentEvents=new Set(['earn','monthly_delta','balance_payment','legacy_payment_earned']);
  for(const payment of payments.values()) {
    const record=JSON.parse(payment.payload_json || '{}');
    // Lifecycle reversal/restoration rows are covered by their order events;
    // they are not a second original collection with a new earned entitlement.
    if(record.reversal || record.restoration) continue;
    const currentEvent=String(payment.commission_event_key || '').startsWith('customer-commission:payment:');
    const hasCommission=['commission_earned','commission_auto_deduction','commission_wallet_credit',
      'commission_deferred','commission_recovery_applied','commission_balance_deduction'].some(field=>(payment[field] || 0)!==0);
    // Legacy deleted/zero-value rows may predate commission-ledger migration.
    // A current collection event or an active nonzero entitlement must retain
    // its original ledger; otherwise a complete restore silently erases debt.
    if(!currentEvent && (!hasCommission || payment.deleted_at)) continue;
    const entry=ledgers.get(payment.commission_event_key);
    if(!entry || entry.payment_id!==payment.id || entry.source_type!=='order_payment'
      || !paymentEvents.has(entry.event_type) || !['posted','settled'].includes(entry.status)) {
      invalid('原付款的佣金已入账渠道缺少对应有效台账，不能遗漏或作废佣金权益。');
    }
  }
  for(const entry of tables.customer_commission_ledger || []) {
    if(entry.source_type!=='order_payment' || !paymentEvents.has(entry.event_type))continue;
    const payment=payments.get(entry.payment_id);
    if(!payment || entry.event_key!==payment.commission_event_key || entry.order_id!==payment.order_id
      || entry.currency_code!==payment.money_currency_code || entry.earned_amount!==payment.commission_earned
      || entry.deferred_amount!==payment.commission_deferred) {
      invalid('佣金台账的来源、币种及应赚/待付金额与原付款不一致。');
    }
    // Legacy balance deductions used a different channel representation, but
    // their source/earned/deferred facts above are still authoritative. A type
    // label must not bypass those shared facts and silently erase a liability.
    if(entry.event_type==='legacy_payment_earned')continue;
    if(entry.deduction_amount!==payment.commission_auto_deduction || entry.wallet_amount!==payment.commission_wallet_credit
      || entry.recovery_delta!==-payment.commission_recovery_applied
      || entry.balance_delta!==addMinorAmounts([payment.commission_wallet_credit,-payment.commission_balance_deduction])
      || entry.earned_amount!==addMinorAmounts([entry.deduction_amount,entry.wallet_amount,entry.deferred_amount,-entry.recovery_delta])) {
      invalid('佣金付款、已入账渠道与佣金账本不守恒。');
    }
  }
}

function validateV2DocumentCurrencies(tables) {
  for(const [child,parent,key] of [['sales_order_item','sales_order','order_id'],['order_payment','sales_order','order_id'],
    ['order_payment_item_allocation','sales_order','order_id'],['return_order_item','return_order','return_id'],
    ['commission_return_state','sales_order','order_id'],['commission_allocation_correction','sales_order','order_id'],
    ['sample_record_item','sample_record','sample_id'],['inventory_move_item','inventory_move','move_id']]) {
    const parents=validation.rowIndex(tables,parent);
    for(const row of tables[child] || []) {
      const owner=parents.get(row[key]);
      let payload;try{payload=JSON.parse(owner?.payload_json || '{}');}catch{invalid('原单币种快照无效。');}
      const currency=owner?.money_currency_code || payload.currencyCode || owner?.commission_currency_code;
      // Earlier V2 writers left these two derived rows' currency column NULL.
      // Their existing order FK and explicit V2 row format remain sufficient
      // evidence. An explicitly different currency is never normalized away.
      const inheritedLegacyCurrency=['commission_return_state','commission_allocation_correction'].includes(child) && row.money_currency_code==null;
      if(!currency || (!inheritedLegacyCurrency && row.money_currency_code!==currency) || row.amount_format_version!==2)invalid(`${child} 的金额币种与原单不一致。`);
    }
  }
}

function validateV2ReturnTargets(tables) {
  const payments=validation.rowIndex(tables,'order_payment','id',{stringKey:true});
  const orders=validation.rowIndex(tables,'sales_order');
  // Paid-source period targets describe original payment channels. For a
  // non-monthly-tier rule, deferred recovery is tracked separately on the
  // cumulative SQL row and the return ledger's line target, not per period.
  const recoveryEvidence=validation.accumulatorMap(tables);
  for(const ledger of tables.customer_commission_ledger || []) {
    if(ledger.source_type!=='return_order' || !['posted','settled'].includes(ledger.status)) continue;
    let payload;try{payload=JSON.parse(ledger.payload_json || '{}');}catch{invalid('退货佣金台账证据不是有效 JSON。');}
    if(payload.algorithmVersion!==2 || !Array.isArray(payload.lineTargets)) continue;
    for(const target of payload.lineTargets) {
      const key=`${ledger.order_id}:${target.lineId}`,previous=recoveryEvidence.get(key);
      if(!previous || ledger.id>previous.ledger.id) recoveryEvidence.set(key,{ledger:{id:ledger.id,currency_code:ledger.currency_code,rule_version_id:ledger.rule_version_id},next:target.next});
    }
  }
  const amountFields=['earned','instantDeduction','walletCredit','deferred','recoveryApplied','eligibleBase','componentEarned'];
  for(const state of tables.commission_return_state || []) {
    // Monthly return targets are current calculation state, unlike immutable
    // historical_repair evidence. Their per-period sums must agree with the
    // minor-unit SQL state after migration and on every complete-backup read.
    let periodTargets;
    try{periodTargets=JSON.parse(state.period_targets_json || '{}');}catch{invalid('退货按期间累计目标不是有效 JSON。');}
    if(!periodTargets || typeof periodTargets!=='object' || Array.isArray(periodTargets)) invalid('退货按期间累计目标格式无效。');
    const periodFields={earned:'earned_amount',instantDeduction:'instant_amount',walletCredit:'wallet_amount',
      deferred:'deferred_amount',recoveryApplied:'recovery_applied',eligibleBase:'base_amount',
      componentEarned:'component_amount',deferredRecovery:'deferred_recovery_amount'};
    const periods=Object.entries(periodTargets);
    const order=orders.get(state.order_id);
    let originalRule;try{originalRule=JSON.parse(order?.commission_rule_snapshot_json || 'null');}catch{invalid('原订单佣金规则快照无效。');}
    if(originalRule?.type && order?.commission_rule_type && originalRule.type!==order.commission_rule_type) invalid('原订单佣金规则类型与快照不一致。');
    const ruleType=originalRule?.type || order?.commission_rule_type;
    const nonMonthly=['product_rate','order_tier','custom'].includes(ruleType);
    const evidence=recoveryEvidence.get(`${state.order_id}:${state.order_line_id}`);
    if(ruleType==='monthly_tier' && !periods.length && Object.keys(evidence?.next?.periodTargets || {}).length) invalid('退货期间累计目标缺失，与原单台账证据不一致。');
    // Clearing the period container must not bypass the aggregate evidence
    // check. Non-monthly rules can legitimately switch to an empty container
    // after finance linking is disabled and a zero-price line is returned;
    // the original ledger must still confirm their cumulative recovery.
    if(nonMonthly) {
      const amount=money(state.deferred_recovery_amount ?? 0,'退货累计递延追偿',{nonnegative:true});
      if(amount>(state.deferred_amount ?? 0)) invalid('退货累计递延追偿超过原递延佣金。');
      const currency=state.money_currency_code || order?.money_currency_code;
      if(evidence) {
        const recorded=evidence.next?.deferredRecovery===undefined ? 0 : money(evidence.next.deferredRecovery,'原单台账累计递延追偿',{nonnegative:true});
        if(recorded!==amount || evidence.ledger.currency_code!==currency
          || evidence.ledger.rule_version_id!==(order.commission_rule_version_id || originalRule?.id)) invalid('退货累计递延追偿与原单台账证据不一致。');
      } else if(amount) invalid('退货累计递延追偿缺少原单台账证据。');
      const explicit=periods.filter(([,target])=>target && Object.hasOwn(target,'deferredRecovery')).length;
      if(explicit && explicit!==periods.length) invalid('退货期间追偿字段部分缺失，不能补零推算。');
    }
    for(const [period,target] of periods) {
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || !target || typeof target!=='object' || Array.isArray(target)) invalid('退货累计目标的原账期无效。');
      const sourceCurrency=state.money_currency_code || orders.get(state.order_id)?.money_currency_code;
      // Product-rate paid-source targets store monetary allocation only; SQL
      // owns the cumulative quantity. When a period snapshot repeats quantity,
      // as monthly targets do, it must still match that authoritative value.
      if((target.quantity!==undefined && target.quantity!==state.quantity) || target.currencyCode && target.currencyCode!==sourceCurrency) invalid('退货累计目标的数量或币种与原累计记录不一致。');
      for(const field of Object.keys(periodFields)) money(target[field] ?? 0,'退货期间累计目标 '+field);
      if(addMinorAmounts(['instantDeduction','walletCredit','deferred','recoveryApplied'].map(field=>target[field] ?? 0))!==target.earned) invalid('退货期间累计目标佣金渠道不守恒。');
    }
    if(periods.length) for(const [field,column] of Object.entries(periodFields)) {
      // Preserve the established non-monthly representation only after the
      // aggregate recovery has been independently checked above. Explicit
      // period recovery values and monthly-tier totals still must reconcile.
      if(field==='deferredRecovery' && nonMonthly && periods.every(([,target])=>!Object.hasOwn(target,field))) continue;
      if(addMinorAmounts(periods.map(([,target])=>target[field] ?? 0))!==(state[column] ?? 0)) invalid('退货按期间累计目标与 SQL 金额不一致：'+field+'。');
    }
    let targets;
    try{targets=JSON.parse(state.payment_targets_json || '{}');}catch{invalid('退货原付款累计目标不是有效 JSON。');}
    if(!targets || typeof targets!=='object' || Array.isArray(targets)) invalid('退货原付款累计目标格式无效。');
    for(const [id,target] of Object.entries(targets)) {
      const payment=payments.get(id);
      if(!payment || payment.order_id!==state.order_id || target.period!==payment.commission_period) invalid('退货累计目标的原付款或账期不一致。');
      if(!target.raw || typeof target.raw!=='object') invalid('退货累计目标缺少原始分摊证据。');
      for(const value of [target,target.raw]) {
        for(const field of amountFields) money(value[field] || 0,`退货累计目标 ${field}`,{nonnegative:true});
        if(addMinorAmounts(['instantDeduction','walletCredit','deferred','recoveryApplied'].map(field=>value[field] || 0))!==value.earned) invalid('退货累计目标佣金渠道不守恒。');
      }
    }
  }
}

function validateV2CurrencyProfiles(tables) {
  const currency=(value,label)=>{try{return moneyContext(value).currencyCode;}catch{invalid(`${label} 缺少有效币种。`);}};
  const goods=validation.rowIndex(tables,'goods');
  const profiles=validation.accumulatorMap(tables);
  for(const row of tables.goods_currency_price || []) {
    const code=currency(row.currency_code,'商品价格档案');
    const key=`${row.goods_id}:${code}`;
    if(profiles.has(key) || !goods.has(row.goods_id)) invalid('商品币种价格档案重复或没有对应商品。');
    money(row.price,'商品档案价格',{nonnegative:true});money(row.original_price,'商品档案原价',{nonnegative:true});
    const discount=Number(row.discount);
    if(!Number.isFinite(discount) || discount<0 || discount>1) invalid('商品币种价格档案折扣无效。');
    profiles.set(key,row);
  }
  for(const row of goods.values()) {
    const payload=JSON.parse(row.payload_json),code=currency(row.money_currency_code,'商品');
    const profile=profiles.get(`${row.id}:${code}`);
    if(!profile || code!==payload.currencyCode || profile.price!==row.price || profile.original_price!==(payload.originalPrice ?? payload.price)
      || Number(profile.discount)!==Number(payload.discount ?? 1)) invalid('商品当前币种价格与已确认档案不一致。');
  }
  const histories=validation.accumulatorSet(tables);
  for(const row of tables.sales_rep_salary_history || []) {
    const code=currency(row.money_currency_code,'底薪历史'),key=`${row.sales_rep_id}:${code}:${row.effective_period}`;
    if(histories.has(key)) invalid('同一代表、币种和月份的底薪历史重复。');
    histories.add(key);
    const payload=JSON.parse(row.payload_json || '{}');
    if(payload.currencyCode!==code || payload.baseSalary!==row.base_salary || payload.amountFormatVersion!==2) invalid('底薪历史的币种或金额与快照不一致。');
  }
  const rules=validation.rowIndex(tables,'commission_rule_version');
  for(const row of tables.commission_rule_assignment || []) {
    if(currency(row.money_currency_code,'规则应用')!==rules.get(row.rule_version_id)?.currency_code) invalid('佣金规则应用与规则版本币种不一致。');
  }
}

module.exports = { validateV2NumericRow, validateV2FundsTables };
