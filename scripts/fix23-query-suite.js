const {spawnSync}=require('child_process');
const path=require('path');
for(const engine of ['native','sqljs']) for(const test of ['zero-prices','summary-contract','catalog-query','scope-aliases']) {
  const result=spawnSync(process.execPath,[path.join(__dirname,'fix23-query-test.js'),test,'--engine='+engine],{stdio:'inherit',windowsHide:true});
  if(result.status!==0)process.exit(result.status || 1);
}
console.log('FIX23_QUERY_SUITE_PASS');
