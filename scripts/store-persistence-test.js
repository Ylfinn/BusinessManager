const fs = require("fs");
const path = require("path");
const Module = require("module");
function actualDbFilterKey(source, module, label, normalize = (value) => value) {
  const start = source.indexOf("const DB_LIST_COMMON_FILTER_FIELDS");
  const end = source.indexOf("function normalizeDbBooleanFilterValue", start);
  if (start < 0 || end <= start) throw new Error("Missing database filter mapping");
  const select = require("vm").runInNewContext(source.slice(start, end) + "\ndbListFilterKey", {
    text: (value) => String(value ?? ""), displayLabelText: normalize,
    isOrderMoneyQuickSearchLabel: (value) => value === "快速搜索待收款订单"
  });
  return select({ id: module }, label);
}
const { uniqueTestDir, removeDir } = require("./test-paths");

const cwd = process.cwd();
const testUserData = uniqueTestDir("test-user-data-store");
const testAppData = path.join(testUserData, "appdata");
const currentDataRoot = path.join(testAppData, "business-manager-offline");
removeDir(testUserData);
fs.mkdirSync(currentDataRoot, { recursive: true });
process.env.APPDATA = testAppData;
process.env.BUSINESS_MANAGER_USER_DATA = currentDataRoot;
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath() {
          return currentDataRoot;
        }
      }
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const seed = require("../src/shared/seed-data");
const { fullGoodsDisplayName } = require("../src/shared/goods-name");
const { MUTATION_DESCRIPTORS } = require("../src/mutation-descriptors");
const {
  loadState,
  saveState,
  getSqliteStorePath,
  atomicWriteFileSync,
  relationalTableCounts,
  databaseHealthCheck,
  queryDatabaseList,
  queryDatabaseStats,
  queryDatabaseBootstrap,
  queryDatabaseDetail,
  queryCustomerDeleteBlockReason,
  queryOrderDeleteBlockReason,
  queryReturnDeleteBlockReason,
  querySalesRepDeleteBlockReason,
  queryGoodsDeleteBlockReason,
  queryGoodsCategoryDeleteBlockReason,
  queryDictionaryItemMutationBlockReason,
  databaseEngineStatus,
  mutateMobileOrderCreateInDatabase,
  previewBusinessNo,
  reserveBusinessNo
} = require("../src/store");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

