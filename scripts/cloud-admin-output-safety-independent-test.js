"use strict";

// Exercise the actual cloud-admin entry with memory-only filesystem/process
// adapters. No Worker, browser, network request or real deletion is permitted.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const productionSourcePath = path.join(__dirname, "cloud-admin-test.js");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const normalized = (value) => path.resolve(String(value));
const within = (value, directory) => value === directory || value.startsWith(directory + path.sep);
const stoppedCode = "INDEPENDENT_STOP_BEFORE_WORKER";

function filesystemFixture(outputDirectory, initialKind = null, race = false) {
  const selected = normalized(outputDirectory);
  const ownedRuntime = normalized(path.join(os.tmpdir(), "business-manager-cloud-admin-independent-runtime"));
  const protectedRoot = normalized(path.join(os.tmpdir(), "business-manager-cloud-admin-independent-protected"));
  const nodes = new Map([[protectedRoot, { kind: "directory" }],
    [path.join(protectedRoot, "preserve.txt"), { kind: "file", bytes: "PREEXISTING_EVIDENCE" }]]);
  if (initialKind) nodes.set(selected, { kind: initialKind, target: protectedRoot, bytes: "PREEXISTING_FILE" });
  if (initialKind === "directory") nodes.set(path.join(selected, "preserve.txt"), { kind: "file", bytes: "PRIOR_SCREENSHOT" });
  const calls = { mkdir: [], removals: [], writes: [], processes: [], network: [], exits: [], errors: [] };
  let raceInjected = false;
  function entryError(code, operation, target) {
    return Object.assign(new Error(`${code}: ${operation} '${target}'`), { code, path: target });
  }
  function ensureParents(target) {
    const parent = path.dirname(target);
    if (parent === target) return;
    ensureParents(parent);
    if (!nodes.has(parent)) nodes.set(parent, { kind: "directory" });
  }
  const fakeFs = {
    mkdtempSync() {
      assert(!nodes.has(ownedRuntime), "Runtime must be newly owned for each isolated run");
      nodes.set(ownedRuntime, { kind: "directory" });
      return ownedRuntime;
    },
    mkdirSync(target, options) {
      const key = normalized(target);
      calls.mkdir.push({ target: key, recursive: options?.recursive === true });
      if (options?.recursive) {
        ensureParents(key);
        const existing = nodes.get(key);
        if (existing && existing.kind !== "directory") throw entryError("EEXIST", "mkdir", key);
        if (!existing) nodes.set(key, { kind: "directory" });
        if (race && key === path.dirname(selected) && !raceInjected) {
          raceInjected = true;
          nodes.set(selected, { kind: "directory" });
          nodes.set(path.join(selected, "race-evidence.txt"), { kind: "file", bytes: "CONCURRENT_EVIDENCE" });
        }
        return;
      }
      // Native mkdir rejects every existing leaf, including files, directory
      // symlinks/junctions, and dangling symlinks. It performs no deletion.
      if (nodes.has(key)) throw entryError("EEXIST", "mkdir", key);
      const parent = nodes.get(path.dirname(key));
      if (!parent || parent.kind !== "directory") throw entryError("ENOENT", "mkdir", key);
      nodes.set(key, { kind: "directory" });
    },
    rmSync(target, options) {
      const key = normalized(target);
      calls.removals.push({ target: key, recursive: options?.recursive === true, force: options?.force === true });
      if (!within(key, ownedRuntime)) throw entryError("INDEPENDENT_UNOWNED_DELETE", "rm", key);
      for (const candidate of nodes.keys()) if (within(candidate, key)) nodes.delete(candidate);
    },
    writeFileSync(target) {
      calls.writes.push(normalized(target));
      throw entryError(stoppedCode, "write", target);
    },
    existsSync(target) { return nodes.has(normalized(target)); }
  };
  return { selected, ownedRuntime, protectedRoot, nodes, calls, fakeFs, race: () => raceInjected };
}

async function runActualEntry(source, sourcePath, fixture) {
  const { calls } = fixture;
  const fakeProcesses = {
    spawn(...args) { calls.processes.push(args); throw new Error("INDEPENDENT_PROCESS_BLOCKED"); },
    spawnSync(...args) { calls.processes.push(args); throw new Error("INDEPENDENT_PROCESS_BLOCKED"); }
  };
  const context = {
    Buffer, URL, __dirname: path.dirname(sourcePath), setTimeout, clearTimeout,
    process: { env: { BUSINESS_MANAGER_CLOUD_ADMIN_SCREENSHOT_DIR: fixture.selected },
      platform: process.platform, pid: 7070, execPath: process.execPath,
      exit(code) { calls.exits.push(code); } },
    console: { log() {}, error(error) { calls.errors.push({ code: error?.code || null, message: String(error?.message || error) }); } },
    fetch(...args) { calls.network.push(args); throw new Error("INDEPENDENT_NETWORK_BLOCKED"); },
    require(name) {
      if (name === "assert") return require("node:assert");
      if (name === "crypto") return crypto;
      if (name === "fs") return fixture.fakeFs;
      if (name === "os") return os;
      if (name === "path") return path;
      if (name === "child_process") return fakeProcesses;
      if (String(name).includes("playwright")) return { chromium: {} };
      if (name === "./cloud-test-cleanup") return { assertPathRemoved() {}, assertPortReleased() {} };
      throw new Error(`INDEPENDENT_UNEXPECTED_MODULE: ${name}`);
    }
  };
  await new vm.Script(source, { filename: sourcePath }).runInNewContext(context, { timeout: 2000 });
  return calls;
}

