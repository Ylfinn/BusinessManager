'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMoneyV2RuntimeFixture } = require('./fixtures/money-v2-runtime.cjs');
const { authorityFingerprint } = require('../src/store/worker-control');

const watchedTables = [
  'return_order', 'return_order_item', 'sales_order', 'sales_order_item', 'order_payment', 'order_payment_item_allocation',
  'customer', 'customer_return_account', 'customer_commission_account', 'customer_commission_ledger', 'commission_return_state',
  'goods', 'stock_history', 'finance_transaction', 'business_no_counter', 'audit_log', 'dashboard_revision'
];

function snapshot(fixture) {
  const database = new fixture.SQL.Database(fs.readFileSync(fixture.file));
  try {
    return Object.fromEntries(watchedTables.map(table => [table, fixture.rows(database, `SELECT * FROM ${table} ORDER BY rowid`)]));
  } finally {
    database.close();
  }
}

async function exercise(fixture) {
  const { store } = fixture;
  const repA = 'Scope Rep A', repB = 'Scope Rep B', buyer = 'Transfer Buyer';
  const admin = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
  const mutate = (actor, name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const adminAction = (name, payload) => mutate(admin, name, payload);

  async function sessionFor(id) {
    const state = await store.queryRuntimeState();
    const user = state.users.find(row => row.id === id);
    const role = state.roles.find(row => row.id === user.roleId);
    const isAdmin = role.id === Number(state.settings.systemAdminRoleId);
    const scope = require('../src/ai-context').normalizeDataScope(role.scope);
    return {
      actor: { actor: user.username, actorUsername: user.username, actorId: user.id }, role, isAdmin,
      filters: isAdmin || scope === 'all' ? {} : { __scopeSalesReps: scope === 'none' ? [] : role.dataScopeSalesReps },
      authority: { type: 'desktop', userId: user.id, fingerprint: authorityFingerprint(user, role, state.settings.systemAdminRoleId) }
    };
  }

  async function operator(code, reps) {
    const role = await adminAction('desktop-role-save', { code, name: code, permissions: ['returnService', 'customerManage'],
      scope: reps ? '指定销售代表' : '全部数据', dataScopeSalesReps: reps || [] });
    const user = await adminAction('desktop-user-save', { username: code, nickname: code, roleId: role.id, password: randomUUID(), status: '启用' });
    const session = await sessionFor(user.id);
    assert.equal(session.isAdmin, false);
    assert.deepEqual(session.filters, reps ? { __scopeSalesReps: reps } : {});
    await store.authorizeStoreWorkerRequest({ authority: session.authority });
    return session;
  }

  const category = await adminAction('desktop-goods-category-save', { name: 'Return scope' });
  for (const name of [repA, repB]) await adminAction('desktop-sales-rep-save', { name, baseSalary: '0', commissionRate: 0 });
  const customer = await adminAction('desktop-customer-save', { name: buyer, salesRep: repA });
  const goods = await adminAction('desktop-goods-save', { categoryId: category.id, name: 'Scope goods', size: '8', color: 'NATURE', originalPrice: '1000', stock: 20 });
  const { order } = await store.mutateDesktopOrderCreateInDatabase({ ...admin, customer: buyer, salesRep: repA, items: [{ goodsId: goods.id, quantity: 8 }] });
  await store.mutateOrderPaymentInDatabase({ ...admin, orderNo: order.orderNo, cashAmount: '1000', collection: true });
  const line = order.items[0];
  const items = quantity => [{ goodsId: goods.id, sourceOrderLineId: line.lineId, size: line.size, color: line.color, quantity }];
  const preview = (session, quantity, previous) => store.queryDatabaseList({ module: 'commissionReturnPreview', businessNo: order.orderNo,
    actorUserId: session.actor.actorId, filters: session.filters, items: items(quantity), ...(previous && { rowId: previous.id, returnNo: previous.returnNo }) });
  const save = async (session, quantity, previous) => (await mutate(session.actor, 'desktop-return-save', { customer: buyer, salesRep: repA,
    sourceOrderNo: order.orderNo, items: items(quantity), ...(previous && { id: previous.id, returnNo: previous.returnNo }) })).row;
  const remove = (session, row) => mutate(session.actor, 'desktop-return-delete', { id: row.id, returnNo: row.returnNo });

  async function denied(label, operation, code, status = 403) {
    const before = snapshot(fixture);
    await assert.rejects(operation, { code, status }, label);
    const after = snapshot(fixture);
    for (const table of watchedTables) assert.deepEqual(after[table], before[table], `${label}: ${table} changed`);
  }

  async function checkWritesDenied(session, previous, code) {
    await denied(`${code} create`, () => save(session, 1), code);
    await denied(`${code} edit`, () => save(session, 3, previous), code);
    await denied(`${code} delete`, () => remove(session, previous), code);
  }

  function checkPersisted(quantity) {
    const active = fixture.readTable('return_order').filter(row => row.source_order_no === order.orderNo && !row.deleted_at);
    assert.equal(active.length, quantity ? 1 : 0);
    if (quantity) assert.equal(active[0].receivable_reduction, quantity * 100000);
    assert.equal(fixture.readTable('sales_order').find(row => row.id === order.id).return_receivable_reduction, quantity * 100000);
  }

  const selected = await operator('scope_only_a', [repA]);
  const shared = await operator('scope_a_and_b', [repA, repB]);
  const unrestricted = await operator('scope_all_reps', null);
  const administrator = await sessionFor(admin.actorId);
  assert.equal(administrator.isAdmin, true);
  assert.equal(fixture.readTable('app_meta').find(row => row.key === 'finance_link_enabled')?.value || '0', '0');

  assert.equal((await preview(selected, 1)).grossReturnAmount, 100000);
  const original = await save(selected, 1);
  checkPersisted(1);
  await adminAction('desktop-customer-save', { id: customer.id, name: buyer, salesRep: repB });
  assert.equal(fixture.readTable('customer').find(row => row.id === customer.id).sales_rep, repB);
  assert.equal(fixture.readTable('sales_order').find(row => row.id === order.id).sales_rep, repA);
  assert.equal(fixture.readTable('return_order').find(row => row.id === original.id).sales_rep, repA);
  await denied('preview after transfer', () => preview(selected, 1), 'DATA_SCOPE_FORBIDDEN');
  await denied('edit preview after transfer', () => preview(selected, 2, original), 'DATA_SCOPE_FORBIDDEN');
  await checkWritesDenied(selected, original, 'DATA_SCOPE_FORBIDDEN');

  assert.equal((await preview(shared, 2, original)).grossReturnAmount, 200000);
  await save(shared, 2, original);
  checkPersisted(2);
  await remove(shared, original);
  checkPersisted(0);
  const allowed = await save(shared, 1);
  checkPersisted(1);

  assert.equal((await preview(unrestricted, 2, allowed)).grossReturnAmount, 200000);
  await save(unrestricted, 2, allowed);
  checkPersisted(2);
  await adminAction('desktop-role-save', { ...unrestricted.role, permissions: ['customerManage'] });
  const revoked = await sessionFor(unrestricted.actor.actorId);
  assert.equal(revoked.isAdmin, false);
  assert.deepEqual(revoked.filters, {});
  assert.deepEqual(fixture.readTable('role_permission').filter(row => row.role_id === revoked.role.id).map(row => row.permission_code), ['customerManage']);
  await denied('stale worker authority', () => store.authorizeStoreWorkerRequest({ authority: unrestricted.authority }), 'SESSION_EXPIRED', 401);
  await store.authorizeStoreWorkerRequest({ authority: revoked.authority });
  await checkWritesDenied(revoked, allowed, 'FORBIDDEN');

  assert.equal((await preview(administrator, 1, allowed)).grossReturnAmount, 100000);
  await save(administrator, 1, allowed);
  checkPersisted(1);
  await remove(administrator, allowed);
  checkPersisted(0);
  const adminReturn = await save(administrator, 1);
  checkPersisted(1);
  await remove(administrator, adminReturn);
  checkPersisted(0);
}

async function main() {
  const inheritedRoot = process.env.BUSINESS_MANAGER_USER_DATA;
  let fixture;
  try {
    fixture = await createMoneyV2RuntimeFixture({ currency: 'NGN' });
    await exercise(fixture);
  } finally {
    try {
      await fixture?.store.closeStoreWorkerConnections();
    } finally {
      const candidate = fixture?.root || process.env.BUSINESS_MANAGER_USER_DATA;
      if (candidate && candidate !== inheritedRoot) {
        const root = path.resolve(candidate);
        assert.equal(fs.realpathSync(root), root);
        assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
        assert(path.basename(root).startsWith('business-manager-money-v2-runtime-'));
        fs.rmSync(root, { recursive: true });
      }
    }
  }
  console.log('RETURN_SCOPE_OWNERSHIP_PASS');
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
