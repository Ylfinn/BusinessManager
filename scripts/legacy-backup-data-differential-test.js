'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto'), { DatabaseSync } = require('node:sqlite');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
const Database = native ? require('../src/store/sqlite-driver').getNativeDatabase() : DatabaseSync;
if (native) assert.equal(require('../src/store/sqlite-driver').nativeDriverStatus().driver, 'better-sqlite3');
const { createLegacyBackupData } = require('../src/store/legacy-backup-data');
const sources = require('../src/store/relational-array-sources');
const person = require('../src/shared/person-name'), money = require('../src/shared/money');
const backup = require('../src/store/business-backup'), stream = require('../src/store/backup-stream');
const repository = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-legacy-backup-differential-'));
const directory = require('./test-evidence-path').validationPath('business'); fs.mkdirSync(directory, { recursive: true });
const evidencePath = path.join(directory, 'legacy-backup-data-differential-' + (native ? 'native-' : 'builtin-') + Date.now().toString(36) + '.json');
const storeText = fs.readFileSync(path.join(repository, 'src/store.js'), 'utf8');
function originalFunction(name, following) {
  const start = storeText.indexOf('function ' + name + '('), end = storeText.indexOf(following, start);
  assert(start >= 0 && end > start, 'The existing production function boundary changed: ' + name);
  return storeText.slice(start, end).trim();
}
const normalizationSource = originalFunction('normalizeStateForSchemaV3', 'function migrationMoneyTotals(');
const textSource = originalFunction('text', 'function normalizedCurrencySymbol(');
const numberSource = originalFunction('number', 'const ALLOWED_TABLES');
// Compile the exact current production function and its two local helpers.
// Currency rounding, line association and legacy-name rules are never copied
// into this test or the implementation under test.
const normalize = new Function('normalizeLegacyPersonNameInPlace', 'normalizeMoneyState', 'strictFiniteNumber', 'roundMoney',
  '"use strict";\n' + textSource + '\n' + numberSource + '\nreturn (' + normalizationSource + ');')(
  person.normalizeLegacyPersonNameInPlace, money.normalizeMoneyState, money.strictFiniteNumber, money.roundMoney);
const sourceNames = ['src/store/legacy-backup-data.js', 'src/store.js', 'src/shared/money.js', 'src/shared/person-name.js', 'src/store/relational-array-sources.js'];
const hashes = () => Object.fromEntries(sourceNames.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, name))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), root, kind: 'author-differential-validation-not-independent-approval', beforeHashes: hashes(),
  productionNormalizerSha256: crypto.createHash('sha256').update(normalizationSource).digest('hex'), cases: [] };
