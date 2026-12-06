'use strict';
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { finished } = require('node:stream/promises');
const { localFileTimestamp } = require('./shared/local-time');
const business = require('./ai-business');

function failure(code, message) { return Object.assign(new Error(message), { code, status: 409 }); }
function snapshot(value) {
  const sourceRevision = value?.sourceRevision ?? value?.revision;
  const generation = value?.generation ?? value?.ledgerGeneration;
  if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 0 || typeof generation !== 'string' || !generation) {
    throw failure('AI_SOURCE_IDENTITY_REQUIRED', '业务查询缺少账本与版本信息，请刷新重试。');
  }
  return { sourceRevision, generation };
}
function sameSnapshot(left, right) { return left.sourceRevision === right.sourceRevision && left.generation === right.generation; }
function assertPage(result, page, pageSize) {
  if (!result || !Array.isArray(result.rows) || result.rows.length > pageSize || result.page !== page
      || !Number.isSafeInteger(result.total) || result.total < 0 || result.pageSize !== pageSize
      || result.pageCount !== Math.max(1, Math.ceil(result.total / pageSize)) || result.truncated || result.complete === false) {
    throw failure('AI_QUERY_INCOMPLETE', '业务查询未返回完整分页结果，本次评估未完成。');
  }
  const expected = Math.min(pageSize, Math.max(0, result.total - (page - 1) * pageSize));
  if (result.rows.length !== expected) throw failure('AI_QUERY_INCOMPLETE', '业务查询分页中有记录缺失，本次评估未完成。');
}

