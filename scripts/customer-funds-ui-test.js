// Browser plugin not available. Electron is exercised using the repository's
// Playwright harness; screenshots and all ledgers stay in the temp fixture.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const { _electron } = require("../vendor/test-runner/node_modules/playwright");
const executablePath = require("../vendor/test-runner/node_modules/electron");
let app, page, fixture;
const errors = [];
(async () => {
  fixture = await require("./fixtures/money-v2-runtime.cjs").createMoneyV2RuntimeFixture({ currency: "NGN", completeOnboarding: true });
  const { store, root } = fixture;
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: "admin" });
  const category = await action("desktop-goods-category-save", { name: "UI funds category" });
  await action("desktop-sales-rep-save", { name: "UI rep", baseSalary: "0", commissionRate: 0 });
  await action("desktop-customer-save", { name: "UI customer", salesRep: "UI rep", returnBalance: "0", commissionBalance: "0" });
  await action("desktop-customer-save", { name: "UI manual buyer", salesRep: "UI rep", returnBalance: "0", commissionBalance: "0" });
  const mergeTarget=await action("desktop-customer-save", { name: "UI merged account", salesRep: "UI rep", returnBalance: "0", commissionBalance: "0" });
  const goods = await action("desktop-goods-save", { categoryId: category.id, name: "UI product", size: "8", color: "NATURE", originalPrice: "10000", stock: 4 });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: "UI customer", items: [{ goodsId: goods.id, quantity: 1 }], actor: "admin" })).order;
  const financeAccount = await store.mutateFinanceInDatabase("desktop-finance-account-save", { name: "UI cash", accountType: "cash", currency: "NGN", openingBalance: "0", openingDate: "2026-01-01", actorId: 1 });
  await store.mutateFinanceInDatabase("desktop-finance-link-toggle", { enabled: 1, actorId: 1 });
  const manualIncomeCategory = fixture.readTable("finance_category").find(row => row.name === "其他营业收入").id;
  const manualIncome = await store.mutateFinanceInDatabase("desktop-finance-transaction-post", { accountId: financeAccount.account.id,
    categoryId: manualIncomeCategory, amount: "1500", transactionType: "income", counterparty: "UI manual buyer", occurredAt: "2026-11-29 09:00:00", actorId: 1 });
  const detailOrder = (await store.mutateDesktopOrderCreateInDatabase({ customer: "UI customer", customerCommissionExcluded: true, items: [{ goodsId: goods.id, quantity: 3 }], actor: "admin" })).order;
  await store.mutateOrderPaymentInDatabase({ orderNo: detailOrder.orderNo, cashAmount: "10000", collection: true, actor: "admin", actorId: 1,
    method: "现金", paymentTenders: [{ method: "现金", amount: "10000", financeAccountId: financeAccount.account.id }] });
  await action("desktop-return-save", { customer: "UI customer", sourceOrderNo: detailOrder.orderNo, salesRep: "UI rep",
    items: [{ goodsId: goods.id, sourceOrderLineId: detailOrder.items[0].lineId, size: "8", color: "NATURE", quantity: 1, unitPrice: "10000" }] });
  const detailReceiptTransactionCount = fixture.readTable("finance_transaction").length;
  const config = path.join(root, "release-ui.json");
  fs.writeFileSync(config, JSON.stringify({ cloud: { required: false, apiBaseUrl: "" }, updates: { enabled: false } }));
  const project = path.resolve(__dirname, "..");
  app = await _electron.launch({ executablePath, cwd: project, timeout: 30000, args: ["--disable-gpu", path.join(__dirname, "fix23-electron-entry.cjs")],
    env: { ...process.env, FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: root,
      BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1", BUSINESS_MANAGER_V2_RUNTIME_TEST: "1",
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: "1", BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: "1", BUSINESS_MANAGER_RELEASE_CONFIG: config } });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on("pageerror", error => errors.push(error.message));
  await page.waitForLoadState("domcontentloaded");
  assert.match(page.url(), /src\/renderer\/index\.html/);
  await page.locator("#loginUsername").fill("admin"); await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type=submit]").click(); await page.locator("#loginOverlay").waitFor({ state: "detached" });
  await page.evaluate(async () => openOrderEditor(moduleById("createOrder")));
  const customerCommissionToggle = page.locator("[data-order-customer-commission]");
  await customerCommissionToggle.waitFor();
  assert.equal(await customerCommissionToggle.isChecked(), true, "new orders must keep customer commission enabled by default");
  await customerCommissionToggle.uncheck();
  assert.equal(await customerCommissionToggle.isChecked(), false, "the new-order customer commission option must be user controllable");
  await page.locator("#modalCancel").click(); await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => setActive("accountDetails"));
  await page.locator(".account-details-filters").waitFor();
  await page.locator(".account-details-summary .commission-summary-grid").waitFor();
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 768 });
    await page.waitForTimeout(350);
    const layout = await page.evaluate(() => {
      const rect = selector => { const element = document.querySelector(selector); if (!element) return null; const box = element.getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width }; };
      const filters = rect(".account-details-filters"), query = rect(".account-details-filters .primary"), summary = rect(".account-details-summary");
      const currencySummary = rect(".account-details-summary .commission-summary-currency");
      const cards = [...document.querySelectorAll(".account-details-summary .commission-summary-cell")].map(node => {
        const box = node.getBoundingClientRect(), label = node.querySelector("span"), value = node.querySelector("strong");
        return { top: box.top, left: box.left, right: box.right, width: box.width, labelWhiteSpace: getComputedStyle(label).whiteSpace,
          labelOverflow: label.scrollWidth > label.clientWidth + 1, valueOverflow: value.scrollWidth > value.clientWidth + 1 };
      });
      return { filters, query, summary, currencySummary, cards, scrollWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth };
    });
    assert(layout.query && layout.query.left >= layout.filters.left - 1 && layout.query.right <= layout.filters.right + 1,
      `account query must stay visible at ${width}px`);
    assert(layout.cards.length >= 3 && new Set(layout.cards.map(card => Math.round(card.top))).size === 1,
      `all account summary cards must fit on one row at ${width}px`);
    assert(layout.cards.every(card => card.labelWhiteSpace === "nowrap" && !card.labelOverflow && !card.valueOverflow),
      `account summary labels and values must stay readable at ${width}px`);
    assert(layout.currencySummary && layout.currencySummary.width >= layout.summary.width - 28,
      `the currency summary must fill the available right column at ${width}px`);
    assert(Math.max(...layout.cards.map(card => card.width)) - Math.min(...layout.cards.map(card => card.width)) < 1,
      `all three account cards must expand evenly at ${width}px`);
    assert(layout.scrollWidth <= layout.viewportWidth + 1, `account details must not add horizontal page overflow at ${width}px`);
    await page.screenshot({ path: path.join(root, `account-details-layout-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('row').filter({has:page.getByRole('cell',{name:'UI customer',exact:true})}).getByRole("button", { name: "客户资金", exact: true }).click();
  await page.locator(".customer-funds-summary").waitFor();
  assert.match(await page.locator("#modalTitle").innerText(), /UI customer.*客户资金/);
  await page.getByRole("button", { name: "登记到账", exact: true }).click();
  await page.locator("#modalBody [data-key=amount]").fill("12050");
  await page.locator("#modalBody [data-key=allocateNow]").check();
  await page.locator(".customer-funds-order-row .smart-select input[type=text]").fill(order.orderNo);
  await page.getByRole("option").filter({ hasText: order.orderNo }).click();
  await page.getByRole("spinbutton", { name: "本次到账分配", exact: true }).fill("10000");
  await page.locator("#modalSave").click();
  await page.locator("#appDialogBackdrop:not(.hidden)").waitFor();
  await page.waitForFunction(()=>document.querySelector('#appDialogBackdrop')?.innerText.includes('12,050'));
  const quote = await page.locator("#appDialogBackdrop").innerText();
  assert.match(quote, /12,050/); assert.match(quote, /2,050/);
  assert.equal(fixture.readTable("finance_transaction").length, detailReceiptTransactionCount, "preview must not book cash");
  await page.screenshot({ path: path.join(root, "funds-confirm.png") });
  await page.locator("#appDialogOk").click();
  await page.locator(".customer-funds-summary").waitFor();
  await page.waitForFunction(() => document.querySelector(".customer-funds-summary")?.textContent.includes("2,050"));
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  assert.equal(fixture.readTable("finance_transaction").length, detailReceiptTransactionCount + 1);
  assert.equal(fixture.readTable("order_payment")[0].cash_amount, 1000000);
  await page.screenshot({ path: path.join(root, "funds-after-receipt.png") });
  await page.getByRole("button", { name: "申请退款", exact: true }).click();
  await page.locator("#modalBody [data-key=amount]").fill("50");
  await page.locator("#modalBody [data-key=reason]").fill("退还尾款");
  await page.locator("#modalBody [data-key=unsettledReason]").fill("客户有未结订单，本次按双方确认先登记退款申请，不抵消欠款");
  await page.locator("#modalSave").click(); await page.locator("#appDialogBackdrop:not(.hidden)").waitFor(); await page.locator("#appDialogOk").click();
  await page.locator(".customer-funds-summary").waitFor();
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  await page.getByRole("button", { name: "处理", exact: true }).click();
  await page.locator("#modalSave").click(); await page.locator("#appDialogBackdrop:not(.hidden)").waitFor(); await page.locator("#appDialogOk").click();
  await page.waitForFunction(() => document.querySelector(".account-flow-table")?.textContent.includes("待退款"));
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  await page.getByRole("button", { name: "处理", exact: true }).click(); await page.locator("#modalSave").click();
  await page.locator("#modalBody [data-key=paidConfirmed]").check();
  await page.locator("#modalSave").click(); await page.locator("#appDialogBackdrop:not(.hidden)").waitFor(); await page.locator("#appDialogOk").click();
  await page.waitForFunction(() => document.querySelector(".account-flow-table")?.textContent.includes("已登记退款"));
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  assert.equal(fixture.readTable("finance_transaction").length, detailReceiptTransactionCount + 2);
  await page.screenshot({ path: path.join(root, "funds-after-refund.png") });
  await page.evaluate(async orderNo => {
    const detail = await desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: orderNo, includeReturns: true, paymentDisplayOnly: true });
    openDetailDialog(moduleById("orderMoney"), detail.row);
  }, detailOrder.orderNo);
  const detailOrderLayout = await page.locator(".order-detail-sheet").evaluate(node => {
    const order = selector => [...node.querySelectorAll(selector)].map(element => element.getBoundingClientRect().top).find(Number.isFinite);
    return { items: order(".order-items-table-wrap"), payments: order(".payment-record-wrap"), returns: order(".return-records-wrap"), arrears: order(".order-current-arrears"), text: node.innerText };
  });
  assert(detailOrderLayout.items < detailOrderLayout.payments && detailOrderLayout.payments < detailOrderLayout.returns
    && detailOrderLayout.returns < detailOrderLayout.arrears, "order detail sections must be items, payments, returns and current arrears");
  assert.match(detailOrderLayout.text, /30,000.*10,000.*10,000/);
  assert.match(detailOrderLayout.text, /当前实际欠款[\s\S]*10,000/);
  assert.match(detailOrderLayout.text, /本单不计客户佣金/);
  assert.match(detailOrderLayout.text, /应付总额\s*₦\s*30,000\s*−\s*已收及抵扣合计\s*₦\s*10,000\s*−\s*退货冲减欠款\s*₦\s*10,000\s*＝\s*₦\s*10,000/);
  await page.screenshot({ path: path.join(root, "order-detail-payments-returns-arrears.png") });
  await page.evaluate(() => closeModal()); await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
  await page.evaluate(async orderNo => {
    const detail = await desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: orderNo, includeReturns: true, paymentDisplayOnly: true });
    openDetailDialog(moduleById("orderMoney"), detail.row);
  }, order.orderNo);
  assert.equal(await page.locator(".return-records-wrap").count(), 0, "orders without returns must omit the return section");
  assert.doesNotMatch(await page.locator(".order-detail-sheet").innerText(), /退货记录/);
  await page.evaluate(() => closeModal()); await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
  await page.evaluate(async orderNo => {
    const detail = await desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: orderNo, includeReturns: true });
    await openOrderCollectionDialogWithDatabase(detail.row, { source: "待收款" });
  }, detailOrder.orderNo);
  await page.locator(".collection-metrics").waitFor();
  await page.locator("#collectionPrepaymentMetric").waitFor();
  for (const width of [1440, 1280, 1024]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 900 });
    const layout = await page.locator(".collection-metrics").evaluate(node => {
      const metrics = [...node.querySelectorAll(".collection-metric")].map(item => {
        const box = item.getBoundingClientRect();
        const value = item.querySelector("strong"), label = item.querySelector("span");
        return { top: box.top, left: box.left, right: box.right, valueOverflow: value.scrollWidth > value.clientWidth + 1,
          labelOverflow: label.scrollWidth > label.clientWidth + 1 };
      });
      return { metrics, gridColumns: getComputedStyle(node).gridTemplateColumns, prepayment: node.classList.contains("has-prepayment"),
        width: node.getBoundingClientRect().width, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
    });
    assert.equal(layout.metrics.length, 7, `all seven collection cards must render at ${width}px`);
    assert.equal(layout.prepayment, true, `the seven-card layout must reflect active prepayment at ${width}px`);
    assert.equal(new Set(layout.metrics.map(item => Math.round(item.top))).size, 1, `collection cards must stay in one row at ${width}px: ${JSON.stringify(layout)}`);
    assert(layout.scrollWidth <= layout.clientWidth + 1, `collection metrics must not require horizontal scrolling at ${width}px`);
    assert(layout.metrics.every(item => !item.valueOverflow && !item.labelOverflow), `collection card text must fit at ${width}px`);
    if (width === 1440) await page.screenshot({ path: path.join(root, "collection-seven-metrics-1440.png") });
  }
  await page.evaluate(() => closeModal()); await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForTimeout(350);
  await page.getByRole('row').filter({has:page.getByRole('cell',{name:'UI customer',exact:true})}).getByRole("button", { name: "客户资金", exact: true }).click();
  await page.locator(".customer-funds-summary").waitFor();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(500);
  assert(await page.locator(".account-flow-pager").evaluate(node => node.getBoundingClientRect().bottom <= document.getElementById("modalBody").getBoundingClientRect().bottom + 1), "the funds pager must remain inside the visible modal");
  await page.screenshot({ path: path.join(root, "funds-1024.png") });
  await page.getByRole('button',{name:'核对期初',exact:true}).click();
  await page.locator('#modalBody [data-key=amount]').fill('50');
  await page.locator('#modalBody [data-key=evidence]').fill('管理员已核对的历史预收对账记录');
  await page.locator('#modalSave').click();await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();
  await page.waitForFunction(()=>document.querySelector('#appDialogBackdrop')?.innerText.includes('不增加银行'));
  assert.match(await page.locator('#appDialogBackdrop').innerText(),/不增加银行/);
  assert.equal(fixture.readTable('customer_fund_opening').length,0,'opening preview does not change the ledger');
  await page.locator('#appDialogOk').click();
  await page.waitForFunction(()=>document.querySelector('.customer-funds-summary')?.textContent.includes('2,050'));
  assert.equal(fixture.readTable('customer_fund_opening').length,1);
  assert.equal(fixture.readTable('finance_transaction').length,detailReceiptTransactionCount + 2,'opening must not duplicate bank income');
  await page.getByRole('button',{name:'知道了',exact:true}).click();
  await page.getByRole('button',{name:'退款记录',exact:true}).click();
  await page.getByRole('button',{name:'查看',exact:true}).click();
  await page.getByRole('button',{name:'更正退款登记',exact:true}).click();
  await page.locator('#modalBody [data-key=reason]').fill('原退款登记错误，已核对实际余额');
  await page.locator('#modalSave').click();await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();
  await page.waitForFunction(()=>document.querySelector('#appDialogBackdrop')?.innerText.includes('更正原退款'));
  assert.equal(fixture.readTable('customer_fund_correction').length,0,'correction preview must roll back');
  await page.locator('#appDialogOk').click();await page.locator('.customer-funds-summary').waitFor();
  await page.getByRole('button',{name:'知道了',exact:true}).click();
  assert.equal(fixture.readTable('customer_fund_correction').length,1);
  assert.equal(fixture.readTable('finance_transaction').at(-1).amount,5000);
  assert.match(await page.locator('.account-flow-table').innerText(),/已更正/);
  await page.getByRole('button',{name:'收款记录',exact:true}).click();
  await page.locator('.account-flow-table tr').filter({hasText:'12,050'}).getByRole('button',{name:'查看',exact:true}).click();
  await page.getByRole('button',{name:'更正收款登记',exact:true}).waitFor({state:'visible'});
  await page.screenshot({path:path.join(root,'funds-correction-detail.png')});
  const bankBeforeMerge=fixture.readTable('finance_transaction');
  const originalOwners=fixture.readTable('customer_fund_source').map(row=>[row.id,row.original_customer_id]);
  await page.evaluate(()=>openCommissionCustomerMergeDialog());
  for(const [key,name] of [['sourceCustomerId','UI customer'],['targetCustomerId','UI merged account']]) {
    await page.locator(`[data-field-key="${key}"] .smart-select input[type=text]`).fill(name);
    await page.getByRole('option').filter({hasText:name}).click();
  }
  await page.locator('#modalBody [data-key=reason]').fill('核对后合并同一客户资金账户');
  await page.locator('#modalSave').click();await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();
  await page.waitForFunction(()=>document.querySelector('#appDialogBackdrop')?.innerText.includes('预收来源'));
  assert.equal(fixture.readTable('customer_fund_merge_transfer').length,0,'merge confirmation has not changed ownership');
  await page.locator('#appDialogOk').click();await page.locator('#modalBackdrop').waitFor({state:'hidden'});
  assert(fixture.readTable('customer_fund_source').every(row=>row.customer_id===mergeTarget.id));
  assert.deepEqual(fixture.readTable('customer_fund_source').map(row=>[row.id,row.original_customer_id]),originalOwners);
  assert.deepEqual(fixture.readTable('finance_transaction'),bankBeforeMerge,'merge does not create bank cash');
   await page.getByRole("button", { name: "知道了", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.waitForTimeout(350);
    await page.evaluate(() => setActive("financeLedger"));
   await page.getByRole("button", { name: "登记客户预收款", exact: true }).waitFor({ state: "visible" });
   await page.locator("button.link-btn").filter({ hasText: "转客户预收" }).click();
   await page.locator("#modalTitle").waitFor();
   assert.match(await page.locator("#modalTitle").innerText(), /将已记收入更正为客户预收款/);
   await page.locator("#modalBody .smart-select input[type=text]").fill("UI manual buyer");
   await page.getByRole("option").filter({ hasText: "UI manual buyer" }).click();
   await page.locator("#modalBody [data-key=reason]").fill("核对普通收入归属后更正为该客户预收款");
   const bankBeforeReclassification = fixture.readTable("finance_transaction").reduce((total, row) => total + (row.transaction_type === "expense" ? -row.amount : row.amount), 0);
   await page.locator("#modalSave").click(); await page.locator("#appDialogBackdrop:not(.hidden)").waitFor();
   await page.waitForFunction(() => document.body.innerText.includes("银行余额不变"));
   await page.locator("#appDialogOk").click(); await page.locator(".customer-funds-summary").waitFor();
   await page.waitForFunction(() => document.querySelector(".customer-funds-summary")?.textContent.includes("1,500"));
   assert.equal(fixture.readTable("finance_transaction").reduce((total, row) => total + (row.transaction_type === "expense" ? -row.amount : row.amount), 0),
     bankBeforeReclassification, "reclassifying a recorded income must not increase bank cash twice");
   assert.equal(fixture.readTable("finance_transaction").find(row => row.id === manualIncome.transaction.id).status, "reversed");
   await page.getByRole("button", { name: "知道了", exact: true }).click();
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden" });
   assert.match(await page.locator(".customer-funds-summary").innerText(), /1,500/);
  await page.screenshot({ path: path.join(root, "customer-prepayment-reclassified.png") });
   await page.evaluate(() => closeModal()); await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
   await page.getByRole("button", { name: "登记客户预收款", exact: true }).click();
   await page.locator("#modalBody .smart-select input[type=text]").fill("UI manual buyer");
   await page.getByRole("option").filter({ hasText: "UI manual buyer" }).click();
   await page.locator("#modalSave").click();
   await page.locator("#modalBody [data-key=amount]").waitFor();
   await page.locator("#modalBody [data-key=amount]").fill("1000");
   await page.locator("#modalSave").click(); await page.locator("#appDialogBackdrop:not(.hidden)").waitFor();
   await page.locator("#appDialogOk").click(); await page.locator(".customer-funds-summary").waitFor();
   await page.waitForFunction(() => document.querySelector(".customer-funds-summary")?.textContent.includes("2,500"));
   await page.getByRole("button", { name: "知道了", exact: true }).click();
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden" });
  await page.screenshot({ path: path.join(root, "customer-prepayment-direct-entry.png") });
  assert.deepEqual(errors, []);
   console.log("CUSTOMER_FUNDS_UI_PASS (Electron 1440x1000 and 1024x768; prepayment reclassification, independent balances, seven-card collection and order detail)");
})().catch(async error => {
  console.error(error.stack); process.exitCode = 1;
  if (page && fixture) { console.error(await page.locator("body").innerText().catch(() => "")); await page.screenshot({ path: path.join(fixture.root, "funds-ui-failed.png") }).catch(() => {}); }
}).finally(async () => { await app?.close(); if (fixture) console.log(`Evidence: ${fixture.root}`); });
