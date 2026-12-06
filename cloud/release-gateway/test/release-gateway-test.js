import worker, { FILES_PREFIX, LATEST_PATH, MAX_BODY_BYTES, PUBLISH_PATH } from "../src/index.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(path, init, calls = []) {
  const env = {
    PUBLISH_API: {
      fetch: async upstream => {
        calls.push(upstream);
        return Response.json({ ok: true }, { status: 201 });
      }
    }
  };
  return worker.fetch(new Request(`https://gateway.example${path}`, init), env);
}

const missingPath = await request("/health", { method: "GET" });
assert(missingPath.status === 404, "Gateway must expose no routes outside the bounded release operations.");

const missingReadToken = await request(`${LATEST_PATH}?channel=internal&platform=win32&arch=x64`, { method: "GET" });
assert(missingReadToken.status === 401, "Gateway internal read routes must require the release token.");

const wrongReadQuery = await request(`${LATEST_PATH}?channel=stable&platform=win32&arch=x64`, { method: "GET", headers: { "x-release-token": "release-secret" } });
assert(wrongReadQuery.status === 404, "Gateway internal read route must reject stable or incomplete queries.");

const readCalls = [];
const internalRead = await request(`${LATEST_PATH}?channel=internal&platform=win32&arch=x64`, {
  method: "GET",
  headers: { "x-release-token": "release-secret" }
}, readCalls);
assert(internalRead.status === 201 && readCalls.length === 1, "Gateway must proxy the authorized internal metadata read.");
assert(new URL(readCalls[0].url).pathname === LATEST_PATH && new URL(readCalls[0].url).search.includes("channel=internal"), "Gateway must preserve the internal metadata query.");
assert(readCalls[0].headers.get("x-release-gateway-read") === "1" && readCalls[0].headers.get("x-release-token") === "release-secret", "Gateway internal reads must carry the upstream authorization marker and token.");
assert(!readCalls[0].headers.get("CF-Access-Client-Secret"), "Gateway must not forward Access service credentials to the API Worker.");

const fileCalls = [];
const internalFile = await request(`${FILES_PREFIX}${encodeURIComponent("releases/internal/v0.1.5/abc123/latest.yml")}`, {
  method: "GET",
  headers: { "x-release-token": "release-secret" }
}, fileCalls);
assert(internalFile.status === 201 && fileCalls.length === 1, "Gateway must proxy authorized internal release files.");
assert(new URL(fileCalls[0].url).pathname === `${FILES_PREFIX}releases%2Finternal%2Fv0.1.5%2Fabc123%2Flatest.yml`, "Gateway must keep the release file key encoded and scoped.");

const unsafeFile = await request(`${FILES_PREFIX}${encodeURIComponent("releases/stable/v0.1.5/abc123/latest.yml")}`, {
  method: "GET",
  headers: { "x-release-token": "release-secret" }
});
assert(unsafeFile.status === 404, "Gateway must not proxy stable or unscoped release files.");

const wrongMethod = await request(PUBLISH_PATH, { method: "GET" });
assert(wrongMethod.status === 405, "Gateway must accept only POST.");

const missingContentType = await request(PUBLISH_PATH, { method: "POST", body: "{}" });
assert(missingContentType.status === 415, "Gateway must require JSON content.");

const missingToken = await request(PUBLISH_PATH, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}"
});
assert(missingToken.status === 401, "Gateway must require the Worker release token.");

const calls = [];
const success = await request(PUBLISH_PATH, {
  method: "POST",
  headers: {
    "content-type": "application/json; charset=utf-8",
    "x-release-token": "release-secret",
    "CF-Access-Client-Secret": "must-not-forward"
  },
  body: "{}"
}, calls);
assert(success.status === 201 && calls.length === 1, "Gateway must forward an authorized publish request through the service binding.");
assert(new URL(calls[0].url).pathname === PUBLISH_PATH && calls[0].headers.get("x-release-token") === "release-secret", "Gateway must preserve only the expected upstream path and release token.");
assert(!calls[0].headers.get("CF-Access-Client-Secret"), "Gateway must not forward Access service credentials to the API Worker.");

const oversized = await request(PUBLISH_PATH, {
  method: "POST",
  headers: { "content-type": "application/json", "x-release-token": "release-secret" },
  body: "x".repeat(MAX_BODY_BYTES + 1)
});
assert(oversized.status === 413, "Gateway must reject oversized publish requests before invoking the API Worker.");

console.log("RELEASE_GATEWAY_TEST_PASS");
