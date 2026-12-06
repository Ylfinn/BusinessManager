// Fault injection lives only in the isolated Electron test entry point.
const {ipcMain}=require('electron');
const handle=ipcMain.handle.bind(ipcMain),lost=new Set();
ipcMain.handle=(channel,handler)=>handle(channel,channel==='db:mutate'?async(event,mutation)=>{
  const result=await handler(event,mutation);
  if(['desktop-order-create','desktop-order-pricing-save'].includes(mutation.action)&&mutation.payload?.pricing&&!lost.has(mutation.action)) {
    lost.add(mutation.action);throw new Error('TEST_RESPONSE_LOST_AFTER_COMMIT');
  }
  return result;
}:handler);
require('../fix23-electron-entry.cjs');
