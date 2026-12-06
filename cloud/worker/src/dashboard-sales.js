import { ApiError, nowIso } from "./core.js";
import {
  SALES_PROJECTION_VERSION, SALES_CHUNK_SIZE, SALES_METRICS, salesDailyFrom,
  salesItem, salesScopeKey, salesScopeDigestInput, salesManifestDigestInput,
  salesPeriodRange, validSalesDate
} from "../../../src/shared/dashboard-sales-protocol.mjs";
import {SALES_MONEY_METRICS,SALES_COUNT_METRICS,salesMoneyItem} from "../../../src/shared/dashboard-sales-protocol.mjs";
import Money from '../../../src/shared/money.js';
import {supportsOrderPricing} from './dashboard-money.js';
const toMinor=(value,currency)=>Money.decimalToMinor(value,currency,{posting:false});

const sha = async (value) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const fail = (message, code = "DASHBOARD_SALES_INVALID", status = 400) => { throw new ApiError(code, message, status); };
const hashValid = (value) => /^[a-f0-9]{64}$/.test(String(value || ""));
const resultRows = (value) => value?.results || [];

export async function salesProjectionState(env, accountId) {
  try { return await env.DB.prepare("SELECT * FROM dashboard_sales_projection_state WHERE account_id = ?").bind(accountId).first(); }
  catch (error) {
    // Rolling deployments may still have the v2 schema. Never hide other DB failures.
    if (/no such table.*dashboard_sales_projection_state/i.test(String(error?.message))) return null;
    throw error;
  }
}

async function validateManifest(value) {
  const v2=value?.version===4&&value.amountFormatVersion===2;
  if(value?.orderPricingVersion!==undefined && (![1,2].includes(value.orderPricingVersion) || value.orderPricingVersion===2 && !v2)) fail('销售清单定价版本无效。');
  if(value?.version===3&&value.amountFormatVersion!==undefined&&value.amountFormatVersion!==1)fail('销售清单金额格式冲突。');
  if ((!v2&&value?.version !== SALES_PROJECTION_VERSION) || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !validSalesDate(value.referenceDate) || value.dailyFrom !== salesDailyFrom(value.referenceDate)
    || !Array.isArray(value.scopes) || value.scopes.length > 6000) fail("销售投影清单无效。");
  const scopes = [];
  const keys = new Set();
  for (const item of value.scopes) {
    if (!item || !["day", "month"].includes(item.kind) || !salesPeriodRange(item.kind, item.period)
      || item.key !== salesScopeKey(item.kind, item.period,v2?item.currencyCode:'') || keys.has(item.key)
      || (item.kind === "day" && item.period < value.dailyFrom)
      || !Number.isSafeInteger(item.rowCount) || item.rowCount < 0 || item.rowCount > 1000000
      || !Array.isArray(item.chunkHashes) || item.chunkHashes.length !== Math.ceil(item.rowCount / SALES_CHUNK_SIZE)
      || !item.chunkHashes.every(hashValid) || !hashValid(item.hash)) fail("销售周期清单无效。");
    keys.add(item.key);
    const summary = {};
    if(v2)Money.moneyContext(item.currencyCode);
    for (const field of v2?SALES_MONEY_METRICS:SALES_METRICS) {
      const amount = item.summary?.[field];
      if(v2&&!SALES_COUNT_METRICS.includes(field)){
        if(typeof amount!=='string'||Money.minorToDecimal(toMinor(amount,item.currencyCode),item.currencyCode)!==amount)fail('销售金额必须使用规范十进制字符串。');
      }else if (typeof amount !== "number" || !Number.isFinite(amount) || Math.abs(amount) > Number.MAX_SAFE_INTEGER || (v2&&!Number.isSafeInteger(amount))) fail("销售汇总金额无效。");
      summary[field] = amount;
    }
    const scope = { key: item.key, kind: item.kind, period: item.period,...(v2?{currencyCode:item.currencyCode}:{}), summary,
      rowCount: item.rowCount, chunkHashes: item.chunkHashes, hash: item.hash };
    if (await sha(salesScopeDigestInput(scope)) !== scope.hash) fail("销售周期摘要校验失败。");
    scopes.push(scope);
  }
  scopes.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const manifest = { version: v2?4:SALES_PROJECTION_VERSION,...(v2?{amountFormatVersion:2}:{}),...(value.orderPricingVersion===2?{orderPricingVersion:2}:{}),revision: value.revision,
    referenceDate: value.referenceDate, dailyFrom: value.dailyFrom, scopes };
  manifest.hash = await sha(salesManifestDigestInput(manifest));
  if (manifest.hash !== value.hash) fail("销售清单摘要校验失败。");
  return manifest;
}

