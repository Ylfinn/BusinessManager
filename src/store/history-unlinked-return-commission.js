'use strict';

const { addSafeIntegers } = require('../shared/money');

const candidateSql = `SELECT 'unlinked-return-commission:'||r.id AS issueKey,'unlinked-return-commission' AS kind,
  r.return_no AS businessNo,'无原单退货佣金来源待核对' AS title FROM return_order r
  WHERE COALESCE(r.source_order_no,'')='' AND COALESCE(r.deleted_at,'')='' AND (
    json_extract(r.payload_json,'$.commissionMigrationReviewRequired')=1 OR EXISTS(
      SELECT 1 FROM customer_commission_ledger l WHERE l.return_id=r.id AND l.event_type='legacy_return_reversal'
      AND l.earned_amount<0 AND l.status IN ('posted','settled'))) AND
    COALESCE(json_extract(r.payload_json,'$.returnCommissionReviewRepairId'),'')=''`;

function diagnose(db, id, rows) {
  const returned = rows(db, 'SELECT * FROM return_order WHERE id=$id', { $id: id })[0];
  const ledger = rows(db, 'SELECT * FROM customer_commission_ledger WHERE return_id=$id ORDER BY id', { $id: id });
  const customer = returned && rows(db, 'SELECT * FROM customer WHERE id=$id', { $id: returned.customer_id })[0];
  const record = JSON.parse(returned?.payload_json || '{}');
  const items = rows(db, 'SELECT * FROM return_order_item WHERE return_id=$id ORDER BY id', { $id: id });
  const currencies = [...new Set([returned?.money_currency_code, record.currencyCode, record.commissionCurrencyCode, ...ledger.map(entry => entry.currency_code)].filter(Boolean))];
  const evidence = { returned, ledger, customer, items };
  const failure = reason => ({ key: 'unlinked-return-commission:' + id, kind: 'unlinked-return-commission', evidence, proposal: null, reason });
  if (!returned || returned.source_order_no || returned.deleted_at || !customer || currencies.length !== 1) return failure('原单身份、有效状态或币种证据不足，请核对原始凭证。');
  if (record.returnCommissionReviewRepairId) return failure('该无原单退货已经核对，请查看原修复记录。');
  const merges = rows(db, "SELECT * FROM customer_commission_merge WHERE source_customer_id=$id AND status='completed'", { $id: customer.id });
  evidence.merges = merges;
  if (merges.length) return failure('客户已合并，请先核对原账户、接收账户及佣金归属。');
  const originalRecords = [record, ...(record.items || []), ...items.map(item => JSON.parse(item.payload_json || '{}'))];
  if (originalRecords.some(original => Number(original.commissionReversal) > 0 || original.commissionSettlement || original.commissionReversalSnapshot)) {
    return failure('原始单据保留了佣金冲销或结算记录，不能将其认定为费率推算，请核对原凭证。');
  }
  if (ledger.some(entry => entry.status !== 'posted' || entry.event_type !== 'legacy_return_reversal' || entry.order_id || entry.order_no
    || entry.earned_amount > 0 || entry.balance_delta || entry.recovery_delta || entry.wallet_amount || entry.deduction_amount
    || JSON.parse(entry.payload_json || '{}').migrated !== true)) return failure('存在非迁移冲销、已结算或实际账户变化，不能自动推断更正，请逐笔核对。');
  if (ledger.length > 1 || ledger.some(entry => {
    const metadata = JSON.parse(entry.payload_json || '{}');
    return entry.customer_id !== customer.id || entry.return_no !== returned.return_no
      || entry.source_type !== 'return_order' || entry.source_id !== returned.return_no
      || entry.deferred_amount !== entry.earned_amount || entry.base_amount > 0
      || metadata.preservedReversalAmount !== -entry.earned_amount || metadata.preservedBaseAmount !== -entry.base_amount;
  })) return failure('原迁移分录身份、保留金额或收益渠道证据不完整，请核对原始迁移凭证。');
  const settlements = rows(db, `SELECT * FROM customer_commission_payable_item WHERE ledger_id IN
    (SELECT id FROM customer_commission_ledger WHERE return_id=$id)`, { $id: id });
  evidence.settlements = settlements;
  if (settlements.length) return failure('原分录已纳入佣金应付凭证，请核对结算差额后使用受控更正，不得反推钱包变化。');
  const account = rows(db, 'SELECT * FROM customer_commission_account WHERE customer_id=$id AND currency_code=$currency', { $id: customer.id, $currency: currencies[0] })[0];
  evidence.account = account || null;
  const earnedDelta = ledger.reduce((total, entry) => addSafeIntegers(total, -entry.earned_amount), 0);
  const deferredDelta = ledger.reduce((total, entry) => addSafeIntegers(total, -entry.deferred_amount), 0);
  const balances = { availableBalance: Number(account?.available_balance || 0), recoveryBalance: Number(account?.recovery_balance || 0) };
  const reason = earnedDelta ? '现存原始单据没有佣金冲销或已赚权益凭证；请管理员核对原始资料，确认该迁移冲销无依据后，在当前可用账期追加等额反向更正，保留原分录，钱包不变。'
    : '确认无原单退货没有已发生的客户佣金权益；只登记核对依据，不新增佣金分录或修改客户余额。';
  return { key: 'unlinked-return-commission:' + id, kind: 'unlinked-return-commission', evidence, reason,
    proposal: { type: 'unlinked-return-commission', returnId: id, customerId: customer.id, customerName: customer.name,
      currencyCode: currencies[0], money: earnedDelta !== 0 || deferredDelta !== 0, earnedDelta, deferredDelta,
      baseAmount: ledger.reduce((total, entry) => addSafeIntegers(total, -entry.base_amount), 0), before: balances, after: balances,
      balanceDelta: 0, recoveryDelta: 0, instantDelta: 0, walletLedgerDelta: 0, returnCreditAdjustment: 0, reason } };
}

function markReviewed(db, id, repairId) {
  db.run(`UPDATE return_order SET payload_json=json_set(payload_json,'$.returnCommissionReviewRepairId',$repair,
    '$.commissionMigrationReviewRequired',json('false')) WHERE id=$id`, { $id: id, $repair: repairId });
}

module.exports = { candidateSql, diagnose, markReviewed };
