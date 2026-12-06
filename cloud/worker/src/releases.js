import { ApiError, constantTimeEqual, json, nowIso, parseJson, routeMatch, sellerAuditStatement } from "./core.js";
import { parseSemVer, semVerPrecedence } from "./semver.js";
import { MAX_UPDATE_INSTALLER_BYTES, MAX_UPDATE_MANIFEST_BYTES, assertUpdateManifest } from "./release-manifest.js";
import UpgradeContract from '../../../src/shared/update-data-contract.js';

function cleanObjectKey(value) {
  const key = String(value || "").replace(/^\/+/, "");
  if (!key || key.includes("..") || !/^[A-Za-z0-9/_.-]+$/.test(key)) throw new ApiError("RELEASE_KEY_INVALID", "更新文件路径无效。", 400);
  return key;
}

async function backfillReleasePrecedence(env) {
  const pending = await env.DB.prepare("SELECT id, version, channel FROM release WHERE version_precedence IS NULL ORDER BY published_at, id").all();
  const rows = pending.results || [];
  for (let offset = 0; offset < rows.length; offset += 50) {
    const statements = rows.slice(offset, offset + 50).map((row) => {
      const parsed = parseSemVer(row.version);
      const valid = Boolean(parsed && !(row.channel === "stable" && parsed.prerelease.length));
      return env.DB.prepare(`UPDATE release SET version_valid = ?, version_precedence = ?
        WHERE id = ? AND version_precedence IS NULL`)
        .bind(valid ? 1 : 0, valid ? semVerPrecedence(parsed) : "", row.id);
    });
    if (statements.length) await env.DB.batch(statements);
  }
}

async function latestReleaseRow(env, channel, platform, arch, protocol=0, dataSchemaCapability=18, requireV2=false) {
  await backfillReleasePrecedence(env);
  return env.DB.prepare(`SELECT * FROM release WHERE channel = ? AND platform = ? AND arch = ? AND version_valid = 1
    AND (data_contract_json IS NULL OR COALESCE(json_extract(data_contract_json,'$.minimumLauncherProtocol'),999) <= ?)
    AND (data_contract_json IS NULL OR COALESCE(json_extract(data_contract_json,'$.schemaVersion'),999) <= ?)
    AND (?=0 OR (data_contract_json IS NOT NULL AND json_extract(data_contract_json,'$.mode')='v2'))
    AND (data_contract_json IS NULL OR json_extract(data_contract_json,'$.mode')='bridge'
      OR (json_extract(data_contract_json,'$.mode')='v2' AND json_extract(data_contract_json,'$.protocolVersion')=3))
    ORDER BY version_precedence DESC, published_at DESC, id DESC LIMIT 1`).bind(channel, platform, arch, protocol, dataSchemaCapability,requireV2?1:0).first();
}
function requestSchemaCapability(request){return request.headers.get('x-release-gateway-read')==='1' || request.headers.get('x-business-manager-data-schema')==='19' ? 19 : 18;}
function requiresV2Reader(request){return requestUpgradeProtocol(request)===3 && request.headers.get('x-release-gateway-read')!=='1';}
function requestUpgradeProtocol(request){
  if(request.headers.get('x-release-gateway-read')==='1')return 3;
  const value=request.headers.get('x-business-manager-upgrade-protocol');
  return value==='3'?3:value==='2'?2:0;
}

function requireReleaseGatewayRead(request, env) {
  if (request.headers.get("x-release-gateway-read") !== "1") return;
  const supplied = String(request.headers.get("x-release-token") || "");
  if (!env.RELEASE_PUBLISH_TOKEN || !constantTimeEqual(supplied, env.RELEASE_PUBLISH_TOKEN)) {
    throw new ApiError("RELEASE_READ_FORBIDDEN", "没有版本发布读取权限。", 403);
  }
}

