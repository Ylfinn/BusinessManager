const { createHash } = require('node:crypto');
const { moneyContext, addMinorAmounts, decimalToMinor } = require('../shared/money');
const { moneyFormatVersion } = require('./money-format');

const candidateSql = `SELECT 'return-settlement:' || r.id AS issueKey,'return-settlement' AS kind,r.return_no AS businessNo,
  '原单退货的欠款与退货余额待核对' AS title FROM return_order r JOIN sales_order o ON o.order_no=r.source_order_no
  WHERE COALESCE(r.deleted_at,'')='' AND COALESCE(o.deleted_at,'')='' AND o.status<>'已作废'
    AND (COALESCE(json_type(r.payload_json,'$.receivableReduction'),'')<>'integer' OR r.receivable_reduction<>json_extract(r.payload_json,'$.receivableReduction'))
  UNION ALL
  SELECT 'return-settlement:' || MIN(r.id),'return-settlement',o.order_no,'原订单累计退货冲减待核对'
    FROM return_order r JOIN sales_order o ON o.order_no=r.source_order_no
    WHERE COALESCE(r.deleted_at,'')='' AND COALESCE(o.deleted_at,'')='' AND o.status<>'已作废'
    GROUP BY r.source_order_no HAVING MAX(o.return_receivable_reduction)<>SUM(r.receivable_reduction)
      AND SUM(CASE WHEN COALESCE(json_type(r.payload_json,'$.receivableReduction'),'')<>'integer'
        OR r.receivable_reduction<>json_extract(r.payload_json,'$.receivableReduction') THEN 1 ELSE 0 END)=0`;

function legacyRegistrationDigest(record, currencyCode) {
  if (!record?.sourceOrderNo || !record.returnNo || !Number.isSafeInteger(record.id) || !Number.isSafeInteger(record.customerId)
    || !Number.isSafeInteger(record.deductionAmount) || record.deductionAmount <= 0) return null;
  return createHash('sha256').update(JSON.stringify(['v1:return-registration',record.id,record.returnNo,record.sourceOrderNo,
    record.customerId,currencyCode,record.deductionAmount])).digest('hex');
}

