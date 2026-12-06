const { contextBridge, ipcRenderer } = require("electron");
let performanceEnabled = false, performanceSequence = 0;
const performanceReady = ipcRenderer.invoke('app:performance-config').then(value => {
  performanceEnabled = value?.enabled === true; return { enabled: performanceEnabled };
}).catch(() => ({ enabled: false }));
function performanceObservation(value) {
  if (performanceEnabled) { try { ipcRenderer.send('app:performance-observation', value); } catch {} }
}
function profiledInvoke(channel, ...args) {
  const started = performance.now(), sequence = ++performanceSequence;
  const completed = success => {
    if (!performanceEnabled) return;
    try {
      const fields = { method: channel, module: args[0]?.module, action: args[0]?.action, sequence, success };
      performanceObservation({ ...fields, kind: 'ipc', startedAt: performance.timeOrigin + started, durationMs: performance.now() - started });
      const received = performance.now();
      requestAnimationFrame(() => requestAnimationFrame(() => performanceObservation({ ...fields, kind: 'result-paint',
        startedAt: performance.timeOrigin + received, durationMs: performance.now() - received })));
    } catch { /* Timing collection must never change a completed business result. */ }
  };
  return ipcRenderer.invoke(channel, ...args).then(value => { completed(true); return value; }, error => { completed(false); throw error; });
}