function protectedEntries(fixture) {
  return [...fixture.nodes.entries()].filter(([name]) => within(name, fixture.protectedRoot) ||
    (within(name, fixture.selected) && name !== fixture.selected)).sort(([left], [right]) => left.localeCompare(right));
}

function assertNoExternalEffect(fixture) {
  assert.equal(fixture.calls.processes.length, 0, "No process may be started");
  assert.equal(fixture.calls.network.length, 0, "No network request may be made");
  assert(fixture.calls.removals.every((row) => within(row.target, fixture.ownedRuntime)),
    "Actual entry attempted to delete caller-selected or preexisting evidence");
  assert.deepEqual(fixture.calls.exits, [1], "Isolated entry must stop before Worker setup");
}

async function verifySource(sourcePath = productionSourcePath) {
  const before = fs.readFileSync(sourcePath);
  const source = before.toString("utf8");
  const outputDirectory = path.join(os.tmpdir(), "business-manager-cloud-admin-independent-output", "nested", "screenshots");
  const cases = [];
  async function check(name, initialKind, race, expectedCreation, reuse = false) {
    const fixture = filesystemFixture(outputDirectory, initialKind, race);
    const prior = protectedEntries(fixture);
    try {
      await runActualEntry(source, sourcePath, fixture);
      assertNoExternalEffect(fixture);
      const creation = fixture.calls.mkdir.find((row) => row.target === fixture.selected);
      assert(creation && creation.recursive === false, "Output directory must use exclusive mkdir");
      const error = fixture.calls.errors.at(-1);
      if (expectedCreation) {
        assert.equal(fixture.nodes.get(fixture.selected)?.kind, "directory");
        assert.equal(error?.code, stoppedCode, "New output must reach the controlled stop before Worker setup");
        assert.equal(fixture.calls.writes.length, 1);
      } else {
        assert.equal(error?.code, "EEXIST", "Existing output must be rejected before writing runtime configuration");
        assert.equal(fixture.calls.writes.length, 0);
        if (initialKind) assert.equal(fixture.nodes.get(fixture.selected)?.kind, initialKind);
      }
      if (race) {
        assert(fixture.race(), "Race must be injected between parent and exclusive output mkdir");
        assert.equal(fixture.nodes.get(path.join(fixture.selected, "race-evidence.txt"))?.bytes, "CONCURRENT_EVIDENCE");
      }
      for (const [entry, value] of prior) assert.deepEqual(fixture.nodes.get(entry), value, "Prior evidence must be preserved");
      if (reuse) {
        fixture.nodes.set(path.join(fixture.selected, "retained.png"), { kind: "file", bytes: "FIRST_RUN_SCREENSHOT" });
        const priorCount = fixture.calls.errors.length;
        fixture.calls.exits.length = 0;
        await runActualEntry(source, sourcePath, fixture);
        assertNoExternalEffect(fixture);
        assert.equal(fixture.calls.errors.length, priorCount + 1);
        assert.equal(fixture.calls.errors.at(-1)?.code, "EEXIST");
        assert.equal(fixture.nodes.get(path.join(fixture.selected, "retained.png"))?.bytes, "FIRST_RUN_SCREENSHOT");
        assert.equal(fixture.calls.writes.length, 1, "Reusing a completed run path must not write again");
      }
      cases.push({ name, passed: true, expectedCreation, raceInjected: fixture.race(), observations: fixture.calls });
    } catch (error) {
      cases.push({ name, passed: false, expectedCreation, raceInjected: fixture.race(), error: error.message, observations: fixture.calls });
    }
  }
  await check("existing-directory-with-prior-screenshot", "directory", false, false);
  await check("existing-file", "file", false, false);
  await check("existing-directory-symbolic-link-or-junction", "symlink-directory", false, false);
  await check("dangling-symbolic-link", "symlink-dangling", false, false);
  await check("new-directory-with-missing-parent", null, false, true);
  await check("directory-created-concurrently-before-exclusive-mkdir", null, true, false);
  await check("completed-output-path-reuse", null, false, true, true);
  const after = fs.readFileSync(sourcePath);
  assert.equal(sha256(after), sha256(before), "Subject source changed during independent probe");
  return {
    kind: "independent-cloud-admin-output-safety", format: 1, generatedAt: new Date().toISOString(),
    sourcePath: path.resolve(sourcePath), sourceSha256Before: sha256(before), sourceSha256After: sha256(after),
    sourceUnchanged: true, passed: cases.every((row) => row.passed), cases,
    scope: "Actual entry point in VM; in-memory filesystem/process/network adapters; stopped before Worker configuration write",
    realDeletionPerformed: false, workerStarted: false, browserStarted: false, networkPerformed: false,
    acceptanceEvidence: false
  };
}

module.exports = { verifySource };

if (require.main === module) {
  (async () => {
    const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
      const match = /^--(source|output)=(.+)$/.exec(arg);
      assert(match, `Unknown option: ${arg}`);
      return [match[1], match[2]];
    }));
    const result = await verifySource(options.source ? path.resolve(options.source) : productionSourcePath);
    if (options.output) fs.writeFileSync(path.resolve(options.output), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ kind: result.kind, sourceSha256: result.sourceSha256Before, passed: result.passed,
      cases: result.cases.map((row) => ({ name: row.name, passed: row.passed, error: row.error })) }));
    if (!result.passed) process.exitCode = 1;
    else console.log("CLOUD_ADMIN_OUTPUT_SAFETY_INDEPENDENT_TEST_PASS");
  })().catch((error) => { console.error(error.stack); process.exitCode = 1; });
}
