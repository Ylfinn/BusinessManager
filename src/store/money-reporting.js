const { moneyContext, checkedMinor } = require("../shared/money");

const METRICS = Object.freeze({ orderCount:'order_count', quantity:'quantity', orderAmount:'order_amount', payableAmount:'payable_amount',
  arrearsAmount:'arrears', paidAmount:'cash_amount', prepaymentDeduction:'prepayment_deduction', returnDeduction:'return_deduction',
  commissionDeduction:'commission_deduction', orderSettlement:'settlement_amount', pastPayment:'past_payment', returnsAmount:'returns_amount',
  returnsQty:'returns_quantity', returnCount:'return_count', receivableReduction:'receivable_reduction', actualReceived:'arrival_amount', actualRefunded:'refund_amount',
  performanceAmount:'sales_performance' });
const SUPPORTED = new Set(['dailySales','customerAccounts','customerArrears','yearPurchaseRanking','salesRepStats','merchandisingStats','salesRanking']);
const clean = value => String(value ?? '').trim();
function reportDates(filters,h) {
  let start=clean(filters.startDate || filters.fromDate || filters.from || filters.dateFrom), end=clean(filters.endDate || filters.toDate || filters.to || filters.dateTo);
  const period=clean(filters.period || filters.selectedPeriod || filters.month || filters.date || (filters.year && filters.periodMonth ? `${filters.year}-${filters.periodMonth}` : filters.year));
  const invalid=()=>{throw Object.assign(new Error('统计期间无效，请确认起止日期。'),{code:'REPORT_PERIOD_INVALID'});};
  if (!start && !end && period && period!=='all' && period!=='总榜') {
    if (/^\d{4}-\d{2}$/.test(period)) { const [year,month]=period.split('-').map(Number); if(month<1||month>12) invalid(); start=period+'-01'; end=period+'-'+new Date(Date.UTC(year,month,0)).getUTCDate(); }
    else if (/^\d{4}$/.test(period)) {start=period+'-01-01';end=period+'-12-31';}
    else if (/^\d{4}-\d{2}-\d{2}$/.test(period)) start=end=period;
    else if (/^\d{4}-W\d{2}$/.test(period)) {const range=h.isoWeekRange(period);if(!range)invalid();start=range.start;end=range.end;}
    else invalid();
  }
  for(const date of [start,end].filter(Boolean)) {try{require('../shared/business-time').businessInstant(date,'UTC');}catch{invalid();}}
  if(start && end && start>end) invalid();
  return {...filters,startDate:start,endDate:end};
}
function queryMoneyStats(db, module, options, h) {
  if (!SUPPORTED.has(module)) return null;
  const filters = reportDates(options.filters || {},h), params = {}, where = ['1=1'];
  h.appendDateRangeFilter(where, params, 'e.event_date', filters);
  h.appendSalesRepScopeFilter(where, params, 'e.sales_rep_key', filters, 'v2SalesScope');
  if (clean(filters.currencyCode || filters.currency) && clean(filters.currencyCode || filters.currency) !== 'all') {
    params.$currency = moneyContext(filters.currencyCode || filters.currency).currencyCode; where.push('e.currency_code=$currency');
  }
  const nameFilter = (column, value, key, exact) => {
    if (!clean(value)) return;
    params[key] = exact ? clean(value).toLowerCase() : `%${clean(value).toLowerCase().replace(/[!%_]/g, '!$&')}%`;
    const normalized=['e.customer_key','e.sales_rep_key'].includes(column)?column:`lower(${column})`;
    where.push(exact ? `${normalized}=${key}` : `${normalized} LIKE ${key} ESCAPE '!'`);
  };
  nameFilter('e.customer_key', filters.exactCustomer || filters.customer || filters.customerName, '$customer', Boolean(filters.exactCustomer));
  nameFilter('e.sales_rep_key', filters.exactSalesRep || filters.salesRep || filters.salesRepName, '$rep', Boolean(filters.exactSalesRep));
  const goods = ['merchandisingStats','salesRanking'].includes(module);
  const family=module==='merchandisingStats' && options.reportProductSummary===true;
  const familyName=family?h.canonicalGoodsSnapshotNameSql('e.item_name','g.name','cp.path'):'';
  const projection=require('./money-projection-support').reportProjectionSource(db,module,filters);
  Object.assign(params,projection.params || {});
  const source = projection.table;
  if (goods) {
    nameFilter('e.item_name', filters.product || filters.name || filters.search, '$product');
    nameFilter('e.size', filters.size, '$size', true); nameFilter('e.color', filters.color, '$color', true);
    if (Number(filters.goodsId)>0) { params.$goods=Number(filters.goodsId); where.push('e.goods_id=$goods'); }
    if (Number(filters.categoryId)>0) {params.$category=Number(filters.categoryId);where.push(`g.category_id IN (WITH RECURSIVE descendants(id) AS (SELECT id FROM goods_category WHERE id=$category UNION ALL SELECT c.id FROM goods_category c JOIN descendants d ON c.parent_id=d.id) SELECT id FROM descendants)`);}
  } else if (clean(filters.search || filters.name)) {
    nameFilter(module === 'salesRepStats' ? 'e.sales_rep' : 'e.customer', filters.search || filters.name, '$search');
  }
  const byRep = module === 'salesRepStats', daily = module === 'dailySales';
  const group = family ? `e.currency_code,${familyName}` : goods ? 'e.currency_code,e.goods_id,e.item_name,e.size,e.color' : daily ? 'e.currency_code,e.event_date'
    : byRep ? 'e.currency_code,e.sales_rep_key' : 'e.currency_code,e.customer_id,e.customer_key';
  if(!goods && !daily && source!=='money_financial_event') {
    const names=byRep?['e.sales_rep']:['e.customer','e.sales_rep'];
    // A SQL grouped report historically selects a source snapshot for its
    // ungrouped label. A coarser row must not choose a different historical
    // representative/name when that label varies within the requested group.
    const mixed=h.scalar(db,`SELECT 1 FROM ${source} e WHERE ${where.join(' AND ')} GROUP BY ${group}
      HAVING ${names.map(column=>`COUNT(DISTINCT ${column})>1`).join(' OR ')} LIMIT 1`,params,0);
    if(mixed)projection.headerReference=true;
  }
  const references=[];
  let customerLabel='e.customer',representativeLabel='e.sales_rep';
  if(projection.headerReference) {
    references.push(`source_headers AS MATERIALIZED (SELECT e.currency_code,${byRep?'e.sales_rep_key,e.sales_rep':"e.customer_id,e.customer_key,e.customer,e.sales_rep,MIN(CASE WHEN e.arrears>0 THEN e.event_date END) AS headerOldest"}
      FROM money_financial_event e WHERE ${where.join(' AND ')} GROUP BY ${group})`);
    const match=byRep?'s.sales_rep_key=e.sales_rep_key':'s.customer_id IS e.customer_id AND s.customer_key=e.customer_key';
    representativeLabel=`(SELECT s.sales_rep FROM source_headers s WHERE s.currency_code=e.currency_code AND ${match})`;
    if(!byRep)customerLabel=`(SELECT s.customer FROM source_headers s WHERE s.currency_code=e.currency_code AND ${match})`;
  }
  let customerCount="COUNT(DISTINCT CASE WHEN e.event_type='order' THEN e.customer_id END)";
  let oldestDate='MIN(CASE WHEN e.arrears>0 THEN e.event_date END)';
  if(projection.customerReference) {
    const key=daily?'event_date':'sales_rep_key';
    references.push(`customer_counts AS MATERIALIZED (SELECT e.currency_code,e.${key} AS referenceKey,COUNT(DISTINCT e.customer_id) AS count
      FROM money_financial_rollup e WHERE ${where.join(' AND ')} AND e.event_type='order' GROUP BY e.currency_code,e.${key})`);
    customerCount=`COALESCE((SELECT c.count FROM customer_counts c WHERE c.currency_code=e.currency_code AND c.referenceKey=e.${key}),0)`;
  }
  if(projection.oldestReference) {
    references.push(`oldest_arrears AS MATERIALIZED (SELECT e.currency_code,e.customer_id,e.customer_key,MIN(e.event_date) AS oldestDate
      FROM money_financial_rollup e WHERE ${where.join(' AND ')} AND e.arrears>0 GROUP BY e.currency_code,e.customer_id,e.customer_key)`);
    oldestDate='(SELECT a.oldestDate FROM oldest_arrears a WHERE a.currency_code=e.currency_code AND a.customer_id IS e.customer_id AND a.customer_key=e.customer_key)';
  }
  const header = family ? `MIN(e.goods_id) AS goodsId,${familyName} AS name,'' AS size,'' AS color,MIN(COALESCE(cp.priority_path,'~')) AS categorySortPath,
    MIN(COALESCE(g.sort_order,9007199254740991)) AS goodsPriority,0 AS colorPriority` : goods ? `e.goods_id AS goodsId,e.item_name AS name,e.size,e.color,MIN(COALESCE(cp.priority_path,'~')) AS categorySortPath,
    MIN(COALESCE(g.sort_order,9007199254740991)) AS goodsPriority,${h.goodsColorPriorityValueSql('e.color')} AS colorPriority`
    : daily ? 'e.event_date AS date' : byRep ? `${representativeLabel} AS name,e.sales_rep_key AS entityKey`
      : `${customerLabel} AS name,e.customer_id AS sourceCustomerId,${representativeLabel} AS salesRep,${oldestDate} AS oldestDate`;
  const metrics = goods ? 'money_sum(e.quantity) AS salesQty,money_sum(e.amount) AS salesAmount'
    : Object.entries(METRICS).map(([field, column]) => `money_sum(e.${column}) AS ${field}`).join(',')
      + ",money_sum(e.customer_commission) AS customerCommission"
      + ",money_sales_sum(e.sales_commission,e.currency_code,e.sales_policy,substr(e.event_date,1,7)) AS commissionAmount"
      + ",GROUP_CONCAT(DISTINCT NULLIF(e.sales_rate,'')) AS rateSnapshots"
      + `,${customerCount} AS customerCount`;
  let order = daily ? `date ${filters.sortOrder === 'desc' ? 'DESC' : 'ASC'},currencyCode` : 'currencyCode,name COLLATE NOCASE';
  if(module==='merchandisingStats') order=`currencyCode,categorySortPath,colorPriority,${h.goodsSizeOrderSql('size')},goodsPriority,name COLLATE NOCASE,goodsId`;
  if(family)order='currencyCode,categorySortPath,goodsPriority,name COLLATE NOCASE,goodsId';
  if (module === 'salesRanking') order = `currencyCode,${filters.metric === 'amount' ? 'salesAmount DESC,salesQty DESC' : 'salesQty DESC,salesAmount DESC'},name COLLATE NOCASE,size,color,goodsId`;
  if (module === 'yearPurchaseRanking') order = 'currencyCode,orderAmount DESC,paidAmount DESC,name COLLATE NOCASE,sourceCustomerId';
  if (byRep) order = 'currencyCode,commissionAmount DESC,name COLLATE NOCASE';
  const having = module === 'customerArrears' ? ' HAVING money_sum(e.arrears)>0' : '';
  const joins = goods ? ' LEFT JOIN goods g ON g.id=e.goods_id LEFT JOIN category_path cp ON cp.id=g.category_id' : '';
  const summaryHeader=goods || daily?header:byRep?'e.sales_rep AS name,e.sales_rep_key AS entityKey'
    :'e.customer AS name,e.customer_id AS sourceCustomerId,e.sales_rep AS salesRep,NULL AS oldestDate';
  const makeCte=(selectedHeader,selectedReferences)=>`${goods ? h.goodsCategoryPathCte()+',' : 'WITH'} ${selectedReferences.length?selectedReferences.join(',')+',':''}${byRep?'base_grouped':'grouped'} AS (SELECT e.currency_code AS currencyCode,${selectedHeader},${metrics} FROM ${source} e ${joins} WHERE ${where.join(' AND ')} GROUP BY ${group}${having})`;
  let cte=makeCte(header,references),summaryCte=makeCte(summaryHeader,references.filter(reference=>reference.startsWith('customer_counts ')));
  if(byRep) {
    const zone=h.scalar(db,"SELECT value FROM app_meta WHERE key='commission_business_time_zone'",{},'Africa/Lagos');
    params.$salaryPeriod=(filters.endDate || filters.startDate || require('../shared/business-time').businessDateTime(new Date(),zone).date).slice(0,7);
    const salaryWhere=['p.effective_period<=$salaryPeriod'];
    h.appendSalesRepScopeFilter(salaryWhere,params,'r.name_key',filters,'salaryScope');
    if(params.$currency) salaryWhere.push('p.money_currency_code=$currency');
    if(params.$rep) salaryWhere.push(filters.exactSalesRep?'r.name_key=$rep':"r.name_key LIKE $rep ESCAPE '!'");
    if(params.$search) salaryWhere.push("lower(r.name) LIKE $search ESCAPE '!'");
    const salaryCte=`,salary_profiles AS (SELECT r.id AS sourceRepId,r.name,r.name_key AS entityKey,r.phone,p.money_currency_code AS currencyCode,p.base_salary AS baseSalary
      FROM sales_rep_salary_history p JOIN sales_representative r ON r.id=p.sales_rep_id WHERE ${salaryWhere.join(' AND ')}
      AND NOT EXISTS(SELECT 1 FROM sales_rep_salary_history next WHERE next.sales_rep_id=p.sales_rep_id AND next.money_currency_code=p.money_currency_code AND next.effective_period>p.effective_period AND next.effective_period<=$salaryPeriod)),
      all_groups AS (SELECT * FROM base_grouped UNION ALL SELECT p.currencyCode,p.name,p.entityKey,${Object.keys(METRICS).map(()=>0).join(',')},0,0,'',0 FROM salary_profiles p
        WHERE NOT EXISTS(SELECT 1 FROM base_grouped b WHERE b.currencyCode=p.currencyCode AND b.entityKey=p.entityKey)),
      grouped AS (SELECT b.*,p.sourceRepId,p.phone,COALESCE(p.baseSalary,0) AS baseSalary,
        money_add(COALESCE(p.baseSalary,0),b.commissionAmount) AS totalSalary,CASE WHEN p.sourceRepId IS NULL THEN 0 ELSE 1 END AS salaryConfigured
        FROM all_groups b LEFT JOIN salary_profiles p ON p.entityKey=b.entityKey AND p.currencyCode=b.currencyCode)`;
    cte+=salaryCte;summaryCte+=salaryCte;
  }
  const total = Number(h.scalar(db, daily
    ? `SELECT COUNT(*) FROM (SELECT 1 FROM ${source} e WHERE ${where.join(' AND ')} GROUP BY ${group})`
    : `${summaryCte} SELECT COUNT(*) FROM grouped`, params, 0));
  const pageSize = Math.max(1, Math.min(500, Math.trunc(Number(options.pageSize) || 30))), pageCount = Math.max(1, Math.ceil(total/pageSize));
  const requested = Math.max(1, Math.trunc(Number(options.page) || 1));
  if (options.pagePolicy === 'strict' && requested > pageCount) throw Object.assign(new Error('导出期间记录页数发生变化，请重新导出。'), { code:'REPORT_DATA_CHANGED' });
  const page = Math.min(requested, pageCount);
  const columns = goods ? ['salesQty','salesAmount'] : [...Object.keys(METRICS),'customerCommission','commissionAmount','customerCount'];
  if(byRep) columns.push('baseSalary','totalSalary');
  const readGroups = (limit,offset) => h.rows(db, `${cte} SELECT ROW_NUMBER() OVER (ORDER BY ${order}) AS id,ROW_NUMBER() OVER(PARTITION BY currencyCode ORDER BY ${order}) AS currencyRank,* FROM grouped ORDER BY ${order} LIMIT $limit OFFSET $offset`, {
    ...params,$limit:limit,$offset:offset });
  // Small sets of SQL-aggregated groups (for example two currencies for one
  // day) can supply both the summary and page. Never materialize unbounded
  // business rows; larger group sets keep their database-paged query path.
  const groupedRows = total <= 500 ? readGroups(500,0) : null;
  let summaries;
  if (groupedRows) {
    const totals = new Map();
    for (const row of groupedRows) {
      const summary = totals.get(row.currencyCode) || {currencyCode:row.currencyCode,total:0,...(byRep?{salariesComplete:1}:{})};
      summary.total++;
      for (const column of columns) summary[column] = BigInt(summary[column] || 0) + BigInt(checkedMinor(row[column] || 0, `统计 ${column}`));
      if (byRep) summary.salariesComplete = Math.min(summary.salariesComplete,Number(row.salaryConfigured));
      totals.set(row.currencyCode,summary);
    }
    summaries = [...totals.values()].sort((a,b)=>a.currencyCode.localeCompare(b.currencyCode));
  } else summaries = h.rows(db, `${summaryCte} SELECT currencyCode,COUNT(*) AS total,${columns.map(column=>`money_sum(${column}) AS ${column}`).join(',')}${byRep?',MIN(salaryConfigured) AS salariesComplete':''} FROM grouped GROUP BY currencyCode ORDER BY currencyCode`, params);
  const map = row => {
    for (const key of columns) row[key] = checkedMinor(row[key] || 0, `统计 ${key}`);
    if (!goods) Object.assign(row, { goodsQty:row.quantity, arrears:row.arrearsAmount, totalReceived:row.paidAmount,
      commissionBalance:row.commissionDeduction, returnBalance:row.returnDeduction,
      receivedPlusCommission:checkedMinor(BigInt(row.paidAmount)+BigInt(row.prepaymentDeduction)+BigInt(row.commissionDeduction)) });
    if(byRep) {
      if(row.salaryConfigured===0 || row.salariesComplete===0) {row.baseSalary=null;row.totalSalary=null;}
      row.commissionRates=clean(row.rateSnapshots).split(',').filter(Boolean).map(Number);
      row.commissionRate=row.commissionRates.length===1?row.commissionRates[0]:null;
      row.periodBusinessCount=(row.orderCount || 0)+(row.returnCount || 0);
    }
    return { ...row, amountFormatVersion:2, amountEncoding:'minor-integer' };
  };
  const byCurrency = summaries.map(map);
  let rows = (groupedRows ? groupedRows.slice((page-1)*pageSize,page*pageSize) : readGroups(pageSize,(page-1)*pageSize)).map(map);
  if (goods) rows = rows.map(row => ({ ...row, rank:row.currencyRank, minGoodsId:row.goodsId, itemName:row.name,
    period:clean(filters.period || filters.month) || (filters.startDate ? `${filters.startDate} ~ ${filters.endDate}` : '总榜') }));
  return { rows,total,page,pageSize,pageCount,amountFormatVersion:2,amountEncoding:'minor-integer',
    currencyCode:byCurrency.length===1 ? byCurrency[0].currencyCode : null,
    summary: { ...(byCurrency.length===1 ? byCurrency[0] : Object.fromEntries(columns.map(key=>[key,null]))), total,byCurrency,multipleCurrencies:byCurrency.length>1 } };
}
module.exports = { queryMoneyStats, MONEY_REPORT_METRICS:METRICS };
