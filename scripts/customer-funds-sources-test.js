const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { spawnSync } = require("node:child_process");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  });
  process.exit(result.status ?? 1);
}
const { CUSTOMER_FUNDS_SOURCE_SCHEMA_SQL, createCustomerFundsSourceStore } = require("../src/store/customer-funds-sources");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-customer-fund-sources-"));
const file = path.join(root, "sources.sqlite");
const cleanParams = params => Object.fromEntries(Object.entries(params).map(([key, value]) => [key.replace(/^[$:@]/, ""), value]));
(async () => {
  const SQL = native ? null : await require("../vendor/sqljs/node_modules/sql.js")();
  let raw, db;
  function open(bytes) {
    raw = native ? new (require("../vendor/native-sqlite/node_modules/better-sqlite3"))(file) : new SQL.Database(bytes);
    db = native ? {
      run(sql, params) { return params ? raw.prepare(sql).run(cleanParams(params)) : raw.exec(sql); },
      exec(sql, params = {}) {
        const statement = raw.prepare(sql), values = statement.all(cleanParams(params));
        const columns = statement.columns().map(column => column.name);
        return values.length ? [{ columns, values: values.map(row => columns.map(column => row[column])) }] : [];
      }
    } : raw;
  }
  const rows = (_db, sql, params = {}) => {
    if (native) return raw.prepare(sql).all(cleanParams(params));
    const statement = raw.prepare(sql);
    try { statement.bind(params); const values = []; while (statement.step()) values.push(statement.getAsObject()); return values; }
    finally { statement.free(); }
  };
  const scalar = (db, sql, params = {}, fallback = null) => Object.values(rows(db, sql, params)[0] || {})[0] ?? fallback;
  open();
  db.run(`PRAGMA foreign_keys=ON; CREATE TABLE customer(id INTEGER PRIMARY KEY); INSERT INTO customer VALUES(1),(2),(3);
    CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO app_meta VALUES('amount_format_version','1'),('finance_link_enabled','0'),('ledger_generation','g1');`);
  db.run(CUSTOMER_FUNDS_SOURCE_SCHEMA_SQL);
  let allowed = true, revision = 1;
  const context = { actorId: 1, customerId: 1, currencyCode: "NGN", ledgerGeneration: "g1", expectedRevision: 1, now: "2026-10-04T12:00:00.000Z" };
  const build = () => createCustomerFundsSourceStore(db, { rows, scalar,
    authorize: (_db, _action, actor) => { if (!allowed || actor.actorId !== 1 || actor.customerId === 2) throw Object.assign(new Error("forbidden"), { code: "FORBIDDEN" }); },
    assertRevision: (_db, actor) => { if (actor.expectedRevision !== revision) throw Object.assign(new Error("revision changed"), { code: "REVISION_CONFLICT" }); }
  });
  let funds = build(), sequence = 0;
  const run = (action, payload, apply, extra = {}) => funds.execute(action, { requestId: `request-${++sequence}`, payload }, { ...context, ...extra }, apply);
  const deposit = (value, extra = {}) => run("receipt", { amount: value }, api => ({ source: api.createSource({ amountMinor: value,
    sourceKind: "prepayment", refundable: true, occurredAt: "2026-06-01T00:00:00.000Z", originType: "receipt", originId: `receipt-${sequence}` }) }), extra);
  const beforeCount = () => Number(scalar(db, "SELECT COUNT(*) FROM customer_fund_operation", {}, 0));
  assert.throws(() => deposit(1205000), { code: "CUSTOMER_FUNDS_FORMAT_REQUIRED" }); assert.equal(beforeCount(), 0);
  db.run("UPDATE app_meta SET value='2' WHERE key='amount_format_version'");
  assert.throws(() => deposit(1205000), { code: "CUSTOMER_FUNDS_LINK_REQUIRED" }); assert.equal(beforeCount(), 0);
  db.run("UPDATE app_meta SET value='1' WHERE key='finance_link_enabled'");
  for (const guard of [() => false, () => Promise.resolve(true)]) {
    const denied = createCustomerFundsSourceStore(db, { rows, scalar, authorize: guard, assertRevision: () => {} });
    assert.throws(() => denied.execute("receipt", { requestId: "bad-guard", payload: {} }, context, () => { throw new Error("guard was bypassed"); }),
      { code: guard().then ? "CUSTOMER_FUNDS_ASYNC_TRANSACTION" : "CUSTOMER_FUNDS_GUARD_REJECTED" });
    assert.equal(beforeCount(), 0);
  }
  assert.throws(() => deposit(1205000, { customerId: 2 }), { code: "FORBIDDEN" });
  assert.throws(() => deposit(1205000, { currencyCode: "USD" }), { code: "CUSTOMER_FUNDS_CURRENCY_UNSUPPORTED" });
  assert.throws(() => deposit(1205000, { ledgerGeneration: "g0" }), { code: "CUSTOMER_FUNDS_LEDGER_CHANGED" });
  assert.throws(() => deposit(1205000, { expectedRevision: 0 }), { code: "REVISION_CONFLICT" });
  assert.throws(() => deposit(5025), { code: "CUSTOMER_FUNDS_AMOUNT_INVALID" });
  const receipt = deposit(1205000);
  assert.equal(receipt.balances[0].availableMinor, 1205000);
  const allocated = run("allocate", { amount: 1000000 }, api => ({ allocations: api.allocate(1000000, { targetType: "order", targetId: "SO-1" }) }));
  assert.equal(allocated.balances[0].availableMinor, 205000);
  assert.equal(allocated.allocations[0].sourceId, receipt.source.id);
  const usedRequest = { requestId: `request-${sequence}`, payload: { amount: 1000000 } };
  revision = 2;
  const replayed = funds.execute("allocate", usedRequest, context, () => { throw new Error("must not execute twice"); });
  assert.equal(replayed.replayed, true); assert.equal(replayed.operationId, allocated.operationId);
  allowed = false;
  assert.throws(() => funds.execute("allocate", usedRequest, context, () => ({})), { code: "FORBIDDEN" }); allowed = true;
  assert.throws(() => funds.execute("allocate", { ...usedRequest, payload: { amount: 2000000 } }, context, () => ({})), { code: "CUSTOMER_FUNDS_IDEMPOTENCY_CONFLICT" });
  context.expectedRevision = revision;
  const beforeFailure = rows(db, "SELECT * FROM customer_fund_source ORDER BY id"), count = beforeCount();
  assert.throws(() => run("allocate-multi", {}, api => {
    api.allocate(200000, { targetType: "order", targetId: "SO-2" });
    api.allocate(10000, { targetType: "order", targetId: "SO-3" }); return {};
  }), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
  assert.deepEqual(rows(db, "SELECT * FROM customer_fund_source ORDER BY id"), beforeFailure); assert.equal(beforeCount(), count);
  const swallowed = run("caught-validation", {}, api => {
    assert.throws(() => api.allocate(300000, { targetType: "order", targetId: "caught-failure" }), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
    assert.throws(() => api.reserve("caught-reserve", 300000), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
    return { caught: true };
  });
  assert.equal(swallowed.balances[0].availableMinor, 205000, "catching a primitive failure cannot commit a partial debit");
  assert.equal(Number(scalar(db, "SELECT COUNT(*) FROM customer_fund_reservation WHERE id='caught-reserve'", {}, 0)), 0);
  run("allocate", { amount: 200000 }, api => ({ allocations: api.allocate(200000, { targetType: "order", targetId: "SO-2" }) }));
  const held = run("refund-pending", {}, api => ({ held: api.reserve("refund-1", 5000) }));
  assert.equal(held.balances[0].availableMinor, 0); assert.equal(held.balances[0].reservedMinor, 5000);
  assert.throws(() => funds.assertCanDisable(), { code: "CUSTOMER_FUNDS_DISABLE_BLOCKED" });
  assert.throws(() => run("allocate", {}, api => ({ a: api.allocate(5000, { targetType: "order", targetId: "SO-4" }) })), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
  run("refund-cancel", {}, api => api.finishReservation("refund-1", "released"));
  run("refund-pending", {}, api => ({ held: api.reserve("refund-2", 5000) }));
  run("refund-paid", {}, api => api.finishReservation("refund-2", "consumed"));
  assert.equal(funds.summary(1)[0].availableMinor, 0); assert.equal(funds.summary(1)[0].reservedMinor, 0); funds.assertCanDisable();
  assert.throws(() => run("refund-paid", {}, api => api.finishReservation("refund-2", "consumed")), { code: "CUSTOMER_FUNDS_REFUND_STATE" });
  run("order-delete", {}, api => ({ reversal: api.reverseUse(allocated.allocations[0].id, 1000000, "delete-SO-1") }));
  assert.equal(funds.summary(1)[0].availableMinor, 1000000);
  assert.throws(() => run("order-delete", {}, api => ({ reversal: api.reverseUse(allocated.allocations[0].id, 100, "duplicate-delete") })), { code: "CUSTOMER_FUNDS_REVERSAL_INVALID" });
  run("allocate", {}, api => ({ a: api.allocate(1000000, { targetType: "order", targetId: "SO-5" }) }));
  deposit(5000); deposit(5000);
  const joint = run("allocate", {}, api => ({ allocations: api.allocate(10000, { targetType: "order", targetId: "SO-6" }) }));
  assert.equal(joint.allocations.length, 2); assert.equal(joint.allocations.reduce((sum, value) => sum + value.amountMinor, 0), 10000);
  run("return", {}, api => ({ source: api.createSource({ amountMinor: 10000, sourceKind: "return_credit", refundable: false,
    occurredAt: context.now, originType: "return", originId: "RT-wallet-credit" }) }));
  assert.throws(() => run("refund-pending", {}, api => ({ held: api.reserve("refund-wallet", 10000, { sourceKind: "return_credit" }) })), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
  let leaked, leakedOperation;
  run("retain-api-test", {}, (api, operation) => { leaked = api; leakedOperation = operation; return {}; });
  assert.equal(Object.isFrozen(leakedOperation), true);
  leakedOperation.active = true;
  assert.throws(() => leaked.allocate(100, { targetType: "order", targetId: "stale" }), { code: "CUSTOMER_FUNDS_TRANSACTION_CLOSED" });
  assert.throws(() => run("async-test", {}, async () => ({})), { code: "CUSTOMER_FUNDS_ASYNC_TRANSACTION" });
  const stressArg=process.argv.find(arg=>arg.startsWith('--stress='));
  if(stressArg) {
    const sourceCount=Number(stressArg.split('=')[1]);
    assert(Number.isSafeInteger(sourceCount)&&sourceCount>=1000&&sourceCount<=100000);
    db.run('INSERT INTO customer VALUES(4)');
    const started=performance.now();
    run('stress-source-seed',{sourceCount},api=>{
      for(let i=0;i<sourceCount;i++)api.createSource({amountMinor:5000,sourceKind:'prepayment',refundable:true,
        occurredAt:'2026-06-01T00:00:00.000Z',originType:'receipt',originId:`stress-receipt-${i}`});
      return {sourceCount};
    },{customerId:4});
    const seeded=performance.now();
    const use=run('stress-allocate',{sourceCount},api=>({allocations:api.allocate(sourceCount*5000,{targetType:'order',targetId:'STRESS-ORDER'})}),{customerId:4});
    assert.equal(use.allocations.length,sourceCount);
    assert.equal(use.balances[0].availableMinor,0);
    const expected=rows(db,"SELECT id FROM customer_fund_source WHERE customer_id=4 ORDER BY occurred_at,id").map(row=>row.id);
    assert.deepEqual(use.allocations.map(row=>row.sourceId),expected,'same-time FIFO follows stable source IDs across all pages');
    assert.equal(Number(scalar(db,'SELECT SUM(available_delta) FROM customer_fund_movement WHERE source_id IN (SELECT id FROM customer_fund_source WHERE customer_id=4)')),0);
    console.log(JSON.stringify({sourceStress:sourceCount,engine:native?'native':'sqljs',seedMs:Math.round(seeded-started),allocateMs:Math.round(performance.now()-seeded)}));
  }
  deposit(9007199254740900, { customerId: 3 });
  const beforeOverflow = beforeCount();
  assert.throws(() => deposit(100, { customerId: 3 }), /范围/); assert.equal(beforeCount(), beforeOverflow);
  const sources = rows(db, "SELECT * FROM customer_fund_source ORDER BY id");
  for (const source of sources) {
    const deltas = rows(db, "SELECT available_delta,reserved_delta FROM customer_fund_movement WHERE source_id=$id", { $id: source.id });
    assert.equal(deltas.reduce((sum, row) => sum + BigInt(row.available_delta), 0n), BigInt(source.available_minor));
    assert.equal(deltas.reduce((sum, row) => sum + BigInt(row.reserved_delta), 0n), BigInt(source.reserved_minor));
  }
  if (!native) fs.writeFileSync(file, Buffer.from(raw.export())); raw.close();
  open(native ? undefined : fs.readFileSync(file)); funds = build();
  assert.deepEqual(rows(db, "SELECT * FROM customer_fund_source ORDER BY id"), sources);
  assert.equal(funds.execute("allocate", usedRequest, context, () => { throw new Error("restarted replay"); }).replayed, true);
  assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  raw.close();
  console.log(`CUSTOMER_FUNDS_SOURCES_PASS ${native ? "native" : "sqljs"} (source accounting component; receipt/refund flow covered by runtime and UI suites)`);
  console.log(`Evidence: ${root}`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