function diagnose(db, id, rows, scalar) {
  const returned = rows(db, "SELECT * FROM return_order WHERE id=$id AND COALESCE(deleted_at,'')=''", { $id: id })[0];
  const original = returned && rows(db, "SELECT * FROM sales_order WHERE order_no=$no AND COALESCE(deleted_at,'')=''", { $no: returned.source_order_no })[0];
  const evidence = { returned, original };
  const result = { key: 'return-settlement:' + id, kind: 'return-settlement', evidence, proposal: null };
  const review = reason => ({ ...result, reason: '需要人工核对：' + reason });
  if (!returned || !original || original.status === '已作废') return review('有效原单或退货已变化。');
  const record = JSON.parse(returned.payload_json), order = JSON.parse(original.payload_json);
  if (Object.hasOwn(record, 'receivableReduction') || returned.receivable_reduction || original.return_receivable_reduction) return review('已有应收冲减记录或汇总存在差异，不能重复分配。');
  if (!returned.customer_id || returned.customer_id !== original.customer_id || order.customerId !== original.customer_id || record.customerId !== returned.customer_id
    || record.id !== id || record.returnNo !== returned.return_no || record.sourceOrderNo !== original.order_no || order.orderNo !== original.order_no || order.id !== original.id) return review('客户、退货或原订单身份不一致。');
  const currencies = [...new Set([record.currencyCode, record.commissionCurrencyCode, order.currencyCode, original.commission_currency_code,
    original.money_currency_code, returned.money_currency_code].filter(Boolean))];
  try {
    if (currencies.length !== 1 || moneyContext(currencies[0]).currencyCode !== currencies[0]) return review('无法从原始单据确定同一币种。');
  } catch { return review('原始单据的币种无效。'); }
  const currencyCode = currencies[0];
  evidence.otherReturns = Number(scalar(db, "SELECT COUNT(*) FROM return_order WHERE source_order_no=$no AND id<>$id AND COALESCE(deleted_at,'')=''", { $no: original.order_no, $id: id }, 0));
  evidence.positivePayments = Number(scalar(db, `SELECT COUNT(*) FROM order_payment WHERE order_id=$id AND (amount<>0 OR cash_amount<>0 OR return_deduction<>0 OR commission_deduction<>0 OR commission_earned<>0)`, { $id: original.id }, 0));
  if (evidence.otherReturns || evidence.positivePayments || original.paid_amount !== 0 || order.paidAmount !== 0 || original.arrears_amount !== original.payable_amount) return review('存在付款、抵扣、多笔退货或欠款差异，请核对逐笔付款和商品分摊。');
  if (order.arrearsAmount !== original.arrears_amount || order.payableAmount !== original.payable_amount || !record.stockReturned) return review('原始订单金额或回库状态与关系记录不一致。');
  if (record.fundsSettlementVersion || record.offlineRefundAmount || record.offlineRefund || record.commissionBalanceRestored || record.commissionBenefitRetained || record.commissionReversal || returned.commission_reversal || returned.commission_recovery) return review('有退款或佣金兑现证据，不能按全欠退货处理。');
  evidence.lines = rows(db, `SELECT r.quantity,r.amount,r.unit_price AS unitPrice,r.source_order_line_id AS sourceLine,
    r.goods_id AS goodsId,o.quantity AS sold,o.amount AS originalAmount,o.goods_id AS originalGoodsId,o.line_id AS lineId
    FROM return_order_item r LEFT JOIN sales_order_item o ON o.order_id=$order AND o.line_id=r.source_order_line_id
    WHERE r.return_id=$id AND COALESCE(r.deleted_at,'')='' ORDER BY r.line_index`, { $order: original.id, $id: id });
  const amount = returned.deduction_amount;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount !== record.deductionAmount || amount > original.arrears_amount
    || amount !== record.grossReturnAmount || !evidence.lines.length || !Array.isArray(record.items) || record.items.length !== evidence.lines.length
    || order.pricingVersion === 2 || new Set(evidence.lines.map(line => line.lineId)).size !== evidence.lines.length
    || !evidence.lines.every((line, index) => line.lineId && line.goodsId && line.goodsId === line.originalGoodsId && line.quantity > 0
      && Number.isSafeInteger(line.quantity) && Number.isSafeInteger(line.sold) && line.quantity <= line.sold && Number.isSafeInteger(line.originalAmount)
      && line.originalAmount >= 0 && Number.isSafeInteger(line.amount) && line.amount >= 0
      && BigInt(line.originalAmount) * BigInt(line.quantity) === BigInt(line.sold) * BigInt(line.amount)
      && record.items[index].sourceOrderLineId === line.lineId && record.items[index].amount === line.amount && record.items[index].quantity === line.quantity)
    || addMinorAmounts(evidence.lines.map(line => line.amount)) !== amount) return review('原成交净价、商品数量与退货入账不能逐行唯一核对。');
  evidence.account = rows(db, `SELECT a.available_balance,s.status FROM customer_return_account a JOIN customer_return_account_state s
    ON s.customer_id=a.customer_id WHERE a.customer_id=$customer AND a.currency_code=$currency`, { $customer: returned.customer_id, $currency: currencyCode })[0];
  evidence.usedBalance = !!scalar(db, 'SELECT 1 FROM order_payment WHERE customer_id=$customer AND return_deduction<>0 LIMIT 1', { $customer: returned.customer_id }, 0);
  evidence.merged = !!scalar(db, 'SELECT 1 FROM customer_commission_merge WHERE source_customer_id=$customer OR target_customer_id=$customer LIMIT 1', { $customer: returned.customer_id }, 0);
  evidence.commission = !!scalar(db, `SELECT 1 FROM customer_commission_ledger WHERE order_id=$id AND
    (earned_amount<>0 OR balance_delta<>0 OR recovery_delta<>0 OR deferred_amount<>0 OR deduction_amount<>0) LIMIT 1`, { $id: original.id }, 0);
  evidence.funds = moneyFormatVersion(db, scalar) === 2 && !!scalar(db, `SELECT 1 FROM customer_fund_source WHERE customer_id=$customer AND source_kind='return_credit' LIMIT 1`, { $customer: returned.customer_id }, 0);
  evidence.closed = !!scalar(db, `SELECT 1 FROM customer_commission_period WHERE status IN ('closed','reviewed') AND (period=substr($returned,1,7) OR period=substr($ordered,1,7)) LIMIT 1`, { $returned: returned.return_date, $ordered: original.order_date }, 0);
  if (!evidence.account || evidence.account.status !== 'ready' || evidence.account.available_balance < amount || evidence.usedBalance || evidence.merged || evidence.funds || evidence.commission || evidence.closed) return review('余额已用、资金被冻结、客户合并、佣金或账期不能排除，请核对账户和原始凭证。');
  evidence.returnAudits = rows(db, "SELECT id,action,payload_json FROM audit_log WHERE entity_type='returns' AND entity_no=$no ORDER BY id LIMIT 2", { $no: returned.return_no });
  const audit = evidence.returnAudits.length === 1 ? JSON.parse(evidence.returnAudits[0].payload_json) : null;
  const sealed = audit?.afterJson && JSON.parse(audit.afterJson);
  const after = sealed || audit?.after;
  if (after && (audit.action !== '退货登记' || evidence.returnAudits[0].action !== '退货登记'
    || (audit.detail?.deductionAmount != null && audit.detail.deductionAmount !== after.deductionAmount)
    || (audit.detail?.grossReturnAmount != null && audit.detail.grossReturnAmount !== after.grossReturnAmount)
    || (sealed && audit.after && ['id','returnNo','sourceOrderNo','customerId','currencyCode','deductionAmount','grossReturnAmount','stockReturned'].some(field => sealed[field] !== audit.after[field])))) {
    return review('原始登记审计的金额、动作或单据副本有冲突。');
  }
  let auditAmount = after?.deductionAmount;
  if (moneyFormatVersion(db,scalar) === 2 && record.legacyRegistrationDigest) {
    if (record.legacyRegistrationDigest !== legacyRegistrationDigest(after, currencyCode)) return review('原始登记审计与迁移时封存的退货证据不一致。');
    auditAmount = decimalToMinor(String(auditAmount), currencyCode, { posting:false });
  }
  if (!after || after.id !== record.id || after.customerId !== record.customerId || after.sourceOrderNo !== record.sourceOrderNo || auditAmount !== amount
    || after.returnNo !== record.returnNo || !after.stockReturned) return review('缺少能证明原退货、入账金额及回库状态的唯一登记审计。');
  return { ...result, reason: '原单未实收，商品已回库。确认后将原退货账户入账转为原订单欠款冲减，不更改库存、付款或佣金。',
    proposal: { type: 'unpaid-return-reclassification', money: true, amount, customerId: returned.customer_id, currencyCode,
      before: { returnBalance: evidence.account.available_balance, arrearsAmount: original.arrears_amount },
      after: { returnBalance: evidence.account.available_balance - amount, arrearsAmount: original.arrears_amount - amount } } };
}

