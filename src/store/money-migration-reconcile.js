'use strict';
// A reviewed candidate view only. This module never writes a business table,
// changes a SQL monetary value, or treats a current catalog/rate as history.
const crypto = require('node:crypto');
const validation = require('./backup-validation-store');
const registry = require('../shared/money-fields.json');
const { decimalRatio, ratioEqual } = require('../shared/exact-ratio');

const COLLECTIONS = Object.freeze({ orders:'sales_order', returns:'return_order', goods:'goods', customers:'customer',
  salesReps:'sales_representative', goodsPriceHistory:'goods_price_history', financialAdjustments:'financial_adjustment',
  sampleRecords:'sample_record', inventoryMoves:'inventory_move' });
const ALIASES = Object.freeze({ order_amount:'orderAmount', payable_amount:'payableAmount', paid_amount:'paidAmount', arrears_amount:'arrearsAmount',
  unit_price:'unitPrice', amount:'amount', cash_amount:'cashAmount', return_deduction:'returnDeduction', commission_deduction:'commissionDeduction',
  base_salary:'baseSalary', price:'price', before_price:'beforePrice', after_price:'afterPrice' });
const camel = name => ALIASES[name] || name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
const RELATIONS = Object.freeze({
  sales_order:[['items','sales_order_item','order_id'],['paymentRecords','order_payment','order_id']],
  return_order:[['items','return_order_item','return_id']],
  sample_record:[['items','sample_record_item','sample_id']],
  inventory_move:[['items','inventory_move_item','move_id']],
  order_payment:[['allocations','order_payment_item_allocation','payment_id'],['paymentTenders','order_payment_tender','payment_id']]
});
const PARENTS = Object.freeze({ order_payment:['sales_order','paymentRecords','order_id'],
  order_payment_item_allocation:['order_payment','allocations','payment_id'], order_payment_tender:['order_payment','paymentTenders','payment_id'],
  sales_order_item:['sales_order','items','order_id'],return_order_item:['return_order','items','return_id'] });
