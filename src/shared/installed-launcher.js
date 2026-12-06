'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function installedLauncherProtocol(root){
  try{
    const directory=path.join(path.resolve(root),'launcher');
    const script=path.join(directory,'resources','app','launcher.js'),manifestPath=path.join(directory,'launcher-manifest.json');
    for(const target of [script,manifestPath,path.join(directory,'BusinessManagerLauncher.exe')]){
      if(!fs.statSync(target).isFile())return 0;
      let current=target;while(current){if(fs.lstatSync(current).isSymbolicLink())return 0;const parent=path.dirname(current);if(parent===current)break;current=parent;}
    }
    const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
    const protocol=manifest.moneyMigrationProtocol;
    if(manifest.product!=='BusinessManager'||manifest.formatVersion!==1||![2,3].includes(protocol)
      ||manifest.launcherSha256!==crypto.createHash('sha256').update(fs.readFileSync(script)).digest('hex'))return 0;
    if(protocol===3){
      if(!fs.readFileSync(script,'utf8').includes('const MAINTENANCE_PROTOCOL = 3;'))return 0;
      for(const name of ['launcher.js','maintenance-journal.js','update-data-contract.js','installed-launcher.js']){
        const file=path.join(directory,'resources','app',name);
        if(!fs.existsSync(file)||fs.lstatSync(file).isSymbolicLink()||!fs.statSync(file).isFile()
          ||manifest.protocolResources?.[name]!==crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'))return 0;
      }
    }
    return protocol;
  }catch{return 0;}
}
function installedLauncherSchemaVersion(root){
  if(installedLauncherProtocol(root)!==3)return 17;
  try{
    const directory=path.join(path.resolve(root),'launcher');
    const manifest=JSON.parse(fs.readFileSync(path.join(directory,'launcher-manifest.json'),'utf8'));
    const script=fs.readFileSync(path.join(directory,'resources','app','launcher.js'),'utf8');
    return manifest.maxDataSchemaVersion===19 && script.includes('const ORDER_PRICING_SCHEMA = 19;') ? 19 : 18;
  }catch{return 17;}
}
module.exports={installedLauncherProtocol,installedLauncherSchemaVersion};
