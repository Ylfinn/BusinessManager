const assert = require("assert");
const crypto = require("crypto");
const path = require("path");
const { pathToFileURL } = require("url");
const {
  MAX_UPDATE_INSTALLER_BYTES,
  MAX_UPDATE_MANIFEST_BYTES,
  assertUpdateManifest: assertNodeManifest
} = require("../src/release-manifest");

const root = path.resolve(__dirname, "..");

function manifestFor({ version, installerName, sha512, fileSize }) {
  return [
    `version: ${version}`,
    "files:",
    `  - url: ${installerName}`,
    `    sha512: ${sha512}`,
    `    size: ${fileSize}`,
    `path: ${installerName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    ""
  ].join("\n");
}

function databaseMock() {
  return {
    prepare(sql) {
      const statement = {
        sql,
        bind() { return statement; },
        async all() { return { results: [] }; },
        async first() { return null; },
        async run() { return { meta: { changes: 1 } }; }
      };
      return statement;
    },
    async batch() { return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }]; }
  };
}

function releaseEnvironment({ manifestKey, installerKey, manifest, installerSize, manifestHeadSize = Buffer.byteLength(manifest) }) {
  return {
    RELEASE_PUBLISH_TOKEN: "release-test-token",
    DB: databaseMock(),
    RELEASES: {
      async head(key) {
        if (key === manifestKey) return { size: manifestHeadSize };
        if (key === installerKey) return { size: installerSize };
        return null;
      },
      async get(key) {
        if (key !== manifestKey) return null;
        return { text: async () => manifest };
      }
    }
  };
}

async function expectApiError(run, code, message) {
  let caught = null;
  try { await run(); } catch (error) { caught = error; }
  assert.equal(caught?.code, code, `${message} Got: ${caught?.code || caught?.message || caught || "no error"}`);
}

(async () => {
  const workerManifestModule = await import(pathToFileURL(path.join(root, "cloud", "worker", "src", "release-manifest.js")).href);
  const { handleReleases } = await import(pathToFileURL(path.join(root, "cloud", "worker", "src", "releases.js")).href);
  const version = "9.9.9";
  const installerName = `BusinessManager-Setup-${version}.exe`;
  const fileSize = 123456;
  const sha512 = crypto.randomBytes(64).toString("base64");
  const manifestKey = `releases/internal/v${version}/build/latest.yml`;
  const installerKey = `releases/internal/v${version}/build/${installerName}`;
  const manifest = manifestFor({ version, installerName, sha512, fileSize });
  assertNodeManifest(manifest, { version, installerName, sha512, fileSize });
  const workerManifest = workerManifestModule.assertUpdateManifest(manifest, { version, installerName, sha512, fileSize });
  assert.equal(workerManifest.file.size, fileSize, "Cloud and desktop manifest validators should accept the same canonical manifest.");

  function publishRequest(overrides = {}) {
    return new Request("https://api.example.test/v1/releases/publish", {
      method: "POST",
      headers: { "content-type": "application/json", "x-release-token": "release-test-token" },
      body: JSON.stringify({
        version,
        channel: "stable",
        platform: "win32",
        arch: "x64",
        notes: "release manifest test",
        minimumSupportedVersion: "",
        mandatory: false,
        sha512,
        signature: crypto.randomBytes(64).toString("base64url"),
        fileSize,
        publishedAt: new Date().toISOString(),
        manifestKey,
        installerKey,
        ...overrides
      })
    });
  }

  const validResponse = await handleReleases(
    publishRequest(),
    releaseEnvironment({ manifestKey, installerKey, manifest, installerSize: fileSize }),
    "/v1/releases/publish"
  );
  assert.equal(validResponse.status, 201, "A release whose request, manifest and R2 metadata agree should be registered.");

  const authorizedRead = await handleReleases(
    new Request("https://api.example.test/v1/releases/latest?channel=internal&platform=win32&arch=x64", {
      headers: { "x-release-gateway-read": "1", "x-release-token": "release-test-token" }
    }),
    releaseEnvironment({ manifestKey, installerKey, manifest, installerSize: fileSize }),
    "/v1/releases/latest"
  );
  assert.equal(authorizedRead.status, 200, "The service-bound release gateway should read internal metadata with the publish token.");
  await expectApiError(
    () => handleReleases(
      new Request("https://api.example.test/v1/releases/latest?channel=internal&platform=win32&arch=x64", {
        headers: { "x-release-gateway-read": "1", "x-release-token": "wrong-token" }
      }),
      releaseEnvironment({ manifestKey, installerKey, manifest, installerSize: fileSize }),
      "/v1/releases/latest"
    ),
    "RELEASE_READ_FORBIDDEN",
    "The internal metadata read marker must require the real release publish token."
  );

  const mismatchedManifest = manifestFor({ version, installerName, sha512: crypto.randomBytes(64).toString("base64"), fileSize });
  await expectApiError(
    () => handleReleases(publishRequest(), releaseEnvironment({ manifestKey, installerKey, manifest: mismatchedManifest, installerSize: fileSize }), "/v1/releases/publish"),
    "RELEASE_MANIFEST_MISMATCH",
    "Cloud registration must reject an R2 manifest whose SHA-512 differs from the signed request."
  );
  await expectApiError(
    () => handleReleases(publishRequest(), releaseEnvironment({ manifestKey, installerKey, manifest, installerSize: fileSize, manifestHeadSize: MAX_UPDATE_MANIFEST_BYTES + 1 }), "/v1/releases/publish"),
    "RELEASE_MANIFEST_TOO_LARGE",
    "Cloud registration must reject an oversized R2 manifest before reading it."
  );
  await expectApiError(
    () => handleReleases(publishRequest({ fileSize: fileSize + 1 }), releaseEnvironment({ manifestKey, installerKey, manifest, installerSize: fileSize }), "/v1/releases/publish"),
    "RELEASE_SIZE_MISMATCH",
    "Cloud registration must reject a request whose installer size differs from the R2 object."
  );
  const wrongInstallerKey = `releases/internal/v${version}/build/Other-${version}.exe`;
  await expectApiError(
    () => handleReleases(publishRequest({ installerKey: wrongInstallerKey }), releaseEnvironment({ manifestKey, installerKey: wrongInstallerKey, manifest, installerSize: fileSize }), "/v1/releases/publish"),
    "RELEASE_INSTALLER_NAME_MISMATCH",
    "Cloud registration must reject a version-inconsistent installer filename."
  );
  await expectApiError(
    () => handleReleases(publishRequest(), releaseEnvironment({ manifestKey, installerKey, manifest, installerSize: MAX_UPDATE_INSTALLER_BYTES + 1 }), "/v1/releases/publish"),
    "RELEASE_INSTALLER_TOO_LARGE",
    "Cloud registration must reject an installer above 512 MiB."
  );

  console.log("RELEASE_MANIFEST_CLOUD_TEST_PASS");
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
