const {moneyContext,checkedMinor}=require('../shared/money');

// Account balances belong to customer ID + currency. A company currency switch
// must not hide an older account or relabel its transactions with today's code.
function queryMoneyAccounts(db,options,h) {
  const filters=options.filters || {},params={},where=["trim(c.name)<>''"];
  const directory=options.directory===true;
  const financialSource=directory?require('./money-projection-support').projectionSource(db,'financialCustomerMonth'):'money_financial_event';
  const financialDatesSource=directory?require('./money-projection-support').projectionSource(db,'financial'):'money_financial_event';
  h.appendSalesRepScopeFilter(where,params,'c.sales_rep',filters,'moneyAccountScope');
  const like=(column,value,key)=>{if(!String(value || '').trim())return;params[key]=`%${String(value).trim().toLowerCase().replace(/[!%_]/g,'!$&')}%`;where.push(`lower(${column}) LIKE ${key} ESCAPE '!'`);};
  if(filters.exactCustomer || filters.exactName) {params.$exact=String(filters.exactCustomer || filters.exactName).trim().toLowerCase();where.push('c.name_key=$exact');}
  else like('c.name',filters.customer || filters.name || filters.search,'$name');
  like('c.phone',filters.phone,'$phone');
  if(filters.exactSalesRep) {params.$rep=String(filters.exactSalesRep).trim().toLowerCase();where.push('lower(c.sales_rep)=$rep');}
  else like('c.sales_rep',filters.salesRep,'$rep');
  if(filters.excludeMerged===true || filters.excludeMerged==='true')where.push("NOT EXISTS(SELECT 1 FROM customer_commission_merge m WHERE m.source_customer_id=c.id AND m.status='completed')");
  params.$company=moneyContext(h.scalar(db,"SELECT value FROM system_config WHERE code='currency_code'",{},'')).currencyCode;
  const selection=[];
  if(filters.currencyCode || filters.currency) {params.$currency=moneyContext(filters.currencyCode || filters.currency).currencyCode;selection.push('x.currencyCode=$currency');}
  if(filters.balanceType==='return')selection.push('x.returnBalance>0');
  if(filters.balanceType==='commission')selection.push('x.commissionBalance>0');
  params.$directoryCurrency=params.$currency || params.$company;
  const financialWhere=['e.currency_code=$directoryCurrency'];
  h.appendSalesRepScopeFilter(financialWhere,params,'e.sales_rep_key',filters,'directoryEventScope');
  const fields={orderCount:'order_count',goodsQty:'quantity',orderAmount:'order_amount',payableAmount:'payable_amount',paidAmount:'settlement_amount',arrears:'arrears',returnsAmount:'returns_amount',returnsQty:'returns_quantity',pastPayment:'past_payment',commission:'customer_commission'};
  if(directory && ['yes','true','1','no','false','0'].includes(String(filters.hasArrears)))where.push(`${['no','false','0'].includes(String(filters.hasArrears))?'NOT ':''}EXISTS(SELECT 1 FROM ${financialSource} e WHERE e.customer_id=c.id AND e.arrears>0 AND ${financialWhere.join(' AND ')})`);
  const cte=`WITH customers AS (SELECT c.id,c.name,c.name_key,c.phone,c.address,c.sales_rep${directory?',c.payload_json':''} FROM customer c WHERE ${where.join(' AND ')}),
    currencies AS (${directory?'SELECT id AS customer_id,$directoryCurrency AS currency FROM customers':`SELECT id AS customer_id,$company AS currency FROM customers
      UNION SELECT customer_id,currency_code FROM customer_return_account
      UNION SELECT customer_id,currency_code FROM customer_commission_account`}),
    grouped AS (SELECT c.id,c.id AS sourceCustomerId,c.name,c.phone,c.address,c.sales_rep AS salesRep,k.currency AS currencyCode,
      COALESCE(r.available_balance,0) AS returnBalance,COALESCE(a.available_balance,0) AS commissionBalance,
      COALESCE(a.recovery_balance,0) AS commissionRecoveryBalance,
      CASE WHEN s.status IS NULL OR s.status='ready' THEN 0 ELSE 1 END AS returnBalanceReviewRequired
      ${directory?',c.payload_json AS customerPayload':''}
      FROM currencies k JOIN customers c ON c.id=k.customer_id
      LEFT JOIN customer_return_account r ON r.customer_id=c.id AND r.currency_code=k.currency
      LEFT JOIN customer_return_account_state s ON s.customer_id=c.id
      LEFT JOIN customer_commission_account a ON a.customer_id=c.id AND a.currency_code=k.currency),
    selected AS (SELECT x.* FROM grouped x ${selection.length?'WHERE '+selection.join(' AND '):''})`;
  const total=Number(h.scalar(db,`${cte} SELECT COUNT(*) FROM selected`,params,0));
  const size=Math.max(1,Math.min(500,Math.trunc(Number(options.pageSize)||30))),pageCount=Math.max(1,Math.ceil(total/size));
  const requested=Math.max(1,Math.trunc(Number(options.page)||1));
  if(options.pagePolicy==='strict' && requested>pageCount)throw Object.assign(new Error('导出期间记录页数发生变化，请重新导出。'),{code:'REPORT_DATA_CHANGED'});
  const page=Math.min(requested,pageCount);
  const annotate=row=>{
    const {customerPayload,...values}=row;
    return {...(customerPayload?JSON.parse(customerPayload):{}),...values,returnBalance:checkedMinor(row.returnBalance),returnBalanceCurrencyCode:row.currencyCode,commissionBalance:checkedMinor(row.commissionBalance),commissionRecoveryBalance:checkedMinor(row.commissionRecoveryBalance),amountFormatVersion:2,amountEncoding:'minor-integer',...(directory?{amountFields:['commission'],moneyScope:'selected-currency'}:{})};
  };
  let records=h.rows(db,`${cte} SELECT * FROM selected ORDER BY name COLLATE NOCASE,id,currencyCode LIMIT $limit OFFSET $offset`,{...params,$limit:size,$offset:(page-1)*size});
  // Financial values are needed only for the visible customer page. Directory
  // counts and balance summaries must not aggregate every customer's history.
  if(directory && records.length) {
    const customerParams=Object.fromEntries(records.map((row,index)=>['$directoryCustomer'+index,row.id]));
    const financial=new Map(h.rows(db,`SELECT e.customer_id,${Object.entries(fields).map(([key,column])=>`money_sum(e.${column}) AS ${key}`).join(',')} FROM ${financialSource} e
      WHERE e.customer_id IN (${Object.keys(customerParams).join(',')}) AND ${financialWhere.join(' AND ')} GROUP BY e.customer_id`,{...params,...customerParams}).map(row=>[row.customer_id,row]));
    const oldest=new Map(h.rows(db,`SELECT e.customer_id,MIN(e.event_date) AS oldestDate FROM ${financialDatesSource} e
      WHERE e.customer_id IN (${Object.keys(customerParams).join(',')}) AND e.arrears>0 AND ${financialWhere.join(' AND ')} GROUP BY e.customer_id`,{...params,...customerParams}).map(row=>[row.customer_id,row.oldestDate]));
    records=records.map(row=>({...row,...Object.fromEntries(Object.keys(fields).map(key=>[key,financial.get(row.id)?.[key] || 0])),oldestDate:oldest.get(row.id) || null}));
  }
  const rows=records.map(annotate);
  const byCurrency=h.rows(db,`${cte} SELECT currencyCode,COUNT(*) AS total,money_sum(returnBalance) AS returnBalance,
    money_sum(commissionBalance) AS commissionBalance,money_sum(commissionRecoveryBalance) AS commissionRecoveryBalance
    FROM selected GROUP BY currencyCode ORDER BY currencyCode`,params).map(annotate);
  return {rows,total,page,pageSize:size,pageCount,amountFormatVersion:2,amountEncoding:'minor-integer',currencyCode:byCurrency.length===1?byCurrency[0].currencyCode:null,
    summary:{total,byCurrency,multipleCurrencies:byCurrency.length>1,...(byCurrency.length===1?byCurrency[0]:{returnBalance:null,commissionBalance:null,commissionRecoveryBalance:null}),
      ...(directory?{salesRepCounts:h.rows(db,`${cte} SELECT salesRep,COUNT(*) AS count FROM selected GROUP BY salesRep ORDER BY salesRep`,params)}:{})}};
}
module.exports={queryMoneyAccounts};
