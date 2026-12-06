'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const native = require('./backup-native');
const { canonicalGoodsDisplayName } = require('../shared/goods-name');
const caches = new Map();
// These limits apply to disk materializations, not an array retained in the
// worker heap. A page holds at most 200 rows; merge-sort holds four heads and a
// 1,000-row/2 MiB chunk. Keep large catalog pages reusable without allocating
// their complete result in memory.
const SORTED_DISK_LIMITS = { entries: 4, bytes: 256 * 1024 * 1024, rows: 1000000 };
const finite = value => Number.isFinite(Number(value)) ? Number(value) : 0;
function removeCache(key) { const entry = caches.get(key); if (!entry) return; caches.delete(key); if (fs.existsSync(entry.file)) fs.unlinkSync(entry.file); }
function clearCaches() { for (const key of [...caches.keys()]) removeCache(key); }
function pruneCaches() {
  for (const [key, entry] of caches) if (Date.now() - (entry.usedAt || entry.createdAt) > 120000) removeCache(key);
  const sum = field => [...caches.values()].reduce((n, entry) => n + entry[field], 0);
  while (caches.size > SORTED_DISK_LIMITS.entries || sum('bytes') > SORTED_DISK_LIMITS.bytes || sum('total') > SORTED_DISK_LIMITS.rows) removeCache(caches.keys().next().value);
}

// Narrow, derived rows are externally sorted with the existing JS collation.
// This preserves name.localeCompare ties without a complete catalog array.
function materializeSorted(iterable, compare) {
  const file = path.join(os.tmpdir(), 'business-manager-ai-query-' + crypto.randomUUID() + '.sqlite');
  const db = native.openNativeDatabase(file);
  try {
    db.run('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE sorting(pass INTEGER,run INTEGER,position INTEGER,payload TEXT,PRIMARY KEY(pass,run,position)) WITHOUT ROWID; CREATE TABLE result(position INTEGER PRIMARY KEY,payload TEXT); BEGIN');
    const insert = db.native.prepare('INSERT INTO sorting(pass,run,position,payload) VALUES(?,?,?,?)');
    let chunk = [], chunkBytes = 0, runs = 0, total = 0;
    const flush = () => { chunk.sort(compare); chunk.forEach((row, index) => insert.run(0,runs,index,JSON.stringify(row))); runs++; chunk=[]; chunkBytes=0; };
    for (const row of iterable) {
      const bytes = Buffer.byteLength(JSON.stringify(row));
      if (bytes > 2 * 1024 * 1024) throw new Error('单条补货统计记录超过大小限制。');
      chunk.push(row); chunkBytes += bytes; total++;
      if (chunk.length >= 1000 || chunkBytes >= 2 * 1024 * 1024) flush();
    }
    if (chunk.length) flush();
    let pass = 0;
    while (runs > 1) {
      let nextRun = 0;
      for (let start = 0; start < runs; start += 4) {
        const runIds=Array.from({length:Math.min(4,runs-start)},(_,index)=>start+index), positions=runIds.map(()=>0);
        const next=db.native.prepare('SELECT payload FROM sorting WHERE pass=? AND run=? AND position=?');
        {
          const heads = runIds.map(run => next.get(pass,run,0));
          const values = heads.map(head => head ? JSON.parse(head.payload) : null);
          let position = 0;
          while (true) {
            let chosen = -1;
            for (let i=0;i<heads.length;i++) if (heads[i] && (chosen < 0 || compare(values[i],values[chosen]) < 0)) chosen=i;
            if (chosen < 0) break;
            insert.run(pass+1,nextRun,position++,heads[chosen].payload);
            heads[chosen]=next.get(pass,runIds[chosen],++positions[chosen]); values[chosen]=heads[chosen]?JSON.parse(heads[chosen].payload):null;
          }
        }
        nextRun++;
      }
      db.native.prepare('DELETE FROM sorting WHERE pass=?').run(pass); pass++; runs=nextRun;
    }
    db.native.prepare('INSERT INTO result(position,payload) SELECT position,payload FROM sorting WHERE pass=? AND run=0 ORDER BY position').run(pass);
    db.run('DROP TABLE sorting; COMMIT');
    return { file, total, bytes: fs.statSync(file).size, createdAt: Date.now() };
  } catch (error) { db.close(); if (fs.existsSync(file)) fs.unlinkSync(file); throw error; }
  finally { db.close(); }
}

