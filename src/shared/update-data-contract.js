'use strict';
// This contract describes the executable, not a client-selected money unit.
const contracts={
  bridge:{protocolVersion:2,mode:'bridge',schemaVersion:17,backupFormatVersion:8,snapshotVersion:2,amountFormatVersion:1,minimumLauncherProtocol:0,readableAmountFormats:[1]},
  'v2-compat':{protocolVersion:3,mode:'v2',schemaVersion:18,backupFormatVersion:9,snapshotVersion:3,amountFormatVersion:2,minimumLauncherProtocol:3,readableAmountFormats:[1,2]},
  v2:{protocolVersion:3,mode:'v2',schemaVersion:19,backupFormatVersion:10,snapshotVersion:4,amountFormatVersion:2,minimumLauncherProtocol:3,readableAmountFormats:[1,2]}
};
function contractForMode(mode='v2'){
  if(!Object.hasOwn(contracts,mode))throw Object.assign(new Error('不支持的安装数据契约。'),{code:'UPDATE_DATA_CONTRACT_INVALID'});
  return {...contracts[mode],readableAmountFormats:[...contracts[mode].readableAmountFormats]};
}
function normalizeDataContract(value){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Object.assign(new Error('缺少目标数据契约。'),{code:'UPDATE_DATA_CONTRACT_INVALID'});
  const expected=contractForMode(value.mode==='v2' && value.schemaVersion===18 ? 'v2-compat' : value.mode);
  if(Object.keys(value).length!==Object.keys(expected).length||Object.entries(expected).some(([key,item])=>JSON.stringify(value[key])!==JSON.stringify(item)))throw Object.assign(new Error('目标数据契约的结构、金额格式或升级协议不一致。'),{code:'UPDATE_DATA_CONTRACT_INVALID'});
  return expected;
}
function assertUpgradeCapability(value,launcherProtocol,{hasExistingInstallation=true,dataSchemaCapability=18}={}){
  const contract=normalizeDataContract(value);
  if(hasExistingInstallation&&(!Number.isInteger(launcherProtocol)||launcherProtocol<contract.minimumLauncherProtocol))throw Object.assign(new Error('请先安装保持原金额格式的桥接版本，完成安全启动器升级后，再安装金额 V2 版本。'),{code:'UPDATE_BRIDGE_REQUIRED'});
  if(hasExistingInstallation && contract.schemaVersion>dataSchemaCapability)throw Object.assign(new Error('当前启动器尚不能识别 19 版数据契约。已有金额 V2 账本请先安装保持结构 18 的过渡包；格式 1 账本请先安装兼容桥接修复包。'),{code:'UPDATE_PRICING_TRANSITION_REQUIRED'});
  return contract;
}
module.exports={contractForMode,normalizeDataContract,assertUpgradeCapability};
