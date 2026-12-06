'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

async function runTest({ engine = 'builtin', version = 2 } = {}) {
  const helper = require('./store-source-fixture.cjs');
  const record = {
    name: 'history-name-resave', engine, mode: `v${version}`,
    directory: helper.fixtureDirectory('history-name-resave'),
    gui: false, network: false, checks: []
  };
  const stability = helper.captureStability(['src/store.js', 'src/shared/mobile-order.js'], [
    __filename, path.join(__dirname, 'facade-worker-fixture.cjs'),
    path.join(__dirname, 'observed-worker-adapter.cjs')
  ]);
  const failures = [];
  let fixture, failure;
  const check = (name, verify) => {
    try {
      verify();
      record.checks.push({ name, passed: true });
    } catch (error) {
      record.checks.push({ name, passed: false, message: error.message });
      failures.push(`${name}: ${error.message}`);
    }
  };
  try {
    assert([1, 2].includes(version));
    fixture = await require('./facade-worker-fixture.cjs').createFixture({ engine, money2: version === 2 });
    record.directory = fixture.directory;
    record.sourceSha256 = fixture.sourceSha256;
    const mutate = fixture.mutate;
    if (version === 1) await mutate('desktop-onboarding-start', { mode: 'new' });
    const setup = await fixture.invoke('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', {
      mode: 'disabled', ...fixture.actor
    });
    await fixture.invoke('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', {
      versionId: setup.versionId, confirmed: true, ...fixture.actor
    });
    const customer = '历史名称客户', salesRep = '历史名称销售';
    const price = version === 2 ? '1000' : 1000;
    const amount = version === 2 ? 100000 : 1000;
    await mutate('desktop-sales-rep-save', { name: salesRep, baseSalary: version === 2 ? '0' : 0, commissionRate: 0 });
    await mutate('desktop-customer-save', {
      name: customer, salesRep, returnBalance: version === 2 ? '0' : 0, commissionBalance: version === 2 ? '0' : 0
    });
    const category = await mutate('desktop-goods-category-save', { name: '同名商品' });
    const goods = await mutate('desktop-goods-save', {
      categoryId: category.id, name: '同名商品', size: '12', color: 'NATURE', originalPrice: price, stock: 40
    });
    const line = (goodsId, size = '12') => ({ goodsId, size, color: 'NATURE', unitPrice: price, quantity: 1 });
    const definitions = [
      { name: '未付款订单', table: 'sales_order', items: 'sales_order_item', parentKey: 'order_id', numberKey: 'orderNo',
        create: payload => fixture.invoke('mutateDesktopOrderCreateInDatabase', { ...payload, ...fixture.actor }),
        save: payload => fixture.invoke('mutateDesktopOrderSaveInDatabase', { ...payload, ...fixture.actor }),
        result: result => result.order, extra: {} },
      { name: '无原单退货', table: 'return_order', items: 'return_order_item', parentKey: 'return_id', numberKey: 'returnNo',
        create: payload => mutate('desktop-return-save', payload), save: payload => mutate('desktop-return-save', payload),
        result: result => result.row, extra: { sourceOrderNo: '', priceOverrideReason: '历史名称核对用无原单退货' } },
      { name: '样品', table: 'sample_record', items: 'sample_record_item', parentKey: 'sample_id', numberKey: 'sampleNo',
        create: payload => mutate('desktop-sample-save', payload), save: payload => mutate('desktop-sample-save', payload),
        result: result => result.row, extra: { owner: 'history-name-resave' } },
      { name: '库存草稿', table: 'inventory_move', items: 'inventory_move_item', parentKey: 'move_id', numberKey: 'orderNo',
        create: payload => mutate('desktop-inventory-save', payload), save: payload => mutate('desktop-inventory-save', payload),
        result: result => result.row, extra: { owner: 'history-name-resave', isRestock: true, asDraft: true } }
    ];
    const payload = (definition, items, identity = {}) => ({
      customer, salesRep, ...definition.extra, ...identity, items
    });
    const read = (definition, id) => {
      const parent = fixture.rows(`SELECT * FROM ${definition.table} WHERE id=?`, [id])[0];
      assert(parent, `${definition.name} parent must exist`);
      return {
        parent, document: JSON.parse(parent.payload_json),
        items: fixture.rows(`SELECT * FROM ${definition.items} WHERE ${definition.parentKey}=? ORDER BY line_index,id`, [id])
      };
    };
    const verifyNames = (definition, id, expected) => {
      const saved = read(definition, id);
      assert.equal(saved.items.length, expected.size, `${definition.name} relational line count`);
      assert.equal(saved.document.items.length, expected.size, `${definition.name} saved document line count`);
      for (const item of saved.items) {
        assert(expected.has(item.goods_id), `${definition.name} unexpected goods identity`);
        const expectedName = expected.get(item.goods_id);
        assert.equal(item.item_name, expectedName, `${definition.name} relational historical name`);
        assert.equal(JSON.parse(item.payload_json).itemName, expectedName, `${definition.name} line payload historical name`);
        assert.equal(saved.document.items.find(row => row.goodsId === item.goods_id)?.itemName, expectedName,
          `${definition.name} document historical name`);
      }
      return saved;
    };
    for (const definition of definitions) {
      const result = definition.result(await definition.create(payload(definition, [line(goods.id)])));
      definition.id = result.id;
      definition.identity = { id: result.id, [definition.numberKey]: result[definition.numberKey] };
      verifyNames(definition, result.id, new Map([[goods.id, '同名商品']]));
    }
    const unchangedTables = ['goods', 'stock_history', 'order_payment', 'finance_transaction'];
    const originalBooks = fixture.books(unchangedTables);
    const returnBalances = () => fixture.rows('SELECT customer_id,currency_code,available_balance FROM customer_return_account ORDER BY customer_id,currency_code');
    const originalBalances = returnBalances();
    await mutate('desktop-goods-category-save', { id: category.id, name: '新分类' });
    for (const definition of definitions) {
      await definition.save(payload(definition, [line(goods.id)], definition.identity));
      check(`${definition.name} omitting names preserves the saved same-leaf snapshot`, () => {
        verifyNames(definition, definition.id, new Map([[goods.id, '同名商品']]));
      });
    }
    check('Name-only resaves preserve stock, funds, original payments and return balance', () => {
      assert.deepEqual(fixture.books(unchangedTables), originalBooks);
      assert.deepEqual(returnBalances(), originalBalances);
      assert.equal(fixture.rows('SELECT financial_effective,paid_amount FROM sales_order WHERE id=?', [definitions[0].id])[0].financial_effective, 0);
      assert.equal(fixture.rows('SELECT paid_amount FROM sales_order WHERE id=?', [definitions[0].id])[0].paid_amount, 0);
      const returned = read(definitions[1], definitions[1].id);
      assert.equal(returned.parent.source_order_no, '');
      assert.equal(returned.document.receivableReduction, 0);
      assert.equal(returned.document.returnAccountCreditAmount, amount);
      assert.equal(read(definitions[3], definitions[3].id).parent.status, '草稿');
    });
    const added = await mutate('desktop-goods-save', {
      categoryId: category.id, name: '新增商品', size: '14', color: 'NATURE', originalPrice: price, stock: 40
    });
    const forged = item => ({ ...item, itemName: '请求伪造名称', name: '请求伪造备用名称', snapshotName: '请求伪造快照' });
    const mixedNames = new Map([[goods.id, '同名商品'], [added.id, '新分类 新增商品']]);
    for (const definition of definitions) {
      await definition.save(payload(definition, [forged(line(added.id, '14')), forged(line(goods.id))], definition.identity));
      check(`${definition.name} forged old names cannot replace evidence and a new SKU uses the current catalog`, () => {
        const saved = verifyNames(definition, definition.id, mixedNames);
        if (definition.table === 'inventory_move') {
          assert.deepEqual(saved.items.map(item => item.goods_id), [added.id, goods.id]);
          assert.equal(saved.document.goodsName, '新分类 新增商品');
        } else {
          assert(saved.items.every(item => item.unit_price === amount && item.amount === amount));
        }
      });
      await definition.save(payload(definition, [line(goods.id), line(added.id, '14')], definition.identity));
      check(`${definition.name} subsequent omitted names retain both saved snapshots`, () => {
        verifyNames(definition, definition.id, mixedNames);
      });
      const fresh = definition.result(await definition.create(payload(definition, [forged(line(goods.id))])));
      check(`${definition.name} a new document cannot borrow another document snapshot through request names`, () => {
        verifyNames(definition, fresh.id, new Map([[goods.id, '新分类 同名商品']]));
      });
    }
    check('All saved parent documents keep the requested amount format and business identities', () => {
      for (const definition of definitions) {
        const saved = read(definition, definition.id);
        assert.equal(saved.document[definition.numberKey], definition.identity[definition.numberKey]);
        if (version === 2) {
          assert.equal(saved.document.currencyCode, 'NGN');
          assert(saved.items.every(item => item.money_currency_code === 'NGN' && item.amount_format_version === 2));
        }
      }
      assert.deepEqual(fixture.rows('PRAGMA foreign_key_check'), []);
    });
    for (const definition of definitions.filter(entry => entry.table !== 'sales_order')) {
      const duplicate = definition.result(await definition.create(payload(definition, [line(goods.id), line(goods.id)])));
      const identity = { id: duplicate.id, [definition.numberKey]: duplicate[definition.numberKey] };
      const historic = read(definition, duplicate.id);
      const database = new (require('node:sqlite').DatabaseSync)(fixture.file);
      try {
        database.exec('BEGIN IMMEDIATE');
        historic.document.items.forEach((item, index) => { item.itemName = index ? '原单历史名称乙' : '原单历史名称甲'; });
        database.prepare(`UPDATE ${definition.table} SET payload_json=? WHERE id=?`).run(JSON.stringify(historic.document), duplicate.id);
        historic.items.forEach((item, index) => {
          const saved = JSON.parse(item.payload_json); saved.itemName = historic.document.items[index].itemName;
          database.prepare(`UPDATE ${definition.items} SET item_name=?,payload_json=? WHERE id=?`).run(saved.itemName, JSON.stringify(saved), item.id);
        });
        database.exec('COMMIT');
      } finally { database.close(); }
      const original = read(definition, duplicate.id).document.items;
      assert.equal(new Set(original.map(item => item.documentLineId)).size, 2);
      const resaveLines = original.toReversed().map(item => ({ ...line(goods.id), documentLineId: item.documentLineId }));
      await definition.save(payload(definition, resaveLines, identity));
      check(`${definition.name} duplicate SKU lines retain their own stable identities`, () => {
        const saved = read(definition, duplicate.id).document.items;
        assert.equal(saved.length, 2);
        assert.deepEqual(saved.map(item => item.documentLineId).sort(), original.map(item => item.documentLineId).sort());
        assert(saved.every(item => item.itemName === original.find(previous => previous.documentLineId === item.documentLineId).itemName));
        if (definition.table === 'inventory_move') assert.deepEqual(saved.map(item => item.documentLineId), resaveLines.map(item => item.documentLineId));
      });
      const unchanged = fixture.books(['goods', 'stock_history', definition.table, definition.items, 'audit_log']);
      await assert.rejects(() => definition.save(payload(definition, [resaveLines[0], resaveLines[0]], identity)), /行身份不能重复/);
      await assert.rejects(() => definition.create(payload(definition, [resaveLines[0]])), /行身份与当前单据不一致/);
      await assert.rejects(() => definition.save(payload(definition, [line(goods.id), line(goods.id)], identity)), /重复商品必须保留/);
      check(`${definition.name} reused or foreign line identities cannot alter any business rows`, () => {
        assert.deepEqual(fixture.books(['goods', 'stock_history', definition.table, definition.items, 'audit_log']), unchanged);
      });
      const legacy = read(definition, duplicate.id);
      const legacyDatabase = new (require('node:sqlite').DatabaseSync)(fixture.file);
      try {
        for (const item of legacy.document.items) delete item.documentLineId;
        legacyDatabase.prepare(`UPDATE ${definition.table} SET payload_json=? WHERE id=?`).run(JSON.stringify(legacy.document), duplicate.id);
      } finally { legacyDatabase.close(); }
      await assert.rejects(() => definition.save(payload(definition, [line(goods.id), line(goods.id)], identity)), /历史名称无法唯一确认/);
      check(`${definition.name} ambiguous legacy duplicate names require review`, () => {
        assert.deepEqual(read(definition, duplicate.id).document.items, legacy.document.items);
      });
    }
    assert.equal(failures.length, 0, failures.join('\n'));
    record.assertionsCompleted = true;
  } catch (error) {
    failure = error;
  } finally {
    await helper.finalize(record, failure, () => fixture?.close(), stability);
  }
  if (record.passed) console.log(`HISTORY_NAME_RESAVE_TEST_PASS v${version} ${engine} ${record.checks.length}`);
  return record;
}

module.exports = { runTest };

if (require.main === module) {
  const engine = process.argv.find(argument => argument.startsWith('--engine='))?.slice(9) || 'builtin';
  const versionArgument = process.argv.find(argument => argument.startsWith('--version='));
  if (!['builtin', 'native'].includes(engine)) throw new Error('Unsupported fixture engine');
  if ((engine === 'native' && !process.versions.electron) || !versionArgument) {
    const executable = engine === 'native' ? require('../vendor/test-runner/node_modules/electron') : process.execPath;
    const versions = versionArgument ? [Number(versionArgument.slice(10))] : [1, 2];
    for (const version of versions) {
      const result = spawnSync(executable, [__filename, `--engine=${engine}`, `--version=${version}`], {
        cwd: path.join(__dirname, '..'), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true, stdio: 'inherit', timeout: 60000
      });
      if (result.error) console.error(result.error.stack);
      if (result.status !== 0) process.exitCode = 1;
    }
  } else {
    runTest({ engine, version: Number(versionArgument.slice(10)) })
      .catch(error => require('./store-source-fixture.cjs').failEarly(error, 'history-name-resave'));
  }
}
