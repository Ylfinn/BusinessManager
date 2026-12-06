const crypto=require('node:crypto');
const money=require('../shared/money');
const {projectionSource}=require('./money-projection-support');
async function createMoneySalesProjection(sqlite,{rows,scalar},options={}){
  const protocol=await import('../shared/dashboard-sales-protocol.mjs');
  const db=sqlite.db,referenceDate=options.referenceDate||require('../shared/business-time').businessDateTime(new Date(),scalar(db,"SELECT value FROM app_meta WHERE key='commission_business_time_zone'",{},'')||'Africa/Lagos').date,dailyFrom=protocol.salesDailyFrom(referenceDate);
  const fields={orderCount:'order_count',quantity:'quantity',orderAmount:'order_amount',payableAmount:'payable_amount',arrearsAmount:'arrears',
    paidAmount:'cash_amount',pastPayment:'past_payment',totalReceived:'cash_amount',returnDeduction:'return_deduction',commissionDeduction:'commission_deduction',
    returnsAmount:'returns_amount',returnsQty:'returns_quantity',prepaymentDeduction:'prepayment_deduction',orderSettlement:'settlement_amount',receivableReduction:'receivable_reduction',actualReceived:'arrival_amount',actualRefunded:'refund_amount'};
  let closed=false;const close=()=>{if(!closed){closed=true;db.close();}};
  try{
    db.run('BEGIN');const revision=Number(scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0));
    const daily=rows(db,`SELECT event_date,currency_code,${Object.entries(fields).map(([key,column])=>`money_sum(${column}) AS ${key}`).join(',')}
      FROM ${projectionSource(db,'financialDay')} GROUP BY event_date,currency_code ORDER BY event_date,currency_code`);
    db.run(`CREATE TEMP TABLE money_sales_export AS SELECT 'month' AS kind,substr(event_date,1,7) AS period,currency_code,item_name AS name,size,color,
      money_sum(quantity) AS salesQty,money_sum(amount) AS salesAmount FROM ${projectionSource(db,'goodsMonth')} GROUP BY substr(event_date,1,7),currency_code,item_name,size,color
      UNION ALL SELECT 'day',event_date,currency_code,item_name,size,color,money_sum(quantity),money_sum(amount) FROM ${projectionSource(db,'goodsDay')} WHERE event_date>=$from GROUP BY event_date,currency_code,item_name,size,color`,{$from:dailyFrom});
    db.run('CREATE INDEX money_sales_export_scope ON money_sales_export(kind,period,currency_code)');db.run('COMMIT');
    const scopes=new Map();
    const ensure=(kind,period,currencyCode)=>{money.moneyContext(currencyCode);const key=protocol.salesScopeKey(kind,period,currencyCode);
      if(!scopes.has(key))scopes.set(key,{key,kind,period,currencyCode,summary:Object.fromEntries(protocol.SALES_MONEY_METRICS.map(field=>[field,0]))});return scopes.get(key);};
    for(const row of daily){if(!protocol.validSalesDate(row.event_date))throw Error('销售事件日期无效。');const targets=[ensure('month',row.event_date.slice(0,7),row.currency_code)];
      if(row.event_date>=dailyFrom)targets.push(ensure('day',row.event_date,row.currency_code));
      for(const target of targets)for(const field of protocol.SALES_MONEY_METRICS)target.summary[field]=money.addMinorAmounts([target.summary[field],row[field]]);
    }
    for(const row of rows(db,'SELECT kind,period,currency_code,COUNT(*) AS count FROM money_sales_export GROUP BY kind,period,currency_code'))ensure(row.kind,row.period,row.currency_code).rowCount=row.count;
    const readChunk=(key,index)=>{if(closed)throw Error('销售投影读取已关闭。');const scope=scopes.get(key);if(!scope||!Number.isSafeInteger(index)||index<0)throw Error('销售分块无效。');
      return rows(db,`SELECT name,size,color,salesQty,salesAmount FROM money_sales_export WHERE kind=$kind AND period=$period AND currency_code=$currency
        ORDER BY salesQty DESC,salesAmount DESC,name COLLATE NOCASE,size COLLATE NOCASE,color COLLATE NOCASE LIMIT $limit OFFSET $offset`,
        {$kind:scope.kind,$period:scope.period,$currency:scope.currencyCode,$limit:protocol.SALES_CHUNK_SIZE,$offset:index*protocol.SALES_CHUNK_SIZE})
        .map(row=>protocol.salesMoneyItem({...row,currencyCode:scope.currencyCode,salesAmount:money.minorToDecimal(row.salesAmount,scope.currencyCode)}));};
    const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
    for(const scope of scopes.values()){
      for(const field of protocol.SALES_MONEY_METRICS)if(!protocol.SALES_COUNT_METRICS.includes(field))scope.summary[field]=money.minorToDecimal(scope.summary[field],scope.currencyCode);
      scope.rowCount ||= 0;scope.chunkHashes=[];for(let i=0;i<Math.ceil(scope.rowCount/protocol.SALES_CHUNK_SIZE);i++)scope.chunkHashes.push(sha(JSON.stringify(readChunk(scope.key,i))));
      scope.hash=sha(protocol.salesScopeDigestInput(scope));
    }
    const pricingVersion=Number(scalar(db,'SELECT MAX(version) FROM schema_migrations',{},0))>=19?2:1;
    const manifest={version:4,amountFormatVersion:2,...(pricingVersion===2?{orderPricingVersion:2}:{}),revision,referenceDate,dailyFrom,scopes:[...scopes.values()].sort((a,b)=>a.key.localeCompare(b.key))};
    manifest.hash=sha(protocol.salesManifestDigestInput(manifest));return {manifest,readChunk,close};
  }catch(error){try{db.run('ROLLBACK');}catch{}close();throw error;}
}
module.exports={createMoneySalesProjection};