async function latest(request, env) {
  requireReleaseGatewayRead(request, env);
  const url = new URL(request.url);
  const channel = url.searchParams.get("channel") === "internal" ? "internal" : "stable";
  const platform = String(url.searchParams.get("platform") || "win32").slice(0, 20);
  const arch = String(url.searchParams.get("arch") || "x64").slice(0, 20);
  const protocol=requestUpgradeProtocol(request);
  const row = await latestReleaseRow(env, channel, platform, arch,protocol,requestSchemaCapability(request),requiresV2Reader(request));
  if (!row) return json({ ok: true, available: false, channel, platform, arch });
  const base = String(env.PUBLIC_API_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
  return json({
    ok: true,
    available: true,
    release: {
      version: row.version,
      channel: row.channel,
      platform: row.platform,
      arch: row.arch,
      notes: row.notes,
      minimumSupportedVersion: row.minimum_supported_version,
      mandatory: Boolean(row.mandatory),
      sha512: row.sha512,
      signature: protocol===0&&row.data_contract_json?row.legacy_signature:row.signature,
      fileSize: Number(row.file_size || 0),
      publishedAt: row.published_at,
      manifestUrl: `${base}/v1/releases/files/${encodeURIComponent(row.manifest_key)}`,
      installerUrl: `${base}/v1/releases/files/${encodeURIComponent(row.installer_key)}`,
      ...(protocol>=2&&row.data_contract_json?{dataContract:UpgradeContract.normalizeDataContract(JSON.parse(row.data_contract_json))}:{})
    }
  });
}

async function releaseFile(request, env, encodedKey) {
  requireReleaseGatewayRead(request, env);
  const key = cleanObjectKey(decodeURIComponent(encodedKey));
  const head = await env.RELEASES.head(key);
  if (!head) throw new ApiError("RELEASE_FILE_NOT_FOUND", "未找到更新文件。", 404);
  const rangeHeader = String(request.headers.get("range") || "");
  let range = null;
  const match = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
  if (match) {
    const offset = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), Number(head.size) - 1) : Number(head.size) - 1;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset < 0 || end < offset || offset >= Number(head.size)) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}` } });
    }
    range = { offset, length: end - offset + 1 };
  }
  const object = request.method === "HEAD" ? head : await env.RELEASES.get(key, range ? { range } : undefined);
  if (!object) throw new ApiError("RELEASE_FILE_NOT_FOUND", "未找到更新文件。", 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("content-length", String(range?.length || head.size));
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`);
  headers.set("cache-control", key.endsWith("latest.yml") ? "public, max-age=60" : "public, max-age=31536000, immutable");
  headers.set("x-content-type-options", "nosniff");
  return new Response(request.method === "HEAD" ? null : object.body, { status: range ? 206 : 200, headers });
}

async function genericFeedFile(request, env, channel, encodedName) {
  requireReleaseGatewayRead(request,env);
  const name = String(encodedName || "");
  const platform = String(new URL(request.url).searchParams.get("platform") || "win32").slice(0, 20);
  const arch = String(new URL(request.url).searchParams.get("arch") || "x64").slice(0, 20);
  const row = await latestReleaseRow(env, channel, platform, arch,requestUpgradeProtocol(request),requestSchemaCapability(request),requiresV2Reader(request));
  if (!row) throw new ApiError("RELEASE_NOT_FOUND", "未找到对应更新。", 404);
  let key = "";
  if (name === "latest.yml") key = row.manifest_key;
  else if (name === decodeURIComponent(String(row.installer_key).split("/").pop() || "")) key = row.installer_key;
  else if (name.endsWith(".blockmap")) {
    const candidate = `${row.installer_key}.blockmap`;
    if (await env.RELEASES.head(candidate)) key = candidate;
  }
  if (!key) throw new ApiError("RELEASE_FILE_NOT_FOUND", "未找到更新文件。", 404);
  return releaseFile(request, env, encodeURIComponent(key));
}

