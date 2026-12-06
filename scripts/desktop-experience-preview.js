// A disposable local workspace. Never open the normal business data directory.
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { spawn } = require("child_process");
const { removeDir } = require("./test-paths");

(async () => {
  const v2Preview = process.argv.includes("--v2");
  let root = v2Preview ? "" : fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-desktop-preview-"));
  let dataRoot = root ? path.join(root, "data") : "";
  const originalLoad = Module._load;
  if (dataRoot) process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
  process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";
  Module._load = function(name, ...args) {
    if (name === "electron") return { app: { getPath: () => dataRoot } };
    return originalLoad.call(this, name, ...args);
  };
  try {
    if (v2Preview) {
      const fixture = await require("./fixtures/money-v2-runtime.cjs").createMoneyV2RuntimeFixture({ currency: "NGN", completeOnboarding: true });
      root = fixture.root;
      dataRoot = root;
      process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
      const store = fixture.store;
      const data = await store.loadState();
      const company = data.configs.find(row => row.code === "company_name");
      await store.mutateActionInDatabase("desktop-system-record-save", { entity: "configs", ...company, value: "本地体验 · V2 预收演示", actor: "admin" });
      await store.mutateActionInDatabase("desktop-sales-rep-save", { name: "V2演示销售", baseSalary: "0", commissionRate: 0, actor: "admin" });
      const customerResult = await store.mutateActionInDatabase("desktop-customer-save", {
        name: "V2预收测试客户", salesRep: "V2演示销售", returnBalance: "0", commissionBalance: "0", actor: "admin"
      });
      const customer = fixture.readTable("customer").find(row => row.name === "V2预收测试客户");
      if (!customer) throw new Error("V2 预收演示客户创建失败。");
      await store.mutateFinanceInDatabase("desktop-finance-account-save", {
        name: "本地演示收款账户", accountType: "bank", bankName: "本地演示银行", accountNumber: "0001",
        currency: "NGN", openingBalance: "0", openingDate: "2026-01-01", actorId: 1, actorUsername: "admin"
      });
      const accountId = fixture.readTable("finance_account").find(row => row.name === "本地演示收款账户")?.id;
      if (!accountId) throw new Error("V2 演示收款账户创建失败。");
      await store.mutateFinanceInDatabase("desktop-finance-link-toggle", { enabled: 1, actorId: 1, actorUsername: "admin" });
      const generation = fixture.readTable("app_meta").find(row => row.key === "ledger_generation")?.value;
      const revision = Number(fixture.readTable("dashboard_revision")[0]?.revision || 0);
      await store.mutateCustomerFundsInDatabase("desktop-customer-funds-receive", {
        customerId: Number(customerResult.id || customer.id), accountId, amount: "2500", receivedAt: new Date().toISOString(),
        actorId: 1, actorUsername: "admin", ledgerGeneration: generation, expectedLedgerRevision: revision,
        requestId: `desktop-preview-v2-${require("node:crypto").randomUUID()}`, voucher: "V2 预收演示"
      });
      const receipt = fixture.readTable("customer_receipt").find(row => row.customer_id === customer.id);
      if (!receipt || fixture.readTable("app_meta").find(row => row.key === "amount_format_version")?.value !== "2") {
        throw new Error("V2 预收演示账本校验失败。");
      }
      console.log("V2 预览账本已就绪：客户 V2预收测试客户，可用预收 ₦2,500。 ");
    } else {
      const store = require("../src/store");
      const data = await store.loadState(true);
      data.configs.find(row => row.code === "company_name").value = "本地体验 · 示例公司";
      await store.saveState(data, { fixtureReset: true });
    }
  } finally { Module._load = originalLoad; }
  fs.writeFileSync(path.join(dataRoot, "release-config.json"), JSON.stringify({
    cloud: { required: false, apiBaseUrl: "" },
    updates: { enabled: false, feedUrl: "", metadataUrl: "", channel: "stable" }
  }), "utf8");
  const env = { ...process.env, BUSINESS_MANAGER_USER_DATA: dataRoot,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
    BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: "0", BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: "1" };
  if (v2Preview) env.BUSINESS_MANAGER_V2_RUNTIME_TEST = "1";
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("../vendor/test-runner/node_modules/electron"),
    ["--user-data-dir=" + path.join(root, "chrome"), path.resolve(__dirname, "..")],
    { cwd: path.resolve(__dirname, ".."), env, stdio: "inherit" });
  console.log(`本地${v2Preview ? "金额 V2 预收测试" : "界面体验"}已启动：账号 admin，密码 admin123。使用临时示例账本，正常关闭窗口后清理。`);
  console.log("示例数据目录：" + dataRoot);
  console.log("AI 模型需要自行配置；体验入口不读取正式账本、云凭据或模型密钥。");
  let stopping = false;
  const stop = () => { if (!stopping && child.exitCode === null) { stopping = true; child.kill(); } };
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  const absolute = path.resolve(root);
  const relative = path.relative(os.tmpdir(), absolute);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)
      && ["business-manager-desktop-preview-", "business-manager-money-v2-runtime-"].some(prefix => path.basename(absolute).startsWith(prefix))) removeDir(absolute);
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