const clone = value => structuredClone(value), jsonValue = value => JSON.parse(JSON.stringify(value));
function freeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); } return value; }
function fixture(configs) {
  const old = person.legacyPersonName(), current = person.CANONICAL_PERSON_NAME;
  const value = Object.fromEntries(sources.map(([key]) => [key, []]));
  value.settings = { currencyHistoryPreserved: false, companyNote: old + ' 的设置', nested: { names: [old, '保留名称'] } };
  value.applicationNote = { text: old + ' 的完整旧备份', names: [old] };
  value.configs = configs;
  value.customers = [{ id: 1, name: old, salesRep: ' ' + old + ' ', returnBalance: 123, commissionBalance: '17', commissionRecoveryBalance: 2.75,
    commissionSettlements: [{ period: '2020-01', paidAmount: 51, receivedAmount: '12.6', amount: 0, grossAmount: 99.1, recoveryApplied: 7, commissionAmount: 25.1 }] }];
  value.salesReps = [{ id: 1, name: old, baseSalary: 123.75, commissionRecoveryBalance: 55, salaryHistory: [{ baseSalary: 51 }, { baseSalary: 75.4 }] }];
  value.goodsCategories = [{ id: 1, name: old + '分类', priority: 1.5, children: [{ name: old }] }];
  value.goods = [{ id: 1, name: old + '商品', price: 123, originalPrice: 125.51, basePrice: '51', listPrice: 2.1,
    imageUrl: 'old-image', image: 'image-data', picture: 'picture-data', quantity: 2 }];
  value.orders = [
    { id: 201, orderNo: 'SO-20200101-00001', customer: ' ' + old + ' ', salesRep: old, clientOrderId: null, orderAmount: 557, payableAmount: '557', paidAmount: '1.25', currencyCode: 'NGN',
      items: [{ goodsId: 1, size: '8', color: 'NATURE', unitPrice: '125.51', quantity: 2, originalPrice: 151, discountedPrice: 123.9 },
        { line_id: 'stored-line-2', goodsId: 2, size: '10', color: 'BLACK', unitPrice: 151, quantity: 2, amount: 302 }],
      paymentRecords: [{ amount: 101, cashAmount: '99.6', actualAmount: 2.7, actualPaidAmount: 3.1, returnDeduction: 51, returnDeductionAmount: 4.8,
        refundDeduction: 6.2, refundDeductionAmount: 7.4, commissionDeduction: 2, commissionDeductionAmount: 9.9, remaining: 101.2, note: old }] },
    { id: 202, orderNo: ' old-void-2 ', customer: old, salesRep: old, voidedAt: '2020-01-01T12:00:00Z', voidedBy: old, voidReason: old + '原因', status: '已作废', arrearsAmount: 777,
      items: [{ goodsId: 2, size: '10', color: 'BLACK', unitPrice: 51, quantity: 1, amount: 51 }] },
    { id: 203, orderNo: 'ambiguous-lines', customer: old, salesRep: old,
      items: [{ goodsId: 3, size: '12', color: 'NATURE', unitPrice: 10.6, quantity: 1 }, { goodsId: 3, size: '12', color: 'NATURE', unitPrice: 10.6, quantity: 2 }] },
    { id: 204, customer: old, salesRep: old, items: [{ goodsId: 4, size: '14', color: 'NATURE', unitPrice: 51.1, quantity: 1 }] },
    { id: 205, orderNo: old + '-historical-no', customer: old, salesRep: old,
      items: [{ goodsId: 5, lineId: 'preserved-id', size: '16', color: 'NATURE', unitPrice: 80.4, quantity: 1 }] },
    { id: 206, orderNo: 'legacy-status-only', customer: old, salesRep: old, status: '已作废', stockDeducted: null,
      items: [{ goodsId: 6, lineId: 'already-present', size: '18', color: 'NATURE', unitPrice: 51, quantity: 1, amount: 51 }] },
    { id: 207, orderNo: 'integer-history', customer: old, salesRep: old, clientOrderId: 123, stockDeducted: false, orderAmount: 51, payableAmount: 51, paidAmount: 51, arrearsAmount: 0,
      currencyCode: 'USD', items: [{ goodsId: 7, size: '20', color: 'NATURE', unitPrice: 51, quantity: 1, amount: 51 }] }
  ];
  value.returns = [
    { id: 301, returnNo: 'RT-unique', sourceOrderNo: 'SO-20200101-00001', customer: old,
      items: [{ goodsId: 1, size: '8', color: 'NATURE', unitPrice: 125.51, quantity: 1 }] },
    { id: 302, returnNo: 'RT-ambiguous', sourceOrderNo: 'ambiguous-lines', customer: old,
      items: [{ goodsId: 3, size: '12', color: 'NATURE', unitPrice: 10.6, quantity: 1 }] },
    { id: 303, returnNo: 'RT-empty-source', customer: old,
      items: [{ goodsId: 4, size: '14', color: 'NATURE', unitPrice: 51.1, quantity: 1 }] },
    { id: 304, returnNo: 'RT-missing-source', sourceOrderNo: 'missing-order', customer: old,
      deductionAmount: 51, currentUnitPrice: 12.6, manualUnitPrice: 7.4, priceDifference: 4.8,
      items: [{ goodsId: 9, size: '22', color: 'BLUE', unitPrice: 12.6, quantity: 1, currentUnitPrice: 12.6, manualUnitPrice: 7.4 }] },
    { id: 305, returnNo: 'RT-preserve-association', sourceOrderNo: 'SO-20200101-00001', customer: old,
      items: [{ goodsId: 2, source_order_line_id: 'explicit-legacy-line', associationStatus: 'manually-confirmed', size: '10', color: 'BLACK', unitPrice: 151, quantity: 1 }] },
    { id: 306, returnNo: 'RT-normalized-order-name', sourceOrderNo: current + '-historical-no', customer: old,
      items: [{ goodsId: 5, size: '16', color: 'NATURE', unitPrice: 80.4, quantity: 1 }] },
    { id: 307, returnNo: 'RT-trimmed-source', sourceOrderNo: ' old-void-2 ', customer: old,
      items: [{ goodsId: 2, size: '10', color: 'BLACK', unitPrice: 51, quantity: 1 }] },
    { id: 308, returnNo: 'RT-empty-no-candidate', sourceOrderNo: '', customer: old,
      items: [{ goodsId: 99, size: '24', color: 'BLUE', unitPrice: 51, quantity: 1 }] }
  ];
  value.sampleRecords = [{ id: 1, name: old, items: [{ goodsId: 1, unitPrice: 51, amount: 12.6, quantity: 1 }] }];
  value.inventoryMoves = [{ id: 1, actor: old, items: [{ goodsId: 2, unitPrice: 75.6, amount: 151, lineIndex: 1 }, { goodsId: 1, unitPrice: 51, amount: 51.1, lineIndex: 2 }] }];
  value.goodsPriceHistory = [{ id: 1, beforePrice: 51, afterPrice: 12.6, actor: old }];
  value.stockHistory = [{ id: 1, actor: old, note: { source: old }, goodsName: '历史商品名保持' }];
  value.users = [{ id: 1, username: 'legacy-user', nickname: old, permissions: [old + '-permission'] }];
  value.roles = [{ id: 1, name: old + '-role', scope: '全部', dataScopeSalesReps: [old] }];
  value.devices = [{ id: 1, user: { displayName: old } }];
  value.dictionaries = [{ id: 1, name: old + '-dictionary', items: [{ id: 2, name: old }, { id: 1, name: '保留排序' }] }];
  value.auditLog = [{ id: 1, actor: old, detail: { before: { customer: old }, after: { salesRep: old } } }];
  value.financialAdjustments = [{ id: 1, orderAmount: 51, payableAmount: 125.6, cashAmount: 0.75, returnDeduction: 2.5, commissionDeduction: 3.4,
    customerCommission: -12.6, salesCommission: 5.9, actor: old }];
  return jsonValue(value);
}
function provider(original, normalized) {
  const db = new Database(':memory:'), queries = [], lookups = [];
  for (const [key, table] of sources) {
    db.exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY,payload_json TEXT NOT NULL${key === 'orders' ? ',lookup_no TEXT NOT NULL' : ''})`);
    const insert = db.prepare(`INSERT INTO ${table} VALUES(${key === 'orders' ? '?,?,?' : '?,?'})`);
    for (const row of original[key]) {
      const args = [row.id, JSON.stringify(row)];
      if (key === 'orders') args.push(String(normalized.orders.find(value => value.id === row.id)?.orderNo ?? '').trim());
      insert.run(...args);
    }
  }
  db.exec('CREATE INDEX independent_source_order_lookup ON sales_order(lookup_no,id); PRAGMA query_only=ON');
  const lookup = db.prepare('SELECT payload_json FROM sales_order WHERE lookup_no=? ORDER BY id LIMIT 1');
  const sourceBefore = sources.map(([, table]) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  return { db, queries, lookups,
    iterate(sql) { queries.push(sql); return db.prepare(sql).iterate(); },
    lookupOrder(key, details) { lookups.push({ key, ...details }); return lookup.get(key) ?? null; },
    verifyUnchanged() { assert.deepEqual(sources.map(([, table]) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()), sourceBefore); },
    plan: db.prepare('EXPLAIN QUERY PLAN SELECT payload_json FROM sales_order WHERE lookup_no=? ORDER BY id LIMIT 1').all('') };
}
async function checkCase(name, original) {
  freeze(original); const inputBefore = JSON.stringify(original);
  const expected = normalize(clone(original), { preserveExistingMoney: true });
  const supplied = provider(original, expected); let calls = 0, largestBusinessContext = 0;
  try {
    const data = createLegacyBackupData({ baseState: original, settings: original.settings, configs: original.configs,
      normalizeState(state, options) {
        calls++; assert.equal(options.preserveExistingMoney, true);
        const lengths = sources.filter(([key]) => key !== 'configs').map(([key]) => state[key]?.length || 0);
        assert(lengths.every(length => length <= 1), 'A row normalization must never assemble a full business list');
        largestBusinessContext = Math.max(largestBusinessContext, lengths.reduce((a, b) => a + b, 0));
        return normalize(state, options);
      }, iterate: supplied.iterate, lookupOrder: supplied.lookupOrder, arraySource: stream.arraySource });
    assert.equal(supplied.queries.length, 0, 'Constructing the file source must not read full business arrays');
    const output = path.join(root, name + '.json');
    const written = await stream.writeCanonicalFile(data, output);
    const actual = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.deepEqual(actual, JSON.parse(backup.canonicalJson(expected)), name + ': streamed values differ from the full production normalizer');
    assert.equal(written.fileSha256, backup.checksum(expected), name + ': whole-state canonical checksum differs');
    for (const [key] of sources) assert.equal(backup.checksum(actual[key]), backup.checksum(expected[key]), name + ': array checksum differs: ' + key);
    const second = await stream.hashCanonicalValue(data); assert.equal(second.fileSha256, written.fileSha256, 'Iterator factories must be safely reusable');
    assert.equal(JSON.stringify(original), inputBefore); supplied.verifyUnchanged();
    assert.equal(actual.orders.find(row => row.id === 207).orderAmount, 51, 'Historical integer totals must stay unchanged even for NGN');
    assert.equal(actual.returns.find(row => row.id === 302).associationPending, true);
    assert.equal(actual.returns.find(row => row.id === 301).items[0].associationStatus, 'linked');
    assert.equal(actual.returns.find(row => row.id === 306).items[0].sourceOrderLineId, 'preserved-id');
    assert.equal(actual.orders.find(row => row.id === 202).status, '已删除');
    assert.deepEqual(actual.inventoryMoves[0].items.map(row => row.goodsId), [2, 1]);
    assert(!person.containsLegacyPersonName(actual));
    assert(supplied.plan.some(row => /SEARCH.*independent_source_order_lookup/.test(row.detail)));
    evidence.cases.push({ name, passed: true, checksum: written.fileSha256, bytes: written.fileBytes, normalizedRows: sources.reduce((n, [key]) => n + actual[key].length, 0),
      normalizerCalls: calls, largestBusinessContext, sourceQueries: supplied.queries.length, indexedOrderLookups: supplied.lookups.length, lookupPlan: supplied.plan });
  } finally { supplied.db.close(); }
}
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
(async () => {
  try {
    await checkCase('usd-history', fixture([{ id: 1, code: 'currency_code', value: 'USD' }, { id: 2, code: 'company_name', value: person.legacyPersonName() + '公司' }]));
    await checkCase('ngn-history', fixture([{ id: 1, code: 'currency_code', value: 'NGN' }, { id: 2, code: 'currency_symbol', value: '₦' }]));
    await checkCase('currency-symbol-fallback', fixture([{ id: 1, code: 'currency_symbol', value: '$' }]));
    await checkCase('conflicting-currency-configuration', fixture([{ id: 1, code: 'currency_symbol', value: '$' }, { id: 2, code: 'currency_code', value: 'NGN' }, { id: 3, code: 'currency_code', value: 'USD' }]));
    for (let variant = 0; variant < 20; variant++) {
      const value = fixture([{ id: 1, code: 'currency_code', value: variant % 2 ? 'NGN' : 'USD' }]);
      const price = [1.49, 1.5, 24.99, 25.01, 49.99, 50.01, 99.5, 100.5, 151, 151.2][variant % 10];
      value.orders[0].items[0].unitPrice = price; value.returns[0].items[0].unitPrice = price;
      if (variant % 3 === 0) { delete value.orders[0].orderAmount; delete value.orders[0].payableAmount; value.orders[0].paidAmount = 0; }
      if (variant % 4 === 0) value.orders[0].items[0].line_id = 'preexisting-' + variant;
      await checkCase('rounding-variant-' + String(variant).padStart(2, '0'), value);
    }
    const invalid = fixture([{ id: 1, code: 'currency_code', value: 'USD' }]); invalid.goods[0].price = '9007199254740992';
    let fullFailure; try { normalize(clone(invalid), { preserveExistingMoney: true }); } catch (error) { fullFailure = error; }
    assert.equal(fullFailure?.code, 'NUMERIC_VALUE_INVALID');
    const source = provider(invalid, fixture([{ id: 1, code: 'currency_code', value: 'USD' }]));
    try {
      const data = createLegacyBackupData({ normalizeState: normalize, baseState: invalid, configs: invalid.configs, settings: invalid.settings,
        iterate: source.iterate, lookupOrder: source.lookupOrder, arraySource: stream.arraySource });
      await assert.rejects(stream.hashCanonicalValue(data), error => error.code === fullFailure.code && error.message === fullFailure.message);
      source.verifyUnchanged();
    } finally { source.db.close(); }
    evidence.cases.push({ name: 'invalid-money-matches-original-rejection', passed: true, code: fullFailure.code });
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root); }
  console.log('LEGACY_BACKUP_DATA_DIFFERENTIAL_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
