const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { chromium } = require("../vendor/test-runner/node_modules/playwright");
const { startMobilePreview } = require("./interface-preview");
const { withTimeout, finalizeTestResources, closeTestApplication, stopTestProcessTree } = require("./test-paths");

const shots = process.env.BUSINESS_MANAGER_WORKSPACE_SCREENSHOTS || path.join(os.tmpdir(), "business-manager-interface-qa", "workflows");
const executablePath = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
const sourceFiles = [__filename, path.join(__dirname, "../src/mobile/mobile.js"), path.join(__dirname, "../src/mobile/mobile.css"), path.join(__dirname, "../src/mobile/workspace.css"), path.join(__dirname, "../src/mobile-server.js"), path.join(__dirname, "../src/shared/mobile-order.js"), path.join(__dirname, "../src/store/order-list-summary.js"), path.join(__dirname, "test-paths.js"), path.join(__dirname, "interface-preview.js")];
const sourceDigest = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sourceBefore = Object.fromEntries(sourceFiles.map(file => [file, sourceDigest(file)]));

function saveWorkspaceReceipt() {
  const sourceAfter = Object.fromEntries(sourceFiles.map(file => [file, sourceDigest(file)]));
  assert.deepEqual(sourceAfter, sourceBefore, "Workspace test source changed after capture.");
  fs.writeFileSync(path.join(shots, "workspace-result.json"), JSON.stringify({
    passed: true, sourceBefore, sourceAfter, sourceStable: true,
    qualification: "Complete mobile workspace workflow and required owned teardown completed; disposable preview only."
  }, null, 2));
}

async function stable(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(document.getAnimations().filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map((animation) => animation.finished.catch(() => {})));
  });
}

async function colorsAtTopRight(page) {
  return page.locator(".goods-list .goods-purchase-item").evaluateAll(cards => cards.length > 0 && cards.every(card => {
    const header = card.querySelector(".goods-info");
    const title = header?.querySelector("h2");
    const color = header?.querySelector(".goods-color");
    const size = card.querySelector(".goods-size");
    if (!title || !color?.textContent.trim() || !size || size.querySelector(".goods-color")) return false;
    const bounds = color.getBoundingClientRect();
    const landscape = document.documentElement.dataset.mobileLayout === "landscape";
    return Math.abs(bounds.right - header.getBoundingClientRect().right) <= 1
      && bounds.left >= title.getBoundingClientRect().right - 1
      && (landscape || bounds.bottom <= size.getBoundingClientRect().top + 1);
  }));
}

async function landscapeCatalogColumnsAligned(page) {
  return page.locator(".goods-list").evaluate(root => {
    const headings = [...root.querySelectorAll(".goods-list-heading > span")];
    const row = root.querySelector(".goods-card.goods-row");
    if (headings.length !== 6 || !row) return { aligned:false, headings:headings.length, hasRow:Boolean(row) };
    const cells = [row.querySelector(".goods-info h2"), row.querySelector(".goods-info .goods-color"),
      row.querySelector(".goods-size"), row.querySelector(".goods-pricing"), row.querySelector(".goods-stock"),
      row.querySelector(".goods-picker")];
    const geometry=cells.map((cell,index)=>{
      if (!cell) return {index,missing:true};
      const heading = headings[index].getBoundingClientRect();
      const value = cell.getBoundingClientRect();
      return {index,heading:{left:heading.left,right:heading.right,top:heading.top,bottom:heading.bottom},value:{left:value.left,right:value.right,top:value.top,bottom:value.bottom},aligned:Math.abs(heading.left-value.left)<=2&&Math.abs(heading.right-value.right)<=2};
    });
    return {aligned:geometry.every(item=>item.aligned),width:root.getBoundingClientRect().width,columns:getComputedStyle(row).gridTemplateColumns,headingColumns:getComputedStyle(root.querySelector('.goods-list-heading')).gridTemplateColumns,geometry};
  });
}

async function login(page, url, type, account) {
  await page.goto(url);
  await page.locator("#confirmCompanyEntry, #loginForm").first().waitFor();
  if (await page.locator("#confirmCompanyEntry").isVisible()) await page.locator("#confirmCompanyEntry").click();
  await page.locator(`[data-role="${type}"]`).click();
  await page.locator('[name="account"]').fill(account);
  await page.locator('[name="password"]').fill("123456");
  await page.locator('#loginForm [type="submit"]').click();
  await page.locator('.app-shell').waitFor();
  await stable(page);
}

async function runWorkspaceResources(body, { captureFailure, bodyTimeoutMs = 90000 } = {}) {
  const resources = [];
  const diagnostics = { closeErrors: [], evidenceErrors: [] };
  let error, failed = false, stopping = false;
  const own = async (label, acquire, close, { closeTimeoutMs = 15000 } = {}) => {
    if (stopping) throw Object.assign(new Error("Workspace resource acquisition was cancelled."), { code: "WORKSPACE_STOPPING" });
    const entry = { label, close, closeTimeoutMs, resource: null, closed: false, closing: null };
    entry.acquisition = Promise.resolve().then(acquire).then(resource => {
      if (!resource) throw Object.assign(new Error("Missing workspace resource: " + label), { code: "WORKSPACE_RESOURCE_MISSING" });
      entry.resource = resource;
      if (stopping && !entry.closing) {
        // A timeout does not cancel acquisition. Reap a handle that arrives late.
        closeEntry(entry).catch(closeError => {
          diagnostics.closeErrors.push(closeError);
          console.error("Late workspace resource cleanup failed:", closeError);
        });
      }
      return resource;
    });
    resources.push(entry);
    const resource = await withTimeout(entry.acquisition, 30000);
    if (stopping) {
      await closeEntry(entry);
      throw Object.assign(new Error("Workspace resource arrived after cancellation."), { code: "WORKSPACE_STOPPING" });
    }
    return resource;
  };
  const closeEntry = async entry => {
    if (entry.closed) return;
    if (entry.closing) return entry.closing;
    entry.closing = (async () => {
      let resource;
      try { resource = entry.resource || await withTimeout(entry.acquisition, 30000); }
      catch (acquisitionError) { entry.closing = null; throw acquisitionError; }
      try { await withTimeout(entry.close(resource), entry.closeTimeoutMs); }
      finally { entry.closed = true; }
    })();
    return entry.closing;
  };
  own.release = async resource => {
    const entry = resources.find(entry => entry.resource === resource);
    if (!entry) throw Object.assign(new Error("Workspace resource is not owned."), { code: "WORKSPACE_RESOURCE_UNOWNED" });
    try { await closeEntry(entry); }
    catch (closeError) { diagnostics.closeErrors.push(closeError); throw closeError; }
  };
  try { await withTimeout(Promise.resolve().then(() => body(own)), bodyTimeoutMs); }
  catch (bodyError) { error = bodyError; failed = true; }
  stopping = true;
  await finalizeTestResources({ error, failed, diagnostics, transportErrorDetails: true,
    close: [
      ...(failed && captureFailure ? [() => withTimeout(captureFailure(error), 15000)] : []),
      ...resources.slice().reverse().map(entry => () => closeEntry(entry))
    ]
  });
}