const IDENTITIES = Object.freeze({
  sales_order:{id:'id',order_no:'orderNo',customer_id:'customerId',quantity:'quantity',commission_rule_version_id:'commissionRuleVersionId'},
  return_order:{id:'id',return_no:'returnNo',source_order_no:'sourceOrderNo',customer_id:'customerId',quantity:'quantity',commission_rule_version_id:'commissionRuleVersionId'},
  sales_order_item:{order_id:'parentId',order_no:'parentNo',goods_id:'goodsId',line_id:'lineId',quantity:'quantity',commission_rule_version_id:'commissionRuleVersionId',commission_eligible:'commissionEligible'},
  return_order_item:{return_id:'parentId',return_no:'parentNo',goods_id:'goodsId',source_order_line_id:'sourceOrderLineId',quantity:'quantity',commission_rule_version_id:'commissionRuleVersionId',commission_eligible:'commissionEligible'},
  sample_record_item:{sample_id:'parentId',sample_no:'parentNo',goods_id:'goodsId',quantity:'quantity'},
  inventory_move_item:{move_id:'parentId',move_no:'parentNo',goods_id:'goodsId',quantity:'quantity'},
  order_payment:{id:'id',order_id:'orderId',order_no:'orderNo',customer_id:'customerId',pay_time:'time',method:'method',source:'source',
    recorded_action:'recordedAction',commission_rule_version_id:'commissionRuleVersionId',commission_event_key:'commissionEventKey',commission_period:'commissionPeriod'},
  order_payment_item_allocation:{id:'id',payment_id:'paymentId',order_id:'orderId',order_no:'orderNo',order_line_id:'orderLineId',goods_id:'goodsId',commission_rule_version_id:'commissionRuleVersionId'},
  order_payment_tender:{id:'id',payment_id:'paymentId',line_index:'lineIndex',method:'method',currency:'currency',finance_account_id:'financeAccountId',finance_transaction_id:'financeTransactionId'},
  financial_adjustment:{id:'id',adjustment_no:'adjustmentNo',order_no:'orderNo'},
  goods:{id:'id'},customer:{id:'id'},sales_representative:{id:'id'},goods_price_history:{id:'id',goods_id:'goodsId'}
});
const MATCHES = Object.freeze({
  sales_order_item:[['line_id','lineId'],['goods_id','goodsId'],['quantity','quantity']],
  return_order_item:[['source_order_line_id','sourceOrderLineId'],['goods_id','goodsId'],['quantity','quantity']],
  sample_record_item:[['goods_id','goodsId'],['quantity','quantity']], inventory_move_item:[['goods_id','goodsId'],['quantity','quantity']],
  order_payment:[['id','id'],['commission_event_key','commissionEventKey'],['pay_time','time'],['source','source'],['method','method'],['customer_id','customerId']],
  order_payment_item_allocation:[['id','id'],['order_line_id','orderLineId'],['goods_id','goodsId']],
  order_payment_tender:[['id','id'],['finance_transaction_id','financeTransactionId'],['line_index','lineIndex'],['method','method'],['finance_account_id','financeAccountId'],['currency','currency']]
});
const CURRENCY_PROPERTIES = ['currencyCode','commissionCurrencyCode','currency'];
const CURRENCY_COLUMNS = ['money_currency_code','commission_currency_code','currency_code','currency'];
const fieldSet = table => new Set((registry.sql[table] || []).map(camel));
const rawPayload = row => {
  if (!row?.payload_json) return {};
  const value = JSON.parse(row.payload_json);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('迁移兼容快照不是对象。');
  return value;
};
const own = (value,key) => Object.prototype.hasOwnProperty.call(value,key);
const identity = (row,index=0) => String(row.id ?? row.order_no ?? row.return_no ?? row.sample_no ?? row.order_id ?? index);
function evidenceValue(value) {
  if(typeof value==='string')return value.length<=512?value:{type:'string',length:value.length,sha256:crypto.createHash('sha256').update(value).digest('hex')};
  if(value===null || value===undefined || ['number','boolean'].includes(typeof value))return value;
  const encoded=JSON.stringify(value);
  return {type:Array.isArray(value)?'array':'object',...(Array.isArray(value)?{length:value.length}:{keys:Object.keys(value).slice(0,12)}),
    sha256:crypto.createHash('sha256').update(encoded).digest('hex')};
}
function equivalent(left,right) {
  if (left === right) return true;
  // The streaming backup canonicalizes object keys; SQL payload JSON retains
  // the original insertion order. Key order is not historical evidence.
  // Array order, unknown fields and every nested scalar still have to agree.
  if(Array.isArray(left)||Array.isArray(right))return Array.isArray(left)&&Array.isArray(right)&&left.length===right.length&&left.every((value,index)=>equivalent(value,right[index]));
  if(left&&right&&typeof left==='object'&&typeof right==='object') {
    const keys=Object.keys(left);return keys.length===Object.keys(right).length&&keys.every(key=>own(right,key)&&equivalent(left[key],right[key]));
  }
  if (typeof left === 'boolean' || typeof right === 'boolean') return Number(left) === Number(right);
  if (['number','string'].includes(typeof left) && ['number','string'].includes(typeof right)) {
    try { return ratioEqual(decimalRatio(left,{legacyNumber:true,exponent:true}),decimalRatio(right,{legacyNumber:true,exponent:true})); } catch {}
  }
  return JSON.stringify(left) === JSON.stringify(right);
}
function scalarMoney(value) {
  if (!['number','string'].includes(typeof value)) return false;
  try { decimalRatio(value,{legacyNumber:true,exponent:true});return true; } catch { return false; }
}
function mappedView(source,mapper) {
  if(Array.isArray(source))return new Proxy(source,{
    get(target,key,receiver){return typeof key==='string'&&/^(?:0|[1-9]\d*)$/.test(key)&&Number(key)<target.length?mapper(target[Number(key)],Number(key)):Reflect.get(target,key,receiver);},
    set(){throw new Error('迁移来源视图只读。');},defineProperty(){throw new Error('迁移来源视图只读。');},deleteProperty(){throw new Error('迁移来源视图只读。');}
  });
  return new validation.Rows(function*(){let n=0;for(const row of source)yield mapper(row,n++);},()=>source.length);
}
function createEvents(tables,limit,guard) {
  const context=tables[validation.CONTEXT];let memory,put,read;
  if (context) {
    const name='migration_reconcile_events_'+(++context.sequence);
    context.scratch.run('CREATE TABLE '+name+'(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID');
    put=context.scratch.native.prepare('INSERT OR IGNORE INTO '+name+'(key,value) VALUES(?,?)');
    read=context.scratch.native.prepare('SELECT value FROM '+name+' ORDER BY key');
  } else memory=new Map();
  return {
    add(event) {
      guard();const key=JSON.stringify([event.kind,event.table,event.id,event.location,event.source?.table,event.source?.id,event.source?.field]);
      const value=JSON.stringify(event);
      if(put)put.run(key,value);else if(!memory.has(key))memory.set(key,value);
    },
    summary() {
      guard();const hash=crypto.createHash('sha256');let changeCount=0,blockedCount=0;const evidence=[];
      const values=read?function*(){for(const row of read.iterate())yield row.value;}():[...memory].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,value])=>value);
      for(const value of values){guard();const event=JSON.parse(value);if(event.kind==='rebuild')changeCount++;else blockedCount++;
        hash.update(value+'\n');if(evidence.length<limit)evidence.push(event);}
      return {changeCount,blockedCount,evidence,evidenceTruncated:changeCount+blockedCount>evidence.length,fingerprint:hash.digest('hex')};
    }
  };
}

