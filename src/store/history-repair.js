const crypto = require("crypto");
const { checksum } = require("./business-backup");
const { fullGoodsDisplayName, compactGoodsName } = require("../shared/goods-name");
const normalizedGoodsName = (value) => compactGoodsName(value).toLowerCase();
const { normalizeRuleVersion, calculateCommission, businessPeriod, nextNaturalMonth } = require("../shared/customer-commission");
const { allocatePaymentCommission } = require("../shared/commission-allocation");
const { cumulativeReturnTarget, applyReturnWalletDelta } = require("../shared/commission-return");
const { canonicalCommissionCustomerId, ensureCustomerCommissionAccount, setCustomerCommissionAccount } = require("./customer-commission");
const { candidateSql, diagnoseFix23 } = require("./history-fix23");
const legacyCommissionBackfill = require("./legacy-commission-backfill");
const { moneyFormatVersion } = require("./money-format");
const { historicalRepairRecordView } = require("./history-money");
const returnSettlementRepair = require('./history-return-settlement');
const unlinkedReturnCommission = require('./history-unlinked-return-commission');

const CANDIDATES = `
 SELECT 'commission-setup:1' AS issueKey,'commission-setup' AS kind,'' AS businessNo,'配置前退货阻止首次佣金确认' AS title
 FROM app_meta WHERE key='settings_json' AND json_extract(value,'$.commissionSetup.status')='draft' AND EXISTS(SELECT 1 FROM return_order)
 UNION ALL
 SELECT 'commission-setup:1' AS issueKey,'commission-setup' AS kind,'' AS businessNo,'旧版客户佣金规则需确认沿用' AS title
 FROM app_meta s WHERE s.key='settings_json' AND COALESCE(json_extract(s.value,'$.commissionSetup.status'),'')=''
   AND (EXISTS(SELECT 1 FROM sales_order) OR EXISTS(SELECT 1 FROM order_payment) OR EXISTS(SELECT 1 FROM return_order)
     OR EXISTS(SELECT 1 FROM customer_commission_ledger) OR EXISTS(SELECT 1 FROM customer_commission_payable) OR EXISTS(SELECT 1 FROM customer_commission_adjustment))
   AND EXISTS(SELECT 1 FROM commission_rule_assignment a JOIN commission_rule_version v ON v.id=a.rule_version_id
     JOIN commission_rule r ON r.id=v.rule_id WHERE a.scope_type='company' AND COALESCE(a.effective_to,'')=''
       AND v.status='active' AND r.code='legacy-product-rate-monthly'
       AND v.currency_code=COALESCE((SELECT value FROM system_config WHERE code='currency_code' LIMIT 1),'NGN')
       AND COALESCE(json_extract(s.value,'$.commissionSetupsByCurrency.' || v.currency_code || '.status'),'')='')
 UNION ALL
 SELECT 'finance-internal:' || id,'finance-internal',transaction_no,'资金内部流水关联待核对' FROM finance_transaction
 WHERE (transaction_type='reversal' AND reversal_of_id IS NULL)
   OR (transaction_type IN ('transfer_in','transfer_out') AND COALESCE(transfer_group,'')='')
   OR (transaction_type='reconciliation' AND source_type IN ('manual','reconciliation') AND NOT EXISTS(SELECT 1 FROM finance_reconciliation r WHERE r.adjustment_transaction_id=finance_transaction.id))
 UNION ALL
 SELECT 'adjustment-rep:' || a.id,'adjustment-rep',a.order_no,'订单调整销售身份不一致' FROM financial_adjustment a
 JOIN sales_order o ON o.order_no=a.order_no WHERE lower(trim(a.sales_rep))<>lower(trim(o.sales_rep))
 UNION ALL
 SELECT 'adjustment-direction:' || a.id,'adjustment-direction',a.order_no,'订单调整方向缺少业务事件证据' FROM financial_adjustment a
 WHERE COALESCE(json_extract(a.payload_json,'$.adjustmentType'),'') NOT IN ('order-delete','order-restore')
 UNION ALL
 SELECT 'return-currency:' || c.id AS issueKey,'return-currency' AS kind,c.name AS businessNo,'退货账户历史币种待核对' AS title
 FROM customer c LEFT JOIN customer_return_account_state a ON a.customer_id=c.id
 WHERE a.status='review' OR (a.customer_id IS NULL AND c.return_balance<>0)
 UNION ALL
 ${returnSettlementRepair.candidateSql}
 UNION ALL
 ${unlinkedReturnCommission.candidateSql}
 UNION ALL
 SELECT 'goods-link:' || i.id AS issueKey,'goods-link' AS kind,i.order_no AS businessNo,'商品关系缺失' AS title
 FROM sales_order_item i WHERE i.goods_id IS NULL AND COALESCE(json_extract(i.payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'return-goods-link:' || id,'return-goods-link',return_no,'退货商品关系缺失' FROM return_order_item
 WHERE goods_id IS NULL AND COALESCE(json_extract(payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'sample-goods-link:' || id,'sample-goods-link',sample_no,'样品商品关系缺失' FROM sample_record_item
 WHERE goods_id IS NULL AND COALESCE(json_extract(payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'inventory-goods-link:' || id,'inventory-goods-link',order_no,'库存单商品关系缺失' FROM inventory_move_item
 WHERE goods_id IS NULL AND COALESCE(json_extract(payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'payment-goods-link:' || id,'payment-goods-link',order_no,'付款分摊商品关系缺失' FROM order_payment_item_allocation
 WHERE goods_id IS NULL AND COALESCE(json_extract(payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'stock-goods-link:' || id,'stock-goods-link',source_no,'库存历史商品关系待核对' FROM stock_history
 WHERE goods_id IS NULL AND COALESCE(json_extract(payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'price-goods-link:' || id,'price-goods-link',source_no,'价格历史商品关系待核对' FROM goods_price_history
 WHERE goods_id IS NULL AND COALESCE(json_extract(payload_json,'$.goodsId'),0)>0
 UNION ALL
 SELECT 'return-identity:' || i.id,'return-identity',i.return_no,'退货商品身份与原单不一致'
 FROM return_order_item i JOIN return_order r ON r.id=i.return_id
 LEFT JOIN sales_order_item original ON original.line_id=i.source_order_line_id
 WHERE COALESCE(i.source_order_line_id,'')<>'' AND (original.id IS NULL
   OR COALESCE(i.goods_id,json_extract(i.payload_json,'$.goodsId'),0)<>COALESCE(original.goods_id,json_extract(original.payload_json,'$.goodsId'),0)
   OR COALESCE(r.source_order_no,'')<>COALESCE(original.order_no,''))
 UNION ALL
 SELECT 'tender-link:' || t.id,'tender-link',t.order_no,'付款资金关系缺失'
 FROM order_payment_tender t WHERE (t.finance_account_id IS NULL AND COALESCE(json_extract(t.payload_json,'$.financeAccountId'),0)>0)
   OR (t.finance_transaction_id IS NULL AND COALESCE(json_extract(t.payload_json,'$.financeTransactionId'),0)>0)
 UNION ALL
 SELECT 'account:' || l.customer_id || ':' || l.currency_code,'account',c.name,'分币种账户与账本需核对'
 FROM customer_commission_ledger l JOIN customer c ON c.id=l.customer_id
 LEFT JOIN customer_commission_account a ON a.customer_id=l.customer_id AND a.currency_code=l.currency_code
 WHERE l.status IN ('posted','settled') AND NOT EXISTS (SELECT 1 FROM customer_commission_merge m WHERE m.source_customer_id=c.id)
 GROUP BY l.customer_id,l.currency_code
 HAVING COALESCE(a.available_balance,0)<>SUM(l.balance_delta) OR COALESCE(a.recovery_balance,0)<>SUM(l.recovery_delta)
 UNION ALL
 SELECT 'return-commission:' || o.id,'return-commission',o.order_no,'历史佣金分摊与退货需核对'
 FROM sales_order o WHERE COALESCE(o.deleted_at,'')='' AND (
   EXISTS (SELECT 1 FROM order_payment_item_allocation a JOIN order_payment p ON p.id=a.payment_id
     WHERE p.order_id=o.id AND a.commission_earned>0 AND COALESCE(json_extract(a.commission_calculation_json,'$.allocationVersion'),1)<2)
   OR EXISTS (SELECT 1 FROM return_order r WHERE r.source_order_no=o.order_no AND COALESCE(r.deleted_at,'')='' AND COALESCE(json_extract(r.payload_json,'$.commissionAlgorithmVersion'),1)<2)
 ) AND NOT EXISTS (SELECT 1 FROM historical_repair h WHERE h.kind='return-commission' AND h.status='applied' AND json_extract(h.evidence_json,'$.order.id')=o.id)
 UNION ALL
 SELECT 'duplicate:' || MIN(id),'duplicate',MIN(order_no),'疑似重复移动订单，仅人工核对'
 FROM sales_order WHERE source LIKE 'mobile_%' AND COALESCE(deleted_at,'')=''
 GROUP BY customer_id,json_extract(payload_json,'$.submittedByName'),substr(order_date,1,16),quantity,order_amount HAVING COUNT(*)>1
 UNION ALL
 ${candidateSql}
 UNION ALL
 ${legacyCommissionBackfill.candidateSql}
`;

