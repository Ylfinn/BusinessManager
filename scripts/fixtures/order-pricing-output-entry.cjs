// File destinations and shell opening are isolated test facilities only.
const {dialog,shell}=require('electron');
dialog.showSaveDialog=async()=>({canceled:false,filePath:require('node:path').join(process.env.FRONTEND_AUDIT_RUN_ROOT,'pricing-output.xls')});
shell.openPath=async()=>'';
require('../fix23-electron-entry.cjs');
