const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

(async () => {
  const root = path.resolve(__dirname, "..");
  const semver = await import(pathToFileURL(path.join(root, "cloud", "worker", "src", "semver.js")).href);
  const greater = [
    ["1.10.0", "1.9.9"],
    ["1.0.0", "1.0.0-rc.999"],
    ["1.0.0-internal.10", "1.0.0-internal.9"],
    ["1.0.0-alpha.1", "1.0.0-alpha"],
    ["1.0.0-alpha.beta", "1.0.0-alpha.1"],
    ["999999999999999999999.0.0", "999999999999999999998.999.999"]
  ];
  for (const [left, right] of greater) {
    assert.equal(semver.compareSemVer(left, right), 1, `${left} must have greater SemVer precedence than ${right}.`);
    assert(semver.semVerPrecedence(left) > semver.semVerPrecedence(right), "SQLite text precedence must match SemVer comparison.");
  }
  assert.equal(semver.compareSemVer("1.0.0+build.2", "1.0.0+build.1"), 0, "Build metadata must not affect precedence.");
  for (const invalid of ["1", "1.0", "01.0.0", "1.0.0-01", "1.0.0-", "1.0.0+", "1.0.0-\u00e4"] ) {
    assert.equal(semver.parseSemVer(invalid), null, `${invalid} must be rejected by strict SemVer parsing.`);
  }

  const migration = fs.readFileSync(path.join(root, "cloud", "worker", "migrations", "0006_release_semver.sql"), "utf8");
  const releases = fs.readFileSync(path.join(root, "cloud", "worker", "src", "releases.js"), "utf8");
  assert(migration.includes("version_valid") && migration.includes("version_precedence") && migration.includes("idx_release_semver_lookup"));
  assert(releases.includes("ORDER BY version_precedence DESC, published_at DESC, id DESC"));
  assert(releases.includes("RELEASE_VERSION_NOT_INCREASING") && releases.includes("RELEASE_STABLE_PRERELEASE_FORBIDDEN"));
  console.log("CLOUD_SEMVER_TEST_PASS");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
