function normalizedEnvironmentValue(environment, name) {
  return String(environment?.[name] || "").trim();
}

function internalPublicationChannel(environment = process.env) {
  const channel = normalizedEnvironmentValue(environment, 'BUSINESS_MANAGER_UPDATE_CHANNEL') || 'internal';
  if (channel !== 'internal') throw Object.assign(new Error('构建发布只允许 internal；stable 必须通过已核验安装包的提升流程发布。'), { code: 'RELEASE_INTERNAL_REQUIRED' });
  return channel;
}

function releaseCapabilityHeaders(dataContract) {
  const contract = require('../src/shared/update-data-contract').normalizeDataContract(dataContract);
  return { 'x-business-manager-upgrade-protocol': String(contract.protocolVersion),
    'x-business-manager-data-schema': String(contract.schemaVersion) };
}

function releasePublishHeaders(publishToken, options = {}) {
  const environment = options.environment || process.env;
  const requireCloudflareAccess = options.requireCloudflareAccess
    ?? normalizedEnvironmentValue(environment, "GITHUB_ACTIONS").toLowerCase() === "true";
  const releaseToken = String(publishToken || "").trim();
  const accessClientId = normalizedEnvironmentValue(environment, "CLOUDFLARE_ACCESS_CLIENT_ID");
  const accessClientSecret = normalizedEnvironmentValue(environment, "CLOUDFLARE_ACCESS_CLIENT_SECRET");

  if (!releaseToken) throw new Error("Release publish token is required.");
  if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
    throw new Error("Cloudflare Access service credentials must include both client ID and client secret.");
  }
  if (requireCloudflareAccess && !accessClientId) {
    throw new Error("GitHub Actions release publishing requires Cloudflare Access service credentials.");
  }

  const headers = {
    "content-type": "application/json",
    "x-release-token": releaseToken
  };
  if (accessClientId) {
    headers["CF-Access-Client-Id"] = accessClientId;
    headers["CF-Access-Client-Secret"] = accessClientSecret;
  }
  return headers;
}

function validateReleasePublishEndpoint(publicApiBaseUrl, publishApiBaseUrl, options = {}) {
  const environment = options.environment || process.env;
  const requireDedicatedGateway = options.requireDedicatedGateway
    ?? normalizedEnvironmentValue(environment, "GITHUB_ACTIONS").toLowerCase() === "true";
  const publicUrl = String(publicApiBaseUrl || "").trim().replace(/\/$/, "");
  const publishUrl = String(publishApiBaseUrl || "").trim().replace(/\/$/, "");
  if (!publicUrl || !publishUrl) throw new Error("Public and publish API base URLs are required.");
  let parsed;
  try {
    parsed = new URL(publishUrl);
  } catch (_error) {
    throw new Error("Release publish API base URL must be a valid URL.");
  }
  if (parsed.protocol !== "https:") throw new Error("Release publish API base URL must use HTTPS.");
  if (requireDedicatedGateway && publishUrl === publicUrl) {
    throw new Error("GitHub Actions release publishing must use the dedicated Cloudflare release gateway URL.");
  }
  return publishUrl;
}

module.exports = { internalPublicationChannel, releaseCapabilityHeaders, releasePublishHeaders, validateReleasePublishEndpoint };
