const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { fork, spawn } = require("child_process");
const { identityHeaders } = require("../src/shared/mobile-identity");
const native = process.argv.includes("--engine=native");

async function worker() {
  const Module = require("module");
  const original = Module._load;
  Module._load = function (name, ...args) {
    if (name === "electron") return { app: { getPath: () => process.env.BUSINESS_MANAGER_USER_DATA } };
    return original.call(this, name, ...args);
  };
  const store = require("../src/store");
  const { createMobileServer } = require("../src/mobile-server");
  const { hashPassword } = require("../src/shared/mobile-order");
  if (process.env.COPY_DATABASE) {
    const target = store.getSqliteStorePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(process.env.COPY_DATABASE, target);
  }
  let data = await store.loadState();
  if (!process.env.COPY_DATABASE) {
    data.settings.initialAdminSetupRequired = false;
    data.orders = []; data.returns = []; data.sampleRecords = []; data.inventoryMoves = [];
    data.financialAdjustments = []; data.stockHistory = []; data.auditLog = [];
    data.customers = [{ ...data.customers[0], id: 901, name: "同名客户", salesRep: "", returnBalance: 0, commissionBalance: 0, mobileEnabled: true, mobilePasswordHash: hashPassword("123456") }];
    data.goods = [{ ...data.goods[0], id: 901, price: 1000, originalPrice: 1000, discount: 1, stock: 100 }];
    data.configs.find((row) => row.code === "company_name").value = "隔离公司 " + process.env.COMPANY;
    await store.saveState(data, { fixtureReset: true });
    data = await store.loadState();
  }
  if (native) assert.equal(store.databaseEngineStatus().active, "native");
  let mutationRelease = null, detailRelease = null, blockMutation = false, blockDetail = false;
  const server = createMobileServer({ getState: () => data, securityRoot: path.join(process.env.BUSINESS_MANAGER_USER_DATA, "mobile-security"),
    installationId: "isolated-installation-" + process.env.COMPANY, listenHost: "127.0.0.1", listenPort: 0,
    queryDatabaseList: store.queryDatabaseList,
    queryDatabaseDetail: async (options) => {
      if (blockDetail) { blockDetail = false; await new Promise((resolve) => { detailRelease = resolve; process.send({ event: "detail-held" }); }); }
      return store.queryDatabaseDetail(options);
    },
    mutateState: async (action, _callback, context) => {
      if (blockMutation) { blockMutation = false; await new Promise((resolve) => { mutationRelease = resolve; process.send({ event: "mutation-held" }); }); }
      const result = action === "mobile-order"
        ? await store.mutateMobileOrderCreateInDatabase(context.actor, context.payload, context.identity)
        : await store.mutateMobileOrderDeleteInDatabase(context.actor, context.orderNo, context.identity);
      data = await store.loadState(); return result;
    }
  });
  const status = await server.start();
  const sqlRoot = path.resolve(__dirname, "../vendor/sqljs/node_modules/sql.js/dist");
  const SQL = await require(path.join(sqlRoot, "sql-wasm.js"))({ locateFile: (name) => path.join(sqlRoot, name) });
  function fingerprint() {
    // Read the committed snapshot, including an extant native WAL.
    const db = new (require('node:sqlite').DatabaseSync)(store.getSqliteStorePath(), { readOnly: true });
    try {
      db.exec('BEGIN');
      const read = (query) => db.prepare(query).all();
      return { orders: read("SELECT * FROM sales_order ORDER BY id"), stock: read("SELECT * FROM goods ORDER BY id"),
        receipts: read("SELECT * FROM mobile_order_submission ORDER BY submission_id"),
        counters: read("SELECT * FROM business_no_counter ORDER BY 1,2"),
        customers: read("SELECT * FROM customer ORDER BY id"), audit: read("SELECT * FROM audit_log ORDER BY id"),
        items: read("SELECT * FROM sales_order_item ORDER BY id"), payments: read("SELECT * FROM order_payment ORDER BY id"),
        stockHistory: read("SELECT * FROM stock_history ORDER BY id"), commissionLedger: read("SELECT * FROM customer_commission_ledger ORDER BY id") };
    } finally { db.exec('ROLLBACK'); db.close(); }
  }
  process.on("message", async ({ id, command }) => {
    try {
      let result;
      if (command === "fingerprint") result = fingerprint();
      if (command.startsWith("price:")) {
        await store.mutateActionInDatabase("desktop-goods-save",{...data.goods[0],price:Number(command.slice(6)),originalPrice:Number(command.slice(6)),discount:1,actor:"fixture"});
        data=await store.loadState();result=true;
      }
      if (command === "legacy-receipts") {
        const db=native?new (require("../vendor/native-sqlite/node_modules/better-sqlite3"))(store.getSqliteStorePath()):new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
        try {
          for(const version of [2,3]){
            const sql=`INSERT INTO mobile_order_submission SELECT actor_type,actor_id,'legacy-v${version}',${version},content_hash,order_id,order_no,response_json,created_at FROM mobile_order_submission LIMIT 1`;
            if(native)db.exec(sql);else db.run(sql);
          }
          if(!native)fs.writeFileSync(store.getSqliteStorePath(),db.export());
        }finally{db.close();}result=true;
      }
      if (command === "hold-mutation") { blockMutation = true; result = true; }
      if (command === "hold-detail") { blockDetail = true; result = true; }
      if (command === "release") { mutationRelease?.(); detailRelease?.(); mutationRelease = null; detailRelease = null; result = true; }
      if (command === "rotate" || command === "rotate-ledger-only") {
        await store.importStateAndAiSnapshot(data, null, null, null);
        data = await store.loadState();
        if (command === "rotate") server.invalidateAllSessions();
        result = server.identity();
      }
      if (command === "stop") { await server.stop(); process.send({ id, result: true }); process.disconnect(); return; }
      process.send({ id, result });
    } catch (error) { process.send({ id, error: error.stack || String(error) }); }
  });
  process.send({ ready: true, port: status.port, identity: server.identity(), dbPath: store.getSqliteStorePath() });
}

