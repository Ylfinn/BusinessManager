const path = require("path");
const { app } = require("electron");

function finish(code, payload) {
  const line = JSON.stringify(payload || {});
  if (code === 0) console.log(line);
  else console.error(line);
  app.exit(code);
}

app.whenReady().then(() => {
  try {
    const modulePath = path.join(__dirname, "..", "vendor", "native-sqlite", "node_modules", "better-sqlite3");
    const Database = require(modulePath);
    const db = new Database(":memory:");
    const row = db.prepare("SELECT 42 AS value").get();
    db.close();
    if (Number(row?.value) !== 42) throw new Error("Unexpected native SQLite probe result.");
    finish(0, {
      ok: true,
      electron: process.versions.electron,
      modules: process.versions.modules,
      betterSqlite3: modulePath
    });
  } catch (error) {
    finish(1, {
      ok: false,
      electron: process.versions.electron,
      modules: process.versions.modules,
      message: error?.message || String(error)
    });
  }
});
