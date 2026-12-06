const path = require("path");
const { uniqueTestDir, removeDir } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-person-name-migration");
const nativeSqliteModule = path.join(cwd, "vendor", "native-sqlite", "node_modules", "better-sqlite3");
const sqlitePath = path.join(userData, "business-manager.sqlite");
const legacyName = String.fromCodePoint(0x6768, 0x78ca);
const canonicalName = "李多鱼";

async function launch(suffix) {
  const chromeData = uniqueTestDir(`test-user-data-person-name-chrome-${suffix}`);
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", `--user-data-dir=${chromeData}`, cwd],
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_USER_DATA: userData,
      BUSINESS_MANAGER_DISABLE_GPU: "1",
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
    }
  });
  await app.firstWindow();
  return { app, chromeData };
}

async function seedLegacyName(app) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const db = new Database(options.sqlitePath);
    const replaceStructured = (value) => {
      if (typeof value === "string") return value.split(options.canonicalName).join(options.legacyName);
      if (Array.isArray(value)) return value.map(replaceStructured);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replaceStructured(entry)]));
    };
    try {
      const transaction = db.transaction(() => {
        const updates = [
          ["sales_representative", ["name", "name_key"]],
          ["customer", ["sales_rep", "sales_rep_key"]],
          ["sales_order", ["sales_rep", "sales_rep_key"]],
          ["sales_order_item", ["sales_rep", "sales_rep_key"]],
          ["order_payment", ["sales_rep", "sales_rep_key"]],
          ["app_user", ["nickname"]]
        ];
        for (const [table, columns] of updates) {
          const available = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
          for (const column of columns.filter((name) => available.has(name))) {
            db.prepare(`UPDATE ${table} SET ${column} = replace(${column}, ?, ?) WHERE instr(${column}, ?) > 0`)
              .run(options.canonicalName, options.legacyName, options.canonicalName);
          }
        }
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
        for (const { name: table } of tables) {
          if (!/^[a-z][a-z0-9_]*$/i.test(table)) continue;
          const jsonColumns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name).filter((name) => name.endsWith("_json"));
          for (const column of jsonColumns) {
            const rows = db.prepare(`SELECT rowid AS rowId, ${column} AS jsonValue FROM ${table} WHERE instr(${column}, ?) > 0`).all(options.canonicalName);
            const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
            for (const row of rows) update.run(JSON.stringify(replaceStructured(JSON.parse(row.jsonValue))), row.rowId);
          }
        }
        const stateRows = db.prepare("SELECT rowid AS rowId, value FROM app_state WHERE instr(value, ?) > 0").all(options.canonicalName);
        const updateState = db.prepare("UPDATE app_state SET value = ? WHERE rowid = ?");
        for (const row of stateRows) updateState.run(JSON.stringify(replaceStructured(JSON.parse(row.value))), row.rowId);
        const auditId = Number(db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM audit_log").get().id);
        const auditPayload = { id: auditId, actor: options.legacyName, summary: `${options.legacyName} legacy audit`, detail: { salesRep: options.legacyName } };
        db.prepare("INSERT INTO audit_log (id, created_at, actor, action, entity_type, entity_id, entity_no, summary, payload_json) VALUES (?, datetime('now'), ?, 'legacy-test', 'migration', 1, ?, ?, ?)")
          .run(auditId, options.legacyName, options.legacyName, `${options.legacyName} legacy audit`, JSON.stringify(auditPayload));
        db.prepare("DELETE FROM app_meta WHERE key = 'migration_person_name_v1'").run();
      });
      transaction();
      return true;
    } finally {
      db.close();
    }
  }, { nativeSqliteModule, sqlitePath, legacyName, canonicalName });
}