const parse = (value, fallback = {}) => { try { return JSON.parse(value || ""); } catch { return fallback; } };
const n = (value) => Number(value || 0);
function repairError(message, code = "HISTORICAL_REPAIR_CONFLICT") { return Object.assign(new Error(message), { code, status: 409 }); }

function createHistoryRepairService(rows, scalar, hooks = {}) {
  const row = (db, table, id) => rows(db, `SELECT * FROM ${table} WHERE id=$id`, { $id: id })[0];
  const requiredCorrectionFields = ["earnedDelta","instantDelta","walletLedgerDelta","deferredDelta","balanceDelta","recoveryDelta","returnCreditAdjustment"];
  const financialCorrectionFields = [...requiredCorrectionFields,"walletDelta","deductionDelta","recoveryOffset","baseAmount","offlineAmount","offlineDelta","amount","adjustmentAmount","deductionAmount","recoveryAmount"];
  const zeroFinancialCorrection = proposal => requiredCorrectionFields.every(field => Number.isSafeInteger(proposal[field]) && proposal[field] === 0)
    && financialCorrectionFields.every(field => proposal[field] === undefined
    || (Number.isSafeInteger(proposal[field]) && proposal[field] === 0))
    && ["availableBalance","recoveryBalance","reversedAmount"].every(field =>
      proposal.before?.[field] === proposal.after?.[field]
      && Number.isSafeInteger(proposal.before?.[field]));
  function paymentLedgerProof(db, payment, source, rule, evidence) {
    const records = payment.commission_event_key ? rows(db,"SELECT * FROM customer_commission_ledger WHERE event_key=$event ORDER BY id LIMIT 2",
      {$event:payment.commission_event_key}) : [];
    const ledger = records.length === 1 ? records[0] : null;
    const check = { paymentId:payment.id,payTime:payment.pay_time,currencyCode:rule.currencyCode,
      ledgerId:ledger?.id ?? null,paymentEarned:payment.commission_earned,paymentDeferred:payment.commission_deferred,
      ledgerEarned:ledger?.earned_amount ?? null,ledgerDeferred:ledger?.deferred_amount ?? null,reason:"" };
    evidence.paymentLedgerChecks.push(check);
    if (ledger?.event_type === "legacy_payment_earned") {
      const legacy = legacyCommissionBackfill.diagnoseLegacyCommissionBackfill(db,ledger.id,rows,scalar);
      if (legacy.proposal?.money || legacy.proposal?.ledgerLinkChanges?.length) evidence.pendingLegacyRepairs.push({
        issueKey:legacy.key,paymentId:payment.id,ledgerId:ledger.id,canApply:Boolean(legacy.proposal),money:Boolean(legacy.proposal?.money),reason:legacy.reason
      });
    }
    if (!ledger || ledger.source_type !== "order_payment"
      || !["legacy_payment_earned","earn","monthly_delta","balance_payment"].includes(ledger.event_type)
      || !["posted","settled"].includes(ledger.status) || ledger.payment_id !== payment.id
      || ledger.order_id !== source.id || payment.order_id !== source.id || ledger.order_no !== source.order_no || payment.order_no !== source.order_no
      || ledger.customer_id !== payment.customer_id || payment.customer_id !== source.customer_id
      || ledger.rule_version_id !== payment.commission_rule_version_id || payment.commission_rule_version_id !== rule.id
      || ledger.currency_code !== rule.currencyCode || ledger.period !== payment.commission_period) {
      check.reason = "原付款与佣金台账的事件、订单、客户、币种、规则或付款关联不能唯一一致，请先完成旧版佣金记录与付款核对。";
    } else if (ledger.earned_amount !== payment.commission_earned || ledger.deferred_amount !== payment.commission_deferred) {
      check.reason = "原付款的已计或递延佣金与原台账不一致，请先修复旧版付款记录，再核对退货分摊；不能按付款摘要生成新的分摊依据。";
    } else if (ledger.deduction_amount !== payment.commission_auto_deduction || ledger.wallet_amount !== payment.commission_wallet_credit
      || ledger.recovery_amount !== -payment.commission_recovery_applied) {
      check.reason = "原付款的抵扣、钱包或追偿渠道与原台账不一致，请先核对原付款；不能推测历史兑现去向。";
    } else if (evidence.pendingLegacyRepairs.some(entry => entry.ledgerId === ledger.id && entry.money)) {
      check.reason = "该原付款还有已证明的旧版金额或商品分摊修复方案，请先完成旧版付款修复，再核对退货分摊。";
    }
    if (check.reason) throw new Error(check.reason);
    return ledger;
  }
  function originalPaymentAudit(db, payment, source, record, ledger, evidence) {
    const candidates = rows(db,"SELECT * FROM audit_log WHERE entity_no=$no AND created_at=$time AND action IN ('订单收款','订单还款') ORDER BY id LIMIT 2",
      {$no:source.order_no,$time:payment.pay_time});
    if (candidates.length !== 1) throw new Error("缺少唯一的原始收款计算或审计，不能推测历史商品分摊");
    const audit = candidates[0],payload = parse(audit.payload_json) || {},original = payload.detail?.paymentRecord;
    const after = payload.after && typeof payload.after === "object" ? payload.after : parse(payload.afterJson,null);
    const copies = (after?.paymentRecords || []).filter(entry => entry?.time === payment.pay_time);
    const same = value => value && value.time === payment.pay_time && value.amount === payment.amount && value.cashAmount === payment.cash_amount
      && n(value.returnDeduction) === n(payment.return_deduction) && n(value.commissionDeduction) === n(payment.commission_deduction)
      && (value.customerCommissionRate === undefined || value.customerCommissionRate === payment.customer_commission_rate)
      && (value.customerCommissionRateLockedAt === undefined || value.customerCommissionRateLockedAt === payment.customer_commission_rate_locked_at)
      && (value.commissionEarned === undefined || value.commissionEarned === ledger.earned_amount)
      && (value.commissionDeferred === undefined || value.commissionDeferred === ledger.deferred_amount);
    const fields = ["orderLineId","goodsId","paymentAmount","commissionBase","customerCommissionRate","commissionAmount"];
    const allocationFacts = allocations => Array.isArray(allocations) ? allocations.map(allocation =>
      Object.fromEntries(fields.map(field => [field,allocation[field]]))).sort((left,right) => String(left.orderLineId).localeCompare(String(right.orderLineId))) : null;
    const originalAllocations = allocationFacts(original?.allocations),currentAllocations = allocationFacts(record.allocations);
    if (!after || after.id !== source.id || after.orderNo !== source.order_no || copies.length !== 1 || !same(original) || !same(copies[0])
      || !originalAllocations?.length || new Set(originalAllocations.map(allocation => allocation.orderLineId)).size !== originalAllocations.length
      || checksum(originalAllocations) !== checksum(allocationFacts(copies[0].allocations)) || checksum(originalAllocations) !== checksum(currentAllocations)
      || originalAllocations.some(allocation => typeof allocation.orderLineId !== "string" || !allocation.orderLineId.trim()
        || !Number.isSafeInteger(allocation.goodsId) || allocation.goodsId <= 0 || !Number.isSafeInteger(allocation.commissionAmount) || allocation.commissionAmount < 0)
      || originalAllocations.reduce((sum,allocation) => sum + allocation.commissionAmount,0) !== ledger.earned_amount
      || (payload.afterJson !== undefined && checksum(parse(payload.afterJson,null)) !== checksum(after))) {
      throw new Error("原始收款审计、付款分摊与台账金额不能相互印证，不能推测历史计算快照");
    }
    evidence.originalPaymentAudits.push(audit);
    return new Map(originalAllocations.map(allocation => [String(allocation.orderLineId),allocation.commissionAmount]));
  }
  const pendingWhere = "WHERE (businessNo LIKE $search OR title LIKE $search) AND (kind='legacy-commission-backfill' OR NOT EXISTS (SELECT 1 FROM historical_repair h WHERE h.status='applied' AND (json_extract(h.evidence_json,'$.issueKey')=issueKey OR EXISTS (SELECT 1 FROM json_each(h.proposal_json,'$.relatedIssueKeys') j WHERE j.value=issueKey))))";
  function batchCandidates(db, options = {}) {
    const search = String(options.filters?.search || "").trim();
    let afterIssueKey = "";
    if (options.cursor !== undefined && options.cursor !== null && options.cursor !== "") {
      if (typeof options.cursor !== "string" || options.cursor.length > 4096) throw repairError("批量检查进度无效，请重新检查。");
      const cursor = parse(Buffer.from(options.cursor, "base64url").toString("utf8"), null);
      if (!cursor || cursor.search !== search || typeof cursor.afterIssueKey !== "string" || cursor.afterIssueKey.length > 256) {
        throw repairError("批量检查范围已变化，请重新检查。");
      }
      afterIssueKey = cursor.afterIssueKey;
    }
    const limit = 100;
    const candidates = rows(db, `SELECT DISTINCT issueKey,kind,businessNo,title FROM (${CANDIDATES}) ${pendingWhere}
      AND issueKey>$after ORDER BY issueKey LIMIT $limit`, { $search:`%${search}%`, $after:afterIssueKey, $limit:limit+1 });
    const hasMore = candidates.length > limit;
    const entries = candidates.slice(0, limit);
    return { rows:entries, limit, hasMore, nextCursor:hasMore ? Buffer.from(JSON.stringify({ search,
      afterIssueKey:entries[entries.length-1].issueKey })).toString("base64url") : null };
  }
  function batchRelation(db, diagnosis) {
    const proposal = diagnosis.proposal;
    if (!proposal) return { eligible:false, reason:diagnosis.reason };
    const fieldsByTable = {
      sales_order_item:["goods_id"], return_order_item:["goods_id"], sample_record_item:["goods_id"],
      inventory_move_item:["goods_id"], order_payment_item_allocation:["goods_id"],
      order_payment_tender:["finance_account_id","finance_transaction_id"], financial_adjustment:["sales_rep","payload_json"]
    };
    if (proposal.type === "link" && proposal.money === false) {
      const allowed = fieldsByTable[proposal.table], fields = Object.keys(proposal.fields || {});
      if (!allowed || !fields.length || !fields.every(field => allowed.includes(field)) || !Number.isSafeInteger(proposal.id) || proposal.id<=0) {
        return { eligible:false, reason:"该修复包含批量关系恢复范围以外的字段，请单独核对。" };
      }
      const original = row(db, proposal.table, proposal.id);
      if (!original) return { eligible:false, reason:"原记录已变化，请重新检查。" };
      const labels = { goods_id:"商品关联",finance_account_id:"资金账户关联",finance_transaction_id:"资金流水关联",sales_rep:"销售身份",payload_json:"销售身份快照" };
      const display = (field, value) => {
        if (field === "payload_json") return String(parse(value).salesRep || "未登记");
        if (field === "sales_rep") return String(value || "未登记");
        if (value === null || value === undefined || value === 0) return "未关联";
        if (field === "goods_id") {
          const goods = row(db,"goods",value), product = parse(goods?.payload_json);
          const categories = rows(db,"SELECT payload_json FROM goods_category").map(entry=>parse(entry.payload_json));
          return `#${value} ${fullGoodsDisplayName({ goodsCategories:categories },product)}${product.color ? ' / '+product.color : ''}${product.size ? ' / '+product.size+'寸' : ''}`.trim();
        }
        if (field === "finance_account_id") return `#${value} ${row(db,"finance_account",value)?.name || ""}`.trim();
        if (field === "finance_transaction_id") return `#${value} ${row(db,"finance_transaction",value)?.transaction_no || ""}`.trim();
        return String(value);
      };
      return { eligible:true, targets:fields.map(field=>`${proposal.table}:${proposal.id}:${field}`),
        changes:fields.map(field=>({ label:labels[field],before:display(field,original[field]),after:display(field,proposal.fields[field]) })) };
    }
    if (proposal.type === "legacy-commission-backfill" && proposal.money === false
      && Array.isArray(proposal.paymentChanges) && !proposal.paymentChanges.length
      && Array.isArray(proposal.allocationChanges) && !proposal.allocationChanges.length && !proposal.orderPayloadChange
      && Array.isArray(proposal.ledgerLinkChanges) && proposal.ledgerLinkChanges.length
      && proposal.ledgerLinkChanges.every(change=>Number.isSafeInteger(change.id) && change.id>0
        && Number.isSafeInteger(change.paymentIdAfter) && change.paymentIdAfter>0)) {
      return { eligible:true, targets:proposal.ledgerLinkChanges.map(change=>`customer_commission_ledger:${change.id}:payment_id`),
        changes:proposal.ledgerLinkChanges.map(change=>({ label:`佣金台账 #${change.id} 的付款关联`,
          before:change.paymentIdBefore ? `付款 #${change.paymentIdBefore}` : "未关联",
          after:`${proposal.orderNo} / 付款 #${change.paymentIdAfter}${diagnosis.evidence?.payment?.pay_time ? ' / '+diagnosis.evidence.payment.pay_time : ''}` })) };
    }
    return { eligible:false, reason:proposal.money ? "涉及金额或商品分摊记录修改，请单独预览并确认差额。"
      : "该记录涉及规则、币种或其他专项核对，请单独处理。" };
  }
  function batchSkipReason(kind) {
    if (["goods-link","return-goods-link","sample-goods-link","inventory-goods-link","payment-goods-link","tender-link","adjustment-rep","legacy-commission-backfill"].includes(kind)) return null;
    if (kind === "commission-setup") return "佣金规则需要单独查看并确认沿用或启用。";
    if (kind === "return-currency") return "原始币种需要凭证确认，请单独处理。";
    if (["stock-goods-link","price-goods-link","return-identity","finance-internal","duplicate"].includes(kind)) return "该线索缺少批量恢复所需的唯一关联证据，请单独核对。";
    return "涉及金额、库存或历史计算核对，请单独预览并确认。";
  }
  function diagnose(db, key, options = {}) {
    const fix23 = diagnoseFix23(db, String(key), rows, scalar, hooks);
    if (fix23) return fix23;
    const [kind, rawId, currency] = String(key).split(":");
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) throw repairError("历史检查标识无效。");
    if (kind === 'return-settlement') return returnSettlementRepair.diagnose(db, id, rows, scalar);
    if (kind === 'unlinked-return-commission') return unlinkedReturnCommission.diagnose(db, id, rows);
    if (kind === "legacy-commission-backfill") return legacyCommissionBackfill.diagnoseLegacyCommissionBackfill(db, id, rows, scalar);
    if (kind === "return-currency") return { key, kind, ...hooks.returnAccounts.diagnoseResolution(db, id, options) };
    if (kind === "commission-setup") return hooks.diagnoseBlockedCommissionSetup(db);
    if (kind === "finance-internal") return { key, kind, evidence: { transaction: row(db,"finance_transaction",id) }, proposal: null, reason: "内部资金流水缺少必要关联，请核对原始凭证；不按相同金额猜测或自动改账。" };
    if (kind === "adjustment-rep") {
      const adjustment = row(db,"financial_adjustment",id);
      const orders = rows(db,"SELECT * FROM sales_order WHERE order_no=$no",{$no:adjustment?.order_no});
      const reps = orders.length === 1 ? rows(db,"SELECT * FROM sales_representative WHERE lower(trim(name))=lower(trim($name))",{$name:orders[0].sales_rep}) : [];
      const before = parse(adjustment?.payload_json);
      const allowed = orders.length === 1 && reps.length === 1 && before.orderNo === adjustment.order_no;
      return { key, kind, evidence:{adjustment,orders,reps}, proposal: allowed ? {type:"link",money:false,table:"financial_adjustment",id,
        fields:{sales_rep:orders[0].sales_rep,payload_json:JSON.stringify({...before,salesRep:orders[0].sales_rep})}} : null,
        reason:allowed?"按唯一原订单和现有销售身份修复调整关联，重建统计，金额与原始审计文本不变。":"订单或销售身份关联不唯一，需要人工核对。" };
    }
    let evidence, proposal = null, reason = "现有证据不足以唯一还原，请人工核对。";
    const goodsLinks={"goods-link":["sales_order_item","sales_order","order_id"],"return-goods-link":["return_order_item","return_order","return_id"],
      "sample-goods-link":["sample_record_item","sample_record","sample_id"],"inventory-goods-link":["inventory_move_item","inventory_move","move_id"],
      "payment-goods-link":["order_payment_item_allocation","sales_order","order_id"]};
    if (goodsLinks[kind]) {
      const [table,parentTable,parentKey]=goodsLinks[kind];
      const item = row(db,table,id);
      if (!item) throw repairError("原订单行已变化，请重新检查。");
      const snapshot = parse(item.payload_json), order = row(db,parentTable,item[parentKey]);
      const parent = parse(order?.payload_json);
      const original = ["goods-link","payment-goods-link"].includes(kind)
        ? (parent.items || []).filter((line) => String(line.lineId) === String(item.line_id || item.order_line_id))
        : [(parent.items || [])[n(item.line_index)-1]].filter(Boolean);
      const goods = row(db,"goods",n(snapshot.goodsId));
      const product = parse(goods?.payload_json);
      const categories = rows(db,"SELECT payload_json FROM goods_category").map((entry) => parse(entry.payload_json));
      evidence = { item, order: { id: order?.id, orderNo: order?.order_no, snapshots: original }, goods };
      let sourceMatches = true;
      if (kind === "return-goods-link") {
        const sourceIds = [item.source_order_line_id, snapshot.sourceOrderLineId, original[0]?.sourceOrderLineId].filter(Boolean).map(String);
        if (sourceIds.length) {
          const sourceItems = rows(db,"SELECT * FROM sales_order_item WHERE line_id=$lineId",{ $lineId:sourceIds[0] });
          const sourceItem = sourceItems.length === 1 ? sourceItems[0] : null;
          const sourceSnapshot = parse(sourceItem?.payload_json);
          const sourceOrder = sourceItem ? row(db,"sales_order",sourceItem.order_id) : null;
          const sourceParentItems = (parse(sourceOrder?.payload_json).items || []).filter(line => String(line.lineId) === sourceIds[0]);
          evidence.originalSale = { sourceIds, sourceItems, sourceOrder, sourceParentItems, returnSourceOrderNo:order?.source_order_no, snapshotSourceOrderNo:parent.sourceOrderNo };
          sourceMatches = sourceIds.every(value => value === sourceIds[0]) && sourceItem && sourceOrder && sourceParentItems.length === 1
            && String(order?.source_order_no || "") === String(sourceOrder.order_no)
            && String(parent.sourceOrderNo || "") === String(sourceOrder.order_no)
            && String(sourceItem.order_no) === String(sourceOrder.order_no)
            && (!sourceItem.goods_id || n(sourceItem.goods_id) === n(snapshot.goodsId))
            && [sourceSnapshot,sourceParentItems[0]].every(line => n(line.goodsId) === n(snapshot.goodsId)
              && String(line.size) === String(snapshot.size) && String(line.color) === String(snapshot.color));
        }
      }
      const same = original.length === 1 && n(original[0].goodsId) === n(snapshot.goodsId) && n(goods?.id) === n(snapshot.goodsId)
        && [snapshot,original[0]].every((line) => (kind==="payment-goods-link" && line===snapshot || (String(line.size) === String(product.size) && String(line.color) === String(product.color)))
          && (!line.categoryId || n(line.categoryId) === n(goods.category_id))
          && [product.name,fullGoodsDisplayName({ goodsCategories: categories },product)].some((name) => normalizedGoodsName(line.itemName || line.name) === normalizedGoodsName(name)));
      if (same && sourceMatches && !item.goods_id) proposal = { type: "link", table, id, fields: { goods_id: goods.id }, money: false };
      reason = proposal ? "原始编号、订单快照与现存商品名称、颜色、尺寸一致，可恢复关系。" : item.goods_id ? "关联已经完整。" : !sourceMatches ? "退货与原销售单的商品或单据身份存在冲突，请核对原始凭证；不能自动恢复关联。" : reason;
    } else if (["stock-goods-link","price-goods-link","return-identity"].includes(kind)) {
      const table={"stock-goods-link":"stock_history","price-goods-link":"goods_price_history","return-identity":"return_order_item"}[kind];
      evidence={record:row(db,table,id)};
      reason=kind==="return-identity"?"原订单行与退货商品存在冲突，请核对实物及原始凭证后，使用原单关联确认或撤销并重新登记；不自动改动库存和金额。":"该历史记录缺少可相互印证的原单快照，仅凭旧编号不能自动恢复，请核对原始凭证。";
    } else if (kind === "tender-link") {
      const tender = row(db,"order_payment_tender",id);
      if (!tender) throw repairError("付款明细已变化。");
      const snapshot = parse(tender.payload_json), accountId = n(snapshot.financeAccountId || snapshot.accountId), transactionId = n(snapshot.financeTransactionId);
      const account = row(db,"finance_account",accountId), transaction = row(db,"finance_transaction",transactionId), payment = row(db,"order_payment",tender.payment_id);
      evidence = { tender, account, transaction, payment };
      const source = String(transaction?.source_id || "");
      const same = account && transaction && n(transaction.account_id) === accountId && n(transaction.amount) === n(tender.amount)
        && String(transaction.currency) === String(tender.currency) && source.includes(String(tender.order_no))
        && n(payment?.order_id) === n(tender.order_id) && String(payment?.order_no) === String(tender.order_no)
        && (!snapshot.financeAccountNameSnapshot || snapshot.financeAccountNameSnapshot === account.name);
      if (same) proposal = { type: "link", table: "order_payment_tender", id, fields: { finance_account_id: accountId, finance_transaction_id: transactionId }, money: false };
      reason = proposal ? "付款快照、资金账户及同订单同金额流水相互对应，可恢复关系。" : reason;
    } else if (kind === "account") {
      if (!/^[A-Z]{3}$/.test(currency || "")) throw repairError("账户币种无效。");
      const customer = row(db,"customer",id);
      const ledger = rows(db,"SELECT * FROM customer_commission_ledger WHERE customer_id=$id AND currency_code=$currency AND status IN ('posted','settled') ORDER BY id", { $id:id,$currency:currency });
      const account = rows(db,"SELECT * FROM customer_commission_account WHERE customer_id=$id AND currency_code=$currency", { $id:id,$currency:currency })[0] || null;
      const availableBalance = ledger.reduce((sum, entry) => sum+n(entry.balance_delta),0), recoveryBalance = ledger.reduce((sum, entry) => sum+n(entry.recovery_delta),0);
      evidence = { customer, currency, account, ledger };
      if (customer && ledger.length && [availableBalance,recoveryBalance].every((value) => Number.isSafeInteger(value) && value >= 0)) {
        proposal = { type: "account-rebuild", money: true, customerId:id, customerName:customer.name, currencyCode:currency,
          before: { availableBalance:n(account?.available_balance), recoveryBalance:n(account?.recovery_balance) }, after:{availableBalance,recoveryBalance},
          earnedDelta:0, reason:"按完整不可变账本恢复账户投影；不重复计入原始收益。" };
      }
      reason = proposal ? proposal.reason : reason;
    } else if (kind === "return-commission") {
      const source = row(db,"sales_order",id), order = parse(source?.payload_json);
      if (!source) throw repairError("原订单已变化。");
      const payments = rows(db,"SELECT * FROM order_payment WHERE order_id=$id AND COALESCE(deleted_at,'')='' ORDER BY id", { $id:id });
      const returns = rows(db,"SELECT * FROM return_order WHERE source_order_no=$no AND COALESCE(deleted_at,'')='' ORDER BY id", { $no:source.order_no });
      const ledger = rows(db,"SELECT * FROM customer_commission_ledger WHERE order_id=$id AND source_type IN ('return_order','historical_repair') ORDER BY id", { $id:id });
      const customerId = canonicalCommissionCustomerId(db,n(order.commissionCustomerId || source.customer_id));
      const customer = row(db,"customer",customerId);
      const formatVersion = moneyFormatVersion(db, scalar);
      const originalRuleSnapshot = parse(source.commission_rule_snapshot_json,null);
      const ruleOptions = {
        amountFormatVersion: formatVersion,
        currencyCode: source.money_currency_code || order.currencyCode || order.commissionCurrencyCode,
        preserveLegacyRounding: originalRuleSnapshot?.roundingPolicy === 'legacy-major'
      };
      const rule = originalRuleSnapshot ? normalizeRuleVersion(originalRuleSnapshot,ruleOptions) : null;
      if (rule && source.money_currency_code && rule.currencyCode !== source.money_currency_code) throw repairError('原订单与佣金规则币种证据冲突，请先核对原单。');
      const account = rule ? rows(db,"SELECT * FROM customer_commission_account WHERE customer_id=$id AND currency_code=$currency", { $id:customerId,$currency:rule.currencyCode })[0] : null;
      evidence = { order:source, payments, returns, ledger, customer, account,paymentLedgerChecks:[],pendingLegacyRepairs:[],originalPaymentAudits:[],
        orderItems:rows(db,"SELECT * FROM sales_order_item WHERE order_id=$id ORDER BY line_index,id",{$id:id}),
        paymentAllocations:rows(db,"SELECT * FROM order_payment_item_allocation WHERE order_id=$id ORDER BY payment_id,id",{$id:id}),
        existingMetadata:{corrections:rows(db,`SELECT * FROM commission_allocation_correction WHERE order_id=$id
          OR payment_event_key IN (SELECT commission_event_key FROM order_payment WHERE order_id=$id) ORDER BY payment_event_key,order_line_id`,{$id:id}),
          targets:rows(db,"SELECT * FROM commission_return_state WHERE order_id=$id ORDER BY order_line_id",{$id:id})} };
      if (!rule) return { key,kind,evidence,proposal,reason:"原订单关系表缺少佣金规则快照，需要核对原始证据；不能按当前规则猜算。" };
      if (!customer || rule.type === "monthly_tier") return { key,kind,evidence,proposal,reason: "历史月累计阶梯或规则证据需要逐笔核对，不能按当前规则猜算。" };
      const metadata = (order.items || []).map((item) => ({ orderLineId:String(item.lineId), goodsId:n(item.goodsId), categoryId:n(item.commissionSnapshot?.categoryId || item.categoryId),
        orderedQuantity:n(item.quantity), lineAmount:n(item.amount), customerCommissionRate:n(item.customerCommissionRate || item.commissionSnapshot?.customerCommissionRate) }));
      const byLine = new Map(metadata.map((line) => [line.orderLineId,{ ...line, sourceQuantity:line.orderedQuantity, earned:0,instantDeduction:0,walletCredit:0,deferred:0,recoveryApplied:0,eligibleBase:0 }]));
      const corrections = [];
      try {
        if (source.commission_rule_version_id !== rule.id || (order.commissionRuleSnapshot
          && checksum(normalizeRuleVersion(order.commissionRuleSnapshot,ruleOptions)) !== checksum(rule))) {
          throw new Error("原订单关系表中的佣金规则与兼容快照冲突，请核对原始规则证据");
        }
        if (formatVersion === 2 && (!/^[A-Z]{3}$/.test(source.money_currency_code || "") || source.amount_format_version !== 2)) {
          throw new Error("原订单关系表缺少已确认的币种或金额版本，不能登记新的历史分摊依据");
        }
        const metadataFormatConflict = entry => (entry.amount_format_version !== undefined && entry.amount_format_version !== formatVersion)
          || (formatVersion === 2 && (entry.amount_format_version !== 2 || entry.money_currency_code !== source.money_currency_code));
        if (evidence.existingMetadata.corrections.some(entry => entry.order_id !== id || metadataFormatConflict(entry))
          || evidence.existingMetadata.targets.some(metadataFormatConflict)) {
          throw new Error("已有商品分摊或退货累计依据的订单、币种或金额版本冲突，请先核对历史执行记录");
        }
        if (!Array.isArray(order.items) || !order.items.length || order.items.some(item => typeof item.lineId !== "string" || !item.lineId.trim()
          || !Number.isSafeInteger(item.goodsId) || item.goodsId <= 0) || new Set(order.items.map(item => item.lineId)).size !== order.items.length
          || evidence.orderItems.length !== order.items.length || new Set(evidence.orderItems.map(item => item.line_id)).size !== evidence.orderItems.length
          || evidence.orderItems.some(item => item.order_id !== source.id || item.order_no !== source.order_no
            || !order.items.some(saved => saved.lineId === item.line_id && saved.goodsId === item.goods_id))) {
          throw new Error("原订单商品行编号、商品身份与关系表不能唯一对应，请先核对原单商品关系");
        }
        const paymentProofs = new Map();
        for (const payment of payments) {
          const record = parse(payment.payload_json);
          if (record.reversal || record.restoration || !n(payment.commission_earned)) continue;
          paymentProofs.set(payment.id,paymentLedgerProof(db,payment,source,rule,evidence));
        }
        for (const payment of payments) {
          const record = parse(payment.payload_json);
          if (record.reversal || record.restoration || !n(payment.commission_earned)) continue;
          if (!payment.commission_event_key || !Array.isArray(record.allocations)) throw new Error("付款行证据不完整");
          const paymentLedger = paymentProofs.get(payment.id);
          const savedAllocations = evidence.paymentAllocations.filter(entry => entry.payment_id === payment.id);
          if (!record.allocations.length || record.allocations.some(entry => typeof entry.orderLineId !== "string" || !entry.orderLineId.trim()
            || !Number.isSafeInteger(entry.goodsId) || entry.goodsId <= 0 || !byLine.has(entry.orderLineId) || byLine.get(entry.orderLineId).goodsId !== entry.goodsId)
            || new Set(record.allocations.map(entry => entry.orderLineId)).size !== record.allocations.length
            || savedAllocations.length !== record.allocations.length || new Set(savedAllocations.map(entry => entry.order_line_id)).size !== savedAllocations.length
            || savedAllocations.some(entry => entry.order_id !== source.id || entry.order_no !== source.order_no
              || !record.allocations.some(saved => saved.orderLineId === entry.order_line_id && saved.goodsId === entry.goods_id))) {
            throw new Error("原付款商品行编号、商品身份与关系表不能唯一对应，请先核对原付款商品关系");
          }
          const allocationChannels = {commission_earned:paymentLedger.earned_amount,commission_deferred:paymentLedger.deferred_amount,
            commission_deduction:payment.commission_auto_deduction,commission_wallet_credit:payment.commission_wallet_credit,commission_recovery_applied:payment.commission_recovery_applied};
          if (Object.entries(allocationChannels).some(([field,total]) => savedAllocations.some(entry => !Number.isSafeInteger(entry[field]) || entry[field] < 0)
            || savedAllocations.reduce((sum,entry) => sum+entry[field],0) !== total)) {
            throw new Error("原商品分摊的已计佣金或兑现渠道与原付款、台账合计不一致，请先核对旧版付款分摊");
          }
          let calculation = record.commissionCalculation;
          let originalAllocations = null;
          if (!calculation) {
            if (payments.filter((entry) => n(entry.commission_earned)>0).length !== 1 || n(payment.cash_amount) !== n(order.payableAmount)) throw new Error("缺少原分次收款计算快照");
            originalAllocations = originalPaymentAudit(db,payment,source,record,paymentLedger,evidence);
            calculation = calculateCommission(rule, { lines:metadata.map((line) => ({ ...line,amount:line.lineAmount,quantity:line.orderedQuantity })) });
          }
          if (n(calculation.amount) !== n(payment.commission_earned)) throw new Error("原始总佣金不一致");
          const allocation = allocatePaymentCommission(rule,calculation,metadata,record.allocations, {
            deduction:n(payment.commission_auto_deduction),wallet:n(payment.commission_wallet_credit),deferred:n(payment.commission_deferred),recovery:n(payment.commission_recovery_applied)
          });
          if (allocation.earned.reduce((sum,value) => sum+value,0) !== paymentLedger.earned_amount
            || allocation.deferred.reduce((sum,value) => sum+value,0) !== paymentLedger.deferred_amount) throw new Error("商品分摊结果与原台账的已计或递延总额不一致");
          record.allocations.forEach((entry,index) => {
            const target = byLine.get(String(entry.orderLineId || entry.lineId));
            if (!target) throw new Error("原订单行缺失");
            if (originalAllocations && originalAllocations.get(target.orderLineId) !== allocation.earned[index]) throw new Error("推算分摊与原始收款审计的商品金额不一致，不能生成新依据");
            const values = { earned:allocation.earned[index],instantDeduction:allocation.deduction[index],walletCredit:allocation.wallet[index],deferred:allocation.deferred[index],recoveryApplied:allocation.recovery[index] };
            for (const [field,value] of Object.entries(values)) target[field] += value;
            target.eligibleBase += n(entry.commissionBase);
            corrections.push({ paymentEventKey:payment.commission_event_key,lineId:target.orderLineId,...values });
          });
        }
        const quantities = new Map();
        for (const returned of returns) for (const item of parse(returned.payload_json).items || []) {
          const lineId = String(item.sourceOrderLineId || "");
          if (!byLine.has(lineId)) throw new Error("退货行无法唯一对应原订单");
          quantities.set(lineId,n(quantities.get(lineId))+n(item.quantity));
        }
        const targets = [...byLine].map(([lineId,source]) => ({ lineId,...cumulativeReturnTarget(source,n(quantities.get(lineId)),rule) }));
        const desired = (field) => targets.reduce((sum,line) => sum+n(line[field]),0);
        const actual = (column) => -ledger.reduce((sum,entry) => sum+n(entry[column]),0);
        const earnedDelta = actual("earned_amount") - desired("earned");
        const instantDelta = actual("deduction_amount") - desired("instantDeduction");
        const walletDelta = desired("walletCredit") - actual("wallet_amount");
        const actualDeferred = actual("deferred_amount"), deferredDelta = actualDeferred - desired("deferred");
        const wallet = applyReturnWalletDelta({ availableBalance:n(account?.available_balance),recoveryBalance:n(account?.recovery_balance) },walletDelta);
        // Cross-period settled/debt channels need their immutable settlement evidence;
        // keep them in the manual queue rather than guessing the payment channel.
        if (ledger.some((entry) => entry.event_type === "recovery") || desired("recoveryApplied")) throw new Error("已跨期结算或追偿，需要核对兑现去向");
        proposal = { type:"commission-correction",money:Boolean(earnedDelta || instantDelta || wallet.balanceDelta || wallet.recoveryDelta || deferredDelta),
          customerId,customerName:customer.name,currencyCode:rule.currencyCode,ruleVersionId:rule.id,orderId:id,orderNo:source.order_no,
          before:{availableBalance:n(account?.available_balance),recoveryBalance:n(account?.recovery_balance),reversedAmount:actual("earned_amount")},
          after:{availableBalance:wallet.availableBalance,recoveryBalance:wallet.recoveryBalance,reversedAmount:desired("earned")},
          earnedDelta,instantDelta,walletLedgerDelta:-walletDelta,deferredDelta,balanceDelta:wallet.balanceDelta,recoveryDelta:wallet.recoveryDelta,
          returnCreditAdjustment:instantDelta,targets,corrections,reason:"按原始费率、付款快照和累计退货数量追加补正；原分录保持不变。" };
        if (!proposal.money) {
          if (!zeroFinancialCorrection(proposal)) throw new Error("核对提案含有未确认的金额或账户变化，不能作为金额不变的分摊核对");
          const fields={earned_amount:"earned",instant_amount:"instantDeduction",wallet_amount:"walletCredit",deferred_amount:"deferred",recovery_amount:"recoveryApplied"};
          const stateFields={quantity:"quantity",earned_amount:"earned",instant_amount:"instantDeduction",wallet_amount:"walletCredit",deferred_amount:"deferred",recovery_applied:"recoveryApplied",base_amount:"eligibleBase"};
          if (evidence.existingMetadata.corrections.some(existing => {
            const desired=corrections.find(entry => entry.paymentEventKey===existing.payment_event_key && entry.lineId===existing.order_line_id);
            return !desired || Object.entries(fields).some(([column,field]) => existing[column]!==desired[field]);
          }) || evidence.existingMetadata.targets.some(existing => {
            const desired=targets.find(entry => entry.lineId===existing.order_line_id);
            return !desired || Object.entries(stateFields).some(([column,field]) => existing[column]!==desired[field])
              || n(existing.component_amount)!==0 || n(existing.deferred_recovery_amount)!==0;
          })) throw new Error("已有商品分摊或退货累计依据与本次结果不同，请先核对历史执行记录");
          proposal.metadataOnly=true;
          proposal.reason="原收款、佣金台账和原始计算或审计已经核对一致；本次只登记商品分摊与退货累计依据，不新增佣金、财务分录或账户金额。";
        }
        reason = proposal.reason;
      } catch (error) { proposal = null; reason = `需要人工核对：${error.message}`; }
    } else if (kind === "duplicate") {
      evidence = { order:row(db,"sales_order",id) }; reason = "相同分钟、客户和金额也可能是合法多单，请核对原始业务凭证，不自动删除。";
    } else throw repairError("不支持的历史检查类别。");
    return { key,kind,evidence,proposal,reason };
  }
  function list(db, options = {}) {
    const pageSize = Math.min(50,Math.max(1,n(options.pageSize)||20));
    const sourceContext = {
      sourceRevision:n(scalar(db,"SELECT revision FROM dashboard_revision WHERE id=1",{},0)),
      sourceGeneration:String(scalar(db,"SELECT value FROM app_meta WHERE key='ledger_generation'",{},''))
    };
    if (options.module === "historicalRepairHistory") {
      const total=n(scalar(db,"SELECT COUNT(*) FROM historical_repair",{},0)),pageCount=Math.max(1,Math.ceil(total/pageSize)),page=Math.min(pageCount,Math.max(1,n(options.page)||1));
      return { ...sourceContext,total,pageCount,page,pageSize,rows:rows(db,"SELECT id,kind,status,created_at AS createdAt,applied_at AS appliedAt,actor,source_amount_format_version,json_extract(proposal_json,'$.currencyCode') AS sourceCurrencyCode,result_json FROM historical_repair ORDER BY created_at DESC LIMIT $limit OFFSET $offset",{$limit:pageSize,$offset:(page-1)*pageSize}).map(entry=>{const view=historicalRepairRecordView(entry,moneyFormatVersion(db,scalar));return {...view,result_json:undefined,
        ...(view.historicalMoneyStatus==='raw-only'?{originalResultJson:entry.result_json}:{})};}) };
    }
    const search = String(options.filters?.search || "").trim();
    const params = { $search:`%${search}%` };
    const where = pendingWhere;
    const total = n(scalar(db,`SELECT COUNT(*) FROM (${CANDIDATES}) ${where}`,params,0));
    const pageCount = Math.max(1,Math.ceil(total/pageSize)),page = Math.min(pageCount,Math.max(1,n(options.page)||1));
    const candidates = rows(db,`SELECT * FROM (${CANDIDATES}) ${where} ORDER BY kind,issueKey LIMIT $limit OFFSET $offset`,{...params,$limit:pageSize,$offset:(page-1)*pageSize});
    return { ...sourceContext,rows:candidates,total,page,pageSize,pageCount };
  }
  function persistCommissionMetadata(db, proposal, repairId, now) {
    for (const correction of proposal.corrections || []) db.run(`INSERT INTO commission_allocation_correction
      (payment_event_key,order_line_id,order_id,repair_id,earned_amount,instant_amount,wallet_amount,deferred_amount,recovery_amount)
      VALUES ($payment,$line,$order,$repair,$earned,$instant,$wallet,$deferred,$recovery)
      ON CONFLICT(payment_event_key,order_line_id) DO UPDATE SET repair_id=excluded.repair_id,earned_amount=excluded.earned_amount,
        instant_amount=excluded.instant_amount,wallet_amount=excluded.wallet_amount,deferred_amount=excluded.deferred_amount,recovery_amount=excluded.recovery_amount`, {
      $payment:correction.paymentEventKey,$line:correction.lineId,$order:correction.orderId || proposal.orderId,$repair:repairId,$earned:correction.earned,
      $instant:correction.instantDeduction,$wallet:correction.walletCredit,$deferred:correction.deferred,$recovery:correction.recoveryApplied
    });
    for (const target of proposal.targets || []) db.run(`INSERT INTO commission_return_state
      (order_id,order_line_id,algorithm_version,quantity,earned_amount,instant_amount,wallet_amount,deferred_amount,recovery_applied,base_amount,updated_at)
      VALUES ($order,$line,2,$quantity,$earned,$instant,$wallet,$deferred,$recovery,$base,$now)
      ON CONFLICT(order_id,order_line_id) DO UPDATE SET algorithm_version=2,quantity=excluded.quantity,earned_amount=excluded.earned_amount,
        instant_amount=excluded.instant_amount,wallet_amount=excluded.wallet_amount,deferred_amount=excluded.deferred_amount,
        recovery_applied=excluded.recovery_applied,base_amount=excluded.base_amount,updated_at=excluded.updated_at`, {
      $order:proposal.orderId,$line:target.lineId,$quantity:target.quantity,$earned:target.earned,$instant:target.instantDeduction,
      $wallet:target.walletCredit,$deferred:target.deferred,$recovery:target.recoveryApplied,$base:target.eligibleBase,$now:now
    });
    if (moneyFormatVersion(db, scalar) === 2) {
      // Metadata remains tied to its original order's currency and format.
      for (const correction of proposal.corrections || []) {
        const orderId = correction.orderId || proposal.orderId;
        const currency = scalar(db, 'SELECT money_currency_code FROM sales_order WHERE id=$id', { $id: orderId }, '');
        if (!currency) throw repairError('原订单币种证据缺失，不能保存佣金分摊补正。');
        db.run('UPDATE commission_allocation_correction SET money_currency_code=$currency,amount_format_version=2 WHERE payment_event_key=$payment AND order_line_id=$line',
          { $currency: currency, $payment: correction.paymentEventKey, $line: correction.lineId });
      }
      for (const target of proposal.targets || []) {
        const currency = scalar(db, 'SELECT money_currency_code FROM sales_order WHERE id=$id', { $id: proposal.orderId }, '');
        if (!currency) throw repairError('原订单币种证据缺失，不能保存佣金退货累计目标。');
        db.run('UPDATE commission_return_state SET money_currency_code=$currency,amount_format_version=2 WHERE order_id=$order AND order_line_id=$line',
          { $currency: currency, $order: proposal.orderId, $line: target.lineId });
      }
    }
  }
  function apply(db, diagnosis, repairId, actor, suffix = "") {
    const proposal = diagnosis.proposal;
    if (!proposal) throw repairError(diagnosis.reason);
    if (proposal.type === 'unpaid-return-reclassification') return returnSettlementRepair.apply(db, diagnosis, repairId, hooks.returnAccounts);
    if (proposal.type === 'unlinked-return-commission' && !proposal.money) {
      unlinkedReturnCommission.markReviewed(db, proposal.returnId, repairId);
      return { repaired: true, money: false, returnId: proposal.returnId, before: proposal.before, after: proposal.after };
    }
    if (proposal.type === "legacy-commission-backfill") return legacyCommissionBackfill.applyLegacyCommissionBackfill(db, proposal, repairId, actor, rows, scalar);
    if (proposal.type === "commission-setup-completion") return { repaired: true, money: false, ...hooks.completeBlockedCommissionSetup(db, proposal.versionId, actor) };
    if (["return-opening-currency", "return-evidence-resolution"].includes(proposal.type)) return hooks.returnAccounts.applyResolution(db, proposal, repairId);
    if (proposal.type === "derived-review") return {repaired:true,money:false,before:proposal.before,after:proposal.after,description:diagnosis.reason};
    if (proposal.type === "commission-batch") {
      const entries=proposal.entries.map((entry,index)=>apply(db,{...diagnosis,proposal:entry},repairId,actor,`-${index+1}`));
      return {repaired:true,money:true,before:proposal.before,after:proposal.after,recoveryOffset:proposal.recoveryOffset,entries};
    }
    if (proposal.type === "link") {
      const columns = Object.keys(proposal.fields);
      db.run(`UPDATE ${proposal.table} SET ${columns.map((column,index) => `${column}=$v${index}`).join(",")} WHERE id=$id`,
        { $id:proposal.id,...Object.fromEntries(columns.map((column,index) => [`$v${index}`,proposal.fields[column]])) });
      return { repaired:true,money:false,description:diagnosis.reason };
    }
    if (proposal.type === "commission-correction" && proposal.money === false) {
      if (proposal.metadataOnly !== true || !zeroFinancialCorrection(proposal)) throw repairError("核对提案含有未确认的金额变化或缺少已验证的分摊依据，请重新生成预览。");
      persistCommissionMetadata(db,proposal,repairId,new Date().toISOString());
      return {repaired:true,money:false,metadataOnly:true,recordedAllocationCount:(proposal.corrections || []).length,
        recordedTargetCount:(proposal.targets || []).length,before:proposal.before,after:proposal.after,description:diagnosis.reason};
    }
    if (proposal.returnCreditAdjustment) hooks.returnAccounts.initialize(db, proposal.customerId);
    const now = new Date().toISOString();
    let period = proposal.period || businessPeriod(now,proposal.businessTimeZone || "Africa/Lagos");
    while ((proposal.period ? ["closed"] : ["closed","reviewed"]).includes(String(scalar(db,"SELECT status FROM customer_commission_period WHERE period=$p",{$p:period},"open")))) period=nextNaturalMonth(period);
    const adjustmentNo = `HR-${now.slice(0,10).replaceAll("-","")}-${repairId}${suffix}`;
    const eventKey = `historical-repair:${repairId}${suffix}`;
    const rebuild = proposal.type === "account-rebuild";
    db.run(`INSERT INTO customer_commission_ledger (event_key,customer_id,customer_name_snapshot,period,event_type,occurred_at,
      order_id,order_no,rule_version_id,currency_code,base_amount,earned_amount,deduction_amount,wallet_amount,deferred_amount,
      balance_delta,recovery_delta,status,source_type,source_id,adjustment_reason,actor,created_at,payload_json)
      VALUES ($event,$customer,$name,$period,$eventType,$now,$orderId,$orderNo,$rule,$currency,$base,$earned,$instant,$wallet,$deferred,
      $balance,$recovery,'posted',$sourceType,$sourceId,$reason,$actor,$now,$payload)`, {
      $event:eventKey,$customer:proposal.customerId,$name:proposal.customerName,$period:period,$now:now,
      $eventType:proposal.eventType || "adjustment",
      $sourceType:proposal.ledgerSourceType || "historical_repair",$sourceId:proposal.ledgerSourceId || repairId,
      $base:n(proposal.baseAmount),
      $orderId:proposal.orderId || null,$orderNo:proposal.orderNo || null,$rule:proposal.ruleVersionId || null,$currency:proposal.currencyCode,
      $earned:n(proposal.earnedDelta),$instant:n(proposal.instantDelta),$wallet:n(proposal.walletLedgerDelta),$deferred:n(proposal.deferredDelta),
      $balance:rebuild?0:n(proposal.balanceDelta),$recovery:rebuild?0:n(proposal.recoveryDelta),$reason:proposal.reason,
      $actor:actor,$payload:JSON.stringify({ repairId,sourcePeriod:proposal.sourcePeriod,sourcePeriodDeltas:proposal.sourcePeriodDeltas,baseReclassification:Boolean(proposal.baseReclassification),before:proposal.before,after:proposal.after,returnCreditAdjustment:n(proposal.returnCreditAdjustment) })
    });
    const ledgerId=n(scalar(db,"SELECT last_insert_rowid()",{},0));
    db.run(`INSERT INTO customer_commission_adjustment (adjustment_no,customer_id,customer_name_snapshot,period,currency_code,amount,
      adjustment_type,source_type,source_id,rule_version_id,reason,actor,created_at,ledger_id,payload_json)
      VALUES ($no,$customer,$name,$period,$currency,$amount,'correction','historical_repair',$repair,$rule,$reason,$actor,$now,$ledger,$payload)`, {
      $no:adjustmentNo,$customer:proposal.customerId,$name:proposal.customerName,$period:period,$currency:proposal.currencyCode,$amount:n(proposal.earnedDelta),
      $repair:repairId,$rule:proposal.ruleVersionId || null,$reason:proposal.reason,$actor:actor,$now:now,$ledger:ledgerId,$payload:JSON.stringify(proposal)
    });
    setCustomerCommissionAccount(db,proposal.customerId,proposal.currencyCode,{...proposal.after,occurredAt:now,payload:{repairId}});
    if (proposal.returnCreditAdjustment) {
      hooks.returnAccounts.applyAdjustment(db, proposal.customerId, proposal.currencyCode, proposal.returnCreditAdjustment);
    }
    persistCommissionMetadata(db,proposal,repairId,now);
    if (proposal.type === 'unlinked-return-commission') unlinkedReturnCommission.markReviewed(db, proposal.returnId, repairId);
    return { repaired:true,money:proposal.money,adjustmentNo,ledgerId,period,currencyCode:proposal.currencyCode,before:proposal.before,after:proposal.after };
  }
  return { list,diagnose,apply,batchCandidates,batchRelation,batchSkipReason };
}
module.exports = { createHistoryRepairService };
