const crypto = require("node:crypto");

const LEVELS = Object.freeze({ none: 0, summary: 1, masked: 2, detail: 3 });
const policy = (value) => Object.hasOwn(LEVELS, value) ? value : "summary";
function permissionPreview({ requested = "summary", role = "summary", provider = "summary", admin = false, confirmDetail = false } = {}) {
  requested = policy(requested);
  const roleLimit = admin ? "detail" : policy(role);
  const providerLimit = policy(provider);
  const temporaryDetail = admin && confirmDetail && requested === "detail";
  const effective = [requested, roleLimit, temporaryDetail ? "detail" : providerLimit].sort((a, b) => LEVELS[a] - LEVELS[b])[0];
  const reasons = [];
  if (LEVELS[roleLimit] < LEVELS[requested]) reasons.push("当前角色只允许" + roleLimit);
  if (!temporaryDetail && LEVELS[providerLimit] < LEVELS[requested]) reasons.push("所选供应商仅允许" + providerLimit);
  return { requested, roleLimit, providerLimit, effective, temporaryDetail, canAuthorizeDetail: admin && requested === "detail", reasons };
}

function requestFingerprint(payload = {}) {
  return crypto.createHash("sha256").update(JSON.stringify({
    requestId: String(payload.requestId || ""), modelUniqueId: String(payload.modelUniqueId || ""),
    conversationId: String(payload.conversationId || ""), message: String(payload.message || ""),
    sourceUserMessageId: String(payload.sourceUserMessageId || ""), businessScope: payload.businessScope || null,
    requestedDataPolicy: policy(payload.requestedDataPolicy), useBusinessContext: payload.useBusinessContext !== false
  })).digest("hex");
}

function createDataGrantStore({ now = Date.now, ttlMs = 120000 } = {}) {
  const grants = new Map();
  const error = () => Object.assign(new Error("本次明细授权已失效，请重新确认供应商和数据权限。"), { code: "AI_DATA_GRANT_EXPIRED", status: 403 });
  const identity = (subject) => JSON.stringify(subject);
  return {
    issue(subject) {
      for (const [token, grant] of grants) if (grant.expiresAt <= now()) grants.delete(token);
      if (grants.size >= 1000) throw error();
      const token = crypto.randomBytes(32).toString("base64url");
      const expiresAt = now() + ttlMs;
      grants.set(token, { identity: identity(subject), expiresAt });
      return { token, expiresAt };
    },
    consume(token, subject) {
      const grant = grants.get(token);
      grants.delete(token);
      if (!grant || grant.expiresAt <= now() || grant.identity !== identity(subject)) throw error();
      return Object.freeze({ ...subject, expiresAt: grant.expiresAt });
    },
    clear() { grants.clear(); }
  };
}

module.exports = { LEVELS, permissionPreview, requestFingerprint, createDataGrantStore };
