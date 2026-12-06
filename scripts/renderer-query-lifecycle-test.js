"use strict";
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { waitForAsyncPagePredicate } = require('./test-page-poll');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { expect } = require('../vendor/test-runner/node_modules/playwright/test');
const executablePath = require('../vendor/test-runner/node_modules/electron');
const baseline = process.argv.includes('--baseline');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-renderer-query-'));
const result = { browser: 'Browser plugin not available; repository Playwright/Electron workflow', phase: baseline ? 'baseline' : 'candidate', output,
  rendererSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'))).digest('hex'),
  sourceHashes: Object.fromEntries(['app.js','database-tasks.js','cloud-pages.js','styles.css','index.html'].map(file => ['src/renderer/'+file,
    crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'../src/renderer',file))).digest('hex')])), checks: [], errors: [] };
let desktop, page;
(async () => {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
  result.fixture = fixture.root;
  const store = fixture.store, actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const category = await action('desktop-goods-category-save', { name: 'Renderer category' });
  await action('desktop-sales-rep-save', { name: 'Renderer Rep', baseSalary: '0', commissionRate: 0 });
  for (const name of ['Renderer Buyer A', 'Renderer Buyer B']) await action('desktop-customer-save', { name, salesRep: 'Renderer Rep', returnBalance: '0', commissionBalance: '0' });
  const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Renderer goods', size: '8', color: 'NATURE', originalPrice: '10', stock: 1000 });
  for (let index = 0; index < 35; index++) {
    const order = await store.mutateDesktopOrderCreateInDatabase({ customer: index < 20 ? 'Renderer Buyer A' : 'Renderer Buyer B', items: [{ goodsId: goods.id, quantity: 1 }], ...actor });
    result.businessDay ||= String(order.order?.date || order.date || '').slice(0, 10);
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '0', collection: true, ...actor });
  }
  desktop = await _electron.launch({ executablePath, args: ['--disable-gpu', path.join(__dirname, 'fixtures/renderer-query-main.cjs')], cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, BUSINESS_MANAGER_RENDERER_TEST_ROOT: fixture.root, BUSINESS_MANAGER_USER_DATA: fixture.root, BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1' } });
  page = await desktop.firstWindow(); page.setDefaultTimeout(15000);
  page.on('pageerror', error => result.errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') result.errors.push(message.text()); });
  await page.waitForURL('**/src/renderer/index.html');
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(() => typeof state !== 'undefined' && state.currentUser && state.onboarding?.status === 'completed');
  const nativeAsyncProbe = await page.waitForFunction(async () => false, null, { timeout: 100 }).then(async handle => {
    try { return { resolved: true, value: await handle.jsonValue() }; } finally { await handle.dispose(); }
  }, error => ({ resolved: false, error: error.name }));
  await page.evaluate(() => { window.__asyncPredicateChecks = 0; });
  await waitForAsyncPagePredicate(page, async () => { await Promise.resolve(); return ++window.__asyncPredicateChecks >= 3; });
  assert.equal(await page.evaluate(() => window.__asyncPredicateChecks), 3, 'An asynchronous false value must be retried, not accepted as a truthy Promise');
  await assert.rejects(waitForAsyncPagePredicate(page, async () => false, null, { timeout: 100 }), error => {
    const message = error.message.replace(/\u001b\[[0-9;]*m/g, '');
    return message.includes('Expected: true') && message.includes('Received: false');
  });
  result.checks.push({ id: 'await-async-page-predicate', nativeAsyncProbe, passed: true });
  await desktop.evaluate(() => { globalThis.__rendererQueryTrace.calls.length = 0; });
  const started = performance.now();
  assert(/^\d{4}-\d{2}-\d{2}$/.test(result.businessDay));
  await page.evaluate(day => {
    state.filters.orderManage = { '开始日期': day, '结束日期': day };
    state.filterDrafts.orderManage = { ...state.filters.orderManage };
    return setActive('orderManage');
  }, result.businessDay);
  await page.waitForFunction(() => state.tableVisibleModuleId === 'orderManage' && state.tableVisiblePageInfo?.total === 35);
  for (let attempt = 0; attempt < 100 && await desktop.evaluate(() => globalThis.__rendererQueryTrace.active > 0); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  result.firstPageElapsedMs = performance.now() - started;
  result.initialQueries = await desktop.evaluate(() => globalThis.__rendererQueryTrace.calls.filter(row => row.channel.startsWith('db:query')));
  result.identity = { url: page.url(), title: await page.title() };
  assert(result.identity.url.endsWith('/src/renderer/index.html'));
  assert.equal(await page.locator('#dataTable tbody tr').count().catch(() => 0) || await page.locator('tbody tr[data-order-no]').count(), 30);
  if (!baseline) {
    assert.equal(result.initialQueries.filter(row => row.channel === 'db:query-list' && !row.options?.suggest).length, 1);
    assert.equal(result.initialQueries.filter(row => row.options?.suggest).length, 0, 'Idle page rendering must not query all-history suggestion domains');
    assert.equal(result.initialQueries.filter(row => row.channel === 'db:query-detail').length, 0, 'Page rendering must not hydrate every order detail');
  }
  await page.screenshot({ path: path.join(output, 'order-page.png') });
  result.checks.push({ id: 'order-page', rows: 30, total: 35, queryCount: result.initialQueries.length });
  if (!baseline) {
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.holdOrderQueries = true; });
    await page.locator('.order-manage-panels .period-controls').getByRole('button', { name: '重置', exact: true }).click();
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.orderQueryWaiters.length)).toBeGreaterThan(0);
    await page.locator('.order-manage-panels .date-range-trigger').click();
    const day = result.businessDay;
    await page.locator('.date-range-popover:not(.hidden) .calendar-day[data-date="' + day + '"]').first().click();
    await page.evaluate(() => {
      window.__heldDatePicker = document.querySelector('.order-manage-panels .date-range-picker');
      window.__filterRefreshObserved = false;
      window.__filterRefreshObserver = new MutationObserver(() => { window.__filterRefreshObserved = true; });
      window.__filterRefreshObserver.observe(dom.tableBody, { childList: true });
    });
    await desktop.evaluate(() => {
      globalThis.__rendererQueryTrace.holdOrderQueries = false;
      globalThis.__rendererQueryTrace.orderQueryWaiters.splice(0).forEach(resolve => resolve());
    });
    await page.waitForFunction(() => window.__filterRefreshObserved === true);
    assert.equal(await page.evaluate(() => window.__heldDatePicker.isConnected), true, 'A pending SQL refresh must preserve the date picker being edited');
    assert.equal(await page.locator('.order-manage-panels .date-range-popover:not(.hidden)').count(), 1);
    await page.locator('.date-range-popover:not(.hidden) .calendar-day[data-date="' + day + '"]').first().click();
    assert.deepEqual(await page.evaluate(() => [state.filterDrafts.orderManage['开始日期'], state.filterDrafts.orderManage['结束日期']]), [day, day]);
    await page.evaluate(() => { window.__filterRefreshObserver.disconnect(); delete window.__heldDatePicker; });
    result.checks.push({ id: 'date-picker-survives-pending-query', passed: true });
  }
  const customer = page.locator('.order-manage-panels input[placeholder="客户名称"]');
  await customer.fill('Renderer Buyer B');
  await page.waitForTimeout(180);
  await page.locator('.order-list-panel button').filter({ hasText: /^查询$/ }).click();
  await page.waitForFunction(() => state.tableVisiblePageInfo?.total === 15);
  assert.equal(await page.locator('tbody tr[data-order-no]').count(), 15);
  await page.screenshot({ path: path.join(output, 'order-filter.png') });
  result.checks.push({ id: 'customer-filter', total: 15 });
  const detailOrderNo = await page.locator('tbody tr[data-order-no]').first().getAttribute('data-order-no');
  await page.locator('tbody tr[data-order-no]').first().getByRole('button', { name: '明细', exact: true }).click();
  await page.locator('#modalBody .order-detail-sheet').waitFor({ state: 'visible' });
  result.detail = { expectedOrderNo: detailOrderNo, text: await page.locator('#modalBody').textContent() };
  assert(result.detail.text.includes(detailOrderNo));
  await page.screenshot({ path: path.join(output, 'order-detail.png') });
  await page.evaluate(() => closeModal());
  result.checks.push({ id: 'single-order-detail', opened: true });
  if (!baseline) {
    await page.evaluate(() => load());
    const full = await desktop.evaluate(() => globalThis.__rendererQueryTrace.calls.filter(row => row.channel === 'app:get-state'));
    assert.equal(full.length, 0, 'The default reload must stay on bootstrap');
    assert.equal(await page.evaluate(() => state.fullDataLoaded), false);
    result.checks.push({ id: 'default-load-stays-thin', passed: true });
    const imported = page.evaluate(() => { state.fullDataLoaded = true; return importData(); });
    await page.locator('#appDialogTitle').getByText('确认导入数据', { exact: true }).waitFor();
    await page.locator('#appDialogOk').click();
    assert.equal(await imported, true);
    assert.equal(await desktop.evaluate(() => globalThis.__rendererQueryTrace.importCount), 1);
    assert.deepEqual(await page.evaluate(() => ({ full: state.fullDataLoaded, count: state.data.counts.orders, revision: state.data.__revision })), { full: false, count: 35, revision: 2 });
    assert.equal(await desktop.evaluate(() => globalThis.__rendererQueryTrace.calls.filter(row => row.channel === 'app:get-state').length), 0);
    result.checks.push({ id: 'import-refreshes-thin-bootstrap', passed: true, source: 'small commit acknowledgement fixture' });
    const preserved = await page.evaluate(() => {
      const orders = state.data.orders, returns = state.data.returns;
      try {
        state.data.orders = [{ id: 990001, orderNo: 'OVERLAY-CHECK', amountFormatVersion: 2, currencyCode: 'USD', quantity: 10,
          orderAmount: 1000, payableAmount: 1000, paidAmount: 0, arrearsAmount: 1000,
          items: [{ quantity: 1, unitPrice: 100, amount: 100 }], paymentRecords: [] }];
        state.data.returns = [{ id: 990002, returnNo: 'ZERO-RETURN-CHECK', amountFormatVersion: 2, currencyCode: 'USD', quantity: 1,
          deductionAmount: 0, items: [{ quantity: 1, unitPrice: 1, amount: 0 }] }];
        normalizeData();
        return { orderAmount: state.data.orders[0].orderAmount, quantity: state.data.orders[0].quantity,
          rateInvented: Object.hasOwn(state.data.orders[0], 'salesCommissionRate'), deductionAmount: state.data.returns[0].deductionAmount, returnItemAmount: state.data.returns[0].items[0].amount };
      } finally { state.data.orders = orders; state.data.returns = returns; }
    });
    assert.deepEqual(preserved, { orderAmount: 1000, quantity: 10, rateInvented: false, deductionAmount: 0, returnItemAmount: 0 });
    result.checks.push({ id: 'authoritative-money-overlay-preserved', ...preserved });
    const modules = ['orderMoney', 'arrearsOrder', 'customerArrears', 'returnService', 'sampleRegister', 'customerManage', 'accountDetails',
      'goodsManage', 'goodsMaintain', 'goodsType', 'inventoryMaintain', 'stockHistory', 'goodsPriceHistory', 'dailySales', 'customerAccounts',
      'salesRanking', 'yearPurchaseRanking', 'commissionStats', 'salesRepStats', 'dataManage', 'reportStats', 'usageGuide'];
    result.modules = [];
    for (const id of modules) {
      await page.evaluate(id => setActive(id), id);
      const view = await page.evaluate(() => ({ id: state.activeModuleId, title: dom.pageTitle.textContent,
        content: dom.page?.textContent?.trim().length || 0, fullDataLoaded: state.fullDataLoaded }));
      assert.equal(view.id, id); assert(view.title && view.content > 20); assert.equal(view.fullDataLoaded, false);
      result.modules.push(view);
    }
    await page.evaluate(() => { state.data.auditActionTypes = []; state.data.auditLog = []; return setActive('auditLog'); });
    const auditActions = await page.evaluate(() => [...new Set(state.tableVisibleRows.map(row => row.action))]);
    assert(auditActions.length > 0);
    const auditFilter = page.locator('#filters').getByText('动作', { exact: true }).locator('..').locator('select');
    const actionOptions = await auditFilter.locator('option').evaluateAll(nodes => nodes.map(node => node.value));
    assert(auditActions.every(action => actionOptions.includes(action)), 'A newly read audit page supplements missing/stale action metadata');
    await auditFilter.selectOption(auditActions[0]);
    await page.evaluate(() => renderTableAndStats());
    assert.equal(await auditFilter.inputValue(), auditActions[0], 'Refreshing audit options preserves the selected action');
    result.checks.push({ id: 'audit-filter-supplements-page-actions', passed: true });
    await page.evaluate(() => setActive('dataManage'));
    assert.deepEqual((await page.locator('.data-management-summary-item strong').allTextContents()).slice(0, 3), ['2', '1', '35'], 'Business counts are integers, not minor-unit money');
    const automatic = page.locator('[data-automatic-backup-panel]');
    await automatic.locator('[data-automatic-status]').getByText('备份失败', { exact: true }).waitFor();
    assert((await automatic.textContent()).includes('2026-10-10'));
    assert((await automatic.textContent()).includes('5.00 GB'));
    assert((await automatic.textContent()).includes('旧备份清理失败'));
    await page.screenshot({ path: path.join(output, 'automatic-backup-status.png') });
    await automatic.locator('[data-automatic-retry]').click();
    await page.waitForFunction(() => document.querySelector('[data-automatic-status]')?.textContent === '备份正常');
    assert.equal(await desktop.evaluate(() => globalThis.__rendererQueryTrace.automaticRetries), 1);
    assert((await automatic.locator('[data-automatic-last-success]').textContent()).includes('2026-10-12'));
    assert.equal(await automatic.locator('[data-automatic-warnings]').isVisible(), false);
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.automaticBackupStatus.status = 'running'; globalThis.__rendererQueryTrace.automaticBackupStatus.phase = 'copying-database'; });
    await automatic.locator('[data-automatic-refresh]').click();
    await automatic.getByText('上次备份未记录完成', { exact: true }).waitFor();
    assert.equal(await automatic.locator('[data-automatic-retry]').isEnabled(), true, 'An old running status file must not permanently disable retry');
    await automatic.locator('[data-automatic-retry]').click();
    await page.waitForFunction(() => document.querySelector('[data-automatic-status]')?.textContent === '备份正常');
    assert.equal(await desktop.evaluate(() => globalThis.__rendererQueryTrace.automaticRetries), 2);
    const emitDatabaseProgress = value => desktop.evaluate(({ BrowserWindow }, payload) => {
      BrowserWindow.getAllWindows()[0].webContents.send('db:task-progress', payload);
    }, value);
    await emitDatabaseProgress({ taskId: 'export-ui-test', method: 'queryBusinessBackupFile', phase: 'writing-snapshot', rows: 1200, cancellable: true });
    const task = page.locator('.database-task-row[data-task-id="export-ui-test"]');
    await task.getByText('记录 1,200 行', { exact: true }).waitFor();
    assert.equal(await task.locator('progress').getAttribute('value'), null, 'A row count alone must not invent percentage progress');
    await task.locator('button').focus();
    await emitDatabaseProgress({ taskId: 'export-ui-test', method: 'queryBusinessBackupFile', phase: 'encrypting-backup', bytes: 2 * 1024 ** 2, totalBytes: 8 * 1024 ** 2, cancellable: true });
    await task.getByText('2.0 MB / 8.0 MB', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-database-task-cancel')), true, 'Progress updates preserve the focused cancel control');
    assert.equal(Number(await task.locator('progress').getAttribute('value')), 2 * 1024 ** 2);
    await page.screenshot({ path: path.join(output, 'database-task-progress.png') });
    await task.locator('button').click();
    await task.getByText('已请求取消，正在结束任务', { exact: true }).waitFor();
    assert.deepEqual(await desktop.evaluate(() => globalThis.__rendererQueryTrace.cancelledTaskIds), ['export-ui-test']);
    await emitDatabaseProgress({ taskId: 'export-ui-test', method: 'queryBusinessBackupFile', phase: 'failed', failed: true, message: '数据库请求已经取消。', cancellable: false });
    await task.getByText('任务已结束', { exact: true }).waitFor();
    await emitDatabaseProgress({ taskId: 'restore-ui-test', method: 'importBusinessBackupFile', phase: 'encrypting-backup', bytes: 2048, totalBytes: 4096, cancellable: true });
    await emitDatabaseProgress({ taskId: 'restore-ui-test', method: 'importBusinessBackupFile', phase: 'committing', cancellable: false });
    const committing = page.locator('.database-task-row[data-task-id="restore-ui-test"]');
    await committing.getByText('正在写入账本', { exact: true }).waitFor();
    assert.equal(await committing.locator('progress').getAttribute('value'), null, 'A new phase clears the prior phase byte counter');
    assert.equal(await committing.locator('button').isDisabled(), true);
    await page.evaluate(() => setActive('orderManage'));
    assert.equal(await page.locator('[data-database-task-panel]').count(), 0, 'Data task panels do not alter ordinary business pages');
    result.checks.push({ id: 'automatic-backup-status-and-retry', passed: true, source: 'controlled status IPC fixture' });
    result.checks.push({ id: 'database-task-progress-and-cancel', passed: true, source: 'controlled progress events through real preload', cancellationTaskId: 'export-ui-test' });
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.restoreConfirmations = [
      { id: 'already-restored', status: 'pending', localState: 'restored' },
      { id: 'awaiting-proof', status: 'pending', localState: 'awaiting-local-commit' }
    ]; });
    await page.evaluate(() => setActive('cloudBackup'));
    await page.getByText('账本已恢复，云端确认待重试；无需再次覆盖账本。', { exact: true }).waitFor();
    await page.getByText('本地恢复提交尚待核对，暂不能重试云端确认。', { exact: true }).waitFor();
    await page.locator('.database-task-row[data-task-id="restore-ui-test"]').getByText('正在写入账本', { exact: true }).waitFor();
    await page.getByRole('searchbox', { name: '搜索备份记录' }).fill('保留搜索条件');
    await emitDatabaseProgress({ taskId: 'restore-ui-test', method: 'importBusinessBackupFile', phase: 'committing', rows: 2400, cancellable: false });
    await page.getByText('记录 2,400 行', { exact: true }).waitFor();
    assert.equal(await page.getByRole('searchbox', { name: '搜索备份记录' }).inputValue(), '保留搜索条件');
    await page.locator('.page').evaluate(node => { node.scrollTop = 0; });
    await page.screenshot({ path: path.join(output, 'cloud-confirmation.png') });
    result.checks.push({ id: 'cloud-pending-confirmation-states', passed: true });
    await emitDatabaseProgress({ taskId: 'restore-ui-test', method: 'importBusinessBackupFile', phase: 'completed', completed: true, cancellable: false });
    await page.evaluate(() => setActive('orderManage'));
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  if (!baseline) {
    await page.evaluate(() => setActive('dataManage'));
    await page.locator('.page').evaluate(node => { node.scrollTop = 0; });
    await page.screenshot({ path: path.join(output, 'automatic-backup-small-desktop.png') });
    const panelBounds = await page.locator('[data-automatic-backup-panel]').boundingBox();
    assert(panelBounds && panelBounds.x >= 0 && panelBounds.x + panelBounds.width <= 1024);
    await page.evaluate(() => setActive('orderManage'));
  }
  if (baseline) await page.evaluate(() => render());
  else {
    const compactActions = await page.evaluate(async () => {
      const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      const observations = [];
      const observer = new MutationObserver(() => {
        const rows = [...dom.tableBody.querySelectorAll('tr[data-order-no]')];
        if (rows.length) observations.push(rows.map(row => ({
          direct: [...row.querySelectorAll('.row-actions > button')].map(button => button.textContent),
          overflow: [...row.querySelectorAll('.row-action-menu > button')].map(button => button.textContent)
        })));
      });
      observer.observe(dom.tableBody, { childList: true, subtree: true });
      try { await render(); await new Promise(resolve => queueMicrotask(resolve)); }
      finally {
        observer.disconnect();
        if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
        else delete document.visibilityState;
      }
      return observations;
    });
    assert(compactActions.length > 0, 'The compact table refresh must be observed');
    for (const rows of compactActions) for (const row of rows) {
      assert.deepEqual(row.direct, ['明细'], 'A freshly rendered compact row must expose only its primary action');
      assert.deepEqual(row.overflow, ['打印', '删除']);
    }
    result.checks.push({ id: 'compact-actions-before-next-frame', observations: compactActions.length, passed: true });
  }
  await page.waitForFunction(() => state.tableVisibleModuleId === 'orderManage');
  await page.screenshot({ path: path.join(output, 'order-small-desktop.png') });
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  console.log('RENDERER_QUERY_LIFECYCLE_PASS', JSON.stringify({ phase: result.phase, firstPageElapsedMs: result.firstPageElapsedMs, queries: result.initialQueries.map(row => ({ module: row.options?.module, suggest: row.options?.suggest, elapsedMs: row.elapsedMs })), output }));
})().catch(async error => { result.error = error.stack; console.error(error.stack); process.exitCode = 1; await page?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); }).finally(async () => {
  await desktop?.close().catch(() => {}); fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2));
});
