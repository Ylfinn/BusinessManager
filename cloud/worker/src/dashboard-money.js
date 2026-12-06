import Money from '../../../src/shared/money.js';
import Wire from '../../../src/shared/money-wire.js';
import Ratio from '../../../src/shared/exact-ratio.js';
import {ApiError} from './core.js';
export const supportedCurrencies=Object.keys(Money.CURRENCY_DEFINITIONS);
export function validateMoneySnapshot(value,module=value?.module){
  if(value?.amountFormatVersion!==2||value.amountEncoding!=='decimal')throw new ApiError('DASHBOARD_MONEY_CONTRACT_INVALID','新版金额快照缺少明确的十进制协议。',400);
  const invalid=message=>{throw new ApiError('DASHBOARD_MONEY_CONTRACT_INVALID',message,400);};
  const inventory=['inventorySituation','inventoryWarn'].includes(module);
  const extraFields=inventory?['value']:module==='commissionStats'?['commission']:module?.startsWith('finance')?['adjustments','income','expense','transferIn','transferOut','netChange','periodOpeningBalance']:[];
  const rawAllowed=(key,location)=>key==='commissionAmount'&&/\.allocations\[\d+\]\.commissionAmount$/.test(location)
    ||['paymentCommission','returnCommission'].includes(key)&&/\.(?:summary|rows\[\d+\])\./.test(location);
  const check=(record,location='payload',parentKey='')=>{
    if(!record||typeof record!=='object')return record;
    if(Array.isArray(record))return record.map((row,index)=>check(row,`${location}[${index}]`,parentKey));
    if(record.encoding==='exact-ratio'){
      if(!rawAllowed(parentKey,location))invalid('精确比例只能出现在声明的原始佣金计算字段。');
      if(Object.keys(record).some(key=>!['encoding','numerator','denominator'].includes(key)))invalid('精确计算值包含额外字段。');
      Ratio.parseRatio(record);return {...record};
    }
    if(record.amountFormatVersion!==undefined&&record.amountFormatVersion!==2)throw new ApiError('DASHBOARD_MONEY_CONTRACT_INVALID','金额快照混入了旧格式。',400);
    if(record.amountEncoding!==undefined&&record.amountEncoding!=='decimal')throw new ApiError('DASHBOARD_MONEY_CONTRACT_INVALID','不能通过客户端标记改变金额解释。',400);
    const result={};
    for(const [key,item] of Object.entries(record)){
      if(['__proto__','constructor','prototype'].includes(key))invalid('金额快照包含非法结构字段。');
      if(key==='amountFields')continue; // Field meaning comes from the server contract.
      const monetary=Wire.fields.has(key)||extraFields.includes(key);
      if(monetary&&item!==null&&item!==undefined&&typeof item!=='string'&&!(item&&typeof item==='object'&&!Array.isArray(item)&&item.encoding==='exact-ratio'&&rawAllowed(key,`${location}.${key}`)))invalid(`金额字段 ${key} 必须是十进制字符串。`);
      if(monetary&&item==='')invalid(`金额字段 ${key} 不能使用空字符串。`);
      result[key]=check(item,`${location}.${key}`,key);
    }
    const declared=extraFields.filter(key=>Object.hasOwn(result,key));
    if(declared.length)result.amountFields=declared;
    return result;
  };value=check(value);
  if(['inventorySituation','inventoryWarn'].includes(module))value={...value,rows:(value.rows||[]).map(row=>({...row,amountFields:[...new Set([...(row.amountFields||[]),'value'])]})),
    summary:{...value.summary,amountFields:[...new Set([...(value.summary?.amountFields||[]),'value'])],...(value.summary?.byCurrency?{byCurrency:value.summary.byCurrency.map(row=>({...row,amountFields:['value']}))}:{})}};
  return Wire.transform(value,{direction:'decode'});
}
export function queryMoneySnapshot(module,params,payload,queryLegacy){
  let decoded=validateMoneySnapshot(payload,module);
  const currencies=[...new Set(decoded.rows.map(row=>row.currencyCode||row.currency).filter(code=>typeof code==='string'))];
  let currencyCode=params.get('currencyCode')||decoded.currencyCode||(currencies.length===1?currencies[0]:null);
  if(currencyCode)currencyCode=Money.moneyContext(currencyCode).currencyCode;
  if(!currencyCode&&currencies.length>1)return {...payload,rows:[],total:0,source:'unavailable',errorCode:'DASHBOARD_CURRENCY_REQUIRED',queryNotice:'请选择币种后查看金额。',availableCurrencies:currencies};
  const originalComplete=payload.summaryComplete!==false&&!payload.truncated&&Number(payload.total||0)<=payload.rows.length;
  const rows=decoded.rows.filter(row=>!currencyCode||!(row.currencyCode||row.currency)||(row.currencyCode||row.currency)===currencyCode);
  const selectedSummary=decoded.summary?.byCurrency?.find(row=>row.currencyCode===currencyCode);
  decoded={...decoded,currencyCode,rows,summary:selectedSummary||decoded.summary,total:originalComplete?rows.length:decoded.total};
  let result=queryLegacy(module,params,decoded);
  const filtered=rows.length!==payload.rows.length||['search','startDate','endDate','categoryIds','color','status','arrearsOnly'].some(key=>params.get(key));
  if(filtered){
    const summary={...decoded.summary,...result.summary,currencyCode};
    for(const [key,value] of Object.entries(summary))if(Wire.fields.has(key)||summary.amountFields?.includes(key)){
      if(!originalComplete)summary[key]=null;
      else if(value?.encoding==='exact-ratio'){
        summary[key]=result.rows.every(row=>Object.hasOwn(row,key)&&row[key]!==null)?Ratio.serializeRatio(result.rows.reduce((sum,row)=>Ratio.addRatio(sum,
          row[key]?.encoding==='exact-ratio'?Ratio.parseRatio(row[key]):Ratio.ratio(BigInt(Money.checkedMinor(row[key])))),Ratio.ratio(0n))):null;
      }
      else if(result.rows.every(row=>Object.hasOwn(row,key)))summary[key]=Money.addMinorAmounts(result.rows.map(row=>row[key]||0));
      else if(key==='value'&&['inventorySituation','inventoryWarn'].includes(module))summary[key]=Money.addMinorAmounts(result.rows.map(row=>row.value||0));
      else summary[key]=null;
    }
    for(const key of ['quantity','orderCount','returnsQty'])if(Object.hasOwn(summary,key)&&result.rows.every(row=>Object.hasOwn(row,key)))summary[key]=Money.addMinorAmounts(result.rows.map(row=>row[key]||0));
    if(['inventorySituation','inventoryWarn'].includes(module))summary.stock=Money.addMinorAmounts(result.rows.map(row=>row.stock??row.total??0));
    if(Object.hasOwn(summary,'total'))summary.total=result.rows.length;
    if(summary.byCurrency)summary.byCurrency=summary.byCurrency.filter(row=>row.currencyCode===currencyCode);
    result={...result,summary,summaryComplete:originalComplete,queryNotice:!originalComplete?(result.queryNotice||'当前币种或筛选条件的镜像不完整，请连接主电脑获取完整结果。'):result.queryNotice};
  }
  return {...Wire.envelope(result,currencyCode),queryVersion:4};
}
export async function supportsMoneyV2(env){
  const result=await env.DB.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('dashboard_sales_item_period') WHERE name='sales_amount_minor'").first();
  return Number(result?.n)===1;
}
export async function supportsOrderPricing(env){
  const result=await env.DB.prepare("SELECT (SELECT COUNT(*) FROM pragma_table_info('dashboard_tenant') WHERE name='order_pricing_version') + (SELECT COUNT(*) FROM pragma_table_info('dashboard_sales_projection_state') WHERE name='order_pricing_version') AS n").first();
  return Number(result?.n)===2;
}
export function financialKey(key,value){return Wire.fields.has(key)&&(typeof value==='number'||typeof value==='string'&&/^-?\d+(?:\.\d+)?$/.test(value));}
