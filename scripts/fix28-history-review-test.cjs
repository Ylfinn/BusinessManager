'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN' });
  const { store, SQL, file, readTable } = fixture;
  const actor = { actor: 'admin', actorId: 1, historyRepairAuthorized: true };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  try {
    await action('desktop-sales-rep-save', { name: 'History rep', baseSalary: '0', commissionRate: 0 });
    const customer = await action('desktop-customer-save', { name: 'History buyer', salesRep: 'History rep' });
    const category = await action('desktop-goods-category-save', { name: 'History goods' });
    const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Legacy item', originalPrice: '1000', stock: 20, size: '8', color: 'NATURE' });
    await assert.rejects(() => action('desktop-return-save', { customer: customer.name, items: [{ goodsId: goods.id, quantity: 1, unitPrice: '1000' }] }), /必须填写/);
    const returned = (await action('desktop-return-save', { customer: customer.name, priceOverrideReason: 'Historical return receipt', items: [{ goodsId: goods.id, quantity: 1, unitPrice: '1000', size: '8', color: 'NATURE' }] })).row;
    const db = new SQL.Database(fs.readFileSync(file));
    try {
      db.run(`INSERT INTO customer_commission_ledger(event_key,customer_id,customer_name_snapshot,period,event_type,occurred_at,return_id,return_no,
        currency_code,base_amount,earned_amount,deferred_amount,status,source_type,source_id,actor,created_at,payload_json)
        VALUES('fix28-legacy',$customer,'History buyer','2020-01','legacy_return_reversal','2020-01-02',$return,$no,
        'NGN',-100000,-10000,-10000,'posted','return_order',$no,'system-migration','2020-01-02','{"migrated":true,"preservedReversalAmount":10000,"preservedBaseAmount":100000}')`,
      { $customer: customer.id, $return: returned.id, $no: returned.returnNo });
      db.run("INSERT INTO customer_commission_period(period,business_time_zone,status,revision,payload_json) VALUES('2020-01','Africa/Lagos','closed',1,'{}')");
      fs.writeFileSync(file, Buffer.from(db.export()));
    } finally { db.close(); }
    const preserved = ['order_payment', 'goods', 'stock_history', 'customer_return_account', 'finance_transaction'];
    const before = Object.fromEntries(preserved.map(table => [table, readTable(table)]));
    const original = readTable('customer_commission_ledger').find(entry => entry.event_key === 'fix28-legacy');
    const repair = (name, payload) => store.mutateHistoryRepairInDatabase('desktop-history-repair-' + name, { ...actor, ...payload });
    const changeOriginal = value => {
      const connection = new SQL.Database(fs.readFileSync(file));
      try {
        connection.run("UPDATE return_order SET payload_json=json_set(payload_json,'$.commissionReversal',$amount) WHERE id=$id", { $amount: value, $id: returned.id });
        fs.writeFileSync(file, Buffer.from(connection.export()));
      } finally { connection.close(); }
    };
    changeOriginal(10000);
    const trusted = await repair('preview', { issueKey: 'unlinked-return-commission:' + returned.id });
    assert.equal(trusted.canApply, false);
    changeOriginal(0);
    const preview = await repair('preview', { issueKey: 'unlinked-return-commission:' + returned.id });
    assert.equal(preview.canApply, true, JSON.stringify(preview));
    assert.equal(preview.proposal.earnedDelta, 10000);
    assert.equal(preview.proposal.balanceDelta, 0);
    const confirmation = { previewId: preview.previewId, evidenceHash: preview.evidenceHash };
    await assert.rejects(() => repair('confirm', confirmation), /确认/);
    const result = await repair('confirm', { ...confirmation, confirmAmounts: true });
    assert(result.repaired && fs.existsSync(result.backupPath));
    assert.notEqual(result.period, '2020-01');
    assert.equal(readTable('customer_commission_period').find(period => period.period === '2020-01').status, 'closed');
    assert.deepEqual(readTable('customer_commission_ledger').find(entry => entry.event_key === 'fix28-legacy'), original);
    assert.equal(readTable('customer_commission_ledger').filter(entry => entry.customer_id === customer.id).reduce((total, entry) => total + entry.earned_amount, 0), 0);
    assert.deepEqual(Object.fromEntries(preserved.map(table => [table, readTable(table)])), before);
    const count = readTable('customer_commission_ledger').length;
    await repair('confirm', { ...confirmation, confirmAmounts: true });
    assert.equal(readTable('customer_commission_ledger').length, count);
    console.log('FIX28_HISTORY_REVIEW_PASS');
  } finally {
    await store.closeStoreWorkerConnections();
    const root = path.resolve(fixture.root);
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    assert(path.basename(root).startsWith('business-manager-money-v2-runtime-'));
    fs.rmSync(root, { recursive: true });
  }
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
