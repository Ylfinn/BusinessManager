const path=require('node:path');
const {pathToFileURL}=require('node:url');
async function openMoneyMaintenanceWindow({app,BrowserWindow,ipcMain,controllerOptions,finish}){
  let controller=null,initializationError=null;
  const initialize=async()=>{if(controller)return;try{controller=await require('./money-maintenance-controller').createMoneyMaintenanceController(controllerOptions);initializationError=null;}catch(error){initializationError=error;}};
  await initialize();
  const html=path.join(__dirname,'money-maintenance.html'),url=pathToFileURL(html).href;
  const win=new BrowserWindow({width:900,height:720,minWidth:640,minHeight:540,show:false,autoHideMenuBar:true,
    title:'金额升级维护',webPreferences:{preload:path.join(__dirname,'money-maintenance-preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',(event,target)=>{if(target!==url)event.preventDefault();});
  for(const action of ['login','logout','status','install','activate','restore','finish']){
    const channel='money-maintenance:'+action;ipcMain.removeHandler(channel);
    ipcMain.handle(channel,async(event,payload={})=>{
      if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame||event.senderFrame.url!==url)throw Error('维护请求来源无效。');
      if(!controller){await initialize();if(!controller)throw new Error('无法打开维护任务，请保留原数据库及任务文件后核对：'+(initializationError?.message||'未知原因'));}
      if(action==='finish'){const state=await controller.status();if(!['active','rolled-back','cancelled'].includes(state.stage))throw Error('维护尚未完成。');controller.close();await finish(state);return {ok:true};}
      return action==='login'?controller.login(payload):controller[action]();
    });
  }
  win.on('closed',()=>{controller?.close();app.exit(0);});win.once('ready-to-show',()=>win.show());await win.loadFile(html);return win;
}
module.exports={openMoneyMaintenanceWindow};
