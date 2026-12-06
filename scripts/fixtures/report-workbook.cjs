'use strict';
// Read the public dashboard layout by labels, without depending on row numbers
// or on the dashboard builder's internal metric list.
function readReportDashboard(XLSX, sheet) {
  if (!sheet) throw new Error('The exported daily summary worksheet is missing.');
  let currency = '';
  let valueColumn = -1, unitColumn = -1;
  const metrics = [];
  for (const row of XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' })) {
    if (typeof row[0] === 'string' && /^币种：[A-Z]{3}$/.test(row[0])) currency = row[0].slice(3);
    else if (row[0] === '完整指标') { valueColumn = row.indexOf('数值'); unitColumn = row.indexOf('单位'); }
    else if (currency && valueColumn >= 0 && typeof row[0] === 'string' && row[0] && [currency, '单', '件'].includes(row[unitColumn])) {
      metrics.push({ '指标': row[0], '数值': row[valueColumn], '币种': currency });
    }
  }
  return metrics;
}
module.exports = { readReportDashboard };
