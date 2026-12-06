const fs=require('node:fs'),path=require('node:path');
const active=new WeakSet();
function failure(cause){return Object.assign(new Error('账本正在执行排他维护，请稍后重试；本次操作未提交。',{cause}),{code:'DATABASE_MAINTENANCE_BUSY',status:423});}
function acquireDatabaseLease(databasePath,{exclusive=false}={}){
  databasePath=require('../shared/maintenance-journal').safePath(path.resolve(databasePath));
  const {DatabaseSync}=require('node:sqlite');
  const lockPath=path.join(path.dirname(path.resolve(databasePath)),'.business-manager-maintenance.sqlite');
  if(fs.existsSync(lockPath)&&fs.lstatSync(lockPath).isSymbolicLink())throw failure(Error('维护锁文件不能是链接。'));
  let lock;
  try{
    lock=new DatabaseSync(lockPath);lock.exec('PRAGMA busy_timeout=0');
    if(!lock.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='maintenance_lease'").get()){
      lock.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS maintenance_lease(id INTEGER PRIMARY KEY CHECK(id=1),protocol INTEGER NOT NULL); INSERT OR IGNORE INTO maintenance_lease VALUES(1,2); COMMIT');
    }
    lock.exec(exclusive?'BEGIN EXCLUSIVE':'BEGIN');
    if(lock.prepare('SELECT protocol FROM maintenance_lease WHERE id=1').get()?.protocol!==2)throw Error('维护协议不受支持。');
    let closed=false;
    const lease=Object.freeze({databasePath:path.resolve(databasePath),exclusive,
      valid(){return !closed&&active.has(lease);},
      close(){if(closed)return;closed=true;active.delete(lease);try{lock.exec('ROLLBACK');}finally{lock.close();}}});
    active.add(lease);return lease;
  }catch(error){if(lock){try{lock.exec('ROLLBACK');}catch{}try{lock.close();}catch{}}throw failure(error);}
}
function ownsExclusiveLease(lease,databasePath){const key=require('../shared/maintenance-journal').databaseKey;return Boolean(lease&&active.has(lease)&&lease.valid()&&lease.exclusive&&key(lease.databasePath)===key(path.resolve(databasePath)));}
function attachLease(sqlite,lease){
  const close=sqlite.db.close.bind(sqlite.db);let closed=false;
  sqlite.db.close=()=>{if(closed)return;closed=true;try{return close();}finally{lease.close();}};
  return sqlite;
}
module.exports={acquireDatabaseLease,ownsExclusiveLease,attachLease};
