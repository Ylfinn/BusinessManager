const fs=require('node:fs'),crypto=require('node:crypto');
const {normalizeDataContract}=require('../src/shared/update-data-contract');
function digest(file){return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');}
function recordInstallerContract(file,version,dataContract,sourceSnapshot){
  const record={version:String(version),formatVersion:1,fileSize:fs.statSync(file).size,sha512:digest(file),dataContract:normalizeDataContract(dataContract)};
  if(sourceSnapshot){
    require('./release-source-snapshot').assertSource(sourceSnapshot,sourceSnapshot);
    record.sourceSnapshot=sourceSnapshot;
  }
  fs.writeFileSync(file+'.data-contract.json',JSON.stringify(record,null,2)+'\n');return record;
}
function readInstallerContract(file,version){
  const record=JSON.parse(fs.readFileSync(file+'.data-contract.json','utf8'));
  if(record.formatVersion!==1||record.version!==version||record.fileSize!==fs.statSync(file).size||record.sha512!==digest(file))throw new Error('安装包与数据契约构建记录不匹配，请重新完成构建；禁止套用另一个安装包的契约。');
  return {...record,dataContract:normalizeDataContract(record.dataContract)};
}
module.exports={recordInstallerContract,readInstallerContract};