function pageFrom(entry, options) {
  const pageSize = Math.max(1,Math.min(200,Math.trunc(finite(options.pageSize) || 30)));
  const pageCount = Math.max(1,Math.ceil(entry.total/pageSize));
  const page = Math.max(1,Math.min(pageCount,Math.trunc(finite(options.page) || 1)));
  const db = native.openNativeDatabase(entry.file,{readonly:true});
  try { return { rows: native.sqlRows(db,'SELECT payload FROM result WHERE position >= $start AND position < $end ORDER BY position',{$start:(page-1)*pageSize,$end:page*pageSize}).map(row=>JSON.parse(row.payload)),total:entry.total,page,pageSize,pageCount }; }
  finally { db.close(); }
}

function queryRestock(db, options, helpers) {
  const filters = options.filters || {}, months = filters.months;
  if (Array.isArray(filters.__scopeSalesReps)) throw new Error('公司补货预测需要全公司销量权限。');
  if (!Array.isArray(months) || months.length !== 3 || new Set(months).size !== 3 || months.some(value=>!/^\d{4}-(0[1-9]|1[0-2])$/.test(value))) throw new Error('补货预测需要三个已结束月份。');
  const ids = Array.isArray(filters.goodsIds) ? [...new Set(filters.goodsIds.map(Number))] : null;
  if (ids && (ids.length > 5000 || ids.some(id=>!Number.isSafeInteger(id)||id<=0))) throw new Error('补货商品选择无效或过多。');
  const params = Object.fromEntries(months.map((value,index)=>['$month'+index,value]));
  const conditions=[];
  if (ids) { ids.forEach((id,index)=>{params['$id'+index]=id;}); conditions.push(ids.length ? 'g.id IN ('+ids.map((_,index)=>'$id'+index).join(',')+')' : '0'); }
  if(filters.goodsId!==undefined){if(!Number.isSafeInteger(Number(filters.goodsId))||Number(filters.goodsId)<=0)throw new Error('补货商品无效。');params.$goodsId=Number(filters.goodsId);conditions.push('g.id=$goodsId');}
  if(filters.categoryId!==undefined){params.$categoryId=Number(filters.categoryId);conditions.push('g.category_id IN (WITH RECURSIVE descendants(id) AS (SELECT id FROM goods_category WHERE id=$categoryId UNION ALL SELECT c.id FROM goods_category c JOIN descendants d ON c.parent_id=d.id) SELECT id FROM descendants)');}
  for(const key of ['size','color'])if(filters[key]!==undefined){params['$'+key]=String(filters[key]).trim().toLowerCase();conditions.push('lower(g.'+key+')=$'+key);}
  if(filters.product){params.$product=String(filters.product).trim().toLowerCase();conditions.push("(instr(lower(g.name),$product)>0 OR instr(lower(cp.path),$product)>0 OR instr(lower(COALESCE(cp.path,'')||' '||g.name),$product)>0)");}
  const selected=conditions.length?'WHERE '+conditions.join(' AND '):'';
  const projected = helpers.format === 2 && require('./money-projection-support').projectionReady(db);
  const sales = projected
    ? `SELECT goods_id,substr(event_date,1,7) AS month,SUM(CAST(active_quantity AS INTEGER)) AS quantity FROM money_goods_month_rollup
        WHERE event_date IN ($month0||'-01',$month1||'-01',$month2||'-01') GROUP BY goods_id,substr(event_date,1,7)`
    : `SELECT i.goods_id,substr(s.accounting_date,1,7) AS month,SUM(i.quantity) AS quantity FROM sales_order s JOIN sales_order_item i ON i.order_id=s.id
        WHERE s.financial_effective=1 AND COALESCE(s.deleted_at,'')='' AND substr(s.accounting_date,1,7) IN ($month0,$month1,$month2) GROUP BY i.goods_id,substr(s.accounting_date,1,7)`;
  const sql = `${helpers.categoryCte()}, sales AS (${sales}), drafts AS (
    SELECT i.goods_id,SUM(MAX(0,i.quantity)) AS quantity FROM inventory_move m JOIN inventory_move_item i ON i.move_id=m.id
      WHERE COALESCE(m.deleted_at,'')='' AND lower(trim(m.status)) IN ('草稿','draft') AND lower(trim(m.move_type)) IN ('进货','补货入库','restock','in') GROUP BY i.goods_id),
    quantities AS (SELECT goods_id,SUM(CASE WHEN month=$month0 THEN quantity ELSE 0 END) AS q0,SUM(CASE WHEN month=$month1 THEN quantity ELSE 0 END) AS q1,SUM(CASE WHEN month=$month2 THEN quantity ELSE 0 END) AS q2 FROM sales GROUP BY goods_id)
    SELECT g.id,g.category_id,g.name,g.size,g.color,g.stock,g.warn,g.payload_json,cp.path AS category_path,COALESCE(q.q0,0) AS q0,COALESCE(q.q1,0) AS q1,COALESCE(q.q2,0) AS q2,COALESCE(d.quantity,0) AS pending
      FROM goods g LEFT JOIN category_path cp ON cp.id=g.category_id LEFT JOIN quantities q ON q.goods_id=g.id LEFT JOIN drafts d ON d.goods_id=g.id ${selected} ORDER BY g.id`;
  const rows = function* () {
    for (const value of helpers.iterate(sql,params)) {
      const goods = JSON.parse(value.payload_json), quantities = [finite(value.q0),finite(value.q1),finite(value.q2)];
      // The legacy stockWarn alias has no relational column; preserve that
      // fallback while all fields with a column use the authoritative value.
      const currentStock=finite(value.stock), safetyStock=finite(value.warn ?? goods.stockWarn), pendingDraft=finite(value.pending);
      const { recommendedQuantity } = require('../ai-business').calculateRestockMetrics(quantities,currentStock,safetyStock,pendingDraft);
      if (recommendedQuantity <= 0 && !(filters.view === 'risks' && currentStock <= safetyStock)) continue;
      yield { goodsId:value.id,categoryId:value.category_id,sku:String(goods.sku || goods.code || '').trim(),
        name:canonicalGoodsDisplayName({name:value.name,categoryName:value.category_path || ''}),
        size:String(value.size || '').trim(),color:String(value.color || '').trim(),currentStock,safetyStock,pendingDraft,monthQuantities:quantities,recommendedQuantity };
    }
  };
  const key = helpers.signature ? JSON.stringify([helpers.signature,filters]) : null;
  pruneCaches();
  let entry = key ? caches.get(key) : null, retained = Boolean(entry);
  if (entry) { entry.usedAt=Date.now(); caches.delete(key); caches.set(key,entry); }
  if (!entry) {
    entry = materializeSorted(rows(), filters.view === 'risks' ? (a,b)=>a.goodsId-b.goodsId : (a,b)=>b.recommendedQuantity-a.recommendedQuantity || a.name.localeCompare(b.name) || a.goodsId-b.goodsId);
    if (key && entry.total<=SORTED_DISK_LIMITS.rows && entry.bytes<=SORTED_DISK_LIMITS.bytes) { caches.set(key,entry); retained=true; pruneCaches(); retained=caches.get(key)===entry; }
  }
  try { return { ...pageFrom(entry,options), months, ...helpers.identity }; }
  finally { if (!retained && fs.existsSync(entry.file)) fs.unlinkSync(entry.file); }
}

