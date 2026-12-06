'use strict';
const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
(async () => {
  if (process.argv.includes('--legacy')) {
    await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native, beforeMigration: async store => {
      const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
      await action('desktop-sales-rep-save',{name:'Legacy Rep',baseSalary:'0',commissionRate:0});
      const buyer=await action('desktop-customer-save',{name:'Legacy Buyer',salesRep:'Legacy Rep'});
      await action('desktop-customer-save',{name:'Empty',salesRep:'Legacy Rep'});
      const category=await action('desktop-goods-category-save',{name:'Legacy customer test'});
      const goods=await action('desktop-goods-save',{name:'Item',categoryId:category.id,size:'8',color:'NATURE',originalPrice:10,stock:20});
      for(let i=0;i<4;i++) {
        const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Legacy Buyer',items:[{goodsId:goods.id,quantity:1}],actor:'admin'})).order;
        if(i<2) await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:i===0?0:2,collection:true,actor:'admin',actorId:1});
      }
      const actor={type:'salesRep',name:'Legacy Rep'};
      const list=await store.queryDatabaseList({module:'mobileCustomers',actor,includeDetails:false,filters:{segment:'arrears',sort:'arrears'}});
      assert.equal(list.total,1);assert.equal(list.summary.total,2);assert.equal(list.summary.owingCustomers,1);assert.equal(list.rows[0].arrearsAmount,18);
      assert.equal(list.rows[0].orderCount,2);assert(!Object.hasOwn(list.rows[0],'recentOrders'));
      for(const [customerOrderStatus,total] of [['all',4],['pending',2],['arrears',2]]) {
        const result=await store.queryDatabaseList({module:'mobileOrders',actor,summaryOnly:true,filters:{customerId:buyer.id,customerOrderStatus}});
        assert.equal(result.total,total);
      }
      return {};
    } });
    console.log('MOBILE_CUSTOMER_WORKBENCH_LEGACY_PASS',native?'native':'sqljs');return;
  }
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native });
  const store = fixture.store, action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  for (const name of ['Rep One','Rep Two']) await action('desktop-sales-rep-save', { name, baseSalary: '0', commissionRate: 0 });
  const alice = await action('desktop-customer-save', { name: 'Alice', salesRep: 'Rep One' });
  await action('desktop-customer-save', { name: 'Empty', salesRep: 'Rep One' });
  const other = await action('desktop-customer-save', { name: 'Other', salesRep: 'Rep Two' });
  const category = await action('desktop-goods-category-save', { name: 'Customer test' });
  const goods = await action('desktop-goods-save', { name: 'Item', categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '10', stock: 100 });
  const create = async customer => (await store.mutateDesktopOrderCreateInDatabase({ customer, items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin' })).order;
  const effective = [];
  for (const cashAmount of ['0','10','2']) {
    const order = await create('Alice'); effective.push(order.orderNo);
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount, collection: true, actor: 'admin', actorId: 1 });
  }
  for (let index = 0; index < 20; index++) await create('Alice');
  const otherOrder = await create('Other');
  const actor = { type: 'salesRep', name: 'Rep One' };
  const customers = (filters = {}, extra = {}) => store.queryDatabaseList({ module: 'mobileCustomers', actor, filters, includeDetails: false, ...extra });
  const orders = (filters = {}, extra = {}) => store.queryDatabaseList({ module: 'mobileOrders', actor, summaryOnly: true, pageSize: 20,
    filters: { customerId: alice.id, ...filters }, ...extra });
  const list = await customers();
  assert.equal(list.total, 2); assert.equal(list.summary.owingCustomers, 1); assert.equal(list.summary.purchasedCustomers, 1);
  assert.equal(list.summary.arrearsAmount, 1800);
  const row = list.rows.find(row => row.id === alice.id);
  assert.equal(row.orderCount, 3); assert.equal(row.purchaseAmount, 3000); assert.equal(row.settlementAmount, 1200); assert.equal(row.arrearsAmount, 1800);
  assert(!Object.hasOwn(row, 'recentOrders'), 'A lightweight directory must not read or send recent order details');
  assert.equal((await customers({ segment: 'arrears' })).total, 1);
  assert.equal((await customers({ segment: 'purchased' })).total, 1);
  assert.equal((await customers({ sort: 'arrears' })).rows[0].id, alice.id);
  assert.equal((await customers({ customerId: other.id })).total, 0);
  const page1 = await orders(), page2 = await orders({}, { page: 2 });
  assert.equal(page1.total, 23); assert.equal(page1.pageCount, 2); assert.equal(page1.rows.length, 20); assert.equal(page2.rows.length, 3);
  assert.equal(new Set([...page1.rows,...page2.rows].map(row => row.id)).size, 23);
  assert(page1.rows.every(row => !Object.hasOwn(row, 'items') && !Object.hasOwn(row, 'paymentRecords') && !Object.hasOwn(row, 'remark')));
  assert.equal((await orders({ customerOrderStatus: 'pending' })).total, 20);
  const debts = await orders({ customerOrderStatus: 'arrears' });
  assert.equal(debts.total, 2); assert(debts.rows.every(row => row.financialActive && row.arrearsAmount > 0));
  assert(debts.rows.some(row => row.orderNo === effective[0]), 'A zero collection must make debt financially effective');
  assert.equal((await orders({ customerId: other.id })).total, 0);
  assert.equal((await orders({ customerId: -1 })).total, 0);
  assert.equal((await orders({ currencyCode: 'NGN' })).total, 0);
  assert.equal((await orders({ search: effective[0] })).rows[0].orderNo, effective[0]);
  assert.equal((await orders({}, { actor: { type: 'user', salesRepScope: ['Rep One'], capabilities: { canViewCustomers: true, canViewOrders: false } } })).total, 0);
  await store.mutateOrderPaymentInDatabase({ orderNo: otherOrder.orderNo, cashAmount: '0', collection: true, actor: 'admin', actorId: 1 });
  await store.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge', { sourceCustomerId: other.id, targetCustomerId: alice.id, actor: 'admin', actorId: 1, reason: 'Verified test merge' });
  const admin = { type: 'user', salesRepScope: null, capabilities: { canViewCustomers: true, canViewOrders: true } };
  const limited = { ...admin, salesRepScope: ['Rep One'] };
  assert.equal((await orders({}, { actor: admin })).total, 24);
  assert.equal((await orders({}, { actor: limited })).total, 23);
  assert.equal((await orders({}, { actor: { type: 'customer', id: alice.id, name: 'Alice' } })).total, 24);
  const detail = await customers({ customerId: alice.id }, { includeDetails: true });
  assert.equal(detail.rows[0].recentOrders.length, 3, 'Default details preserve the recent financially effective order contract');
  console.log('MOBILE_CUSTOMER_WORKBENCH_PASS', native ? 'native' : 'sqljs');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
