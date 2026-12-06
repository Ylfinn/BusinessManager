-- Independent dated business sources, not the application's derived reports.
-- Parameter 1 is YYYY-MM-DD. Later deletion retains the original order event;
-- explicit delete/restore adjustments belong to their own accounting day.
WITH requested_day AS (
  SELECT ? AS start_day
), event_source AS (
  SELECT s.money_currency_code AS currency, 1 AS orderCount,
    s.quantity, s.order_amount AS orderMinor, s.payable_amount AS payableMinor,
    0 AS paidMinor,
    CASE WHEN COALESCE(s.deleted_at, '') = '' THEN s.arrears_amount ELSE 0 END AS arrearsMinor,
    0 AS returnsMinor, 0 AS returnsQty
  FROM sales_order s
  WHERE s.financial_effective = 1
    AND s.accounting_date >= (SELECT start_day FROM requested_day)
    AND s.accounting_date < (SELECT date(start_day, '+1 day') FROM requested_day)
  UNION ALL
  SELECT s.money_currency_code,
    CASE WHEN s.financial_effective = 1 THEN
      CASE json_extract(a.payload_json, '$.adjustmentType')
        WHEN 'order-delete' THEN -1 WHEN 'order-restore' THEN 1 ELSE 0 END
      ELSE 0 END,
    s.quantity * CASE WHEN s.financial_effective = 1 THEN
      CASE json_extract(a.payload_json, '$.adjustmentType')
        WHEN 'order-delete' THEN -1 WHEN 'order-restore' THEN 1 ELSE 0 END
      ELSE 0 END,
    a.order_amount, a.payable_amount, 0, 0, 0, 0
  FROM financial_adjustment a JOIN sales_order s ON s.id = a.order_id
  WHERE a.adjustment_date >= (SELECT start_day FROM requested_day)
    AND a.adjustment_date < (SELECT date(start_day, '+1 day') FROM requested_day)
  UNION ALL
  SELECT s.money_currency_code, 0, 0, 0, 0, p.cash_amount, 0, 0, 0
  FROM order_payment p JOIN sales_order s ON s.id = p.order_id
  WHERE p.recorded_action = 1 AND COALESCE(p.deleted_at, '') = ''
    AND p.pay_time >= (SELECT start_day FROM requested_day)
    AND p.pay_time < (SELECT date(start_day, '+1 day') FROM requested_day)
  UNION ALL
  SELECT r.money_currency_code, 0, 0, 0, 0, 0, 0, r.deduction_amount, r.quantity
  FROM return_order r
  WHERE COALESCE(r.deleted_at, '') = ''
    AND r.return_date >= (SELECT start_day FROM requested_day)
    AND r.return_date < (SELECT date(start_day, '+1 day') FROM requested_day)
)
SELECT currency, SUM(orderCount) AS orderCount, SUM(quantity) AS quantity,
  SUM(orderMinor) AS orderMinor, SUM(payableMinor) AS payableMinor,
  SUM(paidMinor) AS paidMinor, SUM(arrearsMinor) AS arrearsMinor,
  SUM(returnsMinor) AS returnsMinor, SUM(returnsQty) AS returnsQty
FROM event_source GROUP BY currency ORDER BY currency;