async function openCustomerDetail(page) {
  await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === "landscape"
    && document.querySelector(".content")?.dataset.view === "customers");
  const button = page.locator("[data-customer-detail]").first();
  const customerId = Number(await button.getAttribute("data-customer-id"));
  const customerName = await button.getAttribute("data-customer-detail");
  assert(Number.isSafeInteger(customerId) && customerId > 0, "The customer detail control must identify a customer.");
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === "GET" && url.pathname === "/mobile/customers"
        && Number(url.searchParams.get("customerId")) === customerId
        && url.searchParams.get("page") === "1" && url.searchParams.get("pageSize") === "1";
    }),
    button.click()
  ]);
  assert(response.ok(), "The selected customer's detail request must succeed.");
  const payload = await response.json();
  assert((payload.customers || []).some(customer => Number(customer.id) === customerId),
    "The detail response must contain the selected customer ID.");
  await page.waitForFunction(({ customerId, customerName }) => {
    const selected = document.querySelector('.customer-card.is-selected');
    const heading = document.querySelector('.detail-pane .detail-card h2');
    return selected?.dataset.mobileRow === "customer:" + customerId && heading?.textContent === customerName;
  }, { customerId, customerName });
  const heading = page.locator('.detail-pane .detail-card h2');
  await heading.waitFor({ state: "visible" });
  assert.equal(await heading.innerText(), customerName, "The visible detail must belong to the selected customer.");
}

async function verifyCompanyBrowserIsolation(browser) {
  return runWorkspaceResources(async own => {
  const a = await own("company A preview", () => startMobilePreview(), preview => preview.close());
  const b = await own("company B preview", () => startMobilePreview(), preview => preview.close());
  b.data.configs.find(row => row.code === "company_name").value = "第二示例公司";
  a.data.goodsCategories.push(
    { id: 91001, parentId: 10004, name: "超长商品系列名称".repeat(10), priority: 1 },
    { id: 91002, parentId: 91001, name: "三级规格", priority: 1 },
    { id: 91003, parentId: 91002, name: "最终规格", priority: 1 }
  );
  const context = await own("company isolation context", () => browser.newContext({ viewport: { width: 1180, height: 820 }, reducedMotion: "reduce" }), context => context.close());
  const page = await context.newPage();
    await login(page, a.url, "customer", "示例客户");
    assert.equal(await page.locator(".goods-list").getAttribute("data-view-mode"), "list");
    await page.locator('[data-catalog-view="cards"]').click();
    assert.equal(await page.locator(".goods-list").getAttribute("data-view-mode"), "cards");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === "portrait");
    assert.equal(await page.locator(".goods-list").getAttribute("data-view-mode"), "cards", "Rotating must preserve the selected product view");
    const cardLayout = await page.locator(".goods-list .goods-card.goods-tile").evaluateAll(cards => {
      const rows = [];
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        let row = rows.find(value => Math.abs(value.top - rect.top) <= 1);
        if (!row) rows.push(row = { top: rect.top, heights: [] });
        row.heights.push(rect.height);
      }
      return {
        rows,
        cardCount: cards.length,
        chipHeight: document.querySelector(".color-row .filter-chip")?.getBoundingClientRect().height || 0,
        viewButtonHeight: document.querySelector(".catalog-view-switch button")?.getBoundingClientRect().height || 0
      };
    });
    await page.screenshot({ path: path.join(shots, "catalog-cards-phone-portrait.png") });
    assert(cardLayout.cardCount >= 2, "Phone card mode must render multiple product cards.");
    assert(cardLayout.rows.filter(row => row.heights.length > 1).every(row => Math.max(...row.heights) - Math.min(...row.heights) <= 1), "Products on the same card row must have equal heights.");
    assert(await colorsAtTopRight(page), "In card mode, product color must sit at the top right above its size.");
    assert(cardLayout.chipHeight <= 36 && cardLayout.viewButtonHeight <= 34, "Product color and view filters should use compact controls.");
    await page.locator('[data-catalog-view="list"]').click();
    assert.equal(await page.locator(".goods-list").getAttribute("data-view-mode"), "list");
    assert(await colorsAtTopRight(page), "In list mode, product color must sit at the top right above its size.");
    await page.setViewportSize({ width: 1180, height: 820 });
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === "landscape");
    for (const id of [10001, 10004, 91001, 91002]) await page.locator('[data-rail-category="' + id + '"]').click();
    const flyouts = await page.locator(".category-flyout-column").evaluateAll(nodes => nodes.map(node => ({
      width: node.getBoundingClientRect().width, longName: [...node.querySelectorAll(".category-name-scroll")].some(name => name.scrollWidth > name.clientWidth + 1)
    })));
    assert.equal(flyouts.length, 4, "Deep categories must open successive adjacent columns");
    assert(flyouts.every(node => node.width >= 160 && node.width <= 280), "Flyout widths must remain bounded");
    assert(flyouts.some(node => node.longName), "Long names must scroll inside a bounded column");
    await page.keyboard.press("Escape");
    await page.locator('[data-rail-category="0"]').click();
    const add = page.locator('[data-add]:not(:disabled)').first();
    const goodsId = await add.getAttribute("data-add"); await add.click();
    const count = () => page.locator('[data-qty="' + goodsId + '"]');
    await count().fill("3"); await count().press("Tab");
    const bindingA = await page.evaluate(() => JSON.parse(localStorage.getItem("businessManagerMobileBinding")));
    const storedA = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.includes("MobileCart")));
    await login(page, b.url, "customer", "示例客户");
    const bindingB = await page.evaluate(() => JSON.parse(localStorage.getItem("businessManagerMobileBinding")));
    assert.notEqual(bindingA.receiverId, bindingB.receiverId);
    assert.equal(await page.locator(".catalog-cart .cart-line").count(), 0, "Another company cannot inherit the first company's cart");
    await page.locator('[data-add]:not(:disabled)').first().click();
    await page.goto(a.url); await page.locator(".app-shell").waitFor();
    assert.equal(await count().inputValue(), "3", "Returning to the first company must retain its own cart");

    let writes = 0;
    page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/mobile/orders") writes += 1; });
    a.data.settings.mobileLedgerIdentity = "restored-preview-ledger";
    await page.reload(); await page.locator("#confirmCompanyEntry").waitFor();
    assert((await page.locator(".company-entry .error").innerText()).includes("身份不一致"));
    assert.equal(await page.locator("#loginForm").count(), 0, "Reused IP or restored ledger must block login through the old binding");
    const info = await (await fetch(new URL("public-config", a.url))).json();
    const fresh = a.url + "?" + new URLSearchParams({ receiver: info.receiverId, ledger: info.ledgerIdentity, v: "3" });
    await login(page, fresh, "customer", "示例客户");
    assert.equal(await page.locator(".catalog-cart .cart-line").count(), 0, "Confirming a restored ledger must start with a separate cart");
    const saved = await page.evaluate(() => Object.entries(localStorage));
    for (const [key, value] of storedA) assert(saved.some(([nextKey, nextValue]) => key === nextKey && value === nextValue), "Old-company carts remain available for explicit reconciliation");
    assert.equal(writes, 0, "Changing companies and restoring a ledger must never auto-submit a cart");
  });
}