function rendererPersistCallFunctions(appJs) {
  const lines = appJs.split(/\r?\n/);
  const names = new Set();
  const nearestFunction = (lineIndex) => {
    for (let index = lineIndex; index >= 0; index -= 1) {
      const line = lines[index];
      const match = line.match(/^async function\s+([\w$]+)/)
        || line.match(/^function\s+([\w$]+)/)
        || line.match(/^const\s+([\w$]+)\s*=\s*(?:async\s*)?\(/);
      if (match) return match[1];
    }
    return "";
  };
  lines.forEach((line, index) => {
    if (/\bpersist\s*\(/.test(line)) names.add(nearestFunction(index));
  });
  return [...names].filter(Boolean).sort();
}

function rendererApiCallFunctions(appJs, apiName) {
  const lines = appJs.split(/\r?\n/);
  const names = new Set();
  const callPattern = new RegExp(`\\b${apiName}\\s*\\(`);
  const nearestFunction = (lineIndex) => {
    for (let index = lineIndex; index >= 0; index -= 1) {
      const line = lines[index];
      const match = line.match(/^async function\s+([\w$]+)/)
        || line.match(/^function\s+([\w$]+)/)
        || line.match(/^const\s+([\w$]+)\s*=\s*(?:async\s*)?\(/);
      if (match) return match[1];
    }
    return "";
  };
  lines.forEach((line, index) => {
    if (callPattern.test(line)) names.add(nearestFunction(index));
  });
  return [...names].filter(Boolean).sort();
}

function topLevelFunctionBody(appJs, name) {
  const lines = appJs.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^(?:async\\s+)?function\\s+${name}\\b`).test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^(?:async\s+)?function\s+[\w$]+\b/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function reportDefinitionIds(appJs) {
  return [...topLevelFunctionBody(appJs, "reportDefinitions").matchAll(/\bid:\s*"([^"]+)"/g)]
    .map((match) => match[1])
    .filter(Boolean);
}

function assertDatabasePerformanceIndexes() {
  const storeJs = fs.readFileSync(path.join(cwd, "src", "store.js"), "utf8");
  const schemaSql = fs.readFileSync(path.join(cwd, "database", "schema.sql"), "utf8");
  const requiredIndexes = [
    "idx_goods_catalog_lookup",
    "idx_order_financial_arrears",
    "idx_order_pending_collection",
    "idx_order_customer_financial_date",
    "idx_order_sales_rep_financial_date",
    "idx_payment_order_time_active",
    "idx_payment_customer_time_active",
    "idx_payment_sales_rep_time_active",
    "idx_return_source_active",
    "idx_return_customer_date",
    "idx_audit_action_created"
  ];
  const missing = requiredIndexes.filter((name) => !storeJs.includes(name) || !schemaSql.includes(name));
  assert(
    missing.length === 0,
    "Runtime schema and database/schema.sql should include high-volume paging/statistics indexes.",
    missing
  );
}

function assertDesktopPersistUsesDatabaseMutation() {
  const appJs = fs.readFileSync(path.join(cwd, "src", "renderer", "app.js"), "utf8");
  const moduleConfigJs = fs.readFileSync(path.join(cwd, "src", "renderer", "module-config.js"), "utf8");
  const stylesCss = fs.readFileSync(path.join(cwd, "src", "renderer", "styles.css"), "utf8");
  const storeJs = fs.readFileSync(path.join(cwd, "src", "store.js"), "utf8");
  const customerCommissionStoreJs = fs.readFileSync(path.join(cwd, "src", "store", "customer-commission.js"), "utf8");
  const mutationDeltaJs = fs.readFileSync(path.join(cwd, "src", "mutation-delta.js"), "utf8");
  const mutationDescriptorsJs = fs.readFileSync(path.join(cwd, "src", "mutation-descriptors.js"), "utf8");
  const mutationScopeJs = fs.readFileSync(path.join(cwd, "src", "store", "mutations", "action-scope.js"), "utf8");
  const queryResultJs = fs.readFileSync(path.join(cwd, "src", "store", "queries", "result.js"), "utf8");
  assert(
    appJs.includes("window.desktopAPI.mutateDatabase") && appJs.includes("window.desktopAPI.saveAppState"),
    "Desktop persist should prefer db:mutate while keeping saveAppState as a compatibility fallback."
  );
  assert(
    appJs.includes("FULL_STATE_PERSIST_ACTIONS") && appJs.includes("assertRendererFullStatePersistAction(saveAction)"),
    "Renderer full-state persist should be restricted to explicit whitelisted actions."
  );
  const mainJs = fs.readFileSync(path.join(cwd, "src", "main.js"), "utf8");
  assert(
    /const\s+\{\s*action\s*\}\s*=\s*assertStateSaveMeta\(state,\s*meta\);\s*assertFullStateSaveAction\(action\);[\s\S]*validateAppStateShape\(state\);/.test(mainJs),
    "Main db:mutate full-state compatibility path should reject non-whitelisted full-state saves."
  );
  assert(
    mainJs.includes('action === "test-fixture-import" && process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES === "1"'),
    "Test fixture full-state saves should require an explicit test-only environment flag."
  );
  assert(
    !mainJs.includes('"backup-import"') && !appJs.includes('"backup-import"'),
    "Unused backup-import full-state save action should not remain whitelisted."
  );
  const mainFullStateSaveActions = mainJs.match(/const\s+FULL_STATE_SAVE_ACTIONS\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const rendererFullStatePersistActions = appJs.match(/const\s+FULL_STATE_PERSIST_ACTIONS\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  assert(
    mainFullStateSaveActions && !mainFullStateSaveActions[1].includes('"sample-data-reset"')
      && rendererFullStatePersistActions && !rendererFullStatePersistActions[1].includes('"sample-data-reset"'),
    "Sample data reset should not remain a full-state save action."
  );
  assert(
    mainFullStateSaveActions && !mainFullStateSaveActions[1].includes('"data-import"')
      && rendererFullStatePersistActions && !rendererFullStatePersistActions[1].includes('"data-import"'),
    "Data import should not remain a full-state save action."
  );
  assert(
    mainFullStateSaveActions && !mainFullStateSaveActions[1].includes('"desktop-normalize"')
      && !mainFullStateSaveActions[1].includes('"desktop-password-migration"')
      && rendererFullStatePersistActions && !rendererFullStatePersistActions[1].includes('"desktop-normalize"')
      && !rendererFullStatePersistActions[1].includes('"desktop-password-migration"'),
    "Renderer startup normalization and password migration should not remain production full-state save actions."
  );
  assert(
    mainFullStateSaveActions && mainFullStateSaveActions[1].trim() === "",
    "Production main-process full-state save whitelist should stay empty."
  );
  assert(
    mainJs.includes('ISOLATED_REHEARSAL_REQUIRED'),
    "Retired sample reset IPC must refuse to overwrite the live ledger."
  );
  const preloadJs = fs.readFileSync(path.join(cwd, "src", "preload.js"), "utf8");
  assert(
    preloadJs.includes("checkDatabaseHealth: (options) => ipcRenderer.invoke(\"db:health-check\", options || {})")
      && preloadJs.includes("exportDatabaseHealthReport: (options) => ipcRenderer.invoke(\"db:export-health-report\", options || {})")
      && mainJs.includes("databaseHealthCheck")
      && mainJs.includes("exportDatabaseHealthReport")
      && mainJs.includes("ipcMain.handle(\"db:health-check\"")
      && mainJs.includes("ipcMain.handle(\"db:export-health-report\""),
    "Database health checks and support-report export should be exposed through preload and handled in the main process."
  );
  assert(
    !preloadJs.includes("reserveBusinessNo") && !mainJs.includes("db:reserve-business-no") && !appJs.includes("desktopAPI?.reserveBusinessNo"),
    "Renderer should not expose a standalone business number reservation IPC; save transactions reserve numbers."
  );
  const modalBusinessNoPreviewHelper = topLevelFunctionBody(appJs, "previewBusinessNoForModal");
  assert(
    appJs.includes("async function previewBusinessNoForModal")
      && modalBusinessNoPreviewHelper.includes("window.desktopAPI.previewBusinessNo")
      && modalBusinessNoPreviewHelper.includes("previewBusinessNo(prefix, previewDate)")
      && modalBusinessNoPreviewHelper.includes("保存时自动生成")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes('await previewBusinessNoForModal("SO"')
      && topLevelFunctionBody(appJs, "openReturnEditor").includes('await previewBusinessNoForModal("RT"')
      && topLevelFunctionBody(appJs, "openSampleEditor").includes('await previewBusinessNoForModal("SP"')
      && !topLevelFunctionBody(appJs, "openOrderEditor").includes('orderNo: previewBusinessNo("SO")')
      && !topLevelFunctionBody(appJs, "openReturnEditor").includes('returnNo: previewBusinessNo("RT")')
      && !topLevelFunctionBody(appJs, "openSampleEditor").includes('sampleNo: previewBusinessNo("SP")'),
    "Create/edit modals should preview business numbers through SQLite IPC instead of scanning renderer full-state arrays."
  );
  assert(
    preloadJs.includes("exportData: (options) => ipcRenderer.invoke(\"app:export-data\", options || {})"),
    "Backup export should not pass renderer-owned full state to the main process."
  );
  assert(
    /ipcMain\.handle\("app:export-data", async \((?:_?event), options = \{\}\) =>/.test(mainJs)
      && mainJs.includes("normalizeStateForPersist(currentState)")
      && mainJs.includes("writeEncryptedJsonFileStreaming"),
    "Backup export should use the main-process authoritative state."
  );
  assert(
    preloadJs.includes("previewImport: (payload) => ipcRenderer.invoke(\"app:preview-import\", payload || {})")
      && preloadJs.includes("commitImport: (payload) => ipcRenderer.invoke(\"app:commit-import\", payload || {})"),
    "Backup import should use the two-stage main-process preview and commit IPCs."
  );
  assert(
    mainJs.includes("ipcMain.handle(\"app:preview-import\", async (event, payload = {}) =>")
      && mainJs.includes("ipcMain.handle(\"app:commit-import\", async (event, payload = {}) =>")
      && topLevelFunctionBody(mainJs, "prepareImportPreview").includes("blockingErrors")
      && mainJs.includes("appendMainAuditLog(nextState")
      && mainJs.includes('throw authError("IMPORT_PREVIEW_REQUIRED"'),
    "Backup import should validate in preview and write its audit record only inside the commit transaction."
  );
  assert(
    mainJs.includes('broadcastToAuthenticatedWindows("app:state-updated"')
      && mainJs.includes("revision: currentRevision")
      && !mainJs.includes("state: clone(currentState),"),
    "State update broadcasts should send revision metadata, not the full app state."
  );
  assert(
    mainJs.includes("function broadcastMutationUpdate(action, result, excludeWebContents = null)")
      && topLevelFunctionBody(mainJs, "broadcastMutationUpdate").includes('broadcastToAuthenticatedWindows("app:state-updated"')
      && !topLevelFunctionBody(mainJs, "broadcastMutationUpdate").includes("mutationBroadcastPayload(")
      && !mainJs.includes("broadcastStateUpdate(action, event.sender);"),
    "Business mutation broadcasts should notify authenticated windows with revision metadata without exposing cross-module deltas."
  );
  assert(
    topLevelFunctionBody(mainJs, "mutateCurrentState").includes('if (action === "mobile-order" && result?.duplicate) return result;')
      && topLevelFunctionBody(mainJs, "mutateCurrentState").includes('broadcastMutationUpdate(action || "state-mutation", result || {}, excludeWebContents)')
      && !topLevelFunctionBody(mainJs, "mutateCurrentState").includes("broadcastStateUpdate("),
    "Mobile state mutations should skip duplicate no-op saves and broadcast delta updates instead of forcing full refresh."
  );
  assert(
    topLevelFunctionBody(appJs, "applyBridgeStateUpdate").includes("if (!payload?.state)")
      && topLevelFunctionBody(appJs, "applyBridgeStateUpdate").includes('scheduleBootstrapReconciliation("external-revision-notification")')
      && !topLevelFunctionBody(appJs, "applyBridgeStateUpdate").includes("refreshAppData();"),
    "Renderer should reconcile revision-only broadcasts through the lightweight database bootstrap instead of loading full business state."
  );
  assert(
    topLevelFunctionBody(appJs, "applyBridgeStateUpdate").includes("payload?.bootstrap || payload?.delta")
      && topLevelFunctionBody(appJs, "applyBridgeStateUpdate").includes("applyDatabaseMutationResult(payload)")
      && topLevelFunctionBody(appJs, "applyBridgeStateUpdate").includes('scheduleBootstrapReconciliation("external-mutation-revision-gap")')
      && topLevelFunctionBody(appJs, "applyBridgeStateUpdate").indexOf("mutationResultNeedsBootstrap(payload, currentRevision)") < topLevelFunctionBody(appJs, "applyBridgeStateUpdate").indexOf("applyDatabaseMutationResult(payload)"),
    "Renderer should merge bridge bootstrap/delta payloads and use lightweight reconciliation only when the revision sequence is incomplete."
  );
  assert(
    topLevelFunctionBody(appJs, "applyDatabaseMutationResult").includes("if (result?.delta)")
      && topLevelFunctionBody(appJs, "applyDatabaseMutationResult").includes("applyDatabaseDelta(result.delta)")
      && topLevelFunctionBody(appJs, "applyDatabaseMutationResult").includes("state.data.__revision = result.revision"),
    "Renderer should apply delta-only mutation responses and advance the local revision without requiring bootstrap metadata."
  );
  assert(
    mainJs.includes('const { mutationDescriptor } = require("./mutation-descriptors")')
      && mutationDeltaJs.includes('const { mutationDescriptor } = require("./mutation-descriptors")')
      && mutationDescriptorsJs.includes("const MUTATION_DESCRIPTORS = Object.freeze({")
      && mainJs.includes("function mutationResponse(action, result)")
      && mainJs.includes("response.bootstrap = bootstrapStateWithRevision()")
      && mainJs.includes("response.delta = mutationDelta(action, result)")
      && topLevelFunctionBody(mainJs, "mutationResponse").includes('mutationDescriptor(action)?.response === "delta"')
      && !topLevelFunctionBody(mainJs, "mutationResponse").includes("response.state = stateWithRevision()"),
    "Main-process mutations should derive permission, execution and response behavior from one descriptor table."
  );
  assert(
    mainJs.includes('ipcMain.handle("db:bootstrap", async (event) =>')
      && mainJs.includes('bootstrapForDesktopSession(guard.session)') && mainJs.includes('guard.assertCurrent()')
      && topLevelFunctionBody(mainJs, "bootstrapForDesktopSession").includes("payload.__revision = currentRevision")
      && topLevelFunctionBody(mainJs, "bootstrapForDesktopSession").includes("payload.revision = currentRevision"),
    "Initial lightweight database bootstrap should include the main-process revision for subsequent mutations."
  );
  const queryPermissionAliases = mainJs.match(/const\s+QUERY_PERMISSION_ALIASES\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/);
  assert(
    queryPermissionAliases?.[1]?.includes('orders: ["orderManage", "orderMoney"')
      && queryPermissionAliases?.[1]?.includes('customerManage: ["customerManage", "accountDetails"')
      && queryPermissionAliases?.[1]?.includes('salesRepStats: ["salesRepStats", "reportStats"]')
      && topLevelFunctionBody(mainJs, "desktopSession").includes("if (dataReplacementInProgress)")
      && topLevelFunctionBody(mainJs, "desktopSession").includes("return desktopAuthenticatedSession(event, permission, options)")
      && topLevelFunctionBody(mainJs, "desktopAuthenticatedSession").includes("required.some((item) => access.permissions.has(item))")
      && topLevelFunctionBody(mainJs, "desktopAuthenticatedSession").includes("requiredAll.every((item) => access.permissions.has(item))")
      && MUTATION_DESCRIPTORS["desktop-order-save"].permission === "orderMoney"
      && MUTATION_DESCRIPTORS["desktop-order-delete"].permission === "orderMoney"
      && MUTATION_DESCRIPTORS["desktop-order-restore"].permissionsAll?.join(",") === "orderManage,orderMoney",
    "Shared entity queries should accept only explicitly related permissions, while order restore requires both view and financial mutation permissions."
  );
  assert(
    topLevelFunctionBody(appJs, "canDeleteOrderFromSalesDetail").includes('mod?.id === "orderManage"')
      && topLevelFunctionBody(appJs, "canDeleteOrderFromSalesDetail").includes('userHasPermission("orderMoney")')
      && topLevelFunctionBody(appJs, "canDeleteOrderFromSalesDetail").includes("!onboardingSandboxActive()")
      && topLevelFunctionBody(appJs, "renderTable").includes("canDeleteOrderFromSalesDetail(mod)")
      && topLevelFunctionBody(appJs, "renderTable").includes("del.onclick = () => deleteRow(mod, row)")
      && moduleConfigJs.includes('id: "orderManage"')
      && moduleConfigJs.includes('actions: ["删除"]'),
    "Sales order detail deletion should remain a narrowly scoped orderMoney capability instead of making the reporting module generally mutable."
  );
  assert(
    mainJs.includes("function permissionForMutation(mutation = {})")
      && topLevelFunctionBody(mainJs, "permissionForMutation").includes('configs: "configManage", devices: "deviceManage", dictionaries: "dictManage"')
      && topLevelFunctionBody(mainJs, "permissionForMutation").includes('customerAccounts: "customerAccounts", salesRepStats: "salesRepStats"')
      && topLevelFunctionBody(mainJs, "permissionForMutation").includes('throw authError("INVALID_MUTATION"'),
    "Polymorphic system-record and column-visibility writes should derive permission from the validated payload target instead of sharing a broad action alias."
  );
  assert(
    appJs.includes("function isSystemAdminRoleRecord(role = {})")
      && topLevelFunctionBody(appJs, "isSystemAdminRoleRecord").includes("systemAdminRoleId")
      && !topLevelFunctionBody(appJs, "roleTypeLabel").includes('role.code === "admin"')
      && topLevelFunctionBody(appJs, "openRoleEditor").includes("新角色默认不授予权限")
      && topLevelFunctionBody(appJs, "openRoleEditor").includes('permissionTemplateButton("只读统计"')
      && topLevelFunctionBody(appJs, "openRoleEditor").includes("input.checked = isSystemAdminRole || current.has(item.id)"),
    "Role management should identify the protected administrator by role ID, default new roles to no permissions, and expose explicit permission templates."
  );
  const bootstrapStateArrays = mainJs.match(/const\s+BOOTSTRAP_STATE_ARRAYS\s*=\s*\[([\s\S]*?)\];/);
  assert(
    bootstrapStateArrays && !bootstrapStateArrays[1].includes('"customers"')
      && MUTATION_DESCRIPTORS["desktop-customer-save"].response === "bootstrap"
      && MUTATION_DESCRIPTORS["desktop-customer-delete"].response === "bootstrap",
    "Customer save/delete should use lightweight bootstrap metadata without sending the full customer table."
  );
  assert(
    bootstrapStateArrays
      && !bootstrapStateArrays[1].includes('"customers"')
      && !bootstrapStateArrays[1].includes('"orders"')
      && !bootstrapStateArrays[1].includes('"goods"')
      && !bootstrapStateArrays[1].includes('"returns"')
      && !bootstrapStateArrays[1].includes('"sampleRecords"')
      && !bootstrapStateArrays[1].includes('"inventoryMoves"'),
    "Lightweight bootstrap responses must not include large business tables."
  );
  assert(
    !topLevelFunctionBody(storeJs, "bootstrapFromDb").includes('customers: "customer"')
      && appJs.match(/const\s+LIGHTWEIGHT_STATE_OVERLAY_KEYS\s*=\s*\[([\s\S]*?)\];/)?.[1]?.includes('"customers"') === false
      && !topLevelFunctionBody(appJs, "mergeBootstrapData").includes('"customers"'),
    "SQLite and renderer lightweight bootstraps should not hydrate the full customer table."
  );
  assert(
    topLevelFunctionBody(appJs, "ensureFullStateForFullPersist").includes("if (customerOverlay.length) state.data.customers = customerOverlay")
      && topLevelFunctionBody(appJs, "ensureFullStateForFullPersist").indexOf("if (customerOverlay.length) state.data.customers = customerOverlay")
        < topLevelFunctionBody(appJs, "ensureFullStateForFullPersist").indexOf("mergeCustomerOverlayRows(customerOverlay)"),
    "Full-state fixture/import persists should replace full customer datasets while lightweight customer overlays remain merge-only."
  );
  assert(
    topLevelFunctionBody(storeJs, "listCustomerSummaryFromDb").includes("filters.exactCustomer")
      && topLevelFunctionBody(storeJs, "listCustomerSummaryFromDb").includes("c.customer_key = lower(trim($exactCustomer))"),
    "SQLite customer summary queries should support exact customer lookup for editor validation."
  );
  assert(
    appJs.includes("async function queryCustomerByExactName(name, options = {})")
      && appJs.includes("async function firstCustomerForEditor(options = {})")
      && appJs.includes("function attachCustomerComboDatabaseSuggestions(control, options = {})")
      && topLevelFunctionBody(appJs, "queryCustomerByExactName").includes('module: "customerManage"')
      && topLevelFunctionBody(appJs, "queryCustomerByExactName").includes("filters: { exactCustomer: normalized")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("await firstCustomerForEditor({ excludeMerged: true })")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("customerComboOptionsForEditor(initial.customer, { excludeMerged: true })")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("attachCustomerComboDatabaseSuggestions")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("await queryCustomerByExactName(value.customer")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("await firstCustomerForEditor()")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("await queryCustomerByExactName(customerName)")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("await queryCustomerByExactName(value.customer, { currencyCode: returnCurrency })")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("const returnCurrency = documentCurrencyCode(sourceOrder || row || {});")
      && topLevelFunctionBody(appJs, "queryCustomerByExactName").includes("!state.fullDataLoaded || options.currencyCode")
      && topLevelFunctionBody(appJs, "queryCustomerByExactName").includes("currencyCode: options.currencyCode")
      && topLevelFunctionBody(appJs, "queryCustomerByExactName").includes("pageSize: 1")
      && topLevelFunctionBody(appJs, "openSampleEditor").includes("await customerForEditor(row.customer)")
      && topLevelFunctionBody(appJs, "openSampleEditor").includes("await firstCustomerForEditor({ excludeMerged: true })")
      && topLevelFunctionBody(appJs, "openSampleEditor").includes("await queryCustomerByExactName(value.customer")
      && !topLevelFunctionBody(appJs, "openSampleEditor").includes("!customerNameOptions().length"),
    "Order, return, and sample editors should use SQLite customer suggestions/defaults/validation instead of requiring bootstrapped customers."
  );
  const moduleConfigIds = moduleConfigJs.split(/\r?\n/)
    .filter((line) => !/hidden:\s*true/.test(line))
    .map((line) => line.match(/id:\s*"([^"]+)"/)?.[1])
    .filter(Boolean);
  const rendererDbPagedCoverageModules = appJs.match(/const\s+DB_PAGED_TABLE_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const rendererDbStatsCoverageModules = appJs.match(/const\s+DB_STATS_TABLE_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const rendererBootstrapCoverageModules = appJs.match(/const\s+BOOTSTRAP_RENDER_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const reportIds = reportDefinitionIds(appJs);
  const reportDatabaseExportBody = topLevelFunctionBody(appJs, "reportDatabaseExportSource");
  const missingReportDatabaseExports = reportIds.filter((id) => !reportDatabaseExportBody.includes(`definition.id === "${id}"`));
  const removedRendererFullScanHelpers = [
    "function attachOrderItemsFromDatabase",
    "commissionDetailOrdersForCustomerFromDatabase",
    "customerPaymentRecordsFromDatabase",
    "returnAccountLedgerRowsFromDatabase",
    "commissionSettlementLedgerRowsFromDatabase",
    "paymentLedgerRecordsFromRows",
    "databaseFinancialOrderRowsForReport",
    "queryCustomerDebtOrders",
    "openCustomerPaymentDialog",
    "commissionDetailOrderPageFromDatabase",
    "openCommissionSettlementDialog",
    "async function settleCommission",
    "mutateDesktopCommissionSettle"
  ];
  assert(
    removedRendererFullScanHelpers.every((signature) => !appJs.includes(signature)),
    "Removed renderer full-scan helpers should stay removed after database paging/detail migrations."
  );
  const rendererStatsQueryCallFunctions = rendererApiCallFunctions(appJs, "queryDatabaseStats");
  const allowedRendererStatsQueryCallFunctions = [
    "dailySalesDetailItemPage",
    "databaseStatsReportRows",
    "validateReturnAgainstSourceWithDatabase"
  ];
  assert(
    rendererStatsQueryCallFunctions.every((name) => allowedRendererStatsQueryCallFunctions.includes(name))
      && allowedRendererStatsQueryCallFunctions.every((name) => rendererStatsQueryCallFunctions.includes(name)),
    "Renderer database stats calls should stay limited to paged reports/pages and narrow validation lookups.",
    rendererStatsQueryCallFunctions
  );
  const rendererStatsDispatcher = topLevelFunctionBody(appJs, "queryDbStatsRows");
  const rendererQueryDispatcher = topLevelFunctionBody(appJs, "queryRendererDatabase");
  assert(
    rendererStatsDispatcher.includes('queryRendererDatabase("queryDatabaseStats", {')
      && rendererStatsDispatcher.includes("databaseFilterInfo.blockers.length")
      && rendererStatsDispatcher.includes("DB_PAGED_STATS_MODULES.has(mod.id)")
      && rendererStatsDispatcher.includes("page: pager.page, pageSize: pager.pageSize")
      && rendererQueryDispatcher.includes("rendererDatabaseContextKey()")
      && rendererQueryDispatcher.includes("assertRendererDatabaseContext(context)"),
    "The shared stats dispatcher must retain filter validation, database pagination and current account/ledger checks."
  );
  const dbBackedModuleBody = [
    rendererDbPagedCoverageModules?.[1] || "",
    rendererDbStatsCoverageModules?.[1] || "",
    rendererBootstrapCoverageModules?.[1] || ""
  ].join("\n");
  const missingDbCoverage = moduleConfigIds.filter((id) => !dbBackedModuleBody.includes(`"${id}"`));
  assert(
    missingDbCoverage.length === 0,
    "All regular renderer modules should be backed by SQLite pagination, SQLite stats, or lightweight bootstrap metadata.",
    missingDbCoverage
  );
  assert(
    appJs.includes('"goodsMaintain"')
      && !appJs.includes('BOOTSTRAP_RENDER_MODULES.delete("goodsMaintain")')
      && appJs.includes("function categoryDirectGoodsCount(categoryId)")
      && topLevelFunctionBody(appJs, "categoryDirectGoodsCount").includes("state.data?.goodsCategoryStats")
      && !topLevelFunctionBody(appJs, "renderGoodsMaintainFilters").includes("ensureFullAppStateLoaded()")
      && topLevelFunctionBody(appJs, "goodsMaintainCategoryRows").includes("state.data?.goodsCategoryStats")
      && topLevelFunctionBody(appJs, "renderGoodsMaintainCategoryTable").includes("state.fullDataLoaded")
      && topLevelFunctionBody(appJs, "renderGoodsMaintainCategoryTable").includes("categoryBrowseTitle")
      && topLevelFunctionBody(appJs, "openCategoryGoodsApplyDialog").includes("targetCount")
      && topLevelFunctionBody(appJs, "openCategoryGoodsApplyDialog").includes("mutateDesktopGoodsCategoryApply")
      && storeJs.includes("function goodsCategoryStatsFromDb(db)")
      && storeJs.includes("payload.goodsCategoryStats"),
    "Goods maintenance product and category modes should render from bootstrap/SQLite metadata without forcing full goods arrays."
  );
  assert(
    appJs.includes("goodsMaintainVisibleRows")
      && topLevelFunctionBody(appJs, "renderGoodsMaintainProductTable").includes("state.goodsMaintainVisibleRows")
      && topLevelFunctionBody(appJs, "goodsMaintainBatchTargets").includes("!state.fullDataLoaded")
      && topLevelFunctionBody(appJs, "goodsMaintainBatchTargets").includes("return [...selectedIds].map((id) => ({ id }))")
      && topLevelFunctionBody(appJs, "updateGoodsMaintainBatchActionState").includes("state.goodsMaintainSelectedIds.size")
      && !topLevelFunctionBody(appJs, "updateGoodsMaintainBatchActionState").includes("goodsMaintainBatchTargets().length")
      && topLevelFunctionBody(appJs, "openBatchGoodsDialog").includes('runtimeDataCount("goods") <= 0')
      && topLevelFunctionBody(appJs, "openBatchGoodsDialog").includes("goodsIds: targetIds"),
    "Goods maintenance batch actions should use selected IDs and SQLite mutations instead of scanning full goods arrays."
  );
  assert(
    appJs.includes('"dictManage"')
      && topLevelFunctionBody(appJs, "dictionaryItemMutationBlockReasonForAction").includes("queryDictionaryItemBlock")
      && topLevelFunctionBody(appJs, "deleteDictionaryItem").includes("dictionaryItemMutationBlockReasonForAction")
      && topLevelFunctionBody(appJs, "openDictionaryItemEditor").includes("dictionaryItemMutationBlockReasonForAction")
      && preloadJs.includes("queryDictionaryItemBlock")
      && mainJs.includes('ipcMain.handle("db:query-dictionary-item-block"')
      && storeJs.includes("function dictionaryItemMutationBlockReasonFromDb(db")
      && storeJs.includes("async function queryDictionaryItemMutationBlockReason(options = {})"),
    "Dictionary management should render from SQLite pagination and check color item usage through SQLite instead of renderer full goods scans."
  );
  assert(
    appJs.includes('const DB_STATS_TABLE_MODULES = new Set([')
      && appJs.includes('"inventoryWarn"')
      && appJs.includes('"inventorySituation"')
      && storeJs.includes('const DB_STATS_MODULES = new Set([')
      && storeJs.includes('"inventoryWarn"')
      && storeJs.includes('"inventorySituation"')
      && storeJs.includes("function inventoryWarnStatsFromDb(db, filters = {})")
      && storeJs.includes("function inventorySituationStatsFromDb(db, filters = {})")
      && storeJs.includes("payload.inventoryFilterRows = inventoryFilterRowsFromDb(db)")
      && topLevelFunctionBody(appJs, "inventoryFilterSourceRows").includes("state.data.inventoryFilterRows"),
    "Inventory warning/situation pages should render from SQLite stats and bootstrap filter metadata instead of full goods scans."
  );
  assert(
    topLevelFunctionBody(appJs, "filterOptions").includes("inventoryFilterSourceRows(mod).map((item) => item.name)")
      && !topLevelFunctionBody(appJs, "filterOptions").includes("uniqueValues(goodsRows().map((item) => item.name))"),
    "Inventory situation product filter options should use SQLite bootstrap filter metadata instead of full goods rows."
  );
  assert(
    storeJs.includes('"inventoryMoveDetails"')
      && storeJs.includes('"sampleItemDetails"')
      && storeJs.includes("function listInventoryMoveDetailsFromDb(db")
      && storeJs.includes("function listSampleItemDetailsFromDb(db")
      && appJs.includes('databaseListReportRows("inventoryMoveDetails"')
      && appJs.includes('databaseListReportRows("sampleItemDetails"'),
    "Inventory and sample item detail reports should use SQLite detail-list queries instead of renderer full-state expansion."
  );
  assert(
    storeJs.includes('"orderItemDetails"')
      && storeJs.includes('"paymentFlowDetails"')
      && storeJs.includes("function listOrderItemDetailsFromDb(db")
      && storeJs.includes("function listPaymentFlowDetailsFromDb(db")
      && topLevelFunctionBody(appJs, "databaseOrderItemReportRows").includes('databaseListReportRows("orderItemDetails"')
      && topLevelFunctionBody(appJs, "databasePaymentReportRows").includes('databaseListReportRows("paymentFlowDetails"'),
    "Order item and payment flow reports should use SQLite detail-list queries instead of fetching every order payload into the renderer."
  );
  assert(
    appJs.includes("async function dailySalesDetailItemPage(row, page = 1")
      && storeJs.includes('"dailySalesItemSummary"')
      && storeJs.includes("function dailySalesItemSummaryFromDb(db")
      && storeJs.includes("function dailySalesItemSummaryPagedFromDb(db")
      && topLevelFunctionBody(storeJs, "dailySalesItemSummaryCteSql").includes("merged AS")
      && topLevelFunctionBody(storeJs, "dailySalesItemSummaryPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "dailySalesItemSummaryPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && !topLevelFunctionBody(storeJs, "dailySalesItemSummaryFromDb").includes("const bySku = new Map()")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes('module === "dailySalesItemSummary"')
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("dailySalesItemSummaryPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(appJs, "dailySalesDetailItemPage").includes('module: "dailySalesItemSummary"')
      && topLevelFunctionBody(appJs, "dailySalesDetailItemPage").includes("queryDatabaseStats")
      && topLevelFunctionBody(appJs, "dailySalesDetailItemPage").includes("page,")
      && topLevelFunctionBody(appJs, "dailySalesDetailItemPage").includes("pageSize")
      && topLevelFunctionBody(appJs, "openDailySalesDetail").includes("renderPage(page - 1)")
      && topLevelFunctionBody(appJs, "openDailySalesDetail").includes("renderPage(page + 1)")
      && !appJs.includes("async function dailySalesDetailOrders(row)")
      && !topLevelFunctionBody(appJs, "dailySalesDetailItemPage").includes('queryAllDatabaseListRows("orderItemDetails"')
      && !topLevelFunctionBody(appJs, "dailySalesDetailItemPage").includes("queryDatabaseDetail"),
    "Daily sales detail should use paged SQLite SKU aggregation instead of loading every order item row into the renderer."
  );
  assert(
    customerCommissionStoreJs.includes('"commissionLedger"')
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("CUSTOMER_COMMISSION_LIST_MODULES.has(module)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("queryCustomerCommissionList(sqlite.db, module, options)")
      && topLevelFunctionBody(appJs, "openCustomerCommissionLedger").includes('module: "commissionLedger"')
      && topLevelFunctionBody(appJs, "openCustomerCommissionLedger").includes("pageSize: 20")
      && topLevelFunctionBody(appJs, "openCustomerCommissionLedger").includes("onPage: (nextPage)")
      && topLevelFunctionBody(appJs, "openCommissionDetail").includes("openCustomerCommissionLedger(customer, page)"),
    "Customer commission detail should resolve to the paged immutable SQLite ledger instead of reconstructing commission from orders."
  );
  assert(
    topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("skipLiveLookup: true")
      && topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("lazyItems: true")
      && !topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("attachOrderItemsFromDatabase")
      && !appJs.includes("queryCustomerDebtOrders")
      && !appJs.includes("openCustomerPaymentDialog")
      && topLevelFunctionBody(appJs, "queryCustomerDebtOrderPage").includes('module: "arrearsOrder"')
      && topLevelFunctionBody(appJs, "loadDebtOrderItems").includes('queryDatabaseDetail({ module: "orders", businessNo: text(order.orderNo) })')
      && !topLevelFunctionBody(appJs, "loadDebtOrderItems").includes('queryAllDatabaseListRows("orderItemDetails"')
      && topLevelFunctionBody(appJs, "setupDebtOrderItemLazyLoad").includes("IntersectionObserver")
      && !topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("queryDatabaseDetail"),
    "Debt repayment panels should page SQLite debt-order rows and lazy-load visible order details."
  );
  assert(
    storeJs.includes('"returnAccountLedger"')
      && storeJs.includes("function listCustomerAccountLedgerFromDb(db, options = {})")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes('module === "returnAccountLedger"')
      && appJs.includes("async function queryAccountLedgerPage(module, customer, page = 1, filters = {})")
      && topLevelFunctionBody(appJs, "openReturnAccountLedger").includes('queryAccountLedgerPage("returnAccountLedger", customer, page, { currencyCode: currency })')
      && topLevelFunctionBody(appJs, "openReturnAccountLedger").includes("if (!ledgerPage && window.desktopAPI && !state.fullDataLoaded)")
      && topLevelFunctionBody(appJs, "openAccountFlowModal").includes("pageInfo")
      && !topLevelFunctionBody(appJs, "openReturnAccountLedger").includes("returnAccountLedgerRowsFromDatabase(customer)")
      && topLevelFunctionBody(appJs, "openCustomerCommissionLedger").includes('module: "commissionLedger"')
      && topLevelFunctionBody(appJs, "renderAccountDetailsTable").includes("openCustomerCommissionLedger(row, 1, { allPeriods: true })"),
    "Customer account flow detail modals should page the return ledger and immutable commission ledger from SQLite."
  );
  assert(
    topLevelFunctionBody(appJs, "deleteRowBlockReason").includes('mod.entity === "customers" && !context.skipDatabaseDependencyCheck')
      && topLevelFunctionBody(appJs, "deleteRowBlockReason").includes('mod.entity === "goods" && !context.skipDatabaseDependencyCheck')
      && topLevelFunctionBody(appJs, "deleteRowBlockReason").includes('mod.entity === "orders" && !context.skipDatabaseDependencyCheck')
      && topLevelFunctionBody(appJs, "customerRenameBlockReasonWithDatabase").includes("queryDatabaseDeleteBlock")
      && topLevelFunctionBody(appJs, "customerRenameBlockReasonWithDatabase").includes("if (window.desktopAPI && !state.fullDataLoaded)")
      && topLevelFunctionBody(appJs, "openCustomerEditor").includes("await customerRenameBlockReasonWithDatabase"),
    "Customer/order/goods dependency prechecks should defer to SQLite delete-block checks instead of scanning full renderer arrays on database-backed paths."
  );
  assert(
    topLevelFunctionBody(appJs, "goodsIdentityChangeBlockReasonWithDatabase").includes("queryDatabaseDeleteBlock")
      && topLevelFunctionBody(appJs, "goodsIdentityChangeBlockReasonWithDatabase").includes("goodsIdentityChangedFields")
      && topLevelFunctionBody(appJs, "goodsIdentityChangeBlockReasonWithDatabase").includes("if (window.desktopAPI && !state.fullDataLoaded)")
      && topLevelFunctionBody(appJs, "saveGoodsMaintainRow").includes("await goodsIdentityChangeBlockReasonWithDatabase")
      && topLevelFunctionBody(appJs, "openGoodsEditor").includes("await goodsIdentityChangeBlockReasonWithDatabase"),
    "Goods identity edit guards should use SQLite dependency checks on database-backed save paths instead of scanning all renderer orders/returns/samples."
  );
  assert(
    topLevelFunctionBody(appJs, "validateOrderEditLocksWithDatabase").includes("queryDatabaseDeleteBlock")
      && topLevelFunctionBody(appJs, "validateOrderEditLocksWithDatabase").includes('target: "orders"')
      && topLevelFunctionBody(appJs, "validateOrderEditLocksWithDatabase").includes("if (window.desktopAPI && !state.fullDataLoaded)")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("await validateOrderEditLocksWithDatabase"),
    "Order edit locks should use SQLite linked-return checks on database-backed save paths instead of scanning all renderer returns."
  );
  assert(
    storeJs.includes('"returnSourceQuantitySummary"')
      && storeJs.includes("function returnSourceQuantitySummaryFromDb(db")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes('module === "returnSourceQuantitySummary"')
      && storeJs.includes("idx_return_source_order_no")
      && storeJs.includes("idx_return_item_return_id")
      && appJs.includes("function returnedQuantityMapFromSummary(rows = [])")
      && appJs.includes("function validateReturnQuantityAgainstSourceMap(record, sourceOrder, returnedMap = {})")
      && topLevelFunctionBody(appJs, "validateReturnAgainstSourceWithDatabase").includes('module: "returnSourceQuantitySummary"')
      && topLevelFunctionBody(appJs, "validateReturnAgainstSourceWithDatabase").includes("queryDatabaseStats")
      && topLevelFunctionBody(appJs, "validateReturnAgainstSourceWithDatabase").includes("excludeReturnNo")
      && topLevelFunctionBody(appJs, "validateReturnAgainstSourceWithDatabase").includes("if (window.desktopAPI && !state.fullDataLoaded)")
      && !topLevelFunctionBody(appJs, "validateReturnAgainstSourceWithDatabase").includes('queryAllDatabaseListRows("returnService"')
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("await validateReturnAgainstSourceWithDatabase"),
    "Return source quantity validation should use a SQLite aggregate for the selected source order instead of loading every linked return payload into the renderer."
  );
  assert(
    appJs.includes("async function deleteRowDetailFromDatabase(mod, row)")
      && topLevelFunctionBody(appJs, "deleteRowDetailFromDatabase").includes('queryDatabaseDetail({ module: "orders", businessNo: row.orderNo })')
      && topLevelFunctionBody(appJs, "deleteRowDetailFromDatabase").includes('queryDatabaseDetail({ module: "returns", businessNo: row.returnNo })')
      && topLevelFunctionBody(appJs, "deleteRowDetailFromDatabase").includes('queryDatabaseDetail({ module: "sampleRecords", businessNo: row.sampleNo })')
      && topLevelFunctionBody(appJs, "deleteRowDetailFromDatabase").includes("inventoryMoveDetailFromDatabase(row)")
      && topLevelFunctionBody(appJs, "deleteRowDetailFromDatabase").includes("if (!result?.row && !state.fullDataLoaded) throw")
      && topLevelFunctionBody(appJs, "deleteRow").includes("row = await deleteRowDetailFromDatabase(mod, row)")
      && topLevelFunctionBody(appJs, "deleteRow").includes("数据库删除详情查询失败")
      && topLevelFunctionBody(appJs, "deleteRowViaDatabase").includes("row = await deleteRowDetailFromDatabase(mod, row)"),
    "Delete actions for large paged tables should fetch one SQLite detail row before local validation, mutation, and stock-warning follow-up."
  );
  assert(
    appJs.includes("function currentRenderedTableRows(mod)")
      && appJs.includes("function batchDeleteRowsForModule(mod)")
      && topLevelFunctionBody(appJs, "renderTable").includes("state.tableVisibleRows")
      && topLevelFunctionBody(appJs, "batchDeleteRowsForModule").includes("currentRenderedTableRows(mod)")
      && !topLevelFunctionBody(appJs, "batchDeleteRowsForModule").includes("renderedRows.length")
      && topLevelFunctionBody(appJs, "batchDeleteCurrentRows").includes("batchDeleteRowsForModule(mod)")
      && !topLevelFunctionBody(appJs, "batchDeleteCurrentRows").includes("uniqueDeleteRows(mod, filteredRows(mod))"),
    "Batch delete on database-paged tables should use the currently rendered page rows instead of scanning full renderer-filtered rows."
  );
  assert(
    topLevelFunctionBody(appJs, "queryAllDatabaseListRows").includes("maxPages")
      && topLevelFunctionBody(appJs, "queryAllDatabaseListRows").includes("maxRows")
      && !topLevelFunctionBody(appJs, "queryAllDatabaseListRows").includes("page <= 200"),
    "Database all-page helpers should not silently truncate exports or detail aggregations at a hard-coded 200 pages."
  );
  assert(
    topLevelFunctionBody(appJs, "queryDbPagedRows").includes("summary: result.summary || null")
      && topLevelFunctionBody(appJs, "renderTableAndStats").includes("renderStats(mod, dbPageInfo)"),
    "Database-paged list modules should pass SQLite summary payloads into stat panels instead of recomputing summaries from renderer arrays."
  );
  assert(
    appJs.includes("function renderDatabaseQueryFailure(mod, error, kind = \"list\")")
      && topLevelFunctionBody(appJs, "queryDbPagedRows").includes("包含不支持的数据库筛选项")
      && topLevelFunctionBody(appJs, "renderTableAndStats").includes("renderDatabaseQueryFailure(mod, error, \"list\")")
      && topLevelFunctionBody(appJs, "renderTableAndStats").includes("renderDatabaseQueryFailure(mod, error, \"stats\")")
      && !topLevelFunctionBody(appJs, "renderTableAndStats").includes("falling back to memory"),
    "Database-backed large pages should show a database query error instead of falling back to renderer full-state scans."
  );
  assert(
    appJs.includes("function normalizeDbBooleanFilterValue(value)")
      && [
        ["goodsManage", "颜色", "color"], ["goodsManage", "尺寸", "size"],
        ["goodsManage", "库存报警", "stockWarn"], ["goodsManage", "是否宣传", "promoted"],
        ["inventoryMaintain", "请输入负责人", "owner"], ["inventoryMaintain", "选择月", "month"],
        ["userManage", "请选择", "status"], ["roleManage", "请选择", "scope"], ["configManage", "请选择", "type"]
      ].every(([module, label, expected]) => actualDbFilterKey(appJs, module, label) === expected)
      && topLevelFunctionBody(appJs, "filterInputType").includes('label.includes("选择月")')
      && topLevelFunctionBody(appJs, "dbListFiltersForModule").includes("normalizeDbBooleanFilterValue(value)")
      && topLevelFunctionBody(appJs, "dbListFiltersForModule").includes('value.includes("退货")')
      && topLevelFunctionBody(appJs, "dbListFiltersForModule").includes('value.includes("佣金")')
      && storeJs.includes("function booleanFilterValue(value)")
      && topLevelFunctionBody(storeJs, "booleanFilterValue").includes('"是"')
      && topLevelFunctionBody(storeJs, "booleanFilterValue").includes('"否"')
      && topLevelFunctionBody(storeJs, "listPayloadTableFromDb").includes("booleanFilterValue(filters.stockWarn)")
      && topLevelFunctionBody(storeJs, "listPayloadTableFromDb").includes("booleanFilterValue(filters.promoted)")
      && topLevelFunctionBody(storeJs, "listCustomerSummaryFromDb").includes("booleanFilterValue(filters.hasArrears)"),
    "Database-backed list filters should recognize normal Chinese labels and yes/no values instead of falling back to broken renderer filtering or empty SQL predicates."
  );
  assert(
    appJs.includes("function databaseSuggestionSourceModule(mod, label)")
      && topLevelFunctionBody(appJs, "databaseSuggestionSourceModule").includes('return "customerManage"')
      && topLevelFunctionBody(appJs, "databaseSuggestionSourceModule").includes('return "salesRepManage"')
      && topLevelFunctionBody(appJs, "databaseSuggestionSourceModule").includes('return "goodsMaintain"')
      && topLevelFunctionBody(appJs, "databaseSuggestionSourceModule").indexOf('return "salesRepManage"') < topLevelFunctionBody(appJs, "databaseSuggestionSourceModule").indexOf("DB_PAGED_TABLE_MODULES.has")
      && topLevelFunctionBody(appJs, "filterSuggestions").indexOf('key === "salesRep"') < topLevelFunctionBody(appJs, "filterSuggestions").indexOf("canHydrateDatabaseFilterSuggestions")
      && topLevelFunctionBody(appJs, "canHydrateDatabaseFilterSuggestions").includes("databaseSuggestionSourceModule")
      && topLevelFunctionBody(appJs, "hydrateDatabaseFilterSuggestions").includes("const sourceModule = databaseSuggestionSourceModule(mod, label)")
      && topLevelFunctionBody(appJs, "hydrateDatabaseFilterSuggestions").includes("hydrateDatabaseSuggestionValues(sourceModule"),
    "Stats-page filter suggestions should hydrate from SQLite source modules instead of falling back to renderer full arrays."
  );
  assert(
    appJs.includes("async function reportDefinitionRows(definition, options = {})")
      && appJs.includes("async function reportWorkbookSheet(definition)")
      && appJs.includes("function reportWorkbookQuerySheet(definition)")
      && appJs.includes("function reportDatabaseExportSource(definition)")
      && appJs.includes("function renderReportCard(definition)")
      && topLevelFunctionBody(appJs, "refreshReportCardPreview").includes("page: draft.previewPage")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("options.page")
      && topLevelFunctionBody(appJs, "databaseStatsReportRows").includes("options.page")
      && topLevelFunctionBody(appJs, "exportReportDefinitions").includes("exportReportWorkbookFromDatabase")
      && topLevelFunctionBody(appJs, "exportReportDefinitions").indexOf("exportReportWorkbookFromDatabase") < topLevelFunctionBody(appJs, "exportReportDefinitions").indexOf("reportWorkbookSheet")
      && topLevelFunctionBody(appJs, "exportReportDefinitions").includes("if (querySheets.length !== definitions.length)")
      && topLevelFunctionBody(appJs, "exportReportDefinitions").includes("window.desktopAPI?.queryDatabaseList || window.desktopAPI?.queryDatabaseStats")
      && topLevelFunctionBody(appJs, "exportReportDefinitions").indexOf("window.desktopAPI?.queryDatabaseList || window.desktopAPI?.queryDatabaseStats") < topLevelFunctionBody(appJs, "exportReportDefinitions").indexOf("reportWorkbookSheet")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("options.exportAll && window.desktopAPI?.queryDatabaseList && !state.fullDataLoaded")
      && topLevelFunctionBody(appJs, "databaseStatsReportRows").includes("options.exportAll && window.desktopAPI?.queryDatabaseStats && !state.fullDataLoaded")
      && topLevelFunctionBody(appJs, "exportReportDefinitions").includes("return;")
      && preloadJs.includes("exportReportWorkbookFromDatabase")
      && mainJs.includes("app:export-report-workbook-from-database")
      && mainJs.includes("async function queryReportExportPage(query, page, pageSize, session)")
      && mainJs.includes("async function writeDatabaseReportWorkbookXml")
      && mainJs.includes("async function writeDatabaseReportSheet")
      && topLevelFunctionBody(mainJs, "writeDatabaseReportSheet").includes("REPORT_EXPORT_PAGE_SIZE")
      && topLevelFunctionBody(mainJs, "writeDatabaseReportSheet").includes("result = await queryReportExportPage(sheet.query, page, REPORT_EXPORT_PAGE_SIZE, session)")
      && topLevelFunctionBody(mainJs, "queryReportExportPage").includes("scopedDatabaseOptions(currentSession")
      && topLevelFunctionBody(mainJs, "queryReportExportPage").includes('typeof session === "function"')
      && topLevelFunctionBody(mainJs, "writeDatabaseReportSheet").includes("groupedRowWriter")
      && topLevelFunctionBody(mainJs, "writeDatabaseReportSheet").includes("layout.xmlRow")
      && rendererBootstrapCoverageModules?.[1]?.includes('"reportStats"')
      && !topLevelFunctionBody(appJs, "renderReportStatsPage").includes("Promise.all(definitions")
      && topLevelFunctionBody(appJs, "renderReportStatsPage").includes("selectReportForPreview(active.id)")
      && topLevelFunctionBody(appJs, "renderTableAndStats").includes("await renderReportStatsPage(renderToken, expectedModuleId)"),
    "Report preview should stay lightweight and report export should stream paged SQLite rows in the main process instead of sending full rows through the renderer."
  );
  const reportExportSchema = mainJs.match(/const\s+REPORT_EXPORT_QUERY_COLUMNS\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/);
  assert(
    reportExportSchema?.[1]?.includes('"list:financialAdjustments"')
      && reportExportSchema?.[1]?.includes('"list:orderTrash"')
      && reportExportSchema?.[1]?.includes('"list:returnAssociations"')
      && !reportExportSchema?.[1]?.includes("userManage")
      && mainJs.includes("function validateReportExportWorkbook(workbook = {})")
      && topLevelFunctionBody(mainJs, "validateReportExportWorkbook").includes("reportExportSchemaForQuery")
      && topLevelFunctionBody(mainJs, "queryReportExportPage").includes("reportExportSchemaForQuery({ kind, module })"),
    "Database report export must enforce a main-process module and column allow-list so report permission cannot export administrative or sensitive fields."
  );
  assert(
    appJs.includes('id: "orderTrashReport"')
      && appJs.includes('id: "financialAdjustmentReport"')
      && appJs.includes('id: "returnAssociationPendingReport"')
      && appJs.includes('databaseListReportRows("financialAdjustments"')
      && appJs.includes('databaseListReportRows("returnAssociations"'),
    "Report statistics should cover order trash, lifecycle financial adjustments, and pending historical return associations."
  );
  assert(
    !storeJs.includes("commissionBase: Math.max(0")
      && !storeJs.includes("performanceAmount: Math.max(0")
      && !storeJs.includes("MAX(0, paidAmount + commissionBalance - returnsAmount)")
      && !topLevelFunctionBody(appJs, "netCommissionBase").includes("Math.max")
      && !topLevelFunctionBody(appJs, "customerCommissionAmountForPayments").includes("Math.max")
      && !topLevelFunctionBody(appJs, "salesRepStatsRows").includes("commissionAmount: Math.max"),
    "Commission and sales-representative reports must preserve negative lifecycle adjustments instead of silently clamping them to zero."
  );
  assert(
    reportIds.length > 0 && missingReportDatabaseExports.length === 0,
    "Every report definition should have a SQLite export source so desktop exports never fall back to renderer full-state workbook assembly.",
    missingReportDatabaseExports
  );
  assert(
    appJs.includes("async function databaseListReportRows(moduleId, filters = {}, options = {})")
      && appJs.includes("async function databaseStatsReportRows(moduleId, reportFilters = {}, statsFilters = {}, options = {})")
      && appJs.includes("function databaseReportStatsFilters(moduleId, filters = {})")
      && appJs.includes("async function databaseOrderItemReportRows(filters = {}, options = {})")
      && appJs.includes("async function databasePaymentReportRows(filters = {}, options = {})")
      && appJs.includes('databaseListReportRows("orderManage"')
      && appJs.includes('databaseOrderItemReportRows(reportDraft("orderItems").filters, options)')
      && appJs.includes('databasePaymentReportRows(reportDraft("paymentFlow").filters, options)')
      && appJs.includes('databaseListReportRows("arrearsOrder"')
      && appJs.includes('databaseListReportRows("returnService"')
      && appJs.includes('databaseListReportRows("inventoryMaintain"')
      && appJs.includes('databaseListReportRows("inventoryMoveDetails"')
      && appJs.includes('databaseListReportRows("sampleItemDetails"')
      && appJs.includes('databaseStatsReportRows("dailySales"')
      && appJs.includes('databaseStatsReportRows("customerAccounts"')
      && appJs.includes('databaseStatsReportRows("commissionStats"')
      && appJs.includes('databaseStatsReportRows("salesRepStats"')
      && appJs.includes('databaseStatsReportRows("inventoryWarn"')
      && appJs.includes('databaseStatsReportRows("inventorySituation"'),
    "High-volume report definitions should use SQLite list/stats queries instead of renderer full-state scans."
  );
  assert(
    topLevelFunctionBody(appJs, "databaseStatsReportRows").includes("databaseReportStatsFilters(moduleId, reportFilters)")
      && topLevelFunctionBody(appJs, "databaseStatsReportRows").includes("options.page")
      && topLevelFunctionBody(appJs, "databaseStatsReportRows").includes("pageSize: previewLimit")
      && storeJs.includes("function filterStatsRowsByProduct(rows = [], filters = {})")
      && storeJs.includes("filterStatsRowsByProduct(rows.sort")
      && storeJs.includes("function inventoryWarnStatsFromDb(db, filters = {})")
      && storeJs.includes("function inventorySituationStatsFromDb(db, filters = {})"),
    "Stats report preview should pass report filters and preview pagination into SQLite stats queries."
  );
  assert(
    rendererBootstrapCoverageModules?.[1]?.includes('"dataManage"')
      && topLevelFunctionBody(appJs, "renderDataManagementPage").includes("dataManagementSummaryItems()")
      && topLevelFunctionBody(appJs, "dataManagementSummaryItems").includes('runtimeDataCount("orders")')
      && topLevelFunctionBody(appJs, "runtimeDataCount").includes("state.data?.counts?.[key]")
      && topLevelFunctionBody(appJs, "runtimeDataCount").includes("!state.fullDataLoaded"),
    "Data management should render from lightweight bootstrap counts instead of forcing full business arrays."
  );
  assert(
    appJs.includes("function createDatabaseHealthCard()")
      && appJs.includes("async function runDatabaseHealthCheck(options = {})")
      && appJs.includes("async function exportDatabaseHealthReport()")
      && appJs.includes("async function rebuildRelationalDatabaseCache()")
      && appJs.includes("async function mutateRefreshRelationalCache()")
      && topLevelFunctionBody(appJs, "runDatabaseHealthCheck").includes("window.desktopAPI.checkDatabaseHealth(options)")
      && topLevelFunctionBody(appJs, "exportDatabaseHealthReport").includes("window.desktopAPI.exportDatabaseHealthReport()")
      && topLevelFunctionBody(appJs, "createDatabaseHealthCard").includes("exportDatabaseHealthReport")
      && topLevelFunctionBody(appJs, "createDatabaseHealthCard").includes("数据库体检")
      && topLevelFunctionBody(appJs, "createDatabaseHealthCard").includes("runDatabaseHealthCheck({ analyze: true })")
      && topLevelFunctionBody(appJs, "createDatabaseHealthCard").includes("rebuildRelationalDatabaseCache")
      && topLevelFunctionBody(appJs, "mutateRefreshRelationalCache").includes('action: "refresh-relational-cache"')
      && topLevelFunctionBody(appJs, "rebuildRelationalDatabaseCache").includes("await mutateRefreshRelationalCache()")
      && topLevelFunctionBody(appJs, "rebuildRelationalDatabaseCache").includes("await runDatabaseHealthCheck()")
      && topLevelFunctionBody(mainJs, "mutationResponse").includes('mutationDescriptor(action)?.response === "delta"')
      && mainJs.includes('const result = { rebuiltAt: new Date().toISOString() };')
      && topLevelFunctionBody(appJs, "renderDataManagementPage").includes("createDatabaseHealthCard()")
      && stylesCss.includes(".data-management-card.health")
      && stylesCss.includes(".database-health-metrics")
      && stylesCss.includes(".database-health-actions"),
    "Data management should expose a database health-check card backed by the main-process SQLite health IPC."
  );
  assert(
    topLevelFunctionBody(storeJs, "listMobileCustomersFromDb").includes("customer_arrears_summary")
      && topLevelFunctionBody(storeJs, "listMobileCustomersFromDb").includes("recentByCustomer")
      && /customer_key\s*=\s*\$customerKey/.test(topLevelFunctionBody(storeJs, "listMobileCustomersFromDb"))
      && topLevelFunctionBody(storeJs, "listMobileCustomersFromDb").includes("LIMIT 5")
      && topLevelFunctionBody(storeJs, "listMobileCustomersFromDb").includes("customer.lastOrderNo = text(latest?.orderNo)")
      && !topLevelFunctionBody(storeJs, "listMobileCustomersFromDb").includes("ROW_NUMBER() OVER"),
    "Mobile customer summaries should use the arrears summary and indexed five-row lookups for only the current page customers."
  );
  assert(
    storeJs.includes("function quoteSqlIdentifier(value)")
      && topLevelFunctionBody(storeJs, "listCustomerSummaryFromDb").includes("CREATE TEMP TABLE")
      && topLevelFunctionBody(storeJs, "listCustomerSummaryFromDb").includes("DROP TABLE IF EXISTS")
      && !topLevelFunctionBody(storeJs, "listCustomerSummaryFromDb").includes("FROM (${summarySql}) c"),
    "Customer/account summary pages should materialize the expensive customer summary once per query instead of repeating the same aggregate CTE for total, stats, sales rep counts, and rows."
  );
  assert(
    storeJs.includes("function merchandisingStatsPagedFromDb(db, filters = {}, options = {})")
      && storeJs.includes("function createMerchandisingStatsTempTable(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "merchandisingStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "merchandisingStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("merchandisingStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("merchandisingStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("merchandisingStatsFromDb(sqlite.db, options.filters || {})"),
    "Merchandising stats page requests should use SQLite temp aggregation with SQL-side row numbering instead of building every SKU row in the main process before slicing."
  );
  assert(
    storeJs.includes("function salesRankingStatsPagedFromDb(db, filters = {}, options = {})")
      && storeJs.includes("function createSalesRankingStatsTempTable(db, filters = {})")
      && topLevelFunctionBody(storeJs, "salesRankingStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "salesRankingStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "salesRankingStatsPagedFromDb").includes("rank")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("salesRankingStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("salesRankingStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("salesRankingStatsFromDb(sqlite.db, options.filters || {})"),
    "Sales ranking page requests should use SQLite temp aggregation and SQL-side row numbering while preserving rank values from the full period."
  );
  assert(
    storeJs.includes("function inventorySituationStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "createInventorySituationStatsTempTables").includes("CREATE TEMP TABLE ${rawTable} AS")
      && topLevelFunctionBody(storeJs, "createInventorySituationStatsTempTables").includes("FROM goods g")
      && topLevelFunctionBody(storeJs, "inventorySituationStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "inventorySituationStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "inventorySituationStatsPagedFromDb").includes("JOIN ${pageTable}")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("inventorySituationStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("inventorySituationStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("inventorySituationStatsFromDb(sqlite.db, options.filters || {})"),
    "Inventory situation page requests should use SQLite temp aggregation and SQL-side row numbering instead of building every inventory row in the main process before slicing."
  );
  assert(
    storeJs.includes("function customerArrearsStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "customerArrearsStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "customerArrearsStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "customerArrearsStatsPagedFromDb").includes("filtered AS")
      && topLevelFunctionBody(storeJs, "customerArrearsStatsPagedFromDb").includes("$arrearsSalesRep")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes('"customerArrears"')
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.salesRep = value")
      && topLevelFunctionBody(storeJs, "customerArrearsStatsPagedFromDb").includes("SUM(arrears) AS arrears")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("customerArrearsStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("customerArrearsStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("customerArrearsStatsFromDb(sqlite.db, options.filters || {})"),
    "Customer arrears page requests should use SQLite-side grouped pagination while keeping summaries over all filtered arrears rows."
  );
  assert(
    storeJs.includes("function yearPurchaseRankingStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "yearPurchaseRankingStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "yearPurchaseRankingStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "yearPurchaseRankingStatsPagedFromDb").includes("filtered AS")
      && topLevelFunctionBody(storeJs, "yearPurchaseRankingStatsPagedFromDb").includes("$purchaseSalesRep")
      && topLevelFunctionBody(storeJs, "yearPurchaseRankingStatsFromDb").includes("filterYearPurchaseRankingRows(rows, filters)")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes('"yearPurchaseRanking"')
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.salesRep = value")
      && topLevelFunctionBody(storeJs, "yearPurchaseRankingStatsPagedFromDb").includes("SUM(orderAmount) AS orderAmount")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("yearPurchaseRankingStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("yearPurchaseRankingStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("yearPurchaseRankingStatsFromDb(sqlite.db, options.filters || {})"),
    "Customer purchase ranking page requests should filter and paginate in SQLite while keeping ranking summaries over all filtered rows."
  );
  assert(
    storeJs.includes("function customerAccountStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "customerAccountStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "customerAccountStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "customerAccountStatsPagedFromDb").includes("currentArrears: dailySalesSummaryFromDb(db, filters).currentArrears")
      && topLevelFunctionBody(storeJs, "customerAccountStatsPagedFromDb").includes("$accountExactSalesRep")
      && topLevelFunctionBody(storeJs, "customerAccountStatsPagedFromDb").includes("SUM(pastPayment) AS pastPayment")
      && topLevelFunctionBody(storeJs, "customerAccountStatsPagedFromDb").includes("$accountSalesRep")
      && topLevelFunctionBody(storeJs, "customerAccountStatsFromDb").includes("filterCustomerStatsRowsByCustomerAndSalesRep(rows, filters)")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes('"customerAccounts"')
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.salesRep = value")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("customerAccountStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("customerAccountStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("customerAccountStatsFromDb(sqlite.db, options.filters || {})"),
    "Customer account stats page requests should filter and paginate in SQLite while keeping account summaries over all filtered rows."
  );
  assert(
    storeJs.includes("function commissionStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "commissionStatsPagedFromDb").includes("commissionLedgerStatsQueryFromDb(db, filters, options)")
      && topLevelFunctionBody(storeJs, "commissionStatsFromDb").includes("commissionLedgerStatsQueryFromDb(db, filters, { unpaged: true })")
      && topLevelFunctionBody(storeJs, "commissionLedgerStatsQueryFromDb").includes("customer_commission_ledger")
      && topLevelFunctionBody(storeJs, "commissionLedgerStatsQueryFromDb").includes("WITH RECURSIVE")
      && topLevelFunctionBody(storeJs, "commissionLedgerStatsQueryFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "commissionLedgerStatsQueryFromDb").includes("settlement_filtered AS")
      && topLevelFunctionBody(storeJs, "commissionLedgerStatsQueryFromDb").includes("settlementStatus LIKE $commissionLedgerSettlementStatus")
      && !topLevelFunctionBody(storeJs, "commissionLedgerStatsQueryFromDb").includes("customer_commission_settlement")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("commissionStatsPagedFromDb(sqlite.db, filters, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("commissionLedgerStatsQueryFromDb(sqlite.db, filters, { unpaged: true })")
      && !topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("commissionStatsFromSummaryDb")
      && !topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("!text(filters.settlementStatus || filters.status)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("commissionStatsPagedFromDb(sqlite.db, filters, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("commissionLedgerStatsQueryFromDb(sqlite.db, filters, { unpaged: true })"),
    "Commission stats page requests, including settlement-status filters, should use SQLite-side grouped pagination while keeping commission summaries over all filtered rows."
  );
  assert(
    storeJs.includes("function salesRepStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "salesRepStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "salesRepStatsPagedFromDb").includes("WHERE id > $offset AND id <= $end")
      && topLevelFunctionBody(storeJs, "salesRepStatsPagedFromDb").includes("SUM(commissionAmount) OVER () AS __commissionAmount")
      && topLevelFunctionBody(storeJs, "salesRepStatsPagedFromDb").includes("commissionAmount: number(summaryRow.__commissionAmount)")
      && topLevelFunctionBody(storeJs, "salesRepStatsPagedFromDb").includes("commissionRates")
      && topLevelFunctionBody(storeJs, "salesRepStatsSearchValue").includes("filters.salesRep")
      && topLevelFunctionBody(storeJs, "salesRepStatsPagedFromDb").includes("salesRepStatsSearchValue(filters)")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes('mod.id === "salesRepStats"')
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.salesRep = value")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("salesRepStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("salesRepStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("salesRepStatsFromDb(sqlite.db, options.filters || {})"),
    "Sales representative stats page requests should filter and paginate in SQLite while preserving commission-rate snapshot display data."
  );
  assert(
    storeJs.includes("function inventoryWarnStatsPagedFromDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "inventoryWarnStatsPagedFromDb").includes("ROW_NUMBER() OVER")
      && topLevelFunctionBody(storeJs, "inventoryWarnStatsPagedFromDb").includes("WHERE rowNo > $offset AND rowNo <= $end")
      && topLevelFunctionBody(storeJs, "inventoryWarnStatsPagedFromDb").includes("SUM(COALESCE(stock, 0) * COALESCE(price, 0))")
      && topLevelFunctionBody(storeJs, "inventoryWarnStatsPagedFromDb").includes("money_sum(money_rate(price,CAST(stock AS TEXT)))")
      && topLevelFunctionBody(storeJs, "appendInventoryWarnFilters").includes("category_tree")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.categoryId = value")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.size = value")
      && topLevelFunctionBody(appJs, "dbSupportedStatsFilters").includes("filters.color = value")
      && topLevelFunctionBody(appJs, "dbStatsClientFilterEntries").includes('"统计方式"')
      && topLevelFunctionBody(appJs, "dbStatsClientFilterEntries").includes('"开始日期"')
      && topLevelFunctionBody(appJs, "dbStatsFiltersForModule").includes('"统计周期"')
      && topLevelFunctionBody(appJs, "merchandisingPeriodValue").includes('"开始日期"')
      && topLevelFunctionBody(appJs, "queryDbStatsRows").includes("DB_PAGED_STATS_MODULES.has(mod.id)")
      && topLevelFunctionBody(appJs, "queryDbStatsRows").includes("if (databaseFilterInfo.blockers.length)")
      && topLevelFunctionBody(appJs, "queryDbStatsRows").includes("不支持的数据库统计筛选项")
      && !topLevelFunctionBody(appJs, "queryDbStatsRows").includes("statRows.filter")
      && appJs.match(/const\s+DB_PAGED_STATS_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/)?.[1]?.includes('"inventoryWarn"')
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("inventoryWarnStatsPagedFromDb(sqlite.db, options.filters || {}, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("inventoryWarnStatsPagedFromDb(sqlite.db, options.filters || {}, options)") < topLevelFunctionBody(storeJs, "runDatabaseQuery").indexOf("inventoryWarnStatsFromDb(sqlite.db, options.filters || {})"),
    "Inventory warning page requests should use SQLite-side filtering and pagination instead of returning all low-stock goods to the renderer."
  );
  assert(
    storeJs.includes("function dailySalesFromSummaryDb(db, filters = {}, options = {})")
      && topLevelFunctionBody(storeJs, "dailySalesFromSummaryDb").includes("daily_financial_summary")
      && topLevelFunctionBody(storeJs, "dailySalesFromSummaryDb").includes("databaseStatsResult")
      && storeJs.includes("function rebuildPeriodSummaries(db, affected = null)")
      && topLevelFunctionBody(storeJs, "rebuildPeriodSummaries").includes("INSERT INTO daily_financial_summary")
      && appJs.match(/const\s+DB_PAGED_STATS_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/)?.[1]?.includes('"dailySales"')
      && topLevelFunctionBody(appJs, "dailySalesCards").includes("dbSummary ? Number(dbSummary.orderAmount || 0)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("dailySalesFromSummaryDb(sqlite.db, filters, options)")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("dailySalesStatsPagedFromDb(sqlite.db, filters, options)"),
    "Daily sales page requests should use the transactionally maintained SQLite summary and full-period totals."
  );
  assert(
    appJs.includes("function reportRowsWithTotal(rows = [], total = rows.length)")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("previewLimit")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("window.desktopAPI.queryDatabaseList({ module: moduleId")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("const databasePageSize = previewLimit || DEFAULT_TABLE_PAGE_SIZE;")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("pageSize: databasePageSize")
      && topLevelFunctionBody(appJs, "databaseListReportRows").includes("options.exportAll && window.desktopAPI?.queryDatabaseList && !state.fullDataLoaded")
      && !topLevelFunctionBody(appJs, "databaseListReportRows").includes("const filtered = applyReportFilters(rows")
      && !topLevelFunctionBody(appJs, "databaseStatsReportRows").includes("const filtered = applyReportFilters(rows")
      && topLevelFunctionBody(appJs, "refreshReportCardPreview").includes("previewLimit:")
      && topLevelFunctionBody(appJs, "refreshReportCardPreview").includes("reportRowsTotal(rows)"),
    "Report preview should request only the preview page from SQLite and should not re-filter that page in the renderer; full export should stream from the main-process database path."
  );
  assert(
    storeJs.includes("const DB_SUGGESTION_FIELD_COLUMNS = {")
      && storeJs.includes("function listSuggestionsFromDb(db, module, options = {})")
      && topLevelFunctionBody(storeJs, "runDatabaseQuery").includes("listSuggestionsFromDb(sqlite.db, module, options)")
      && topLevelFunctionBody(appJs, "filterSuggestions").includes("if (canHydrateDatabaseFilterSuggestions(mod, label)) return [];")
      && topLevelFunctionBody(appJs, "filterSuggestions").includes("DB_PAGED_TABLE_MODULES.has(mod?.id) || DB_STATS_TABLE_MODULES.has(mod?.id)")
      && topLevelFunctionBody(appJs, "hydrateDatabaseSuggestionValues").includes("suggest: true")
      && topLevelFunctionBody(appJs, "createFilterSuggestionInput").includes("attachDatabaseFilterSuggestions(mod, label, input)"),
    "High-volume filter suggestions should use SQLite DISTINCT suggestion queries instead of renderer full-state scans."
  );
  assert(
    actualDbFilterKey(appJs, "goodsManage", "legacy-size-label", (label) => label === "legacy-size-label" ? "尺寸" : label) === "size",
    "Database filter-key mapping should consider normalized display labels so mojibake source labels still map to SQLite filters."
  );
  const databaseSuggestionFieldsBody = topLevelFunctionBody(appJs, "databaseSuggestionFieldsForLabel");
  assert(
    databaseSuggestionFieldsBody.includes('key === "color"')
      && databaseSuggestionFieldsBody.includes('key === "size"')
      && databaseSuggestionFieldsBody.includes('key === "status"')
      && databaseSuggestionFieldsBody.includes('key === "inventoryStatus"')
      && databaseSuggestionFieldsBody.includes('key === "sourceType"'),
    "Renderer filter suggestions for goods/history/inventory color, size, status, and source fields should hydrate from SQLite."
  );
  assert(
    appJs.includes("function reportDatabaseSuggestionConfig(definition, filter)")
      && topLevelFunctionBody(appJs, "reportFilterInput").includes("const dbSuggestion = reportDatabaseSuggestionConfig(definition, filter)")
      && topLevelFunctionBody(appJs, "reportFilterInput").includes("suggestions: dbSuggestion ? [] : filter.suggestions()")
      && topLevelFunctionBody(appJs, "reportFilterInput").includes("attachDatabaseSuggestionValues(")
      && topLevelFunctionBody(appJs, "reportFilterInput").includes("!dbSuggestion && filter.suggestions"),
    "Report filter suggestions should hydrate from SQLite instead of building large customer/sales/product option lists in the renderer."
  );
  assert(
    !MUTATION_DESCRIPTORS["desktop-commission-settle"]
      && MUTATION_DESCRIPTORS["desktop-commission-payable-settle"].execution === "commission"
      && MUTATION_DESCRIPTORS["desktop-commission-payable-settle"].response === "delta",
    "Legacy one-step commission settlement must stay retired; reviewed payable settlement is the only settlement mutation."
  );
  assert(
    MUTATION_DESCRIPTORS["refresh-relational-cache"].response === "bootstrap",
    "Relational cache refresh should return lightweight bootstrap instead of full state."
  );
  assert(
    [
      "mobile-order", "mobile-order-delete", "order-payment", "desktop-order-create", "desktop-order-save",
      "desktop-order-delete", "desktop-sales-rep-save", "desktop-return-save", "desktop-return-delete",
      "desktop-sample-save", "desktop-sample-delete", "desktop-inventory-save", "desktop-inventory-submit",
      "desktop-inventory-delete", "desktop-goods-save", "desktop-goods-delete", "desktop-goods-batch-update",
      "desktop-goods-import", "desktop-goods-order-sync"
    ].every((action) => MUTATION_DESCRIPTORS[action]?.response === "delta"),
    "Large order/return/sample/inventory/goods mutations should return delta responses instead of full state."
  );
  assert(
    MUTATION_DESCRIPTORS["desktop-sales-rep-save"].response === "delta",
    "Sales representative save should use delta responses rather than metadata-only bootstrap responses."
  );
  const mobileOrderJs = fs.readFileSync(path.join(cwd, "src", "shared", "mobile-order.js"), "utf8");
  assert(
    topLevelFunctionBody(mobileOrderJs, "createMobileOrder").includes("orderNo: order.orderNo")
      && topLevelFunctionBody(mobileOrderJs, "createMobileOrder").includes("stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)")
      && topLevelFunctionBody(mobileOrderJs, "deleteMobileOrder").includes("applyDesktopOrderDeleteMutation")
      && topLevelFunctionBody(mobileOrderJs, "applyDesktopOrderDeleteMutation").includes("goodsIds")
      && topLevelFunctionBody(mobileOrderJs, "applyDesktopOrderDeleteMutation").includes("stockHistoryIdsAddedSince(data, stockHistoryBeforeIds)"),
    "Mobile order create/delete mutations should expose affected order, goods, and stock-history rows for delta broadcasts."
  );
  const mobileServerJs = fs.readFileSync(path.join(cwd, "src", "mobile-server.js"), "utf8");
  assert(
    mobileServerJs.includes("queryDatabaseDetail")
      && mobileServerJs.includes('onQuery("detail", options, trustedContext)')
      && mobileServerJs.includes('queryDetail({ module: "orders", businessNo: orderNo })')
      && mobileServerJs.includes("if (!order && !detailQueriedFromDatabase)")
      && mobileServerJs.includes("res.assertMobileAuthorization = assertRequestCurrent")
      && mainJs.includes("queryDatabaseDetail,"),
    "Mobile order detail should use database single-row detail queries before falling back to in-memory orders."
  );
  assert(
    appJs.includes("function mergeBootstrapData(bootstrap = {}, options = {})")
      && appJs.includes("function applyDatabaseMutationResult(result)")
      && appJs.includes("mergeBootstrapData(result.bootstrap)"),
    "Renderer should merge lightweight bootstrap mutation responses."
  );
  assert(
    topLevelFunctionBody(appJs, "mergeBootstrapData").includes("state.data.counts = clone(bootstrap.counts)")
      && appJs.includes("function runtimeDataCount(key)")
      && topLevelFunctionBody(appJs, "dataManagementSummaryItems").includes('runtimeDataCount("orders")')
      && topLevelFunctionBody(appJs, "dataManagementSummaryItems").includes('runtimeDataCount("goods")'),
    "Renderer lightweight bootstrap counts should drive data-management totals without loading large tables."
  );
  assert(
    topLevelFunctionBody(appJs, "mergeBootstrapData").includes("state.data.businessYears = clone(bootstrap.businessYears)")
      && appJs.includes("function bootstrapFinancialYearOptions()")
      && appJs.includes("function lightweightFinancialYearOptions()")
      && topLevelFunctionBody(appJs, "lightweightFinancialYearOptions").includes("bootstrapFinancialYearOptions()")
      && topLevelFunctionBody(appJs, "lightweightFinancialYearOptions").includes("window.desktopAPI && !state.fullDataLoaded")
      && topLevelFunctionBody(appJs, "salesRankingYearOptions").includes("lightweightFinancialYearOptions()")
      && topLevelFunctionBody(appJs, "dailySalesYearOptions").includes("lightweightFinancialYearOptions()")
      && topLevelFunctionBody(appJs, "yearPurchaseYearOptions").includes("lightweightFinancialYearOptions()")
      && topLevelFunctionBody(appJs, "merchandisingYearOptions").includes("lightweightFinancialYearOptions()")
      && storeJs.includes("function businessYearOptionsFromDb(db)")
      && storeJs.includes("payload.businessYears"),
    "Financial year filter options should come from SQLite bootstrap metadata before falling back to full order scans."
  );
  assert(
    topLevelFunctionBody(appJs, "mergeBootstrapData").includes("state.data.businessPeriods = clone(bootstrap.businessPeriods)")
      && topLevelFunctionBody(appJs, "latestBusinessMonth").includes("state.data?.businessPeriods?.latestMonth")
      && topLevelFunctionBody(appJs, "latestBusinessDay").includes("state.data?.businessPeriods?.latestDay")
      && topLevelFunctionBody(appJs, "latestBusinessMonth").includes("if (window.desktopAPI && !state.fullDataLoaded) return nowDateTime().slice(0, 7);")
      && topLevelFunctionBody(appJs, "latestBusinessDay").includes("if (window.desktopAPI && !state.fullDataLoaded) return nowDateTime().slice(0, 10);")
      && topLevelFunctionBody(appJs, "reportBusinessDateRange").includes("state.data?.businessPeriods?.reportStartDay")
      && topLevelFunctionBody(appJs, "reportBusinessDateRange").includes("state.data?.businessPeriods?.reportEndDay")
      && topLevelFunctionBody(appJs, "reportBusinessDateRange").includes("if (window.desktopAPI && !state.fullDataLoaded)")
      && topLevelFunctionBody(appJs, "mergeBootstrapData").includes("state.data.historySourceTypes = clone(bootstrap.historySourceTypes)")
      && topLevelFunctionBody(appJs, "mergeBootstrapData").includes("state.data.auditActionTypes = clone(bootstrap.auditActionTypes)")
      && topLevelFunctionBody(appJs, "mergeBootstrapData").includes("state.data.latestAuditByAction = clone(bootstrap.latestAuditByAction)")
      && topLevelFunctionBody(appJs, "filterOptions").includes("state.data?.historySourceTypes?.[mod.id]")
      && topLevelFunctionBody(appJs, "filterOptions").includes("if (window.desktopAPI && !state.fullDataLoaded) return [{ value: \"\", label: \"来源类型\" }];")
      && topLevelFunctionBody(appJs, "filterOptions").includes("auditActionFilterValues().map")
      && topLevelFunctionBody(appJs, "auditActionFilterValues").includes("Array.isArray(state.data.auditActionTypes)")
      && topLevelFunctionBody(appJs, "auditActionFilterValues").includes("(state.data.auditLog || []).map(row => row.action)")
      && topLevelFunctionBody(appJs, "filterOptions").includes("auditActionDisplayLabel(value)")
      && topLevelFunctionBody(appJs, "mergeBootstrapData").includes('boundRuntimeCache("auditLog")')
      && topLevelFunctionBody(appJs, "defaultFilterValue").includes('mod.id === "dailySales"')
      && topLevelFunctionBody(appJs, "defaultFilterValue").includes("latestBusinessMonth().slice(0, 4)")
      && topLevelFunctionBody(appJs, "dbStatsFiltersForModule").includes("const defaultPeriod = latestBusinessMonth()")
      && topLevelFunctionBody(appJs, "renderDailySalesPanel").includes("const defaultPeriod = latestBusinessMonth()")
      && topLevelFunctionBody(appJs, "customerAccountDefaultPeriod").includes("latestBusinessDay()")
      && topLevelFunctionBody(appJs, "customerAccountDefaultPeriod").includes("latestBusinessMonth()")
      && topLevelFunctionBody(appJs, "yearPurchaseSelectedMonth").includes("latestBusinessMonth()")
      && topLevelFunctionBody(appJs, "yearPurchaseSelectedDate").includes("latestBusinessDay()")
      && topLevelFunctionBody(appJs, "defaultSalesRankingPeriod").includes("latestBusinessMonth()")
      && storeJs.includes("function businessPeriodSummaryFromDb(db)")
      && storeJs.includes("function historySourceTypesFromDb(db)")
      && storeJs.includes("payload.historySourceTypes = historySourceTypesFromDb(db)")
      && storeJs.includes("function auditActionTypesFromDb(db)")
      && storeJs.includes("payload.auditActionTypes = auditActionTypesFromDb(db)")
      && storeJs.includes("function latestAuditByActionFromDb(db)")
      && storeJs.includes("payload.latestAuditByAction = latestAuditByActionFromDb(db)")
      && storeJs.includes("reportStartDay")
      && storeJs.includes("reportEndDay")
      && storeJs.includes("payload.businessPeriods"),
    "Default business month/day/report-range filters should use SQLite bootstrap period metadata before scanning full business arrays."
  );
  assert(
    storeJs.includes("mobileEnabledCustomers")
      && storeJs.includes("mobileEnabledSalesReps")
      && appJs.includes("function mobileEnabledRuntimeCount(kind)")
      && appJs.includes('mobileEnabledRuntimeCount("customers")')
      && appJs.includes('mobileEnabledRuntimeCount("salesReps")'),
    "Mobile-order service counters should use SQLite bootstrap counts when full customer/sales data is not loaded."
  );
  const rendererDbStatsModules = appJs.match(/const\s+DB_STATS_TABLE_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const rendererPaginatedModules = appJs.match(/const\s+PAGINATED_TABLE_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const rendererPagedStatsModules = appJs.match(/const\s+DB_PAGED_STATS_MODULES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  const quotedSetValues = (match) => new Set((match?.[1] || "").match(/"([^"]+)"/g)?.map((item) => item.slice(1, -1)) || []);
  assert(
    rendererDbStatsModules && rendererDbStatsModules[1].includes('"customerArrears"'),
    "Customer arrears should use database aggregate stats instead of in-memory customer/order scans."
  );
  assert(
    topLevelFunctionBody(appJs, "renderCustomerArrearsSummary").includes("dbSummary ? Number(dbSummary.total || 0)")
      && topLevelFunctionBody(appJs, "renderCustomerArrearsSummary").includes("dbSummary ? Number(dbSummary.arrears || 0)"),
    "Customer arrears summary cards should use SQLite full-filter totals, not only the current paged rows."
  );
  assert(
    rendererDbStatsModules && rendererPaginatedModules && rendererPagedStatsModules
      && [...quotedSetValues(rendererDbStatsModules)]
        .filter((moduleId) => quotedSetValues(rendererPaginatedModules).has(moduleId))
        .every((moduleId) => quotedSetValues(rendererPagedStatsModules).has(moduleId)),
    "Every database-backed stats module that renders as a paginated table should request SQLite-side page payloads."
  );
  assert(
    appJs.includes("const DB_PAGED_STATS_MODULES = new Set([")
      && appJs.includes("useDatabasePage")
      && appJs.includes("function dbSupportedStatsFilters")
      && appJs.includes("databaseFilterInfo.blockers")
      && appJs.includes("databaseFilterInfo.filters")
      && appJs.includes("page: pager.page")
      && appJs.includes("pageSize: pager.pageSize")
      && storeJs.includes('const { databaseStatsResult } = require("./store/queries/result")')
      && queryResultJs.includes("function databaseStatsResult(rows = [], summary = {}, options = {})")
      && storeJs.includes("function filterStatsRowsBySearch(rows = [], filters = {}, fields = [])")
      && queryResultJs.includes("const pageRows = shouldPage ? rows.slice((page - 1) * pageSize, page * pageSize) : rows;")
      && storeJs.includes("...databaseStatsResult(rows, salesRankingSummary(rows), options)"),
    "Large SQLite stats tables should support database-side page payloads while keeping full-summary totals."
  );
  assert(
    rendererDbStatsModules && rendererDbStatsModules[1].includes('"salesRepStats"')
      && rendererPaginatedModules && rendererPaginatedModules[1].includes('"salesRepStats"'),
    "Sales representative commission stats should satisfy both pagination and database-stat gates."
  );
  assert(
    appJs.includes("if (dbSummary) cards[0][1] = Number(dbSummary.total || 0);"),
    "Default paged table stat cards should show the database total, not only the current page row count."
  );
  assert(
    appJs.includes("function applyDatabaseDelta(delta = {})")
      && appJs.includes("mergeRowsByField(\"orders\"")
      && appJs.includes("mergeRowsByField(\"returns\"")
      && appJs.includes("mergeRowsByField(\"sampleRecords\"")
      && appJs.includes("mergeRowsByField(\"inventoryMoves\"")
      && appJs.includes("mergeRowsById(\"customers\", customersDelta.upsert")
      && appJs.includes("prependRowsById(\"goodsPriceHistory\"")
      && appJs.includes("prependRowsById(\"auditLog\", delta.auditLog?.prepend)")
      && appJs.includes("applyRowOrderById(\"goods\"")
      && appJs.includes("applyDatabaseDelta(result.delta)"),
    "Renderer should merge large-table, customer-balance, and audit-log mutation deltas without requiring a full state response."
  );
  assert(
    mutationDeltaJs.includes("function appendAuditLogDelta(state, delta = {}, result = {}, beforeIds = null)")
      && mainJs.includes("activeMutationAuditLogBeforeIds = auditLogIdSet(currentState?.auditLog || [])")
      && mutationDeltaJs.includes("return appendAuditLogDelta(state, delta, result, auditLogBeforeIds);"),
    "Main-process delta mutations should include newly appended audit-log rows without falling back to bootstrap metadata."
  );
  assert(
    topLevelFunctionBody(mutationDeltaJs, "orderMutationDelta").includes("delta.customers = { upsert: customerRows }")
      && topLevelFunctionBody(mutationDeltaJs, "returnMutationDelta").includes("delta.customers = { upsert: customerRows }"),
    "Order payment/delete and return save/delete deltas should include affected customer rows so account balances stay current."
  );
  assert(
    appJs.includes("renderOrderManagePanels(mod, statRows, dbSummary)")
      && topLevelFunctionBody(appJs, "renderOrderManagePanels").includes("orderSummaryGrid(periodRows, periodReturns, realArrears, dbSummary)")
      && topLevelFunctionBody(appJs, "orderSummaryGrid").includes("dbSummary ? Number(dbSummary.orderAmount || 0)")
      && topLevelFunctionBody(appJs, "orderSummaryGrid").includes("dbSummary ? Number(dbSummary.returnsAmount || 0)")
      && storeJs.includes("returnsAmount: number(returnsSummary.returnsAmount)")
      && storeJs.includes("currentArrears"),
    "Order detail summary panels should use SQLite summary totals for orders, returns, and current arrears."
  );
  assert(
    appJs.includes("async function openDetailDialogWithDatabase(mod, row, options = {})")
      && appJs.includes("async function documentDetailRowFromDatabase(mod, row,")
      && topLevelFunctionBody(appJs, "openDetailDialogWithDatabase").includes("if (!detailRow) return showToast")
      && topLevelFunctionBody(appJs, "documentDetailRowFromDatabase").includes("if (row.detailsDeferred || !state.fullDataLoaded) return null")
      && topLevelFunctionBody(appJs, "documentDetailRowFromDatabase").includes("mergeDocumentDetailRow(row, result.row)")
      && topLevelFunctionBody(appJs, "mergeDocumentDetailRow").includes('detail.detailsDeferred === true')
      && appJs.includes('window.desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: row.orderNo })')
      && appJs.includes('window.desktopAPI.queryDatabaseDetail({ module: "returns", businessNo: row.returnNo })')
      && (appJs.match(/openDetailDialogWithDatabase\(/g) || []).length >= 3,
    "Desktop detail click paths should fetch a single database detail row before rendering order or return detail sheets."
  );
  assert(
    appJs.includes("async function printDocumentWithDatabase(mod, row)")
      && topLevelFunctionBody(appJs, "printDocumentWithDatabase").includes("documentDetailRowFromDatabase(mod, row)")
      && topLevelFunctionBody(appJs, "printDocumentWithDatabase").includes("if (!detailRow) return showToast")
      && appJs.includes("print.onclick = () => printDocumentWithDatabase(mod, row);")
      && appJs.includes('dom.modalBody.querySelector("#detailPrint").onclick = () => printDocumentWithDatabase(mod, row);')
      && !appJs.includes("print.onclick = () => printDocument(mod, row);"),
    "Desktop print paths should fetch a single SQLite detail row before printing instead of printing paged list payloads."
  );
  assert(
    appJs.includes("async function recordStockWarningsForOrderNo(orderNo)")
      && topLevelFunctionBody(appJs, "recordStockWarningsForOrderNo").includes('window.desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: target })')
      && topLevelFunctionBody(appJs, "recordStockWarningsForOrderNo").includes("if (!order && window.desktopAPI && !state.fullDataLoaded) return;"),
    "Order-number stock warning refreshes should prefer database detail queries."
  );
  assert(
    appJs.includes("async function openOrderCollectionDialogWithDatabase(order, options = {})")
      && appJs.includes('window.desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: order.orderNo })')
      && topLevelFunctionBody(appJs, "openOrderCollectionDialogWithDatabase").includes("if (order.detailsDeferred || !state.fullDataLoaded) return showToast")
      && topLevelFunctionBody(appJs, "openOrderCollectionDialogWithDatabase").includes("mergeDocumentDetailRow(order, result.row)")
      && topLevelFunctionBody(appJs, "openOrderCollectionDialogWithDatabase").includes("openOrderCollectionDialog(detailOrder, { skipLiveLookup: true, ...options, financeContext })")
      && topLevelFunctionBody(appJs, "openOrderCollectionDialog").includes("!window.desktopAPI?.queryDatabaseDetail")
      && appJs.includes("collect.onclick = () => openOrderCollectionDialogWithDatabase(row);"),
    "Desktop order collection should fetch a single database detail row before rendering the payment dialog."
  );
  assert(
    appJs.includes("function orderFromMutationResult(result, orderNo, fallback = null)")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("orderFromMutationResult(result, createdOrderNo, result?.result?.order || record)")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("orderFromMutationResult(result, savedOrderNo, result?.result?.order || record)")
      && topLevelFunctionBody(appJs, "openOrderEditor").includes("const stockSourceOrder = row?.id ? row : null;")
      && topLevelFunctionBody(appJs, "openOrderCollectionDialog").includes("orderFromMutationResult(paymentResult, order.orderNo, order)")
      && topLevelFunctionBody(appJs, "setupDebtRepaymentCard").includes("orderFromMutationResult(paymentResult, order.orderNo, order)"),
    "Payment flows should use mutation delta order rows instead of scanning the full order array after save."
  );
  assert(
    appJs.includes("async function openDebtRepaymentPanelWithDatabase(input)")
      && topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("debtPanelOrders(input, { skipLiveLookup: true })")
      && topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("lazyItems: true")
      && !topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("attachOrderItemsFromDatabase")
      && topLevelFunctionBody(appJs, "loadDebtOrderItems").includes('queryDatabaseDetail({ module: "orders", businessNo: text(order.orderNo) })')
      && !topLevelFunctionBody(appJs, "loadDebtOrderItems").includes('queryAllDatabaseListRows("orderItemDetails"')
      && !topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("queryDatabaseDetail")
      && appJs.includes("repay.onclick = () => openDebtRepaymentPanelWithDatabase([row]);"),
    "Desktop debt repayment should render SQLite debt-order summaries first and lazy-load visible order details."
  );
  assert(
    topLevelFunctionBody(appJs, "openPaymentDialog").includes("openOrderCollectionDialog(selectedOrder, { skipLiveLookup: true")
      && topLevelFunctionBody(appJs, "openPaymentDialog").includes("financePaymentContext().then")
      && topLevelFunctionBody(appJs, "openPaymentDialog").includes("sameOrder"),
    "Legacy payment dialog should render synchronously and hydrate finance linkage only when the untouched dialog still belongs to the selected order."
  );
  assert(
    appJs.includes("function attachSourceOrderForReturn(returnOrder, sourceOrder)")
      && topLevelFunctionBody(appJs, "applyReturnSourceOrderPricing").includes("const sourceOrder = sourceOrderForReturn(record);")
      && topLevelFunctionBody(appJs, "validateReturnAgainstSource").includes("const sourceOrder = sourceOrderForReturn(record);")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes('window.desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: orderNo })')
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("attachSourceOrderForReturn(record, sourceOrder);"),
    "Return registration should fetch and use a single database source-order detail for pricing and validation."
  );
  assert(
    appJs.includes("async function queryAllDatabaseListRows(module, filters = {}, options = {})")
      && !appJs.includes("queryCustomerDebtOrders")
      && !appJs.includes("openCustomerPaymentDialog")
      && appJs.includes("async function queryCustomerDebtOrderPage(customerName")
      && topLevelFunctionBody(appJs, "queryCustomerDebtOrderPage").includes('module: "arrearsOrder"')
      && topLevelFunctionBody(appJs, "queryCustomerDebtOrderPage").includes("pageSize")
      && topLevelFunctionBody(appJs, "openCustomerArrearsDetail").includes("queryCustomerDebtOrderPage(customer?.name")
      && topLevelFunctionBody(appJs, "openCustomerArrearsDetail").includes("pageInfo: dbPage")
      && topLevelFunctionBody(appJs, "openCustomerArrearsDetail").includes("if (window.desktopAPI && !state.fullDataLoaded) return;")
      && topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("lazyItems: true")
      && topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("debtPanelOrders(input, { skipLiveLookup: true })")
      && !topLevelFunctionBody(appJs, "openDebtRepaymentPanelWithDatabase").includes("attachOrderItemsFromDatabase")
      && appJs.includes("function setupDebtOrderItemLazyLoad(order)")
      && topLevelFunctionBody(appJs, "loadDebtOrderItems").includes('queryDatabaseDetail({ module: "orders", businessNo: text(order.orderNo) })')
      && !topLevelFunctionBody(appJs, "loadDebtOrderItems").includes('queryAllDatabaseListRows("orderItemDetails"')
      && topLevelFunctionBody(appJs, "setupDebtOrderItemLazyLoad").includes("IntersectionObserver"),
    "Customer arrears repayment should page debt orders and lazy-load each order detail instead of preloading every item."
  );
  assert(
    topLevelFunctionBody(storeJs, "listOrdersFromDb").includes("filters.exactCustomer")
      && topLevelFunctionBody(storeJs, "listOrdersFromDb").includes('column("customer_key")')
      && topLevelFunctionBody(storeJs, "listOrdersFromDb").includes("$exactCustomerKey"),
    "SQLite order list queries should support exact customer matching for customer debt drilldowns."
  );
  assert(
    topLevelFunctionBody(storeJs, "listOrdersFromDb").includes("filters.hasArrears")
      && topLevelFunctionBody(storeJs, "listOrdersFromDb").includes('column("arrears_amount")')
      && topLevelFunctionBody(storeJs, "listOrdersFromDb").includes('value === "yes"')
      && topLevelFunctionBody(storeJs, "listOrdersFromDb").includes('value === "no"'),
    "SQLite order list queries should apply the orderManage arrears yes/no filter in SQL."
  );
  assert(
    storeJs.includes("async function queryCustomerDeleteBlockReason(options = {})")
      && storeJs.includes("customerDeleteBlockReasonFromDb")
      && storeJs.includes("queryCustomerDeleteBlockReason,")
      && mainJs.includes("queryCustomerDeleteBlockReason,")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes("queryCustomerDeleteBlockReason(payload || {})")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes("if (block?.reason) throw mutationBlockError")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes('block.name || ""'),
    "Customer delete mutations should be blocked by database dependency counts before mutating state."
  );
  assert(
    storeJs.includes("async function queryOrderDeleteBlockReason(options = {})")
      && storeJs.includes("orderDeleteBlockReasonFromDb")
      && storeJs.includes("queryOrderDeleteBlockReason,")
      && mainJs.includes("queryOrderDeleteBlockReason,")
      && mainJs.includes("const orderDeleteBlock = await queryOrderDeleteBlockReason(mutation.payload || {})")
      && mainJs.includes('mutationBlockError("Unable to delete order"'),
    "Order delete mutations should be blocked by database return-link counts before mutating state."
  );
  assert(
    storeJs.includes("async function queryReturnDeleteBlockReason(options = {})")
      && storeJs.includes("returnDeleteBlockReasonFromDb")
      && storeJs.includes("returnDeleteStockShortagesFromDb")
      && storeJs.includes("queryReturnDeleteBlockReason,")
      && mainJs.includes("queryReturnDeleteBlockReason,")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes("queryReturnDeleteBlockReason(payload || {})")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes('block.returnNo || ""'),
    "Return delete mutations should be blocked by database credit/stock checks before mutating state."
  );
  assert(
    storeJs.includes("async function querySalesRepDeleteBlockReason(options = {})")
      && storeJs.includes("salesRepDeleteBlockReasonFromDb")
      && storeJs.includes("querySalesRepDeleteBlockReason,")
      && mainJs.includes("querySalesRepDeleteBlockReason,")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes("querySalesRepDeleteBlockReason(payload || {})")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes('block.name || ""'),
    "Sales representative delete mutations should be blocked by database dependency counts before mutating state."
  );
  assert(
    /^async function queryGoodsDeleteBlockReason\(options = \{\}(?:,|\))/.test(topLevelFunctionBody(storeJs, "queryGoodsDeleteBlockReason"))
      && storeJs.includes("goodsDeleteBlockReasonFromDb")
      && storeJs.includes("queryGoodsDeleteBlockReason,")
      && mainJs.includes("queryGoodsDeleteBlockReason,")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes("queryGoodsDeleteBlockReason(payload || {})")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes('block.name || block.id || ""'),
    "Goods delete mutations should be blocked by database dependency counts before mutating state."
  );
  assert(
    storeJs.includes("async function queryGoodsCategoryDeleteBlockReason(options = {})")
      && storeJs.includes("goodsCategoryDeleteBlockReasonFromDb")
      && storeJs.includes("queryGoodsCategoryDeleteBlockReason,")
      && mainJs.includes("queryGoodsCategoryDeleteBlockReason,")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes("queryGoodsCategoryDeleteBlockReason(payload || {})")
      && topLevelFunctionBody(mainJs, "assertSqlMutationBlockers").includes('block.name || block.id || ""'),
    "Goods category delete mutations should be blocked by database child/goods counts before mutating state."
  );
  assert(
    preloadJs.includes("queryDatabaseDeleteBlock")
      && mainJs.includes('ipcMain.handle("db:query-delete-block"')
      && topLevelFunctionBody(mainJs, "queryDeleteBlockForDesktopSession").includes('[["returns", "returnService"], "desktop-return-delete", queryReturnDeleteBlockReason]')
      && topLevelFunctionBody(mainJs, "queryDeleteBlockForDesktopSession").includes("queryMutationScopeState(action, payload)")
      && topLevelFunctionBody(mainJs, "queryDeleteBlockForDesktopSession").includes("guard.assertCurrent()")
      && appJs.includes("async function databaseDeleteBlockReason(mod, row)")
      && appJs.includes("async function databaseBatchDeleteBlockReason(mod, rows)")
      && topLevelFunctionBody(appJs, "databaseDeleteBlockEntity").includes('mod.entity === "returns"')
      && topLevelFunctionBody(appJs, "databaseDeleteBlockReason").includes("if (window.desktopAPI && !state.fullDataLoaded)")
      && topLevelFunctionBody(appJs, "deleteRow").includes("databaseDeleteBlockReason(mod, row)")
      && topLevelFunctionBody(appJs, "deleteRow").includes("skipDatabaseDependencyCheck: useDatabaseCheck")
      && topLevelFunctionBody(appJs, "batchDeleteCurrentRows").includes("databaseBatchDeleteBlockReason(mod, rows)")
      && topLevelFunctionBody(appJs, "batchDeleteCurrentRows").includes("databaseDeleteBlockReason(mod, row)")
      && topLevelFunctionBody(appJs, "batchDeleteBlockReason").includes("contextOptions = {}"),
    "Renderer delete prechecks should use SQLite dependency counts instead of scanning full business tables."
  );
  assert(
    appJs.includes("function emptyRuntimeState()")
      && topLevelFunctionBody(appJs, "load").includes("window.desktopAPI.bootstrapDatabase")
      && appJs.includes("async function ensureFullAppStateLoaded()")
      && appJs.includes("const BOOTSTRAP_RENDER_MODULES = new Set([")
      && appJs.includes("function moduleCanRenderWithBootstrap(mod)")
      && appJs.includes("function ensureFullDataThenRender()")
      && appJs.includes('"goodsType"')
      && appJs.includes("await load({ full: false });")
      && topLevelFunctionBody(appJs, "refreshAppData").includes("await load({ full: false });")
      && !topLevelFunctionBody(appJs, "showLogin").includes("await ensureFullAppStateLoaded();"),
    "Renderer startup/login should use lightweight bootstrap and lazily load full app state only for full-data modules."
  );
  assert(
    appJs.includes("async function ensureDialogGoodsLoaded()")
      && !topLevelFunctionBody(appJs, "ensureDialogGoodsLoaded").includes('queryAllDatabaseListRows("goodsMaintain"')
      && !topLevelFunctionBody(appJs, "ensureDialogGoodsLoaded").includes("state.data.goods = rows")
      && topLevelFunctionBody(appJs, "queryDialogGoods").includes("options.maxRows === undefined ? 500 : options.maxRows")
      && topLevelFunctionBody(appJs, "queryDialogGoods").includes("maxRows")
      && appJs.includes("async function ensureDialogGoodsForItemsLoaded(items = [])")
      && topLevelFunctionBody(appJs, "ensureDialogGoodsForItemsLoaded").includes('goodsIds: ids.join(",")')
      && !topLevelFunctionBody(appJs, "ensureDialogGoodsForItemsLoaded").includes("goodsIds: key")
      && topLevelFunctionBody(appJs, "ensureDialogGoodsForItemsLoaded").includes("maxRows: ids.length")
      && topLevelFunctionBody(appJs, "ensureDialogGoodsForItemsLoaded").includes("pageSize: Math.max(20, Math.min(200, ids.length))")
      && !appJs.includes("async function ensureDialogCategoryGoodsLoaded(categoryId)")
      && topLevelFunctionBody(appJs, "ensureLineEditorGoodsLoaded").includes('runtimeDataCount("goods") > 0')
      && !topLevelFunctionBody(appJs, "ensureLineEditorGoodsLoaded").includes("return ensureDialogGoodsLoaded()")
      && !appJs.includes("function editorRequiresFullData")
      && !appJs.includes("async function ensureFullDataForDialog")
      && !topLevelFunctionBody(appJs, "openEditor").includes("editorRequiresFullData")
      && !topLevelFunctionBody(appJs, "openEditor").includes("ensureFullDataForDialog")
      && topLevelFunctionBody(appJs, "createGoodsLineEditor").includes("createDialogGoodsOptionLoader({")
      && topLevelFunctionBody(appJs, "createGoodsLineEditor").includes("canQuery: canUseDatabaseGoodsOptions")
      && topLevelFunctionBody(appJs, "createGoodsLineEditor").includes("goodsOptionLoader.ensureSelectedGoodsLoaded(true)")
      && !topLevelFunctionBody(appJs, "createGoodsLineEditor").includes("ensureDialogCategoryGoodsLoaded(categoryId)")
      && !topLevelFunctionBody(appJs, "openEditor").includes('if (mod.id === "inventoryMaintain" && !(await ensureDialogGoodsLoaded()))')
      && topLevelFunctionBody(appJs, "openEditor").includes('if (mod.id === "inventoryMaintain") await ensureDialogGoodsForItemsLoaded(inventoryMoveEditItems(row));')
      && topLevelFunctionBody(appJs, "openEditor").includes("await ensureDialogGoodsForItemsLoaded(row?.items || [])")
      && topLevelFunctionBody(appJs, "openEditor").includes('window.desktopAPI?.queryDatabaseDetail')
      && topLevelFunctionBody(appJs, "openEditor").includes('queryDatabaseDetail({ module: "orders", businessNo: row.orderNo })')
      && topLevelFunctionBody(appJs, "openEditor").includes('queryDatabaseDetail({ module: "returns", businessNo: row.returnNo })')
      && topLevelFunctionBody(appJs, "openEditor").includes('queryDatabaseDetail({ module: "sampleRecords", businessNo: row.sampleNo })')
      && topLevelFunctionBody(appJs, "openEditor").includes('module: "inventoryMaintain"')
      && topLevelFunctionBody(appJs, "openEditor").includes('queryDatabaseDetail({ module: "goodsMaintain", rowId: row.id })')
      && topLevelFunctionBody(appJs, "openEditor").includes("if (window.desktopAPI && !state.fullDataLoaded) return showToast")
      && !topLevelFunctionBody(appJs, "openEditor").includes("ensureFullAppStateLoaded()"),
    "Creating or editing desktop orders/returns/samples should lazy-load only referenced/category goods instead of forcing full app state or full goods loads."
  );
  const dialogGoodsOptionLoaderBody = topLevelFunctionBody(appJs, "createDialogGoodsOptionLoader");
  assert(
    dialogGoodsOptionLoaderBody.includes('queryDialogGoodsFieldValues("size", filters)')
      && dialogGoodsOptionLoaderBody.includes('queryDialogGoodsFieldValues("color", filters)')
      && dialogGoodsOptionLoaderBody.includes("ensureDialogGoodsForSkuLoaded(selection.categoryId, selection.size, selection.color)")
      && dialogGoodsOptionLoaderBody.includes("isActive()")
      && dialogGoodsOptionLoaderBody.includes("request ===")
      && !dialogGoodsOptionLoaderBody.includes("ensureDialogCategoryGoodsLoaded"),
    "The shared editor option loader must retain category/size scoping, exact SKU lookup and stale-owner/request guards."
  );
  assert(
    topLevelFunctionBody(appJs, "openReturnEditor").includes("function openReturnEditor")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("async function customerOrderNos(customerName, keyword = \"\", limit = 50, isCurrent = isReturnEditorCurrent)")
      && !topLevelFunctionBody(appJs, "openReturnEditor").includes('queryAllDatabaseListRows("orderManage"')
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("window.desktopAPI.queryDatabaseList({")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes('const modules = ["orderManage", "orderMoney"]')
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("module,")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("exactCustomer: normalizedCustomer")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("page: 1")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("const pageSize = Math.max(1, Math.min(100, Number(limit || 50)))")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("page: 1,\n            pageSize")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("if (window.desktopAPI && !state.fullDataLoaded) return [];")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("if (window.desktopAPI && !state.fullDataLoaded) return null;")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("syncReturnSourceOrders({ preserveSearch: true })")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("state.fullDataLoaded ? customerOrderNosFromState(initial.customer) : (initial.sourceOrderNo ? [initial.sourceOrderNo] : [])")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("if (sourceOrderSelect?.value) {")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("const pendingDetail = loadSelectedSourceOrderDetail(), detailRequest = sourceOrderDetailRequest;")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("pendingDetail.finally(() => {")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("if (!isReturnEditorCurrent() || detailRequest !== sourceOrderDetailRequest) return;")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("lineEditor?.refreshProducts?.();")
      && topLevelFunctionBody(appJs, "openReturnEditor").includes("requestReturnCommissionPreview();"),
    "Return registration/editing should fetch paged source order choices/details from SQLite instead of requiring full order arrays."
  );
  assert(
    !topLevelFunctionBody(appJs, "openStockDialogWithFullData").includes("ensureDialogGoodsLoaded()")
      && topLevelFunctionBody(appJs, "openStockDialogWithFullData").includes("runtimeDataCount(\"goods\") <= 0")
      && topLevelFunctionBody(appJs, "openStockDialogWithFullData").includes("ensureDialogGoodsForItemsLoaded(inventoryMoveEditItems(editingMove))")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("createDialogGoodsOptionLoader({")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("size: sizeSelect, color: colorSelect")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("goodsOptionLoader.ensureSelectedGoodsLoaded()")
      && !topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("ensureDialogCategoryGoodsLoaded(categoryId)")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("async function importRows(content)")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("function inventoryImportRowHasGoodsIdentity(row)")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("第 \" + rowNumber + \" 行缺少商品名称、类别、尺寸或颜色。")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("ensureInventoryImportGoodsLoaded(parsed.sourceRows)")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("inventoryImportGoodsQueryFilters(sourceRows)")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("const categoryMatches = inventoryImportCategoryMatches(row)")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("const shouldUseCategoryOnly")
      && topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("addQuery({ ...base, categoryId: categoryMatch.id, name: value })")
      && !topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes('if (!queryFilters.length) return runtimeDataCount("goods") > 0')
      && !topLevelFunctionBody(appJs, "createInventoryEntryEditor").includes("ensureDialogGoodsLoaded()")
      && !topLevelFunctionBody(appJs, "openStockDialogWithFullData").includes("ensureFullDataForDialog()"),
    "Inventory restock/adjustment dialogs should lazy-load referenced/category goods, and file import matching should query only candidate goods."
  );
  assert(
    topLevelFunctionBody(storeJs, "appendSuggestionBaseWhere").includes('if (table === "goods")')
      && topLevelFunctionBody(storeJs, "appendSuggestionBaseWhere").includes("category_id = $suggestionCategoryId")
      && topLevelFunctionBody(storeJs, "appendSuggestionBaseWhere").includes('appendExactTextFilter(where, params, "size", filters.size, "suggestionSize")')
      && topLevelFunctionBody(storeJs, "appendSuggestionBaseWhere").includes('appendExactTextFilter(where, params, "color", filters.color, "suggestionColor")'),
    "Goods suggestion queries should support category/size/color filters so line editors can fetch distinct options without loading whole categories."
  );
  assert(
    appJs.includes("async function inventoryMoveDetailFromDatabase(move)")
      && topLevelFunctionBody(appJs, "inventoryMoveDetailFromDatabase").includes('module: "inventoryMaintain"')
      && topLevelFunctionBody(appJs, "inventoryMoveDetailFromDatabase").includes("if (!state.fullDataLoaded) throw")
      && topLevelFunctionBody(appJs, "submitInventoryDraft").includes("move = await inventoryMoveDetailFromDatabase(move)")
      && topLevelFunctionBody(appJs, "submitInventoryDraft").includes("数据库库存详情查询失败")
      && topLevelFunctionBody(appJs, "submitInventoryDraft").includes("await ensureDialogGoodsForItemsLoaded(inventoryMoveEditItems(move))")
      && topLevelFunctionBody(appJs, "submitInventoryDraft").includes("state.fullDataLoaded")
      && topLevelFunctionBody(appJs, "openInventoryMoveDetail").includes("row = await inventoryMoveDetailFromDatabase(row)"),
    "Inventory draft submission and detail views should fetch one SQLite detail row before using inventory items from paged list rows."
  );
  assert(
    (appJs.match(/state\.data\s*=\s*result\.state/g) || []).length === 1,
    "Renderer mutation wrappers should use the centralized mutation result handler."
  );
  const expectedPersistFunctions = [
    "batchDeleteCurrentRows",
    "deleteDictionaryItem",
    "deleteRow",
    "importGoodsRows",
    "load",
    "moveCategory",
    "moveDictionaryItem",
    "openBatchAddGoodsDialog",
    "openBatchGoodsDialog",
    "openCategoryEditor",
    "openCategoryGoodsApplyDialog",
    "openColumnVisibilityDialog",
    "openCustomerEditor",
    "openEditor",
    "openGoodsEditor",
    "openDictionaryItemEditor",
    "openOrderEditor",
    "openReturnEditor",
    "openRoleEditor",
    "openSampleEditor",
    "openStockDialog",
    "openUserEditor",
    "persist",
    "resetUserPassword",
    "saveAllGoodsMaintainDrafts",
    "saveGoodsMaintainRow",
    "setupDebtRepaymentCard",
    "showLogin",
    "submitInventoryDraft",
    "syncConfigCache",
    "syncGoodsOrder",
    "toggleGoodsStatus",
    "updateRateSetting"
  ].sort();
  const persistFunctions = rendererPersistCallFunctions(appJs);
  assert(
    JSON.stringify(persistFunctions) === JSON.stringify(expectedPersistFunctions),
    "Renderer persist calls should stay limited to reviewed migration/fallback functions.",
    { persistFunctions }
  );
  const nonElectronFallbacks = expectedPersistFunctions.filter((name) => ![
    "load",
    "persist",
    "restoreSampleData",
    "showLogin"
  ].includes(name));
  const missingDatabaseGuard = nonElectronFallbacks.filter((name) => !topLevelFunctionBody(appJs, name).includes("window.desktopAPI?.mutateDatabase"));
  assert(
    !missingDatabaseGuard.length,
    "Renderer business persist fallbacks should be guarded by desktop database mutations.",
    { missingDatabaseGuard }
  );
  assert(
    topLevelFunctionBody(appJs, "restoreSampleData").includes("enterOnboardingSandbox"),
    "Sample data must enter an isolated rehearsal without writing the live ledger."
  );
  assert(
    topLevelFunctionBody(appJs, "importData").includes("window.desktopAPI?.selectImportPreview")
      && topLevelFunctionBody(appJs, "importData").includes("window.desktopAPI?.commitImport"),
    "Backup import should use the main-process file-selection preview and commit IPCs without parsing large files in the renderer."
  );
  assert(
    topLevelFunctionBody(appJs, "load").includes("!window.desktopAPI && beforeNormalize")
      && topLevelFunctionBody(appJs, "load").includes("!window.desktopAPI && await migrateDesktopUserPasswords()"),
    "Renderer load-time normalization/password migration persists should be non-Electron fallback only."
  );
  assert(
    topLevelFunctionBody(appJs, "showLogin").includes("migrated && !window.desktopAPI"),
    "Renderer login password migration persist should be non-Electron fallback only."
  );
}

function number(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function text(value) {
  return String(value ?? "").trim();
}

function rowDate(row, keys = ["date", "createdAt", "time"]) {
  for (const key of keys) {
    const value = text(row?.[key]);
    if (value) return value;
  }
  return "";
}

function paymentRecordTotal(record = {}) {
  return number(record.amount)
    + number(record.cashAmount)
    + number(record.actualAmount)
    + number(record.actualPaidAmount)
    + number(record.returnDeduction)
    + number(record.returnDeductionAmount)
    + number(record.refundDeduction)
    + number(record.refundDeductionAmount)
    + number(record.commissionDeduction)
    + number(record.commissionDeductionAmount);
}

async function deleteSqliteAppStateSnapshot() {
  const modulePath = path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js");
  const initSqlJs = require(modulePath);
  const distDir = path.dirname(require.resolve(modulePath));
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(distDir, file)
  });
  const dbPath = getSqliteStorePath();
  const db = new SQL.Database(fs.readFileSync(dbPath));
  try {
    db.run("DELETE FROM app_state");
    atomicWriteFileSync(dbPath, Buffer.from(db.export()));
  } finally {
    db.close();
  }
}

async function clearNormalizedQueryKeysForMigrationTest() {
  const modulePath = path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js");
  const initSqlJs = require(modulePath);
  const distDir = path.dirname(require.resolve(modulePath));
  const SQL = await initSqlJs({ locateFile: (file) => path.join(distDir, file) });
  const dbPath = getSqliteStorePath();
  const db = new SQL.Database(fs.readFileSync(dbPath));
  try {
    db.run("UPDATE sales_representative SET name_key = NULL");
    db.run("UPDATE customer SET name_key = NULL, sales_rep_key = NULL");
    atomicWriteFileSync(dbPath, Buffer.from(db.export()));
  } finally {
    db.close();
  }
}

async function normalizedQueryKeyCounts() {
  const modulePath = path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js");
  const initSqlJs = require(modulePath);
  const distDir = path.dirname(require.resolve(modulePath));
  const SQL = await initSqlJs({ locateFile: (file) => path.join(distDir, file) });
  const db = new SQL.Database(fs.readFileSync(getSqliteStorePath()));
  try {
    const scalar = (sql) => db.exec(sql)?.[0]?.values?.[0]?.[0] || 0;
    return {
      salesReps: Number(scalar("SELECT COUNT(*) FROM sales_representative WHERE trim(COALESCE(name_key, '')) <> ''")),
      customers: Number(scalar("SELECT COUNT(*) FROM customer WHERE trim(COALESCE(name_key, '')) <> '' AND trim(COALESCE(sales_rep_key, '')) <> ''"))
    };
  } finally {
    db.close();
  }
}

async function sqliteColumnNames(table) {
  const modulePath = path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js");
  const initSqlJs = require(modulePath);
  const distDir = path.dirname(require.resolve(modulePath));
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(distDir, file)
  });
  const db = new SQL.Database(fs.readFileSync(getSqliteStorePath()));
  try {
    const result = db.exec(`PRAGMA table_info(${table})`);
    if (!result.length) return new Set();
    const nameIndex = result[0].columns.indexOf("name");
    return new Set(result[0].values.map((row) => row[nameIndex]));
  } finally {
    db.close();
  }
}

async function sqliteMetaValues(keys) {
  const modulePath = path.join(cwd, "vendor", "sqljs", "node_modules", "sql.js");
  const initSqlJs = require(modulePath);
  const distDir = path.dirname(require.resolve(modulePath));
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(distDir, file)
  });
  const db = new SQL.Database(fs.readFileSync(getSqliteStorePath()));
  try {
    const values = {};
    for (const key of keys) {
      const result = db.exec("SELECT value FROM app_meta WHERE key = $key", { $key: key });
      values[key] = result?.[0]?.values?.[0]?.[0] || "";
    }
    return values;
  } finally {
    db.close();
  }
}

function paymentRecordIsFinancialActivity(record = {}) {
  return Boolean(record.recordedAction || paymentRecordTotal(record) > 0);
}

function normalizedPaymentRecords(order = {}) {
  const records = Array.isArray(order.paymentRecords) ? order.paymentRecords.filter((item) => item && typeof item === "object") : [];
  const recordedAmount = records
    .filter(paymentRecordIsFinancialActivity)
    .reduce((sum, record) => sum + number(record.amount), 0);
  const paidAmount = number(order.paidAmount);
  if (paidAmount > recordedAmount) {
    return [
      ...records,
      {
        time: rowDate(order),
        amount: paidAmount - recordedAmount,
        cashAmount: paidAmount - recordedAmount,
        returnDeduction: 0,
        commissionDeduction: 0,
        remaining: number(order.arrearsAmount),
        legacy: true,
        recordedAction: true
      }
    ];
  }
  return records;
}

function orderHasFinancialActivity(order = {}) {
  if (number(order.paidAmount) > 0) return true;
  if (order.collectionProcessed || order.collectionProcessedAt) return true;
  return normalizedPaymentRecords(order).some(paymentRecordIsFinancialActivity);
}

function orderAccountingDate(order = {}) {
  const records = normalizedPaymentRecords(order)
    .filter(paymentRecordIsFinancialActivity)
    .sort((left, right) => text(rowDate(left, ["time", "date"])).localeCompare(text(rowDate(right, ["time", "date"]))));
  if (records.length) return rowDate(records[0], ["time", "date"]) || rowDate(order);
  if (number(order.paidAmount) > 0) return rowDate(order);
  if (order.collectionProcessedAt) return text(order.collectionProcessedAt);
  if (order.collectionProcessed) return rowDate(order);
  return "";
}

function itemAmount(item = {}) {
  const saved = number(item.amount, NaN);
  if (Number.isFinite(saved)) return saved;
  return number(item.unitPrice) * number(item.quantity);
}

function financialOrders(state) {
  return (state.orders || [])
    .filter(orderHasFinancialActivity)
    .map((order) => ({ ...order, accountingDate: orderAccountingDate(order), financialDate: orderAccountingDate(order) }));
}

function referenceDailySalesRows(state) {
  const byDay = new Map();
  const ensureDay = (day) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    if (!byDay.has(day)) {
      byDay.set(day, { id: 0, date: day, orderCount: 0, quantity: 0, orderAmount: 0, payableAmount: 0, arrearsAmount: 0, paidAmount: 0, pastPayment: 0, totalReceived: 0 });
    }
    return byDay.get(day);
  };
  for (const order of financialOrders(state)) {
    const row = ensureDay(order.accountingDate.slice(0, 10));
    if (!row) continue;
    row.orderCount += 1;
    row.quantity += number(order.quantity);
    row.orderAmount += number(order.orderAmount);
    row.payableAmount += number(order.payableAmount);
    row.arrearsAmount += number(order.arrearsAmount);
  }
  for (const order of financialOrders(state)) {
    const orderDay = order.accountingDate.slice(0, 10);
    for (const record of normalizedPaymentRecords(order).filter(paymentRecordIsFinancialActivity)) {
      const paymentDay = rowDate(record, ["time", "date"]).slice(0, 10);
      const row = ensureDay(paymentDay);
      if (!row) continue;
      const cashAmount = number(record.cashAmount ?? record.actualAmount ?? record.actualPaidAmount ?? record.amount);
      if (cashAmount <= 0) continue;
      if (paymentDay === orderDay) row.paidAmount += cashAmount;
      else row.pastPayment += cashAmount;
    }
  }
  for (const returnOrder of state.returns || []) {
    if (returnOrder.deletedAt) continue;
    const row = ensureDay(rowDate(returnOrder, ["date", "returnDate"]).slice(0, 10));
    if (!row) continue;
    row.returnsAmount = number(row.returnsAmount) + number(returnOrder.deductionAmount);
    row.returnsQty = number(row.returnsQty) + number(returnOrder.quantity);
  }
  return [...byDay.values()]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((row, index) => ({ ...row, id: index + 1, totalReceived: row.paidAmount + row.pastPayment }));
}

function referenceCustomerArrearsRows(state) {
  const customersByName = new Map((state.customers || []).map((customer) => [text(customer.name).toLowerCase(), customer]));
  const byCustomer = new Map();
  for (const order of financialOrders(state).filter((item) => number(item.arrearsAmount) > 0)) {
    const key = text(order.customer).toLowerCase();
    const customer = customersByName.get(key) || {};
    if (!byCustomer.has(key)) {
      byCustomer.set(key, {
        ...customer,
        id: 0,
        name: text(order.customer),
        salesRep: text(customer.salesRep),
        arrears: 0,
        oldestDate: order.accountingDate.slice(0, 10),
        orderCount: 0
      });
    }
    const row = byCustomer.get(key);
    row.arrears += number(order.arrearsAmount);
    row.oldestDate = row.oldestDate && row.oldestDate < order.accountingDate.slice(0, 10) ? row.oldestDate : order.accountingDate.slice(0, 10);
    row.orderCount += 1;
  }
  return [...byCustomer.values()]
    .sort((left, right) => text(left.name).localeCompare(text(right.name), undefined, { sensitivity: "base" }))
    .map((row, index) => ({ ...row, id: index + 1 }));
}

function paymentRecordCashAmount(record = {}) {
  const explicit = record.cashAmount ?? record.actualAmount ?? record.actualPaidAmount;
  if (explicit !== undefined && explicit !== null && explicit !== "") return Math.max(0, number(explicit));
  return Math.max(0, number(record.amount) - number(record.returnDeduction ?? record.returnDeductionAmount ?? record.refundDeduction ?? record.refundDeductionAmount) - number(record.commissionDeduction ?? record.commissionDeductionAmount));
}

function referenceCustomerSummaryRows(state) {
  const orderMap = new Map();
  const returnMap = new Map();
  for (const order of financialOrders(state)) {
    const key = text(order.customer).toLowerCase();
    if (!key) continue;
    if (!orderMap.has(key)) orderMap.set(key, []);
    orderMap.get(key).push(order);
  }
  for (const row of state.returns || []) {
    const key = text(row.customer).toLowerCase();
    if (!key) continue;
    if (!returnMap.has(key)) returnMap.set(key, []);
    returnMap.get(key).push(row);
  }
  const customersByName = new Map();
  for (const customer of state.customers || []) {
    const name = text(customer.name);
    if (!name) continue;
    const key = name.toLowerCase();
    if (!customersByName.has(key)) {
      customersByName.set(key, { ...customer, name, duplicateCount: 0, returnBalance: 0, commissionBalance: 0 });
    }
    const row = customersByName.get(key);
    row.duplicateCount += 1;
    if (!row.phone && customer.phone) row.phone = customer.phone;
    if (!row.address && customer.address) row.address = customer.address;
    if (!row.salesRep && customer.salesRep) row.salesRep = customer.salesRep;
    row.returnBalance += number(customer.returnBalance);
    row.commissionBalance += number(customer.commissionBalance);
  }
  return [...customersByName.values()].map((customer) => {
    const key = customer.name.toLowerCase();
    const orders = orderMap.get(key) || [];
    const returns = returnMap.get(key) || [];
    return {
      ...customer,
      orderCount: orders.length,
      goodsQty: orders.reduce((sum, order) => sum + number(order.quantity), 0),
      orderAmount: orders.reduce((sum, order) => sum + number(order.orderAmount), 0),
      payableAmount: orders.reduce((sum, order) => sum + number(order.payableAmount), 0),
      paidAmount: orders.reduce((sum, order) => sum + number(order.paidAmount), 0),
      arrears: orders.reduce((sum, order) => sum + number(order.arrearsAmount), 0),
      oldestDate: orders.filter((order) => number(order.arrearsAmount) > 0).map((order) => order.accountingDate.slice(0, 10)).sort()[0] || "",
      returnsAmount: returns.reduce((sum, row) => sum + number(row.deductionAmount), 0),
      returnsQty: returns.reduce((sum, row) => sum + number(row.quantity), 0),
      pastPayment: 0,
      receivedPlusCommission: orders.reduce((sum, order) => sum + number(order.paidAmount), 0) + number(customer.commissionBalance)
    };
  }).sort((left, right) => text(left.name).localeCompare(text(right.name), "zh-Hans-u-co-pinyin", { sensitivity: "base" }));
}

function referenceMerchandisingRows(state) {
  const goodsById = new Map((state.goods || []).map((item) => [number(item.id), item]));
  const bySku = new Map();
  for (const order of financialOrders(state)) {
    for (const item of order.items || []) {
      const goods = goodsById.get(number(item.goodsId)) || {};
      const name = item.itemName || fullGoodsDisplayName(state, goods) || "未命名商品";
      const size = text(item.size || goods.size);
      const color = text(item.color || goods.color);
      const key = [name, size, color].join("__");
      if (!bySku.has(key)) bySku.set(key, { name, size, color, salesAmount: 0, salesQty: 0, sizeSubtotal: 0 });
      const row = bySku.get(key);
      row.salesAmount += itemAmount(item);
      row.salesQty += number(item.quantity);
    }
  }
  const sizeSubtotalByKey = new Map();
  for (const row of bySku.values()) {
    const key = [row.name, row.size].join("__");
    sizeSubtotalByKey.set(key, number(sizeSubtotalByKey.get(key)) + row.salesQty);
  }
  return [...bySku.values()]
    .map((row) => ({ ...row, sizeSubtotal: number(sizeSubtotalByKey.get([row.name, row.size].join("__"))) }))
    .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-u-co-pinyin", { sensitivity: "base" }) || text(left.size).localeCompare(text(right.size)) || text(left.color).localeCompare(text(right.color)))
    .map((row, index) => ({ id: index + 1, ...row }));
}

function referenceSalesRankingRows(state, period = "2026-06", metric = "quantity") {
  const goodsById = new Map((state.goods || []).map((item) => [number(item.id), item]));
  const bySku = new Map();
  for (const order of financialOrders(state)) {
    const orderPeriod = order.accountingDate.slice(0, 7);
    if (period && orderPeriod !== period) continue;
    for (const item of order.items || []) {
      const goods = goodsById.get(number(item.goodsId)) || {};
      const name = item.itemName || fullGoodsDisplayName(state, goods) || "未命名商品";
      const size = text(item.size || goods.size);
      const color = text(item.color || goods.color);
      const key = [orderPeriod, name, size, color].join("__");
      if (!bySku.has(key)) bySku.set(key, { period: orderPeriod, name, size, color, salesQty: 0, salesAmount: 0, rank: 0 });
      const row = bySku.get(key);
      row.salesQty += number(item.quantity);
      row.salesAmount += itemAmount(item);
    }
  }
  const compareRank = (left, right) => {
    const primary = metric === "amount" ? right.salesAmount - left.salesAmount : right.salesQty - left.salesQty;
    const secondary = metric === "amount" ? right.salesQty - left.salesQty : right.salesAmount - left.salesAmount;
    return primary || secondary || left.name.localeCompare(right.name);
  };
  const rows = [...bySku.values()].sort((left, right) => text(right.period).localeCompare(text(left.period)) || compareRank(left, right));
  rows.forEach((row, index) => {
    row.rank = index + 1;
  });
  return rows;
}

function comparableRows(rows, keys) {
  return rows.map((row) => Object.fromEntries(keys.map((key) => [key, row[key]])));
}

function roundComparableRows(rows, keys) {
  return comparableRows(rows, keys).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === "number" ? Number(value.toFixed(6)) : value])));
}

function statsFixtureState() {
  const data = clone(seed);
  data.customers = [
    { id: 1, name: "Stats Customer A", phone: "111", address: "A Road", salesRep: "Stats Rep", returnBalance: 10, commissionBalance: 5, commissionSettlements: [{ period: "2026-06", settledAt: "2026-07-01 09:00:00", amount: 7.75, method: "转入佣金账户", creditsAccount: true }] },
    { id: 2, name: "Stats Customer B", phone: "222", address: "B Road", salesRep: "Stats Rep", returnBalance: 0, commissionBalance: 0 },
    { id: 3, name: "Stats Customer A", phone: "999", address: "A Duplicate", salesRep: "Other Rep", returnBalance: 7, commissionBalance: 3 },
    { id: 4, name: "Stats Customer C", phone: "333", address: "C Road", salesRep: "Other Rep", returnBalance: 0, commissionBalance: 12 }
  ];
  data.salesReps = [{ id: 1, name: "Stats Rep", phone: "", commissionRate: 0.05 }, { id: 2, name: "Other Rep", phone: "", commissionRate: 0.03 }];
  data.goodsCategories = [{ id: 1, parentId: 0, name: "Stats Goods", code: "stats", priority: 1, hide: false, discount: 1, stockWarn: 0, remarks: "" }];
  const colorDictionary = data.dictionaries.find((item) => item.code === "wig_color");
  colorDictionary.items.push({ id: 9001, name: "Red", code: "Red", priority: 9001 });
  colorDictionary.items.push({ id: 9002, name: "Blue", code: "Blue", priority: 9002 });
  data.goods = [
    { id: 101, categoryId: 1, name: "Stats Alpha", size: "M", color: "Red", price: 100, discount: 1, stock: 100, warn: 0, status: "启用" },
    { id: 102, categoryId: 1, name: "Stats Beta", size: "L", color: "Blue", price: 25, discount: 1, stock: 100, warn: 0, status: "启用" }
  ];
  const lowStockGoods = data.goods.find((item) => item.id === 102);
  lowStockGoods.stock = 3;
  lowStockGoods.warn = 5;
  data.orders = [
    {
      id: 1,
      orderNo: "STAT-001",
      date: "2026-06-01 09:00:00",
      customer: "Stats Customer A",
      salesRep: "Stats Rep",
      quantity: 3,
      orderAmount: 300,
      payableAmount: 300,
      paidAmount: 150,
      arrearsAmount: 150,
      status: "部分收款",
      items: [
        { goodsId: 101, itemName: "Stats Alpha", size: "M", color: "Red", unitPrice: 100, quantity: 2, amount: 200 },
        { goodsId: 102, itemName: "Stats Beta", size: "L", color: "Blue", unitPrice: 100, quantity: 1, amount: 100 }
      ],
      paymentRecords: [
        {
          time: "2026-06-02 10:00:00",
          amount: 100,
          cashAmount: 100,
          remaining: 200,
          recordedAction: true,
          customerCommissionRate: 0.05,
          salesCommissionRate: 0.05,
          allocations: [{ orderLineId: "STAT-001:1", goodsId: 101, itemName: "Stats Alpha", paymentAmount: 100, commissionBase: 100, customerCommissionRate: 0.05, commissionAmount: 5 }]
        },
        { time: "2026-06-05 10:00:00", amount: 50, cashAmount: 50, remaining: 150, recordedAction: true, customerCommissionRate: 0.05, salesCommissionRate: 0.05 }
      ]
    },
    {
      id: 2,
      orderNo: "STAT-002",
      date: "2026-06-03 09:00:00",
      customer: "Stats Customer B",
      salesRep: "Stats Rep",
      quantity: 1,
      orderAmount: 50,
      payableAmount: 50,
      paidAmount: 0,
      arrearsAmount: 50,
      status: "已收款",
      collectionProcessed: true,
      collectionProcessedAt: "2026-06-04 12:00:00",
      items: [{ goodsId: 101, itemName: "Stats Alpha", size: "M", color: "Red", unitPrice: 50, quantity: 1, amount: 50 }],
      paymentRecords: [{ time: "2026-06-04 12:00:00", amount: 0, cashAmount: 0, remaining: 50, recordedAction: true }]
    },
    {
      id: 3,
      orderNo: "STAT-PENDING",
      date: "2026-06-05 09:00:00",
      customer: "Stats Customer A",
      salesRep: "Stats Rep",
      quantity: 10,
      orderAmount: 1000,
      payableAmount: 1000,
      paidAmount: 0,
      arrearsAmount: 1000,
      status: "待付款",
      items: [{ goodsId: 102, itemName: "Stats Beta", size: "L", color: "Blue", unitPrice: 100, quantity: 10, amount: 1000 }],
      paymentRecords: []
    },
    {
      id: 4,
      orderNo: "STAT-LEGACY",
      date: "2026-06-01 08:00:00",
      customer: "Stats Customer A",
      salesRep: "Stats Rep",
      quantity: 1,
      orderAmount: 25,
      payableAmount: 25,
      paidAmount: 25,
      arrearsAmount: 0,
      status: "已结清",
      items: [{ goodsId: 102, itemName: "Stats Beta", size: "L", color: "Blue", unitPrice: 25, quantity: 1, amount: 25 }],
      paymentRecords: []
    }
  ];
  data.returns = [{
    id: 1,
    returnNo: "STAT-RT-001",
    sourceOrderNo: "STAT-001",
    date: "2026-06-06 09:00:00",
    customer: "Stats Customer A",
    salesRep: "Stats Rep",
    quantity: 1,
    deductionAmount: 20,
    customerCommissionRate: 0.05,
    salesCommissionRate: 0.05,
    items: [{ goodsId: 101, itemName: "Stats Alpha", size: "M", color: "Red", unitPrice: 20, quantity: 1, amount: 20 }]
  }];
  data.sampleRecords = [{
    id: 1,
    sampleNo: "SP-STAT-001",
    date: "2026-06-13 09:00:00",
    customer: "Stats Sample Customer",
    salesRep: "Other Rep",
    owner: "sample owner",
    quantity: 2,
    stockDeducted: false,
    remark: "Sample fixture",
    items: [{ goodsId: 101, itemName: "Stats Alpha", size: "M", color: "Red", unitPrice: 100, quantity: 2 }]
  }];
  data.inventoryMoves = [
    {
      id: 1,
      orderNo: "INV-STAT-001",
      date: "2026-06-12 09:00:00",
      type: "进货",
      status: "草稿",
      owner: "admin",
      quantity: 2,
      remark: "Stats inventory draft",
      items: [{ goodsId: 101, itemName: "Stats Alpha", size: "M", color: "Red", quantity: 2 }]
    },
    {
      id: 2,
      orderNo: "INV-STAT-002",
      date: "2026-07-01 09:00:00",
      type: "库存",
      status: "已提交",
      owner: "keeper",
      quantity: 1,
      remark: "Stats inventory submitted",
      items: [{ goodsId: 102, itemName: "Stats Beta", size: "L", color: "Blue", quantity: 1 }]
    }
  ];
  data.goodsPriceHistory = [{
    id: 1,
    changedAt: "2026-06-09 08:00:00",
    goodsId: 101,
    goodsName: "Stats Alpha",
    size: "M",
    color: "Red",
    beforePrice: 90,
    afterPrice: 100,
    actor: "admin",
    sourceType: "Stats Price Source",
    sourceNo: "PRICE-STAT-001"
  }];
  data.stockHistory = [{
    id: 1,
    changedAt: "2026-06-10 08:00:00",
    goodsId: 101,
    goodsName: "Stats Alpha",
    size: "M",
    color: "Red",
    beforeStock: 98,
    changeQty: 2,
    afterStock: 100,
    sourceType: "Stats Stock Source",
    sourceNo: "INV-STAT-001",
    customer: "Stats Customer A",
    actor: "admin"
  }];
  data.auditLog = [
    {
      id: 1,
      createdAt: "2026-06-10 09:00:00",
      actor: "admin",
      action: "订单收款",
      entityType: "orders",
      entityNo: "STAT-001",
      targetName: "Stats Customer A",
      summary: "收款 100",
      detail: {}
    },
    {
      id: 2,
      createdAt: "2026-06-11 09:00:00",
      actor: "admin",
      action: "退货登记",
      entityType: "returns",
      entityNo: "STAT-RT-001",
      targetName: "Stats Customer A",
      summary: "退货 20",
      detail: {}
    }
  ];
  return data;
}

async function assertDatabaseQueryConsistency() {
  for (const [label, operation] of [
    ["moduleId list selector", () => queryDatabaseList({ moduleId: "orderManage", page: 1, pageSize: 1 })],
    ["entity stats selector", () => queryDatabaseStats({ entity: "dailySales" })],
    ["id module selector", () => queryDatabaseStats({ id: "dailySales" })],
    ["legacy detail identifier", () => queryDatabaseDetail({ module: "orders", orderNo: "PERSIST-ORDER-001" })]
  ]) {
    let rejected = false;
    try { await operation(); } catch (_error) { rejected = true; }
    assert(rejected, `Database query should reject ${label}.`);
  }
  const data = statsFixtureState();
  const fullAlphaName = fullGoodsDisplayName(data, data.goods.find((row) => row.id === 101));
  const fullBetaName = fullGoodsDisplayName(data, data.goods.find((row) => row.id === 102));
  await saveState(data);
  const dbBootstrap = await queryDatabaseBootstrap();
  assert(
    !Array.isArray(dbBootstrap.customers) && Number(dbBootstrap.counts?.customers || 0) === data.customers.length,
    "SQLite bootstrap should expose customer counts without returning the full customer list.",
    { customers: dbBootstrap.customers, counts: dbBootstrap.counts }
  );
  assert(
    dbBootstrap.businessPeriods?.latestDay === "2026-06-06"
      && dbBootstrap.businessPeriods?.latestMonth === "2026-06"
      && dbBootstrap.businessPeriods?.reportStartDay === "2026-06-02"
      && dbBootstrap.businessPeriods?.reportEndDay === "2026-07-01",
    "SQLite bootstrap business periods should separate financial defaults from full report date range metadata.",
    dbBootstrap.businessPeriods
  );
  assert(
    dbBootstrap.historySourceTypes?.stockHistory?.includes("Stats Stock Source")
      && dbBootstrap.historySourceTypes?.goodsPriceHistory?.includes("Stats Price Source"),
    "SQLite bootstrap should expose history source type options without renderer history-table scans.",
    dbBootstrap.historySourceTypes
  );
  assert(
    data.auditLog.every((record) => dbBootstrap.auditActionTypes?.includes(record.action)),
    "SQLite bootstrap should expose audit action options without renderer audit-log scans.",
    dbBootstrap.auditActionTypes
  );
  assert(
    data.auditLog.every((record) => dbBootstrap.latestAuditByAction?.[record.action]?.summary === record.summary),
    "SQLite bootstrap should expose latest audit summaries by action without loading full audit logs.",
    dbBootstrap.latestAuditByAction
  );
  const orderManage = await queryDatabaseList({ module: "orderManage", page: 1, pageSize: 2 });
  assert(orderManage.total === 2 && orderManage.pageCount === 1, "SQLite orderManage should paginate financial orders only.", orderManage);
  assert(!orderManage.rows.some((order) => order.orderNo === "STAT-PENDING"), "SQLite orderManage should exclude pending unpaid orders.", orderManage);
  assert(
    orderManage.summary?.total === 2
      && orderManage.summary?.quantity === 4
      && orderManage.summary?.orderAmount === 400
      && orderManage.summary?.payableAmount === 400
      && orderManage.summary?.paidAmount === 200
      && orderManage.summary?.arrearsAmount === 200
      && orderManage.summary?.returnsAmount === 0
      && orderManage.summary?.returnsQty === 1
      && orderManage.summary?.currentArrears === 200,
    "SQLite orderManage summary should cover order panel totals, returns, and current arrears without renderer full scans.",
    orderManage.summary
  );
  const orderManageArrearsOnly = await queryDatabaseList({ module: "orderManage", page: 1, pageSize: 20, filters: { hasArrears: "yes" } });
  assert(orderManageArrearsOnly.total === 2 && orderManageArrearsOnly.rows.every((order) => Number(order.arrearsAmount || 0) > 0), "SQLite orderManage hasArrears=yes should return only debt orders.", orderManageArrearsOnly);
  const orderManagePaidOffOnly = await queryDatabaseList({ module: "orderManage", page: 1, pageSize: 20, filters: { hasArrears: "no" } });
  assert(orderManagePaidOffOnly.total === 0, "SQLite orderManage hasArrears=no should exclude sub-₦100 legacy rows that normalize to zero financial activity.", orderManagePaidOffOnly);
  const orderMoney = await queryDatabaseList({ module: "orderMoney", page: 1, pageSize: 20 });
  assert(orderMoney.total === 2 && orderMoney.rows.some((row) => row.orderNo === "STAT-PENDING") && orderMoney.rows.some((row) => row.orderNo === "STAT-LEGACY"), "SQLite orderMoney should include zero-amount orders awaiting their first collection.", orderMoney);
  assert(orderMoney.summary?.total === 2 && orderMoney.summary?.orderAmount === 1000 && orderMoney.summary?.arrearsAmount === 1000, "SQLite orderMoney should return full filtered summary without inventing money for zero-amount orders.", orderMoney.summary);
  const orderMoneySearch = await queryDatabaseList({ module: "orderMoney", page: 1, pageSize: 20, filters: { search: "Blue" } });
  assert(orderMoneySearch.total === 2 && orderMoneySearch.rows.some((row) => row.orderNo === "STAT-PENDING"), "SQLite orderMoney search should match item details including zero-amount uncollected orders.", orderMoneySearch);
  const orderSuggestions = await queryDatabaseList({ module: "orderManage", suggest: true, suggestionFields: ["orderNo", "customer"], keyword: "STAT", pageSize: 20 });
  assert(
    orderSuggestions.suggestions.includes("STAT-001")
      && !orderSuggestions.suggestions.includes("STAT-PENDING")
      && orderSuggestions.suggestions.includes("Stats Customer A"),
    "SQLite orderManage suggestions should return distinct filtered values without pending unpaid orders.",
    orderSuggestions
  );
  const pendingOrderSuggestions = await queryDatabaseList({ module: "orderMoney", suggest: true, suggestionFields: ["orderNo"], keyword: "PENDING", pageSize: 20 });
  assert(pendingOrderSuggestions.suggestions.length === 1 && pendingOrderSuggestions.suggestions[0] === "STAT-PENDING", "SQLite orderMoney suggestions should cover pending collection orders.", pendingOrderSuggestions);
  const goodsSuggestions = await queryDatabaseList({ module: "goodsManage", suggest: true, suggestionFields: ["name", "color", "size"], keyword: "Stats", pageSize: 20 });
  assert(goodsSuggestions.suggestions.includes("Stats Alpha"), "SQLite goods suggestions should query distinct goods fields without full payload scans.", goodsSuggestions);
  const goodsList = await queryDatabaseList({ module: "goodsManage", page: 1, pageSize: 20 });
  assert(goodsList.rows.some((row) => row.id === 101 && row.displayName === fullAlphaName), "SQLite goods lists should expose the canonical full product name while preserving the editable leaf name.", goodsList);
  const goodsColorSuggestions = await queryDatabaseList({ module: "goodsManage", suggest: true, suggestionFields: ["color"], keyword: "Red", pageSize: 20 });
  assert(goodsColorSuggestions.suggestions.includes("Red") && !goodsColorSuggestions.suggestions.includes("Stats Alpha"), "SQLite goods color suggestions should query the color column only.", goodsColorSuggestions);
  const goodsSizeSuggestions = await queryDatabaseList({ module: "goodsManage", suggest: true, suggestionFields: ["size"], keyword: "L", pageSize: 20 });
  assert(goodsSizeSuggestions.suggestions.includes("L"), "SQLite goods size suggestions should query the size column.", goodsSizeSuggestions);
  const categoryGoodsSizeSuggestions = await queryDatabaseList({ module: "goodsMaintain", suggest: true, suggestionFields: ["size"], filters: { categoryId: 1 }, pageSize: 20 });
  assert(categoryGoodsSizeSuggestions.suggestions.includes("M") && categoryGoodsSizeSuggestions.suggestions.includes("L"), "SQLite goods size suggestions should respect category filters.", categoryGoodsSizeSuggestions);
  const filteredGoodsColorSuggestions = await queryDatabaseList({ module: "goodsMaintain", suggest: true, suggestionFields: ["color"], filters: { categoryId: 1, size: "M" }, pageSize: 20 });
  assert(filteredGoodsColorSuggestions.suggestions.includes("Red") && !filteredGoodsColorSuggestions.suggestions.includes("Blue"), "SQLite goods color suggestions should respect category and size filters.", filteredGoodsColorSuggestions);
  const inventoryOwnerSuggestions = await queryDatabaseList({ module: "inventoryMaintain", suggest: true, suggestionFields: ["owner"], keyword: "keep", pageSize: 20 });
  assert(inventoryOwnerSuggestions.suggestions.includes("keeper"), "SQLite inventory owner suggestions should query inventory owner values.", inventoryOwnerSuggestions);
  const inventoryStatusSuggestions = await queryDatabaseList({ module: "inventoryMaintain", suggest: true, suggestionFields: ["inventoryStatus"], pageSize: 20 });
  assert(inventoryStatusSuggestions.suggestions.includes("草稿") && inventoryStatusSuggestions.suggestions.includes("库存"), "SQLite inventory status suggestions should cover both status and move type columns.", inventoryStatusSuggestions);
  const priceHistorySourceSuggestions = await queryDatabaseList({ module: "goodsPriceHistory", suggest: true, suggestionFields: ["sourceType"], keyword: "Price", pageSize: 20 });
  assert(priceHistorySourceSuggestions.suggestions.includes("Stats Price Source"), "SQLite price history source-type suggestions should query source_type.", priceHistorySourceSuggestions);
  const stockHistoryActorSuggestions = await queryDatabaseList({ module: "stockHistory", suggest: true, suggestionFields: ["actor"], keyword: "adm", pageSize: 20 });
  assert(stockHistoryActorSuggestions.suggestions.includes("admin"), "SQLite stock history actor suggestions should query actor.", stockHistoryActorSuggestions);
  const auditActorSuggestions = await queryDatabaseList({ module: "auditLog", suggest: true, suggestionFields: ["actor"], keyword: "adm", pageSize: 20 });
  assert(auditActorSuggestions.suggestions.includes("admin"), "SQLite audit log actor suggestions should query actor without loading full audit logs.", auditActorSuggestions);
  const priceHistoryBySource = await queryDatabaseList({
    module: "goodsPriceHistory",
    page: 1,
    pageSize: 20,
    filters: { sourceNo: "PRICE-STAT-001", actor: "admin" }
  });
  assert(
    priceHistoryBySource.total === 1
      && priceHistoryBySource.rows[0]?.sourceNo === "PRICE-STAT-001"
      && priceHistoryBySource.rows[0]?.goodsName === "Stats Alpha"
      && priceHistoryBySource.rows[0]?.actor === "admin",
    "SQLite goodsPriceHistory should filter in SQL and preserve the saved historical product name.",
    priceHistoryBySource
  );
  const stockHistoryBySource = await queryDatabaseList({
    module: "stockHistory",
    page: 1,
    pageSize: 20,
    filters: { sourceNo: "INV-STAT-001", customer: "Stats Customer A", actor: "admin" }
  });
  assert(
    stockHistoryBySource.total === 1
      && stockHistoryBySource.rows[0]?.sourceNo === "INV-STAT-001"
      && stockHistoryBySource.rows[0]?.goodsName === "Stats Alpha"
      && stockHistoryBySource.rows[0]?.customer === "Stats Customer A",
    "SQLite stockHistory should filter in SQL and preserve the saved historical product name.",
    stockHistoryBySource
  );
  const orderItemDetails = await queryDatabaseList({ module: "orderItemDetails", page: 1, pageSize: 20, filters: { orderNo: "STAT-001", name: "Alpha" } });
  assert(
    orderItemDetails.total === 1
      && orderItemDetails.rows[0]?.orderNo === "STAT-001"
      && orderItemDetails.rows[0]?.itemName === "Stats Alpha"
      && orderItemDetails.rows[0]?.discount === 1
      && orderItemDetails.rows[0]?.quantity === 2
      && orderItemDetails.rows[0]?.amount === 200,
    "SQLite orderItemDetails should expand financial order items and support product filters.",
    orderItemDetails
  );
  const batchedOrderItems = await queryDatabaseList({ module: "orderItemDetails", page: 1, pageSize: 20, filters: { orderNos: "STAT-001,STAT-002,STAT-PENDING" } });
  assert(
    batchedOrderItems.total === 3
      && batchedOrderItems.rows.some((row) => row.orderNo === "STAT-001" && row.itemName === "Stats Alpha")
      && batchedOrderItems.rows.some((row) => row.orderNo === "STAT-002")
      && !batchedOrderItems.rows.some((row) => row.orderNo === "STAT-PENDING"),
    "SQLite orderItemDetails should support batched orderNo filters for debt/detail panels while excluding unpaid pending orders.",
    batchedOrderItems
  );
  const exactCustomerOrderItems = await queryDatabaseList({ module: "orderItemDetails", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A" } });
  assert(
    exactCustomerOrderItems.total === 2
      && exactCustomerOrderItems.rows.every((row) => row.customer === "Stats Customer A")
      && !exactCustomerOrderItems.rows.some((row) => row.orderNo === "STAT-PENDING"),
    "SQLite orderItemDetails exact customer filter should support customer detail panels without including pending unpaid orders.",
    exactCustomerOrderItems
  );
  const pendingOrderItems = await queryDatabaseList({ module: "orderItemDetails", page: 1, pageSize: 20, filters: { orderNo: "STAT-PENDING" } });
  assert(pendingOrderItems.total === 0, "SQLite orderItemDetails should exclude pending unpaid orders from financial item reports.", pendingOrderItems);
  const paymentFlowDetails = await queryDatabaseList({ module: "paymentFlowDetails", page: 1, pageSize: 20, filters: { orderNo: "STAT-001" } });
  assert(
    paymentFlowDetails.total === 2
      && paymentFlowDetails.rows[0]?.orderNo === "STAT-001"
      && paymentFlowDetails.rows[0]?.cashAmount === 100
      && paymentFlowDetails.rows[1]?.cashAmount === 100,
    "SQLite paymentFlowDetails should expand order payment records without fetching full order payloads.",
    paymentFlowDetails
  );
  const commissionLedgerPage = await queryDatabaseList({
    module: "commissionLedger",
    page: 1,
    pageSize: 1,
    filters: { exactCustomer: "Stats Customer A", period: "2026-06" }
  });
  assert(
    commissionLedgerPage.source === "sqlite"
      && commissionLedgerPage.page === 1
      && commissionLedgerPage.pageSize === 1
      && commissionLedgerPage.rows.length <= 1
      && commissionLedgerPage.rows.every((row) => row.canonicalCustomerName === "Stats Customer A" && row.period === "2026-06"),
    "SQLite commissionLedger should page immutable commission events using exact customer and period filters.",
    commissionLedgerPage
  );
  const arrearsPaged = await queryDatabaseList({ module: "arrearsOrder", page: 1, pageSize: 1 });
  assert(arrearsPaged.total === 2 && arrearsPaged.rows.length === 1 && arrearsPaged.summary?.arrearsAmount === 200, "SQLite arrearsOrder summary should cover full filtered rows, not only current page.", arrearsPaged);
  const exactCustomerArrears = await queryDatabaseList({ module: "arrearsOrder", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A" } });
  assert(exactCustomerArrears.total === 1 && exactCustomerArrears.rows[0]?.orderNo === "STAT-001", "SQLite arrearsOrder exact customer filter should return only that customer's debt orders.", exactCustomerArrears);
  const exactCustomerNoMatch = await queryDatabaseList({ module: "arrearsOrder", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer" } });
  assert(exactCustomerNoMatch.total === 0, "SQLite arrearsOrder exact customer filter should not behave like a substring search.", exactCustomerNoMatch);
  const orderDeleteBlock = await queryOrderDeleteBlockReason({ orderNo: "STAT-001" });
  assert(orderDeleteBlock.found && orderDeleteBlock.counts.returns === 1 && orderDeleteBlock.reason.includes("1 笔退货"), "SQLite order delete block reason should count linked returns.", orderDeleteBlock);
  const orderDeleteAllowed = await queryOrderDeleteBlockReason({ orderNo: "STAT-PENDING" });
  assert(orderDeleteAllowed.found && !orderDeleteAllowed.reason && orderDeleteAllowed.counts.returns === 0, "SQLite order delete block reason should allow orders without linked returns.", orderDeleteAllowed);
  const returnDeleteBlock = await queryReturnDeleteBlockReason({ returnNo: "STAT-RT-001" });
  assert(
    returnDeleteBlock.found
      && returnDeleteBlock.counts.returnCreditUsed === 0
      && returnDeleteBlock.counts.returnBalance === 0
      && !returnDeleteBlock.reason,
    "SQLite return delete block reason should use rounded database customer balances instead of renderer customer arrays.",
    returnDeleteBlock
  );
  const returnDeleteMissing = await queryReturnDeleteBlockReason({ returnNo: "STAT-RT-MISSING" });
  assert(!returnDeleteMissing.found && !returnDeleteMissing.reason, "SQLite return delete block reason should report missing return records without false dependencies.", returnDeleteMissing);

  const customerManage = await queryDatabaseList({ module: "customerManage", page: 1, pageSize: 20 });
  const customerKeys = ["name", "phone", "address", "salesRep", "duplicateCount", "returnBalance", "commissionBalance", "orderCount", "goodsQty", "orderAmount", "payableAmount", "paidAmount", "arrears", "oldestDate", "returnsAmount", "returnsQty", "pastPayment", "receivedPlusCommission"];
  assert(JSON.stringify(roundComparableRows(customerManage.rows, customerKeys))
    === JSON.stringify(roundComparableRows(referenceCustomerSummaryRows(data), customerKeys)),
    "SQLite customerManage summary should match reference customer financial logic.", customerManage);
  const customerA = customerManage.rows.find((row) => row.name === "Stats Customer A");
  assert(customerA && customerA.duplicateCount === 2 && customerA.returnBalance === 0 && customerA.commissionBalance === 0, "SQLite customerManage should merge duplicate customers while preserving rounded balances.", customerA);
  assert(customerA.orderCount === 1 && customerA.goodsQty === 3 && customerA.orderAmount === 300 && customerA.arrears === 100, "SQLite customerManage should exclude pending unpaid and rounded-zero legacy orders from financial totals.", customerA);
  const customerB = customerManage.rows.find((row) => row.name === "Stats Customer B");
  assert(customerB && customerB.orderCount === 1 && customerB.arrears === 100 && customerB.oldestDate === "2026-06-04", "SQLite customerManage should include zero-cash collected orders using accounting date.", customerB);
  assert(customerManage.summary?.total === 3 && customerManage.summary?.returnBalance === 0 && customerManage.summary?.commissionBalance === 0, "SQLite customerManage should return full rounded summary for paged UI cards.", customerManage.summary);
  assert(customerManage.summary.salesRepCounts.some((row) => row.salesRep === "Stats Rep" && row.count === 2), "SQLite customerManage should summarize sales reps across the full filtered result.", customerManage.summary);
  const customerArrearsList = await queryDatabaseList({ module: "customerManage", page: 1, pageSize: 20, filters: { hasArrears: "yes" } });
  assert(customerArrearsList.total === 2 && customerArrearsList.rows.every((row) => ["Stats Customer A", "Stats Customer B"].includes(row.name)), "SQLite customerManage arrears filter should use financial arrears only.", customerArrearsList);
  const customerDeleteBlock = await queryCustomerDeleteBlockReason({ name: "Stats Customer A" });
  assert(
    customerDeleteBlock.found
      && customerDeleteBlock.counts.orders === 3
      && customerDeleteBlock.counts.returns === 1
      && customerDeleteBlock.counts.returnBalance === 0
      && customerDeleteBlock.counts.commissionBalance === 0
      && customerDeleteBlock.reason.includes("3 笔订单")
      && customerDeleteBlock.reason.includes("1 笔退货"),
    "SQLite customer delete block reason should count exact customer business dependencies.",
    customerDeleteBlock
  );
  const customerDeleteNoMatch = await queryCustomerDeleteBlockReason({ name: "Stats Customer" });
  assert(!customerDeleteNoMatch.found && !customerDeleteNoMatch.reason, "SQLite customer delete block reason should not substring-match customer names.", customerDeleteNoMatch);
  const salesRepDeleteBlock = await querySalesRepDeleteBlockReason({ name: "Stats Rep" });
  assert(
    salesRepDeleteBlock.found
      && salesRepDeleteBlock.counts.customers === 2
      && salesRepDeleteBlock.counts.orders === 4
      && salesRepDeleteBlock.counts.returns === 1
      && salesRepDeleteBlock.counts.samples === 0
      && salesRepDeleteBlock.reason.includes("2 个客户")
      && salesRepDeleteBlock.reason.includes("4 笔订单"),
    "SQLite sales representative delete block reason should count exact business dependencies.",
    salesRepDeleteBlock
  );
  const salesRepDeleteNoMatch = await querySalesRepDeleteBlockReason({ name: "Stats" });
  assert(!salesRepDeleteNoMatch.found && !salesRepDeleteNoMatch.reason, "SQLite sales representative delete block reason should not substring-match names.", salesRepDeleteNoMatch);
  const goodsDeleteBlock = await queryGoodsDeleteBlockReason({ id: 101 });
  assert(
    goodsDeleteBlock.found
      && goodsDeleteBlock.counts.orders === 2
      && goodsDeleteBlock.counts.inventory === 1
      && goodsDeleteBlock.reason.includes("2 笔订单")
      && goodsDeleteBlock.reason.includes("1 条库存记录"),
    "SQLite goods delete block reason should count item-table business dependencies.",
    goodsDeleteBlock
  );
  const goodsDeleteWithIdentityHint = await queryGoodsDeleteBlockReason({
    ...goodsDeleteBlock.row, id: 101, onlyWhenIdentityChanges: true
  });
  assert(
    goodsDeleteWithIdentityHint.reason === goodsDeleteBlock.reason
      && JSON.stringify(goodsDeleteWithIdentityHint.counts) === JSON.stringify(goodsDeleteBlock.counts),
    "Payload-supplied identity hints must not bypass SQLite goods deletion dependency checks.",
    goodsDeleteWithIdentityHint
  );
  const goodsDeleteNoMatch = await queryGoodsDeleteBlockReason({ id: 999999 });
  assert(!goodsDeleteNoMatch.found && !goodsDeleteNoMatch.reason, "SQLite goods delete block reason should report missing goods without false dependencies.", goodsDeleteNoMatch);
  const categoryDeleteBlock = await queryGoodsCategoryDeleteBlockReason({ id: 1 });
  assert(
    categoryDeleteBlock.found
      && categoryDeleteBlock.counts.goods === 2
      && categoryDeleteBlock.counts.children === 0
      && categoryDeleteBlock.reason.includes("2 个商品"),
    "SQLite goods category delete block reason should count child goods dependencies.",
    categoryDeleteBlock
  );
  const categoryDeleteNoMatch = await queryGoodsCategoryDeleteBlockReason({ id: 999999 });
  assert(!categoryDeleteNoMatch.found && !categoryDeleteNoMatch.reason, "SQLite goods category delete block reason should report missing categories without false dependencies.", categoryDeleteNoMatch);
  const redColorDeleteBlock = await queryDictionaryItemMutationBlockReason({ dictCode: "wig_color", itemName: "Red" });
  assert(
    redColorDeleteBlock.found && redColorDeleteBlock.blocked && redColorDeleteBlock.counts?.goods === 1,
    "SQLite dictionary item usage check should block deleting a used color without renderer goods scans.",
    redColorDeleteBlock
  );
  const redColorSameName = await queryDictionaryItemMutationBlockReason({ dictCode: "wig_color", itemName: "Red", nextName: "Red" });
  assert(
    redColorSameName.found && !redColorSameName.blocked && redColorSameName.counts?.goods === 1,
    "SQLite dictionary item usage check should allow saving a used color when its display value is unchanged.",
    redColorSameName
  );
  const redColorRenameBlock = await queryDictionaryItemMutationBlockReason({ dictCode: "wig_color", itemName: "Red", nextName: "Crimson" });
  assert(
    redColorRenameBlock.found && redColorRenameBlock.blocked && redColorRenameBlock.counts?.goods === 1,
    "SQLite dictionary item usage check should block renaming a used color.",
    redColorRenameBlock
  );
  const missingColorBlock = await queryDictionaryItemMutationBlockReason({ dictCode: "wig_color", itemName: "Unused" });
  assert(!missingColorBlock.blocked, "SQLite dictionary item usage check should not block missing or unused colors.", missingColorBlock);
  const accountDetails = await queryDatabaseList({ module: "accountDetails", page: 1, pageSize: 20, filters: { balanceType: "commission" } });
  assert(accountDetails.total === 0, "SQLite accountDetails commission balance filter should exclude balances that round to zero.", accountDetails);
  assert(accountDetails.summary?.commissionBalance === 0 && accountDetails.summary?.returnBalance === 0, "SQLite accountDetails summary should cover the full rounded filtered result, not just the current page.", accountDetails.summary);
  const exactCustomerReturns = await queryDatabaseList({ module: "returnService", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A" } });
  assert(exactCustomerReturns.total === 1 && exactCustomerReturns.rows[0]?.returnNo === "STAT-RT-001", "SQLite returnService exact customer filter should support customer ledger detail queries.", exactCustomerReturns);
  const returnAccountLedger = await queryDatabaseList({ module: "returnAccountLedger", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A", customerId: 1, currencyCode: "NGN" } });
  assert(
    returnAccountLedger.total === 0,
    "SQLite returnAccountLedger should exclude return-account movements that round to zero.",
    returnAccountLedger
  );
  const exactSourceReturns = await queryDatabaseList({ module: "returnService", page: 1, pageSize: 20, filters: { exactSourceOrderNo: "STAT-001" } });
  assert(exactSourceReturns.total === 1 && exactSourceReturns.rows[0]?.returnNo === "STAT-RT-001", "SQLite returnService exact source-order filter should support return quantity validation.", exactSourceReturns);
  const returnSourceQuantitySummary = await queryDatabaseStats({ module: "returnSourceQuantitySummary", filters: { exactSourceOrderNo: "STAT-001" } });
  assert(
    returnSourceQuantitySummary.total === 1
      && returnSourceQuantitySummary.rows[0]?.key === "101|M|Red"
      && returnSourceQuantitySummary.rows[0]?.quantity === 1,
    "SQLite returnSourceQuantitySummary should aggregate returned quantities by source order and SKU identity for return validation.",
    returnSourceQuantitySummary
  );
  const excludedReturnSourceQuantitySummary = await queryDatabaseStats({ module: "returnSourceQuantitySummary", filters: { exactSourceOrderNo: "STAT-001", excludeReturnNo: "STAT-RT-001" } });
  assert(excludedReturnSourceQuantitySummary.total === 0, "SQLite returnSourceQuantitySummary should exclude the current edited return order when requested.", excludedReturnSourceQuantitySummary);
  const exactSourceNoMatch = await queryDatabaseList({ module: "returnService", page: 1, pageSize: 20, filters: { exactSourceOrderNo: "STAT" } });
  assert(exactSourceNoMatch.total === 0, "SQLite returnService exact source-order filter should not behave like a substring search.", exactSourceNoMatch);
  const exactCustomerPayments = await queryDatabaseList({ module: "paymentFlowDetails", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A" } });
  assert(exactCustomerPayments.total === 2 && exactCustomerPayments.rows.every((row) => row.customer === "Stats Customer A"), "SQLite paymentFlowDetails exact customer filter should support customer ledger detail queries.", exactCustomerPayments);
  const commissionLedger = await queryDatabaseList({ module: "commissionLedger", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A" } });
  assert(
    commissionLedger.rows.every((row) => row.canonicalCustomerName === "Stats Customer A"),
    "SQLite commissionLedger exact-customer filters should expose only the canonical customer's immutable events.",
    commissionLedger
  );
  const commissionPayables = await queryDatabaseList({ module: "commissionPayables", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer A" } });
  assert(
    commissionPayables.rows.every((row) => row.customerName === "Stats Customer A"),
    "SQLite commissionPayables exact-customer filters should expose only reviewed monthly settlement documents.",
    commissionPayables
  );
  const ledgerNoMatch = await queryDatabaseList({ module: "commissionLedger", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer" } });
  const payableNoMatch = await queryDatabaseList({ module: "commissionPayables", page: 1, pageSize: 20, filters: { exactCustomer: "Stats Customer" } });
  assert(ledgerNoMatch.total === 0 && payableNoMatch.total === 0, "Commission ledger and payable exact-customer filters must not behave like substring searches.", { ledgerNoMatch, payableNoMatch });

  const dailyStats = await queryDatabaseStats({ module: "dailySales", filters: { startDate: "2026-06-01", endDate: "2026-06-30" } });
  assert(JSON.stringify(comparableRows(dailyStats.rows, ["date", "orderCount", "quantity", "orderAmount", "payableAmount", "arrearsAmount", "paidAmount", "pastPayment", "totalReceived"]))
    === JSON.stringify(comparableRows(referenceDailySalesRows(data), ["date", "orderCount", "quantity", "orderAmount", "payableAmount", "arrearsAmount", "paidAmount", "pastPayment", "totalReceived"])),
    "SQLite daily sales stats should match reference financial-order logic.", dailyStats);
  const dailyItemSummary = await queryDatabaseStats({ module: "dailySalesItemSummary", filters: { startDate: "2026-06-02", endDate: "2026-06-02" } });
  const dailyDescending = await queryDatabaseStats({ module: "dailySales", filters: { startDate: "2026-06-01", endDate: "2026-06-30", sortOrder: "desc" }, page: 1, pageSize: 1 });
  const dailyDescendingNext = await queryDatabaseStats({ module: "dailySales", filters: { startDate: "2026-06-01", endDate: "2026-06-30", sortOrder: "desc" }, page: 2, pageSize: 1 });
  const expectedDescendingDates = dailyStats.rows.map((row) => row.date).sort().reverse();
  assert(dailyDescending.rows[0]?.date === expectedDescendingDates[0] && dailyDescendingNext.rows[0]?.date === expectedDescendingDates[1],
    "Dashboard daily sales must order the complete result before paging, including the second page.", { dailyDescending, dailyDescendingNext });
  const missingDailySalesRep = await queryDatabaseStats({ module: "dailySales", filters: { salesRep: "Missing Rep", sortOrder: "desc" }, page: 1, pageSize: 50 });
  assert(missingDailySalesRep.total === 0 && missingDailySalesRep.rows.length === 0,
    "Representative filtering must bypass the company-wide daily summary.", missingDailySalesRep);
  const repSingleDay = await queryDatabaseStats({ module: "dailySales", filters: { startDate: "2026-06-02", endDate: "2026-06-02", salesRep: "Stats Rep", sortOrder: "desc" }, page: 1, pageSize: 50 });
  assert(repSingleDay.rows.length === 1 && repSingleDay.rows[0]?.date === "2026-06-02",
    "A representative/day filter must not leak later collection dates into its result.", repSingleDay);
  const repPastCollection = await queryDatabaseStats({ module: "dailySales", filters: { startDate: "2026-06-05", endDate: "2026-06-05", salesRep: "Stats Rep" }, page: 1, pageSize: 50 });
  const referencePastCollection = dailyStats.rows.find((row) => row.date === "2026-06-05");
  assert(repPastCollection.rows.length === 1 && repPastCollection.rows[0]?.pastPayment === referencePastCollection?.pastPayment
    && repPastCollection.summary?.totalReceived === referencePastCollection?.totalReceived,
    "Representative date filters must include collections received today for orders accounted on an earlier day.", { repPastCollection, referencePastCollection });
  const repPastCollectionFull = await queryDatabaseStats({ module: "dailySales", filters: { startDate: "2026-06-05", endDate: "2026-06-05", salesRep: "Stats Rep" } });
  assert(repPastCollectionFull.rows.length === 1 && repPastCollectionFull.rows[0]?.pastPayment === referencePastCollection?.pastPayment,
    "Paged and unpaged daily queries must agree on a collection's business date.", repPastCollectionFull);
  assert(JSON.stringify(comparableRows(dailyItemSummary.rows, ["name", "size", "color", "quantity", "amount"]))
    === JSON.stringify([
      { name: "Stats Alpha", size: "M", color: "Red", quantity: 2, amount: 200 },
      { name: "Stats Beta", size: "L", color: "Blue", quantity: 1, amount: 100 }
    ]),
    "SQLite daily sales item summary should aggregate SKU detail rows in the database.", dailyItemSummary);
  const dailyItemSummaryPaged = await queryDatabaseStats({ module: "dailySalesItemSummary", filters: { startDate: "2026-06-02", endDate: "2026-06-02" }, page: 1, pageSize: 1 });
  assert(
    dailyItemSummaryPaged.total === 2
      && dailyItemSummaryPaged.rows.length === 1
      && dailyItemSummaryPaged.pageSize === 1
      && dailyItemSummaryPaged.pageCount === 2
      && dailyItemSummaryPaged.summary?.quantity === 3,
    "SQLite daily sales item summary should support database pagination for large detail dialogs.",
    dailyItemSummaryPaged
  );

  const customerArrears = await queryDatabaseStats({ module: "customerArrears", filters: { startDate: "2026-06-01", endDate: "2026-06-30" } });
  assert(JSON.stringify(comparableRows(customerArrears.rows, ["name", "salesRep", "arrears", "oldestDate", "orderCount"]))
    === JSON.stringify(comparableRows(referenceCustomerArrearsRows(data), ["name", "salesRep", "arrears", "oldestDate", "orderCount"])),
    "SQLite customer arrears stats should match reference financial-order logic.", customerArrears);
  const filteredCustomerArrears = await queryDatabaseStats({ module: "customerArrears", filters: { startDate: "2026-06-01", endDate: "2026-06-30", customer: "Stats Customer B" }, page: 1, pageSize: 1 });
  assert(filteredCustomerArrears.total === 1 && filteredCustomerArrears.rows[0]?.name === "Stats Customer B" && filteredCustomerArrears.summary?.arrears === 100, "SQLite customer arrears stats should apply customer filters before pagination.", filteredCustomerArrears);
  const salesRepCustomerArrears = await queryDatabaseStats({ module: "customerArrears", filters: { startDate: "2026-06-01", endDate: "2026-06-30", salesRep: "Stats Rep" }, page: 1, pageSize: 1 });
  assert(salesRepCustomerArrears.total === 1 && salesRepCustomerArrears.rows[0]?.name === "Stats Customer B" && salesRepCustomerArrears.summary?.arrears === 100, "SQLite customer arrears stats should apply salesRep filters before pagination.", salesRepCustomerArrears);
  const missingSalesRepCustomerArrears = await queryDatabaseStats({ module: "customerArrears", filters: { startDate: "2026-06-01", endDate: "2026-06-30", salesRep: "Missing Rep" }, page: 1, pageSize: 1 });
  assert(missingSalesRepCustomerArrears.total === 0 && missingSalesRepCustomerArrears.rows.length === 0 && missingSalesRepCustomerArrears.summary?.arrears === 0, "SQLite customer arrears stats should return no rows for unmatched salesRep filters.", missingSalesRepCustomerArrears);

  const merchandising = await queryDatabaseStats({ module: "merchandisingStats", filters: { startDate: "2026-06-01", endDate: "2026-06-30" } });
  assert(JSON.stringify(comparableRows(merchandising.rows, ["name", "size", "color", "salesAmount", "salesQty", "sizeSubtotal"]))
    === JSON.stringify(comparableRows(referenceMerchandisingRows(data), ["name", "size", "color", "salesAmount", "salesQty", "sizeSubtotal"])),
    "SQLite merchandising stats should match reference financial-order logic.", merchandising);
  const filteredMerchandising = await queryDatabaseStats({ module: "merchandisingStats", filters: { startDate: "2026-06-01", endDate: "2026-06-30", product: "Stats Alpha", color: "Red" }, page: 1, pageSize: 1 });
  assert(filteredMerchandising.total === 1 && filteredMerchandising.rows[0]?.name === "Stats Alpha" && filteredMerchandising.summary?.salesAmount === 300, "SQLite merchandising stats should apply product/color filters before paginating stats rows.", filteredMerchandising);

  const ranking = await queryDatabaseStats({ module: "salesRanking", filters: { periodMode: "month", period: "2026-06", metric: "quantity" } });
  assert(JSON.stringify(comparableRows(ranking.rows, ["rank", "period", "name", "size", "color", "salesQty", "salesAmount"]))
    === JSON.stringify(comparableRows(referenceSalesRankingRows(data), ["rank", "period", "name", "size", "color", "salesQty", "salesAmount"])),
    "SQLite sales ranking stats should match reference financial-order logic.", ranking);
  const filteredRanking = await queryDatabaseStats({ module: "salesRanking", filters: { periodMode: "month", period: "2026-06", metric: "quantity", product: "Stats Beta" }, page: 1, pageSize: 1 });
  assert(filteredRanking.total === 1 && filteredRanking.rows[0]?.name === "Stats Beta" && filteredRanking.summary?.salesAmount === 100, "SQLite sales ranking stats should apply product filters before paginating stats rows.", filteredRanking);

  const accountStats = await queryDatabaseStats({ module: "customerAccounts", filters: { mode: "month", period: "2026-06" } });
  const dashboardCustomers = await queryDatabaseStats({ module: "customerAccounts", filters: { dashboardView: "customer", dashboardDate: "2026-06-04" }, page: 1, pageSize: 1 });
  const dashboardCustomersNext = await queryDatabaseStats({ module: "customerAccounts", filters: { dashboardView: "customer", dashboardDate: "2026-06-04" }, page: 2, pageSize: 1 });
  assert(dashboardCustomers.total === 2 && dashboardCustomers.rows[0]?.name === "Stats Customer A" && dashboardCustomersNext.rows[0]?.name === "Stats Customer B",
    "Dashboard customers must rank financial purchases across pages and exclude uncollected orders.", { dashboardCustomers, dashboardCustomersNext });
  assert(dashboardCustomers.summary?.orderCount === 2 && dashboardCustomers.summary?.totalPurchaseAmount === 400
    && dashboardCustomers.summary?.todayPurchaseAmount === 100 && dashboardCustomers.summary?.monthPurchaseAmount === 400
    && dashboardCustomers.summary?.yearPurchaseAmount === 400 && dashboardCustomersNext.rows[0]?.orderCount === 1,
    "Customer windows must use accounting dates and include recorded zero-cash collections.", dashboardCustomers);
  const nextMonthCustomers = await queryDatabaseStats({ module: "customerAccounts", filters: { dashboardView: "customer", dashboardDate: "2026-07-01" } });
  assert(nextMonthCustomers.summary?.todayPurchaseAmount === 0 && nextMonthCustomers.summary?.monthPurchaseAmount === 0
    && nextMonthCustomers.summary?.yearPurchaseAmount === 400 && nextMonthCustomers.summary?.totalPurchaseAmount === 400,
    "Customer purchase windows must cross month boundaries without losing annual or cumulative amounts.", nextMonthCustomers);
  const nextYearCustomers = await queryDatabaseStats({ module: "customerAccounts", filters: { dashboardView: "customer", dashboardDate: "2027-01-01" } });
  assert(nextYearCustomers.summary?.yearPurchaseAmount === 0 && nextYearCustomers.summary?.totalPurchaseAmount === 400,
    "Customer annual windows must reset at the year boundary while cumulative amounts remain.", nextYearCustomers);
  const currentCustomers = await queryDatabaseStats({ module: "customerAccounts", filters: { dashboardView: "customer" } });
  assert(currentCustomers.summary?.referenceDate === new Date().toLocaleDateString("en-CA"),
    "Today's customer figures must not silently use the last day with a sale.", currentCustomers.summary);
  const scopedDashboardCustomers = await queryDatabaseStats({ module: "customerAccounts", filters: { dashboardView: "customer", __scopeSalesReps: ["Other Rep"] } });
  assert(scopedDashboardCustomers.total === 0, "Dashboard customer query must respect trusted sales scopes.", scopedDashboardCustomers);
  const accountA = accountStats.rows.find((row) => row.name === "Stats Customer A");
  const accountB = accountStats.rows.find((row) => row.name === "Stats Customer B");
  assert(accountStats.rows.length === 2 && accountA && accountB, "SQLite customerAccounts should include only customers with period financial activity.", accountStats.rows);
  assert(accountA.orderCount === 1 && accountA.goodsQty === 3 && accountA.orderAmount === 300 && accountA.payableAmount === 300 && accountA.paidAmount === 200 && accountA.arrears === 100 && accountA.returnsAmount === 0 && accountA.pastPayment === 0, "SQLite customerAccounts should match rounded period order/payment/return totals and exclude pending orders.", accountA);
  assert(accountB.orderCount === 1 && accountB.paidAmount === 0 && accountB.arrears === 100, "SQLite customerAccounts should include zero-cash collected orders in the period.", accountB);
  assert(accountStats.summary?.orderAmount === 400 && accountStats.summary?.paidAmount === 200 && accountStats.summary?.currentArrears === 200, "SQLite customerAccounts summary should cover all period rows plus current arrears.", accountStats.summary);
  const filteredAccountStats = await queryDatabaseStats({ module: "customerAccounts", filters: { mode: "month", period: "2026-06", customer: "Stats Customer A" }, page: 1, pageSize: 1 });
  assert(filteredAccountStats.total === 1 && filteredAccountStats.rows.length === 1 && filteredAccountStats.rows[0]?.name === "Stats Customer A" && filteredAccountStats.summary?.orderAmount === 300, "SQLite customerAccounts should apply customer filters before paginating stats rows.", filteredAccountStats);
  const salesRepAccountStats = await queryDatabaseStats({ module: "customerAccounts", filters: { mode: "month", period: "2026-06", salesRep: "Stats Rep" }, page: 1, pageSize: 1 });
  assert(salesRepAccountStats.total === 2 && salesRepAccountStats.rows[0]?.salesRep === "Stats Rep" && salesRepAccountStats.summary?.orderAmount === 400, "SQLite customerAccounts should apply salesRep filters before paginating stats rows.", salesRepAccountStats);
  const missingSalesRepAccountStats = await queryDatabaseStats({ module: "customerAccounts", filters: { mode: "month", period: "2026-06", salesRep: "Missing Rep" }, page: 1, pageSize: 1 });
  assert(missingSalesRepAccountStats.total === 0 && missingSalesRepAccountStats.rows.length === 0 && missingSalesRepAccountStats.summary?.orderAmount === 0, "SQLite customerAccounts should return no rows for unmatched salesRep filters.", missingSalesRepAccountStats);

  const commissionStats = await queryDatabaseStats({ module: "commissionStats", filters: { period: "2026-06" } });
  const commissionA = commissionStats.rows.find((row) => row.name === "Stats Customer A");
  assert(commissionStats.rows.length === 2 && commissionA && commissionStats.rows.some((row) => row.name === "Stats Customer B" && row.commission === 0), "SQLite commissionStats should include period order/payment/return business, including zero-cash first collections.", commissionStats.rows);
  assert(commissionA.orderCount === 1 && commissionA.goodsQty === 3 && commissionA.orderAmount === 300 && commissionA.paidAmount === 200 && commissionA.returnsAmount === 0 && commissionA.commission === 0, "SQLite commissionStats should use rounded payment and return commission snapshots.", commissionA);
  assert(
    commissionStats.summary?.commission === 0
      && commissionStats.summary?.salesAmount === 400
      && Array.isArray(commissionStats.summary?.currencies),
    "SQLite commissionStats summary should use the immutable ledger and expose currency-grouped commission totals without mixing in customer arrears.",
    commissionStats.summary
  );
  const filteredCommissionStats = await queryDatabaseStats({ module: "commissionStats", filters: { period: "2026-06", customer: "Stats Customer A" }, page: 1, pageSize: 1 });
  assert(filteredCommissionStats.total === 1 && filteredCommissionStats.rows[0]?.name === "Stats Customer A" && filteredCommissionStats.summary?.commission === 0, "SQLite commissionStats should apply customer filters before paginating stats rows.", filteredCommissionStats);
  const settledCommissionStats = await queryDatabaseStats({ module: "commissionStats", filters: { period: "2026-06", settlementStatus: "已结清" }, page: 1, pageSize: 1 });
  assert(
    settledCommissionStats.total === 0
      && settledCommissionStats.rows.length === 0
      && settledCommissionStats.summary?.commission === 0,
    "SQLite commissionStats should filter the new payable lifecycle status before pagination without treating legacy customer snapshot fields as authoritative.",
    settledCommissionStats
  );
  const pendingCommissionStats = await queryDatabaseStats({ module: "commissionStats", filters: { period: "2026-06", settlementStatus: "无应付" }, page: 1, pageSize: 1 });
  assert(
    pendingCommissionStats.total === 2
      && pendingCommissionStats.rows.length === 1
      && pendingCommissionStats.rows[0]?.settlementStatus === "无应付"
      && pendingCommissionStats.summary?.commission === 0,
    "SQLite commissionStats should keep payable lifecycle filters and their all-row summaries inside the paged SQL path.",
    pendingCommissionStats
  );

  const salesRepStats = await queryDatabaseStats({ module: "salesRepStats", filters: { period: "2026-06" } });
  const repStats = salesRepStats.rows.find((row) => row.name === "Stats Rep");
  assert(salesRepStats.rows.length === 1 && repStats, "SQLite salesRepStats should include reps with period financial activity.", salesRepStats.rows);
  assert(repStats.customerCount === 2 && repStats.orderAmount === 400 && repStats.paidAmount === 200 && repStats.returnsAmount === 0 && repStats.commissionAmount === 0, "SQLite salesRepStats should use rounded payment and return sales commission snapshots.", repStats);
  const filteredSalesRepStats = await queryDatabaseStats({ module: "salesRepStats", filters: { period: "2026-06", salesRep: "Stats Rep" }, page: 1, pageSize: 1 });
  assert(filteredSalesRepStats.total === 1 && filteredSalesRepStats.rows[0]?.name === "Stats Rep" && filteredSalesRepStats.summary?.commissionAmount === 0, "SQLite salesRepStats should apply salesRep filters before paginating stats rows.", filteredSalesRepStats);
  const missingSalesRepStats = await queryDatabaseStats({ module: "salesRepStats", filters: { period: "2026-06", salesRep: "Missing Rep" }, page: 1, pageSize: 1 });
  assert(missingSalesRepStats.total === 0 && missingSalesRepStats.rows.length === 0 && missingSalesRepStats.summary?.commissionAmount === 0, "SQLite salesRepStats should return no rows for unmatched salesRep filters.", missingSalesRepStats);
  const missingSalesRepStatsFull = await queryDatabaseStats({ module: "salesRepStats", filters: { period: "2026-06", salesRep: "Missing Rep" } });
  assert(missingSalesRepStatsFull.total === 0 && missingSalesRepStatsFull.rows.length === 0, "SQLite salesRepStats non-paged report queries should also honor salesRep filters.", missingSalesRepStatsFull);
  await clearNormalizedQueryKeysForMigrationTest();
  await loadState();
  const migratedSalesRepStats = await queryDatabaseStats({ module: "salesRepStats", filters: { period: "2026-06" } });
  const migratedKeyCounts = await normalizedQueryKeyCounts();
  assert(migratedSalesRepStats.rows.some((item) => item.name === "Stats Rep"), "Schema migration should restore sales representative stats when legacy normalized query keys are missing.", migratedSalesRepStats);
  assert(migratedKeyCounts.salesReps > 0 && migratedKeyCounts.customers > 0, "Schema migration should backfill normalized sales representative and customer query keys.", migratedKeyCounts);

  const purchaseRanking = await queryDatabaseStats({ module: "yearPurchaseRanking", filters: { periodMode: "month", period: "2026-06" } });
  assert(purchaseRanking.rows.length === 2 && purchaseRanking.rows[0]?.name === "Stats Customer A" && purchaseRanking.rows[0]?.orderAmount === 300, "SQLite yearPurchaseRanking should rank financial customers by period order amount.", purchaseRanking.rows);
  const filteredPurchaseRanking = await queryDatabaseStats({ module: "yearPurchaseRanking", filters: { periodMode: "month", period: "2026-06", customer: "Stats Customer B" }, page: 1, pageSize: 1 });
  assert(filteredPurchaseRanking.total === 1 && filteredPurchaseRanking.rows[0]?.name === "Stats Customer B" && filteredPurchaseRanking.summary?.orderAmount === 100, "SQLite yearPurchaseRanking should apply customer filters before paginating stats rows.", filteredPurchaseRanking);
  const salesRepPurchaseRanking = await queryDatabaseStats({ module: "yearPurchaseRanking", filters: { periodMode: "month", period: "2026-06", salesRep: "Stats Rep" }, page: 1, pageSize: 1 });
  assert(salesRepPurchaseRanking.total === 2 && salesRepPurchaseRanking.rows[0]?.salesRep === "Stats Rep" && salesRepPurchaseRanking.summary?.orderAmount === 400, "SQLite yearPurchaseRanking should apply salesRep filters before paginating stats rows.", salesRepPurchaseRanking);
  const missingSalesRepPurchaseRanking = await queryDatabaseStats({ module: "yearPurchaseRanking", filters: { periodMode: "month", period: "2026-06", salesRep: "Missing Rep" }, page: 1, pageSize: 1 });
  assert(missingSalesRepPurchaseRanking.total === 0 && missingSalesRepPurchaseRanking.rows.length === 0 && missingSalesRepPurchaseRanking.summary?.orderAmount === 0, "SQLite yearPurchaseRanking should return no rows for unmatched salesRep filters.", missingSalesRepPurchaseRanking);

  const inventoryWarn = await queryDatabaseStats({ module: "inventoryWarn" });
  assert(
    inventoryWarn.rows.length === 1
      && inventoryWarn.rows[0]?.name === fullBetaName
      && inventoryWarn.rows[0]?.stock === 3
      && inventoryWarn.rows[0]?.warn === 5
      && inventoryWarn.summary?.total === 1
      && inventoryWarn.summary?.stock === 3,
    "SQLite inventoryWarn should return only goods whose stock is at or below the warning threshold.",
    inventoryWarn
  );
  const filteredInventoryWarn = await queryDatabaseStats({ module: "inventoryWarn", filters: { product: "Stats Beta", color: "Blue" }, page: 1, pageSize: 1 });
  assert(filteredInventoryWarn.total === 1 && filteredInventoryWarn.rows[0]?.name === fullBetaName && filteredInventoryWarn.summary?.stock === 3, "SQLite inventoryWarn should apply product/color filters before paginating stats rows.", filteredInventoryWarn);
  const categoryInventoryWarn = await queryDatabaseStats({ module: "inventoryWarn", filters: { categoryId: 1 }, page: 1, pageSize: 1 });
  assert(categoryInventoryWarn.total === 1 && categoryInventoryWarn.rows[0]?.name === fullBetaName && categoryInventoryWarn.summary?.stock === 3, "SQLite inventoryWarn should apply category filters before paginating stats rows.", categoryInventoryWarn);
  const inventorySituation = await queryDatabaseStats({ module: "inventorySituation" });
  const alphaInventory = inventorySituation.rows.find((row) => row.name === fullAlphaName);
  const betaInventory = inventorySituation.rows.find((row) => row.name === fullBetaName);
  assert(
    inventorySituation.rows.length === 2
      && alphaInventory?.total === 100
      && alphaInventory?.Red === 100
      && betaInventory?.total === 3
      && betaInventory?.Blue === 3
      && inventorySituation.summary?.stock === 103
      && inventorySituation.summary?.value === 10000,
    "SQLite inventorySituation should aggregate stock and value by product, size, and dictionary color.",
    inventorySituation
  );
  const filteredInventorySituation = await queryDatabaseStats({ module: "inventorySituation", filters: { product: "Stats Alpha", color: "Red" }, page: 1, pageSize: 1 });
  assert(filteredInventorySituation.total === 1 && filteredInventorySituation.rows[0]?.name === fullAlphaName && filteredInventorySituation.summary?.stock === 100, "SQLite inventorySituation should apply product/color filters before paginating stats rows.", filteredInventorySituation);
  const categoryInventorySituation = await queryDatabaseStats({ module: "inventorySituation", filters: { categoryId: 1 }, page: 1, pageSize: 1 });
  assert(categoryInventorySituation.total === 2 && categoryInventorySituation.rows[0]?.name === fullAlphaName && categoryInventorySituation.summary?.stock === 103, "SQLite inventorySituation should apply category filters before paginating stats rows.", categoryInventorySituation);
  const bootstrap = await queryDatabaseBootstrap();
  assert(
    Array.isArray(bootstrap.inventoryFilterRows)
      && bootstrap.inventoryFilterRows.some((row) => row.categoryId === 1 && row.size === "L" && row.color === "Blue"),
    "SQLite bootstrap should include lightweight inventory filter rows for stock pages.",
    bootstrap.inventoryFilterRows
  );

  const auditLog = await queryDatabaseList({ module: "auditLog", page: 1, pageSize: 1, filters: { search: "STAT" } });
  assert(auditLog.total === 2 && auditLog.rows.length === 1 && auditLog.summary?.actionCount === 2, "SQLite auditLog should paginate and summarize filtered logs.", auditLog);
  const paymentAudit = await queryDatabaseList({ module: "auditLog", page: 1, pageSize: 20, filters: { action: "订单收款" } });
  assert(paymentAudit.total === 1 && paymentAudit.rows[0]?.entityNo === "STAT-001", "SQLite auditLog action filter should match exact action.", paymentAudit);

  const juneInventory = await queryDatabaseList({ module: "inventoryMaintain", page: 1, pageSize: 20, filters: { month: "2026-06" } });
  assert(juneInventory.total === 1 && juneInventory.rows[0]?.orderNo === "INV-STAT-001", "SQLite inventoryMaintain month filter should use move date.", juneInventory);
  const inventoryDetail = await queryDatabaseDetail({ module: "inventoryMaintain", businessNo: "INV-STAT-001" });
  assert(
    inventoryDetail.source === "sqlite"
      && inventoryDetail.row?.orderNo === "INV-STAT-001"
      && Array.isArray(inventoryDetail.row?.items)
      && inventoryDetail.row.items.length === 1,
    "Detail query should return full inventory move payloads for draft submit/detail actions.",
    inventoryDetail
  );
  const draftInventory = await queryDatabaseList({ module: "inventoryMaintain", page: 1, pageSize: 20, filters: { inventoryStatus: "草稿" } });
  assert(draftInventory.total === 1 && draftInventory.rows[0]?.status === "草稿", "SQLite inventoryMaintain status filter should match draft status.", draftInventory);
  const typeInventory = await queryDatabaseList({ module: "inventoryMaintain", page: 1, pageSize: 20, filters: { inventoryStatus: "库存" } });
  assert(typeInventory.total === 1 && typeInventory.rows[0]?.orderNo === "INV-STAT-002", "SQLite inventoryMaintain mixed status/type filter should match move type.", typeInventory);
  const inventoryMoveDetails = await queryDatabaseList({ module: "inventoryMoveDetails", page: 1, pageSize: 20, filters: { orderNo: "INV-STAT-001", name: "Alpha" } });
  assert(
    inventoryMoveDetails.total === 1
      && inventoryMoveDetails.rows[0]?.orderNo === "INV-STAT-001"
      && inventoryMoveDetails.rows[0]?.itemName === "Stats Alpha"
      && inventoryMoveDetails.rows[0]?.quantity === 2
      && inventoryMoveDetails.rows[0]?.owner === "admin",
    "SQLite inventoryMoveDetails should expand inventory move item rows with parent metadata and filters.",
    inventoryMoveDetails
  );
  const sampleItemDetails = await queryDatabaseList({ module: "sampleItemDetails", page: 1, pageSize: 20, filters: { sampleNo: "SP-STAT-001", name: "Alpha" } });
  const sampleDetail = await queryDatabaseDetail({ module: "sampleRecords", businessNo: "SP-STAT-001" });
  assert(
    sampleDetail.source === "sqlite"
      && sampleDetail.row?.sampleNo === "SP-STAT-001"
      && Array.isArray(sampleDetail.row?.items)
      && sampleDetail.row.items.length === 1,
    "Detail query should return full sample payloads for edit/delete stock-warning actions.",
    sampleDetail
  );
  assert(
    sampleItemDetails.total === 1
      && sampleItemDetails.rows[0]?.sampleNo === "SP-STAT-001"
      && sampleItemDetails.rows[0]?.itemName === "Stats Alpha"
      && sampleItemDetails.rows[0]?.quantity === 2
      && sampleItemDetails.rows[0]?.owner === "sample owner"
      && sampleItemDetails.rows[0]?.stockEffect === "\u672a\u6263\u5e93\u5b58",
    "SQLite sampleItemDetails should expand sample item rows with parent metadata and stock effect.",
    sampleItemDetails
  );

  const completeNameState = clone(data);
  completeNameState.goodsCategories.push(
    { id: 10, parentId: 0, name: "RAREGEN", code: "RAREGEN", priority: 2 },
    { id: 11, parentId: 10, name: "STW", code: "STW", priority: 1 }
  );
  completeNameState.goods.push({ id: 103, categoryId: 11, name: "STW", size: "26", color: "Red", price: 55000, stock: 0, warn: 5, status: "启用" });
  await saveState(completeNameState);
  const completeGoodsList = await queryDatabaseList({ module: "goodsManage", page: 1, pageSize: 200 });
  const completeInventoryWarn = await queryDatabaseStats({ module: "inventoryWarn", filters: { categoryId: 10 }, page: 1, pageSize: 20 });
  const completeInventorySituation = await queryDatabaseStats({ module: "inventorySituation", filters: { categoryId: 10 }, page: 1, pageSize: 20 });
  assert(
    completeGoodsList.rows.some((row) => row.id === 103 && row.name === "STW" && row.displayName === "RAREGEN STW")
      && completeInventoryWarn.rows.some((row) => row.goodsId === 103 && row.name === "RAREGEN STW")
      && completeInventorySituation.rows.some((row) => row.name === "RAREGEN STW"),
    "Goods lists, inventory warnings, and inventory situation statistics must all expose the same canonical full product name.",
    { completeGoodsList, completeInventoryWarn, completeInventorySituation }
  );

  const orderedState = clone(data);
  orderedState.goodsCategories = [
    { id: 201, parentId: 0, name: "Zulu First", code: "ZULU", priority: 1 },
    { id: 202, parentId: 0, name: "Alpha Second", code: "ALPHA", priority: 2 }
  ];
  const orderedColors = orderedState.dictionaries.find((item) => item.code === "wig_color");
  orderedColors.items = [
    { id: 1, name: "Red", code: "Red", priority: 1 },
    { id: 2, name: "Blue", code: "Blue", priority: 2 },
    { id: 3, name: "NATURE", code: "NATURE", priority: 3 }
  ];
  orderedState.goods = [
    { id: 2011, categoryId: 201, name: "Zulu Product", size: "20", color: "Red", price: 500, stock: 1, warn: 5, priority: 1, status: "启用" },
    { id: 2012, categoryId: 201, name: "Zulu Product", size: "10", color: "Blue", price: 400, stock: 1, warn: 5, priority: 1, status: "启用" },
    { id: 2013, categoryId: 201, name: "Zulu Product", size: "10", color: "Red", price: 100, stock: 1, warn: 5, priority: 1, status: "启用" },
    { id: 2014, categoryId: 201, name: "Zulu Product", size: "8", color: "Red", price: 200, stock: 1, warn: 5, priority: 1, status: "启用" },
    { id: 2021, categoryId: 202, name: "Alpha Product", size: "8", color: "NATURE", price: 300, stock: 1, warn: 5, priority: 1, status: "启用" }
  ];
  orderedState.orders = [{
    id: 201,
    orderNo: "SORT-STAT-001",
    date: "2026-09-01 09:00:00",
    customer: "Stats Customer A",
    salesRep: "Stats Rep",
    quantity: 5,
    orderAmount: 1500,
    payableAmount: 1500,
    paidAmount: 1500,
    arrearsAmount: 0,
    status: "已付款",
    collectionProcessedAt: "2026-09-01 10:00:00",
    items: [
      { goodsId: 2021, itemName: "Alpha Product", size: "8", color: "NATURE", unitPrice: 300, quantity: 1, amount: 300 },
      { goodsId: 2012, itemName: "Zulu Product", size: "10", color: "Blue", unitPrice: 400, quantity: 1, amount: 400 },
      { goodsId: 2011, itemName: "Zulu Product", size: "20", color: "Red", unitPrice: 500, quantity: 1, amount: 500 },
      { goodsId: 2013, itemName: "Zulu Product", size: "10", color: "Red", unitPrice: 100, quantity: 1, amount: 100 },
      { goodsId: 2014, itemName: "Zulu Product", size: "8", color: "Red", unitPrice: 200, quantity: 1, amount: 200 }
    ],
    paymentRecords: [{ time: "2026-09-01 10:00:00", amount: 1500, cashAmount: 1500, remaining: 0, recordedAction: true }]
  }];
  await saveState(orderedState);
  const orderedGoodsList = await queryDatabaseList({ module: "goodsManage", page: 1, pageSize: 20 });
  const orderedInventoryWarn = await queryDatabaseStats({ module: "inventoryWarn", page: 1, pageSize: 20 });
  const orderedInventorySituation = await queryDatabaseStats({ module: "inventorySituation", page: 1, pageSize: 20 });
  const orderedMerchandising = await queryDatabaseStats({ module: "merchandisingStats", filters: { startDate: "2026-09-01", endDate: "2026-09-01" }, page: 1, pageSize: 20 });
  const orderedDailyItems = await queryDatabaseStats({ module: "dailySalesItemSummary", filters: { startDate: "2026-09-01", endDate: "2026-09-01" }, page: 1, pageSize: 20 });
  const expectedGoodsOrder = [2014, 2013, 2011, 2012, 2021];
  const expectedProductOrder = [
    ["Zulu Product", "8", "Red"], ["Zulu Product", "10", "Red"],
    ["Zulu Product", "20", "Red"], ["Zulu Product", "10", "Blue"],
    ["Alpha Product", "8", "NATURE"]
  ];
  const expectedInventoryPivot = [
    ["Zulu First Zulu Product", "8", 1, 0, 0, 1],
    ["Zulu First Zulu Product", "10", 1, 1, 0, 2],
    ["Zulu First Zulu Product", "20", 1, 0, 0, 1],
    ["Alpha Second Alpha Product", "8", 0, 0, 1, 1]
  ];
  const inventoryPivot = (rows) => rows.map((row) => {
    const colors = row.stockByColor || row;
    return [row.name, String(row.size), Number(colors.Red || 0), Number(colors.Blue || 0), Number(colors.NATURE || 0), Number(row.total)];
  });
  const productOrder = (rows) => rows.map((row) => [row.name, String(row.size), row.color]);
  assert(JSON.stringify(orderedGoodsList.rows.map((row) => row.id)) === JSON.stringify(expectedGoodsOrder), "Goods pages must sort by category priority, color priority, then size instead of alphabetically.", orderedGoodsList.rows);
  assert(JSON.stringify(orderedInventoryWarn.rows.map((row) => row.goodsId)) === JSON.stringify(expectedGoodsOrder), "Inventory warning rows must reuse the canonical goods order.", orderedInventoryWarn.rows);
  assert(JSON.stringify(inventoryPivot(orderedInventorySituation.rows)) === JSON.stringify(expectedInventoryPivot), "Inventory situation rows must preserve category and numeric-size order and each color's stock in the grouped pivot.", orderedInventorySituation.rows);
  assert(JSON.stringify(productOrder(orderedMerchandising.rows)) === JSON.stringify(expectedProductOrder), "Merchandising rows must reuse the complete canonical goods order.", orderedMerchandising.rows);
  assert(JSON.stringify(productOrder(orderedDailyItems.rows)) === JSON.stringify(expectedProductOrder), "Daily sales item rows must reuse the complete canonical goods order.", orderedDailyItems.rows);
}

async function assertBusinessNoLedger() {
  const data = clone(seed);
  data.orders = [{
    id: 1,
    orderNo: "SO-20260703-0005",
    date: "2026-07-03 09:00:00",
    customer: "Ledger Customer",
    salesRep: "",
    quantity: 1,
    orderAmount: 10,
    payableAmount: 10,
    paidAmount: 0,
    arrearsAmount: 10,
    status: "pending",
    items: []
  }];
  data.settings ||= {};
  data.settings.businessNoCounters = { "SO:20260703": 7 };
  await saveState(data);
  const preview = await previewBusinessNo({ prefix: "SO", date: "2026-07-03 10:00:00" });
  assert(preview.businessNo === "SO-20260703-00008", "Preview should use max(counter, existing data, and legacy compact counter keys) + 1 without reserving.", preview);
  const previewAgain = await previewBusinessNo({ prefix: "SO", date: "2026-07-03 10:00:00" });
  assert(previewAgain.businessNo === preview.businessNo, "Preview should not consume a business number.", { preview, previewAgain });
  const reserved = await reserveBusinessNo({ prefix: "SO", date: "2026-07-03 10:00:00" });
  assert(reserved.businessNo === "SO-20260703-00008", "Reserve should consume the previewed business number.", reserved);
  const afterReserve = await previewBusinessNo({ prefix: "SO", date: "2026-07-03 10:00:00" });
  assert(afterReserve.businessNo === "SO-20260703-00009", "Preview after reserve should advance to the next number.", afterReserve);
  const reduced = clone(data);
  reduced.orders = [];
  await saveState(reduced);
  const afterDelete = await previewBusinessNo({ prefix: "SO", date: "2026-07-03 10:00:00" });
  assert(afterDelete.businessNo === "SO-20260703-00009", "Business number ledger must not go backward after records are deleted.", afterDelete);
}

async function assertMobileOrderRetryKeepsNextBusinessNo(goodsId) {
  const date = require("../src/shared/local-time").localDateStamp();
  const clientOrderId = "store-persistence-mobile-retry-001";
  const identity = { receiverId: "receiver-persistence-test", ledgerIdentity: (await loadState()).settings.mobileLedgerIdentity };
  const actor = { type: "user", id:(await loadState()).users.find((user)=>user.username==="admin").id, username: "admin", name: "admin", displayName: "admin" };
  const payload = {
    clientOrderId, submissionProtocol: 4, ...identity,
    customerId:(await loadState()).customers.find(row=>row.name==="Persistence Customer 1").id,confirmedCurrency:"NGN",confirmedTotal:(await loadState()).goods.find(row=>row.id===goodsId).price,
    customerName: "Persistence Customer 1",
    date,
    items: [{ goodsId, quantity: 1,confirmedUnitPrice:(await loadState()).goods.find(row=>row.id===goodsId).price }],
    remark: "mobile retry idempotency test"
  };
  const before = await previewBusinessNo({ prefix: "SO", date });
  const created = await mutateMobileOrderCreateInDatabase(actor, payload, identity);
  const duplicate = await mutateMobileOrderCreateInDatabase(actor, payload, identity);
  const after = await previewBusinessNo({ prefix: "SO", date });
  const expectedNextSequence = Number(before.sequence) + 1;

  assert(created.duplicate === false, "First mobile submission should create an order.", created);
  assert(duplicate.duplicate === true, "Repeated mobile submission should return the existing order.", duplicate);
  assert(
    duplicate.order?.orderNo === created.order?.orderNo,
    "Repeated mobile submission should return the original business number.",
    { created: created.order?.orderNo, duplicate: duplicate.order?.orderNo }
  );
  assert(
    Number(after.sequence) === expectedNextSequence,
    "Repeated mobile submission must not consume another business number.",
    { before, created: created.order?.orderNo, duplicate: duplicate.order?.orderNo, after }
  );
}

async function main() {
  assertDesktopPersistUsesDatabaseMutation();
  assertDatabasePerformanceIndexes();
  const expanded = clone(seed);
  expanded.customers = [
    ...clone(seed.customers || []),
    ...Array.from({ length: 10 }, (_item, index) => ({
      id: 1000 + index,
      name: `Persistence Customer ${index + 1}`,
      phone: "",
      address: "",
      salesRep: "",
      returnBalance: 0,
      commissionBalance: 0
    }))
  ];
  expanded.orders = [
    ...clone(seed.orders || []),
    {
      id: 1000,
      date: "2026-01-01 10:00:00",
      orderNo: "PERSIST-ORDER-001",
      salesRep: "",
      customer: "Persistence Customer 1",
      quantity: 1,
      orderAmount: 100,
      payableAmount: 100,
      paidAmount: 0,
      arrearsAmount: 100,
      status: "待付款",
      items: []
    },
    {
      id: 1001,
      date: "2024-04-02 10:00:00",
      orderNo: "PERSIST-ORDER-OLD",
      salesRep: "",
      customer: "Persistence Customer 2",
      quantity: 1,
      orderAmount: 80,
      payableAmount: 80,
      paidAmount: 80,
      arrearsAmount: 0,
      status: "\u5df2\u6536\u6b3e",
      items: [],
      paymentRecords: [{ time: "2024-04-02 10:30:00", amount: 80, cashAmount: 80, remaining: 0, recordedAction: true }]
    }
  ];
  await saveState(expanded);
  const migrated = await loadState(false);
  const unchangedSave = await saveState(migrated);
  assert(
    unchangedSave.skipped === true && unchangedSave.reason === "compatibility-snapshot-current",
    "An unchanged authoritative state should not rewrite the compatibility snapshot.",
    unchangedSave
  );
  assert(migrated.customers.length === expanded.customers.length, "Initial SQLite save should persist and reload the complete state.", {
    migratedCustomers: migrated.customers.length,
    snapshotCustomers: expanded.customers.length
  });
  const migratedCounts = await relationalTableCounts();
  assert(migratedCounts.schemaVersion >= 2, "SQLite relational schema should be initialized at v2 or newer.", migratedCounts);
  assert(["sqljs", "native"].includes(migratedCounts.engine), "SQLite engine should be reported.", migratedCounts);
  assert(migratedCounts.relationalAuthoritative === true, "SQLite relational tables should be marked as authoritative after migration.", migratedCounts);
  assert(migratedCounts.relationalPayloadRows > 0, "SQLite relational tables should contain authoritative payload rows.", migratedCounts);
  const orderColumns = await sqliteColumnNames("sales_order");
  assert(orderColumns.has("financial_effective") && orderColumns.has("created_at") && orderColumns.has("updated_at") && orderColumns.has("deleted_at"), "Sales order table should expose v2 financial and lifecycle columns.", [...orderColumns]);
  const paymentColumns = await sqliteColumnNames("order_payment");
  assert(paymentColumns.has("customer_commission_rate_locked_at") && paymentColumns.has("sales_commission_rate_locked_at"), "Payment table should expose locked rate timestamp columns.", [...paymentColumns]);
  const goodsColumns = await sqliteColumnNames("goods");
  assert(goodsColumns.has("customer_commission_rate"), "Goods table should expose the customer commission rate.", [...goodsColumns]);
  const orderItemColumns = await sqliteColumnNames("sales_order_item");
  assert(orderItemColumns.has("customer_commission_rate"), "Order item table should expose the locked customer commission rate.", [...orderItemColumns]);
  const allocationColumns = await sqliteColumnNames("order_payment_item_allocation");
  assert(allocationColumns.has("commission_base") && allocationColumns.has("customer_commission_rate") && allocationColumns.has("commission_amount"), "Payment allocation table should expose product-level commission fields.", [...allocationColumns]);
  const returnItemColumns = await sqliteColumnNames("return_order_item");
  assert(returnItemColumns.has("customer_commission_rate"), "Return item table should expose the original product commission rate.", [...returnItemColumns]);
  const inventoryColumns = await sqliteColumnNames("inventory_move");
  assert(inventoryColumns.has("status"), "Inventory move table should expose status column for database pagination filters.", [...inventoryColumns]);
  assert(migratedCounts.customer === expanded.customers.length, "Customer rows should be mirrored into relational SQLite.", migratedCounts);
  assert(migratedCounts.sales_order === expanded.orders.length, "Order rows should be mirrored into relational SQLite.", migratedCounts);
  assert(migratedCounts.order_payment >= 1, "Legacy paid orders should be mirrored as payment rows.", migratedCounts);
  assert(migratedCounts.goods > 0, "Goods rows should be mirrored into relational SQLite.", migratedCounts);
  const expectedFinancialOrders = (seed.orders || []).length + 1;
  const orderList = await queryDatabaseList({ module: "orderManage", page: 1, pageSize: 20 });
  assert(orderList.total === expectedFinancialOrders, "SQLite orderManage query should include financial orders only.", orderList);
  assert(!orderList.rows.some((order) => order.orderNo === "PERSIST-ORDER-001"), "Pending unpaid order should stay out of financial order query.", orderList);
  const orderMoneyList = await queryDatabaseList({ module: "orderMoney", page: 1, pageSize: 20 });
  assert(orderMoneyList.rows.some((order) => order.orderNo === "PERSIST-ORDER-001"), "Pending unpaid order should remain queryable for collection.", orderMoneyList);
  assert(["sqljs", "native"].includes(orderMoneyList.engine), "List query should report the active SQLite engine.", orderMoneyList);
  const mobileOrders = await queryDatabaseList({ module: "mobileOrders", page: 1, pageSize: 2, actor: { type: "user", username: "admin", name: "admin", salesRepScope: null, capabilities: { canViewOrders: true } } });
  assert(mobileOrders.total === expanded.orders.length && mobileOrders.rows.length === 2, "SQLite mobile order query should paginate all actor-visible orders including pending orders.", mobileOrders);
  const mobileCustomerOrders = await queryDatabaseList({ module: "mobileOrders", page: 1, pageSize: 20, actor: { type: "customer", name: "Persistence Customer 1", capabilities: { canViewOrders: true } } });
  assert(mobileCustomerOrders.rows.some((order) => order.orderNo === "PERSIST-ORDER-001"), "SQLite mobile customer order query should include pending unpaid orders in business history.", mobileCustomerOrders);
  const mobileCustomers = await queryDatabaseList({ module: "mobileCustomers", page: 1, pageSize: 5, actor: { type: "user", username: "admin", name: "admin", salesRepScope: null, capabilities: { canViewCustomers: true, canOrder: true } } });
  assert(mobileCustomers.total === expanded.customers.length && mobileCustomers.rows.length === 5, "SQLite mobile customer query should paginate actor-visible customers.", mobileCustomers);
  assert(mobileCustomers.summary?.total === expanded.customers.length && Number.isFinite(mobileCustomers.summary?.arrearsAmount), "SQLite mobile customer query should expose full-list summary for paged mobile screens.", mobileCustomers.summary);
  const mobilePendingCustomer = await queryDatabaseList({ module: "mobileCustomers", page: 1, pageSize: 20, actor: { type: "customer", name: "Persistence Customer 1", capabilities: { canViewCustomers: false, canOrder: true } } });
  assert(mobilePendingCustomer.rows[0]?.orderCount === 0 && mobilePendingCustomer.rows[0]?.arrearsAmount === 0, "SQLite mobile customer summaries should exclude pending unpaid orders from financial totals.", mobilePendingCustomer);
  const mobileFinancialCustomer = await queryDatabaseList({ module: "mobileCustomers", page: 1, pageSize: 20, actor: { type: "customer", name: "Persistence Customer 2", capabilities: { canViewCustomers: false, canOrder: true } } });
  assert(mobileFinancialCustomer.rows[0]?.orderCount === 1 && mobileFinancialCustomer.rows[0]?.lastOrderNo === "PERSIST-ORDER-OLD" && Array.isArray(mobileFinancialCustomer.rows[0]?.recentOrders), "SQLite mobile customer summaries should expose recent financial orders without loading all orders.", mobileFinancialCustomer);
  const mobileCommission = await queryDatabaseList({ module: "mobileCommission", page: 1, pageSize: 20, filters: { period: "2024-04" }, actor: { type: "customer", name: "Persistence Customer 2", capabilities: { canViewCommission: true } } });
  assert(
    mobileCommission.total === 0
      && mobileCommission.summary?.payable === 100
      && mobileCommission.summary?.salesAmount === 100
      && mobileCommission.summary?.base === 0
      && mobileCommission.summary?.commission === 0,
    "SQLite mobile commission query should keep sales totals on the integer money rule without fabricating commission events for legacy orders that have no eligible item snapshot.",
    mobileCommission
  );
  const mobileReturns = await queryDatabaseList({ module: "mobileReturns", page: 1, pageSize: 20, actor: { type: "customer", name: "Persistence Customer 2", capabilities: { canViewOrders: true } } });
  assert(mobileReturns.source === "sqlite" && Array.isArray(mobileReturns.rows) && Number.isFinite(mobileReturns.total), "SQLite mobile returns query should return a paged database result.", mobileReturns);
  const mobileCatalogGoods = await queryDatabaseList({ module: "mobileCatalogGoods", page: 1, pageSize: 2, actor: { type: "customer", name: "Persistence Customer 2", capabilities: { canOrder: true } } });
  assert(mobileCatalogGoods.source === "sqlite" && mobileCatalogGoods.rows.length <= 2 && mobileCatalogGoods.total >= mobileCatalogGoods.rows.length, "SQLite mobile catalog goods query should paginate goods for the mobile catalog.", mobileCatalogGoods);
  const firstMobileGoodsId = Number(mobileCatalogGoods.rows[0]?.id || 0);
  if (firstMobileGoodsId) {
    const mobileCatalogGoodsById = await queryDatabaseList({ module: "mobileCatalogGoods", page: 1, pageSize: 30, filters: { goodsIds: String(firstMobileGoodsId) }, actor: { type: "customer", name: "Persistence Customer 2", capabilities: { canOrder: true } } });
    assert(mobileCatalogGoodsById.rows.length === 1 && Number(mobileCatalogGoodsById.rows[0]?.id) === firstMobileGoodsId, "SQLite mobile catalog goods query should fetch specific goods ids for cart caches.", mobileCatalogGoodsById);
  }
  const bootstrap = await queryDatabaseBootstrap();
  assert(bootstrap.source === "sqlite" && ["sqljs", "native"].includes(bootstrap.engine), "Bootstrap query should report SQLite source and engine.", bootstrap);
  assert(bootstrap.counts?.orders === expanded.orders.length, "Bootstrap counts should include order totals without loading full lists.", bootstrap.counts);
  assert(
    !Array.isArray(bootstrap.customers) && bootstrap.counts?.customers === expanded.customers.length,
    "Bootstrap should not load full customers while preserving customer counts.",
    { customers: bootstrap.customers, counts: bootstrap.counts }
  );
  assert(Array.isArray(bootstrap.businessYears?.financial) && bootstrap.businessYears.financial.includes("2024"), "Bootstrap business years should include historical financial years without loading orders.", bootstrap.businessYears);
  const firstGoodsCategoryId = Number((migrated.goods || [])[0]?.categoryId || 0);
  if (firstGoodsCategoryId) {
    const expectedCategoryGoods = migrated.goods.filter((row) => Number(row.categoryId) === firstGoodsCategoryId).length;
    assert(
      bootstrap.goodsCategoryStats?.[String(firstGoodsCategoryId)]?.goodsCount === expectedCategoryGoods,
      "Bootstrap goods category stats should expose direct category counts without loading goods.",
      { goodsCategoryStats: bootstrap.goodsCategoryStats, firstGoodsCategoryId, expectedCategoryGoods }
    );
  }
  const expectedLatestBusinessDay = [
    ...financialOrders(migrated).map((row) => text(row.accountingDate).slice(0, 10)),
    ...(migrated.returns || []).map((row) => rowDate(row, ["returnDate", "date", "createdAt", "time"]).slice(0, 10))
  ].filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)).sort().at(-1) || "";
  assert(
    bootstrap.businessPeriods?.latestDay === expectedLatestBusinessDay
      && bootstrap.businessPeriods?.latestMonth === expectedLatestBusinessDay.slice(0, 7),
    "Bootstrap business periods should expose latest financial day/month without loading full orders.",
    { businessPeriods: bootstrap.businessPeriods, expectedLatestBusinessDay }
  );
  assert(bootstrap.counts?.goods === migrated.goods.length && bootstrap.counts?.returns === migrated.returns.length, "Bootstrap counts should include large-table totals for lightweight renderer pages.", bootstrap.counts);
  const expectedMobileEnabledCustomers = (migrated.customers || []).filter((row) => row.mobileEnabled && row.mobilePasswordHash).length;
  const expectedMobileEnabledSalesReps = (migrated.salesReps || []).filter((row) => row.mobileEnabled && row.mobilePasswordHash).length;
  assert(
    bootstrap.counts?.mobileEnabledCustomers === expectedMobileEnabledCustomers
      && bootstrap.counts?.mobileEnabledSalesReps === expectedMobileEnabledSalesReps,
    "Bootstrap counts should include mobile-enabled account totals without loading customer/sales arrays.",
    { counts: bootstrap.counts, expectedMobileEnabledCustomers, expectedMobileEnabledSalesReps }
  );
  assert(Array.isArray(bootstrap.users) && Array.isArray(bootstrap.roles), "Bootstrap should include lightweight login and permission data.", bootstrap);
  const orderDetail = await queryDatabaseDetail({ module: "orders", businessNo: "PERSIST-ORDER-001" });
  assert(orderDetail.source === "sqlite" && orderDetail.row?.orderNo === "PERSIST-ORDER-001", "Detail query should return the requested order payload.", orderDetail);
  const engineStatus = databaseEngineStatus();
  assert(engineStatus.preferred === "native" && ["native", "sqljs"].includes(engineStatus.active), "Engine status should expose native-preferred fallback state.", engineStatus);
  const health = await databaseHealthCheck();
  assert(
    health.ok
      && Array.isArray(health.quickCheck)
      && health.quickCheck.includes("ok")
      && health.schemaVersion >= 2
      && health.relationalAuthoritative === true
      && Array.isArray(health.missingIndexes)
      && health.missingIndexes.length === 0
      && Number(health.tableCounts?.sales_order || 0) === migrated.orders.length,
    "Database health check should verify integrity, authority, schema version, performance indexes, and table counts.",
    health
  );
  const dailyStats = await queryDatabaseStats({ module: "dailySales" });
  assert(dailyStats.rows.some((row) => row.date === "2026-05-30" && row.totalReceived > 0), "SQLite daily sales stats should include legacy paid order payments.", dailyStats);
  const syncHashKeys = ["relational_sync_hash:settings", "relational_sync_hash:orders", "relational_sync_hash:goods"];
  const hashesBeforeSettingsSave = await sqliteMetaValues(syncHashKeys);
  const settingsOnly = clone(migrated);
  settingsOnly.settings ||= {};
  settingsOnly.settings.customerCommissionRate = 0.1234;
  await saveState(settingsOnly);
  const hashesAfterSettingsSave = await sqliteMetaValues(syncHashKeys);
  assert(hashesAfterSettingsSave["relational_sync_hash:settings"] !== hashesBeforeSettingsSave["relational_sync_hash:settings"], "Settings-only save should update the settings sync hash.", { before: hashesBeforeSettingsSave, after: hashesAfterSettingsSave });
  assert(hashesAfterSettingsSave["relational_sync_hash:orders"] === hashesBeforeSettingsSave["relational_sync_hash:orders"], "Settings-only save should not rewrite the orders sync group.", { before: hashesBeforeSettingsSave, after: hashesAfterSettingsSave });
  assert(hashesAfterSettingsSave["relational_sync_hash:goods"] === hashesBeforeSettingsSave["relational_sync_hash:goods"], "Settings-only save should not rewrite the goods sync group.", { before: hashesBeforeSettingsSave, after: hashesAfterSettingsSave });
  const orderOnly = clone(settingsOnly);
  orderOnly.orders[0] = { ...orderOnly.orders[0], remark: "incremental-sync-order-change" };
  await saveState(orderOnly);
  const hashesAfterOrderSave = await sqliteMetaValues(syncHashKeys);
  assert(hashesAfterOrderSave["relational_sync_hash:orders"] !== hashesAfterSettingsSave["relational_sync_hash:orders"], "Order-only save should update the orders sync hash.", { before: hashesAfterSettingsSave, after: hashesAfterOrderSave });
  assert(hashesAfterOrderSave["relational_sync_hash:goods"] === hashesAfterSettingsSave["relational_sync_hash:goods"], "Order-only save should not rewrite the goods sync group.", { before: hashesAfterSettingsSave, after: hashesAfterOrderSave });
  await deleteSqliteAppStateSnapshot();
  const relationalReload = await loadState(false);
  assert(relationalReload.customers.length === expanded.customers.length, "SQLite relational tables should reload customers without app_state snapshot.", {
    customers: relationalReload.customers.length,
    expected: expanded.customers.length
  });
  assert(relationalReload.orders.length === expanded.orders.length, "SQLite relational tables should reload orders without app_state snapshot.", {
    orders: relationalReload.orders.length,
    expected: expanded.orders.length
  });
  const restoredSnapshotCounts = await relationalTableCounts();
  assert(restoredSnapshotCounts.app_state === 1, "Loading from authoritative relational tables should rebuild the app_state compatibility snapshot.", restoredSnapshotCounts);
  const retryGoods = (relationalReload.goods || []).find((row) => Number(row.stock) > 0 && String(row.status || "在售") !== "下架");
  assert(retryGoods?.id, "Mobile retry test requires one active goods row with stock.", retryGoods);
  await assertMobileOrderRetryKeepsNextBusinessNo(Number(retryGoods.id));
  await assertDatabaseQueryConsistency();
  await assertBusinessNoLedger();

  const reduced = clone(expanded);
  reduced.customers = [];
  reduced.orders = [];
  reduced.returns = [];
  reduced.sampleRecords = [];
  reduced.inventoryMoves = [];
  reduced.goodsPriceHistory = [];
  reduced.stockHistory = [];
  reduced.auditLog = [];
  await saveState(reduced);

  const reloaded = await loadState(false);
  assert(Array.isArray(reloaded.customers) && reloaded.customers.length === 0, "Deleted customers should stay deleted after reload.", {
    customers: reloaded.customers?.length
  });
  assert(Array.isArray(reloaded.orders) && reloaded.orders.length === 0, "Deleted orders should stay deleted after reload.", {
    orders: reloaded.orders?.length
  });
  const reducedCounts = await relationalTableCounts();
  assert(reducedCounts.customer === 0, "Deleted customers should be removed from relational SQLite.", reducedCounts);
  assert(reducedCounts.sales_order === 0, "Deleted orders should be removed from relational SQLite.", reducedCounts);
  assert(reducedCounts.order_payment === 0, "Deleted orders should remove mirrored payment rows.", reducedCounts);

  console.log("STORE_PERSISTENCE_TEST_PASS");
}

main().finally(() => {
  removeDir(testUserData);
});