contextBridge.exposeInMainWorld("nativeDesktopAPI", {
  getPerformanceStatus: () => performanceReady,
  reportPerformanceObservation: performanceObservation,
  getCloudBootstrap: () => ipcRenderer.invoke("cloud:bootstrap"),
  cloudRegister: (payload) => ipcRenderer.invoke("cloud:register", payload || {}),
  cloudLogin: (payload) => ipcRenderer.invoke("cloud:login", payload || {}),
  cloudChangePassword: (payload) => ipcRenderer.invoke("cloud:change-password", payload || {}),
  cloudRecover: (payload) => ipcRenderer.invoke("cloud:recover", payload || {}),
  getCloudRecoveryChallenge: (payload) => ipcRenderer.invoke('cloud:recovery-challenge', payload || {}),
  saveRecoveryDocument: (payload) => ipcRenderer.invoke('auth:save-recovery-document', payload || {}),
  releaseRecoveryDocument: (payload) => ipcRenderer.invoke('auth:release-recovery-document', payload || {}),
  cloudRedeem: (payload) => ipcRenderer.invoke("cloud:redeem", payload || {}),
  cloudRefresh: () => ipcRenderer.invoke("cloud:refresh"),
  getCloudAccountStatus: () => ipcRenderer.invoke("cloud:account-status"),
  provisionCloudDashboard: () => ipcRenderer.invoke("cloud:dashboard-provision"),
  getCloudDashboardSyncStatus: () => ipcRenderer.invoke("cloud:dashboard-sync-status"),
  cloudDeactivateDevice: (payload) => ipcRenderer.invoke("cloud:deactivate-device", payload || {}),
  cloudLogout: () => ipcRenderer.invoke("cloud:logout"),
  runCloudBackup: () => ipcRenderer.invoke("cloud:backup-run"),
  listCloudBackups: () => ipcRenderer.invoke("cloud:backup-list"),
  retryCloudRestoreConfirmation: (payload) => ipcRenderer.invoke("cloud:restore-confirmation-retry", { id: payload?.id }),
  restoreCloudBackup: (payload) => ipcRenderer.invoke("cloud:backup-restore", payload || {}),
  restoreCloudPackage: () => ipcRenderer.invoke("cloud:restore-package"),
  getUpdateStatus: () => ipcRenderer.invoke("update:status"),
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  enterMaintenanceUpdate: () => ipcRenderer.invoke("update:enter-maintenance"),
  cancelMaintenanceUpdate: () => ipcRenderer.invoke("update:cancel-maintenance"),
  getMaintenanceUpdateStatus: () => ipcRenderer.invoke("update:maintenance-status"),
  cancelUpdate: () => ipcRenderer.invoke("update:cancel"),
  acknowledgeUpdateInstall: () => ipcRenderer.invoke("update:acknowledge-install"),
  getAuthBootstrap: () => ipcRenderer.invoke("auth:bootstrap"),
  setupInitialAdmin: (payload) => ipcRenderer.invoke("auth:setup-initial-admin", payload || {}),
  getAdminRecoveryChallenge: (payload) => ipcRenderer.invoke("auth:recovery-challenge", payload || {}),
  recoverAdminPassword: (payload) => ipcRenderer.invoke("auth:recover-admin", payload || {}),
  getAdminRecoveryStatus: () => ipcRenderer.invoke("auth:admin-recovery-status"),
  updateAdminRecovery: (payload) => ipcRenderer.invoke("auth:update-admin-recovery", payload || {}),
  regenerateAdminRecoveryCode: (payload) => ipcRenderer.invoke("auth:regenerate-recovery-code", payload || {}),
  login: (credentials) => profiledInvoke("auth:login", credentials || {}),
  logout: () => ipcRenderer.invoke("auth:logout"),
  getSession: () => ipcRenderer.invoke("auth:session"),
  getAppState: () => profiledInvoke("app:get-state"),
  saveAppState: (state, meta) => ipcRenderer.invoke("app:save-state", state, meta || {
    action: "external-state-save",
    baseRevision: Number(state?.__revision || 0)
  }),
  bootstrapDatabase: () => profiledInvoke("db:bootstrap"),
  queryDatabaseList: (options) => profiledInvoke("db:query-list", options || {}),
  cancelDatabaseTask: (payload) => ipcRenderer.invoke('db:cancel-task', { taskId: payload?.taskId }),
  getAutomaticBackupStatus: () => ipcRenderer.invoke('db:automatic-backup-status'),
  retryAutomaticBackup: () => ipcRenderer.invoke('db:automatic-backup-retry'),
  onDatabaseTaskProgress: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('db:task-progress', listener);
    return () => ipcRenderer.removeListener('db:task-progress', listener);
  },
  moneyMigrationList: () => ipcRenderer.invoke('db:money-migration-list'),
  moneyMigrationRead: (payload) => ipcRenderer.invoke('db:money-migration-read',payload || {}),
  moneyMigrationCreate: () => ipcRenderer.invoke('db:money-migration-create'),
  moneyMigrationSave: (payload) => ipcRenderer.invoke('db:money-migration-save',payload || {}),
  moneyMigrationPrepare: (payload) => ipcRenderer.invoke('db:money-migration-prepare',payload || {}),
  moneyMigrationBuild: (payload) => ipcRenderer.invoke('db:money-migration-build',payload || {}),
  moneyMigrationHandoff: (payload) => ipcRenderer.invoke('db:money-migration-handoff',payload || {}),
  moneyMigrationImport: (payload) => ipcRenderer.invoke('db:money-migration-import',payload || {}),
  moneyMigrationRestore: (payload) => ipcRenderer.invoke('db:money-migration-restore',payload || {}),
  createIsolatedImport: (payload) => ipcRenderer.invoke("app:create-isolated-import",payload || {}),
  queryDatabaseStats: (options) => profiledInvoke("db:query-stats", options || {}),
  queryDatabaseDetail: (options) => profiledInvoke("db:query-detail", options || {}),
  queryDatabaseDeleteBlock: (options) => ipcRenderer.invoke("db:query-delete-block", options || {}),
  queryDictionaryItemBlock: (options) => ipcRenderer.invoke("db:query-dictionary-item-block", options || {}),
  getDatabaseEngineStatus: () => ipcRenderer.invoke("db:engine-status"),
  checkDatabaseHealth: (options) => ipcRenderer.invoke("db:health-check", options || {}),
  exportDatabaseHealthReport: (options) => ipcRenderer.invoke("db:export-health-report", options || {}),
  exportDiagnostics: () => ipcRenderer.invoke("app:export-diagnostics"),
  reportRendererError: (payload) => ipcRenderer.send("app:renderer-diagnostic", payload || {}),
  previewBusinessNo: (options) => profiledInvoke("db:preview-business-no", options || {}),
  mutateDatabase: (mutation) => profiledInvoke("db:mutate", mutation || {}),
  resetAppState: (meta) => ipcRenderer.invoke("app:reset-state", meta || {}),
  exportData: (options) => ipcRenderer.invoke("app:export-data", options || {}),
  importData: (payload) => ipcRenderer.invoke("app:import-data", payload || {}),
  previewImport: (payload) => ipcRenderer.invoke("app:preview-import", payload || {}),
  selectImportPreview: (payload) => ipcRenderer.invoke("app:select-import-preview", payload || {}),
  commitImport: (payload) => ipcRenderer.invoke("app:commit-import", payload || {}),
  exportReportWorkbook: (workbook) => ipcRenderer.invoke("app:export-report-workbook", workbook),
  exportReportWorkbookFromDatabase: (workbook) => ipcRenderer.invoke("app:export-report-workbook-from-database", workbook || {}),
  exportTodayReport: (options) => ipcRenderer.invoke("app:export-today-report", options || {}),
  exportFinanceReport: (options) => ipcRenderer.invoke("app:export-finance-report", options || {}),
  getMobileStatus: () => ipcRenderer.invoke("app:get-mobile-status"),
  getDisplayMetrics: () => ipcRenderer.invoke("app:get-display-metrics"),
  respondWindowClose: (payload) => ipcRenderer.invoke("app:window-close-response", payload || {}),
  listPrinters: () => ipcRenderer.invoke("print:list-printers"),
  renderPrintPreview: (payload) => ipcRenderer.invoke("print:render-preview", payload || {}),
  printPreview: (payload) => ipcRenderer.invoke("print:execute", payload || {}),
  savePrintPreviewPdf: (payload) => ipcRenderer.invoke("print:save-pdf", payload || {}),
  disposePrintPreview: (token) => ipcRenderer.invoke("print:dispose", token || ""),
  openExternal: (url) => ipcRenderer.invoke("app:open-external", url),
  ai: {
    listProviders: () => ipcRenderer.invoke("ai:providers/list"),
    revealProviderKey: (payload) => ipcRenderer.invoke("ai:providers/reveal-key", payload || {}),
    saveProvider: (payload) => ipcRenderer.invoke("ai:providers/save", payload || {}),
    deleteProvider: (payload) => ipcRenderer.invoke("ai:providers/delete", payload || {}),
    testProvider: (payload) => ipcRenderer.invoke("ai:providers/test", payload || {}),
    probeProvider: (payload) => ipcRenderer.invoke("ai:providers/probe", payload || {}),
    listModels: (payload) => ipcRenderer.invoke("ai:models/list", payload || {}),
    updateModel: (payload) => ipcRenderer.invoke("ai:models/update", payload || {}),
    discoverModels: (payload) => ipcRenderer.invoke("ai:models/discover", payload || {}),
    testModel: (payload) => ipcRenderer.invoke("ai:models/test", payload || {}),
    updateCatalog: () => ipcRenderer.invoke("ai:models/update-catalog"),
    getCatalog: () => ipcRenderer.invoke("ai:catalog/get"),
    getRoutes: () => ipcRenderer.invoke("ai:routes/get"),
    saveRoute: (payload) => ipcRenderer.invoke("ai:routes/save", payload || {}),
    getChatHistory: (payload) => ipcRenderer.invoke("ai:chat/history", payload || {}),
    chooseAttachments: (payload) => ipcRenderer.invoke("ai:attachments/choose", payload || {}),
    previewAttachment: (payload) => ipcRenderer.invoke("ai:attachments/preview", payload || {}),
    removeAttachment: (payload) => ipcRenderer.invoke("ai:attachments/remove", payload || {}),
    startChat: (payload) => ipcRenderer.invoke("ai:chat/start", payload || {}),
    previewDataPermission: (payload) => ipcRenderer.invoke("ai:permissions/preview", payload || {}),
    cancelChat: (payload) => ipcRenderer.invoke("ai:chat/cancel", payload || {}),
    deleteChat: (payload) => ipcRenderer.invoke("ai:chat/delete", payload || {}),
    updateChat: (payload) => ipcRenderer.invoke("ai:chat/update", payload || {}),
    listReminders: (payload) => ipcRenderer.invoke("ai:reminders/list", payload || {}),
    getReminderSettings: () => ipcRenderer.invoke("ai:reminders/settings"),
    runReminders: () => ipcRenderer.invoke("ai:reminders/run"),
    updateReminderSettings: (payload) => ipcRenderer.invoke("ai:reminders/update-settings", payload || {}),
    generateRestock: (payload) => ipcRenderer.invoke("ai:restock/generate", payload || {}),
    exportRestock: (payload) => ipcRenderer.invoke("ai:restock/export", payload || {}),
    createRestockDraft: (payload) => ipcRenderer.invoke("ai:restock/create-draft", payload || {}),
    previewDocument: () => ipcRenderer.invoke("ai:documents/preview"),
    listDocuments: (payload) => ipcRenderer.invoke("ai:documents/list", payload || {}),
    getDocument: (payload) => ipcRenderer.invoke('ai:documents/detail', { jobId: payload?.jobId }),
    confirmDocument: (payload) => ipcRenderer.invoke("ai:documents/confirm", payload || {}),
    deleteDocument: (payload) => ipcRenderer.invoke("ai:documents/delete", payload || {}),
    listHealth: () => ipcRenderer.invoke("ai:health/list"),
    resetHealth: (payload) => ipcRenderer.invoke("ai:health/reset", payload || {}),
    onStreamEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("ai:stream-event", listener);
      return () => ipcRenderer.removeListener("ai:stream-event", listener);
    }
  },
  onAppStateUpdated: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("app:state-updated", listener);
    return () => ipcRenderer.removeListener("app:state-updated", listener);
  },
  onMobileStatusUpdated: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("app:mobile-status-updated", listener);
    return () => ipcRenderer.removeListener("app:mobile-status-updated", listener);
  },
  onMobileEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("app:mobile-event", listener);
    return () => ipcRenderer.removeListener("app:mobile-event", listener);
  },
  onDisplayMetricsChanged: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("app:display-metrics-updated", listener);
    return () => ipcRenderer.removeListener("app:display-metrics-updated", listener);
  },
  onWindowCloseRequested: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("app:window-close-request", listener);
    return () => ipcRenderer.removeListener("app:window-close-request", listener);
  },
  onWindowCloseFocus: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("app:window-close-focus", listener);
    return () => ipcRenderer.removeListener("app:window-close-focus", listener);
  },
  onSafeShutdownError: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("app:safe-shutdown-error", listener);
    return () => ipcRenderer.removeListener("app:safe-shutdown-error", listener);
  },
  onSessionExpired: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("auth:session-expired", listener);
    return () => ipcRenderer.removeListener("auth:session-expired", listener);
  },
  onCloudStatusUpdated: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("cloud:status-updated", listener);
    return () => ipcRenderer.removeListener("cloud:status-updated", listener);
  },
  onCloudBackupProgress: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("cloud:backup-progress", listener);
    return () => ipcRenderer.removeListener("cloud:backup-progress", listener);
  },
  onUpdateStatus: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on("update:status-updated", listener);
    return () => ipcRenderer.removeListener("update:status-updated", listener);
  }
});
