"use strict";

// Actual publisher entry and Worker release validator, with memory-only file,
// CLI, R2, SQL and fetch adapters. The evidence gate is a modeled completed
// legitimate gate; these cases verify only the subsequent upload byte binding.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");

const workspace = path.resolve(__dirname, "..");
const publisherPath = path.join(workspace, "scripts", "publish-release.js");
const workerPath = path.join(workspace, "cloud", "worker", "src", "releases.js");
const hostRequire = Module.createRequire(publisherPath);
const hash = (bytes, algorithm = "sha256", encoding = "hex") => crypto.createHash(algorithm).update(bytes).digest(encoding);

async function verifySource(sourcePath = publisherPath) {
  const before = fs.readFileSync(sourcePath), workerBefore = fs.readFileSync(workerPath);
  const source = before.toString("utf8");
  const { handleReleases } = await import(pathToFileURL(workerPath).href);
  const dataContract = require("../src/shared/update-data-contract").contractForMode("v2");
  const verifier = require("../src/update-service").verifyReleaseSignature;
  const cases = [];

  for (const hasBlockmap of [false, true]) for (const swapAt of ["gate-return", "latest-lookup"]) {
    const version = "9.9.9", installerName = `BusinessManager-Setup-${version}.exe`;
    const originalInstaller = Buffer.concat([Buffer.from("MZ immutable publisher fixture, never executable "), Buffer.from([0, 128, 255, 66])]);
    const sha512 = hash(originalInstaller, "sha512", "base64");
    const originalManifest = Buffer.from(`version: ${version}\nfiles:\n  - url: ${installerName}\n    sha512: ${sha512}\n    size: ${originalInstaller.length}\npath: ${installerName}\nsha512: ${sha512}\n# immutable-marker A\n`);
    const originalBlockmap = Buffer.from("independent blockmap fixture A\n");
    const originals = new Map([["latest.yml", originalManifest], [installerName, originalInstaller]]);
    if (hasBlockmap) originals.set(installerName + ".blockmap", originalBlockmap);
    const disk = new Map([...originals].map(([name, bytes]) => [name, Buffer.from(bytes)]));
    const objects = new Map(), uploads = [], reads = [], sqlBatches = [], exits = [], logs = [];
    let gateCalls = 0, swapped = false, publication = null, publicationStatus = null, failure = null;
    const keyPair = crypto.generateKeyPairSync("ed25519");
    const environment = {
      BUSINESS_MANAGER_RELEASE_VERSION: version,
      BUSINESS_MANAGER_CLOUD_API_BASE_URL: "https://immutable-upload-independent.invalid",
      BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL: "https://immutable-upload-independent.invalid",
      BUSINESS_MANAGER_RELEASE_BUCKET: "independent-release-bucket",
      BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN: "independent-release-token",
      BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE: "1",
      BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: Buffer.from(JSON.stringify(keyPair.privateKey.export({ format: "jwk" }))).toString("base64url")
    };
    function mutatePaths() {
      assert.equal(gateCalls, 1);
      if (swapped) return;
      for (const [name, original] of originals) {
        const replacement = Buffer.from(original);
        if (name === installerName) replacement[replacement.length - 1] ^= 1;
        else {
          const offset = replacement.lastIndexOf(Buffer.from("A\n"));
          assert(offset >= 0); replacement[offset] = 66;
        }
        assert.equal(replacement.length, original.length);
        assert(!replacement.equals(original));
        disk.set(name, replacement);
      }
      swapped = true;
    }
    const fakeFs = {
      existsSync(target) {
        return !String(target).endsWith(".blockmap") || hasBlockmap;
      },
      readFileSync(target, encoding) {
        const resolved = path.resolve(String(target));
        let bytes;
        if (resolved === path.join(workspace, "package.json")) bytes = Buffer.from(JSON.stringify({ version: "9.9.8" }));
        else {
          const name = path.basename(resolved); bytes = disk.get(name);
          assert(bytes, `Unexpected in-memory read ${target}`);
          reads.push({ name, afterGate: gateCalls > 0, sha512: hash(bytes, "sha512", "base64") });
        }
        return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
      },
      statSync(target) {
        const bytes = disk.get(path.basename(String(target))); assert(bytes);
        return { size: bytes.length, isFile: () => true };
      }
    };
    const db = {
      prepare(sql) {
        const statement = { sql, values: [], bind(...values) { return { ...statement, values }; },
          async first() { return null; }, async all() { return { results: [] }; } };
        return statement;
      },
      async batch(statements) {
        sqlBatches.push(statements.map((row) => ({ sql: row.sql, values: row.values })));
        return statements.map(() => ({ meta: { changes: 1 } }));
      }
    };
    const cloud = {
      RELEASE_PUBLISH_TOKEN: "independent-release-token", DB: db,
      RELEASES: {
        async head(key) { const bytes = objects.get(key); return bytes ? { size: bytes.length } : null; },
        async get(key) {
          const bytes = objects.get(key);
          return bytes ? { size: bytes.length, text: async () => bytes.toString("utf8"),
            arrayBuffer: async () => Buffer.from(bytes), body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) } : null;
        }
      }
    };
    const context = {
      Buffer, URL, Response, Request, Headers, AbortSignal, setTimeout, clearTimeout,
      __dirname: path.dirname(publisherPath),
      process: { env: environment, platform: "win32", execPath: "independent-node.exe", argv: ["node", publisherPath],
        exit(code) { exits.push(code); throw new Error(`Independent publisher exit ${code}`); } },
      console: { log(...values) { logs.push(values.map(String).join(" ")); }, error(...values) { logs.push(values.map(String).join(" ")); } },
      require(name) {
        if (name === "fs") return fakeFs;
        if (name === "./installer-data-contract") return { readInstallerContract() { return { dataContract }; } };
        if (name === "./release-evidence") return { async validateReleaseEvidence(options) {
          gateCalls += 1; assert.equal(gateCalls, 1);
          assert.equal(options.phase, "internal"); assert.equal(options.version, version);
          assert.equal(options.installer.sha512, sha512); assert.equal(options.installer.fileSize, originalInstaller.length);
          assert.equal(hash(disk.get(installerName), "sha512", "base64"), sha512);
          if (swapAt === "gate-return") mutatePaths();
          return { version, sha512, fileSize: originalInstaller.length, sourceSha256: "a".repeat(64) };
        } };
        if (name === "child_process") return { spawnSync(command, args, options) {
          if (command === "powershell.exe") return { status: 0, stdout: '{"status":"NotSigned","subject":""}' };
          assert.equal(command, "independent-node.exe");
          assert(args.includes("r2") && args.includes("object") && args.includes("put") && args.includes("--remote"));
          const destination = args[args.indexOf("put") + 1];
          assert(destination.startsWith("independent-release-bucket/"));
          const key = destination.slice("independent-release-bucket/".length);
          const usedPipe = args.includes("--pipe"), usedFile = args.includes("--file");
          assert(usedPipe !== usedFile, "CLI must choose one input route");
          let bytes;
          if (usedPipe) {
            // Faithfully model spawnSync piping its input Buffer to Wrangler's
            // stdin, without reading the current path or synthesizing bytes.
            assert(Buffer.isBuffer(options.input), "Binary stdin upload must receive a Buffer");
            assert.equal(options.stdio?.[0], "pipe");
            bytes = Buffer.from(options.input);
          } else bytes = fakeFs.readFileSync(args[args.indexOf("--file") + 1]);
          objects.set(key, Buffer.from(bytes));
          uploads.push({ key, name: path.posix.basename(key), bytes: bytes.length,
            sha512: hash(bytes, "sha512", "base64"), usedPipe, usedFile, inputWasBuffer: Buffer.isBuffer(options.input) });
          return { status: 0 };
        } };
        return hostRequire(name);
      },
      async fetch(input, options = {}) {
        const url = new URL(String(input));
        assert.equal(url.origin, "https://immutable-upload-independent.invalid");
        if (url.pathname === "/v1/releases/latest") {
          assert.equal(gateCalls, 1); if (swapAt === "latest-lookup") mutatePaths();
          return Response.json({ ok: true, available: false });
        }
        if (url.pathname === "/v1/releases/publish") {
          publication = JSON.parse(options.body);
          const response = await handleReleases(new Request(url, { method: "POST", headers: options.headers, body: options.body }), cloud, url.pathname);
          publicationStatus = response.status; return response;
        }
        if (url.pathname.startsWith("/v1/releases/files/")) {
          const bytes = objects.get(decodeURIComponent(url.pathname.slice("/v1/releases/files/".length))); assert(bytes);
          return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
        }
        throw new Error(`Independent unexpected request ${url}`);
      }
    };
    try { await new vm.Script(source, { filename: publisherPath }).runInNewContext(context, { timeout: 2000 }); }
    catch (error) { failure = error.message; }
    const expectedNames = [...originals.keys()].sort();
    const signatureValid = publication ? verifier(publication, keyPair.publicKey.export({ format: "jwk" })) : false;
    const uploadsMatchHeldBytes = uploads.length === originals.size && uploads.every((row) => objects.get(row.key).equals(originals.get(row.name)));
    const onlyStdinUploads = uploads.length > 0 && uploads.every((row) => row.usedPipe && !row.usedFile && row.inputWasBuffer);
    const installerStored = publication ? objects.get(publication.installerKey) : null;
    const differentInstallerBytesAccepted = Boolean(publication && installerStored && hash(installerStored, "sha512", "base64") !== publication.sha512 && sqlBatches.length && !failure);
    const passed = !failure && swapped && gateCalls === 1 && publicationStatus === 201 && signatureValid && sqlBatches.length > 0 &&
      uploadsMatchHeldBytes && onlyStdinUploads && exits.length === 0 && JSON.stringify(uploads.map((row) => row.name).sort()) === JSON.stringify(expectedNames);
    cases.push({ name: `${hasBlockmap ? "with" : "without"}-blockmap:${swapAt}`, passed, hasBlockmap, swapAt,
      gateCalls, swapped, sourcePathsChangedAtSameSize: true, uploadsMatchHeldBytes, onlyStdinUploads,
      differentInstallerBytesAccepted, publicationStatus, signatureValid, cloudSqlCommitReached: sqlBatches.length > 0,
      declaredSha512: publication?.sha512, storedSha512: installerStored ? hash(installerStored, "sha512", "base64") : null,
      uploads, postGatePathReads: reads.filter((row) => row.afterGate), failure, exits, logs });
  }
  const after = fs.readFileSync(sourcePath), workerAfter = fs.readFileSync(workerPath);
  assert.equal(hash(after), hash(before), "Publisher source changed during independent check");
  assert.equal(hash(workerAfter), hash(workerBefore), "Worker validator source changed during independent check");
  return { kind: "independent-release-immutable-upload-regression", generatedAt: new Date().toISOString(),
    sourcePath: path.resolve(sourcePath), actualPublisherEntryPath: publisherPath,
    sourceSha256Before: hash(before), sourceSha256After: hash(after), workerSourceSha256Before: hash(workerBefore), workerSourceSha256After: hash(workerAfter),
    sourceUnchanged: true, passed: cases.every((row) => row.passed), cases,
    scope: "Actual publisher/Worker validator with in-memory adapters; modeled completed legitimate gate; actual CLI/stdin/R2 roundtrip remains a separate root check",
    actualPublicationPerformed: false, actualNetworkPerformed: false, actualWorkerStarted: false, actualInstallerExecuted: false,
    acceptanceEvidence: false };
}

module.exports = { verifySource };

if (require.main === module) (async () => {
  const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
    const match = /^--(source|output)=(.+)$/.exec(arg); assert(match, `Unknown option: ${arg}`); return [match[1], match[2]];
  }));
  const result = await verifySource(options.source ? path.resolve(options.source) : publisherPath);
  if (options.output) fs.writeFileSync(path.resolve(options.output), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ kind: result.kind, sourceSha256: result.sourceSha256Before, passed: result.passed,
    cases: result.cases.map((row) => ({ name: row.name, passed: row.passed, differentInstallerBytesAccepted: row.differentInstallerBytesAccepted, failure: row.failure })) }));
  if (!result.passed) process.exitCode = 1;
  else console.log("RELEASE_IMMUTABLE_UPLOAD_INDEPENDENT_TEST_PASS");
})().catch((error) => { console.error(error.stack); process.exitCode = 1; });
