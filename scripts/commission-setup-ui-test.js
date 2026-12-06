const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const snapshot = path.resolve(__dirname, '..');
const os = require('os');
const { _electron: electron } = require(path.join(snapshot, 'vendor/test-runner/node_modules/playwright'));
const executablePath = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-setup-ui-'));
const errors = [];
let desktop, page;
async function openModule(id) {
  await page.evaluate(id => setActive(id), id);
  await page.waitForFunction(id => state.activeModuleId === id, id);
}
async function screenshot(name) { await page.screenshot({ path: path.join(runRoot, name + '.png') }); }
(async () => {
  fs.writeFileSync(path.join(runRoot,'release-config.json'),JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false,feedUrl:'',metadataUrl:''}}));
  for (const dir of ['temp', 'roaming', 'local']) fs.mkdirSync(path.join(runRoot, dir), { recursive: true });
  desktop = await electron.launch({ executablePath, cwd: runRoot,
    args: ['--disable-gpu', '--disable-gpu-sandbox', '--disable-gpu-compositing', '--in-process-gpu', '--user-data-dir=' + path.join(runRoot, 'chrome'), path.join(snapshot, 'scripts/fix23-electron-entry.cjs')],
    env: { ...process.env, NODE_V8_COVERAGE: '', FRONTEND_AUDIT_SNAPSHOT: snapshot, FRONTEND_AUDIT_RUN_ROOT: runRoot,
      BUSINESS_MANAGER_USER_DATA: path.join(runRoot, 'data'), BUSINESS_MANAGER_DISABLE_GPU: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1',
      NGN_SETUP_REPAIR: '1',
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: process.argv.includes('--sqljs') ? '1' : '0',
      BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: path.join(runRoot, 'release-config.json'),
      BUSINESS_MANAGER_EXPORT_DIR: path.join(runRoot, 'downloads'), APPDATA: path.join(runRoot, 'roaming'), LOCALAPPDATA: path.join(runRoot, 'local'),
      TEMP: path.join(runRoot, 'temp'), TMP: path.join(runRoot, 'temp') }
  });
  page = await desktop.firstWindow(); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#loginUsername').fill('admin');
  await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  try {
    await page.evaluate(async()=>{
      await mutateDesktopOnboarding('desktop-onboarding-start',{mode:'new'});
      await onboardingSaveConfig(COMPANY_NAME_CONFIG_CODE,'Setup UI Company');
      await onboardingSaveConfig(CURRENCY_CODE_CONFIG_CODE,'NGN');
      await onboardingSaveConfig(ISLAND_CLOCK_TIMEZONES_CONFIG_CODE,JSON.stringify([{label:'Lagos',timeZone:'Africa/Lagos'}]));
      await onboardingRecordProgress('company','completed');
      await mutateDesktopOnboarding('desktop-onboarding-complete',{teachingSkipped:true});
      state.activeModuleId='commissionRuleManage';
      await render();
    });
    for(const mode of (process.argv.includes('--repair-only')?['disabled']:['disabled','product_monthly','monthly_tier','order_tier_instant','monthly_tier_instant','advanced'])){
      await page.evaluate(async mode=>{
        const result=await mutateDesktopCommissionAction('desktop-commission-preset-apply',{mode,currencyCode:'NGN',businessTimeZone:'Africa/Lagos'});
        state.commissionOpenDraftVersionId=result.versionId;
        await render();
      },mode);
      await page.getByRole('button',{name:'确认并立即启用',exact:true}).waitFor();
      const before=await page.evaluate(()=>window.desktopAPI.bootstrapDatabase());
      assert.equal(before.settings.commissionSetup.status,'draft');
      await page.getByRole('button',{name:'确认并立即启用',exact:true}).click();
      await page.locator('#appDialogOk').click();
      await page.waitForFunction(()=>state.data.settings.commissionSetup.status==='confirmed');
      await page.locator('#modalBackdrop.hidden').waitFor({state:'attached'});
      await page.locator('#appDialogOk').click();
      console.log('SETUP_UI_PASS',mode);
    }
    await page.evaluate(async()=>openCommissionRuleEditor());
    await page.locator('.commission-rule-editor-modal').waitFor();
    await page.evaluate(()=>{
      const select=document.querySelector('.commission-rule-editor-modal [data-key="commissionType"]');
      select.value='custom';
      select.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await page.locator('.commission-rule-editor-modal [data-component-section]').waitFor({state:'visible'});
    await page.locator('.commission-rule-editor-modal [data-add-component]').click();
    await page.locator('.commission-rule-editor-modal .commission-component-line').waitFor();
    const componentControlTops=await page.locator('.commission-component-line').evaluate(row=>{
      const top=selector=>row.querySelector(selector).getBoundingClientRect().top;
      return {type:top('.smart-select-trigger'),value:top('[data-component="value"]'),threshold:top('[data-component="threshold"]'),label:top('[data-component="label"]')};
    });
    assert(Math.max(...Object.values(componentControlTops))-Math.min(...Object.values(componentControlTops))<=1,
      `advanced component controls must align horizontally: ${JSON.stringify(componentControlTops)}`);
    await screenshot('advanced-component-alignment');
    await page.locator('#modalCancel').click(); await page.locator('#modalBackdrop').waitFor({state:'hidden'});
    const returned=await page.evaluate(async()=>{
      const run=async(action,payload)=>{const result=await desktopAPI.mutateDatabase({action,payload,meta:{baseRevision:state.data.__revision}});applyDatabaseMutationResult(result);return result.result;};
      await run('desktop-commission-preset-apply',{mode:'disabled'});
      const category=await run('desktop-goods-category-save',{name:'Setup legacy category'});
      const goods=await run('desktop-goods-save',{name:'Legacy item',categoryId:category.id,size:'8',color:'NATURE',originalPrice:1000,discount:1,stock:5});
      await run('desktop-sales-rep-save',{name:'Setup seller',commissionRate:0,baseSalary:0});
      await run('desktop-customer-save',{name:'Setup customer',salesRep:'Setup seller'});
      return {customer:'Setup customer',salesRep:'Setup seller',priceOverrideReason:'核对首次配置前的历史无原单退货',items:[{goodsId:goods.id,quantity:1,unitPrice:1000}]};
    });
    const legacy=await desktop.evaluate(async(_electron,payload)=>globalThis.__ngnSetupLegacyFixture(payload),returned);
    await page.evaluate(async data=>{
      const current=await desktopAPI.getAppState();const result=await desktopAPI.saveAppState(data,{action:'test-fixture-import',baseRevision:current.__revision});
      state.data=data;state.data.__revision=result.revision;normalizeData();await setActive('dataManage');await openHistoryRepairWorkbench();
    },legacy);
    await page.locator('[data-repair-preview="commission-setup:1"]').click();
    await page.waitForFunction(()=>document.querySelector('#appDialogOk')?.textContent==='确认并立即启用');
    await page.waitForFunction(()=>!document.querySelector('#appDialogBackdrop')?.classList.contains('motion-layer-pending'));
    assert.match(await page.locator('#appDialogMessage').textContent(),/公司默认规则/);
    await screenshot('legacy-setup-repair-confirmation');
    await page.locator('#appDialogOk').click();
    await page.waitForFunction(()=>state.data.settings.commissionSetup.status==='confirmed');
    assert.equal((await page.evaluate(()=>desktopAPI.getAppState())).settings.commissionSetup.status,'confirmed');
    await page.getByText('历史修复已完成，并保留执行记录。',{exact:true}).waitFor({state:'visible'});
    await page.locator('#appDialogOk').click();
    await page.locator('#modalCancel').click();
    await openModule('orderMoney');await page.locator('.order-money-add').click();
    await page.locator('#modalBackdrop:not(.hidden)').waitFor();
    console.log('SETUP_REPAIR_UI_PASS');
    assert.deepEqual(errors,[]);
    await screenshot('six-modes-confirmed');
    console.log('COMMISSION_SETUP_UI_TEST_PASS',runRoot);
  }finally{await desktop.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
