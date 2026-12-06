const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, '--native'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true
  });
  process.exit(result.status ?? 1);
}
const initSqlJs = require('../vendor/sqljs/node_modules/sql.js');
const { mutateCustomerCommission, commissionSetupState, assertCommissionSetupReady, resolveActiveRuleForCustomer } = require('../src/store/customer-commission');
const schema = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
function tx(db, action, payload) {
  db.run('BEGIN IMMEDIATE');
  try {
    const result = mutateCustomerCommission(db, action, { actorUsername: 'setup-test', ...payload });
    db.run('COMMIT');
    return result;
  } catch (error) { db.run('ROLLBACK'); throw error; }
}
(async () => {
  let SQL = await initSqlJs({ locateFile: file => require.resolve('../vendor/sqljs/node_modules/sql.js/dist/' + file) });
  if (native) {
    const Native = require('../vendor/native-sqlite/node_modules/better-sqlite3');
    SQL = { Database: class {
      constructor(bytes) { this.db = new Native(bytes ? Buffer.from(bytes) : ':memory:'); }
      params(p) { return Object.fromEntries(Object.entries(p || {}).map(([k,v]) => [k.replace(/^[$:@]/,''),v])); }
      run(sql,p) { if (!p || !Object.keys(p).length) this.db.exec(sql); else this.db.prepare(sql).run(this.params(p)); }
      exec(sql,p) { const stmt=this.db.prepare(sql), result=stmt.all(this.params(p)); const columns=stmt.columns().map(c=>c.name); return [{columns,values:result.map(r=>columns.map(c=>r[c]))}]; }
      export() { return this.db.serialize(); }
      close() { this.db.close(); }
    } };
  }
  for (const mode of ['disabled','product_monthly','monthly_tier','order_tier_instant','monthly_tier_instant','advanced']) {
    let db = new SQL.Database(); db.run(schema);
    assert.throws(() => assertCommissionSetupReady(db), { code: 'COMMISSION_SETUP_REQUIRED' });
    const selected = tx(db, 'desktop-commission-preset-apply', { mode, currencyCode:'NGN', businessTimeZone:'Africa/Lagos' });
    assert.equal(commissionSetupState(db).status, 'draft');
    assert.throws(() => assertCommissionSetupReady(db), { code: 'COMMISSION_SETUP_REQUIRED' });
    assert.equal(db.exec('SELECT COUNT(*) FROM commission_rule_assignment')[0].values[0][0], 0);
    assert.equal(tx(db, 'desktop-commission-preset-apply', { mode }).versionId, selected.versionId);
    assert.throws(() => tx(db, 'desktop-commission-rule-activate', { versionId:selected.versionId, initialSetup:true, reason:'forged' }), { code:'COMMISSION_SETUP_CONFIRMATION_REQUIRED' });
    const bytes=db.export();db.close();db=new SQL.Database(bytes);
    assert.equal(commissionSetupState(db).draftVersionId, selected.versionId);
    assert.throws(() => tx(db, 'desktop-commission-setup-confirm', { versionId:selected.versionId }), { code:'COMMISSION_SETUP_CONFIRMATION_REQUIRED' });
    assert.throws(() => tx(db, 'desktop-commission-setup-confirm', { versionId:selected.versionId, confirmed:true, draft:{...selected.version,currencyCode:'USD'} }), { code:'COMMISSION_SETUP_CURRENCY_MISMATCH' });
    assert.equal(db.exec('SELECT currency_code FROM commission_rule_version')[0].values[0][0],'NGN');
    const confirmed=tx(db, 'desktop-commission-setup-confirm', { versionId:selected.versionId, confirmed:true });
    assert.equal(confirmed.status,'active'); assert.equal(commissionSetupState(db).status,'confirmed');
    assert.doesNotThrow(() => assertCommissionSetupReady(db));
    assert.equal(tx(db, 'desktop-commission-setup-confirm', { versionId:selected.versionId, confirmed:true }).idempotent,true);
    assert.equal(db.exec('SELECT COUNT(*) FROM commission_rule_assignment')[0].values[0][0],1);
    const revised=tx(db,'desktop-commission-setup-revise',{});
    assert.equal(commissionSetupState(db).status,'draft');
    assert.equal(tx(db,'desktop-commission-setup-confirm',{versionId:revised.versionId,confirmed:true}).status,'active');
    const cancelled=tx(db,'desktop-commission-setup-revise',{});
    tx(db,'desktop-commission-rule-draft-delete',{versionId:cancelled.versionId,reason:'cancel revision'});
    assert.equal(commissionSetupState(db).status,'confirmed');
    assert.equal(commissionSetupState(db).confirmedVersionId,revised.versionId);
    assert.doesNotThrow(()=>assertCommissionSetupReady(db));
    console.log('SETUP_MODE_PASS',mode);db.close();
  }
  const db=new SQL.Database();db.run(schema);
  const first=tx(db,'desktop-commission-preset-apply',{mode:'monthly_tier'});
  const second=tx(db,'desktop-commission-preset-apply',{mode:'disabled'});
  assert.equal(first.versionId,second.versionId);
  assert.equal(db.exec('SELECT COUNT(*) FROM commission_rule_version')[0].values[0][0],1);
  tx(db,'desktop-commission-rule-draft-delete',{versionId:second.versionId,reason:'restart setup'});
  assert.equal(commissionSetupState(db).status,'pending');
  const restarted=tx(db,'desktop-commission-preset-apply',{mode:'disabled'});
  second.versionId=restarted.versionId;
  db.run("CREATE TRIGGER reject_setup BEFORE INSERT ON commission_rule_assignment BEGIN SELECT RAISE(ABORT,'forced rollback'); END");
  assert.throws(()=>tx(db,'desktop-commission-setup-confirm',{versionId:second.versionId,confirmed:true}),/forced rollback/);
  assert.equal(commissionSetupState(db).status,'draft');
  assert.equal(db.exec('SELECT status FROM commission_rule_version')[0].values[0][0],'draft');
  db.run('DROP TRIGGER reject_setup');
  db.run("INSERT INTO sales_order(id,order_no,payload_json) VALUES(1,'EXISTING','{}')");
  assert.throws(()=>tx(db,'desktop-commission-setup-confirm',{versionId:second.versionId,confirmed:true}),{code:'COMMISSION_INITIAL_SETUP_CONFLICT'});
  db.close();console.log('COMMISSION_SETUP_TEST_PASS');
})().catch(error=>{console.error(error);process.exitCode=1});
