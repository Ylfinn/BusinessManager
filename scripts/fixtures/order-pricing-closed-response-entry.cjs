// Delay only isolated test IPC responses after the real transaction/read finishes.
// The production main process and SQLite session checks still execute normally.
const {ipcMain}=require('electron');
const handle=ipcMain.handle.bind(ipcMain);
ipcMain.handle=(channel,handler)=>handle(channel,async(event,payload)=>{
  const result=await handler(event,payload),gate=globalThis.__pricingResponseGate;
  if(channel==='db:mutate' && gate && !gate.intercepted && payload.action===gate.action) {
    gate.intercepted=true;gate.operationId=payload.payload.operationId;gate.revision=result.revision;gate.stage='committed';
    if(gate.mode==='mutation-lost')await new Promise(resolve=>{gate.release=resolve;});
    throw new Error('TEST_RESPONSE_LOST_AFTER_COMMIT');
  }
  if(channel==='db:query-detail' && gate && payload.module==='orderPricingOperation'
      && payload.operationPayload?.operationId===gate.operationId) {
    if(gate.mode==='receipt-delay') {
      gate.stage='receipt-ready';
      await new Promise(resolve=>{gate.release=resolve;});
    }
    gate.stage='receipt-delivered';
  }
  return result;
});
require('../fix23-electron-entry.cjs');
