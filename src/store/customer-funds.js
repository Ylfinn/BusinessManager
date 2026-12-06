const { createCustomerFundsSourceStore } = require("./customer-funds-sources");
const { checkedMinor, minorIntegerFromSql, moneyPolicy, formatMoneyAmount } = require("../shared/money");

const CUSTOMER_FUNDS_DOCUMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS customer_fund_opening (
  id TEXT PRIMARY KEY REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL UNIQUE REFERENCES customer_fund_source(id) ON DELETE RESTRICT,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  refundable INTEGER NOT NULL CHECK(refundable IN (0,1)),
  occurred_at TEXT NOT NULL,created_at TEXT NOT NULL,evidence TEXT NOT NULL,
  evidence_fingerprint TEXT NOT NULL,backup_hash TEXT NOT NULL,proposal_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_receipt (
  id TEXT PRIMARY KEY, receipt_no TEXT NOT NULL UNIQUE, operation_id TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL CHECK(currency_code='NGN'), amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  finance_transaction_id INTEGER NOT NULL REFERENCES finance_transaction(id) ON DELETE RESTRICT,
  occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, voucher TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(operation_id) REFERENCES customer_fund_operation(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS customer_fund_order_application (
  id INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  payment_id INTEGER NOT NULL REFERENCES order_payment(id) ON DELETE RESTRICT,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0), UNIQUE(operation_id,payment_id)
);
CREATE TABLE IF NOT EXISTS customer_refund (
  id TEXT PRIMARY KEY, refund_no TEXT NOT NULL UNIQUE, customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL CHECK(currency_code='NGN'), source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  recovery_offset_minor INTEGER NOT NULL DEFAULT 0 CHECK(recovery_offset_minor>=0 AND recovery_offset_minor%100=0),
  status TEXT NOT NULL CHECK(status IN ('draft','reserved','paid','cancelled')),
  reason TEXT NOT NULL, unsettled_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, paid_at TEXT,
  finance_transaction_id INTEGER REFERENCES finance_transaction(id) ON DELETE RESTRICT,
  voucher TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_customer_receipt_customer ON customer_receipt(customer_id,recorded_at,id);
CREATE INDEX IF NOT EXISTS idx_customer_refund_customer ON customer_refund(customer_id,status,created_at,id);
CREATE INDEX IF NOT EXISTS idx_fund_application_payment ON customer_fund_order_application(payment_id);
CREATE TABLE IF NOT EXISTS customer_fund_recovery_offset (
  id TEXT PRIMARY KEY REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','return_credit')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  refund_id TEXT UNIQUE REFERENCES customer_refund(id) ON DELETE RESTRICT,
  commission_ledger_id INTEGER NOT NULL UNIQUE REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_fund_correction (
  id TEXT PRIMARY KEY REFERENCES customer_fund_operation(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('receipt','refund')),
  customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  original_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  receipt_id TEXT UNIQUE REFERENCES customer_receipt(id) ON DELETE RESTRICT,
  refund_id TEXT UNIQUE REFERENCES customer_refund(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
  recovery_offset_minor INTEGER NOT NULL DEFAULT 0 CHECK(recovery_offset_minor>=0 AND recovery_offset_minor%100=0),
  finance_transaction_id INTEGER NOT NULL UNIQUE REFERENCES finance_transaction(id) ON DELETE RESTRICT,
  commission_ledger_id INTEGER UNIQUE REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,occurred_at TEXT NOT NULL,
  CHECK((kind='receipt' AND receipt_id IS NOT NULL AND refund_id IS NULL AND recovery_offset_minor=0)
    OR (kind='refund' AND refund_id IS NOT NULL AND receipt_id IS NULL))
);
`;

const ACTION_PERMISSIONS = Object.freeze({
  "customer-funds-read": ["accountDetails"],
  "desktop-customer-funds-receive": ["customerFundsReceive", "financeEntry"],
  "desktop-customer-funds-allocate": ["customerFundsAllocate", "orderMoney"],
  "desktop-customer-funds-refund-draft": ["customerFundsRefund"],
  "desktop-customer-funds-refund-reserve": ["customerFundsRefund"],
  "desktop-customer-funds-refund-cancel": ["customerFundsRefund"],
  "desktop-customer-funds-refund-pay": ["customerFundsRefund", "financeEntry"],
  "desktop-customer-funds-opening": ["customerFundsOpening"],
  "desktop-customer-funds-offset-recovery": ["customerFundsRefund"],
  "desktop-customer-funds-receipt-reverse": ["customerFundsCorrect", "financeEntry"],
  "desktop-customer-funds-refund-reverse": ["customerFundsCorrect", "customerFundsRefund", "financeEntry"]
});
function error(code, message) { throw Object.assign(new Error(message), { code, status: 409 }); }
function positiveMoney(value) {
  const amount = checkedMinor(value);
  if (amount <= 0 || amount % 100 !== 0) error("CUSTOMER_FUNDS_AMOUNT_INVALID", "客户资金金额必须为正的整奈拉。");
  return amount;
}
function createCustomerFundsService(db, { rows, scalar, postFinance, reverseFinance, collectOrder, offsetRecovery, reserveNumber, audit, enqueue, accountAccess, preview=false, backupEvidence=null }) {
  const meta = key => String(scalar(db, "SELECT value FROM app_meta WHERE key=$key", { $key: key }, ""));
  function authority(payload, action) {
    const user = rows(db, `SELECT u.id,u.username,u.status,u.role_id,r.scope,r.payload_json AS role_json FROM app_user u
      JOIN role r ON r.id=u.role_id WHERE u.id=$id`, { $id: payload.actorId })[0];
    if (!user || ["disabled", "inactive", "off", "0", "禁用", "停用"].includes(String(user.status || "").toLowerCase())) error("FORBIDDEN", "当前登录用户不能办理客户资金。");
    const admin = Number(meta("system_admin_role_id")) > 0 && user.role_id === Number(meta("system_admin_role_id"));
    const permissions = new Set(rows(db, "SELECT permission_code FROM role_permission WHERE role_id=$id", { $id: user.role_id }).map(row => row.permission_code));
    const required = ACTION_PERMISSIONS[action];
    if (!required || (!admin && required.some(permission => !permissions.has(permission)))) error("FORBIDDEN", "没有此客户资金操作权限。");
    const customer = rows(db, "SELECT id,name,sales_rep FROM customer WHERE id=$id", { $id: payload.customerId })[0];
    if (!customer) error("CUSTOMER_NOT_FOUND", "客户不存在。");
    if(require('./customer-funds-merge').ownerId(db,customer.id)!==customer.id)error('CUSTOMER_FUNDS_CUSTOMER_MERGED','客户已合并，请从有权限的目标客户资金账户办理或查询。');
    let salesScope=null;
    if (!admin && !["all", "全部", "全部数据"].includes(String(user.scope).toLowerCase())) {
      let role; try { role = JSON.parse(user.role_json); } catch { error("FORBIDDEN", "角色数据范围无效。"); }
      salesScope=(role.dataScopeSalesReps || []).map(value=>String(value).trim().toLowerCase());
      const selected = ["selected", "team", "本组", "团队", "指定销售代表", "self", "本人", "仅本人", "个人"].includes(String(user.scope).toLowerCase());
      if (!selected || !(role.dataScopeSalesReps || []).some(value => String(value).trim().toLowerCase() === String(customer.sales_rep).trim().toLowerCase())) error("FORBIDDEN", "客户不在当前授权范围。");
    }
    const actor = { id: user.id, username: user.username, roleId: user.role_id, admin, customer, permissions,salesScope,
      financeScope: { financeRoleId: admin ? 0 : user.role_id,
        allowedAccountIds: admin ? null : rows(db, "SELECT account_id FROM finance_account_scope WHERE role_id=$id", { $id: user.role_id }).map(row => row.account_id) } };
    if (payload.accountId) accountAccess(payload.accountId, actor.financeScope);
    return actor;
  }
  function obligations(customerId) {
    const canonical=require('./customer-commission').commissionCustomerCanonicalCteDefinitions();
    return {
      arrears: minorIntegerFromSql(scalar(db, `WITH RECURSIVE ${canonical} SELECT CAST(COALESCE(SUM(s.arrears_amount),0) AS TEXT) FROM sales_order s
        LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId=s.customer_id WHERE COALESCE(cc.canonicalCustomerId,s.customer_id)=$id
        AND COALESCE(s.deleted_at,'')='' AND COALESCE(NULLIF(s.money_currency_code,''),s.commission_currency_code)='NGN'`, { $id: customerId }, "0")),
      recovery: Number(scalar(db, "SELECT recovery_balance FROM customer_commission_account WHERE customer_id=$id AND currency_code='NGN'", { $id: customerId }, 0))
    };
  }
  function assertRefundDecision(actor, reason,offset=0) {
    const debts = obligations(actor.customer.id);
    if(offset>0 && (!actor.admin || offset>debts.recovery))error('CUSTOMER_RECOVERY_OFFSET_INVALID','抵消追偿须由管理员确认，且不能超过当前追偿账户余额。');
    if ((debts.arrears > 0 || debts.recovery > offset) && (!actor.admin || !String(reason || "").trim())) {
      error("CUSTOMER_REFUND_DEBT_CONFIRMATION", "客户尚有欠款或佣金追偿，请管理员核对并填写本次不抵债的原因。");
    }
  }
  function openingProposal(payload,actor=authority(payload,'desktop-customer-funds-opening'),requireConfirmation=!preview) {
    if(!actor.admin)error('FORBIDDEN','历史客户资金期初必须由管理员核对确认。');
    const amount=positiveMoney(payload.amount),kind=payload.sourceKind || 'prepayment';
    if(!['prepayment','return_credit'].includes(kind))error('CUSTOMER_FUNDS_OPENING_INVALID','期初来源无效。');
    const evidence=String(payload.evidence || '').trim();
    if(evidence.length<3 || evidence.length>1000)error('CUSTOMER_FUNDS_OPENING_INVALID','请填写已核对的期初凭证或对账依据（3–1000字）。');
    const occurredAt=require('../shared/business-time').businessInstant(payload.receivedAt,meta('commission_business_time_zone') || 'Africa/Lagos');
    if(occurredAt>new Date().toISOString())error('CUSTOMER_FUNDS_OPENING_INVALID','期初来源日期不能在未来。');
    const refundable=kind==='prepayment' || payload.refundable===true || payload.refundable===1;
    const account=rows(db,"SELECT a.available_balance,s.status FROM customer_return_account a JOIN customer_return_account_state s ON s.customer_id=a.customer_id WHERE a.customer_id=$id AND a.currency_code='NGN'",{$id:actor.customer.id})[0];
    const tracked=minorIntegerFromSql(scalar(db,"SELECT CAST(COALESCE(SUM(available_minor+reserved_minor),0) AS TEXT) FROM customer_fund_source WHERE customer_id=$id AND source_kind='return_credit'",{$id:actor.customer.id},'0'));
    const untracked=(account?.available_balance || 0)-tracked;
    if(kind==='return_credit' && (account?.status!=='ready' || untracked<amount))error('CUSTOMER_FUNDS_OPENING_EXCESS','承接金额不能超过已经核对的、尚无来源分配的退货账户余额。');
    const revision=Number(scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0));
    const proposal={customerId:actor.customer.id,sourceKind:kind,amountMinor:amount,refundable,occurredAt,evidence,revision,
      ...(kind==='return_credit'?{untrackedReturnMinor:untracked}:{})};
    const fingerprint=require('./business-backup').checksum(proposal);
    if(requireConfirmation && (payload.confirmed!==true || payload.evidenceFingerprint!==fingerprint))error('CUSTOMER_FUNDS_OPENING_REVIEW_REQUIRED','请先预览当前期初和余额，确认后再登记。');
    return {...proposal,evidenceFingerprint:fingerprint};
  }
  function mutate(action, payload) {
    let actor = authority(payload, action);
    const now = new Date().toISOString();
    const sources = createCustomerFundsSourceStore(db, { rows, scalar,
      authorize() { actor = authority(payload, action); },
      assertRevision() {
        if (!Number.isSafeInteger(payload.expectedLedgerRevision) || payload.expectedLedgerRevision !== Number(scalar(db, "SELECT revision FROM dashboard_revision WHERE id=1", {}, 0))) {
          error("REVISION_CONFLICT", "账本已变化，请刷新客户资金页面后重试。");
        }
      }
    });
    const { requestId, ledgerGeneration, expectedLedgerRevision, actorId, actorUsername, actor: ignoredActor, evidenceFingerprint, confirmed, ...requestPayload } = payload;
    const response = sources.execute(action, { requestId, payload: requestPayload }, { actorId: actor.id, customerId: actor.customer.id,
      currencyCode: "NGN", ledgerGeneration, now }, (sourceApi, operation) => {
      let result;
      function allocateOrders(applications, restrictedSourceId = null, restrictedAvailable = null, receipt = null) {
        if (!Array.isArray(applications) || applications.length > 100) error("CUSTOMER_FUNDS_ORDERS_INVALID", "一次最多分配 100 张订单。");
        const seen = new Set();
        return applications.map(application => {
          const no = String(application.orderNo || "").trim();
          if (!no || seen.has(no)) error("CUSTOMER_FUNDS_ORDERS_INVALID", "订单编号缺失或重复。"); seen.add(no);
          const amount = positiveMoney(application.amount);
          const extraPrepayment = receipt && application.prepaymentDeduction ? positiveMoney(application.prepaymentDeduction) : 0;
          const order = rows(db, "SELECT customer_id,sales_rep,commission_currency_code,money_currency_code FROM sales_order WHERE order_no=$no AND COALESCE(deleted_at,'')=''", { $no: no })[0];
          if (!order || require('./customer-funds-merge').ownerId(db,order.customer_id) !== actor.customer.id || (order.money_currency_code || order.commission_currency_code) !== "NGN") error("CUSTOMER_FUNDS_ORDER_SCOPE", "订单与客户资金的客户或币种不一致。");
          if(actor.salesScope && !actor.salesScope.includes(String(order.sales_rep).trim().toLowerCase()))error('CUSTOMER_FUNDS_ORDER_SCOPE','订单不在当前角色的销售数据范围。');
          const available = receipt ? minorIntegerFromSql(scalar(db, `SELECT CAST(COALESCE(SUM(available_minor),0) AS TEXT) FROM customer_fund_source
            WHERE customer_id=$customer AND source_kind='prepayment' AND id<>$current`, { $customer: actor.customer.id, $current: restrictedSourceId }, "0"))
            : (sources.summary(actor.customer.id).find(row => row.sourceKind === "prepayment")?.availableMinor || 0);
          const payment = collectOrder(no, { cashAmount: receipt ? amount : 0, prepaymentDeduction: receipt ? extraPrepayment : amount,
            returnDeduction: application.returnDeduction || 0, commissionDeduction: application.commissionDeduction || 0 }, actor, now, available, receipt);
          const allocations = sourceApi.allocate(amount, { sourceIds: restrictedSourceId ? [restrictedSourceId] : null,
            targetType: "order_payment", targetId: String(payment.paymentId) });
          if (extraPrepayment) allocations.push(...sourceApi.allocate(extraPrepayment, { excludeSourceId: restrictedSourceId,
            targetType: "order_payment", targetId: String(payment.paymentId) }));
          if (restrictedAvailable !== null) restrictedAvailable -= amount;
          db.run("INSERT INTO customer_fund_order_application(operation_id,payment_id,customer_id,amount_minor) VALUES($op,$payment,$customer,$amount)", {
            $op: operation.id, $payment: payment.paymentId, $customer: actor.customer.id, $amount: amount + extraPrepayment });
          return { orderNo: no, paymentId: payment.paymentId, amountMinor: amount + extraPrepayment, fundingKind: receipt ? "receipt" : "prepayment", remainingMinor: payment.remaining,
            cashAmountMinor: payment.paymentRecord.cashAmount || 0, prepaymentDeductionMinor: payment.paymentRecord.prepaymentDeduction || 0,
            returnDeductionMinor: payment.paymentRecord.returnDeduction || 0, commissionBalanceDeductionMinor: payment.paymentRecord.commissionBalanceDeduction || 0,
            orderSettlementMinor: payment.paymentRecord.amount, commissionEarnedMinor: payment.paymentRecord.commissionEarned || 0, automaticCommissionDeductionMinor: payment.paymentRecord.commissionAutoDeduction || 0,
            commissionWalletMinor: payment.paymentRecord.commissionWalletCredit || 0, allocations };
        });
      }
      if(['desktop-customer-funds-receipt-reverse','desktop-customer-funds-refund-reverse'].includes(action)) {
        const kind=action.endsWith('receipt-reverse')?'receipt':'refund',reason=String(payload.reason || '').trim();
        if(!reason || reason.length>500)error('CUSTOMER_FUNDS_CORRECTION_REASON','请填写已核对的更正原因（最多500字）。');
        const id=kind==='receipt'?payload.receiptId:payload.refundId;
        const original=rows(db,`SELECT * FROM customer_${kind} WHERE id=$id AND customer_id=$customer`,{$id:id,$customer:actor.customer.id})[0];
        if(!original || (kind==='refund' && original.status!=='paid'))error('CUSTOMER_FUNDS_CORRECTION_SOURCE','只能更正本客户已经登记的收款或已支付退款。');
        if(scalar(db,`SELECT 1 FROM customer_fund_correction WHERE ${kind}_id=$id`,{$id:id},0))error('CUSTOMER_FUNDS_ALREADY_CORRECTED','该笔登记已经更正，不能重复冲回。');
        const recovery=kind==='refund'?original.recovery_offset_minor:0;
        let ledgerId=null;
        if(kind==='receipt') {
          const source=rows(db,"SELECT * FROM customer_fund_source WHERE origin_type='receipt' AND origin_id=$id",{$id:id})[0];
          if(!source || source.available_minor!==original.amount_minor || source.reserved_minor!==0)error('CUSTOMER_FUNDS_CORRECTION_IN_USE','原收款已有核销、退款、抵债或预占，请先处理对应分配。');
          sourceApi.allocate(original.amount_minor,{sourceIds:[source.id],targetType:'receipt_correction',targetId:operation.id});
        } else {
          if(recovery) {
            const offset=rows(db,`SELECT o.*,l.period FROM customer_fund_recovery_offset o JOIN customer_commission_ledger l ON l.id=o.commission_ledger_id WHERE o.refund_id=$id`,{$id:id})[0];
            if(!actor.admin || !offset || offset.amount_minor!==recovery)error('CUSTOMER_FUNDS_CORRECTION_RECOVERY','含追偿抵消的退款更正必须由管理员核对原记录。');
            if(scalar(db,'SELECT status FROM customer_commission_period WHERE period=$period',{$period:offset.period},'open')==='closed')error('CUSTOMER_FUNDS_CORRECTION_PERIOD','原追偿抵消账期已关闭，请先重开。');
            ledgerId=offsetRecovery(recovery,actor,operation.id,reason,true);
          }
          sourceApi.reverseRefund(original.id,operation.id);
          if(original.source_kind==='return_credit')require('./return-funds').postReturnCreditRefund(db,{rows,scalar},actor.customer.id,-checkedMinor(BigInt(original.amount_minor)+BigInt(recovery)),now);
        }
        const transaction=reverseFinance(original.finance_transaction_id,actor,operation.id,reason,kind);
        db.run(`INSERT INTO customer_fund_correction(id,kind,customer_id,original_customer_id,receipt_id,refund_id,amount_minor,recovery_offset_minor,finance_transaction_id,commission_ledger_id,reason,occurred_at)
          VALUES($id,$kind,$customer,$customer,$receipt,$refund,$amount,$recovery,$transaction,$ledger,$reason,$now)`,{
          $id:operation.id,$kind:kind,$customer:actor.customer.id,$receipt:kind==='receipt'?id:null,$refund:kind==='refund'?id:null,
          $amount:original.amount_minor,$recovery:recovery,$transaction:transaction.id,$ledger:ledgerId,$reason:reason,$now:now});
        result={correctionId:operation.id,correctedKind:kind,amountMinor:original.amount_minor,recoveryOffsetMinor:recovery,
          financeTransactionId:transaction.id,accountName:transaction.accountNameSnapshot};
      } else if(action==='desktop-customer-funds-opening') {
        const proposal=openingProposal(payload,actor);
        if(!preview && !backupEvidence?.hash)error('CUSTOMER_FUNDS_OPENING_BACKUP_REQUIRED','期初登记前必须完成可信数据库备份。');
        const source=sourceApi.createSource({amountMinor:proposal.amountMinor,sourceKind:proposal.sourceKind,refundable:proposal.refundable,
          occurredAt:proposal.occurredAt,originType:'opening',originId:operation.id});
        const {evidenceFingerprint:proof,...reviewedProposal}=proposal;
        db.run(`INSERT INTO customer_fund_opening(id,source_id,customer_id,source_kind,amount_minor,refundable,occurred_at,created_at,evidence,evidence_fingerprint,backup_hash,proposal_json)
          VALUES($id,$source,$customer,$kind,$amount,$refundable,$occurred,$now,$evidence,$fingerprint,$backup,$proposal)`,{
          $id:operation.id,$source:source.id,$customer:actor.customer.id,$kind:proposal.sourceKind,$amount:proposal.amountMinor,$refundable:proposal.refundable?1:0,
          $occurred:proposal.occurredAt,$now:now,$evidence:proposal.evidence,$fingerprint:proof,$backup:backupEvidence?.hash || 'preview-rolled-back',$proposal:JSON.stringify(reviewedProposal)});
        result={openingId:operation.id,sourceId:source.id,openingAmountMinor:proposal.amountMinor,sourceKind:proposal.sourceKind,
          evidenceFingerprint:proposal.evidenceFingerprint,refundable:proposal.refundable,bankChanged:false};
      } else if(action==='desktop-customer-funds-offset-recovery') {
        const amount=positiveMoney(payload.amount),kind=payload.sourceKind || 'prepayment',reason=String(payload.reason || '').trim();
        if(!actor.admin || !['prepayment','return_credit'].includes(kind) || !reason || amount>obligations(actor.customer.id).recovery)error('CUSTOMER_RECOVERY_OFFSET_INVALID','请管理员核对资金来源、追偿余额和抵消原因。');
        const ledgerId=offsetRecovery(amount,actor,operation.id,reason);
        sourceApi.allocate(amount,{sourceKind:kind,targetType:'commission_recovery',targetId:operation.id});
        if(kind==='return_credit')require('./return-funds').postReturnCreditRefund(db,{rows,scalar},actor.customer.id,amount,now);
        db.run('INSERT INTO customer_fund_recovery_offset(id,customer_id,original_customer_id,source_kind,amount_minor,commission_ledger_id,reason,created_at) VALUES($id,$customer,$customer,$kind,$amount,$ledger,$reason,$now)',{
          $id:operation.id,$customer:actor.customer.id,$kind:kind,$amount:amount,$ledger:ledgerId,$reason:reason,$now:now});
        result={recoveryOffsetMinor:amount,bankChanged:false};
      } else if (action === "desktop-customer-funds-receive") {
        const amount = positiveMoney(payload.amount);
        let manualTransaction = null;
        if (payload.manualTransactionId !== undefined) {
          if (!actor.admin && !actor.permissions.has("customerFundsCorrect")) error("FORBIDDEN", "更正普通收入为客户预收款需要客户资金更正权限。");
          if (!Number.isSafeInteger(payload.manualTransactionId) || payload.manualTransactionId <= 0) error("CUSTOMER_RECEIPT_MANUAL_INVALID", "请选择有效的原资金流水。");
          manualTransaction = rows(db, "SELECT * FROM finance_transaction WHERE id=$id", { $id: payload.manualTransactionId })[0];
          if (!manualTransaction || manualTransaction.status !== "posted" || manualTransaction.source_type !== "manual" || manualTransaction.transaction_type !== "income"
            || manualTransaction.currency !== "NGN" || manualTransaction.amount !== amount || manualTransaction.account_id !== Number(payload.accountId)
            || rows(db, "SELECT 1 FROM finance_transaction WHERE reversal_of_id=$id", { $id: payload.manualTransactionId }).length
            || payload.orderAllocations?.length || !String(payload.reason || "").trim()) {
            error("CUSTOMER_RECEIPT_MANUAL_INVALID", "原流水已处理或账户金额不一致；请刷新后核对原收入与客户归属，不能重复登记。");
          }
        }
        if (payload.orderAllocations?.length && !actor.admin) {
          const allowed = rows(db, "SELECT permission_code FROM role_permission WHERE role_id=$id", { $id: actor.roleId }).map(row => row.permission_code);
          if (!["customerFundsAllocate", "orderMoney"].every(permission => allowed.includes(permission))) error("FORBIDDEN", "同时分配订单还需要预收核销和订单收款权限。");
        }
        const transaction = postFinance({ accountId: payload.accountId, amount, direction: "income", occurredAt: manualTransaction?.occurred_at || payload.receivedAt || now,
          sourceType: "customer_receipt", sourceId: operation.id, reason: "客户预收款到账", voucher: payload.voucher }, actor);
        if (manualTransaction) {
          reverseFinance(manualTransaction.id, actor, operation.id,
            `普通收入 ${manualTransaction.transaction_no} 更正为 ${actor.customer.name} 的预收款：${String(payload.reason).trim()}`, "manual-receipt");
          db.run("UPDATE finance_transaction SET status='reversed',payload_json=json_set(payload_json,'$.status','reversed') WHERE id=$id", { $id: manualTransaction.id });
        }
        const receiptNo = reserveNumber("CR", transaction.occurredAt);
        db.run(`INSERT INTO customer_receipt(id,receipt_no,operation_id,customer_id,original_customer_id,currency_code,amount_minor,finance_transaction_id,occurred_at,recorded_at,voucher)
          VALUES($id,$no,$id,$customer,$customer,'NGN',$amount,$transaction,$occurred,$now,$voucher)`, { $id: operation.id, $no: receiptNo,
          $customer: actor.customer.id, $amount: amount, $transaction: transaction.id, $occurred: transaction.occurredAtUtc, $now: now, $voucher: String(payload.voucher || "") });
        const source = sourceApi.createSource({ amountMinor: amount, sourceKind: "prepayment", refundable: true,
          occurredAt: transaction.occurredAtUtc, originType: "receipt", originId: operation.id });
        result = { receiptId: operation.id, receiptNo, receivedMinor: amount, financeTransactionId: transaction.id, accountName: transaction.accountNameSnapshot,
          ...(manualTransaction ? { reclassifiedTransactionId: manualTransaction.id, reclassifiedTransactionNo: manualTransaction.transaction_no, bankChanged: false } : {}),
          applications: allocateOrders(payload.orderAllocations || [], source.id, amount, { ...transaction, receiptId: operation.id }) };
      } else if (action === "desktop-customer-funds-allocate") {
        if (!payload.orderAllocations?.length) error("CUSTOMER_FUNDS_ORDERS_INVALID", "请选择待核销订单。");
        result = { applications: allocateOrders(payload.orderAllocations) };
      } else if (action === "desktop-customer-funds-refund-draft") {
        const amount = positiveMoney(payload.amount), kind = payload.sourceKind || "prepayment";
        const recoveryOffset=payload.recoveryOffset?positiveMoney(payload.recoveryOffset):0;
        if (!["prepayment", "return_credit"].includes(kind) || !String(payload.reason || "").trim()) error("CUSTOMER_REFUND_INVALID", "请选择退款来源并填写原因。");
        assertRefundDecision(actor, payload.unsettledReason,recoveryOffset);
        const no = reserveNumber("RF", now);
        db.run(`INSERT INTO customer_refund(id,refund_no,customer_id,original_customer_id,currency_code,source_kind,amount_minor,recovery_offset_minor,status,reason,unsettled_reason,created_at,updated_at)
          VALUES($id,$no,$customer,$customer,'NGN',$kind,$amount,$offset,'draft',$reason,$unsettled,$now,$now)`, { $id: operation.id, $no: no,
          $customer: actor.customer.id, $kind: kind, $amount: amount,$offset:recoveryOffset,$reason: payload.reason, $unsettled: String(payload.unsettledReason || ""), $now: now });
        result = { refundId: operation.id, refundNo: no, status: "draft", amountMinor: amount,recoveryOffsetMinor:recoveryOffset };
      } else {
        const refund = rows(db, "SELECT * FROM customer_refund WHERE id=$id AND customer_id=$customer", { $id: payload.refundId, $customer: actor.customer.id })[0];
        if (!refund) error("CUSTOMER_REFUND_NOT_FOUND", "退款单不存在或不属于当前客户。");
        if (action === "desktop-customer-funds-refund-reserve") {
          if (refund.status !== "draft") error("CUSTOMER_REFUND_STATE", "只有草稿可以进入待处理状态。");
          assertRefundDecision(actor, refund.unsettled_reason,refund.recovery_offset_minor);
          sourceApi.reserve(refund.id, checkedMinor(BigInt(refund.amount_minor)+BigInt(refund.recovery_offset_minor)), { sourceKind: refund.source_kind,nonCashAmount:refund.recovery_offset_minor });
          db.run("UPDATE customer_refund SET status='reserved',updated_at=$now WHERE id=$id", { $id: refund.id, $now: now });
          result = { refundId: refund.id, status: "reserved", amountMinor:refund.amount_minor, recoveryOffsetMinor:refund.recovery_offset_minor };
        } else if (action === "desktop-customer-funds-refund-cancel") {
          if (!["draft", "reserved"].includes(refund.status)) error("CUSTOMER_REFUND_STATE", "已支付退款不能直接取消，请办理联动更正。");
          if (refund.status === "reserved") sourceApi.finishReservation(refund.id, "released");
          db.run("UPDATE customer_refund SET status='cancelled',updated_at=$now WHERE id=$id", { $id: refund.id, $now: now });
          result = { refundId: refund.id, status: "cancelled", amountMinor:refund.amount_minor, recoveryOffsetMinor:refund.recovery_offset_minor };
        } else if (action === "desktop-customer-funds-refund-pay") {
          if (refund.status !== "reserved") error("CUSTOMER_REFUND_STATE", "请先确认退款并预占对应来源。");
          assertRefundDecision(actor, refund.unsettled_reason,refund.recovery_offset_minor);
          const paidAt = require("../shared/business-time").businessInstant(payload.paidAt || now, meta("commission_business_time_zone") || "Africa/Lagos");
          const newestSource = scalar(db, `SELECT MAX(s.occurred_at) FROM customer_fund_movement m JOIN customer_fund_source s ON s.id=m.source_id
            WHERE m.target_type IN ('refund','refund_recovery') AND m.target_id=$id AND m.movement_kind='reserve'`, { $id: refund.id }, "");
          if (paidAt > now || !newestSource || paidAt < newestSource) error("CUSTOMER_REFUND_DATE_INVALID", "实际退款时间不能在未来，也不能早于对应资金来源；同日请填写实际时间。");
          const transaction = postFinance({ accountId: payload.accountId, amount: refund.amount_minor, direction: "expense", occurredAt: paidAt,
            sourceType: "customer_refund", sourceId: refund.id, reason: refund.reason, voucher: payload.voucher }, actor);
          if(refund.recovery_offset_minor) {
            const ledgerId=offsetRecovery(refund.recovery_offset_minor,actor,operation.id,refund.reason);
            db.run('INSERT INTO customer_fund_recovery_offset(id,customer_id,original_customer_id,source_kind,amount_minor,refund_id,commission_ledger_id,reason,created_at) VALUES($id,$customer,$customer,$kind,$amount,$refund,$ledger,$reason,$now)',{
              $id:operation.id,$customer:actor.customer.id,$kind:refund.source_kind,$amount:refund.recovery_offset_minor,$refund:refund.id,$ledger:ledgerId,$reason:refund.reason,$now:now});
          }
          if (refund.source_kind === "return_credit") require("./return-funds").postReturnCreditRefund(db, { rows, scalar }, actor.customer.id, checkedMinor(BigInt(refund.amount_minor)+BigInt(refund.recovery_offset_minor)), now);
          sourceApi.finishReservation(refund.id, "consumed");
          db.run("UPDATE customer_refund SET status='paid',updated_at=$now,paid_at=$paid,finance_transaction_id=$transaction,voucher=$voucher WHERE id=$id", {
            $id: refund.id, $now: now, $paid: transaction.occurredAtUtc, $transaction: transaction.id, $voucher: String(payload.voucher || "") });
          result = { refundId: refund.id, status: "paid", paidMinor: refund.amount_minor,recoveryOffsetMinor:refund.recovery_offset_minor,financeTransactionId: transaction.id, accountName: transaction.accountNameSnapshot };
        } else error("CUSTOMER_FUNDS_ACTION_UNSUPPORTED", "客户资金动作不受支持。");
      }
      audit(action, actor, { ...result, operationId: operation.id });
      const revision = enqueue(action, result);
      return { ...result, ledgerRevision: revision };
    });
    return { ...response, customer: { id: actor.customer.id, name: actor.customer.name }, currencyCode: "NGN", amountFormatVersion: 2, amountEncoding: "minor-integer",
      ledgerRevision: Number(scalar(db, "SELECT revision FROM dashboard_revision WHERE id=1", {}, 0)) };
  }
  function read(options = {}) {
    if (meta("amount_format_version") !== "2") error("CUSTOMER_FUNDS_FORMAT_REQUIRED", "客户资金功能需要完成金额升级。");
    const actor = authority({ actorId: options.actorUserId, customerId: options.filters?.customerId }, "customer-funds-read");
    return readAccounts(actor,options);
  }
  function readMobile(options={}) {
    if(meta('amount_format_version')!=='2') error('CUSTOMER_FUNDS_FORMAT_REQUIRED','客户资金功能需要完成金额升级。');
    if(options.actor?.type!=='customer' || !Number.isSafeInteger(options.actor.id)) error('FORBIDDEN','移动客户只能查看本人客户资金。');
    const customer=rows(db,'SELECT id,name,payload_json FROM customer WHERE id=$id',{$id:options.actor.id})[0];
    if(!customer || JSON.parse(customer.payload_json).mobileEnabled===false)error('FORBIDDEN','当前客户账号已失效。');
    const result=readAccounts({customer,admin:false,permissions:new Set()}, {...options,filters:{view:options.filters?.view==='refunds'?'refunds':'movements'}});
    delete result.accounts;delete result.permissions;delete result.ledgerRevision;
    return {...result,readOnly:true};
  }
  function readAccounts(actor,options) {
    if (options.filters?.view === "orders") {
      if (!actor.admin && !["customerFundsAllocate", "orderMoney"].every(permission => actor.permissions.has(permission))) error("FORBIDDEN", "没有查看待核销订单的权限。");
      const scoped=Object.fromEntries((actor.salesScope || []).map((value,index)=>['$rep'+index,value]));
      const scopeSql=actor.salesScope?` AND lower(trim(s.sales_rep)) IN (${Object.keys(scoped).join(',')})`:'';
      const records = rows(db, `WITH RECURSIVE ${require('./customer-commission').commissionCustomerCanonicalCteDefinitions()}
        SELECT s.order_no,s.arrears_amount FROM sales_order s LEFT JOIN commission_customer_canonical cc ON cc.sourceCustomerId=s.customer_id
        WHERE COALESCE(cc.canonicalCustomerId,s.customer_id)=$id AND COALESCE(s.deleted_at,'')=''
        AND s.arrears_amount>0 AND COALESCE(NULLIF(s.money_currency_code,''),s.commission_currency_code)='NGN'
        AND s.order_no LIKE $query ${scopeSql} ORDER BY s.order_date,s.id LIMIT 100`, { $id: actor.customer.id, $query: `%${String(options.filters?.search || "")}%`,...scoped });
      return { rows: records.map(row => ({ orderNo: row.order_no, arrearsAmount: formatMoneyAmount(row.arrears_amount, "NGN", "cash") })), amountEncoding: "decimal", amountFormatVersion: 2 };
    }
    const customerId = actor.customer.id, params = { $customer: customerId };
    const cash = value => formatMoneyAmount(minorIntegerFromSql(value ?? 0), "NGN", "cash");
    const balances = rows(db, `SELECT source_kind,CAST(SUM(available_minor) AS TEXT) AS available,CAST(SUM(reserved_minor) AS TEXT) AS reserved
      FROM customer_fund_source WHERE customer_id=$customer GROUP BY source_kind`, params);
    const prepayment = balances.find(row => row.source_kind === "prepayment") || {};
    const refundView = options.filters?.view === "refunds";
    const receiptView = options.filters?.view === 'receipts';
    const total = Number(scalar(db, receiptView ? 'SELECT COUNT(*) FROM customer_receipt WHERE customer_id=$customer' : refundView ? "SELECT COUNT(*) FROM customer_refund WHERE customer_id=$customer"
      : "SELECT COUNT(*) FROM customer_fund_movement m JOIN customer_fund_source s ON s.id=m.source_id WHERE s.customer_id=$customer", params, 0));
    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize) || 20)), pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(pageCount, Math.max(1, Number(options.page) || 1));
    const time = value => value ? require("../shared/business-time").businessDateTime(value, meta("commission_business_time_zone") || "Africa/Lagos").dateTime : "";
    const records = receiptView ? rows(db,`SELECT r.*,c.id AS correction_id,c.occurred_at AS corrected_at FROM customer_receipt r
      LEFT JOIN customer_fund_correction c ON c.receipt_id=r.id WHERE r.customer_id=$customer ORDER BY r.occurred_at DESC,r.id DESC LIMIT $limit OFFSET $offset`,{...params,$limit:pageSize,$offset:(page-1)*pageSize}).map(row=>({
        id:row.id,receiptNo:row.receipt_no,amount:cash(row.amount_minor),status:row.correction_id?'corrected':'posted',createdAt:time(row.recorded_at),receivedAt:time(row.occurred_at),reason:row.voucher,correctedAt:time(row.corrected_at)
      })) : refundView ? rows(db, `SELECT r.*,c.id AS correction_id,c.occurred_at AS corrected_at FROM customer_refund r
      LEFT JOIN customer_fund_correction c ON c.refund_id=r.id WHERE r.customer_id=$customer
      ORDER BY CASE WHEN r.status IN ('draft','reserved') THEN 0 ELSE 1 END,r.created_at DESC,r.id DESC LIMIT $limit OFFSET $offset`, { ...params, $limit: pageSize, $offset: (page - 1) * pageSize }).map(row => ({
      id: row.id, refundNo: row.refund_no, amount: cash(row.amount_minor),recoveryOffset:cash(row.recovery_offset_minor),sourceKind: row.source_kind, status: row.correction_id?'corrected':row.status,
      createdAt: time(row.created_at), paidAt: time(row.paid_at), reason: row.reason,correctedAt:time(row.corrected_at)
    })) : rows(db, `SELECT m.*,s.source_kind,s.origin_type,r.receipt_no,p.order_no,rf.refund_no FROM customer_fund_movement m
      JOIN customer_fund_source s ON s.id=m.source_id
      LEFT JOIN customer_receipt r ON s.origin_type='receipt' AND r.id=s.origin_id
      LEFT JOIN order_payment p ON m.target_type='order_payment' AND p.id=CAST(m.target_id AS INTEGER)
      LEFT JOIN customer_fund_correction fc ON m.target_type IN ('receipt_correction','refund_correction') AND fc.id=m.target_id
      LEFT JOIN customer_refund rf ON (m.target_type IN ('refund','refund_recovery') AND rf.id=m.target_id) OR rf.id=fc.refund_id
      WHERE s.customer_id=$customer ORDER BY m.id DESC LIMIT $limit OFFSET $offset`, { ...params, $limit: pageSize, $offset: (page - 1) * pageSize }).map(row => ({
      id: row.id, event: ['receipt_correction','refund_correction'].includes(row.target_type)?row.target_type:row.target_type==='commission_recovery'?'recovery_offset':row.target_type==='refund_recovery'?(row.movement_kind==='refund'?'recovery_offset':row.movement_kind+'_recovery'):row.movement_kind==='create' && row.origin_type==='opening'?'opening':row.movement_kind,
      sourceKind: row.source_kind, sourceNo: row.order_no || row.refund_no || row.receipt_no || (row.origin_type==='opening'?'期初承接':""),
      amount: cash(Math.abs(row.available_delta) || Math.abs(row.reserved_delta)), availableDelta: cash(row.available_delta),
      reservedDelta: cash(row.reserved_delta), createdAt: time(row.created_at)
    }));
    const accounts = [];
    if (actor.admin || actor.permissions.has("financeEntry") || actor.permissions.has("financeView")) {
      const allowed = actor.financeScope.allowedAccountIds;
      for (const account of rows(db, "SELECT id,name,currency FROM finance_account WHERE status='active' AND currency='NGN' ORDER BY id")) {
        if (allowed && !allowed.includes(account.id)) continue;
        accounts.push({ id: account.id, name: account.name, currencyCode: account.currency });
      }
    }
    const can = action => actor.admin || ACTION_PERMISSIONS[action].every(permission => actor.permissions.has(permission));
    const refundAccount = rows(db, "SELECT available_balance,amount_format_version FROM customer_return_account WHERE customer_id=$customer AND currency_code='NGN'", params)[0];
    const returnSources = rows(db, `SELECT CAST(COALESCE(SUM(reserved_minor),0) AS TEXT) AS held,
      CAST(COALESCE(SUM(CASE WHEN refundable=1 THEN available_minor ELSE 0 END),0) AS TEXT) AS refundable
      FROM customer_fund_source WHERE customer_id=$customer AND source_kind='return_credit'`, params)[0];
    const reservedReturn = minorIntegerFromSql(returnSources.held);
    const commissionAccount = rows(db, "SELECT available_balance,recovery_balance FROM customer_commission_account WHERE customer_id=$customer AND currency_code='NGN'", params)[0];
    return { rows: records, total, page, pageSize, pageCount, currencyCode: "NGN", amountFormatVersion: 2, amountEncoding: "decimal",
      customer: { id: actor.customer.id, name: actor.customer.name }, linked: meta("finance_link_enabled") === "1", accounts,
      ledgerGeneration: meta("ledger_generation"), ledgerRevision: Number(scalar(db, "SELECT revision FROM dashboard_revision WHERE id=1", {}, 0)),
      businessTimeZone: meta("commission_business_time_zone") || "Africa/Lagos", businessNow: time(new Date().toISOString()),
      permissions: { receive: can("desktop-customer-funds-receive"), allocate: can("desktop-customer-funds-allocate"), refund: can("desktop-customer-funds-refund-draft"), payRefund: can("desktop-customer-funds-refund-pay"),opening:actor.admin,offsetRecovery:actor.admin,
        correctReceipt:can('desktop-customer-funds-receipt-reverse'),correctRefund:can('desktop-customer-funds-refund-reverse') },
      summary: { prepayment: cash(prepayment.available || 0), reservedPrepayment: cash(prepayment.reserved || 0),
        returnBalance: refundAccount && refundAccount.amount_format_version !== 2 ? null : cash(refundAccount?.available_balance || 0),
        availableReturnBalance: cash(Math.max(0, (refundAccount?.available_balance || 0) - reservedReturn)),
        reservedReturnBalance: cash(reservedReturn), refundableReturnBalance: cash(minorIntegerFromSql(returnSources.refundable)),
        commissionBalance: cash(commissionAccount?.available_balance || 0), recoveryBalance: cash(commissionAccount?.recovery_balance || 0) }
    };
  }
  return { mutate, authority, obligations, read, readMobile, openingProposal };
}

function encodeCustomerFundsResult(value) {
  if (Array.isArray(value)) return value.map(encodeCustomerFundsResult);
  if (!value || typeof value !== "object") return value;
  const fields = { amountMinor: "amount",recoveryOffsetMinor:'recoveryOffset',openingAmountMinor:'openingAmount',receivedMinor: "receivedAmount", paidMinor: "paidAmount", remainingMinor: "remainingAmount",
    availableMinor: "availableBalance", reservedMinor: "reservedBalance", commissionEarnedMinor: "commissionEarned",
    automaticCommissionDeductionMinor: "automaticCommissionDeduction", commissionWalletMinor: "commissionWalletCredit",
    cashAmountMinor: "cashAmount", prepaymentDeductionMinor: "prepaymentDeduction", returnDeductionMinor: "returnDeduction",
    commissionBalanceDeductionMinor: "commissionBalanceDeduction", orderSettlementMinor: "orderSettlement" };
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => fields[key]
    ? [fields[key], formatMoneyAmount(entry, "NGN", "cash")]
    : [key, key === "amountEncoding" ? "decimal" : encodeCustomerFundsResult(entry)]));
}

module.exports = { CUSTOMER_FUNDS_DOCUMENT_SCHEMA_SQL, ACTION_PERMISSIONS, createCustomerFundsService, encodeCustomerFundsResult };
