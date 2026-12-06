const assert = require("assert");
const Module = require("module");
const { uniqueTestDir, removeDir } = require("./test-paths");

const testRoot = uniqueTestDir("tmp-import-atomicity");
process.env.BUSINESS_MANAGER_USER_DATA = testRoot;
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => testRoot } };
  return originalLoad.call(this, request, parent, isMain);
};

const {
  loadState,
  importStateAndAiSnapshot,
  mutateAiStore,
  queryAiStore
} = require("../src/store");

(async () => {
  removeDir(testRoot);
  try {
    // This suite exercises the supported legacy JSON transaction. A normal
    // first launch now creates V2, which intentionally refuses raw JSON writes.
    const original = await loadState(true);
    await mutateAiStore("snapshot-replace", { snapshot: { providers: [{ id: "before", name: "Before", protocol: "openai-chat", baseUrl: "https://before.example/v1" }] } });

    const imported = JSON.parse(JSON.stringify(original));
    imported.configs = [...(imported.configs || []), { id: 99991, name: "Atomic marker", code: "atomic_marker", value: "committed", type: "text" }];
    await importStateAndAiSnapshot(imported, { providers: [{ id: "after", name: "After", protocol: "openai-chat", baseUrl: "https://after.example/v1" }] });
    assert((await loadState()).configs.some((row) => row.code === "atomic_marker"), "Business state should commit with the AI snapshot.");
    assert.deepEqual((await queryAiStore("providers")).map((row) => row.id), ["after"], "AI snapshot should commit in the same transaction.");

    const rejected = JSON.parse(JSON.stringify(imported));
    rejected.configs = rejected.configs.map((row) => row.code === "atomic_marker" ? { ...row, value: "must-rollback" } : row);
    const invalidAiSnapshot = {
      providers: [{ id: "broken", name: "Broken", protocol: "openai-chat", baseUrl: "https://broken.example/v1" }],
      routes: [
        { task: "chat", primaryModelId: "broken::a" },
        { task: "chat", primaryModelId: "broken::b" }
      ]
    };
    await assert.rejects(() => importStateAndAiSnapshot(rejected, invalidAiSnapshot), /unique|constraint/i);
    const afterRollback = await loadState();
    assert.equal(afterRollback.configs.find((row) => row.code === "atomic_marker")?.value, "committed", "Business state must roll back when AI restore fails.");
    assert.deepEqual((await queryAiStore("providers")).map((row) => row.id), ["after"], "AI state must also remain unchanged after rollback.");

    console.log("IMPORT_ATOMICITY_TEST_PASS");
  } finally {
    removeDir(testRoot);
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