function request(company, route, { method = "GET", identity = company.identity, token = "", body } = {}) {
  return new Promise((resolve, reject) => {
    const serialized = body === undefined ? "" : JSON.stringify(body);
    const req = https.request({ hostname: "127.0.0.1", port: company.port, path: route, method, rejectUnauthorized: false,
      headers: { ...identityHeaders(identity), ...(token ? { Authorization: "Bearer " + token } : {}), ...(serialized ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(serialized) } : {}) } }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (part) => { text += part; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
    });
    req.setTimeout(20000, () => req.destroy(new Error("isolation request timeout"))); req.on("error", reject); req.end(serialized);
  });
}

async function parent() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-company-isolation-"));
  const proof = { kind: 'mobile-company-isolation-invariant-regression', qualification: 'small-https-invariant-test-not-scale-acceptance',
    startedAt: new Date().toISOString(), engine: native ? 'native' : 'sqljs', passed: false, checks: [] };
  const hashRows = value => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  function rejectedWithoutWrites(name, response, before, after, status, marker) {
    const row = { name, status: response.status, expectedStatus: status, code: response.body.code,
      localizedKey: response.body.localizedKey, expectedMarker: marker, beforeSha256: hashRows(before), afterSha256: hashRows(after),
      checkedRows: Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value.length])),
      businessDataReturned: Boolean(response.body.order) };
    proof.checks.push(row);
    assert.equal(response.status, status, name);
    assert.equal(status === 401 ? response.body.localizedKey : response.body.code, marker, name + ' rejection reason');
    assert(!response.body.order, name + ' cannot return stale business data');
    assert.deepEqual(after, before, name + ' makes no business writes');
  }
  const companies = [];
  async function start(name, copyDatabase = "") {
    const dataRoot = path.join(root, name); fs.mkdirSync(dataRoot);
    const executable = native ? require("../vendor/test-runner/node_modules/electron") : process.execPath;
    const child = spawn(executable, [__filename, "--worker", ...(native ? ["--engine=native"] : [])], {
      cwd: path.resolve(__dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1", BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: native ? "0" : "1", COMPANY: name, COPY_DATABASE: copyDatabase }
    });
    let output = "", nextId = 0;
    child.stdout.on("data", (part) => { output += part; }); child.stderr.on("data", (part) => { output += part; });
    const pending = new Map(), events = new Map();
    const company = { child, call(command) { return new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); child.send({ id, command }); }); },
      event(name) { return new Promise((resolve) => events.set(name, resolve)); } };
    companies.push(company);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker did not start: " + output)), 30000);
      child.on("message", (message) => {
        if (message.ready) { Object.assign(company, message); clearTimeout(timeout); resolve(); }
        else if (message.event) { events.get(message.event)?.(); events.delete(message.event); }
        else { const job = pending.get(message.id); pending.delete(message.id); if (message.error) job?.reject(new Error(message.error)); else job?.resolve(message.result); }
      });
      child.on("exit", (code) => { clearTimeout(timeout); if (!company.ready) reject(new Error("Worker exited " + code + ": " + output)); for (const job of pending.values()) job.reject(new Error(output || "Worker exited")); });
    });
    return company;
  }
  async function login(company) {
    const result = await request(company, "/mobile/auth/login", { method: "POST", body: { ...company.identity, clientVersion: 4, loginType: "customer", account: "同名客户", password: "123456" } });
    assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.token;
  }
  const payload = (company, id = "same-client-order-id") => ({ ...company.identity, submissionProtocol: 4, clientOrderId: id, customerId:901,confirmedCurrency:"NGN",confirmedTotal:2000,items: [{ goodsId: 901, quantity: 2,confirmedUnitPrice:1000 }] });
  try {
    const a = await start("A"), b = await start("B"), c = await start("C", a.dbPath);
    assert.notEqual(a.identity.receiverId, c.identity.receiverId);
    assert.equal(a.identity.ledgerIdentity, c.identity.ledgerIdentity, "Copied database must exercise identical ledger IDs on different installations.");
    const tokens = await Promise.all(companies.map(login));
    const baseline = await Promise.all(companies.map((company) => company.call("fingerprint")));
    for (const [index, company] of companies.entries()) {
      if (company === a) continue;
      for (const options of [
        { identity: a.identity, token: tokens[0], body: payload(a) },
        { identity: company.identity, token: tokens[index], body: payload(a) },
        { identity: company.identity, token: tokens[0], body: payload(company) }
      ]) {
        const rejected = await request(company, "/mobile/orders", { method: "POST", ...options });
        assert([401, 409].includes(rejected.status), JSON.stringify(rejected));
      }
      assert.deepEqual(await company.call("fingerprint"), baseline[index], "Wrong-company requests cannot change orders, stock, counters, balances, audit or receipts.");
    }
    const oldClient = await request(a, "/mobile/orders", { method: "POST", token: tokens[0], body: { ...payload(a), submissionProtocol: 2 } });
    assert.equal(oldClient.status, 426);
    assert.deepEqual(await a.call("fingerprint"), baseline[0]);
    const first = await request(a, "/mobile/orders", { method: "POST", token: tokens[0], body: payload(a) });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const after = await a.call("fingerprint");
    const retry = await request(a, "/mobile/orders", { method: "POST", token: tokens[0], body: payload(a) });
    assert.equal(retry.body.order.orderNo, first.body.order.orderNo); assert.equal(retry.body.duplicate, true);
    assert.deepEqual(await a.call("fingerprint"), after, "A lost response retry must make zero additional writes.");
    if(process.argv.includes("--fix23")) {
      await a.call("price:3000");
      const beforePriceAttempt=await a.call("fingerprint");
      const stale=payload(a,"price-confirmation");
      const changed=await request(a,"/mobile/orders",{method:"POST",token:tokens[0],body:stale});
      assert.equal(changed.status,409);assert.equal(changed.body.code,"MOBILE_PRICE_CHANGED");assert.equal(changed.body.priceChange.total,6000);
      assert.deepEqual(await a.call("fingerprint"),beforePriceAttempt,"B16 price mismatch cannot reserve a number or change any business row");
      const lost=await request(a,"/mobile/orders",{method:"POST",token:tokens[0],body:payload(a)});
      assert.equal(lost.body.order.orderNo,first.body.order.orderNo,"A successful receipt wins over current prices");
      const fresh={...stale,confirmedTotal:6000,items:[{goodsId:901,quantity:2,confirmedUnitPrice:3000}]};
      const responses=await Promise.all([request(a,"/mobile/orders",{method:"POST",token:tokens[0],body:fresh}),request(a,"/mobile/orders",{method:"POST",token:tokens[0],body:fresh})]);
      assert(responses.every(result=>result.status===200),JSON.stringify(responses));assert.equal(responses[0].body.order.orderNo,responses[1].body.order.orderNo);
      const invalid=await request(a,"/mobile/orders",{method:"POST",token:tokens[0],body:{...fresh,clientOrderId:"bad-customer",customerId:902}});
      assert.equal(invalid.body.code,"MOBILE_CUSTOMER_INVALID");
      const inaccessible=await request(a,"/mobile/customers?customerId=902",{token:tokens[0]});assert.equal(inaccessible.body.customers.length,0);
      await a.call("legacy-receipts");
      for(const version of [2,3]){
        const legacy=await request(a,`/mobile/order-submissions/legacy-v${version}?protocol=${version}`,{token:tokens[0]});assert.equal(legacy.body.status,"confirmed");
        assert.equal((await request(a,"/mobile/orders",{method:"POST",token:tokens[0],body:{...fresh,submissionProtocol:version,clientOrderId:`legacy-v${version}`}})).status,426);
      }
      await a.call("price:1000");console.log("FIX23_MOBILE_V4_PASS");
    }
    const other = await request(b, "/mobile/orders", { method: "POST", token: tokens[1], body: payload(b) });
    assert.equal(other.status, 200); assert.equal(other.body.duplicate, false, "Same submission ID is independent in another company.");
    assert.deepEqual(await c.call("fingerprint"), baseline[2]);

    await a.call("hold-mutation"); const held = a.event("mutation-held");
    const delayed = request(a, "/mobile/orders", { method: "POST", token: tokens[0], body: payload(a, "delayed-before-restore") });
    await held; const oldIdentity = a.identity;
    a.identity = await a.call("rotate"); assert.notEqual(a.identity.ledgerIdentity, oldIdentity.ledgerIdentity);
    const restoredBaseline = await a.call("fingerprint"); await a.call("release");
    rejectedWithoutWrites('notified-restore-revokes-queued-write', await delayed, restoredBaseline, await a.call('fingerprint'), 401, 'loginExpired');
    const oldAddress = await request(a, "/mobile/orders", { method: "POST", identity: oldIdentity, token: tokens[0], body: { ...payload(a, "old-url"), ...oldIdentity } });
    assert.equal(oldAddress.status, 409);
    const oldToken = await request(a, "/mobile/orders", { token: tokens[0] }); assert.equal(oldToken.status, 401);
    const unnotifiedToken = await login(a);
    await a.call('hold-mutation'); const unnotifiedHeld = a.event('mutation-held');
    const unnotifiedWrite = request(a, '/mobile/orders', { method: 'POST', token: unnotifiedToken,
      body: payload(a, 'delayed-without-session-notification') });
    await unnotifiedHeld; const beforeUnnotifiedIdentity = a.identity;
    a.identity = await a.call('rotate-ledger-only'); assert.notEqual(a.identity.ledgerIdentity, beforeUnnotifiedIdentity.ledgerIdentity);
    const unnotifiedBaseline = await a.call('fingerprint'); await a.call('release');
    rejectedWithoutWrites('ledger-recheck-without-session-notification', await unnotifiedWrite,
      unnotifiedBaseline, await a.call('fingerprint'), 409, 'MOBILE_IDENTITY_MISMATCH');
    const newToken = await login(a);
    await a.call("hold-detail"); const detailHeld = a.event("detail-held");
    const oldRead = request(a, "/mobile/orders/" + first.body.order.orderNo, { token: newToken });
    await detailHeld; a.identity = await a.call("rotate"); await a.call("release");
    const revokedReadBaseline = await a.call('fingerprint');
    rejectedWithoutWrites('notified-restore-revokes-late-read', await oldRead, revokedReadBaseline,
      await a.call('fingerprint'), 401, 'loginExpired');
    const unnotifiedReadToken = await login(a);
    await a.call('hold-detail'); const unnotifiedDetailHeld = a.event('detail-held');
    const unnotifiedRead = request(a, '/mobile/orders/' + first.body.order.orderNo, { token: unnotifiedReadToken });
    await unnotifiedDetailHeld; a.identity = await a.call('rotate-ledger-only');
    const unnotifiedReadBaseline = await a.call('fingerprint'); await a.call('release');
    rejectedWithoutWrites('ledger-recheck-withholds-late-read-without-notification', await unnotifiedRead,
      unnotifiedReadBaseline, await a.call('fingerprint'), 409, 'MOBILE_IDENTITY_MISMATCH');
    proof.passed = true;
    console.log("MOBILE_COMPANY_ISOLATION_PASS " + (native ? "native" : "sqljs") + " (A/B/C, copied ledger, cross tokens, retry, restore, delayed write/read)");
  } finally {
    for (const company of companies) {
      if (company.child.connected) await company.call("stop").catch(() => {});
      if (company.child.exitCode === null) { await new Promise((resolve) => { const timer = setTimeout(() => { company.child.kill(); resolve(); }, 2000); company.child.once("exit", () => { clearTimeout(timer); resolve(); }); }); }
    }
    proof.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(root, 'verification.json'), JSON.stringify(proof, null, 2) + '\n');
    console.log('MOBILE_COMPANY_ISOLATION_EVIDENCE ' + path.join(root, 'verification.json'));
  }
}

(process.argv.includes("--worker") ? worker() : parent()).catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