export async function syncSalesProjection(env, accountId, operation, nonceStatement, ledgerGeneration = "", expectedMoneyFormat = null, expectedPricingVersion = null) {
  const uploadId = String(operation?.uploadId || "");
  if (!/^sp-[a-f0-9]{64}$/.test(uploadId)) fail("销售同步批次标识无效。");
  const state = await salesProjectionState(env, accountId);
  if (state?.generation === uploadId) {
    if(expectedPricingVersion!==null && Number(state.order_pricing_version || 1)!==expectedPricingVersion)fail('销售批次定价版本不一致。');
    if(expectedMoneyFormat!==null&&(state.amount_format_version||1)!==expectedMoneyFormat)fail('销售批次金额格式不一致。');
    await nonceStatement.run();
    return { ok: true, committed: true, duplicate: true, salesRevision: state.revision };
  }
  if (operation.op === "begin") {
    const manifest = await validateManifest(operation.manifest);
    if(expectedPricingVersion!==null && (manifest.orderPricingVersion || 1)!==expectedPricingVersion)fail('销售清单定价版本不一致。');
    if(manifest.orderPricingVersion===2 && !await supportsOrderPricing(env))fail('请先升级云端本单优惠定价结构。','DASHBOARD_PRICING_UPGRADE_REQUIRED',409);
    if(expectedMoneyFormat!==null&&(manifest.amountFormatVersion||1)!==expectedMoneyFormat)fail('销售清单与批次金额格式不一致。');
    if (uploadId !== "sp-" + (ledgerGeneration ? await sha(`${ledgerGeneration}:${manifest.hash}`) : manifest.hash)) fail("销售同步标识与清单不符。");
    if (state && manifest.revision < state.revision) fail("销售投影不能回退到旧版本。", "DASHBOARD_SALES_STALE", 409);
    const current = resultRows(await env.DB.prepare("SELECT scope_key, scope_hash FROM dashboard_sales_period WHERE account_id = ?").bind(accountId).all());
    const hashes = new Map(current.map((row) => [row.scope_key, row.scope_hash]));
    const changed = manifest.scopes.filter((scope) => hashes.get(scope.key) !== scope.hash).map((scope) => scope.key);
    await env.DB.batch([
      nonceStatement,
      env.DB.prepare("INSERT OR IGNORE INTO dashboard_sales_projection_state (account_id) VALUES (?)").bind(accountId),
      env.DB.prepare("DELETE FROM dashboard_sales_upload WHERE account_id = ? AND upload_id = ? AND base_generation <> ?")
        .bind(accountId, uploadId, state?.generation || ""),
      env.DB.prepare(`INSERT OR IGNORE INTO dashboard_sales_upload
        (account_id, upload_id, base_generation, revision, manifest_hash, manifest_json, changed_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(accountId, uploadId, state?.generation || "", manifest.revision, manifest.hash, JSON.stringify(manifest), JSON.stringify(changed), nowIso()),
      env.DB.prepare("DELETE FROM dashboard_sales_upload WHERE account_id = ? AND upload_id <> ? AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 days')")
        .bind(accountId, uploadId)
    ]);
    const received = resultRows(await env.DB.prepare("SELECT scope_key AS scopeKey, chunk_index AS chunkIndex FROM dashboard_sales_upload_chunk WHERE account_id = ? AND upload_id = ?").bind(accountId, uploadId).all());
    return { ok: true, uploadId, changed, received, committed: false };
  }
  const upload = await env.DB.prepare("SELECT * FROM dashboard_sales_upload WHERE account_id = ? AND upload_id = ?").bind(accountId, uploadId).first();
  if (!upload) fail("销售同步批次已失效，请重新开始。", "DASHBOARD_SALES_UPLOAD_MISSING", 409);
  if (upload.base_generation !== (state?.generation || "")) fail("销售镜像已更新，请重新采集。", "DASHBOARD_SALES_CONFLICT", 409);
  const manifest = JSON.parse(upload.manifest_json);
  if(expectedPricingVersion!==null && (manifest.orderPricingVersion || 1)!==expectedPricingVersion)fail('销售上传定价版本不一致。');
  if(expectedMoneyFormat!==null&&(manifest.amountFormatVersion||1)!==expectedMoneyFormat)fail('销售上传与批次金额格式不一致。');
  const changed = JSON.parse(upload.changed_json);
  const scopes = new Map(manifest.scopes.map((scope) => [scope.key, scope]));
  if (operation.op === "chunks") {
    if (!Array.isArray(operation.chunks) || !operation.chunks.length || operation.chunks.length > 8) fail("销售上传分块数量无效。");
    const statements = [nonceStatement];
    for (const chunk of operation.chunks) {
      const scope = scopes.get(chunk.scopeKey);
      const index = chunk.chunkIndex;
      if (!scope || !changed.includes(scope.key) || !Number.isSafeInteger(index) || index < 0 || index >= scope.chunkHashes.length
        || !Array.isArray(chunk.rows) || chunk.rows.length !== Math.min(SALES_CHUNK_SIZE, scope.rowCount - index * SALES_CHUNK_SIZE)) fail("销售上传分块无效。");
      const v2=manifest.version===4;
      const rows = chunk.rows.map((row) => {
        if(!row||['name','size','color'].some(key=>typeof row[key]!=='string'||row[key].length>1000))fail('销售商品名称或规格无效。');
        if(v2){if(row.currencyCode!==scope.currencyCode||typeof row.salesAmount!=='string'
          ||Money.minorToDecimal(toMinor(row.salesAmount,row.currencyCode),row.currencyCode)!==row.salesAmount
          ||!Number.isSafeInteger(row.salesQty))fail('销售分块币种、精度或数量无效。');return salesMoneyItem(row);}
        if (!row || ["name", "size", "color"].some((key) => typeof row[key] !== "string" || row[key].length > 1000)
          || ["salesQty", "salesAmount"].some((key) => typeof row[key] !== "number" || !Number.isFinite(row[key]) || Math.abs(row[key]) > Number.MAX_SAFE_INTEGER)) fail("销售商品字段无效。");
        return salesItem(row);
      });
      if (new Set(rows.map((row) => row.skuKey)).size !== rows.length) fail("销售分块包含重复商品。");
      const chunkHash = await sha(JSON.stringify(rows));
      if (chunkHash !== scope.chunkHashes[index]) fail("销售分块摘要校验失败。");
      const rowsJson=JSON.stringify(v2?rows.map(row=>({...row,salesAmountMinor:toMinor(row.salesAmount,row.currencyCode)})):rows);
      statements.push(env.DB.prepare(`INSERT OR IGNORE INTO dashboard_sales_upload_chunk
        (account_id, upload_id, scope_key, chunk_index, chunk_hash, row_count, rows_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(accountId, uploadId, scope.key, index, chunkHash, rows.length, rowsJson));
    }
    await env.DB.batch(statements);
    return { ok: true, acceptedChunks: operation.chunks.length };
  }
  if (operation.op !== "commit") fail("不支持的销售同步操作。");
  const chunks = resultRows(await env.DB.prepare("SELECT scope_key, chunk_index, chunk_hash, row_count FROM dashboard_sales_upload_chunk WHERE account_id = ? AND upload_id = ?").bind(accountId, uploadId).all());
  const chunkMap = new Map(chunks.map((chunk) => [`${chunk.scope_key}:${chunk.chunk_index}`, chunk]));
  for (const key of changed) {
    const scope = scopes.get(key);
    for (let index = 0; index < scope.chunkHashes.length; index += 1) {
      const chunk = chunkMap.get(`${key}:${index}`);
      if (!chunk || chunk.chunk_hash !== scope.chunkHashes[index]
        || chunk.row_count !== Math.min(SALES_CHUNK_SIZE, scope.rowCount - index * SALES_CHUNK_SIZE)) fail("销售镜像尚未上传完整。", "DASHBOARD_SALES_INCOMPLETE", 409);
    }
  }
  const duplicate = await env.DB.prepare(`SELECT c.scope_key FROM dashboard_sales_upload_chunk c, json_each(c.rows_json) j
    WHERE c.account_id = ? AND c.upload_id = ? GROUP BY c.scope_key
    HAVING COUNT(*) <> COUNT(DISTINCT json_extract(j.value, '$.skuKey')) LIMIT 1`).bind(accountId, uploadId).first();
  if (duplicate) fail("销售周期包含重复商品。");
  const lock = crypto.randomUUID();
  const gate = "EXISTS (SELECT 1 FROM dashboard_sales_projection_state WHERE account_id = ? AND commit_lock = ?)";
  const allKeys = JSON.stringify(manifest.scopes.map((scope) => scope.key));
  const changedJson = JSON.stringify(changed);
  const v2=manifest.version===4;
  const pricingSupported=await supportsOrderPricing(env);
  const scopeJson = JSON.stringify(manifest.scopes.filter((scope) => changed.includes(scope.key)).map(scope=>v2?{...scope,
    summary:Object.fromEntries(Object.entries(scope.summary).map(([key,value])=>[key,SALES_COUNT_METRICS.includes(key)?value:toMinor(value,scope.currencyCode)]))}:scope));
  const capturedAt = nowIso();
  const statements = [nonceStatement,
    env.DB.prepare(`UPDATE dashboard_sales_projection_state SET commit_lock = ? WHERE account_id = ? AND generation = ? AND revision <= ? AND commit_lock = ''`)
      .bind(lock, accountId, upload.base_generation, manifest.revision),
    env.DB.prepare(`WITH incoming AS MATERIALIZED (
        SELECT c.scope_key, json_extract(j.value, '$.skuKey') AS sku_key
        FROM dashboard_sales_upload_chunk c, json_each(c.rows_json) j WHERE c.account_id = ? AND c.upload_id = ?
      ), affected AS MATERIALIZED (
        SELECT value AS scope_key FROM json_each(?) UNION
        SELECT scope_key FROM dashboard_sales_period WHERE account_id = ? AND scope_key NOT IN (SELECT value FROM json_each(?))
      ), obsolete AS MATERIALIZED (
        SELECT scope_key, sku_key FROM dashboard_sales_item_period
        WHERE account_id = ? AND scope_key IN (SELECT scope_key FROM affected)
        EXCEPT SELECT scope_key, sku_key FROM incoming
      ) DELETE FROM dashboard_sales_item_period WHERE account_id = ? AND ${gate}
        AND (scope_key, sku_key) IN (SELECT scope_key, sku_key FROM obsolete)`)
      .bind(accountId, uploadId, changedJson, accountId, allKeys, accountId, accountId, accountId, lock),
    env.DB.prepare(`DELETE FROM dashboard_sales_period WHERE account_id = ? AND ${gate} AND scope_key NOT IN (SELECT value FROM json_each(?))`)
      .bind(accountId, accountId, lock, allKeys),
    env.DB.prepare(`INSERT INTO dashboard_sales_period (account_id, scope_key, kind, period, summary_json, row_count, scope_hash,amount_format_version,currency_code)
      SELECT ?, json_extract(value, '$.key'), json_extract(value, '$.kind'), json_extract(value, '$.period'),
        json_extract(value, '$.summary'), json_extract(value, '$.rowCount'), json_extract(value, '$.hash'),${v2?2:1},COALESCE(json_extract(value,'$.currencyCode'),'')
      FROM json_each(?) WHERE ${gate}
      ON CONFLICT(account_id, scope_key) DO UPDATE SET summary_json=excluded.summary_json, row_count=excluded.row_count, scope_hash=excluded.scope_hash,amount_format_version=excluded.amount_format_version,currency_code=excluded.currency_code`)
      .bind(accountId, scopeJson, accountId, lock),
    env.DB.prepare(`INSERT INTO dashboard_sales_item_period (account_id, scope_key, sku_key, name, size, color, sales_qty, sales_amount,currency_code,sales_amount_minor)
      SELECT c.account_id, c.scope_key, json_extract(j.value, '$.skuKey'), json_extract(j.value, '$.name'),
        json_extract(j.value, '$.size'), json_extract(j.value, '$.color'), json_extract(j.value, '$.salesQty'),${v2?0:"json_extract(j.value, '$.salesAmount')"},COALESCE(json_extract(j.value,'$.currencyCode'),''),json_extract(j.value,'$.salesAmountMinor')
      FROM dashboard_sales_upload_chunk c, json_each(c.rows_json) j
      WHERE c.account_id = ? AND c.upload_id = ? AND ${gate}
      ON CONFLICT(account_id, scope_key, sku_key) DO UPDATE SET sales_qty=excluded.sales_qty, sales_amount=excluded.sales_amount,currency_code=excluded.currency_code,sales_amount_minor=excluded.sales_amount_minor
      WHERE sales_qty <> excluded.sales_qty OR sales_amount <> excluded.sales_amount OR sales_amount_minor IS NOT excluded.sales_amount_minor`)
      .bind(accountId, uploadId, accountId, lock),
    env.DB.prepare(`UPDATE dashboard_sales_projection_state SET generation=?, revision=?, reference_date=?, daily_from=?, captured_at=?, manifest_hash=?, commit_lock='',amount_format_version=${v2?2:1} ${pricingSupported?',order_pricing_version='+(manifest.orderPricingVersion || 1):''}
      WHERE account_id=? AND commit_lock=?`).bind(uploadId, manifest.revision, manifest.referenceDate, manifest.dailyFrom, capturedAt, manifest.hash, accountId, lock),
    env.DB.prepare(`DELETE FROM dashboard_sales_upload WHERE account_id = ? AND upload_id = ?
      AND EXISTS (SELECT 1 FROM dashboard_sales_projection_state WHERE account_id = ? AND generation = ?)`)
      .bind(accountId, uploadId, accountId, uploadId)
  ];
  const result = await env.DB.batch(statements);
  if (Number(result[1]?.meta?.changes) !== 1 || Number(result[6]?.meta?.changes) !== 1) fail("销售镜像提交冲突，请重试。", "DASHBOARD_SALES_CONFLICT", 409);
  return { ok: true, committed: true, salesRevision: manifest.revision, capturedAt, changedScopes: changed.length };
}

function unavailable(state, message) {
  return { ok: false, source: "unavailable", syncedRevision: state.revision, lastSyncedAt: state.captured_at, stale: true,
    error: { code: "DASHBOARD_FILTER_REQUIRES_LIVE", message } };
}

export async function querySalesProjection(env, accountId, module, params, retry = true) {
  if (!["dailySales", "salesRanking"].includes(module)) return null;
  const state = await salesProjectionState(env, accountId);
  if (!state?.generation || /^(ledger:|host-transfer:)/.test(state.generation)) return null;
  const v2=state.amount_format_version===2;
  let currencyCode=params.get('currencyCode')||'';
  if(v2){
    const currencies=resultRows(await env.DB.prepare('SELECT DISTINCT currency_code FROM dashboard_sales_period WHERE account_id=? AND amount_format_version=2 ORDER BY currency_code').bind(accountId).all()).map(row=>row.currency_code);
    if(!currencyCode&&currencies.length===1)currencyCode=currencies[0];
    if(!currencyCode)return {...unavailable(state,'请选择币种后查看销售金额。'),availableCurrencies:currencies};
    Money.moneyContext(currencyCode);
  }
  if (params.get("salesRep") || params.get("exactSalesRep")) return unavailable(state, "按销售代表筛选需要主电脑在线。");
  const ranking = module === "salesRanking";
  const mode = params.get("periodMode") || "total";
  const range = ranking ? salesPeriodRange(mode, params.get("period") || "")
    : { start: params.get("startDate") || "", end: params.get("endDate") || "" };
  if (!range || (range.start && !validSalesDate(range.start)) || (range.end && !validSalesDate(range.end))
    || (range.start && range.end && range.start > range.end)) fail("销售日期范围无效。");
  let kind = ranking && mode !== "day" ? "month" : "day";
  if (!ranking && ((range.start && range.start < state.daily_from) || (!range.start && range.end))) {
    const endMonth = range.end && salesPeriodRange("month", range.end.slice(0, 7));
    if ((!range.start || range.start.endsWith("-01")) && (!range.end || endMonth?.end === range.end)) kind = "month";
    else return unavailable(state, "云端保留近 24 个月日级数据；更早日期请查看月度、年度汇总，或连接主电脑。");
  }
  if (ranking && kind === "day" && range.start < state.daily_from) return unavailable(state, "该日期已归档，请查看月榜、年榜、累计榜，或连接主电脑。");
  const predicates = ["p.account_id = ?", "p.kind = ?"];
  const values = [accountId, kind];
  if(v2){predicates.push('p.amount_format_version=2 AND p.currency_code=?');values.push(currencyCode);}
  if (range.start) { predicates.push("p.period >= ?"); values.push(kind === "month" ? range.start.slice(0, 7) : range.start); }
  if (range.end) { predicates.push("p.period <= ?"); values.push(kind === "month" ? range.end.slice(0, 7) : range.end); }
  const pageSize = Math.min(200, Math.max(1, Math.trunc(Number(params.get("pageSize"))) || 50));
  const pageValue = Number(params.get("page"));
  let requestedPage = Number.isSafeInteger(pageValue) && pageValue > 0 ? Math.min(pageValue, 1000000) : 1;
  const where = predicates.join(" AND ");
  const search = String(params.get("search") || "").trim().slice(0, 200);
  const amountOrder=v2?'CAST(salesAmount AS INTEGER)':'salesAmount';
  const cte = ranking ? `WITH grouped AS (SELECT i.sku_key AS skuKey, i.name, i.size, i.color,
      ${v2?'SUM(CAST(i.sales_qty AS INTEGER))':'SUM(i.sales_qty)'} AS salesQty, ${v2?'CAST(SUM(i.sales_amount_minor) AS TEXT)':'SUM(i.sales_amount)'} AS salesAmount
      FROM dashboard_sales_item_period i JOIN dashboard_sales_period p ON p.account_id=i.account_id AND p.scope_key=i.scope_key
      WHERE ${where} GROUP BY i.sku_key, i.name, i.size, i.color),
    filtered AS (SELECT * FROM grouped WHERE (? = '' OR instr(lower(name),lower(?)) > 0 OR instr(lower(size),lower(?)) > 0 OR instr(lower(color),lower(?)) > 0)),
    ranked AS (SELECT *, ROW_NUMBER() OVER (ORDER BY ${params.get("metric") === "amount" ? `${amountOrder} DESC, salesQty DESC` : `salesQty DESC, ${amountOrder} DESC`}, name COLLATE NOCASE, size COLLATE NOCASE, color COLLATE NOCASE, skuKey) AS rank FROM filtered)` : "";
  const bindings = ranking ? [...values, search, search, search, search] : values;
  let anchorRank = 0;
  if (ranking && params.get("rankAnchor")) {
    const anchor = String(params.get("rankAnchor")).slice(0,3100);
    const anchored = await env.DB.prepare(`${cte} SELECT rank FROM ranked WHERE skuKey = ? LIMIT 1`).bind(...bindings, anchor).first();
    anchorRank = Number(anchored?.rank || 0);
    if (anchorRank) requestedPage = Math.floor((anchorRank - 1) / pageSize) + 1;
  }
  const countSql = ranking ? `${cte} SELECT COUNT(*) AS total, COALESCE(SUM(salesQty),0) AS salesQty, ${v2?'CAST(COALESCE(SUM(CAST(salesAmount AS INTEGER)),0) AS TEXT)':'COALESCE(SUM(salesAmount),0)'} AS salesAmount FROM filtered`
    : `SELECT COUNT(*) AS total FROM dashboard_sales_period p WHERE ${where}`;
  const rowsSql = ranking ? `${cte} SELECT * FROM ranked ORDER BY rank LIMIT ? OFFSET ?`
    : `SELECT p.period, p.summary_json FROM dashboard_sales_period p WHERE ${where} ORDER BY p.period ${params.get("sortOrder") === "desc" ? "DESC" : "ASC"} LIMIT ? OFFSET ?`;
  const statements = [env.DB.prepare("SELECT * FROM dashboard_sales_projection_state WHERE account_id = ?").bind(accountId),
    env.DB.prepare(rowsSql).bind(...bindings, pageSize, (requestedPage - 1) * pageSize),
    env.DB.prepare(countSql).bind(...bindings)];
  if (!ranking) {
    const summaryWhere = !range.start && !range.end ? `p.account_id = ? AND p.kind = 'month'${v2?' AND p.amount_format_version=2 AND p.currency_code=?':''}` : where;
    statements.push(env.DB.prepare(`SELECT ${(v2?SALES_MONEY_METRICS:SALES_METRICS).map((field) => v2?`CAST(COALESCE(SUM(json_extract(p.summary_json, '$.${field}')),0) AS TEXT) AS ${field}`:`COALESCE(SUM(json_extract(p.summary_json, '$.${field}')),0) AS ${field}`).join(",")}
      FROM dashboard_sales_period p WHERE ${summaryWhere}`).bind(...(!range.start && !range.end ? [accountId,...(v2?[currencyCode]:[])] : values)));
  }
  const results = await env.DB.batch(statements);
  const total = Number(resultRows(results[2])[0]?.total || 0);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, pageCount);
  const current = resultRows(results[0])[0];
  if (current?.generation !== state.generation) {
    if (retry) return querySalesProjection(env, accountId, module, params, false);
    fail("销售数据正在更新，请稍后刷新。", "DASHBOARD_SALES_CONFLICT", 409);
  }
  if (page !== requestedPage) {
    const clamped = new URLSearchParams(params); clamped.set("page", String(page));
    return querySalesProjection(env, accountId, module, clamped, retry);
  }
  const encode=record=>!v2?record:Object.fromEntries(Object.entries({...record,currencyCode}).map(([key,value])=>{
    if(SALES_MONEY_METRICS.includes(key)||key==='salesAmount'){
      const integer=Money.minorIntegerFromSql(value);
      return [key,SALES_COUNT_METRICS.includes(key)?integer:Money.minorToDecimal(integer,currencyCode)];
    }return [key,value];
  }));
  const rows = resultRows(results[1]).map((row) => encode(ranking ? row : { date: kind === "month" ? row.period + "-01" : row.period, granularity: kind, ...JSON.parse(row.summary_json) }));
  return { ok: true, source: "mirror", syncedRevision: state.revision, localRevision: state.revision, lastSyncedAt: state.captured_at, stale: true,
    data: { module, queryVersion: v2?4:SALES_PROJECTION_VERSION,...(v2?{amountFormatVersion:2,amountEncoding:'decimal',currencyCode}:{}),referenceDate: state.reference_date, dailyFrom: state.daily_from,
      generation: state.generation, granularity: kind, rows, total, page, pageSize, pageCount, anchorRank, truncated: false, summaryComplete: true,
      summary: encode(ranking ? resultRows(results[2])[0] : resultRows(results[3])[0]),
      queryNotice: kind === "month" && !ranking ? "该范围显示完整月度汇总。" : "" } };
}
