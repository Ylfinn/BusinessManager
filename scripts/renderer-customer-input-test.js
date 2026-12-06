'use strict';

// Focused event/ownership fixtures stop the save at source attachment.
// Integration tests verify the subsequent financial and stock transaction.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  extractRenderer, createEditorFixture, FixtureEvent, flush, LINE_ITEM, sourceRow, probeSave
} = require('./fixtures/renderer-customer-input-event-fixture.cjs');

const TOTAL_CASES = 39;
const repository = path.resolve(__dirname, '..');
let sourceHash = null;
let activeCase = null;
let passedCount = 0;

function sourcePathFromArgs(args) {
  if (!args.length) return path.join(repository, 'src', 'renderer', 'app.js');
  if (args.length === 2 && args[0] === '--source') return path.resolve(args[1]);
  throw new Error('Usage: node scripts/renderer-customer-input-test.js [--source path]');
}

(async () => {
  const sourcePath = sourcePathFromArgs(process.argv.slice(2));
  const sourceBytes = fs.readFileSync(sourcePath);
  sourceHash = crypto.createHash('sha256').update(sourceBytes).digest('hex');
  const renderer = extractRenderer(sourceBytes.toString('utf8'));

  async function check(name, run) {
    activeCase = name;
    const fixtures = [];
    const create = async options => {
      const fixture = await createEditorFixture(renderer, options);
      fixtures.push(fixture);
      return fixture;
    };
    await run(create);
    await flush();
    fixtures.forEach(fixture => fixture.assertClean());
    passedCount++;
  }

  await check('physical smart customer input refreshes once', async create => {
    const h = await create();
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    assert.equal(h.counters.warnings, 0);
    assert.deepEqual({
      sourceQueries: h.counters.list, exactLookups: h.counters.exact,
      optionWrites: h.counters.options, productRefreshes: h.counters.products,
      previewSchedules: h.counters.previewTimers
    }, { sourceQueries: 1, exactLookups: 2, optionWrites: 1, productRefreshes: 1, previewSchedules: 1 });
    assert.equal(h.controls.customer.__smartInput.listeners.size, 0, 'Hidden inputs must not receive another business binding');
    assert.equal(h.controls.customer.__smartSearchInput.listeners.size, 0, 'Search inputs must not receive another business binding');
  });

  await check('input and change in one turn coalesce', async create => {
    const h = await create();
    h.input(h.controls.customer, 'Customer-B');
    h.change(h.controls.customer);
    await flush();
    assert.equal(h.counters.list, 1);
  });

  await check('change in a later turn still refreshes', async create => {
    const h = await create();
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    h.change(h.controls.customer);
    await flush();
    assert.equal(h.counters.list, 2);
  });

  await check('selection retains root input and change', async create => {
    const h = await create();
    h.select(h.controls.customer, 'Customer-B');
    await flush();
    assert.equal(h.counters.list, 1);
  });

  await check('same customer later refreshes changed business data', async create => {
    const h = await create();
    h.select(h.controls.customer, 'Customer-B');
    await flush();
    h.mode.listResponse = () => ({ rows: [{ orderNo: 'FRESH-SOURCE' }] });
    h.select(h.controls.customer, 'Customer-B');
    await flush();
    assert.equal(h.counters.list, 2, 'A permanent same-value cache would hide a newly added order');
    assert.equal(h.controls.source.__smartOptions.at(-1)?.value, 'FRESH-SOURCE');
  });

  await check('plain native customer input and change remain live', async create => {
    const h = await create({ nativeCustomer: true });
    h.input(h.controls.customer, 'Customer-B');
    h.change(h.controls.customer);
    await flush();
    assert.equal(h.counters.list, 1);
  });

  await check('bubbling hidden input keeps the current value', async create => {
    const h = await create();
    h.controls.customer.__smartInput.value = 'Customer-B';
    h.controls.customer.__smartInput.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    await flush();
    assert.equal(h.controls.customer.value, 'Customer-B');
    assert.equal(h.counters.list, 1);
  });

  await check('close before the queued callback starts no query', async create => {
    const h = await create();
    h.input(h.controls.customer, 'Customer-B');
    h.close();
    await flush();
    assert.equal(h.counters.exact, 0);
    assert.equal(h.counters.list, 0);
    assert.equal(h.counters.options, 0);
  });

  for (const boundary of ['close', 'new-modal', 'lifecycle', 'customer-detached', 'source-detached']) {
    await check('pending options reject ' + boundary, async create => {
      const h = await create();
      h.mode.listDeferred = true;
      h.input(h.controls.customer, 'Customer-B');
      await flush();
      h.reset();
      if (boundary === 'close') h.close();
      if (boundary === 'new-modal') { h.close(); h.state.modal = { row: {} }; h.context.modalLifecycleSequence++; }
      if (boundary === 'lifecycle') h.context.modalLifecycleSequence++;
      if (boundary === 'customer-detached') h.controls.customer.isConnected = false;
      if (boundary === 'source-detached') h.controls.source.isConnected = false;
      h.resolve('list');
      await flush();
      assert.equal(h.counters.options, 0);
      assert.equal(h.counters.products, 0);
    });
  }

  await check('old customer response cannot replace current options', async create => {
    const h = await create();
    h.mode.listDeferred = true;
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    h.input(h.controls.customer, 'Customer-C');
    await flush();
    h.resolve('list', entry => entry.args.filters.exactCustomer === 'Customer-C', { rows: [{ orderNo: 'CURRENT-SOURCE' }] });
    await flush();
    h.resolve('list', entry => entry.args.filters.exactCustomer === 'Customer-B', { rows: [{ orderNo: 'STALE-SOURCE' }] });
    await flush();
    assert.equal(h.controls.source.__smartOptions.at(-1)?.value, 'CURRENT-SOURCE');
  });

  await check('old exact lookup does not start an order query', async create => {
    const h = await create();
    h.mode.exactDeferred = true;
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    h.input(h.controls.customer, 'Customer-C');
    await flush();
    h.resolve('exact', entry => entry.args === 'Customer-B');
    await flush();
    assert.equal(h.counters.list, 0);
    h.resolve('exact', entry => entry.args === 'Customer-C');
    await flush();
    assert.equal(h.counters.list, 1);
  });

  await check('newer same-customer query wins without a value cache', async create => {
    const h = await create();
    h.mode.listDeferred = true;
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    const first = [...h.pending.list];
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    h.resolve('list', entry => !first.includes(entry), { rows: [{ orderNo: 'CURRENT-SOURCE' }] });
    await flush();
    h.resolve('list', entry => first.includes(entry), { rows: [{ orderNo: 'STALE-SOURCE' }] });
    await flush();
    assert.equal(h.counters.list, 2);
    assert.equal(h.controls.source.__smartOptions.at(-1)?.value, 'CURRENT-SOURCE');
  });

  await check('obsolete rejection does not clear newer options', async create => {
    const h = await create();
    h.mode.listDeferred = true;
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    h.input(h.controls.customer, 'Customer-C');
    await flush();
    h.resolve('list', entry => entry.args.filters.exactCustomer === 'Customer-C', { rows: [{ orderNo: 'CURRENT-SOURCE' }] });
    await flush();
    h.resolve('list', entry => entry.args.filters.exactCustomer === 'Customer-B', null, true);
    await flush();
    assert.equal(h.controls.source.__smartOptions.at(-1)?.value, 'CURRENT-SOURCE');
    assert.equal(h.counters.warnings, 0);
  });

  await check('current failed query can retry the same selection', async create => {
    const h = await create();
    h.mode.listDeferred = true;
    h.select(h.controls.customer, 'Customer-B');
    await flush();
    h.resolve('list', () => true, null, true);
    await flush();
    assert.equal(h.controls.source.__smartOptions.length, 0);
    h.select(h.controls.customer, 'Customer-B');
    await flush();
    h.resolve('list', () => true, { rows: [{ orderNo: 'RETRY-SOURCE' }] });
    await flush();
    assert.equal(h.controls.source.__smartOptions.at(-1)?.value, 'RETRY-SOURCE');
  });

  await check('obsolete source keyword response does not rebuild options', async create => {
    const h = await create();
    h.mode.listDeferred = true;
    h.controls.source.value = 'SELECTED-SOURCE';
    h.controls.source.__smartSearchInput.value = 'keyword-a';
    h.controls.source.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    await h.runTimers(120);
    h.controls.source.__smartSearchInput.value = 'keyword-b';
    h.controls.source.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    await h.runTimers(120);
    h.resolve('list', entry => entry.args.filters.search === 'keyword-b', { rows: [{ orderNo: 'CURRENT-SOURCE' }] });
    await flush();
    h.resolve('list', entry => entry.args.filters.search === 'keyword-a', { rows: [{ orderNo: 'STALE-SOURCE' }] });
    await flush();
    assert.equal(h.controls.source.__smartOptions.at(-1)?.value, 'CURRENT-SOURCE');
  });

  await check('older source detail cannot replace current lines', async create => {
    const h = await create();
    h.mode.detailDeferred = true;
    h.select(h.controls.source, 'SOURCE-A');
    await flush();
    h.select(h.controls.source, 'SOURCE-B');
    await flush();
    h.resolve('detail', entry => entry.args.businessNo === 'SOURCE-B', sourceRow('SOURCE-B'));
    await flush();
    h.reset();
    h.resolve('detail', entry => entry.args.businessNo === 'SOURCE-A', sourceRow('SOURCE-A', 99));
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
    assert.equal(h.counters.products, 0);
  });

  await check('source detail after close cannot load or refresh goods', async create => {
    const h = await create();
    h.mode.detailDeferred = true;
    h.select(h.controls.source, 'SOURCE-A');
    await flush();
    h.close();
    h.reset();
    h.resolve('detail');
    await flush();
    assert.equal(h.counters.goods, 0);
    assert.equal(h.counters.products, 0);
  });

  await check('goods await completing after close cannot refresh', async create => {
    const h = await create();
    h.mode.goodsDeferred = true;
    h.select(h.controls.source, 'SOURCE-A');
    await flush();
    assert.equal(h.pending.goods.length, 1);
    h.close();
    h.reset();
    h.resolve('goods');
    await flush();
    assert.equal(h.counters.products, 0);
  });

  await check('sales lookup after close does not write controls', async create => {
    const h = await create();
    h.mode.exactDeferred = true;
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    h.close();
    h.reset();
    h.resolve('exact');
    await flush();
    assert.equal(h.counters.sales, 0);
  });

  await check('initial pending detail survives same-customer input', async create => {
    const h = await create({
      row: { returnNo: 'RETURN-FIXTURE', date: '2026-11-07', customer: 'Customer-A', salesRep: '', sourceOrderNo: 'SOURCE-A', items: [] },
      initialMode: { detailDeferred: true }
    });
    assert.equal(h.pending.detail.length, 1);
    h.input(h.controls.customer, 'Customer-A');
    await flush();
    h.resolve('detail', () => true, sourceRow());
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
    assert.equal(h.pending.detail.length, 1);
  });

  await check('trusted query filter and page contract stays scoped', async create => {
    const h = await create();
    h.mode.listDeferred = true;
    h.input(h.controls.customer, 'Customer-B');
    await flush();
    assert.deepEqual([...new Set(h.pending.list.map(entry => entry.args.module))].sort(), ['orderManage', 'orderMoney']);
    for (const entry of h.pending.list) assert.deepEqual(JSON.parse(JSON.stringify(entry.args)), {
      module: entry.args.module, summaryOnly: true, filters: { exactCustomer: 'Customer-B' }, page: 1, pageSize: 50
    });
    h.resolve('list');
    await flush();
  });

  await check('native input checkpoints do not duplicate root refresh', async create => {
    const h = await create();
    await h.nativeInput(h.controls.customer, 'Customer-B');
    await flush();
    assert.equal(h.counters.list, 1, 'Synthetic root input and native bubbling can be separated by a microtask checkpoint');
    assert.equal(h.counters.exact, 2);
  });

  for (const ordering of ['save-then-preview', 'preview-first', 'save-then-same-order-change']) {
    await check('source consumers share ' + ordering, async create => {
      const h = await create({ items: [LINE_ITEM], stopAfterSourceAttach: true });
      h.controls.source.value = 'SOURCE-A';
      h.mode.detailDeferred = true;
      let saving;
      if (ordering === 'preview-first') {
        h.lineEditor.node.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
        await h.runTimers(140);
        saving = probeSave(h);
        await flush();
      } else {
        if (ordering === 'save-then-preview') h.lineEditor.node.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
        saving = probeSave(h);
        await flush();
        if (ordering === 'save-then-preview') await h.runTimers(140);
        else { h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true })); await flush(); }
      }
      assert.equal(h.counters.detail, 1, 'A same-source preview must not invalidate the source awaited by save');
      h.resolve('detail', () => true, sourceRow());
      await flush();
      await saving;
      assert.deepEqual(h.sourceConsumers, [{ sourcePresent: true, sourceMatches: true, lineLinked: true }]);
      assert.equal(h.counters.previewQueries, 0, 'Save cancels both queued and already waiting background previews');
      h.state.modal.onSaveSettled();
      await h.runTimers(140);
      assert.equal(h.counters.previewQueries, 1, 'The settled editor resumes one fresh preview');
      assert.equal(h.counters.detail, 1, 'Resumed preview keeps the correct shared source detail');
    });
  }

  await check('changed renderer context does not share older pending data', async create => {
    for (const field of ['epoch', 'user', 'role', 'ledger', 'revision']) {
      const h = await create();
      h.controls.source.value = 'SOURCE-A';
      h.mode.detailDeferred = true;
      h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
      await flush();
      const old = h.pending.detail[0];
      if (field === 'epoch') h.mode.scopeEpoch++;
      if (field === 'user') h.state.currentUser.id++;
      if (field === 'role') h.state.currentUser.role = 'different-fixture-role';
      if (field === 'ledger') h.state.data.settings.ledgerGeneration = 'different-fixture-ledger';
      if (field === 'revision') h.state.data.__revision++;
      h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
      await flush();
      assert.equal(h.counters.detail, 2, field + ' must start a fresh detail request');
      h.resolve('detail', entry => entry === old, sourceRow('SOURCE-A', 99));
      await flush();
      assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5);
      h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
      await flush();
      assert.equal(h.counters.detail, 2, 'The stale completion must not clear the new pending request');
      h.resolve('detail', entry => entry !== old, sourceRow());
      await flush();
      assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
    }
  });

  await check('invalidated same-value draft generation gets a fresh read', async create => {
    const h = await create();
    h.controls.source.value = 'SOURCE-A';
    h.mode.detailDeferred = true;
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    const old = h.pending.detail[0];
    h.controls.source.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2);
    const products = h.counters.products;
    h.resolve('detail', entry => entry === old, sourceRow('SOURCE-A', 99));
    await flush();
    assert.equal(h.counters.products, products);
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2);
    h.resolve('detail', entry => entry !== old, sourceRow());
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
  });

  await check('old source completion cannot clear newer pending promise', async create => {
    const h = await create();
    h.mode.detailDeferred = true;
    h.controls.source.value = 'SOURCE-A';
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    const old = h.pending.detail[0];
    h.controls.source.value = 'SOURCE-B';
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    h.resolve('detail', entry => entry === old, sourceRow('SOURCE-A', 99));
    await flush();
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2);
    h.resolve('detail', entry => entry !== old, sourceRow('SOURCE-B'));
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
  });

  await check('failed shared read clears for a same-value retry', async create => {
    const h = await create();
    h.controls.source.value = 'SOURCE-A';
    h.mode.detailDeferred = true;
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 1);
    h.resolve('detail', () => true, null, true);
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5);
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2);
    h.resolve('detail', entry => !entry.settled, sourceRow());
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
  });

  await check('save and preview share through pending goods hydration', async create => {
    const h = await create({ items: [LINE_ITEM], stopAfterSourceAttach: true });
    h.controls.source.value = 'SOURCE-A';
    h.mode.detailDeferred = h.mode.goodsDeferred = true;
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    h.resolve('detail', () => true, sourceRow());
    await flush();
    assert.equal(h.pending.goods.length, 1);
    h.lineEditor.node.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    const saving = probeSave(h);
    await flush();
    await h.runTimers(140);
    assert.equal(h.counters.detail, 1);
    assert.equal(h.pending.goods.length, 1);
    h.resolve('goods');
    await flush();
    await saving;
    assert.deepEqual(h.sourceConsumers, [{ sourcePresent: true, sourceMatches: true, lineLinked: true }]);
    assert.equal(h.counters.previewQueries, 0, 'Saving cancels the queued preview while source goods are hydrating');
    h.state.modal.onSaveSettled();
    await h.runTimers(140);
    assert.equal(h.counters.previewQueries, 1, 'The settled editor resumes its preview after goods hydration');
    assert.equal(h.counters.detail, 1);
    assert.equal(h.pending.goods.length, 1, 'Preview reuses the completed source hydration');
  });

  async function settledSource(create) {
    const h = await create();
    h.controls.source.value = 'SOURCE-A';
    h.mode.detailDeferred = true;
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    h.resolve('detail', () => true, sourceRow());
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
    return h;
  }

  await check('settled detail cache expires with renderer context', async create => {
    for (const field of ['epoch', 'user', 'role', 'ledger', 'revision']) {
      const h = await settledSource(create);
      if (field === 'epoch') h.mode.scopeEpoch++;
      if (field === 'user') h.state.currentUser.id++;
      if (field === 'role') h.state.currentUser.role = 'different-fixture-role';
      if (field === 'ledger') h.state.data.settings.ledgerGeneration = 'different-fixture-ledger';
      if (field === 'revision') h.state.data.__revision++;
      assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5, field + ' must retire the selected source consumer');
      h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
      await flush();
      assert.equal(h.counters.detail, 2, field + ' must not reuse a settled old-context row');
      h.resolve('detail', entry => !entry.settled, sourceRow('SOURCE-A', 21));
      await flush();
      assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 21);
    }
  });

  await check('settled detail cache expires with customer selection', async create => {
    const h = await settledSource(create);
    h.controls.customer.value = 'Customer-B';
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5);
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2);
    h.resolve('detail', entry => !entry.settled, sourceRow('SOURCE-A', 21));
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 21);
  });

  await check('input retires a settled same-source snapshot', async create => {
    const h = await settledSource(create);
    h.controls.source.dispatchEvent(new FixtureEvent('input', { bubbles: true }));
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5);
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2);
    h.resolve('detail', entry => !entry.settled, sourceRow('SOURCE-A', 21));
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 21);
  });

  await check('close retires a settled source consumer', async create => {
    const h = await settledSource(create);
    h.close();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5);
  });

  await check('blank source retires pending generation before restoration', async create => {
    const h = await create();
    h.controls.source.value = 'SOURCE-A';
    h.mode.detailDeferred = true;
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    const old = h.pending.detail[0];
    h.controls.source.value = '';
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    h.controls.source.value = 'SOURCE-A';
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2, 'Restoring a source after a blank read requires a fresh request');
    h.resolve('detail', entry => entry === old, sourceRow('SOURCE-A', 99));
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 5);
    h.controls.source.dispatchEvent(new FixtureEvent('change', { bubbles: true }));
    await flush();
    assert.equal(h.counters.detail, 2, 'The retired completion must not erase the new pending entry');
    h.resolve('detail', entry => entry !== old, sourceRow());
    await flush();
    assert.equal(h.lineOptions().unitPriceForGoods({ id: 1, size: 'S', color: 'C', price: 5 }), 20);
  });

  assert.equal(passedCount, TOTAL_CASES);
  console.log(JSON.stringify({ kind: 'renderer-customer-input-regression', sourceHash, passedCount, totalCount: TOTAL_CASES, success: true }));
})().catch(error => {
  console.error(`[renderer-customer-input] ${activeCase || 'source setup'}: ${error.message}`);
  console.log(JSON.stringify({ kind: 'renderer-customer-input-regression', sourceHash, passedCount, totalCount: TOTAL_CASES, success: false, failedCase: activeCase }));
  process.exitCode = 1;
});