(async () => {
  fs.mkdirSync(shots, { recursive: true });
  let page;
  await runWorkspaceResources(async own => {
    const fixture = await own("mobile preview", () => startMobilePreview(), preview => preview.close());
    fixture.data.orders.slice(0, 2).forEach(order => order.paymentRecords.forEach(record => { record.customerCommissionRate = 0.05; }));
    const zeroCommissionOrder = fixture.data.orders[2];
    zeroCommissionOrder.paymentRecords = [{ time: zeroCommissionOrder.date, amount: 0, cashAmount: 0, commissionDeduction: 0, customerCommissionRate: 0, source: "零金额收款" }];
    const adaptivePreviewOrder = fixture.data.orders[5];
    const previewUnitPrice = Number(adaptivePreviewOrder.items[0].unitPrice || 0);
    adaptivePreviewOrder.items = ["NATURE", "Purple", "1B"].map((color, index) => ({
      ...adaptivePreviewOrder.items[0], itemName: "STW Natural Wave", size: String(10 + index * 2), color,
      quantity: 1, amount: previewUnitPrice
    }));
    adaptivePreviewOrder.quantity = adaptivePreviewOrder.items.length;
    adaptivePreviewOrder.orderAmount = previewUnitPrice * adaptivePreviewOrder.quantity;
    adaptivePreviewOrder.payableAmount = adaptivePreviewOrder.orderAmount;
    adaptivePreviewOrder.arrearsAmount = adaptivePreviewOrder.payableAmount;
    const browserServer = await own("browser server", () => chromium.launchServer({ headless: true, executablePath, host: "127.0.0.1", timeout: 30000 }), async server => {
      try { await closeTestApplication(server); }
      catch (closeError) {
        const fallbackErrors = [];
        try { await withTimeout(server.kill(), 15000); }
        catch (killError) {
          fallbackErrors.push(killError);
          try { await stopTestProcessTree(server.process()); }
          catch (stopError) { fallbackErrors.push(stopError); }
        }
        if (fallbackErrors.length) {
          throw new AggregateError([closeError, ...fallbackErrors], "Browser close and forced cleanup failed.", { cause: closeError });
        }
        throw closeError;
      }
    }, { closeTimeoutMs: 50000 });
    const browser = await own("browser connection", () => chromium.connect(browserServer.wsEndpoint(), { timeout: 30000 }), browser => browser.close());
    const context = await own("customer context", () => browser.newContext({ viewport:{width:1180,height:820}, reducedMotion:"reduce" }), context => context.close());
    page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const queries = [];
    page.on("request", (request) => { if (request.url().includes("/mobile/catalog/goods?")) queries.push(new URL(request.url())); });
    await login(page,fixture.url,"customer","示例客户");
    await page.locator('.bottom-nav [data-view="me"]').click();
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    const customerProfileLayout=await page.evaluate(()=>{
      const company=document.querySelector('.me-company-context');
      const hero=document.querySelector('.me-hero');
      const companyRect=company?.getBoundingClientRect();
      const heroRect=hero?.getBoundingClientRect();
      return {embedded:Boolean(company&&hero?.contains(company)),companyTop:companyRect?.top,companyBottom:companyRect?.bottom,
        heroTop:heroRect?.top,heroBottom:heroRect?.bottom,detachedCompany:document.querySelector('.content[data-view="me"] > .mobile-company-context')};
    });
    assert(customerProfileLayout.embedded,'Company name and connection code must be inside the blue profile hero.');
    assert(customerProfileLayout.companyTop>=customerProfileLayout.heroTop&&customerProfileLayout.companyBottom<=customerProfileLayout.heroBottom,'Embedded company details must remain within the profile hero.');
    assert.equal(customerProfileLayout.detachedCompany,null,'The Me page must not retain a separate company strip.');
    await page.screenshot({path:path.join(shots,'me-customer-phone-portrait.png')});
    await page.setViewportSize({width:1180,height:820});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await page.locator('.bottom-nav [data-view="catalog"]').click();
    assert(await page.locator('.catalog-category-rail').isVisible());
    assert(await page.locator('.catalog-cart').isVisible());
    const tabletCatalogHeading = page.locator('.goods-list-heading');
    assert(await tabletCatalogHeading.isVisible(), 'Landscape list mode should show a shared product column heading.');
    assert.deepEqual((await tabletCatalogHeading.locator('span').allTextContents()).map(text => text.trim()), ['商品', '颜色', '尺寸', '价格', '库存', '操作']);
    const tabletColumns=await landscapeCatalogColumnsAligned(page);
    assert(tabletColumns.aligned, `Landscape product values must align with their six columns: ${JSON.stringify(tabletColumns)}`);
    const add = page.locator('[data-add]:not(:disabled)').first();
    const goodsId = await add.getAttribute('data-add');
    await add.click();
    await stable(page);
    const initialStock=page.locator(`[data-mobile-row="goods:${goodsId}"] .goods-stock`);
    assert(await initialStock.evaluate(node=>node.classList.contains('stock-low')),'Stock at or below the warning level must be marked low.');
    assert.equal(await initialStock.evaluate(node=>getComputedStyle(node).color),'rgb(180, 35, 24)');
    const healthyStock=page.locator('.goods-stock.stock-ok').first();
    assert.equal(await healthyStock.evaluate(node=>getComputedStyle(node).color),'rgb(21, 128, 61)','Above-warning stock must be green.');
    const assertFeedbackPlacement=async label=>{
      const geometry=await page.locator(`[data-mobile-row="goods:${goodsId}"]`).evaluate(row=>{
        const stock=row.querySelector('.goods-stock'), value=stock.querySelector('span:not(.goods-add-feedback)'), feedback=stock.querySelector('.goods-add-feedback'), picker=row.querySelector('.goods-picker');
        const rect=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};};
        return {value:rect(value),feedback:rect(feedback),picker:rect(picker),feedbackText:feedback?.textContent};
      });
      assert(geometry.feedbackText,'Adding an item should show a local confirmation beside its stock count.');
      assert(geometry.feedback.left>=geometry.value.right-1,`${label}: feedback must be after the stock value.`);
      assert(geometry.feedback.right<=geometry.picker.left+1,`${label}: feedback must not cover the quantity/add control.`);
    };
    await assertFeedbackPlacement('wide landscape');
    await page.screenshot({path:path.join(shots,'catalog-add-feedback-wide-landscape.png')});
    await page.setViewportSize({width:844,height:390});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await stable(page);
    const compactHeading = page.locator('.goods-list-heading');
    assert(await compactHeading.isVisible(), 'Compact landscape list mode should keep its column guide visible.');
    const compactColumns=await landscapeCatalogColumnsAligned(page);
    assert(compactColumns.aligned, `Compact landscape product values must stay aligned with their six column headings: ${JSON.stringify(compactColumns)}`);
    const compactHeadingGeometry = await compactHeading.evaluate(node => {
      const cells = [...node.children].map(cell => ({text:cell.textContent.trim(), ...cell.getBoundingClientRect().toJSON()}));
      return {bounds:node.getBoundingClientRect().toJSON(), cells};
    });
    assert(compactHeadingGeometry.cells.every(cell => cell.left >= compactHeadingGeometry.bounds.left - 1 && cell.right <= compactHeadingGeometry.bounds.right + 1), 'Compact column labels must stay inside the product list.');
    assert(compactHeadingGeometry.cells.every(cell => Math.abs(cell.top - compactHeadingGeometry.cells[0].top) <= 1), 'Compact landscape column labels should share one aligned header row.');
    await page.setViewportSize({width:568,height:320});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await stable(page);
    const narrowLandscapeColumns=await landscapeCatalogColumnsAligned(page);
    assert(narrowLandscapeColumns.aligned, `Narrow 568px landscape product values must align with all six headings: ${JSON.stringify(narrowLandscapeColumns)}`);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth<=1),'Six-column product rows must fit the narrow landscape viewport.');
    await page.locator(`[data-mobile-row="goods:${goodsId}"] [data-add="${goodsId}"]`).click();
    await stable(page);
    await assertFeedbackPlacement('phone landscape');
    await page.screenshot({path:path.join(shots,'catalog-add-feedback-phone-landscape.png')});
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    await page.locator(`[data-mobile-row="goods:${goodsId}"] [data-add="${goodsId}"]`).click();
    await stable(page);
    await assertFeedbackPlacement('phone portrait');
    const toolbarLayout=await page.evaluate(()=>{
      const category=document.querySelector('.catalog-controls .catalog-breadcrumb').getBoundingClientRect();
      const search=document.querySelector('.catalog-controls .search-box').getBoundingClientRect();
      return {categoryRight:category.right,searchLeft:search.left,searchRight:search.right,viewportWidth:innerWidth};
    });
    assert(toolbarLayout.searchLeft>=toolbarLayout.categoryRight-1,'Catalog search should sit to the right of All Categories.');
    assert(toolbarLayout.searchRight<=toolbarLayout.viewportWidth+1,'Catalog search must stay inside the portrait viewport.');
    await page.screenshot({path:path.join(shots,'catalog-add-feedback-phone-portrait.png')});
    await page.setViewportSize({width:1180,height:820});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await stable(page);
    const extraGoods=await page.locator('.goods-list [data-add]:not(:disabled)').evaluateAll((nodes,first)=>nodes.map(node=>node.dataset.add).filter(id=>id!==first).slice(0,5),goodsId);
    for(const id of extraGoods)await page.locator('.goods-list [data-add="'+id+'"]').click();
    const quantity = () => page.locator(`[data-qty="${goodsId}"]`);
    await quantity().fill("3");
    await page.setViewportSize({width:390,height:844});
    await page.locator('.bottom-nav [data-view="cart"]').click();
    assert.equal(await quantity().inputValue(),"3","Rotation must preserve the quantity draft.");
    await page.screenshot({path:path.join(shots,"cart-phone-portrait.png")});
    await quantity().press("Tab");
    await page.setViewportSize({width:844,height:390});
    await stable(page);
    for(const viewport of [{width:844,height:390},{width:1180,height:820},{width:1920,height:1080}]){
      await page.setViewportSize(viewport);await stable(page);
      const cartLayout=await page.evaluate(()=>{
        const box=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,right:r.right,bottom:r.bottom};};
        return {summary:box('.workspace-head .cart-heading-summary'),heading:box('.workspace-head h1'),list:box('.cart-lines'),rows:[...document.querySelectorAll('.cart-line')].map(node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,bottom:r.bottom};}),overflow:document.documentElement.scrollWidth-innerWidth};
      });
      assert(cartLayout.summary.bottom<=cartLayout.list.y+1,'Checkout summary belongs in the heading, above all product rows');
      assert(cartLayout.summary.x>=cartLayout.heading.x+cartLayout.heading.width-1,'Checkout must use the blank space to the right of the title');
      assert(cartLayout.summary.right<=viewport.width+1 && cartLayout.overflow<=1);
      for(let index=0;index<cartLayout.rows.length;index++){
        assert(cartLayout.rows[index].width>=cartLayout.list.width-24,'Each cart item must use the full list width');
        if(index)assert(cartLayout.rows[index].y>=cartLayout.rows[index-1].bottom-1,'Cart items must appear one per row');
      }
      assert.equal(await page.locator('#submitOrder').count(),1,'Heading checkout must not duplicate the submission control');
      await page.screenshot({path:path.join(shots,'cart-landscape-'+viewport.width+'.png')});
    }
    await page.setViewportSize({width:844,height:390});await stable(page);
    await page.locator('.bottom-nav [data-view="catalog"]').click();
    assert(!(await page.locator('.catalog-cart').isVisible()));
    await page.locator('[data-open-chosen]').click();
    await page.locator('.catalog-cart[role="dialog"]').waitFor();
    assert.equal(await quantity().inputValue(),"3");
    await page.keyboard.press("Escape");
    await page.locator('.catalog-cart').waitFor({state:"hidden"});
    await page.setViewportSize({width:1180,height:820});
    await page.locator('[data-rail-category="10001"]').click();
    await page.locator('[data-rail-category="10004"]').waitFor();
    await page.locator('[data-rail-category="10004"]').click();
    await page.locator('#catalogSearch').fill("Purple");
    await page.waitForResponse((response)=>response.url().includes('/mobile/catalog/goods?') && new URL(response.url()).searchParams.get('search') === 'Purple');
    await page.locator('[data-color-chip="Purple"]').click();
    await page.locator('[data-rail-category="10002"]').click();
    await page.waitForFunction(()=>document.querySelector('.category-rail-row.selected [data-rail-category]')?.dataset.railCategory === '10002');
    assert.equal(await page.locator('#catalogSearch').inputValue(),"Purple","Selecting a category must preserve search.");
    assert(await page.locator('[data-color-chip="Purple"]').evaluate((node)=>node.classList.contains('active')),"Selecting a category must preserve color.");
    assert(queries.some((url)=>url.searchParams.get('categoryIds')?.includes('10005')),"Category descendants must be filtered by the paged API.");
    assert.equal(await quantity().inputValue(),"3","A cart item from another category must remain available.");
    assert.equal(await page.locator('.catalog-cart .cart-line.is-unavailable').count(),0);
    await page.locator('[data-rail-category="0"]').click();
    await Promise.all([
      page.waitForResponse(response=>response.url().includes('/mobile/catalog/goods?') && !new URL(response.url()).searchParams.get('search')),
      page.locator('#catalogSearch').fill('')
    ]);
    assert.equal(await page.locator('#categoryFlyouts').count(), 0, 'All categories must close the flyout instead of opening root categories over the products.');
    await Promise.all([
      page.waitForResponse(response => response.url().includes('/mobile/catalog/goods?') && !new URL(response.url()).searchParams.get('color')),
      page.locator('[data-color-chip=""]').click()
    ]);
    await page.waitForFunction(()=>document.querySelector('[data-color-chip=""]')?.classList.contains('active'));
    assert(await page.locator('[data-color-chip=""]').evaluate(node=>node.classList.contains('active')));
    await stable(page);
    await page.locator('#catalogResults').evaluate(node=>{node.scrollTop=420;});
    const visibleGoods=await page.locator('#catalogResults').evaluate(node=>{
      const top=node.getBoundingClientRect().top+(node.querySelector('.color-row')?.getBoundingClientRect().height||0);
      return [...node.querySelectorAll('[data-mobile-row]')].find(row=>row.getBoundingClientRect().bottom>top)?.dataset.mobileRow;
    });
    assert(visibleGoods, 'The rotation fixture must contain a visible product before resizing.');
    await page.setViewportSize({width:390,height:844});
    // Viewport emulation can finish before the app's resize event restores its scroll anchor.
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    assert(await page.locator('[data-mobile-row="'+visibleGoods+'"]').evaluate(node=>node.getBoundingClientRect().bottom>0 && node.getBoundingClientRect().top<innerHeight),'Rotation must keep the viewed product in the viewport.');
    await page.setViewportSize({width:1180,height:820});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await stable(page);
    await page.screenshot({path:path.join(shots,"catalog-tablet-landscape.png")});

    await page.locator('.bottom-nav [data-view="orders"]').click();
    await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view==='orders');
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    const paymentStyles=await page.locator('.order-card').evaluateAll(cards=>cards.map(card=>{
      const preview=card.querySelector('.order-goods-preview');
      const previewText=preview?.querySelector('dd')?.textContent||'';
      const previewBody=preview?.querySelector('dd');
      const amountFields=[...card.querySelectorAll('.order-fields > div:not(.order-goods-preview)')];
      return ({
      state:card.dataset.paymentState,
      color:getComputedStyle(card.querySelector('.order-strip')).backgroundColor,
      card:card.getBoundingClientRect().toJSON(),
      arrears:card.querySelector('.order-arrears-cell').getBoundingClientRect().toJSON(),
      lastAmountBottom:Math.max(0,...amountFields.map(node=>node.getBoundingClientRect().bottom)),
      preview:preview?.getBoundingClientRect().toJSON(),
      previewInsideFields:preview?.parentElement?.classList.contains('order-fields')||false,
      previewText,
      previewItems:[...preview?.querySelectorAll('.order-preview-item')||[]].map(item=>({text:item.textContent,top:item.getBoundingClientRect().top})),
      previewScrollWidth:previewBody?.scrollWidth||0,
      previewClientWidth:previewBody?.clientWidth||0,
      previewScrollHeight:previewBody?.scrollHeight||0,
      previewClientHeight:previewBody?.clientHeight||0,
      actions:card.querySelector('.order-actions')?.getBoundingClientRect().toJSON()
    });
    }));
    for(const state of ['settled','partial','unpaid','pending'])assert(paymentStyles.some(row=>row.state===state),`Fixture must exercise the ${state} order color.`);
    const expectedColors={settled:'rgb(220, 252, 231)',partial:'rgb(254, 243, 199)',unpaid:'rgb(254, 226, 226)',pending:'rgb(219, 234, 254)'};
    for(const [state,color] of Object.entries(expectedColors))assert(paymentStyles.some(row=>row.state===state&&row.color===color),`${state} order header should use its semantic payment color.`);
    for(const row of paymentStyles.filter(row=>row.previewText)){
      assert(row.previewInsideFields,'Product preview belongs in the amount details section.');
      assert(row.preview.y>=row.lastAmountBottom-1,'Product preview should follow order amounts and arrears.');
      assert(row.actions&&row.preview.bottom<=row.actions.y+1,'Product preview should appear above repeat/delete actions.');
      assert(row.preview.right<=row.card.right+1,'Product preview must stay inside its order card.');
      assert(row.previewScrollWidth<=row.previewClientWidth+1&&row.previewScrollHeight<=row.previewClientHeight+1,'Full product names and attributes must wrap without clipping.');
    }
    assert(paymentStyles.some(row=>row.previewText.includes('超长商品名称预览边界测试'.repeat(5))),'Long product names should remain complete in the order preview.');
    assert(paymentStyles.some(row=>row.previewItems.length===3&&row.previewText.includes('；')),'Each visible product should be separated by a semicolon.');
    assert(paymentStyles.filter(row=>row.previewText).every(row=>!/[尺寸颜色]|Size|Color/.test(row.previewText)),'Order preview should show attribute values without size/color labels.');
    assert(paymentStyles.filter(row=>row.previewText).some(row=>row.previewText.includes('12')&&row.previewText.includes('Purple')),'Order preview should include the size number and color value.');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth<=1),'Portrait orders must not overflow the viewport.');
    const adaptivePreviewSelector=`.order-card[data-mobile-row="order:${adaptivePreviewOrder.orderNo}"] .order-preview-item`;
    const widePreviewRows=await page.locator(adaptivePreviewSelector).evaluateAll(items=>new Set(items.map(item=>Math.round(item.getBoundingClientRect().top))).size);
    assert(widePreviewRows<3,'Products that fit should share a line on a phone-width portrait screen.');
    await page.setViewportSize({width:320,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    const narrowPreviewRows=await page.locator(adaptivePreviewSelector).evaluateAll(items=>new Set(items.map(item=>Math.round(item.getBoundingClientRect().top))).size);
    assert(narrowPreviewRows>widePreviewRows,'Product previews should wrap onto additional lines as available width decreases.');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth<=1),'Narrow portrait previews must not cause horizontal overflow.');
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    await page.screenshot({path:path.join(shots,'orders-phone-portrait.png')});
    await page.setViewportSize({width:844,height:390});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await stable(page);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth<=1),'Landscape orders must not overflow the viewport.');
    assert.equal(await page.locator('.list-detail-workspace.no-detail .detail-pane').count(),1);
    assert(!(await page.locator('.list-detail-workspace.no-detail .detail-pane').isVisible()),'Narrow landscape should give the order list the screen until a detail is selected.');
    const landscapeOrderPreview=await page.locator('.list-pane .order-card').first().evaluate(card=>{
      const pane=card.closest('.list-pane'),preview=card.querySelector('.order-goods-preview'),payable=card.querySelector('.order-payable-cell');
      const previewRect=preview?.getBoundingClientRect(),paneRect=pane?.getBoundingClientRect(),payableRect=payable?.getBoundingClientRect();
      return {text:preview?.textContent||'',top:previewRect?.top,bottom:previewRect?.bottom,paneTop:paneRect?.top,paneBottom:paneRect?.bottom,payableTop:payableRect?.top};
    });
    assert(landscapeOrderPreview.text && landscapeOrderPreview.top>=landscapeOrderPreview.paneTop-1
      && landscapeOrderPreview.bottom<=landscapeOrderPreview.paneBottom+1,'Landscape order cards must show their item preview in the visible list area.');
    assert(landscapeOrderPreview.bottom<=landscapeOrderPreview.payableTop+1,'Landscape item preview should appear before the payment fields.');
    await page.screenshot({path:path.join(shots,'orders-phone-landscape.png')});
    await page.setViewportSize({width:1180,height:820});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
    await stable(page);
    await page.locator('[data-detail]').first().click();
    const orderNo=await page.locator('.detail-pane .detail-card h2').innerText();
    assert(await page.locator('.list-pane #orderResults').isVisible());
    await page.screenshot({path:path.join(shots,"orders-tablet-landscape.png")});
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.locator('.order-detail .detail-card h2').innerText(),orderNo);
    await page.setViewportSize({width:1024,height:768});
    assert.equal(await page.locator('.detail-pane .detail-card h2').innerText(),orderNo);
    await page.locator('.bottom-nav [data-view="commission"]').click();
    await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view === 'commission');
    assert.equal(await page.locator('.app-shell[data-active-view="commission"] .workspace-title h1').evaluate(node=>getComputedStyle(node).display),'none','Commission page title should not consume vertical space.');
    assert(await page.locator('[data-commission-row]').count() > 0,"Fixture commission entries must be exercised.");
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    const portraitCommissionCounts=await page.locator('.commission-record-counts').innerText();
    assert(portraitCommissionCounts.includes('有效佣金 2 笔')&&portraitCommissionCounts.includes('无佣金 1 笔'),'Portrait commission view should show full-period effective and zero-commission record counts.');
    assert(!(await page.locator('.mobile-window-navigation').innerText().catch(()=>'' )).includes('第'),'Commission view should not waste a row on the page range.');
    await page.screenshot({path:path.join(shots,'commission-phone-portrait.png')});
    {
      for(const viewport of [{width:844,height:390},{width:1180,height:820},{width:1920,height:1080}]){
        await page.setViewportSize(viewport);await stable(page);
        const commissionCounts=await page.locator('.commission-record-counts').innerText();
        assert(commissionCounts.includes('有效佣金 2 笔')&&commissionCounts.includes('无佣金 1 笔'),'Landscape commission view should preserve both record counts.');
        const summary=await page.locator('.commission-overview').boundingBox(),records=await page.locator('.commission-records').boundingBox();
        assert(summary.y+summary.height<=records.y+1,'Landscape commission summaries must sit above the ledger');
        assert.equal(await page.locator('.commission-inspector').count(),0,'No empty inspector should consume width before selecting an entry');
        await page.screenshot({path:path.join(shots,'commission-overview-'+viewport.width+'.png')});
      }
      await page.locator('[data-commission-row]').first().click();
      assert(await page.locator('.commission-inspector').isVisible());
      await page.screenshot({path:path.join(shots,"commission-tablet-landscape.png")});
      await page.locator('[data-commission-close]').click();
      assert(await page.locator('.commission-records').isVisible());
    }
    await page.locator('#commissionMonth').click();
    await page.setViewportSize({width:844,height:390});
    assert(await page.locator('.date-picker-sheet').isVisible());
    await page.locator('#cancelDatePicker').click();

    const before=fixture.data.orders.length;
    await page.locator('.bottom-nav [data-view="cart"]').click();
    await page.locator('#submitOrder').click();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view === 'orders');
    assert.equal(fixture.data.orders.length,before+1,"The shared checkout must submit exactly one order.");
    assert.equal(fixture.data.orders.at(-1).paidAmount,0,"Submitting a mobile order must not collect money.");
    assert.equal(fixture.data.orders.at(-1).paymentRecords?.length || 0,0);
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    await stable(page);
    const submissionNotice=await page.locator('.content>.notice').evaluate(node=>{
      const rect=node.getBoundingClientRect();
      return {left:rect.left,right:rect.right,width:rect.width,center:(rect.left+rect.right)/2,viewport:innerWidth,text:node.textContent};
    });
    assert(submissionNotice.text.includes('订单提交成功'),'Successful checkout should show its success notice on the orders page.');
    assert(submissionNotice.left>=0&&submissionNotice.right<=390&&Math.abs(submissionNotice.center-submissionNotice.viewport/2)<=1,'Portrait success notice must be fully visible and horizontally centered.');
    await page.screenshot({path:path.join(shots,'order-submitted-phone-portrait.png')});
    await page.locator('.bottom-nav [data-view="me"]').click();
    await page.getByRole('button',{name:'English',exact:true}).click();
    assert.equal(await page.locator('html').getAttribute('lang'),'en');
    for(const viewport of [{width:390,height:844},{width:844,height:390},{width:1180,height:820}]) {
      await page.setViewportSize(viewport);
      for(const view of ['catalog','cart','orders','commission','me']) {
        await page.locator(`.bottom-nav [data-view="${view}"]`).click();
        await page.waitForFunction(target=>document.querySelector('.content')?.dataset.view===target,view);
        await stable(page);
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
        assert(overflow<=1,`English ${view} must fit ${viewport.width}x${viewport.height}`);
        if(view==='catalog'&&viewport.width===844) await page.screenshot({path:path.join(shots,'catalog-phone-landscape-en.png')});
      }
    }
    assert.deepEqual(errors,[]);
    await own.release(context);

    for (const [type, account] of [["salesRep","示例业务员"],["user","preview-reader"]]) {
      const actorContext=await own(type + " context", () => browser.newContext({viewport:{width:390,height:844},reducedMotion:"reduce"}), context => context.close());
      page=await actorContext.newPage();
      await login(page,fixture.url,type,account);
      if(type==='salesRep') await page.screenshot({path:path.join(shots,"catalog-phone-portrait.png")});
      assert(await page.locator('.bottom-nav button:visible').count() <=6,"Portrait navigation must keep at most six thumb-sized entries.");
      assert(await page.locator('.bottom-nav [data-view="customers"]').isVisible(), 'Customer management must be directly reachable in portrait navigation.');
      await page.locator('.bottom-nav [data-view="me"]').click();
      await stable(page);
      const profileGeometry=await page.evaluate(()=>{
        const company=document.querySelector('.me-company-context');
        const hero=document.querySelector('.me-hero');
        const companyRect=company?.getBoundingClientRect();
        const heroRect=hero?.getBoundingClientRect();
        return {embedded:Boolean(company&&hero?.contains(company)),companyTop:companyRect?.top,companyBottom:companyRect?.bottom,
          heroTop:heroRect?.top,heroBottom:heroRect?.bottom,detachedCompany:document.querySelector('.content[data-view="me"] > .mobile-company-context')};
      });
      assert(profileGeometry.embedded,'Company name and connection code must be inside the blue profile hero.');
      assert(profileGeometry.companyTop>=profileGeometry.heroTop&&profileGeometry.companyBottom<=profileGeometry.heroBottom,'Embedded company details must remain inside the profile hero.');
      assert.equal(profileGeometry.detachedCompany,null,'The Me page must not retain a separate company strip.');
      await page.screenshot({path:path.join(shots,`me-${type}-phone-portrait.png`)});
      if(type==='salesRep'){
        await page.setViewportSize({width:844,height:390});
        await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
        await stable(page);
        const phoneLandscapeProfile=await page.evaluate(()=>{
          const profile=document.querySelector('.me-profile').getBoundingClientRect(),tools=document.querySelector('.me-tools').getBoundingClientRect();
          const hero=document.querySelector('.me-hero').getBoundingClientRect(),card=document.querySelector('.me-card').getBoundingClientRect();
          const rows=[...document.querySelectorAll('.me-profile .me-row')].map(row=>{
            const label=row.querySelector('span'),value=row.querySelector('strong');
            if(!value)return null;
            const labelRect=label.getBoundingClientRect(),valueRect=value.getBoundingClientRect(),rowRect=row.getBoundingClientRect();
            return {labelRight:labelRect.right,valueLeft:valueRect.left,valueRight:valueRect.right,rowRight:rowRect.right};
          }).filter(Boolean);
          return {profileRight:profile.right,toolsLeft:tools.left,heroBottom:hero.bottom,cardTop:card.top,profileHeight:profile.height,viewportHeight:innerHeight,overflow:document.documentElement.scrollWidth-innerWidth,rows};
        });
        assert(phoneLandscapeProfile.profileRight<=phoneLandscapeProfile.toolsLeft+1,'Phone landscape profile and shortcuts should remain in separate columns.');
        assert(phoneLandscapeProfile.heroBottom<=phoneLandscapeProfile.cardTop+1,'Phone landscape profile should use a compact header above readable details.');
        assert(phoneLandscapeProfile.profileHeight<=phoneLandscapeProfile.viewportHeight*.85,'Phone landscape profile should remain compact instead of stretching vertically.');
        assert(phoneLandscapeProfile.overflow<=1,'Phone landscape profile must not overflow the viewport.');
        assert(phoneLandscapeProfile.rows.every(row=>row.valueLeft>=row.labelRight-1&&row.valueRight<=row.rowRight+1),'Phone landscape profile values must remain on one clipped line without colliding with labels.');
        await page.screenshot({path:path.join(shots,'me-salesRep-phone-landscape.png')});
        await page.setViewportSize({width:1180,height:820});
        await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
        await stable(page);
        const profileColumns=await page.evaluate(()=>{
          const profile=document.querySelector('.me-profile').getBoundingClientRect(),tools=document.querySelector('.me-tools').getBoundingClientRect();
          const hero=document.querySelector('.me-hero').getBoundingClientRect(),card=document.querySelector('.me-card').getBoundingClientRect();
          return {profileRight:profile.right,toolsLeft:tools.left,heroRight:hero.right,cardLeft:card.left,profileHeight:profile.height,viewportHeight:innerHeight};
        });
        assert(profileColumns.profileRight<=profileColumns.toolsLeft+1,'Landscape profile and shortcuts should form separate columns.');
        assert(profileColumns.heroRight<=profileColumns.cardLeft+1,'Landscape profile details should sit beside the identity panel.');
        assert(profileColumns.profileHeight<=profileColumns.viewportHeight*.65,'Landscape profile should size to its content instead of stretching vertically.');
        await page.screenshot({path:path.join(shots,'me-salesRep-wide-landscape.png')});
        await page.setViewportSize({width:1920,height:1080});
        await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'landscape');
        await stable(page);
        const desktopProfile=await page.evaluate(()=>{
          const profile=document.querySelector('.me-profile').getBoundingClientRect(),tools=document.querySelector('.me-tools').getBoundingClientRect();
          const hero=document.querySelector('.me-hero').getBoundingClientRect(),card=document.querySelector('.me-card').getBoundingClientRect();
          return {profileRight:profile.right,toolsLeft:tools.left,heroRight:hero.right,cardLeft:card.left,profileHeight:profile.height,viewportHeight:innerHeight,overflow:document.documentElement.scrollWidth-innerWidth};
        });
        assert(desktopProfile.profileRight<=desktopProfile.toolsLeft+1,'Desktop landscape profile and shortcuts should remain in separate columns.');
        assert(desktopProfile.heroRight<=desktopProfile.cardLeft+1,'Desktop landscape identity and profile details should remain beside each other.');
        assert(desktopProfile.profileHeight<=desktopProfile.viewportHeight*.65,'Desktop landscape profile should size to content instead of stretching.');
        assert(desktopProfile.overflow<=1,'Desktop landscape profile must not overflow the viewport.');
        await page.screenshot({path:path.join(shots,'me-salesRep-desktop-landscape.png')});
        await page.setViewportSize({width:390,height:844});
        await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
        await stable(page);
      }
      await page.locator('[data-workspace-view="customers"]').click();
      await stable(page);
      assert.equal(await page.locator('.app-shell[data-active-view="customers"] .workspace-title h1').evaluate(node=>getComputedStyle(node).display),'none','Customer page title should not consume vertical space.');
      if(type==='salesRep') await page.screenshot({path:path.join(shots,'customers-phone-portrait.png')});
      assert(!(await page.locator('.customer-list').innerText()).includes("其它范围客户"),"Trusted actor scope must remain enforced.");
      await page.setViewportSize({width:1180,height:820});
      await openCustomerDetail(page);
      if (type === 'user') {
        assert.equal(await page.locator('.bottom-nav [data-view="cart"]').count(),0);
        assert.equal(await page.locator('.bottom-nav [data-view="commission"]').count(),0);
        assert.equal(await page.locator('#orderForCustomer').count(),0);
      }
      await page.screenshot({path:path.join(shots,`customers-${type}-landscape.png`)});
      await own.release(actorContext);
    }
    await verifyCompanyBrowserIsolation(browser);
  }, { captureFailure: async () => {
    if (page && !page.isClosed()) await page.screenshot({ path: path.join(shots, "failure.png") });
  } });
  saveWorkspaceReceipt();
  console.log("MOBILE_WORKSPACE_TEST_PASS " + shots);
})().catch((error)=>{console.error(error);process.exitCode=1;});
