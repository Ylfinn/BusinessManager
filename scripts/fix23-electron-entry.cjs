const fs = require('fs');
const path = require('path');
const Module = require('module');
const { app } = require('electron');
const snapshot = path.resolve(process.env.FRONTEND_AUDIT_SNAPSHOT);
const root = path.resolve(process.env.FRONTEND_AUDIT_RUN_ROOT);
for (const [name, dir] of Object.entries({ appData: 'roaming', userData: 'data', sessionData: 'chrome', temp: 'temp', documents: 'documents', desktop: 'desktop', downloads: 'downloads', crashDumps: 'crash-dumps', logs: 'logs' })) {
  const target = path.join(root, dir);
  fs.mkdirSync(target, { recursive: true });
  app.setPath(name, target);
}
app.setAppPath(snapshot);
global.fetch = async () => { throw new Error('Frontend audit blocks outgoing fetch; use mocked IPC only'); };
for (const name of ['http', 'https']) {
  const transport = require(name);
  transport.request = () => { throw new Error('Frontend audit blocks outgoing HTTP'); };
  transport.get = transport.request;
}
const originalLoad = Module._load;
Module._load = function(name, parent, isMain) {
  if(process.env.MONEY_BACKUP_QUERY_RACE==='1'&&parent?.filename===path.join(snapshot,'src','main.js')&&['./store','./store/desktop-store'].includes(name)){
    const store=originalLoad.call(this,name,parent,isMain);return {...store,async queryDatabaseList(options){
      if(globalThis.pauseMoneyQuery===options.module){globalThis.pauseMoneyQuery=null;const result=await store.queryDatabaseList(options);await new Promise(resolve=>{globalThis.resumeMoneyQuery=resolve;});return result;}
      return store.queryDatabaseList(options);
    }};
  }
  if (process.env.NGN_RESTORE_PROBE === '1' && parent?.filename === path.join(snapshot, 'src', 'main.js') && name === './cloud-backup') {
    const original=originalLoad.call(this,name,parent,isMain);
    return {...original,createCloudBackupService(...args){const service=original.createCloudBackupService(...args);
      service.restorePackage=async()=>{globalThis.ngnRestoreCalls=(globalThis.ngnRestoreCalls||0)+1;throw new Error('NGN_RESTORE_BOUNDARY');};return service;}};
  }
  if (process.env.FIX23_MOCK_AI === '1' && parent?.filename === path.join(snapshot, 'src', 'main.js') && name === './ai-service') {
    const original = originalLoad.call(this,name,parent,isMain);
    return {...original,createAiService(...args) {
      const service=original.createAiService(...args);
      service.chat=async options=>{(globalThis.__fix23AiCalls ||= []).push(options);return {content:'本地模型测试回复',providerId:'fixture',modelId:'model',latencyMs:1};};
      return service;
    }};
  }
  if (parent?.filename === path.join(snapshot, 'src', 'main.js') && name === './mobile-server') {
    const status = () => ({ running: false, urls: [], port: null, clients: [] });
    return { createMobileServer: () => ({ status, start: async () => status(), stop: async () => {}, invalidateActorSessions() {}, invalidateAllSessions() {} }) };
  }
  return originalLoad.call(this, name, parent, isMain);
};
app.on('web-contents-created', (_event, contents) => {
  contents.session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: /^https?:/i.test(details.url) });
  });
});
require(path.join(snapshot, 'src', 'main.js'));
if (process.env.FIX23_MOCK_AI === '1') globalThis.__fix23Store = require(path.join(snapshot,'src','store.js'));
if (process.env.NGN_SETUP_REPAIR === '1') globalThis.__ngnSetupLegacyFixture = async payload => {
  const data=await require(path.join(snapshot,'src','store.js')).loadState();
  require(path.join(snapshot,'src','shared','mobile-order.js')).applyDesktopReturnSaveMutation(data,payload);
  return data;
};
