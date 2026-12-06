'use strict';
const { CURRENCY_MINOR_DIGITS } = require('../shared/money');
const groups = new Map();
for (const [code, digits] of Object.entries(CURRENCY_MINOR_DIGITS)) {
  if (!groups.has(digits)) groups.set(digits, []);
  groups.get(digits).push(code);
}

// Expressions come from the trusted store query builder. Search values remain
// bound parameters, and integer arithmetic preserves every historical cent.
function moneySearchSql(amountSql, currencySql) {
  const cases = [...groups].map(([digits, codes]) => {
    const factor = 10 ** digits;
    const value = digits === 0 ? `CAST(${amountSql} AS TEXT)`
      : `(CASE WHEN ${amountSql}<0 THEN '-' ELSE '' END || CAST(ABS(${amountSql})/${factor} AS TEXT)
        || '.' || printf('%0${digits}d',ABS(${amountSql})%${factor}))`;
    return `WHEN ${currencySql} IN (${codes.map(code => "'" + code + "'").join(',')}) THEN ${value}`;
  });
  return `(CASE ${cases.join(' ')} ELSE NULL END)`;
}
// SQLite numeric text consists of digits, signs, decimal/exponent notation,
// and its non-finite labels. Keep a conservative superset of those characters.
function numericTextSearchMayMatch(term) {
  return /^[0-9.eE+\-InfNaN]+$/i.test(term);
}
module.exports = { moneySearchSql, numericTextSearchMayMatch };
