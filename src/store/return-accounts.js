const crypto = require("node:crypto");
const { moneyContext, strictSafeInteger, addSafeIntegers, minorToDecimal } = require("../shared/money");
const { moneyFormatVersion } = require("./money-format");

const RETURN_ACCOUNT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS customer_return_account_state (
  customer_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('ready','review')),
  legacy_balance INTEGER NOT NULL,
  evidence_hash TEXT NOT NULL,
  issues_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS customer_return_account (
  customer_id INTEGER NOT NULL,
  currency_code TEXT NOT NULL,
  available_balance INTEGER NOT NULL DEFAULT 0 CHECK(available_balance >= 0),
  amount_format_version INTEGER NOT NULL DEFAULT 1 CHECK(amount_format_version IN (1,2)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(customer_id,currency_code),
  FOREIGN KEY(customer_id) REFERENCES customer(id) ON DELETE RESTRICT,
  FOREIGN KEY(customer_id) REFERENCES customer_return_account_state(customer_id) ON DELETE RESTRICT
);`;

function error(code, message) { return Object.assign(new Error(message), { code, status: 409 }); }
function parse(value) { try { return JSON.parse(value || "{}"); } catch { throw error("RETURN_ACCOUNT_HISTORY_INVALID", "退货账户历史快照无效，请先核对。"); } }
function amount(value) { return strictSafeInteger(value ?? 0, { label: "退货账户金额" }); }
function documentCurrency(document, fallback = "") {
  const codes = [document.currencyCode, document.commissionCurrencyCode, document.commissionRuleSnapshot?.currencyCode].filter(Boolean);
  const normalized = [...new Set(codes.map(code => moneyContext(code).currencyCode))];
  if (normalized.length > 1) throw error("RETURN_ACCOUNT_CURRENCY_CONFLICT", "原单币种与规则快照不一致，请先进行历史核对。");
  return normalized[0] || (fallback ? moneyContext(fallback).currencyCode : "");
}

function hasReturnOpeningEvidence(db, rows, customerId, currency, opening) {
  if (opening === 0) return true;
  if (opening < 0) return false;
  const customer = rows(db, 'SELECT payload_json FROM customer WHERE id=$id', { $id: customerId })[0];
  const record = parse(customer?.payload_json);
  return record.returnOpeningCurrencyCode === currency;
}

function createReturnAccountService(rows, scalar, companyCurrency) {
  function inspectLegacy(db, customerId) {
    const format = moneyFormatVersion(db, scalar);
    const customer = rows(db, `SELECT id,name_key,return_balance,payload_json${format === 2 ? ',money_currency_code' : ''} FROM customer WHERE id=$id`, { $id: customerId })[0];
    if (!customer) throw error("RETURN_ACCOUNT_CUSTOMER_MISSING", "客户不存在，无法读取退货账户。");
    const legacyBalance = amount(customer.return_balance), issues = [], balances = new Map();
    const aliases = Number(scalar(db, "SELECT COUNT(*) FROM customer WHERE name_key=$name", { $name: customer.name_key }, 0));
    const records = rows(db, `SELECT 'return' AS kind,r.id,r.customer_id AS owner_id,${require('./financial-events').returnAccountCreditSql('r')} AS value,r.payload_json AS document,
        s.payload_json AS parent_document,s.commission_currency_code AS parent_currency
      FROM return_order r LEFT JOIN sales_order s ON s.order_no=r.source_order_no
      WHERE (r.customer_id=$id OR (r.customer_id IS NULL AND LOWER(TRIM(r.customer))=$name)) AND COALESCE(r.deleted_at,'')=''
      UNION ALL
      SELECT 'payment' AS kind,p.id,s.customer_id AS owner_id,-p.return_deduction AS value,s.payload_json AS document,NULL AS parent_document,s.commission_currency_code AS parent_currency
      FROM order_payment p JOIN sales_order s ON s.id=p.order_id
      WHERE (s.customer_id=$id OR (s.customer_id IS NULL AND s.customer_key=$name)) AND p.return_deduction<>0
      UNION ALL
      SELECT 'adjustment' AS kind,l.id,l.customer_id AS owner_id,CAST(json_extract(l.payload_json,'$.returnCreditAdjustment') AS INTEGER) AS value,
        json_object('currencyCode',l.currency_code) AS document,NULL AS parent_document,l.currency_code AS parent_currency
      FROM customer_commission_ledger l WHERE l.customer_id=$id AND l.status IN ('posted','settled')
        AND COALESCE(json_extract(l.payload_json,'$.returnCreditAdjustment'),0)<>0`,
    { $id: customerId, $name: customer.name_key });
    const references = [];
    for (const record of records) {
      const value = amount(record.value);
      if (!value) continue;
      let currency = "";
      try {
        currency = documentCurrency(parse(record.document));
        const parentCurrency = record.parent_document ? documentCurrency(parse(record.parent_document), record.parent_currency || "") : record.parent_currency;
        if (currency && parentCurrency && currency !== parentCurrency) throw new Error("currency conflict");
        currency ||= parentCurrency || "";
        if (currency) currency = moneyContext(currency).currencyCode;
      } catch { issues.push({ code: "CURRENCY_CONFLICT", kind: record.kind, id: record.id }); }
      if (!currency) issues.push({ code: "CURRENCY_MISSING", kind: record.kind, id: record.id });
      if (currency) balances.set(currency, addSafeIntegers(balances.get(currency) || 0, value, "退货账户历史累计"));
      references.push([record.kind, record.id, currency, value]);
    }
    if (aliases > 1 && records.some(record => !record.owner_id && amount(record.value) !== 0)) issues.push({ code: "CUSTOMER_IDENTITY_REVIEW" });
    // V1's unsegregated mirror used major units. A V2 mirror has one currency's
    // scale, so foreign minor units cannot be subtracted from it to infer a new
    // opening. Existing ready accounts are read directly and need no inference.
    const foreignBalances = format === 2
      ? [...balances].filter(([currency, value]) => value !== 0 && currency !== customer.money_currency_code).map(([currency]) => currency) : [];
    if (foreignBalances.length) issues.push({ code: 'MIXED_CURRENCY_OPENING_REVIEW', currencies: foreignBalances });
    const represented = foreignBalances.length ? null : [...balances.values()].reduce((sum, value) => addSafeIntegers(sum, value, "退货账户余额核对"), 0);
    const residual = represented === null ? null : addSafeIntegers(legacyBalance, -represented, "退货账户期初核对");
    // An imported opening credit needs explicit currency evidence. Today's
    // company currency is never evidence for an unexplained historical credit.
    const openingCurrency = parse(customer.payload_json).returnOpeningCurrencyCode;
    if (residual > 0 && openingCurrency) {
      const currency = moneyContext(openingCurrency).currencyCode;
      balances.set(currency, addSafeIntegers(balances.get(currency) || 0, residual, "退货期初余额"));
    } else if (residual !== null && residual !== 0) issues.push({ code: "OPENING_BALANCE_REVIEW", amount: residual });
    if ([...balances.values()].some(value => value < 0)) issues.push({ code: "HISTORICAL_CROSS_CURRENCY_SPENDING" });
    const evidenceHash = crypto.createHash("sha256").update(JSON.stringify([customerId, legacyBalance, openingCurrency || "", references])).digest("hex");
    return { status: issues.length ? "review" : "ready", legacyBalance, evidenceHash, issues, balances };
  }

  function initialize(db, customerId) {
    const previous = rows(db, "SELECT status FROM customer_return_account_state WHERE customer_id=$id", { $id: customerId })[0];
    if (previous) return previous.status;
    const inspected = inspectLegacy(db, customerId), now = new Date().toISOString();
    db.run(`INSERT INTO customer_return_account_state(customer_id,status,legacy_balance,evidence_hash,issues_json,created_at)
      VALUES($id,$status,$balance,$hash,$issues,$now)`, { $id: customerId, $status: inspected.status, $balance: inspected.legacyBalance,
      $hash: inspected.evidenceHash, $issues: JSON.stringify(inspected.issues), $now: now });
    if (inspected.status === "ready") for (const [currency, balance] of inspected.balances) {
      db.run("INSERT INTO customer_return_account(customer_id,currency_code,available_balance,amount_format_version,updated_at) VALUES($id,$currency,$balance,$format,$now)",
        { $id: customerId, $currency: currency, $balance: balance, $format: moneyFormatVersion(db, scalar), $now: now });
    }
    return inspected.status;
  }

  function read(db, customerId, currencyCode, options={}) {
    if(moneyFormatVersion(db,scalar)===2 && !options.physical)customerId=require('./customer-funds-merge').ownerId(db,customerId);
    const currency = moneyContext(currencyCode).currencyCode;
    const state = rows(db, "SELECT status FROM customer_return_account_state WHERE customer_id=$id", { $id: customerId })[0];
    if (!state) {
      const legacy = inspectLegacy(db, customerId);
      return { currencyCode: currency, status: legacy.status, availableBalance: legacy.status === "ready" ? legacy.balances.get(currency) || 0 : null };
    }
    const account = rows(db, "SELECT available_balance,amount_format_version FROM customer_return_account WHERE customer_id=$id AND currency_code=$currency", { $id: customerId, $currency: currency })[0];
    if (account && account.amount_format_version !== moneyFormatVersion(db, scalar)) throw error("RETURN_ACCOUNT_FORMAT_UNSUPPORTED", "退货账户金额格式与账本不一致。");
    return { currencyCode: currency, status: state.status, availableBalance: state.status === "ready" ? amount(account?.available_balance) : null };
  }

  function prepare(db, data, customerNames, currencyCode) {
    const currency = moneyContext(currencyCode).currencyCode;
    const targets = new Map();
    for (const target of customerNames) {
      const id = Number(target?.id || 0), name = String(typeof target === "string" ? target : target?.name || "").trim().toLowerCase();
      if (!id && !name) continue;
      const candidates = (data.customers || []).filter(row => id ? Number(row.id) === id : String(row.name || "").trim().toLowerCase() === name);
      if (candidates.length > 1) throw error("RETURN_ACCOUNT_IDENTITY_REVIEW_REQUIRED", "同名客户无法唯一确定退货账户，请先核对客户身份。");
      const customer = candidates[0];
      if (!customer) throw error("RETURN_ACCOUNT_CUSTOMER_MISSING", "客户不存在，无法操作退货账户。");
      targets.set(customer.id, customer);
    }
    return [...targets.values()].map(customer => {
      const owner=moneyFormatVersion(db,scalar)===2?require('./customer-funds-merge').ownerId(db,customer.id):customer.id;
      const status = initialize(db, owner), account = read(db, owner, currency);
      const context = { customer, data, sourceCustomerId:customer.id, customerId: owner, currencyCode: currency, status, initial: account.availableBalance || 0,
        compatibility: customer.returnBalance, systemCurrency: companyCurrency(db) };
      context.held = moneyFormatVersion(db, scalar) === 2
        ? require("./return-funds").returnCreditHeld(db, rows, customer.id, currency) : 0;
      context.initial -= context.held;
      if (context.initial < 0) throw error("RETURN_ACCOUNT_INSUFFICIENT", "预占退款超过退货账户余额，请核对来源。");
      customer.returnBalance = context.initial;
      customer.returnBalanceCurrencyCode = currency;
      customer.returnBalanceReviewRequired = status !== "ready";
      return context;
    });
  }

  function finish(db, contexts) {
    if((contexts || []).some(context=>context.sourceCustomerId!==context.customerId)) {
      const groups=new Map();
      for(const context of contexts) {
        const available=amount(context.customer.returnBalance),key=`${context.customerId}:${context.currencyCode}`;
        if(available<0 || context.status!=='ready')throw error('RETURN_ACCOUNT_REVIEW_REQUIRED','合并后的退货账户余额或历史状态需要核对。');
        const group=groups.get(key)||{context,balance:addSafeIntegers(context.initial,context.held || 0),delta:0};
        group.delta=addSafeIntegers(group.delta,addSafeIntegers(available,-context.initial));groups.set(key,group);
      }
      for(const {context,balance,delta} of groups.values()) {
        const next=addSafeIntegers(balance,delta);
        if(next<(context.held || 0))throw error('RETURN_ACCOUNT_INSUFFICIENT','合并账户不能使用已预占余额。');
        db.run(`INSERT INTO customer_return_account(customer_id,currency_code,available_balance,amount_format_version,updated_at)
          VALUES($id,$currency,$amount,2,$now) ON CONFLICT(customer_id,currency_code) DO UPDATE SET available_balance=excluded.available_balance,updated_at=excluded.updated_at`,
          {$id:context.customerId,$currency:context.currencyCode,$amount:next,$now:new Date().toISOString()});
      }
      for(const context of contexts) {
        for(const id of new Set([context.sourceCustomerId,context.customerId])) {
          const balance=read(db,id,context.systemCurrency,{physical:true}).availableBalance || 0;
          db.run("UPDATE customer SET return_balance=$balance,payload_json=json_set(payload_json,'$.returnBalance',$balance,'$.returnBalanceCurrencyCode',$currency) WHERE id=$id",{$id:id,$balance:balance,$currency:context.systemCurrency});
          for(const customer of context.data.customers || [])if(Number(customer.id)===Number(id))Object.assign(customer,{returnBalance:balance,returnBalanceCurrencyCode:context.systemCurrency,returnBalanceReviewRequired:false});
        }
      }
      return;
    }
    for (const context of contexts || []) {
      const available = amount(context.customer.returnBalance);
      if (available < 0) throw error("RETURN_ACCOUNT_INSUFFICIENT", "该币种的退货账户余额不足。");
      const balance = addSafeIntegers(available, context.held || 0, "退货账户可用与预占总额");
      if (context.status !== "ready" && balance !== context.initial + (context.held || 0)) throw error("RETURN_ACCOUNT_REVIEW_REQUIRED", "历史退货余额的币种或流水待核对，不能混用；请由管理员先完成历史核对。");
      if (context.status === "ready") {
        db.run(`INSERT INTO customer_return_account(customer_id,currency_code,available_balance,amount_format_version,updated_at)
          VALUES($id,$currency,$balance,$format,$now) ON CONFLICT(customer_id,currency_code) DO UPDATE SET available_balance=excluded.available_balance,amount_format_version=excluded.amount_format_version,updated_at=excluded.updated_at`,
        { $id: context.customerId, $currency: context.currencyCode, $balance: balance, $format: moneyFormatVersion(db, scalar), $now: new Date().toISOString() });
        context.customer.returnBalance = read(db, context.customerId, context.systemCurrency).availableBalance;
      } else context.customer.returnBalance = context.compatibility;
      context.customer.returnBalanceCurrencyCode = context.systemCurrency;
      context.customer.returnBalanceReviewRequired = context.status !== "ready";
    }
  }

  function syncCompanyBalances(db) {
    const currency = companyCurrency(db);
    for (const customer of rows(db, "SELECT id FROM customer")) initialize(db, customer.id);
    db.run(`UPDATE customer SET return_balance=COALESCE((SELECT a.available_balance FROM customer_return_account a WHERE a.customer_id=customer.id AND a.currency_code=$currency),0)
      WHERE id IN(SELECT customer_id FROM customer_return_account_state WHERE status='ready')`, { $currency: currency });
    db.run(`UPDATE customer SET payload_json=json_set(payload_json,'$.returnBalance',return_balance,'$.returnBalanceCurrencyCode',$currency)
      WHERE id IN(SELECT customer_id FROM customer_return_account_state WHERE status='ready')`, { $currency: currency });
  }
  function diagnoseResolution(db, customerId, options = {}) {
    const inspected = inspectLegacy(db, customerId);
    const format = moneyFormatVersion(db, scalar);
    const customer = rows(db, `SELECT id,name,return_balance,payload_json${format === 2 ? ',money_currency_code,amount_format_version' : ''} FROM customer WHERE id=$id`, { $id: customerId })[0];
    const accountState = rows(db, "SELECT * FROM customer_return_account_state WHERE customer_id=$id", { $id: customerId })[0] || null;
    const openingCurrencyCode = options.openingCurrencyCode ? moneyContext(options.openingCurrencyCode).currencyCode : "";
    const evidence = { customer, accountState, evidenceHash: inspected.evidenceHash, issues: inspected.issues,
      knownBalances: Object.fromEntries(inspected.balances), resolution: { openingCurrencyCode } };
    const opening = inspected.issues.find(issue => issue.code === "OPENING_BALANCE_REVIEW");
    if (accountState?.status === "ready") return { evidence, proposal: null, reason: "该客户退货账户已完成币种核对。" };
    if (inspected.issues.some(issue => issue.code === 'MIXED_CURRENCY_OPENING_REVIEW')) return { evidence, proposal: null,
      reason: "历史退货余额包含尚未完成归属的其他币种，不能用不同币种的最小单位相减推算期初。请核对升级前备份与分币种账户证据；本操作不会生成推测余额。" };
    if (inspected.status === "ready") return { evidence, proposal: { type: "return-evidence-resolution", money: true, customerId,
      currencyCode: inspected.balances.size === 1 ? [...inspected.balances.keys()][0] : "", openingAmount: 0,
      balances: [...inspected.balances].sort(([a], [b]) => a.localeCompare(b)),
      before: { returnBalance: inspected.legacyBalance }, after: { returnBalance: inspected.legacyBalance } },
    reason: "原有身份或币种问题已消除，当前退货、抵扣和余额证据一致；确认后据此启用分币种退货账户，保留核对记录。" };
    if (inspected.issues.length !== 1 || !opening || opening.amount <= 0) return { evidence, proposal: null,
      reason: "流水币种、身份或历史抵扣存在冲突，不能仅指定期初币种；请根据原始单据逐笔核对，系统不会猜测或改写历史付款。" };
    if (!openingCurrencyCode) return { evidence, proposal: null, reason: "请核对原始期初凭证，在列表中明确选择期初余额币种，再生成预览。" };
    if (format === 2) {
      // Migration has already converted this opening using an explicitly
      // reviewed currency. Relabelling the stored integer (especially between
      // zero- and two-decimal currencies) would change the original principal.
      // This action confirms allocation evidence; it is not a currency rewrite.
      const saved = parse(customer.payload_json);
      let lockedCurrencyCode = '';
      try { lockedCurrencyCode = moneyContext(customer.money_currency_code).currencyCode; } catch { /* handled below */ }
      if (customer.amount_format_version !== 2 || !customer.money_currency_code || !lockedCurrencyCode
        || (Object.hasOwn(saved, 'amountFormatVersion') && saved.amountFormatVersion !== 2)
        || (saved.currencyCode && saved.currencyCode !== lockedCurrencyCode)) return { evidence, proposal: null,
        reason: "期初余额的已迁移币种或金额格式证据不完整，请核对升级前备份与迁移确认记录；不能推测金额单位。" };
      evidence.lockedCurrencyCode = lockedCurrencyCode;
      if (openingCurrencyCode !== lockedCurrencyCode) return { evidence, proposal: null,
        reason: `期初余额已按 ${lockedCurrencyCode} 完成迁移确认，不能在此改标为 ${openingCurrencyCode}。请根据升级前备份核对原始凭证与迁移确认记录；本操作不会换汇或改写原金额。` };
    }
    const balances = new Map(inspected.balances);
    balances.set(openingCurrencyCode, addSafeIntegers(balances.get(openingCurrencyCode) || 0, opening.amount, "退货期初币种确认"));
    // This explanation is displayed directly in the administrator's confirmation
    // dialog; it must not expose stored minor units as whole currency amounts.
    const openingDisplay = format === 2
      ? minorToDecimal(opening.amount, openingCurrencyCode) : String(opening.amount);
    return { evidence, proposal: { type: "return-opening-currency", money: true, customerId, currencyCode: openingCurrencyCode,
      openingAmount: opening.amount, balances: [...balances].sort(([a], [b]) => a.localeCompare(b)),
      before: { returnBalance: inspected.legacyBalance }, after: { returnBalance: inspected.legacyBalance } },
    reason: `将原有未标记币种的期初退货余额 ${openingDisplay} 确认为 ${openingCurrencyCode}；不换算金额、不修改原付款和退货，保留本次核对证据。` };
  }

  function applyResolution(db, proposal, repairId) {
    const now = new Date().toISOString();
    const inspected = inspectLegacy(db, proposal.customerId);
    const expectedStatus = proposal.type === "return-evidence-resolution" ? "ready" : "review";
    if (inspected.status !== expectedStatus) throw error("RETURN_ACCOUNT_REVIEW_CHANGED", "退货账户证据已变化，请重新预览。");
    db.run("DELETE FROM customer_return_account WHERE customer_id=$id", { $id: proposal.customerId });
    db.run(`INSERT INTO customer_return_account_state(customer_id,status,legacy_balance,evidence_hash,issues_json,created_at)
      VALUES($id,'ready',$legacy,$hash,'[]',$now) ON CONFLICT(customer_id) DO UPDATE SET status='ready',issues_json='[]',evidence_hash=excluded.evidence_hash`,
    { $id: proposal.customerId, $legacy: inspected.legacyBalance, $hash: inspected.evidenceHash, $now: now });
    for (const [currencyCode, balance] of proposal.balances) db.run(`INSERT INTO customer_return_account(customer_id,currency_code,available_balance,amount_format_version,updated_at)
      VALUES($id,$currency,$balance,$format,$now)`, { $id: proposal.customerId, $currency: currencyCode, $balance: amount(balance), $format: moneyFormatVersion(db, scalar), $now: now });
    const currency = companyCurrency(db), balance = read(db, proposal.customerId, currency).availableBalance;
    db.run(`UPDATE customer SET return_balance=$balance,
      payload_json=json_set(payload_json,'$.returnBalance',$balance,'$.returnBalanceCurrencyCode',$currency,
        '$.returnCurrencyRepairId',$repair,'$.returnBalanceReviewRequired',json('false')) WHERE id=$id`,
    { $id: proposal.customerId, $balance: balance, $currency: currency, $repair: repairId });
    if (proposal.type === "return-opening-currency") db.run("UPDATE customer SET payload_json=json_set(payload_json,'$.returnOpeningCurrencyCode',$currency) WHERE id=$id", { $id: proposal.customerId, $currency: proposal.currencyCode });
    return { repaired: true, money: true, customerId: proposal.customerId, currencyCode: proposal.currencyCode,
      openingAmount: proposal.openingAmount, balances: proposal.balances, before: proposal.before, after: proposal.after };
  }
  function applyAdjustment(db, customerId, currencyCode, delta) {
    const raw = rows(db, "SELECT payload_json FROM customer WHERE id=$id", { $id: customerId })[0];
    if (!raw) throw error("RETURN_ACCOUNT_CUSTOMER_MISSING", "客户不存在，无法补正退货账户。");
    const customer = parse(raw.payload_json), contexts = prepare(db, { customers: [customer] }, [{ id: customerId }], currencyCode);
    customer.returnBalance = addSafeIntegers(customer.returnBalance, amount(delta), "退货账户历史补正");
    finish(db, contexts);
    db.run("UPDATE customer SET return_balance=$balance,payload_json=$payload WHERE id=$id", { $id: customerId, $balance: customer.returnBalance, $payload: JSON.stringify(customer) });
  }
  function ledger(db, customerId, currencyCode, options = {}) {
    const v2=moneyFormatVersion(db,scalar)===2;
    if(v2)customerId=require('./customer-funds-merge').ownerId(db,customerId);
    const currency = moneyContext(currencyCode).currencyCode, account = read(db, customerId, currency);
    if(v2 && require('./money-projection-support').projectionReady(db)) {
      return require('./money-return-projection').queryProjectedReturnLedger(db,{rows,scalar},{customerId,currencyCode:currency,account,options});
    }
    const prefix=v2?`WITH RECURSIVE ${require('./customer-commission').commissionCustomerCanonicalCteDefinitions()},ledger_customers AS (SELECT $id AS customerId UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=$id)`:'WITH ledger_customers AS (SELECT $id AS customerId)';
    const customer = rows(db, "SELECT name FROM customer WHERE id=$id", { $id: customerId })[0];
    const params = { $id: customerId, $currency: currency };
    const returnCredit = require('./financial-events').returnAccountCreditSql('r');
    const refundEntries = moneyFormatVersion(db, scalar) === 2 ? `
      UNION ALL SELECT rowid,paid_at,refund_no,amount_minor,'退货余额退款',-amount_minor,3
      FROM customer_refund WHERE original_customer_id IN (SELECT customerId FROM ledger_customers) AND currency_code=$currency AND source_kind='return_credit' AND status='paid'
      UNION ALL SELECT rowid,created_at,id,amount_minor,'退货余额抵消追偿',-amount_minor,4
      FROM customer_fund_recovery_offset WHERE original_customer_id IN (SELECT customerId FROM ledger_customers) AND $currency='NGN' AND source_kind='return_credit'
      UNION ALL SELECT c.rowid,c.occurred_at,c.id,c.amount_minor+c.recovery_offset_minor,'退款登记更正',c.amount_minor+c.recovery_offset_minor,5
      FROM customer_fund_correction c JOIN customer_refund r ON r.id=c.refund_id
      WHERE c.original_customer_id IN (SELECT customerId FROM ledger_customers) AND $currency='NGN' AND r.source_kind='return_credit'
      UNION ALL SELECT id,occurred_at,CAST(merge_id AS TEXT),return_amount_minor,'客户账户合并',0,6 FROM customer_fund_merge_transfer WHERE target_customer_id IN (SELECT customerId FROM ledger_customers) AND currency_code=$currency` : "";
    const entries = `
      SELECT r.id AS entryId,COALESCE(NULLIF(r.created_at,''),r.return_date) AS ledgerTime,r.return_no AS ledgerNo,
        ${returnCredit} AS amount,'退货' AS ledgerType,${returnCredit} AS balanceDelta,0 AS sortOrder
      FROM return_order r LEFT JOIN sales_order s ON s.order_no=r.source_order_no
      WHERE r.customer_id IN (SELECT customerId FROM ledger_customers) AND COALESCE(r.deleted_at,'')='' AND (${returnCredit})<>0
        AND COALESCE(NULLIF(json_extract(r.payload_json,'$.currencyCode'),''),NULLIF(json_extract(r.payload_json,'$.commissionCurrencyCode'),''),
          NULLIF(json_extract(s.payload_json,'$.currencyCode'),''),s.commission_currency_code)=$currency
      UNION ALL
      SELECT p.id,p.pay_time,p.order_no,p.return_deduction,
        CASE WHEN p.return_deduction<0 THEN '订单删除冲销' WHEN json_extract(p.payload_json,'$.restoration')=1 THEN '订单恢复抵扣' ELSE '订单还款' END,
        -p.return_deduction,1
      FROM order_payment p JOIN sales_order s ON s.id=p.order_id
      WHERE s.customer_id IN (SELECT customerId FROM ledger_customers) AND COALESCE(p.deleted_at,'')='' AND p.return_deduction<>0
        AND COALESCE(NULLIF(json_extract(s.payload_json,'$.currencyCode'),''),s.commission_currency_code)=$currency
      UNION ALL
      SELECT l.id,l.occurred_at,COALESCE(NULLIF(l.return_no,''),l.order_no),CAST(json_extract(l.payload_json,'$.returnCreditAdjustment') AS INTEGER),
        '退货佣金累计调整',CAST(json_extract(l.payload_json,'$.returnCreditAdjustment') AS INTEGER),2
      FROM customer_commission_ledger l WHERE l.customer_id IN (SELECT customerId FROM ledger_customers) AND l.currency_code=$currency AND l.status IN ('posted','settled')
        AND COALESCE(json_extract(l.payload_json,'$.returnCreditAdjustment'),0)<>0 ${refundEntries}`;
    const stats = rows(db, `${prefix} SELECT COUNT(*) AS total,COALESCE(SUM(balanceDelta),0) AS net FROM (${entries})`, params)[0];
    const opening = account.status === "ready" ? addSafeIntegers(account.availableBalance, -amount(stats.net), "退货流水期初核对") : 0;
    const reviewRequired = account.status !== 'ready' || !hasReturnOpeningEvidence(db, rows, customerId, currency, opening);
    const verifiedOpening = reviewRequired ? 0 : opening;
    const total = Number(stats.total) + (verifiedOpening ? 1 : 0), pageSize = Math.min(500, Math.max(1, Number(options.pageSize) || 20));
    const pageCount = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(pageCount, Math.max(1, Number(options.page) || 1));
    const result = rows(db, `${prefix}, entries AS (${entries}
        UNION ALL SELECT 0,'','OPENING',ABS($opening),'历史期初退货余额',$opening,-1 WHERE $opening<>0),
      flow AS (SELECT *,SUM(balanceDelta) OVER(ORDER BY ledgerTime,ledgerNo,sortOrder,entryId ROWS UNBOUNDED PRECEDING) AS currentBalance FROM entries)
      SELECT *,currentBalance-balanceDelta AS previousBalance FROM flow
      ORDER BY ledgerTime DESC,ledgerNo DESC,sortOrder DESC,entryId DESC LIMIT $limit OFFSET $offset`,
    { ...params, $opening: verifiedOpening, $limit: pageSize, $offset: (page - 1) * pageSize }).map((row, index) => ({
      id: (page - 1) * pageSize + index + 1, sourceEntryId: row.entryId, sortOrder: row.sortOrder, customerId, customer: customer.name, currencyCode: currency,
      time: row.ledgerTime, no: row.ledgerNo, amount: Math.abs(amount(row.amount)), type: row.ledgerType,
      period: String(row.ledgerTime || "").slice(0, 7), balanceDelta: amount(row.balanceDelta),
      previous: !reviewRequired ? amount(row.previousBalance) : null,
      current: !reviewRequired ? amount(row.currentBalance) : null
    }));
    return { customerId,customerName:customer.name,rows: result, total, page, pageSize, pageCount, source: "sqlite",
      summary: { total, currencyCode: currency, availableBalance: account.availableBalance, reviewRequired } };
  }
  return { initialize, read, prepare, finish, syncCompanyBalances, inspectLegacy, diagnoseResolution, applyResolution, applyAdjustment, ledger };
}

module.exports = { RETURN_ACCOUNT_SCHEMA_SQL, createReturnAccountService, documentCurrency, hasReturnOpeningEvidence };
