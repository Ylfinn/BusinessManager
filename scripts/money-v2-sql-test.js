const assert = require("node:assert/strict");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = require("node:child_process").spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, "--native"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  }); process.exit(result.status ?? 1);
}
(async () => {
  const db = native ? new (require("../vendor/native-sqlite/node_modules/better-sqlite3"))(":memory:") : new (await require("../vendor/sqljs/node_modules/sql.js")()).Database();
  require("../src/store/money-sql").registerMoneySql(db, native ? "native" : "sqljs");
  const one = sql => native ? Object.values(db.prepare(sql).get())[0] : db.exec(sql)[0].values[0][0];
  assert.equal(one("SELECT money_sum(value) FROM (SELECT 1234 AS value UNION ALL SELECT 421)"), 1655);
  assert.equal(one("SELECT money_post(money_sum(v),'USD','currency-minor') FROM (SELECT money_rate(1234,'0.1') AS v UNION ALL SELECT money_rate(421,'0.1'))"), 166);
  assert.equal(one("SELECT money_post(money_difference(money_rate(1234,'0.1'),money_rate(421,'0.1')),'USD','currency-minor')"), 81);
  assert.equal(one("SELECT money_post(money_rate(-15000,'1'),'NGN','currency-minor')"), -20000);
  assert.equal(one("SELECT money_post(money_rate(1234,'0.1'),'USD','legacy-major')"), 100);
  assert.equal(one("SELECT money_sum(v) FROM (SELECT 9007199254740991 AS v UNION ALL SELECT -9007199254740991)"), 0);
  assert.throws(() => one("SELECT money_sum(v) FROM (SELECT 9007199254740991 AS v UNION ALL SELECT 1)"));
  assert.throws(() => one("SELECT money_exact_integer(money_rate(1234,'0.1'))"));
  db.close(); console.log(`MONEY_V2_SQL_PASS ${native ? "native" : "sqljs"}`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
