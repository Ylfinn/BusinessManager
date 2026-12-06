'use strict';
const crypto = require('node:crypto');

const columns = balance => `t.id, t.transaction_no AS transactionNo, t.transaction_type AS transactionType,
  t.account_id AS accountId, t.account_name_snapshot AS accountName, t.account_type_snapshot AS accountType,
  t.bank_name_snapshot AS bankName, t.account_last4_snapshot AS accountLast4,
  t.currency, t.amount, ${balance} AS balanceAfter, t.occurred_at AS occurredAt, t.occurred_date AS occurredDate,
  t.occurred_at_original AS occurredAtOriginal, t.date_source AS dateSource, t.entered_at AS enteredAt,
  t.actor_id AS actorId, t.actor, t.category_id AS categoryId, t.category_name_snapshot AS categoryName,
  t.category_direction_snapshot AS categoryDirection, t.counterparty, t.purpose, t.note, t.source_type AS sourceType,
  t.source_id AS sourceId, t.reversal_of_id AS reversalOfId, t.transfer_group AS transferGroup,
  t.exchange_rate AS exchangeRate, t.status`;
const effect = alias => `CASE
  WHEN ${alias}.transaction_type IN ('income','transfer_in') THEN ${alias}.amount
  WHEN ${alias}.transaction_type IN ('expense','transfer_out') THEN -${alias}.amount
  WHEN ${alias}.transaction_type IN ('reconciliation','reversal') THEN ${alias}.amount ELSE 0 END`;
const ascending = alias => `${alias}.occurred_date ASC,${alias}.occurred_at ASC,${alias}.id ASC`;
const descending = alias => `${alias}.occurred_date DESC,${alias}.occurred_at DESC,${alias}.id DESC`;
const position = alias => `(${alias}.occurred_date,${alias}.occurred_at,${alias}.id)`;

// Filter/page keys first. Each participating account's earlier history is
// aggregated once; the window contains only the interval between selected
// keys, including hidden transaction types needed for the true running balance.
// Neither window nor key snapshots carry notes or compatibility payloads.
function balancedKeysSql(whereSql, { paged = false, direction = 'DESC' } = {}) {
  if (!['ASC','DESC'].includes(direction)) throw new Error('Invalid finance ledger ordering');
  return `WITH selected_keys AS MATERIALIZED (
    SELECT t.id,t.account_id,t.occurred_date,t.occurred_at
    FROM finance_transaction t JOIN finance_account a ON a.id=t.account_id
    WHERE ${whereSql}
    ${paged ? `ORDER BY ${direction === 'ASC' ? ascending('t') : descending('t')} LIMIT $limit OFFSET $offset` : ''}
  ), ranked_keys AS MATERIALIZED (
    SELECT selected_keys.*,
      ROW_NUMBER() OVER(PARTITION BY account_id ORDER BY ${ascending('selected_keys')}) AS first_key,
      ROW_NUMBER() OVER(PARTITION BY account_id ORDER BY ${descending('selected_keys')}) AS last_key
    FROM selected_keys
  ), boundaries AS MATERIALIZED (
    SELECT first.account_id,first.occurred_date AS start_date,first.occurred_at AS start_at,first.id AS start_id,
      last.occurred_date AS end_date,last.occurred_at AS end_at,last.id AS end_id,account.opening_balance
    FROM ranked_keys first JOIN ranked_keys last ON last.account_id=first.account_id AND last.last_key=1
    JOIN finance_account account ON account.id=first.account_id WHERE first.first_key=1
  ), opening_balances AS MATERIALIZED (
    SELECT bounds.*,bounds.opening_balance+COALESCE((
      SELECT SUM(${effect('prior')}) FROM finance_transaction prior
      WHERE prior.account_id=bounds.account_id AND ${position('prior')}<(bounds.start_date,bounds.start_at,bounds.start_id)
    ),0) AS period_opening_balance FROM boundaries bounds
  ), interval_balances AS (
    SELECT history.id,opening.period_opening_balance+SUM(${effect('history')}) OVER(
      PARTITION BY history.account_id ORDER BY ${ascending('history')}
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS balance_after
    FROM opening_balances opening CROSS JOIN finance_transaction history ON history.account_id=opening.account_id
      AND ${position('history')}>=(opening.start_date,opening.start_at,opening.start_id)
      AND ${position('history')}<=(opening.end_date,opening.end_at,opening.end_id)
  ) SELECT selected.id,selected.occurred_date,selected.occurred_at,balances.balance_after
    FROM selected_keys selected JOIN interval_balances balances ON balances.id=selected.id`;
}

function pageSql(whereSql, { direction = 'DESC' } = {}) {
  return `WITH balanced_page AS MATERIALIZED (${balancedKeysSql(whereSql, { paged: true, direction })})
    SELECT ${columns('page.balance_after')} FROM balanced_page page CROSS JOIN finance_transaction t ON t.id=page.id
    ORDER BY ${direction === 'ASC' ? ascending('t') : descending('t')}`;
}

function createExportSnapshot(db, whereSql, params, h) {
  const table = 'finance_report_keys_' + crypto.randomBytes(12).toString('hex');
  // Ordered insertion gives a rowid cursor; no persistent schema/index changes.
  db.run(`CREATE TEMP TABLE ${table} AS SELECT id,balance_after FROM (
    ${balancedKeysSql(whereSql)}
  ) ORDER BY occurred_date ASC,occurred_at ASC,id ASC`, params);
  return {
    read(after, limit) {
      const result = h.rows(db, `SELECT page.rowid AS __cursor,${columns('page.balance_after')}
        FROM ${table} page CROSS JOIN finance_transaction t ON t.id=page.id
        WHERE page.rowid>$cursor ORDER BY page.rowid LIMIT $limit`, { $cursor: after, $limit: limit });
      return { cursor: result.at(-1)?.__cursor || after, rows: result.map(({ __cursor, ...row }) => row) };
    },
    close() { db.run(`DROP TABLE IF EXISTS ${table}`); }
  };
}

module.exports = { pageSql, createExportSnapshot };