function apply(db, diagnosis, repairId, accounts) {
  const { returned, original } = diagnosis.evidence, { amount, customerId, currencyCode, before, after } = diagnosis.proposal;
  accounts.applyAdjustment(db, customerId, currencyCode, -amount);
  db.run(`UPDATE return_order SET deduction_amount=0,receivable_reduction=$amount,payload_json=json_set(payload_json,
    '$.returnSettlementVersion',1,'$.receivableReduction',$amount,'$.deductionAmount',0,'$.commissionBalanceRestored',0,
    '$.returnAccountCreditAmount',0,'$.offlineRefundAmount',0,'$.cashRefundableAmount',0,'$.paymentCoverage',json('[]'),'$.settlementRepairId',$repair) WHERE id=$id`,
  { $amount: amount, $repair: repairId, $id: returned.id });
  const status = original.financial_effective === 1 && after.arrearsAmount === 0 ? '已结清' : original.status;
  db.run(`UPDATE sales_order SET return_receivable_reduction=$amount,arrears_amount=$arrears,status=$status,payload_json=json_set(payload_json,
    '$.returnReceivableReduction',$amount,'$.arrearsAmount',$arrears,'$.status',$status) WHERE id=$id`, { $amount: amount, $arrears: after.arrearsAmount, $status: status, $id: original.id });
  return { repaired: true, money: true, before, after, currencyCode, description: diagnosis.reason };
}

module.exports = { candidateSql, diagnose, apply, legacyRegistrationDigest };