async function publish(request, env) {
  const supplied = String(request.headers.get("x-release-token") || "");
  if (!env.RELEASE_PUBLISH_TOKEN || !constantTimeEqual(supplied, env.RELEASE_PUBLISH_TOKEN)) {
    throw new ApiError("RELEASE_PUBLISH_FORBIDDEN", "没有版本发布权限。", 403);
  }
  const body = await parseJson(request, 64 * 1024);
  let dataContract=null;
  if(body.dataContract!==undefined){try{dataContract=UpgradeContract.normalizeDataContract(body.dataContract);}catch(error){throw new ApiError('RELEASE_DATA_CONTRACT_INVALID',error.message,400);}}
  const legacySignature=dataContract?.mode==='bridge'?String(body.legacySignature||''):null;
  if(dataContract?.mode==='bridge'&&!/^[A-Za-z0-9_-]{40,512}$/.test(legacySignature))throw new ApiError('RELEASE_LEGACY_SIGNATURE_REQUIRED','桥接版本必须包含旧版可验证的签名。',400);
  const version = String(body.version || "").trim();
  const parsedVersion = parseSemVer(version);
  if (!parsedVersion) throw new ApiError("RELEASE_VERSION_INVALID", "版本号无效。", 400);
  const channel = body.channel === "internal" ? "internal" : "stable";
  if (channel === "stable" && parsedVersion.prerelease.length) {
    throw new ApiError("RELEASE_STABLE_PRERELEASE_FORBIDDEN", "稳定通道不能发布预发布版本。", 400);
  }
  const platform = String(body.platform || "win32").slice(0, 20);
  const arch = String(body.arch || "x64").slice(0, 20);
  const versionPrecedence = semVerPrecedence(parsedVersion);
  await backfillReleasePrecedence(env);
  const manifestKey = cleanObjectKey(body.manifestKey);
  const installerKey = cleanObjectKey(body.installerKey);
  const existingRelease = await env.DB.prepare("SELECT * FROM release WHERE version = ? AND channel = ? AND platform = ? AND arch = ?")
    .bind(version, channel, platform, arch).first();
  if (existingRelease) throw new ApiError("RELEASE_ALREADY_PUBLISHED", "该版本和通道已经发布，发布记录不可覆盖。", 409);
  const manifestObject = await env.RELEASES.head(manifestKey);
  const installerObject = await env.RELEASES.head(installerKey);
  if (!manifestObject || !installerObject) {
    throw new ApiError("RELEASE_FILES_MISSING", "更新文件尚未上传到 R2。", 409);
  }
  if (Number(manifestObject.size || 0) <= 0 || Number(manifestObject.size || 0) > MAX_UPDATE_MANIFEST_BYTES) {
    throw new ApiError("RELEASE_MANIFEST_TOO_LARGE", "R2 中的 latest.yml 超过安全大小限制。", 409);
  }
  if (Number(installerObject.size || 0) <= 0 || Number(installerObject.size || 0) > MAX_UPDATE_INSTALLER_BYTES) {
    throw new ApiError("RELEASE_INSTALLER_TOO_LARGE", "R2 中的安装包超过安全大小限制。", 409);
  }
  const sha512 = String(body.sha512 || "").trim();
  const signature = String(body.signature || "").trim();
  if (!/^[A-Za-z0-9+/=]{80,128}$/.test(sha512) || !/^[A-Za-z0-9_-]{40,512}$/.test(signature)) {
    throw new ApiError("RELEASE_SIGNATURE_INVALID", "更新哈希或签名格式无效。", 400);
  }
  const requestedPublishedAt = new Date(body.publishedAt || 0);
  const publishedAt = Number.isNaN(requestedPublishedAt.getTime()) ? nowIso() : requestedPublishedAt.toISOString();
  if (Math.abs(Date.now() - new Date(publishedAt).getTime()) > 24 * 60 * 60 * 1000) {
    throw new ApiError("RELEASE_TIME_INVALID", "版本发布时间无效。", 400);
  }
  if (Number(body.fileSize || 0) !== Number(installerObject.size || 0)) {
    throw new ApiError("RELEASE_SIZE_MISMATCH", "安装包大小与发布清单不一致。", 409);
  }
  const installerName = decodeURIComponent(String(installerKey).split("/").pop() || "");
  if (installerName !== `BusinessManager-Setup-${version}.exe`) {
    throw new ApiError("RELEASE_INSTALLER_NAME_MISMATCH", "安装包文件名与发布版本不一致。", 409);
  }
  const manifestName = decodeURIComponent(String(manifestKey).split("/").pop() || "");
  if (manifestName !== "latest.yml") {
    throw new ApiError("RELEASE_MANIFEST_NAME_INVALID", "发布清单文件名必须是 latest.yml。", 409);
  }
  const manifestObjectBody = await env.RELEASES.get(manifestKey);
  if (!manifestObjectBody) throw new ApiError("RELEASE_FILES_MISSING", "R2 中读取不到 latest.yml。", 409);
  let manifestText;
  try { manifestText = await manifestObjectBody.text(); } catch (_error) {
    throw new ApiError("RELEASE_MANIFEST_READ_FAILED", "无法读取 R2 中的 latest.yml。", 409);
  }
  try {
    assertUpdateManifest(manifestText, {
      version,
      installerName,
      sha512,
      fileSize: Number(body.fileSize || 0)
    });
  } catch (error) {
    throw new ApiError("RELEASE_MANIFEST_MISMATCH", error?.message || "R2 清单与发布请求不一致。", 409);
  }
  const releaseId = crypto.randomUUID();
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare(`INSERT INTO release
        (id, version, channel, platform, arch, notes, minimum_supported_version, mandatory,
         manifest_key, installer_key, sha512, signature, file_size, published_at, version_valid, version_precedence, data_contract_json, legacy_signature)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM release WHERE channel = ? AND platform = ? AND arch = ?
           AND version_valid = 1 AND version_precedence >= ?
         )`)
        .bind(releaseId, version, channel, platform, arch, String(body.notes || "").slice(0, 20000),
          String(body.minimumSupportedVersion || "").slice(0, 40), body.mandatory ? 1 : 0,
          manifestKey, installerKey, sha512, signature,
          Math.max(0, Number(body.fileSize || 0)), publishedAt, versionPrecedence, dataContract?JSON.stringify(dataContract):null,legacySignature,
          channel, platform, arch, versionPrecedence),
      sellerAuditStatement(env, request, { email: "github-actions" }, "release-published", {
        reason: String(body.reason || "GitHub Actions release").slice(0, 500),
        targetType: "release",
        targetId: releaseId,
        detail: { version, channel, platform, arch, manifestKey, installerKey },
        conditionSql: "EXISTS (SELECT 1 FROM release WHERE id = ?)",
        conditionBinds: [releaseId]
      })
    ]);
  } catch (error) {
    if (/UNIQUE|release\.version/i.test(String(error?.message || error))) {
      throw new ApiError("RELEASE_ALREADY_PUBLISHED", "该版本和通道已经发布，发布记录不可覆盖。", 409);
    }
    throw error;
  }
  if (Number(results[0].meta?.changes || 0) !== 1) {
    throw new ApiError("RELEASE_VERSION_NOT_INCREASING", "发布版本必须高于当前通道的最高版本。", 409);
  }
  return json({ ok: true, version, channel, platform, arch, publishedAt }, 201);
}

export async function handleReleases(request, env, pathname) {
  if (["GET", "HEAD"].includes(request.method) && pathname === "/v1/releases/latest") {
    const response = await latest(request, env);
    return request.method === "HEAD" ? new Response(null, response) : response;
  }
  if (request.method === "POST" && pathname === "/v1/releases/publish") return publish(request, env);
  const feed = routeMatch(pathname, "/v1/releases/feed/:channel/:name");
  if (["GET", "HEAD"].includes(request.method) && feed && ["stable", "internal"].includes(feed.channel)) return genericFeedFile(request, env, feed.channel, feed.name);
  const prefix = "/v1/releases/files/";
  if (["GET", "HEAD"].includes(request.method) && pathname.startsWith(prefix)) return releaseFile(request, env, pathname.slice(prefix.length));
  return null;
}