async function inspectMigration(app) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const db = new Database(options.sqlitePath, { readonly: true });
    try {
      const matches = [];
      for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
        if (!/^[a-z][a-z0-9_]*$/i.test(table) || table === "admin_recovery") continue;
        const textColumns = db.prepare(`PRAGMA table_info(${table})`).all().filter((row) => /TEXT/i.test(row.type)).map((row) => row.name);
        for (const column of textColumns) {
          const count = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} IS NOT NULL AND instr(${column}, ?) > 0`).get(options.legacyName).count);
          if (count) matches.push({ table, column, count });
        }
      }
      return {
        matches,
        marker: db.prepare("SELECT value FROM app_meta WHERE key = 'migration_person_name_v1'").get()?.value || "",
        salesReps: db.prepare("SELECT id, name, name_key AS nameKey FROM sales_representative ORDER BY id").all(),
        customer: db.prepare("SELECT sales_rep AS salesRep, sales_rep_key AS salesRepKey FROM customer ORDER BY id LIMIT 1").get(),
        order: db.prepare("SELECT sales_rep AS salesRep, sales_rep_key AS salesRepKey FROM sales_order ORDER BY id LIMIT 1").get(),
        user: db.prepare("SELECT nickname FROM app_user ORDER BY id LIMIT 1").get(),
        audit: db.prepare("SELECT actor, summary, payload_json AS payloadJson FROM audit_log WHERE action = 'legacy-test' LIMIT 1").get(),
        appState: db.prepare("SELECT value FROM app_state WHERE key = 'state'").get()?.value || "",
        syncHash: db.prepare("SELECT value FROM app_meta WHERE key = 'relational_sync_hash'").get()?.value || ""
      };
    } finally {
      db.close();
    }
  }, { nativeSqliteModule, sqlitePath, legacyName });
}

(async () => {
  removeDir(userData);
  const first = await launch("seed");
  try { await seedLegacyName(first.app); } finally { await first.app.close(); removeDir(first.chromeData); }

  const second = await launch("migrate");
  let firstInspection;
  try {
    firstInspection = await inspectMigration(second.app);
    const page = await second.app.firstWindow();
    await page.waitForFunction(() => typeof window.desktopAPI?.login === 'function');
    const login = await page.evaluate(async () => window.desktopAPI.login({ username: "admin", password: "admin123" }));
    assert(login.authenticated, "Migrated database must remain login-capable.", login);
  } finally {
    await second.app.close();
    removeDir(second.chromeData);
  }

  assert(firstInspection.matches.length === 0, "Legacy name must be removed from relational text and structured JSON fields.", firstInspection.matches);
  assert(firstInspection.marker === "1" && firstInspection.syncHash, "Migration marker and compatibility hash must be persisted.", firstInspection);
  assert(firstInspection.salesReps.length === 1 && firstInspection.salesReps[0].name === canonicalName && firstInspection.salesReps[0].nameKey === canonicalName,
    "Sales representative identity and normalized key must migrate together.", firstInspection.salesReps);
  assert(firstInspection.customer?.salesRep === canonicalName && firstInspection.order?.salesRep === canonicalName && firstInspection.user?.nickname === canonicalName,
    "Customer, order and user relations must use the canonical name.", firstInspection);
  assert(firstInspection.audit?.actor === canonicalName && firstInspection.audit?.summary.includes(canonicalName) && firstInspection.audit?.payloadJson.includes(canonicalName),
    "Audit columns and payload JSON must migrate structurally.", firstInspection.audit);
  assert(firstInspection.appState.includes(canonicalName) && !firstInspection.appState.includes(legacyName), "Compatibility snapshot must be rebuilt after migration.");

  const third = await launch("idempotent");
  try {
    const repeated = await inspectMigration(third.app);
    assert(repeated.matches.length === 0 && repeated.salesReps.length === 1 && repeated.marker === "1", "Repeated startup must keep the name migration idempotent.", repeated);
  } finally {
    await third.app.close();
    removeDir(third.chromeData);
  }
  console.log("PERSON_NAME_MIGRATION_TEST_PASS");
})().finally(() => removeDir(userData)).catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
