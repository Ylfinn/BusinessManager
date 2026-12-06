const { releasePublishHeaders, validateReleasePublishEndpoint } = require("./release-request-headers");

const apiBaseUrl = String(process.env.BUSINESS_MANAGER_CLOUD_API_BASE_URL || "").trim().replace(/\/$/, "");
const publishApiBaseUrl = String(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL || apiBaseUrl).trim().replace(/\/$/, "");
const publishToken = String(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN || "").trim();

if (!apiBaseUrl || !publishApiBaseUrl || !publishToken) {
  throw new Error("Release endpoint preflight requires the public API base URL, publish API base URL and publish token.");
}
validateReleasePublishEndpoint(apiBaseUrl, publishApiBaseUrl);

function safeHost(value) {
  try {
    return new URL(value).hostname;
  } catch (_error) {
    return "invalid-url";
  }
}

(async () => {
  let response;
  try {
    response = await fetch(`${publishApiBaseUrl}/v1/releases/publish`, {
      method: "POST",
      headers: releasePublishHeaders(publishToken),
      body: "{}",
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    throw new Error(`Release endpoint preflight request failed for ${safeHost(publishApiBaseUrl)}: ${error?.name || "NETWORK_ERROR"}`);
  }

  const raw = await response.text();
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch (_error) {
    payload = {};
  }
  const code = String(payload?.error?.code || "");
  if (response.status === 400 && code === "RELEASE_VERSION_INVALID") {
    console.log(`RELEASE_PUBLISH_ENDPOINT_PREFLIGHT_PASS host=${safeHost(response.url || publishApiBaseUrl)}`);
    return;
  }

  const diagnostic = {
    status: response.status,
    code: code || "UNSTRUCTURED_RESPONSE",
    contentType: String(response.headers.get("content-type") || "").slice(0, 80),
    server: String(response.headers.get("server") || "").slice(0, 40),
    cfRay: String(response.headers.get("cf-ray") || "").slice(0, 80),
    redirected: response.redirected,
    finalHost: safeHost(response.url || publishApiBaseUrl)
  };
  throw new Error(`Release endpoint preflight rejected the request: ${JSON.stringify(diagnostic)}`);
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
