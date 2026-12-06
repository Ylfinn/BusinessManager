'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ui = require('./scale-electron-ui.cjs');
const dailySalesSourceSql = fs.readFileSync(path.join(__dirname, 'scale-daily-sales-oracle.sql'), 'utf8');

const { SCENARIOS } = require('./scale-scenario-names.cjs');
function minorFromDisplay(text) {
  const negative = /^\s*\(/.test(text) || text.includes('-');
  const number = String(text).replace(/[^0-9.]/g, '');
  assert(/^\d+(?:\.\d{1,2})?$/.test(number), 'Expected an exact displayed monetary value: ' + text);
  const [whole, fraction = ''] = number.split('.');
  const result = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return negative ? -result : result;
}
function scenarioContext(fixture, page) {
  const sql = (query, values = []) => { const db = new DatabaseSync(fixture.databaseFile, { readOnly: true }); try { return db.prepare(query).all(...values); } finally { db.close(); } };
  const asyncSql = (query, values = []) => require('./scale-oracle-worker.cjs').queryFixtureSql(fixture.databaseFile, query, values);
  const one = (query, values) => sql(query, values)[0];
  const pendingPredicate = "financial_effective=0 AND collection_processed=0 AND (deleted_at IS NULL OR deleted_at='')";
  const pendingCount = () => Number(one('SELECT COUNT(*) AS count FROM sales_order WHERE ' + pendingPredicate).count);
  const pendingRows = pageNumber => sql(`WITH page_ids AS MATERIALIZED (
    SELECT id,order_date FROM sales_order WHERE ${pendingPredicate} ORDER BY order_date,id LIMIT 30 OFFSET ?
  ) SELECT o.id,o.order_no,o.customer,o.quantity,o.order_amount,o.payable_amount,o.arrears_amount,o.money_currency_code
    FROM page_ids p JOIN sales_order o ON o.id=p.id ORDER BY p.order_date,p.id`, [(pageNumber - 1) * 30]);
  const firstGoods = one(`SELECT g.id,g.category_id,g.size,g.color,g.price,g.stock,c.name AS categoryName FROM goods g JOIN goods_category c ON c.id=g.category_id
    WHERE g.money_currency_code='NGN' ORDER BY g.id LIMIT 1`);
  const customer = one('SELECT id,name FROM customer ORDER BY id LIMIT 1');
  return { fixture, page, sql, asyncSql, one, pendingPredicate, pendingCount, pendingRows, firstGoods, customer };
}
async function ready(page) {
  await page.waitForFunction(() => document.querySelector('.page')?.getAttribute('aria-busy') !== 'true');
  const error = await page.locator('.database-query-error').count(); assert.equal(error, 0, 'The UI must not render a database error');
}
async function refreshPage(page) {
  await page.locator('#refreshBtn').click();
  await page.waitForFunction(() => {
    const button = document.querySelector('#refreshBtn');
    return button && !button.disabled && button.textContent !== '刷新中';
  });
  await ready(page);
}
async function pendingPage(context, pageNumber, prepared = null) {
  const expected = prepared ? prepared.expected : context.pendingRows(pageNumber);
  const total = prepared ? prepared.total : context.pendingCount();
  await context.page.waitForFunction(({ numbers, total, pageNumber }) => {
    if (document.querySelector('.page')?.getAttribute('aria-busy') === 'true') return false;
    const headers = [...document.querySelectorAll('#tableHead th')].map(node => node.textContent.trim());
    const column = headers.indexOf('订单编号'); if (column < 0) return false;
    const actual = [...document.querySelectorAll('#tableBody tr')].map(row => row.children[column]?.textContent.trim());
    const totalText = document.querySelector('.table-pagination-total')?.textContent.replaceAll(',', '') || '';
    return numbers.length === actual.length && numbers.every((value, index) => value === actual[index]) && totalText.includes(String(total))
      && document.querySelector('.table-pagination button.active')?.textContent === String(pageNumber);
  }, { numbers: expected.map(row => row.order_no), total, pageNumber });
  const result = await ui.tableSnapshot(context.page);
  for (let index = 0; index < expected.length; index++) {
    const row = result.rows[index], raw = expected[index];
    assert.equal(row[result.headers.indexOf('客户名称')], raw.customer);
    assert.equal(Number(row[result.headers.indexOf('商品数量')].replaceAll(',', '')), raw.quantity);
    assert.equal(minorFromDisplay(row[result.headers.indexOf('订单金额')]), BigInt(raw.order_amount));
  }
  return { page: pageNumber, total, orderNumbers: expected.map(row => row.order_no) };
}
async function ensurePending(context) {
  const { page } = context; await ui.closeModal(page); await dismissPrint(page); await ui.navigate(page, 'orderMoney');
  await page.locator('.order-money-search-reset').click(); await ready(page);
  await pendingPage(context, 1);
}
async function dismissPrint(page) {
  if (await page.locator('#appDialogBackdrop').isVisible()) {
    const title = await page.locator('#appDialogTitle').innerText();
    assert.match(title, /打印订单/, 'Only the optional print prompt may be dismissed automatically here');
    await ui.waitForDialogReady(page, '打印订单', 'appDialogCancel');
    await page.locator('#appDialogCancel').click();
    await ui.waitForBackdropHidden(page, '#appDialogBackdrop');
  }
}
async function chooseSmart(page, root, label) {
  const trigger = root.locator('.smart-select-trigger').first();
  await page.waitForFunction(element => element && !element.disabled, await trigger.elementHandle());
  await trigger.click();
  await page.locator('.smart-select-option').filter({ hasText: new RegExp('^' + String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }).click();
}
async function chooseGoods(context, row = context.page.locator('#modalBody .line-editor tbody tr').first(), quantity = 2) {
  const { page, firstGoods } = context;
  await row.locator('.category-cascader-trigger').click();
  await page.locator('.category-cascader-option').filter({ hasText: firstGoods.categoryName }).click();
  await chooseSmart(page, row.locator('.smart-select[data-role="size"]'), firstGoods.size);
  await chooseSmart(page, row.locator('.smart-select[data-role="color"]'), firstGoods.color);
  await row.locator('input[data-role="quantity"]').fill(String(quantity));
  await row.locator('input[data-role="quantity"]').press('Tab');
}
async function saveWithConfirmation(page, startButton, expectedTitle, { waitForTable = true } = {}) {
  await startButton.click();
  await ui.waitForDialogReady(page, expectedTitle);
  await page.locator('#appDialogOk').click();
  await ui.waitForBackdropHidden(page, '#modalBackdrop');
  if (waitForTable) await ready(page);
}
async function prepareNewOrder(context, marker) {
  await ensurePending(context);
  const { page } = context;
  const baseline = { pending: context.pendingCount(), maxId: Number(context.one('SELECT MAX(id) AS id FROM sales_order').id),
    stock: Number(context.one('SELECT stock FROM goods WHERE id=?', [context.firstGoods.id]).stock) };
  await page.locator('.order-money-add').click(); await page.locator('.order-modal').waitFor({ state: 'visible' });
  await page.locator('#modalBody input[data-key="customer"]').fill(context.customer.name);
  await page.locator('#modalBody input[data-key="customer"]').press('Tab');
  await page.locator('#modalBody textarea[data-key="remark"]').fill(marker);
  await chooseGoods(context);
  return { baseline, marker };
}
async function commitNewOrder(context, prepared) {
  const { page } = context;
  await saveWithConfirmation(page, page.locator('#modalSave'), /创建订单/);
  await page.waitForFunction(total => document.querySelector('.table-pagination-total')?.textContent.replaceAll(',', '').includes(String(total)), prepared.baseline.pending + 1);
  return () => {
    const rows = context.sql("SELECT * FROM sales_order WHERE id>? AND json_extract(payload_json,'$.remark')=?", [prepared.baseline.maxId, prepared.marker]);
    assert.equal(rows.length, 1);
    const order = rows[0]; assert.equal(order.quantity, 2); assert.equal(order.financial_effective, 0); assert.equal(order.paid_amount, 0);
    assert.equal(order.order_amount, context.firstGoods.price * 2);
    assert.equal(context.one('SELECT stock FROM goods WHERE id=?', [context.firstGoods.id]).stock, prepared.baseline.stock - 2);
    return { orderId: order.id, orderNo: order.order_no, orderMinor: order.order_amount, quantity: order.quantity };
  };
}
async function createSetupOrder(context, marker) {
  const prepared = await prepareNewOrder(context, marker); const verify = await commitNewOrder(context, prepared); return verify();
}
async function findPendingOrder(context, orderNo) {
  await ensurePending(context);
  await context.page.locator('.order-money-search').fill(orderNo);
  await context.page.locator('.order-money-search-apply').click();
  await context.page.waitForFunction(no => document.querySelectorAll('#tableBody tr').length === 1 && document.querySelector('#tableBody')?.textContent.includes(no), orderNo);
  await ready(context.page);
}
async function preparePayment(context, orderNo, zero = false, full = false) {
  const { page } = context;
  await findPendingOrder(context, orderNo);
  const order = context.one('SELECT id,order_no,paid_amount,arrears_amount,payable_amount,financial_effective,money_currency_code FROM sales_order WHERE order_no=?', [orderNo]);
  const amountMinor = zero ? 0 : full ? order.arrears_amount : 10000;
  assert.equal(order.money_currency_code, 'NGN');
  const before = Number(context.one('SELECT COUNT(*) AS count FROM order_payment WHERE order_id=?', [order.id]).count);
  await page.locator('#tableBody tr').first().getByRole('button', { name: '收款', exact: true }).click();
  await page.locator('.collection-modal').waitFor({ state: 'visible' });
  await page.locator('#modalBody input[data-key="amount"]').fill((amountMinor / 100).toFixed(2));
  await page.locator('#modalBody input[data-key="amount"]').press('Tab');
  return { order, amountMinor, before };
}
async function commitPayment(context, prepared) {
  const { page } = context;
  // Printing is offered from the committed order while its table refresh runs.
  // The final check below still waits for the correct refreshed business result.
  await saveWithConfirmation(page, page.locator('#confirmCollection'), /确认支付/, { waitForTable: false });
  // A hidden payment modal is not completion: its handler still awaits the
  // refreshed table and then offers printing. Observe that real user-visible
  // completion before a later scenario can type into the page.
  await ui.waitForDialogReady(page, '打印订单', 'appDialogCancel');
  await page.locator('#appDialogCancel').click();
  await ui.waitForBackdropHidden(page, '#appDialogBackdrop');
  await page.waitForFunction(no => document.querySelector('.page')?.getAttribute('aria-busy') !== 'true'
    && document.querySelector('#tableBody') && !document.querySelector('#tableBody').textContent.includes(no), prepared.order.order_no);
  return () => {
    const order = context.one('SELECT paid_amount,arrears_amount,financial_effective FROM sales_order WHERE id=?', [prepared.order.id]);
    const payments = context.sql('SELECT amount,commission_earned FROM order_payment WHERE order_id=? ORDER BY id', [prepared.order.id]);
    assert.equal(payments.length, prepared.before + 1); assert.equal(payments.at(-1).amount, prepared.amountMinor);
    assert.equal(order.paid_amount, prepared.order.paid_amount + prepared.amountMinor);
    assert.equal(order.arrears_amount, prepared.order.arrears_amount - prepared.amountMinor); assert.equal(order.financial_effective, 1);
    if (!prepared.amountMinor) assert.equal(payments.at(-1).commission_earned, 0);
    return { orderNo: prepared.order.order_no, amountMinor: prepared.amountMinor, paymentCount: payments.length };
  };
}
async function setDateRange(page, selector, start, end) {
  const root = page.locator(selector).first();
  const displayed = await root.locator('.date-range-trigger').innerText();
  if (displayed.includes(start) && displayed.includes(end)) return;
  await root.locator('.date-range-trigger').click();
  async function selectDate(date) {
    const [year, month] = date.split('-').map(Number);
    for (let attempts = 0; attempts < 100; attempts++) {
      const popover = page.locator('.date-range-popover:not(.hidden)');
      const title = await popover.locator('.calendar-month-head strong').first().innerText();
      const [shownYear, shownMonth] = title.match(/\d+/g).map(Number);
      if (year === shownYear && month === shownMonth) {
        await popover.locator('.calendar-day[data-date="' + date + '"]:not(.outside)').click(); return;
      }
      const direction = year < shownYear ? '上一年' : year > shownYear ? '下一年' : month < shownMonth ? '上一月' : '下一月';
      await popover.getByTitle(direction, { exact: true }).click();
    }
    throw Error('Could not select the requested calendar date through the UI');
  }
  await selectDate(start); await selectDate(end);
}
async function prepareDetail(context, long) {
  const { page } = context; await ui.closeModal(page); await dismissPrint(page); await ui.navigate(page, 'orderManage');
  const order = long ? context.one('SELECT * FROM sales_order WHERE id=?', [context.fixture.longOrderId])
    : context.one(`SELECT o.* FROM sales_order o WHERE o.id<? AND o.financial_effective=1 AND COALESCE(o.deleted_at,'')=''
      AND (SELECT COUNT(*) FROM sales_order_item i WHERE i.order_id=o.id)=5 ORDER BY o.id DESC LIMIT 1`, [context.fixture.longOrderId]);
  await setDateRange(page, '.order-period-range', order.order_date.slice(0, 10), order.order_date.slice(0, 10));
  await page.locator('.list-filters input[placeholder="订单编号"]').fill(order.order_no);
  await page.locator('.list-filters').getByRole('button', { name: '查询', exact: true }).click();
  await page.waitForFunction(no => document.querySelectorAll('#tableBody tr').length === 1 && document.querySelector('#tableBody')?.textContent.includes(no), order.order_no);
  await ready(page);
  return { order, itemCount: Number(context.one('SELECT COUNT(*) AS count FROM sales_order_item WHERE order_id=?', [order.id]).count),
    paymentCount: Number(context.one('SELECT COUNT(*) AS count FROM order_payment WHERE order_id=?', [order.id]).count) };
}
async function commitDetail(context, prepared) {
  const { page } = context;
  await page.locator('#tableBody tr').first().getByRole('button', { name: '明细', exact: true }).click();
  await page.locator('.order-detail-modal').waitFor({ state: 'visible' });
  await page.waitForFunction(no => document.querySelector('.order-detail-sheet')?.textContent.includes(no), prepared.order.order_no);
  assert.equal(await page.locator('.order-detail-sheet .order-items-table-wrap tbody tr').count(), prepared.itemCount);
  assert.equal(await page.locator('.order-detail-sheet .payment-record-wrap tbody tr').count(), prepared.paymentCount);
  const amount = await page.locator('.order-detail-sheet .sheet-meta > div').nth(3).locator('strong').innerText();
  assert.equal(minorFromDisplay(amount), BigInt(prepared.order.order_amount));
  return () => ({ orderNo: prepared.order.order_no, itemCount: prepared.itemCount, paymentCount: prepared.paymentCount });
}

async function prepareScenario(context, name, marker) {
  const { page } = context;
  if (name === 'pending-first-page' || name === 'pending-last-page') {
    await ensurePending(context);
    const total = context.pendingCount(), pageNumber = name === 'pending-last-page' ? Math.max(1, Math.ceil(total / 30)) : 1;
    return { total, pageNumber, expected: context.pendingRows(pageNumber) };
  }
  if (name === 'orders-hot-first-page' || name === 'orders-hot-last-page') {
    await ui.closeModal(page); await dismissPrint(page); await ui.navigate(page, 'orderManage');
    const hotDay = context.fixture.expansion.hotDay;
    await setDateRange(page, '.order-period-range', hotDay, hotDay);
    await page.locator('.list-filters input[placeholder="订单编号"]').fill('');
    await page.locator('.list-filters').getByRole('button', { name: '查询', exact: true }).click(); await ready(page);
    const nextDay = new Date(Date.parse(hotDay + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
    const predicate = "financial_effective=1 AND (deleted_at IS NULL OR deleted_at='') AND accounting_date>=? AND accounting_date<?";
    const total = Number(context.one('SELECT COUNT(*) AS count FROM sales_order WHERE ' + predicate, [hotDay, nextDay]).count);
    const pageNumber = name === 'orders-hot-last-page' ? Math.max(1, Math.ceil(total / 30)) : 1;
    const expected = context.sql(`WITH page_ids AS MATERIALIZED (
      SELECT id,accounting_date FROM sales_order WHERE ${predicate} ORDER BY accounting_date,id LIMIT 30 OFFSET ?
    ) SELECT o.id,o.order_no,o.customer,o.quantity,o.order_amount,o.money_currency_code
      FROM page_ids p JOIN sales_order o ON o.id=p.id ORDER BY p.accounting_date,p.id`, [hotDay, nextDay, (pageNumber - 1) * 30]);
    return { total, pageNumber, expected, hotDay };
  }
  if (name === 'order-detail' || name === 'long-payment-detail') return prepareDetail(context, name === 'long-payment-detail');
  if (name === 'order-create') return prepareNewOrder(context, marker);
  if (name === 'order-payment' || name === 'zero-collection') {
    const order = context.one('SELECT order_no FROM sales_order WHERE ' + context.pendingPredicate + " AND money_currency_code='NGN' AND customer_id=? ORDER BY order_date,id LIMIT 1", [context.customer.id]);
    assert(order, 'Need an unpaid high-frequency customer order');
    return preparePayment(context, order.order_no, name === 'zero-collection');
  }
  if (name === 'historical-order-edit') {
    const order = context.one('SELECT id,order_no,quantity,order_amount FROM sales_order WHERE ' + context.pendingPredicate + " AND money_currency_code='NGN' AND pricing_version=1 AND substr(order_date,1,7)<? ORDER BY order_date,id LIMIT 1", [context.fixture.options.anchorDate.slice(0, 7)]);
    assert(order); await findPendingOrder(context, order.order_no);
    await page.locator('#tableBody tr').first().getByRole('button', { name: '编辑', exact: true }).click();
    await page.locator('.order-modal').waitFor({ state: 'visible' });
    const quantity = page.locator('#modalBody .line-editor tbody tr input[data-role="quantity"]').first();
    const oldQuantity = Number(await quantity.inputValue()); await quantity.fill(String(oldQuantity + 1)); await quantity.press('Tab');
    return { order };
  }
  if (name === 'linked-return') {
    const created = await createSetupOrder(context, marker + '-source');
    const paid = await preparePayment(context, created.orderNo, false, true); (await commitPayment(context, paid))();
    await dismissPrint(page); await ui.navigate(page, 'returnService');
    const before = Number(context.one('SELECT COUNT(*) AS count FROM return_order').count);
    const priorCredit = context.one("SELECT available_balance FROM customer_return_account WHERE customer_id=? AND currency_code='NGN'", [context.customer.id])?.available_balance || 0;
    await page.getByRole('button', { name: '退货登记', exact: true }).click();
    await page.locator('.return-modal').waitFor({ state: 'visible' });
    await page.locator('#modalBody input[data-key="customer"]').fill(context.customer.name); await page.locator('#modalBody input[data-key="customer"]').press('Tab');
    await page.locator('#modalBody input[data-key="sourceOrderNo"]').fill(created.orderNo); await page.locator('#modalBody input[data-key="sourceOrderNo"]').press('Tab');
    await chooseGoods(context, page.locator('#modalBody .line-editor tbody tr').first(), 1);
    return { created, before, priorCredit };
  }
  if (name === 'daily-sales-hot-day') {
    await ui.closeModal(page); await dismissPrint(page); await ui.navigate(page, 'dailySales');
    const hotDay = context.fixture.expansion.hotDay;
    await chooseSmart(page, page.locator('.daily-period-controls [data-filter-label="选择年份"]'), hotDay.slice(0, 4));
    await chooseSmart(page, page.locator('.daily-period-controls [data-filter-label="选择月份"]'), hotDay.slice(5, 7));
    const expected = await context.asyncSql(dailySalesSourceSql, [hotDay]);
    assert(expected.length);
    return { hotDay, expected };
  }
  if (name === 'customer-arrears') {
    await ui.closeModal(page); await dismissPrint(page); await ui.navigate(page, 'customerArrears');
    const [expected, totals] = await Promise.all([
      context.asyncSql(`SELECT money_currency_code AS currency,SUM(arrears_amount) AS amount FROM sales_order WHERE financial_effective=1
        AND COALESCE(deleted_at,'')='' AND arrears_amount>0 AND customer_id=? GROUP BY money_currency_code`, [context.customer.id]),
      context.asyncSql(`SELECT money_currency_code AS currency,SUM(arrears_amount) AS amount FROM sales_order
        WHERE financial_effective=1 AND COALESCE(deleted_at,'')='' AND arrears_amount>0 GROUP BY money_currency_code`)
    ]);
    return { expected, totals };
  }
  throw Error('Unsupported scenario ' + name);
}
async function runScenario(context, name, prepared) {
  const { page } = context;
  if (name === 'pending-first-page') { await refreshPage(page); const result = await pendingPage(context, 1, prepared); return () => result; }
  if (name === 'pending-last-page') {
    const last = prepared.pageNumber;
    await page.locator('.table-pagination').getByRole('button', { name: String(last), exact: true }).click();
    const result = await pendingPage(context, last, prepared); return () => result;
  }
  if (name === 'orders-hot-first-page' || name === 'orders-hot-last-page') {
    if (name === 'orders-hot-first-page') await refreshPage(page);
    else await page.locator('.table-pagination').getByRole('button', { name: String(prepared.pageNumber), exact: true }).click();
    const result = await pendingPage(context, prepared.pageNumber, prepared); return () => ({ ...result, hotDay: prepared.hotDay });
  }
  if (name === 'order-detail' || name === 'long-payment-detail') return commitDetail(context, prepared);
  if (name === 'order-create') return commitNewOrder(context, prepared);
  if (name === 'order-payment' || name === 'zero-collection') return commitPayment(context, prepared);
  if (name === 'historical-order-edit') {
    await saveWithConfirmation(page, page.locator('#modalSave'), /修改订单/);
    await page.waitForFunction(({ no, quantity }) => {
      if (document.querySelector('.page')?.getAttribute('aria-busy') === 'true') return false;
      const headers = [...document.querySelectorAll('#tableHead th')].map(node => node.textContent.trim());
      const numberColumn = headers.indexOf('订单编号'), quantityColumn = headers.indexOf('商品数量');
      if (numberColumn < 0 || quantityColumn < 0) return false;
      const row = [...document.querySelectorAll('#tableBody tr')].find(node => node.children[numberColumn]?.textContent.trim() === no);
      return row && Number(row.children[quantityColumn]?.textContent.replaceAll(',', '').trim()) === quantity;
    }, { no: prepared.order.order_no, quantity: prepared.order.quantity + 1 });
    const result = await ui.tableSnapshot(page), amountIndex = result.headers.indexOf('商品数量');
    assert.equal(Number(result.rows[0][amountIndex]), prepared.order.quantity + 1);
    return () => { const changed = context.one('SELECT quantity FROM sales_order WHERE id=?', [prepared.order.id]); assert.equal(changed.quantity, prepared.order.quantity + 1); return { orderNo: prepared.order.order_no, quantity: changed.quantity }; };
  }
  if (name === 'linked-return') {
    await saveWithConfirmation(page, page.locator('#modalSave'), /退货/);
    await page.waitForFunction(count => document.querySelector('.table-pagination-total')?.textContent.replaceAll(',', '').includes(String(count)), prepared.before + 1);
    return () => {
      const returned = context.sql('SELECT return_no,quantity,deduction_amount FROM return_order WHERE source_order_no=?', [prepared.created.orderNo]);
      assert.equal(returned.length, 1); assert.equal(returned[0].quantity, 1); assert.equal(returned[0].deduction_amount, context.firstGoods.price);
      const credit = context.one("SELECT available_balance FROM customer_return_account WHERE customer_id=? AND currency_code='NGN'", [context.customer.id]).available_balance;
      assert.equal(credit, prepared.priorCredit + context.firstGoods.price);
      return { sourceOrderNo: prepared.created.orderNo, ...returned[0] };
    };
  }
  if (name === 'daily-sales-hot-day') {
    await page.getByRole('button', { name: '查询', exact: true }).first().click(); await ready(page);
    let result = await ui.tableSnapshot(page);
    if (!result.rows.some(row => row.includes(prepared.hotDay))) {
      const buttons = await page.locator('.table-pagination button').allTextContents();
      const last = Math.max(...buttons.filter(value => /^\d+$/.test(value)).map(Number));
      if (last > 1) { await page.locator('.table-pagination').getByRole('button', { name: String(last), exact: true }).click(); await ready(page); result = await ui.tableSnapshot(page); }
    }
    for (const expected of prepared.expected) {
      const row = result.rows.find(value => value[result.headers.indexOf('日期')] === prepared.hotDay && value[result.headers.indexOf('币种')] === expected.currency);
      assert(row, 'The hot-day currency row must be displayed');
      assert.equal(Number(row[result.headers.indexOf('日销售总量')].replaceAll(',', '')), expected.quantity);
      for (const [header, field] of [['日订单总额','orderMinor'],['日应付总额','payableMinor'],['当日欠款','arrearsMinor'],['日已付总额','paidMinor']]) assert.equal(minorFromDisplay(row[result.headers.indexOf(header)]), BigInt(expected[field]));
    }
    return () => ({ hotDay: prepared.hotDay, currencies: prepared.expected });
  }
  if (name === 'customer-arrears') {
    // This screen has a real Refresh control, not a customer search form.
    await refreshPage(page);
    const result = await ui.tableSnapshot(page);
    let matched = 0;
    for (const expected of prepared.expected) {
      const row = result.rows.find(value => value.includes(context.customer.name) && value.includes(expected.currency));
      if (!row) continue; // Other currencies can be on a later, ordinary page.
      matched++;
      const column = result.headers.findIndex(value => /欠款/.test(value));
      assert(column >= 0); assert.equal(minorFromDisplay(row[column]), BigInt(expected.amount));
    }
    assert(matched > 0, 'The first page must include the high-frequency customer');
    for (const expected of prepared.totals) {
      await page.waitForFunction(currency => {
        const section = [...document.querySelectorAll('#stats .commission-summary-currency')].find(node => node.dataset.currencyCode === currency);
        const amount = section?.querySelector('.commission-summary-cell .dialog-money-fit');
        return amount && /\d/.test(amount.innerText) && amount.getBoundingClientRect().width > 0;
      }, expected.currency);
      const displayed = await page.evaluate(currency => [...document.querySelectorAll('#stats .commission-summary-currency')]
        .find(node => node.dataset.currencyCode === currency).querySelector('.commission-summary-cell .dialog-money-fit').innerText, expected.currency);
      assert.equal(minorFromDisplay(displayed), BigInt(expected.amount));
    }
    return () => ({ customer: context.customer.name, checkedFirstPageCurrencies: matched, totals: prepared.totals });
  }
  throw Error('Unsupported scenario ' + name);
}
module.exports = { SCENARIOS, scenarioContext, prepareScenario, runScenario, ready, pendingPage, dismissPrint, minorFromDisplay };
