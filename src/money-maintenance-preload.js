const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('moneyMaintenanceAPI',Object.freeze(Object.fromEntries(['login','logout','status','install','activate','restore','finish']
  .map(action=>[action,payload=>ipcRenderer.invoke('money-maintenance:'+action,payload||{})]))));
