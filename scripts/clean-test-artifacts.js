const fs = require("fs");
const path = require("path");
const { removeDir, workspaceRoot } = require("./test-paths");
const { safePath } = require("../src/shared/maintenance-journal");

const CHECK_ONLY = process.argv.includes("--check");
const ROOT = workspaceRoot;
const EXACT_NAMES = new Set(["output"]);
const PREFIXES = [
  ".test-",
  ".tmp-"
];
const OWNERSHIP_MARKER = ".business-manager-test-artifact.json";

function isOwnedTestArtifact(entry) {
  if (entry.type !== "directory") return false;
  try {
    const root = safePath(ROOT), target = safePath(entry.path);
    if (path.dirname(target) !== root) return false;
    const markerPath = safePath(path.join(target, OWNERSHIP_MARKER));
    const stat = fs.statSync(markerPath);
    if (!stat.isFile() || stat.size > 4096) return false;
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    return marker && Object.keys(marker).length === 5 && marker.version === 1
      && marker.product === "BusinessManager" && marker.kind === "test-artifact"
      && marker.workspaceRoot === root && marker.path === target;
  } catch { return false; }
}

function isSafeArtifactName(name) {
  if (EXACT_NAMES.has(name)) return true;
  return PREFIXES.some((prefix) => name.startsWith(prefix));
}

function artifactEntries() {
  return fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => isSafeArtifactName(entry.name))
    .map((entry) => ({
      name: entry.name,
      path: path.join(ROOT, entry.name),
      type: entry.isDirectory() ? "directory" : "file"
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

const entries = artifactEntries();
const owned = entries.filter(isOwnedTestArtifact);
const unowned = entries.filter((entry) => !owned.includes(entry));

if (CHECK_ONLY) {
  if (entries.length) {
    console.error(JSON.stringify({
      ok: false,
      message: unowned.length ? "Matching paths lack test ownership evidence and have been preserved." : "Owned test/debug artifacts remain in the workspace.",
      count: entries.length,
      artifacts: entries.map((entry) => entry.name)
    }, null, 2));
    process.exit(1);
  }
  console.log("TEST_ARTIFACTS_CLEAN");
  process.exit(0);
}

for (const entry of owned) {
  if (!isOwnedTestArtifact(entry)) throw new Error("Test artifact ownership changed before cleanup: " + entry.name);
  removeDir(entry.path);
}

console.log(JSON.stringify({
  ok: unowned.length === 0,
  removed: owned.length,
  artifacts: owned.map((entry) => entry.name),
  preservedUnowned: unowned.map((entry) => entry.name)
}, null, 2));
if (unowned.length) process.exitCode = 1;
else console.log("TEST_ARTIFACTS_REMOVED");
