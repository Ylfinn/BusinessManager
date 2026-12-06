const resourceDiagnostics = {};
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const COMMON_COLORS = [
  "NATURE", "1", "1B", "2", "4", "27", "30", "33", "99J", "350", "613", "BURG",
  "Purple", "P4/30", "P1B/30", "T1B/30", "T1B/99J", "TT4/30/4"
];

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-common-colors");
const chromeData = uniqueTestDir("test-user-data-common-colors-chrome");
removeDir(userData);
removeDir(chromeData);

(async () => {
  let app;

  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: [
        "--disable-gpu",
        "--disable-gpu-sandbox",
        "--disable-gpu-compositing",
        "--in-process-gpu",
        `--user-data-dir=${chromeData}`,
        cwd
      ],
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: userData,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
      }
    });
    const page = await app.firstWindow();
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });

    const result = await page.evaluate(async (commonColors) => {
      const colorDictionary = (state) => (state.dictionaries || []).find((row) => (
        String(row.code || "").trim() === "wig_color" || String(row.name || "").trim() === "假发颜色"
      ));
      const colorNames = (state) => (colorDictionary(state)?.items || []).map((item) => String(item.name || item.code || "").trim());
      const actionAuditCount = (state) => (state.auditLog || []).filter((row) => row.action === "常用颜色补充").length;

      const fresh = await window.desktopAPI.getAppState();
      const freshColors = colorNames(fresh);
      const originalDictionary = colorDictionary(fresh);
      const fixture = structuredClone(fresh);
      fixture.dictionaries = [{
        ...structuredClone(originalDictionary || {}),
        id: Number(originalDictionary?.id || 1),
        name: "假发颜色",
        code: "wig_color",
        priority: Number(originalDictionary?.priority || 1),
        items: [
          { id: 1, name: "nature", code: "nature", priority: 1, remark: "case variant" },
          { id: 2, name: "USER-COLOR", code: "USER-COLOR", priority: 2, remark: "custom" }
        ]
      }];
      const replaced = await window.desktopAPI.saveAppState(fixture, {
        action: "test-fixture-import",
        baseRevision: Number(fresh.__revision)
      });
      const afterReplace = await window.desktopAPI.getAppState();

      const first = await window.desktopAPI.mutateDatabase({
        action: "desktop-dictionary-color-supplement",
        payload: { colors: ["NATURE", "1", "1B"] },
        meta: { baseRevision: Number(replaced.revision) }
      });
      const afterFirst = await window.desktopAPI.getAppState();
      let repeatedError = null;
      try {
        await window.desktopAPI.mutateDatabase({
          action: "desktop-dictionary-color-supplement",
          payload: { colors: ["NATURE", "1", "1B"] },
          meta: { baseRevision: Number(first.revision) }
        });
      } catch (error) {
        repeatedError = { code: error?.code || "", message: error?.message || String(error) };
      }
      const afterRepeat = await window.desktopAPI.getAppState();

      return {
        freshColors,
        afterReplaceColors: colorNames(afterReplace),
        replaceRevision: replaced.revision,
        first,
        afterFirstColors: colorNames(afterFirst),
        afterFirstRevision: Number(afterFirst.__revision),
        afterFirstAuditCount: actionAuditCount(afterFirst),
        repeatedError,
        afterRepeatColors: colorNames(afterRepeat),
        afterRepeatRevision: Number(afterRepeat.__revision),
        afterRepeatAuditCount: actionAuditCount(afterRepeat)
      };
    }, COMMON_COLORS);

    const freshKeys = new Set(result.freshColors.map((value) => value.toLowerCase()));
    assert(COMMON_COLORS.every((value) => freshKeys.has(value.toLowerCase())), "A fresh database must contain every requested common wig color.", result.freshColors);
    assert(result.afterReplaceColors.length === 2
      && result.afterReplaceColors.some((value) => value === "nature")
      && result.afterReplaceColors.some((value) => value === "USER-COLOR"),
    "An existing color dictionary must not be silently repopulated during reload.", result.afterReplaceColors);
    assert(result.first?.result?.addedCount === 2
      && JSON.stringify(result.first.result.colors) === JSON.stringify(["1", "1B"]),
    "Supplementing NATURE, 1, and 1B should add only the two colors absent case-insensitively.", result.first);
    assert(JSON.stringify(result.afterFirstColors) === JSON.stringify(["nature", "USER-COLOR", "1", "1B"]),
      "Supplemented colors should preserve existing entries and deterministic append order.", result.afterFirstColors);
    assert(result.afterFirstAuditCount === 1, "A successful common-color supplement must create exactly one audit row.", result);
    assert(result.repeatedError && /已经存在|无需重复补充|COMMON_COLORS_ALREADY_PRESENT/i.test(result.repeatedError.message),
      "Repeating an already-complete supplement must fail clearly.", result.repeatedError);
    assert(result.afterRepeatRevision === result.afterFirstRevision,
      "A rejected repeated supplement must not advance the database revision.", result);
    assert(result.afterRepeatAuditCount === result.afterFirstAuditCount,
      "A rejected repeated supplement must not create another audit row.", result);
    assert(JSON.stringify(result.afterRepeatColors) === JSON.stringify(result.afterFirstColors),
      "A rejected repeated supplement must not modify dictionary data.", result);

    successArgs = ["COMMON_COLORS_TEST_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(userData); removeDir(chromeData); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