function queryArrears(db, options, helpers) {
  const pageSize=Math.max(1,Math.min(200,Math.trunc(finite(options.pageSize)||100))), requested=Math.max(1,Math.trunc(finite(options.page)||1));
  const currency=helpers.format===2?"COALESCE(NULLIF(money_currency_code,''),NULLIF(commission_currency_code,''),$currency)":"COALESCE(NULLIF(commission_currency_code,''),$currency)";
  const params={$currency:helpers.currency}, scope=[];
  helpers.appendSalesRepScopeFilter(scope,params,'sales_rep_key',options.filters || {},'aiArrearsScope');
  const cte=`WITH base AS MATERIALIZED (SELECT id,customer_key,arrears_amount,substr(accounting_date,1,10) AS day,${currency} AS currency FROM sales_order ${helpers.format===2?'INDEXED BY idx_ai_arrears_v1':''}
    WHERE financial_effective=1 AND (deleted_at IS NULL OR deleted_at='') AND arrears_amount>0 AND length(accounting_date)>=10 ${scope.length?'AND '+scope.join(' AND '):''}),
    grouped AS (SELECT customer_key,currency,MIN(id) AS firstId,COUNT(*) AS orderCount,MIN(day) AS oldestDate,${helpers.format===2?'money_sum':'SUM'}(arrears_amount) AS arrearsAmount FROM base GROUP BY customer_key,currency)`;
  const total=Number(helpers.scalar(db,cte+' SELECT COUNT(*) FROM grouped',params,0)),pageCount=Math.max(1,Math.ceil(total/pageSize)),page=Math.min(requested,pageCount);
  const rows=helpers.rows(db,cte+`, page AS MATERIALIZED (SELECT * FROM grouped ORDER BY firstId LIMIT $limit OFFSET $offset)
    SELECT b.customer AS name,b.customer_id AS sourceCustomerId,b.sales_rep AS salesRep,g.currency AS currencyCode,g.orderCount,g.oldestDate,g.arrearsAmount
    FROM page g JOIN sales_order b ON b.id=g.firstId ORDER BY g.firstId`,{...params,$limit:pageSize,$offset:(page-1)*pageSize});
  return {rows,total,page,pageSize,pageCount,amountFormatVersion:helpers.format,amountEncoding:helpers.format===2?'minor-integer':'legacy',...helpers.identity};
}
function queryEntityHints(db, options, helpers) {
  const filters=options.filters || {}, question=String(filters.question || '').trim().toLowerCase();
  const names=Array.isArray(filters.exactCustomerNames)?[...new Set(filters.exactCustomerNames.map(name=>String(name).trim().toLowerCase()).filter(Boolean))]:[];
  if (question.length>12000 || names.length>40 || names.some(name=>name.length>200)) throw new Error('AI业务对象查询过大，请缩小问题范围。');
  const params={$question:question}, customerScope=[], repScope=[];
  helpers.appendSalesRepScopeFilter(customerScope,params,'c.sales_rep_key',filters,'aiEntityCustomerScope');
  helpers.appendSalesRepScopeFilter(repScope,params,'r.name_key',filters,'aiEntityRepScope');
  const exact=names.length?'c.name_key IN ('+names.map((name,index)=>{params['$exact'+index]=name;return '$exact'+index;}).join(',')+')':'0';
  const match=column=>`(${column} IS NOT NULL AND length(trim(${column}))>0 AND instr($question,lower(trim(${column})))>0)`;
  const dimensions=require('../shared/ai-product-question').productDimensions(question);
  if(dimensions.size)params.$hintSize=dimensions.size;
  if(dimensions.color)params.$hintColor=dimensions.color.toLowerCase();
  // Retain one identity-only family hint when its requested dimension is
  // absent. Dropping every hint would drop the product name and widen the
  // final query to unrelated products with that length/color.
  const dimensionWhere=[dimensions.size?'size=$hintSize':'',dimensions.color?'lower(color)=$hintColor':''].filter(Boolean).join(' AND ') || '1';
  const cte=`${helpers.categoryCte()}, matched_goods AS (
    SELECT g.id,g.name,g.category_id AS categoryId,cp.path AS categoryName,g.size,g.color,COALESCE(json_extract(g.payload_json,'$.sku'),json_extract(g.payload_json,'$.code')) AS sku
      FROM goods g LEFT JOIN category_path cp ON cp.id=g.category_id
      WHERE (${match('g.name')} OR ${match('cp.path')} OR ${match("json_extract(g.payload_json,'$.sku')")} OR ${match("json_extract(g.payload_json,'$.code')")})),
    selected_goods AS (SELECT * FROM matched_goods WHERE ${dimensionWhere}), hints AS (
    SELECT 'customer' AS kind,c.id,c.name,c.sales_rep AS salesRep,NULL AS categoryId,NULL AS categoryName,NULL AS size,NULL AS color,NULL AS sku
      FROM customer c WHERE (${match('c.name_key')} OR ${exact}) ${customerScope.length?'AND '+customerScope.join(' AND '):''}
    UNION ALL SELECT 'salesRep',r.id,r.name,r.name,NULL,NULL,NULL,NULL,NULL FROM sales_representative r WHERE ${match('r.name_key')} ${repScope.length?'AND '+repScope.join(' AND '):''}
    UNION ALL SELECT 'goods',id,name,NULL,categoryId,categoryName,size,color,sku FROM selected_goods
    UNION ALL SELECT 'goods',NULL,m.name,NULL,m.categoryId,m.categoryName,NULL,NULL,NULL FROM matched_goods m
      WHERE NOT EXISTS (SELECT 1 FROM selected_goods s WHERE s.categoryId=m.categoryId AND s.name=m.name)
      GROUP BY m.categoryId,m.categoryName,m.name
    UNION ALL SELECT 'goods',NULL,NULL,NULL,NULL,NULL,NULL,g.color,NULL FROM goods g
      WHERE g.color GLOB '*[^0-9]*' AND ${match('g.color')} GROUP BY g.color)`;
  const total=Number(helpers.scalar(db,cte+' SELECT COUNT(*) FROM hints',params,0));
  const rows=helpers.rows(db,cte+' SELECT * FROM hints ORDER BY kind,id LIMIT 200',params);
  return {rows,total,page:1,pageSize:200,pageCount:Math.max(1,Math.ceil(total/200)),complete:total<=200,...helpers.identity};
}
module.exports={queryRestock,queryArrears,queryEntityHints,clearCaches};
