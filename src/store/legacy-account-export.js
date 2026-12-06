'use strict';

const { CURRENCY_MINOR_DIGITS } = require('../shared/money');
const { returnRecognitionDateSql } = require('./financial-events');

function review(code, reason) {
  throw Object.assign(new Error(`V1 客户账目导出已停止：${reason}。请核对历史单据和佣金分录。`), { code, status: 409 });
}

function currencyFields(alias) {
  return `json_extract(${alias}.payload_json,'$.currencyCode'),json_extract(${alias}.payload_json,'$.commissionCurrencyCode')`;
}

function documentCurrencies(alias) {
  const extra = alias ? `,${currencyFields(alias)}` : '';
  return `CASE WHEN json_extract(s.commission_rule_snapshot_json,'$.code')='legacy-product-rate-monthly-v1'
    OR json_extract(s.payload_json,'$.commissionRuleSnapshot.code')='legacy-product-rate-monthly-v1'
    THEN json_array(json_extract(s.payload_json,'$.currencyCode')${extra})
    ELSE json_array(s.commission_currency_code,${currencyFields('s')},json_extract(s.commission_rule_snapshot_json,'$.currencyCode')${extra}) END`;
}

function adaptLegacyAccountExport(db, { result, filters }, { rows, periodFilterSql, salesRepScopeAndSql, monthSummaryPeriod }) {
  if (!filters || !Array.isArray(result?.rows) || result.amountFormatVersion === 2) throw new TypeError('需要已限权的 V1 客户账目分页结果及其查询条件');
  if (!result.rows.length) return result;
  const ids = result.rows.map(row => row.sourceCustomerId);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0) || new Set(ids).size !== ids.length) {
    review('LEGACY_ACCOUNT_SOURCE_INVALID', '分页行缺少唯一的来源客户编号');
  }
  const params = { $pageIds: JSON.stringify(ids) };
  const summaryMonth = !Object.hasOwn(filters, '__scopeSalesReps') && monthSummaryPeriod(filters);
  const selectedPeriod = summaryMonth ? { mode: 'month', period: summaryMonth } : filters;
  const start = filters.startDate || filters.fromDate, end = filters.endDate || filters.toDate;
  if (start || end) {
    const selected = selectedPeriod.period || filters.selectedPeriod || filters.month || filters.date;
    const fullMonth = monthSummaryPeriod({ startDate:start, endDate:end });
    if (!(selected && ((start === end && start === selected) || (fullMonth && fullMonth === selected)))) {
      review('LEGACY_ACCOUNT_PERIOD_UNSUPPORTED', '该日期范围与 V1 客户账目汇总期间不一致');
    }
  }
  const period = (column, key) => periodFilterSql(column, params, selectedPeriod, key);
  const scope = (column, key) => salesRepScopeAndSql(column, filters, params, key);
  const excluded = `COALESCE(json_extract(s.payload_json,'$.customerCommissionExcluded'),0)=1`;
  const sameCustomer = `COALESCE(l.customer_id=event.customerId,0) OR (event.customerId IS NULL AND lower(trim(l.customer_name_snapshot))=event.customerKey)`;
  const documentLink = `((event.kind='payment' AND candidate.source_type='order_payment' AND candidate.payment_id=event.recordId)
    OR (event.kind='return' AND candidate.source_type='return_order' AND candidate.return_id=event.recordId))`;
  if (summaryMonth) params.$summaryMonth = summaryMonth;

  const evidence = rows(db, `WITH page AS (
      SELECT c.id AS pageId,coalesce(nullif(c.name_key,''),lower(trim(c.name))) AS customerKey
      FROM json_each($pageIds) ids JOIN customer c ON c.id=ids.value WHERE 1=1 ${scope('c.sales_rep_key','exportCustomer')}
    ), events(pageId,customerKey,customerId,kind,recordId,document,orderId,orderNo,eventKey,day,active,excluded,invalid,currencies,snapshot) AS (
      SELECT page.*,s.customer_id,'order',s.id,'order:'||s.id,s.id,s.order_no,NULL,substr(s.accounting_date,1,10),1,0,0,${documentCurrencies()},0
      FROM page JOIN sales_order s ON s.customer_key=page.customerKey
      WHERE s.financial_effective=1 AND s.accounting_date<>'' AND ${period('s.accounting_date','exportOrderDate')}
        ${summaryMonth ? '' : "AND coalesce(s.deleted_at,'')=''"} ${scope('s.sales_rep_key','exportOrder')}
      UNION ALL
      SELECT page.*,coalesce(p.customer_id,s.customer_id),
        CASE WHEN json_extract(p.payload_json,'$.reversal')=1 THEN 'deletion' WHEN json_extract(p.payload_json,'$.restoration')=1 THEN 'restoration' ELSE 'payment' END,
        p.id,'order:'||s.id,s.id,p.order_no,p.commission_event_key,substr(p.pay_time,1,10),1,${excluded},
        s.id IS NULL OR (p.order_id IS NOT NULL AND p.order_id<>s.id),${documentCurrencies('p')},p.commission_earned
      FROM page JOIN order_payment p ON p.customer_key=page.customerKey
      LEFT JOIN sales_order s ON s.order_no=p.order_no AND s.customer_key=page.customerKey ${scope('s.sales_rep_key','exportPaymentParent')}
      WHERE coalesce(p.deleted_at,'')='' AND (s.id IS NULL OR s.financial_effective=1)
        AND (p.recorded_action=1 OR p.amount<>0 OR p.cash_amount<>0 OR p.return_deduction<>0 OR p.commission_deduction<>0)
        AND ${period('p.pay_time','exportPaymentDate')} ${scope('p.sales_rep_key','exportPayment')}
      UNION ALL
      SELECT page.*,coalesce(r.customer_id,s.customer_id),'return',r.id,CASE WHEN s.id IS NULL THEN 'return:'||r.id ELSE 'order:'||s.id END,
        s.id,r.source_order_no,r.commission_event_key,${returnRecognitionDateSql},${period(returnRecognitionDateSql,'exportReturnDate')},
        (${excluded} OR coalesce(r.source_order_no,'')=''),(coalesce(r.source_order_no,'')<>'' AND s.id IS NULL),
        ${documentCurrencies('r')},-r.commission_reversal
      FROM page JOIN return_order r ON r.customer_key=page.customerKey
      LEFT JOIN sales_order s ON s.order_no=r.source_order_no AND s.customer_key=page.customerKey ${scope('s.sales_rep_key','exportReturnParent')}
      WHERE coalesce(r.deleted_at,'')='' ${scope('r.sales_rep_key','exportReturn')} AND (
        ${period(returnRecognitionDateSql,'exportReturnDate')} AND (${returnRecognitionDateSql}) IS NOT NULL
        OR (s.id IS NULL AND coalesce(r.source_order_no,'')<>'' AND ${period('r.return_date','exportUnresolvedReturnDate')})
        OR (s.financial_effective=1 AND s.accounting_date<>'' AND EXISTS(SELECT 1 FROM customer_commission_ledger later
          WHERE later.order_no=s.order_no AND later.return_id=r.id AND later.source_type='return_order' AND later.status IN ('posted','settled')
            AND substr(later.occurred_at,1,10)>(${returnRecognitionDateSql}) AND ${period('later.occurred_at','exportLaterReturnDate')})))
      ${summaryMonth ? `UNION ALL
      SELECT page.*,s.customer_id,'adjustment',a.id,'order:'||s.id,s.id,a.order_no,NULL,substr(a.adjustment_date,1,10),1,0,
        s.id IS NULL OR (a.order_id IS NOT NULL AND a.order_id<>s.id),${documentCurrencies('a')},0
      FROM page JOIN financial_adjustment a ON lower(trim(a.customer))=page.customerKey
      LEFT JOIN sales_order s ON s.order_no=a.order_no AND s.customer_key=page.customerKey
      WHERE a.adjustment_date >= $summaryMonth||'-01' AND a.adjustment_date < date($summaryMonth||'-01','+1 month')` : ''}
    ), postings AS MATERIALIZED (
      SELECT event.pageId,event.kind,event.recordId,l.id,l.currency_code,l.earned_amount,
        NOT (coalesce(l.actor,'')='system-migration' AND l.event_type IN ('legacy_payment_earned','legacy_return_reversal')
          AND coalesce(json_extract(l.payload_json,'$.migrated'),0)=1) AS provesCurrency,
        count(*) OVER (PARTITION BY l.id)<>1 OR NOT ((${sameCustomer}) AND (l.order_id IS NULL OR l.order_id IS event.orderId) AND (coalesce(l.order_no,'')='' OR l.order_no=event.orderNo))
          OR nullif(trim(l.currency_code),'') IS NULL OR (event.kind='payment' AND (l.source_type IS NOT 'order_payment'
            OR (nullif(event.eventKey,'') IS NOT NULL AND l.event_key<>event.eventKey)
            OR (l.payment_id IS NOT NULL AND l.payment_id<>event.recordId AND (l.event_type<>'legacy_payment_earned'
              OR EXISTS(SELECT 1 FROM order_payment other WHERE other.id=l.payment_id))))) AS invalid,
        (event.kind='payment' OR ${period("max(event.day,substr(l.occurred_at,1,10))",'exportEntryDate')}) AS inPeriod
      FROM events event CROSS JOIN customer_commission_ledger l NOT INDEXED ON l.id IN (
        SELECT id FROM customer_commission_ledger WHERE event.kind='payment' AND event_key=event.eventKey
        UNION ALL SELECT id FROM customer_commission_ledger candidate WHERE candidate.order_no=event.orderNo AND event.orderNo<>'' AND ${documentLink}
        UNION ALL SELECT id FROM customer_commission_ledger candidate WHERE candidate.customer_id=event.customerId
          AND coalesce(candidate.order_no,'')='' AND ${documentLink})
      WHERE event.kind IN ('payment','return') AND l.status IN ('posted','settled')
    ), lifecycle AS (
      SELECT pageId,orderId,orderNo,day,kind,min(recordId) AS recordId FROM events
      WHERE kind IN ('deletion','restoration') GROUP BY pageId,orderId,orderNo,day,kind
    ), lifecycle_entries AS MATERIALIZED (
      SELECT batches.pageId,batches.orderId,batches.day,batches.kind,batches.recordId,l.customer_id,l.currency_code,l.earned_amount
      FROM lifecycle batches CROSS JOIN customer_commission_ledger l ON l.order_id=batches.orderId AND l.order_no=batches.orderNo
        AND l.source_type='sales_order' AND l.event_type=batches.kind AND l.status IN ('posted','settled') AND substr(l.occurred_at,1,10)=batches.day
    ), tenders AS (
      SELECT event.pageId,event.document,t.line_index,t.currency,t.payload_json,
        (t.order_id IS NOT NULL AND t.order_id IS NOT event.orderId) OR (nullif(trim(t.order_no),'') IS NOT NULL AND t.order_no IS NOT event.orderNo) AS invalid,
        CASE WHEN json_type(p.payload_json,'$.paymentTenders')='array' THEN json_extract(p.payload_json,'$.paymentTenders')
          WHEN json_type(p.payload_json,'$.paymentSplits')='array' THEN json_extract(p.payload_json,'$.paymentSplits') END AS rawLines
      FROM events event JOIN order_payment p ON p.id=event.recordId JOIN order_payment_tender t ON t.payment_id=p.id
      WHERE event.kind IN ('payment','restoration','deletion')
    ), facts AS (
      SELECT event.pageId,event.document,event.currencies,
        CASE WHEN event.excluded OR EXISTS(SELECT 1 FROM postings entry WHERE entry.pageId=event.pageId AND entry.kind=event.kind AND entry.recordId=event.recordId)
          OR EXISTS(SELECT 1 FROM lifecycle_entries entry WHERE entry.pageId=event.pageId AND entry.orderId=event.orderId AND entry.kind=event.kind AND entry.day=event.day)
          THEN 0 ELSE event.snapshot END AS earned,event.invalid,1 AS provesCurrency
      FROM events event WHERE event.active OR event.invalid
      UNION ALL
      SELECT event.pageId,event.document,json_array(entry.currency_code),entry.earned_amount,entry.invalid OR (event.excluded AND entry.earned_amount<>0),entry.provesCurrency
      FROM postings entry JOIN events event USING(pageId,kind,recordId) WHERE entry.inPeriod
      UNION ALL
      SELECT event.pageId,event.document,event.currencies,0,0,1 FROM postings entry JOIN events event USING(pageId,kind,recordId)
      WHERE entry.inPeriod AND NOT event.active
      UNION ALL
      SELECT entry.pageId,'order:'||entry.orderId,json_array(entry.currency_code),entry.earned_amount,
        entry.customer_id IS NOT event.customerId OR (event.excluded AND entry.earned_amount<>0) OR nullif(trim(entry.currency_code),'') IS NULL,1
      FROM lifecycle_entries entry JOIN events event USING(pageId,kind,recordId)
      UNION ALL
      SELECT t.pageId,t.document,CASE WHEN json_extract(t.payload_json,'$.legacy')=1 OR json_extract(line.value,'$.legacy')=1 THEN json_array()
        WHEN coalesce(json_array_length(t.rawLines),0)=0 THEN json_array(t.currency)
        WHEN nullif(trim(json_extract(line.value,'$.currency')),'') IS NULL THEN json_array()
        ELSE json_array(t.currency,json_extract(line.value,'$.currency')) END,
        0,t.invalid OR (coalesce(json_array_length(t.rawLines),0)>0 AND line.key IS NULL),1
      FROM tenders t LEFT JOIN json_each(t.rawLines) line ON coalesce(json_extract(line.value,'$.lineIndex'),line.key)=t.line_index
    ), codes AS (
      SELECT pageId,document,min(upper(trim(code.value))) AS low,max(upper(trim(code.value))) AS high,
        max(facts.provesCurrency AND code.value IS NOT NULL) AS proved
      FROM facts LEFT JOIN json_each(currencies) code ON nullif(trim(code.value),'') IS NOT NULL GROUP BY pageId,document
    ), units AS (
      SELECT pageId,min(low) AS low,max(high) AS high,max(NOT proved) AS missing FROM codes GROUP BY pageId
    ) SELECT units.*,max(facts.invalid OR earned IS NULL) AS invalid,
        sum(CASE WHEN units.low=units.high AND NOT units.missing THEN earned ELSE 0 END) AS earned
      FROM units JOIN facts USING(pageId) GROUP BY units.pageId`, params);

  const byId = new Map(evidence.map(row => [row.pageId, row]));
  return { ...result, rows: result.rows.map(row => {
    const fact = byId.get(row.sourceCustomerId);
    if (fact?.invalid) review('LEGACY_ACCOUNT_SOURCE_INVALID', '单据或佣金分录的关联、免佣标记或销售权限不一致');
    if (!fact || fact.missing) review('MONEY_CURRENCY_MISSING', '本页客户存在没有可信币种的历史单据，不能用其他单据或当前公司币种补填');
    if (fact.low !== fact.high) review('LEGACY_ACCOUNT_MIXED_CURRENCY', '同一客户汇总行含多个币种，原金额未按币种拆分，不能导出');
    const currencyCode = fact.low;
    if (!Object.hasOwn(CURRENCY_MINOR_DIGITS, currencyCode)) review('MONEY_CURRENCY_UNSUPPORTED', '历史单据币种不受支持，不能用公司币种代替');
    if (!Number.isSafeInteger(fact.earned)) review('LEGACY_ACCOUNT_AMOUNT_INVALID', '净佣金不是可无损表示的原币整数');
    return { ...row, currencyCode, customerCommission: fact.earned };
  }) };
}

module.exports = { adaptLegacyAccountExport };
