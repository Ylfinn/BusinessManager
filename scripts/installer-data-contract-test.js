const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {recordInstallerContract,readInstallerContract}=require('./installer-data-contract');
const {contractForMode}=require('../src/shared/update-data-contract');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-artifact-contract-')),file=path.join(root,'isolated.exe');
fs.writeFileSync(file,'installer fixture');assert.throws(()=>readInstallerContract(file,'0.1.26'));
recordInstallerContract(file,'0.1.26',contractForMode());assert.equal(readInstallerContract(file,'0.1.26').dataContract.amountFormatVersion,2);
assert.throws(()=>readInstallerContract(file,'0.1.25'),/不匹配/);
fs.appendFileSync(file,'changed');assert.throws(()=>readInstallerContract(file,'0.1.26'),/不匹配/);
console.log('INSTALLER_DATA_CONTRACT_PASS');
