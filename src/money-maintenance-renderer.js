const api=window.moneyMaintenanceAPI,$=id=>document.getElementById(id);let epoch=0,busy=false;
const stages={'candidate-ready':'新版账本已准备好，当前账本尚未改变。',prepared:'升级准备完成，原账本已保留。','original-moved':'升级中断：原账本已保留，可以继续升级或安全恢复。','health-pending':'新版账本已安装并通过健康检查，尚未启用。请重新确认后继续，或恢复原账本。',active:'新账本已启用，可以进入软件。旧库自动回滚已禁止。','rolled-back':'原账本已恢复，可以返回软件。','recovery-required':'升级依据存在不一致，不能自动恢复或启用，请保留文件进行核对。'};
function render(state){$('login').hidden=true;$('workspace').hidden=false;$('company').textContent=state.companyName||'金额升级维护';$('statusText').textContent=stages[state.stage]||'请重新检查维护状态。';
  if(state.stage==='cancelled')$('statusText').textContent='本次维护已取消，原账本未改变。';
  $('install').hidden=!['candidate-ready','prepared','original-moved'].includes(state.stage);$('activate').hidden=state.stage!=='health-pending';$('restore').hidden=!state.canRestore||state.stage==='rolled-back';$('restore').textContent=state.stage==='candidate-ready'?'取消维护，返回软件':'恢复升级前账本';$('finish').hidden=!['active','rolled-back','cancelled'].includes(state.stage);$('confirmation').hidden=$('install').hidden&&$('activate').hidden;$('confirmed').checked=false;}
async function run(action,{recover=false}={}){if(busy)return;busy=true;const request=++epoch;$('message').textContent='正在处理，请稍候…';document.querySelectorAll('button').forEach(button=>button.disabled=true);$('confirmed').disabled=true;
  try{const result=await action();if(request===epoch){if(result?.stage)render(result);$('message').textContent='';}}
  catch(error){if(request===epoch){
    if(recover)try{const state=await api.status();if(request===epoch&&state?.stage)render(state);}catch{if(request===epoch){$('install').hidden=true;$('activate').hidden=true;$('confirmation').hidden=true;}}
    if(request===epoch)$('message').textContent=(error.message||String(error))+(recover?'\n操作已停止。请核对当前状态后重新确认；系统不会自动重试启用。':'');
  }}
  finally{if(request===epoch){busy=false;document.querySelectorAll('button').forEach(button=>button.disabled=false);$('confirmed').disabled=false;}}}
$('login').onsubmit=event=>{event.preventDefault();const form=new FormData(event.target),credentials={username:form.get('username'),password:form.get('password')};event.target.elements.password.value='';run(()=>api.login(credentials));};
async function activateAndFinish(){
  $('message').textContent='健康检查已通过，正在确认启用新版账本…';
  const active=await api.activate();if(active?.stage!=='active')throw new Error('启动器尚未确认启用，请重新核对维护状态。');
  render(active);$('message').textContent='新版账本已启用，正在进入软件…';await api.finish();return active;
}
$('install').onclick=()=>{if(!$('confirmed').checked){$('message').textContent='请核对升级摘要并勾选确认。';return;}run(async()=>{
  $('message').textContent='正在保留原账本、安装候选并检查…';const installed=await api.install();
  if(installed?.stage)render(installed);
  if(installed?.stage!=='health-pending')throw new Error('升级后的账本尚未通过健康检查，不能启用。');
  return activateAndFinish();
},{recover:true});};
$('activate').onclick=()=>{if(!$('confirmed').checked){$('message').textContent='请核对当前维护状态并重新勾选确认。';return;}run(async()=>{
  const state=await api.status();if(state?.stage)render(state);if(state?.stage!=='health-pending')throw new Error('维护状态已变化，请重新核对后继续。');
  return activateAndFinish();
},{recover:true});};
$('restore').onclick=()=>run(()=>api.restore());$('finish').onclick=()=>run(()=>api.finish());$('refresh').onclick=()=>run(()=>api.status());
$('logout').onclick=()=>run(async()=>{await api.logout();$('login').hidden=false;$('workspace').hidden=true;});
