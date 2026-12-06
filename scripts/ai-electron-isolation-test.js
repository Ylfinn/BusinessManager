const resourceDiagnostics = {};
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); }
  catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = path.resolve(__dirname, "..");
const testUserData = uniqueTestDir("test-user-data-ai-electron-isolation");
const testChromeUserData = uniqueTestDir("test-user-data-ai-electron-isolation-chrome");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-ai-electron-isolation-"));
const runnerPath = path.join(cwd, "src", "ai-document-runner.js");

async function parseInElectron(app, filePath, options = {}) {
  return app.evaluate(async (_electron, args) => {
    const { createRequire } = process.getBuiltinModule("module");
    const localRequire = createRequire(args.runnerPath);
    const { parseDocumentFileIsolated } = localRequire(args.runnerPath);
    try {
      const result = await parseDocumentFileIsolated(args.filePath, args.options);
      return { ok: true, result };
    } catch (error) {
      return { ok: false, code: error?.code || error?.name || "ERROR" };
    }
  }, { runnerPath, filePath, options });
}

removeDir(testUserData);
removeDir(testChromeUserData);

(async () => {
  const corruptPdfPath = path.join(fixtureRoot, "corrupt.pdf");
  const csvPath = path.join(fixtureRoot, "valid.csv");
  fs.writeFileSync(corruptPdfPath, Buffer.alloc(256, 0x5a));
  fs.writeFileSync(csvPath, "SKU,Product,Size,Color,Quantity\nA-1,Sample,10,Black,8\n", "utf8");

  let app;  let unexpectedlyClosed = false;

  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: testUserData,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
      }
    });
  
    app.on("close", () => { unexpectedlyClosed = true; });
    const versions = await app.evaluate(() => ({ node: process.versions.node, electron: process.versions.electron }));
    assert(versions.electron, "The isolation regression must run in Electron.");

    for (let index = 0; index < 8; index += 1) {
      const corrupt = await parseInElectron(app, corruptPdfPath);
      assert.deepEqual(corrupt, { ok: false, code: "AI_DOCUMENT_CORRUPT" });
      assert.equal(unexpectedlyClosed, false, "A corrupt PDF must not close the Electron main process.");
    }

    const crashed = await parseInElectron(app, csvPath, {
      processPath: path.join(__dirname, "ai-process-crash-fixture.js")
    });
    assert.deepEqual(crashed, { ok: false, code: "AI_DOCUMENT_CORRUPT" });

    const exhausted = await parseInElectron(app, csvPath, {
      processPath: path.join(__dirname, "ai-process-memory-fixture.js"),
      // Keep the production wall-clock budget here so CPU contention cannot
      // win the race against the deliberately triggered heap exhaustion.
      timeoutMs: 45000,
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4, stackSizeMb: 1 }
    });
    assert.deepEqual(exhausted, { ok: false, code: "AI_DOCUMENT_MEMORY_LIMIT" });

    const timedOut = await parseInElectron(app, csvPath, {
      processPath: path.join(__dirname, "ai-process-hang-fixture.js"),
      timeoutMs: 20
    });
    assert.deepEqual(timedOut, { ok: false, code: "AI_DOCUMENT_PARSE_TIMEOUT" });

    const recovered = await parseInElectron(app, csvPath);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.result?.rows?.length, 1);
    assert.equal(unexpectedlyClosed, false, "Parser failures must leave Electron available for the next request.");
    successArgs = [`AI_ELECTRON_ISOLATION_TEST_PASS (Electron ${versions.electron}, Node ${versions.node})`];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => !app || unexpectedlyClosed ? undefined : closeTestApplication(app)],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); removeDir(fixtureRoot); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exitCode = 1;
});
