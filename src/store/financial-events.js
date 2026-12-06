// Lifecycle direction is independent of money: a free order still counts.
function financialAdjustmentDirection(alias = 'a') {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid internal SQL alias');
  return `(CASE WHEN EXISTS(SELECT 1 FROM sales_order direction_order WHERE direction_order.order_no=${alias}.order_no AND direction_order.financial_effective=1)
    THEN CASE json_extract(${alias}.payload_json,'$.adjustmentType') WHEN 'order-delete' THEN -1 WHEN 'order-restore' THEN 1 ELSE 0 END ELSE 0 END)`;
}
const returnRecognitionDateSql = `CASE WHEN COALESCE(r.source_order_no,'')='' THEN substr(r.return_date,1,10)
  WHEN s.financial_effective=1 AND COALESCE(s.accounting_date,'')<>'' THEN max(substr(s.accounting_date,1,10),substr(r.return_date,1,10)) END`;
const returnRecognitionSelect = `SELECT r.*,${returnRecognitionDateSql} AS recognition_date,
  COALESCE(json_extract(s.payload_json,'$.customerCommissionExcluded'),0) AS commission_excluded
  FROM return_order r LEFT JOIN sales_order s ON s.order_no=r.source_order_no`;
const recognizedReturnsSql = `(${returnRecognitionSelect}
  WHERE COALESCE(r.deleted_at,'')='' AND (COALESCE(r.source_order_no,'')='' OR (s.financial_effective=1 AND COALESCE(s.accounting_date,'')<>'')))`;

function returnAccountCreditSql(alias = 'r') {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid internal SQL alias');
  return `CASE WHEN json_extract(${alias}.payload_json,'$.offlineRefundRecordOnly')=1
    THEN COALESCE(json_extract(${alias}.payload_json,'$.returnAccountCreditAmount'),${alias}.deduction_amount-COALESCE(json_extract(${alias}.payload_json,'$.offlineRefundAmount'),0))
    ELSE ${alias}.deduction_amount END`;
}

function returnSalesCommissionSql(alias = 'r') {
  if (alias && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid internal SQL alias');
  const prefix = (alias || 'r') + '.';
  return `CASE WHEN json_type(${prefix}payload_json,'$.salesCommissionSettlement.raw')='object' THEN
    CAST(json_extract(${prefix}payload_json,'$.salesCommissionSettlement.raw.numerator') AS REAL)/CAST(json_extract(${prefix}payload_json,'$.salesCommissionSettlement.raw.denominator') AS REAL)
    WHEN json_type(${prefix}payload_json,'$.fundsSettlement.salesCommissionRaw')='object' THEN
    CAST(json_extract(${prefix}payload_json,'$.fundsSettlement.salesCommissionRaw.numerator') AS REAL)/CAST(json_extract(${prefix}payload_json,'$.fundsSettlement.salesCommissionRaw.denominator') AS REAL)
    WHEN COALESCE(${prefix}source_order_no,'')='' THEN 0
    ELSE COALESCE((SELECT SUM(json_extract(coverage.value,'$.amount')*p.sales_commission_rate)
      FROM json_each(${prefix}payload_json,'$.paymentCoverage') coverage JOIN order_payment p ON p.id=json_extract(coverage.value,'$.paymentId')
      WHERE json_extract(coverage.value,'$.kind')<>'return_credit'),0) END`;
}

function returnEarnedSalesBaseSql(alias = 'r') {
  if (alias && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid internal SQL alias');
  const prefix = (alias || 'r') + '.';
  return `COALESCE(json_extract(${prefix}payload_json,'$.salesCommissionSettlement.baseAmount'),
    json_extract(${prefix}payload_json,'$.fundsSettlement.salesCommissionBase'),
    CASE WHEN COALESCE(${prefix}source_order_no,'')='' THEN 0 ELSE
      (SELECT SUM(json_extract(coverage.value,'$.amount')) FROM json_each(${prefix}payload_json,'$.paymentCoverage') coverage
        JOIN order_payment p ON p.id=json_extract(coverage.value,'$.paymentId')
        WHERE json_extract(coverage.value,'$.kind')<>'return_credit') END,0)`;
}

function returnExactSalesCommissionSql(alias = 'r') {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid internal SQL alias');
  return `COALESCE(json_extract(${alias}.payload_json,'$.salesCommissionSettlement.raw'),
    json_extract(${alias}.payload_json,'$.fundsSettlement.salesCommissionRaw'),
    CASE WHEN COALESCE(${alias}.source_order_no,'')='' THEN '0' ELSE
      (SELECT money_sum(money_rate(json_extract(coverage.value,'$.amount'),CAST(p.sales_commission_rate AS TEXT)))
        FROM json_each(${alias}.payload_json,'$.paymentCoverage') coverage JOIN order_payment p ON p.id=json_extract(coverage.value,'$.paymentId')
        WHERE json_extract(coverage.value,'$.kind')<>'return_credit') END,'0')`;
}

module.exports = { financialAdjustmentDirection, returnRecognitionDateSql, returnRecognitionSelect, recognizedReturnsSql, returnAccountCreditSql, returnSalesCommissionSql, returnEarnedSalesBaseSql, returnExactSalesCommissionSql };
