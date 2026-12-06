const fs=require('node:fs'),path=require('node:path');
const {spawn}=require('node:child_process');
function createMoneyLauncherClient({executable,script,manifestPath,development=false}){
  function check(){
    if(!fs.existsSync(executable)||!fs.existsSync(script))throw Object.assign(new Error('缺少兼容金额升级的启动器，请先安装桥接版本。'),{code:'MONEY_BRIDGE_REQUIRED'});
    if(!development){let manifest;try{manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));}catch{}
      const root=path.dirname(path.dirname(executable));
      if(manifest?.moneyMigrationProtocol!==3||require('./shared/installed-launcher').installedLauncherProtocol(root)!==3)throw Object.assign(new Error('当前启动器不支持安全金额升级，请先安装桥接修复版本。'),{code:'MONEY_BRIDGE_REQUIRED'});
      if(require('./shared/installed-launcher').installedLauncherSchemaVersion(root)<19)throw Object.assign(new Error('当前启动器尚不支持本单优惠结构，请先安装对应金额格式的过渡版本。'),{code:'UPDATE_PRICING_TRANSITION_REQUIRED'});}
  }
  return {check,acknowledge(request){
    check();return new Promise((resolve,reject)=>{
      const child=spawn(executable,[script,'--money-commit',request.taskDirectory,request.databasePath,request.taskId,String(process.pid)],
        {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['ignore','pipe','pipe']});
      let output='',errors='',settled=false;
      const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(result);};
      const timer=setTimeout(()=>{child.kill();finish(new Error('启动器确认超时，账本尚未开放经营。'));},45000);
      child.stdout.on('data',chunk=>{output+=chunk;if(output.length>65536){child.kill();finish(new Error('启动器返回了异常响应。'));}});
      child.stderr.on('data',chunk=>{if(errors.length<8192)errors+=chunk;});
      child.once('error',error=>finish(error));child.once('close',code=>{
        if(code!==0)return finish(new Error('启动器未确认金额升级；请保留维护状态并重试。'));
        let result;try{result=JSON.parse(output.trim());}catch{return finish(new Error('启动器确认响应无法验证。'));}
        if(!result||typeof result!=='object'||Array.isArray(result)||!result.acknowledgement||typeof result.acknowledgement!=='object'||Array.isArray(result.acknowledgement))return finish(new Error('启动器确认响应无法验证。'));
        const ack=result.acknowledgement;
        if(!result.ok||ack?.protocolVersion!==3||ack.taskId!==request.taskId||ack.ownerPid!==process.pid)return finish(new Error('启动器确认身份不一致。'));
        finish(null,ack);
      });
    });
  }};
}
module.exports={createMoneyLauncherClient};