function createAiBusinessQueryService({ queryList, queryStats, mutateStore, readSourceSnapshot,
  state = {}, assertCurrent = () => {}, arrearsModule = 'customerArrears' }) {
  if (![queryList, queryStats, readSourceSnapshot].every(value => typeof value === 'function')) throw new TypeError('AI business queries require paged readers and a business revision reader.');
  const metadata = () => typeof state === 'function' ? state() : state;
  const current = async expected => {
    await assertCurrent();
    const actual = snapshot(await readSourceSnapshot());
    if (expected && !sameSnapshot(expected, actual)) throw failure('AI_SOURCE_CHANGED', '评估期间业务数据已变化，请重新运行；原提醒已保留。');
    return actual;
  };
  const monthsFor = now => business.monthlyGoodsSales({}, now).months;
  function recommendation(row, months) {
    if (!Number.isSafeInteger(Number(row.goodsId)) || Number(row.goodsId) <= 0
        || !Array.isArray(row.monthQuantities) || row.monthQuantities.length !== 3
        || ![...row.monthQuantities, row.currentStock, row.safetyStock, row.pendingDraft].every(value => value !== null && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value)))) {
      throw failure('AI_QUERY_INCOMPLETE', '补货聚合字段不完整，不能生成建议。');
    }
    return business.restockRecommendationFromAggregate({ ...row, months }, metadata());
  }
  async function* pages(module, { filters = {}, pageSize = 200, sourceSnapshot, kind = 'list' } = {}) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) throw failure('AI_QUERY_PAGE_SIZE', 'AI查询每页最多200条。');
    const expected = sourceSnapshot || await current(); let total;
    for (let page = 1; ; page++) {
      await current(expected);
      const result = await (kind === 'stats' ? queryStats : queryList)({ module, filters, page, pageSize, pagePolicy: 'strict' });
      assertPage(result, page, pageSize);
      if (total !== undefined && total !== result.total) throw failure('AI_QUERY_INCOMPLETE', '业务记录数在评估期间发生变化。');
      total = result.total; await current(expected);
      yield result;
      if (page >= result.pageCount) break;
    }
  }
  async function restockPage({ now = new Date(), page = 1, pageSize = 200, goodsIds, productFilters = {}, sourceSnapshot } = {}) {
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) throw failure('AI_QUERY_PAGE_SIZE', '补货查询页码或每页数量无效。');
    const expected = sourceSnapshot || await current(), months = monthsFor(now);
    const scope=Object.fromEntries(['product','goodsId','categoryId','size','color'].filter(key=>productFilters[key]!==undefined).map(key=>[key,productFilters[key]]));
    const filters = { ...scope, months, view: 'recommendations', ...(goodsIds ? { goodsIds } : {}) };
    const result = await queryList({ module: 'aiRestock', filters, page, pageSize, pagePolicy: 'strict' });
    assertPage(result, page, pageSize); await current(expected);
    const rows = result.rows.map(row => recommendation(row, months));
    if (rows.some(row => row.recommendedQuantity <= 0)) throw failure('AI_QUERY_INCOMPLETE', '补货分页包含无效建议，请重新评估。');
    return { ...result, rows, months, productFilters:scope, ...expected, generatedAt: now.toISOString() };
  }
  async function* restockPages({ now = new Date(), view = 'recommendations', goodsIds, sourceSnapshot, pageSize = 200 } = {}) {
    const expected = sourceSnapshot || await current(), months = monthsFor(now);
    for await (const page of pages('aiRestock', { filters: { months, view, ...(goodsIds ? { goodsIds } : {}) }, pageSize, sourceSnapshot: expected })) {
      yield { ...page, rows: page.rows.map(row => recommendation(row, months)), inputs: page.rows, months, ...expected };
    }
  }
  async function runReminders({ now = new Date(), pageSize = 200, sampleLimit = 200 } = {}) {
    if (typeof mutateStore !== 'function') throw new TypeError('Reminder assessment requires a staged mutation writer.');
    const expected = await current(), runId = crypto.randomUUID(), rows = [];
    let detectedCount = 0, staged = false;
    const stage = async candidates => {
      await current(expected);
      // The writer can commit the temporary run before cancellation prevents
      // delivery. Its private id must be cleaned even when the await rejects.
      staged = true;
      await mutateStore('reminder-run-stage', { runId, rows: candidates, ...expected });
      detectedCount += candidates.length;
      for (const row of candidates) if (rows.length < Math.max(0, Math.min(1000, sampleLimit))) rows.push(row);
    };
    try {
      await stage([]);
      for await (const page of pages(arrearsModule, { filters: { period: 'all' }, kind: arrearsModule === 'customerArrears' ? 'stats' : 'list', pageSize, sourceSnapshot: expected })) {
        await stage(page.rows.map(row => business.arrearsReminderFromAggregate(row, metadata(), now)).filter(Boolean));
      }
      for await (const page of restockPages({ now, view: 'risks', sourceSnapshot: expected, pageSize })) {
        await stage(page.inputs.map((input, index) => business.inventoryReminderFromAggregate({ ...input, id: input.goodsId, stock: input.currentStock, warn: input.safetyStock },
          page.rows[index].recommendedQuantity > 0 ? page.rows[index] : null, metadata(), now)).filter(Boolean));
      }
      await current(expected);
      const committed = await mutateStore('reminder-run-complete', { runId, ...expected });
      return { ...committed, runId, rows: Array.isArray(committed.freshRows) ? committed.freshRows : rows, detectedCount, complete: true, ...expected };
    } catch (error) {
      if (staged) { try { await mutateStore('reminder-run-cancel', { runId, ...expected }); } catch {} }
      throw error;
    }
  }
  async function exportRestock({ outputRoot, now = new Date(), goodsIds } = {}) {
    if (!outputRoot || !path.isAbsolute(outputRoot)) throw new TypeError('Restock export requires a trusted absolute output directory.');
    const expected = await current(), directory = path.join(outputRoot, 'AI补货建议'); fs.mkdirSync(directory, { recursive: true });
    const target = path.join(directory, `AI补货建议-${localFileTimestamp(now)}-${crypto.randomUUID()}.xlsx`), temporary = target + '.partial';
    const output = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
    const completion = finished(output); completion.catch(() => {});
    const ExcelJS = require('../vendor/ai-runtime/node_modules/exceljs');
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: output, useSharedStrings: false, useStyles: false });
    const sheet = workbook.addWorksheet('补货建议');
    sheet.addRow(['序号','SKU','商品名称','尺寸','颜色','三个月前销量','两个月前销量','上月销量','预测月销量','当前库存','安全库存','未提交草稿','目标库存','建议补货','可信度','预计可售月数','风险说明']).commit();
    let rowCount = 0, published = false; const warnings = [];
    try {
      for await (const page of restockPages({ now, goodsIds, sourceSnapshot: expected })) for (const row of page.rows) {
        if (row.recommendedQuantity <= 0 || rowCount >= 1048575) throw failure('AI_RESTOCK_EXPORT_LIMIT', '补货建议无效或超过单个工作表上限。');
        sheet.addRow([++rowCount,row.sku,row.name,row.size,row.color,...row.months.map(month => month.quantity),row.forecastMonthlySales,
          row.currentStock,row.safetyStock,row.pendingDraft,row.targetStock,row.recommendedQuantity,
          ({high:'高',medium:'中',low:'低'})[row.confidence],row.coverageMonths ?? '无法估算',row.limitations.join('；')]).commit();
      }
      if (!rowCount) throw failure('AI_RESTOCK_EMPTY', '当前没有需要补货的商品。');
      await current(expected); await workbook.commit(); await completion; await current(expected);
      const descriptor = fs.openSync(temporary, 'r+'); try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
      fs.linkSync(temporary, target); published = true;
      return { path: target, rowCount, ...expected, warnings };
    } finally {
      if (!published) { workbook.zip?.abort?.(); output.destroy(); await completion.catch(() => {}); }
      try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch (error) { if (published) warnings.push('补货临时文件待清理：' + error.message); }
    }
  }
  async function matchDocumentRows(rows, { pageSize = 200 } = {}) {
    const expected = await current(), matcher = business.createPagedDocumentMatcher(rows, metadata());
    for await (const page of pages('goodsManage', { pageSize, sourceSnapshot: expected })) {
      for (let offset=0;offset<page.rows.length;offset+=10) {
        await assertCurrent(); matcher.addPage(page.rows.slice(offset,offset+10));
        await new Promise(resolve=>setImmediate(resolve));
      }
    }
    await current(expected); return matcher.finish();
  }
  return { restockPage, restockPages, runReminders, exportRestock, matchDocumentRows };
}

module.exports = { createAiBusinessQueryService, assertPage };