function createReconciledSource(snapshot,tables,{enabled=false,evidenceLimit=50,assertCurrent=()=>{}}={}) {
  const active=enabled===true,guard=()=>assertCurrent();
  const events=createEvents(tables,Math.max(0,Math.min(50,Number(evidenceLimit)||0)),guard),groups=new Map(),indices=new Map();
  const rowCache=new Map();let cacheBytes=0,inspected=false;
  const group=(table,column)=>{const key=table+':'+column;if(!groups.has(key))groups.set(key,validation.groupRows(tables,table,column));return groups.get(key);};
  const index=table=>{if(!indices.has(table))indices.set(table,validation.rowIndex(tables,table,'id',{stringKey:true}));return indices.get(table);};
  const event=(kind,table,row,location,before,after,source,reason)=>events.add({kind,table,id:identity(row),location,before:evidenceValue(before),after:evidenceValue(after),...(source?{source}:{}),...(reason?{reason}:{})});
  function validEvidence(table,row,object,scope) {
    let valid=true;
    for(const [column,property]of Object.entries(IDENTITIES[table]||{})) {
      if(row[column]==null || !own(object,property) || object[property]==null)continue;
      if(!equivalent(row[column],object[property])){event('blocked',table,row,scope+'.'+property,object[property],row[column],{table,id:identity(row),field:column},'原始身份、数量或历史规则与关系表不一致，不能重建。');valid=false;}
    }
    for(const column of ['customer_commission_rate','sales_commission_rate','commission_rate_scale']) {
      const property=camel(column);
      if(row[column]!=null && own(object,property) && object[property]!=null && !equivalent(row[column],object[property])) {
        event('blocked',table,row,scope+'.'+property,object[property],row[column],{table,id:identity(row),field:column},'历史费率不一致，不能自动重建。');valid=false;
      }
    }
    const snapshot=object.commissionSnapshot;
    if(snapshot&&typeof snapshot==='object'&&!Array.isArray(snapshot))for(const [column,property]of [['commission_rule_version_id','ruleVersionId'],['commission_rate_scale','rateScale']]) {
      if(row[column]!=null&&own(snapshot,property)&&snapshot[property]!=null&&!equivalent(row[column],snapshot[property])) {
        event('blocked',table,row,scope+'.commissionSnapshot.'+property,snapshot[property],row[column],{table,id:identity(row),field:column},'历史规则或费率快照与关系行不一致，不能重建。');valid=false;
      }
    }
    const codes=new Set([...CURRENCY_COLUMNS.map(key=>row[key]),...CURRENCY_PROPERTIES.map(key=>object[key]),...CURRENCY_PROPERTIES.map(key=>snapshot?.[key])].filter(value=>value!==undefined&&value!==null&&value!=='').map(String));
    if(codes.size>1){event('blocked',table,row,scope+'.currency',Array.from(codes),null,null,'原始币种冲突，不能用快照重建消除。');valid=false;}
    return valid;
  }
  function moneyObject(table,row,object,scope) {
    if(!validEvidence(table,row,object,scope))return object;
    let result=object;
    for(const column of registry.sql[table]||[]) {
      const property=camel(column);
      // Omitted optional values remain omitted. Populating an absent field can
      // change a history document's meaning, so only explicit scalar copies are repaired.
      if(row[column]==null || !own(object,property) || !scalarMoney(row[column]) || !scalarMoney(object[property]) || equivalent(row[column],object[property]))continue;
      if(result===object)result={...object};result[property]=row[column];
      event('rebuild',table,row,scope+'.'+property,object[property],row[column],{table,id:identity(row),field:column});
    }
    return result;
  }
  function sameProtectedMetadata(table,left,right) {
    const money=fieldSet(table),children=new Set((RELATIONS[table]||[]).map(row=>row[0]));
    for(const key of Object.keys(left)) {
      if(!own(right,key)||money.has(key)||children.has(key))continue;
      if(!equivalent(left[key],right[key]))return false;
    }
    return true;
  }
  function matchRows(table,children,embedded,{positional=false}={}) {
    if(!Array.isArray(embedded)||children.length!==embedded.length)return null;
    const rows=Array.from(children),used=new Set(),matches=[];
    for(let position=0;position<embedded.length;position++) {
      const item=embedded[position];if(!item||typeof item!=='object'||Array.isArray(item))return null;
      // An intentionally retired catalog link can be SQL NULL. Its two saved
      // item copies may still agree on the historical product; retain that
      // identity without ever recreating the SQL catalog reference.
      const matchValue=(row,column,property)=>column==='goods_id'&&row[column]==null?rawPayload(row)[property]:row[column];
      const supplied=(MATCHES[table]||[]).filter(([column,property])=>own(item,property)&&item[property]!=null&&item[property]!==''&&rows.some(row=>matchValue(row,column,property)!=null));
      if(!supplied.length)return null;
      let candidates=rows.map((row,index)=>({row,index})).filter(({row,index})=>!used.has(index)&&supplied.every(([column,property])=>matchValue(row,column,property)!=null&&equivalent(matchValue(row,column,property),item[property])));
      if(positional && candidates.length>1)candidates=candidates.filter(candidate=>candidate.index===position);
      if(candidates.length!==1)return null;
      used.add(candidates[0].index);matches.push(candidates[0].row);
    }
    return matches;
  }
  function parentCopies(table,row) {
    const relation=PARENTS[table];if(!relation||row[relation[2]]==null)return [];
    const [parentTable,field,foreignKey]=relation,parent=index(parentTable).get(String(row[foreignKey]));
    if(!parent)return [];
    const children=group(table,foreignKey).get(String(parent.id))||[],copies=[];
    // A commission backfill may have reached the order's payment copy before
    // the payment's own allocation payload. Walk only this fixed FK chain and
    // retain a uniquely matched ancestor copy too; never choose it by money.
    for(const document of [rawPayload(parent),...parentCopies(parentTable,parent)]) {
      const embedded=document[field]||[],matches=matchRows(table,children,embedded,{positional:table==='order_payment_tender'});
      if(!matches)continue;
      const position=matches.findIndex(value=>String(value.id)===String(row.id));if(position>=0)copies.push(embedded[position]);
    }
    return copies;
  }
  function commissionSnapshot(table,row,object,scope,parentItem=null) {
    if(!['sales_order_item','return_order_item'].includes(table))return object;
    const monetary=[['original_commission_earned','originalCommissionEarned'],['commission_reversal','commissionReversal']].filter(([column])=>row[column]!=null);
    if(!monetary.length)return object;
    let source=object.commissionSnapshot;
    if(!source && parentItem?.commissionSnapshot && row.commission_snapshot_json) {
      let sql;try{sql=JSON.parse(row.commission_snapshot_json);}catch{return object;}
      const parent=parentItem.commissionSnapshot;
      if(!sql||!parent||Array.isArray(sql)||Array.isArray(parent)||typeof sql!=='object'||typeof parent!=='object')return object;
      if(row.commission_rule_version_id==null || !equivalent(sql.ruleVersionId,row.commission_rule_version_id)
        || !equivalent(parent.ruleVersionId,row.commission_rule_version_id))return object;
      if(parent.rateScale!==undefined && (row.commission_rate_scale==null||!equivalent(parent.rateScale,row.commission_rate_scale)))return object;
      const fields=new Set(monetary.map(([,property])=>property));
      if(Object.keys(sql).some(key=>own(parent,key)&&!fields.has(key)&&!equivalent(sql[key],parent[key])))return object;
      source={...parent,...sql};
    }
    if(!source||typeof source!=='object'||Array.isArray(source))return object;
    if(own(source,'ruleVersionId')&&row.commission_rule_version_id!=null&&!equivalent(source.ruleVersionId,row.commission_rule_version_id))return object;
    if(own(source,'rateScale')&&row.commission_rate_scale!=null&&!equivalent(source.rateScale,row.commission_rate_scale))return object;
    let rebuilt=source;
    for(const [column,property]of monetary)if(own(source,property)&&scalarMoney(source[property])&&scalarMoney(row[column])&&!equivalent(source[property],row[column])) {
      if(rebuilt===source)rebuilt={...source};rebuilt[property]=row[column];
      event('rebuild',table,row,scope+'.commissionSnapshot.'+property,source[property],row[column],{table,id:identity(row),field:column});
    }
    if(source!==object.commissionSnapshot||rebuilt!==source) {
      if(!object.commissionSnapshot)event('rebuild',table,row,scope+'.commissionSnapshot',null,rebuilt,{table,id:identity(row),field:'commission_snapshot_json'},'以原单、关系行及历史规则证据重建兼容快照，SQL 金额与费率不变。');
      return {...object,commissionSnapshot:rebuilt};
    }
    return object;
  }
  function normalizeChildren(table,row,object,scope) {
    let result=object;
    for(const [field,childTable,foreignKey]of RELATIONS[table]||[]) {
      if(!own(object,field)||!Array.isArray(object[field]))continue;
      const children=group(childTable,foreignKey).get(String(row.id))||[];
      const matches=matchRows(childTable,children,object[field],{positional:field==='items'||childTable==='order_payment_tender'});
      // No uniquely supported mapping means no proposal here. The existing
      // migration verifier still reports concrete count/identity conflicts;
      // an unrelated, already-consistent legacy list must not gain a blocker.
      if(!matches)continue;
      const list=object[field].map((item,position)=>{
        const child=matches[position],childScope=scope+'.'+field+'['+position+']';
        if(!validEvidence(childTable,child,item,childScope))return item;
        if(field==='items')return commissionSnapshot(childTable,child,moneyObject(childTable,child,item,childScope),childScope);
        const canonical=rawPayload(computeRow(childTable,child));
        if(!sameProtectedMetadata(childTable,item,canonical)) {
          event('blocked',table,row,childScope,item,canonical,{table:childTable,id:identity(child),field:'payload_json'},'历史身份、费率或其他元数据存在冲突，保留嵌套快照。');return item;
        }
        // A parent payment copy can itself contain allocations or tenders.
        // Validate/rebuild those against their own SQL rows before merging the
        // payment. Replacing the whole nested array with the child's canonical
        // array would erase an ancestor-only unknown field, rate or identity.
        const nested=normalizeChildren(childTable,child,item,childScope);
        const merged={...nested,...canonical};
        for(const [nestedField]of RELATIONS[childTable]||[])if(own(nested,nestedField))merged[nestedField]=nested[nestedField];
        if(!equivalent(item,merged))event('rebuild',table,row,childScope,item,merged,{table:childTable,id:identity(child),field:'payload_json'});
        return equivalent(item,merged)?item:merged;
      });
      if(list.some((item,position)=>item!==object[field][position])){if(result===object)result={...object};result[field]=list;}
    }
    return result;
  }
  function computeRow(table,row,rowIndex=0) {
    guard();if(!row?.payload_json || !registry.sql[table])return row;
    const key=table+':'+identity(row,rowIndex),cached=rowCache.get(key);
    if(cached && cached.original===row.payload_json)return cached.row;
    const original=rawPayload(row);let saved=original;
    if(!validEvidence(table,row,original,'payload'))return row;
    const copies=parentCopies(table,row);let embedded=null;
    for(let position=0;position<copies.length;position++) {
      const copy=copies[position],location='parentCopy['+position+']';
      if(!validEvidence(table,row,copy,location))return row;
      embedded=copy;
      if(!['sales_order_item','return_order_item'].includes(table)) {
        if(!sameProtectedMetadata(table,saved,copy)){event('blocked',table,row,location,saved,copy,null,'历史身份、费率或元数据不一致，不能重建。');return row;}
        saved={...copy,...saved};
      }
    }
    saved=moneyObject(table,row,saved,'payload');
    saved=commissionSnapshot(table,row,saved,'payload',embedded);
    saved=normalizeChildren(table,row,saved,'payload');
    const encoded=JSON.stringify(saved),result=encoded===row.payload_json?row:{...row,payload_json:encoded};
    if(result!==row && saved!==original && equivalent(original,saved))return row;
    const bytes=Buffer.byteLength(encoded)+Buffer.byteLength(row.payload_json);
    if(bytes<=1024*1024){if(cached){cacheBytes-=cached.bytes;rowCache.delete(key);}rowCache.set(key,{row:result,original:row.payload_json,bytes});cacheBytes+=bytes;}
    while(rowCache.size>256||cacheBytes>4*1024*1024){const first=rowCache.keys().next().value;cacheBytes-=rowCache.get(first).bytes;rowCache.delete(first);}
    return result;
  }
  function presentedRow(table,record) {
    if(table==='financial_adjustment' && record.id==null && typeof record.adjustmentNo==='string') {
      let found;for(const row of group(table,'adjustment_no').get(record.adjustmentNo)||[]){if(found)return null;found=row;}return found;
    }
    return index(table).get(String(record.id??''));
  }
  function computeData(collection,record) {
    guard();const table=COLLECTIONS[collection];if(!table||!record||typeof record!=='object')return record;
    const row=presentedRow(table,record);if(!row||!validEvidence(table,row,record,'data.'+collection))return record;
    let result=moneyObject(table,row,record,'data.'+collection);
    result=normalizeChildren(table,row,result,'data.'+collection);return result;
  }
  const normalizeRow=(table,row,rowIndex=0)=>active?computeRow(table,row,rowIndex):row;
  const normalizeDataRecord=(collection,record)=>active?computeData(collection,record):record;
  const viewTables=Object.create(Object.getPrototypeOf(tables));
  // Preserve the disk context so normal identity/currency lookups stay indexed.
  // Callers of validation.rowIndex/groupRows must normalize returned rows too.
  if(tables[validation.CONTEXT])Object.defineProperty(viewTables,validation.CONTEXT,{value:tables[validation.CONTEXT]});
  for(const table of Object.keys(tables)) {
    const source=tables[table];viewTables[table]=!active?source:mappedView(source,(row,n)=>computeRow(table,row,n));
  }
  const viewData={...snapshot.data};
  for(const collection of Object.keys(COLLECTIONS)) {
    const source=snapshot.data?.[collection];if(!active||!source||typeof source[Symbol.iterator]!=='function')continue;
    viewData[collection]=mappedView(source,record=>computeData(collection,record));
  }
  function inspect() {
    if(!inspected){for(const table of Object.keys(tables).filter(table=>registry.sql[table]))for(const row of tables[table]||[])computeRow(table,row);
      for(const collection of Object.keys(COLLECTIONS))for(const record of snapshot.data?.[collection]||[])computeData(collection,record);inspected=true;}
    return events.summary();
  }
  return {snapshot:active?{...snapshot,data:viewData}:snapshot,tables:active?viewTables:tables,normalizeRow,normalizeDataRecord,inspect,summary:()=>events.summary()};
}

module.exports={createReconciledSource};
