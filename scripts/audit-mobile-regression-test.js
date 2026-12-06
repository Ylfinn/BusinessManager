const assert=require("assert/strict");
const fs=require("fs");
const path=require("path");
const os=require("os");
const {chromium}=require("../vendor/test-runner/node_modules/playwright");
const {startMobilePreview}=require("./interface-preview");
const {withTimeout}=require("./test-paths");
const shots=path.join(os.tmpdir(),"business-manager-full-fix-validation","mobile");
const executablePath=["C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
async function login(page,url,account="示例客户") {
  if(url)await page.goto(url);
  await page.locator("#confirmCompanyEntry, #loginForm").first().waitFor();
  if (await page.locator("#confirmCompanyEntry").isVisible()) await page.locator("#confirmCompanyEntry").click();
  await page.locator('[data-role="customer"]').click();
  await page.locator('[name="account"]').fill(account);
  await page.locator('[name="password"]').fill("123456");
  await page.locator('#loginForm [type="submit"]').click();
  await page.locator('.app-shell').waitFor();
  if(await page.locator('#confirmOk').isVisible())await page.locator('#confirmOk').click();
  await page.locator('[data-add]').first().waitFor();
}
(async()=>{
  fs.mkdirSync(shots,{recursive:true});
  const fixture=await startMobilePreview();
  let browser;
  const errors=[];
  const newPage=async(viewport={width:390,height:844})=>{
    const context=await browser.newContext({viewport,reducedMotion:"reduce"});
    const page=await context.newPage();page.setDefaultTimeout(15000);page.on("pageerror",error=>errors.push(error.message));
    return {context,page};
  };
  try {
    browser=await chromium.launch({headless:true,executablePath});
    {
      const {context,page}=await newPage();
      try {
        await login(page,fixture.url);
        await page.locator('#openCategorySearch').click();
        await page.locator('[data-category-select="10002"]').click();
        await page.locator('[data-category-select="10005"]').click();
        await Promise.all([page.waitForResponse(response=>response.url().includes('/mobile/catalog/goods?') && new URL(response.url()).searchParams.get('categoryIds')==='10005'),page.locator('#confirmCategorySheet').click()]);
        await page.locator('.sheet-backdrop').waitFor({state:"hidden"});
        await page.waitForFunction(()=>[...document.querySelectorAll('#catalogResults [data-add]')].length>0 && [...document.querySelectorAll('#catalogResults [data-add]')].every(node=>Number(node.dataset.add)>=11070 && Number(node.dataset.add)<11100));
        await page.screenshot({path:path.join(shots,"category-filter-confirmed.png")});
      } finally {await context.close();}
    }
    {
      const oldItems=fixture.data.orders[0].items;
      const product=fixture.data.goods.find(row=>row.id===11100);
      fixture.data.orders[0].items=[{goodsId:product.id,itemName:product.name,size:product.size,color:product.color,quantity:2,unitPrice:product.price,amount:product.price*2}];
      const {context,page}=await newPage({width:1180,height:820});
      try {
        await login(page,fixture.url);
        await page.locator('.bottom-nav [data-view="orders"]').click();
        const no=fixture.data.orders[0].orderNo;
        await page.locator(`[data-detail="${no}"]`).click();
        await page.locator(`[data-buy-again="${no}"]`).click();
        await page.locator('#confirmOk').click();
        await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view==='cart');
        assert.equal(await page.locator('[data-qty="11100"]').inputValue(),"2");
        assert.equal(await page.locator('.cart-line.is-unavailable').count(),0);
        await page.screenshot({path:path.join(shots,"repurchase-current-goods.png")});
      } finally {fixture.data.orders[0].items=oldItems;await context.close();}
    }
    {
      const {context,page}=await newPage();
      try {
        await login(page,fixture.url);
        const id=Number(await page.locator('[data-add]:not(:disabled)').first().getAttribute('data-add'));
        await page.locator(`[data-add="${id}"]`).first().click();
        await page.locator('.bottom-nav [data-view="cart"]').click();
        const beforeCount=fixture.data.orders.length,beforeStock=fixture.data.goods.find(row=>row.id===id).stock;
        let dropped=false;
        await page.route('**/mobile/orders',async(route)=>{
          if(route.request().method()!=="POST" || dropped)return route.continue();
          dropped=true;await route.fetch();await route.abort("failed");
        });
        await page.locator('#submitOrder').click();await page.locator('#confirmOk').click();
        await page.locator('[data-confirm-submission]').waitFor();
        await page.reload();await page.locator('[data-confirm-submission]').waitFor();
        await page.screenshot({path:path.join(shots,"submission-pending-after-reload.png")});
        await page.locator('[data-confirm-submission]').click();
        await page.waitForFunction(()=>document.querySelector('.content')?.dataset.view==='orders');
        assert.equal(fixture.data.orders.length,beforeCount+1);
        assert.equal(fixture.data.goods.find(row=>row.id===id).stock,beforeStock-1);
        assert.equal(await page.locator('[data-confirm-submission]').count(),0);
      } finally {await context.close();}
    }
    {
      const {context,page}=await newPage({width:1180,height:820});
      let release;
      try {
        await login(page,fixture.url);
        await page.locator('.bottom-nav [data-view="orders"]').click();
        const buttons=page.locator('[data-detail]');
        const first=await buttons.nth(0).getAttribute('data-detail'),last=await buttons.nth(1).getAttribute('data-detail');
        const gate=new Promise(resolve=>{release=resolve;});
        await page.route(`**/mobile/orders/${first}`,async(route)=>{const response=await route.fetch();await gate;await route.fulfill({response}).catch(()=>{});});
        await page.locator(`[data-detail="${first}"]`).click();
        await page.locator(`[data-detail="${last}"]`).click();
        await page.waitForFunction(no=>document.querySelector('.detail-pane .detail-card h2')?.textContent===no,last);
        release();await page.waitForTimeout(150);
        assert.equal(await page.locator('.detail-pane .detail-card h2').innerText(),last);
        await page.screenshot({path:path.join(shots,"last-order-selection-wins.png")});
        await page.unroute(`**/mobile/orders/${first}`);
        let held=false;
        const accountGate=new Promise(resolve=>{release=resolve;});
        await page.route(`**/mobile/orders/${first}`,async(route)=>{const response=await route.fetch();held=true;await accountGate;await route.fulfill({response}).catch(()=>{});});
        await page.locator(`[data-detail="${first}"]`).click();
        await page.waitForTimeout(100);assert(held);
        await page.locator('.bottom-nav [data-view="me"]').click();
        await page.locator('#logoutBtn').click();await page.locator('#confirmOk').click();
        await page.locator('#loginForm').waitFor();
        await login(page,null,"第二客户");
        release();await page.waitForTimeout(150);
        await page.locator('.bottom-nav [data-view="orders"]').click();
        assert(!(await page.locator('.content').innerText()).includes(first),"A previous account's delayed order response must not reappear.");
        await page.screenshot({path:path.join(shots,"account-response-isolation.png")});
      } finally {release?.();await context.close();}
    }
    assert.deepEqual(errors,[]);
  } finally {try{await withTimeout(browser?.close(),10000);}finally{await withTimeout(fixture.close(),10000);}}
})().then(()=>console.log("AUDIT_MOBILE_REGRESSION_PASS R05 R17 R18 R19 U02 "+shots)).catch(error=>{console.error(error);process.exitCode=1;});
