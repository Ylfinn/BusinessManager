const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maintenanceAPI", {
  login: (value) => ipcRenderer.invoke("maintenance:login", value || {}),
  logout: () => ipcRenderer.invoke("maintenance:logout"),
  bootstrap: () => ipcRenderer.invoke("maintenance:bootstrap"),
  refresh: () => ipcRenderer.invoke("maintenance:refresh"),
  customers: (value) => ipcRenderer.invoke("maintenance:customers", value || {}),
  order: (value) => ipcRenderer.invoke("maintenance:order", value || {}),
  confirm: (value) => ipcRenderer.invoke("maintenance:confirm", value || {}),
  exportReport: () => ipcRenderer.invoke("maintenance:export-report"),
  exportRecovery: () => ipcRenderer.invoke("maintenance:export-recovery"),
  showData: () => ipcRenderer.invoke("maintenance:show-data"),
  continueUpdate: () => ipcRenderer.invoke("maintenance:continue")
});
