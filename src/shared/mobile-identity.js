const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MOBILE_CLIENT_VERSION = 4;
function identityError(code = "MOBILE_IDENTITY_MISMATCH", message = "收单公司或账本已变化，请重新扫描目标公司的二维码。") {
  return Object.assign(new Error(message), { code, status: 409 });
}
function assertMobileIdentity(actual = {}, expected = {}) {
  if (!actual.receiverId || !actual.ledgerIdentity) throw identityError("MOBILE_BINDING_REQUIRED", "请先确认收单公司并刷新移动页面。");
  if (!expected.receiverId || !expected.ledgerIdentity || actual.receiverId !== expected.receiverId || actual.ledgerIdentity !== expected.ledgerIdentity) throw identityError();
}
function receiverIdForInstallation(installationId) {
  if (!installationId) throw identityError("MOBILE_RECEIVER_UNAVAILABLE", "收单电脑身份尚未就绪。");
  return "receiver-" + crypto.createHash("sha256").update("business-manager-mobile-v1:" + installationId).digest("hex").slice(0, 32);
}
function localReceiverIdentity(securityRoot, installationId = "") {
  const filePath = path.join(securityRoot, "receiver-identity.json");
  let local;
  try { local = JSON.parse(fs.readFileSync(filePath, "utf8")); } catch (_) {}
  if (!local?.installationId || !local?.fallbackLedger) {
    local = { installationId: crypto.randomUUID(), fallbackLedger: crypto.randomUUID() };
    fs.mkdirSync(securityRoot, { recursive: true });
    const temp = filePath + "." + crypto.randomUUID() + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(local), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, filePath);
  }
  return { receiverId: receiverIdForInstallation(installationId || local.installationId), fallbackLedger: local.fallbackLedger };
}
function identityHeaders(identity = {}) {
  return { "X-Mobile-Receiver-Id": identity.receiverId || "", "X-Mobile-Ledger-Id": identity.ledgerIdentity || "", "X-Mobile-Client-Version": String(MOBILE_CLIENT_VERSION) };
}
module.exports = { MOBILE_CLIENT_VERSION, identityError, assertMobileIdentity, receiverIdForInstallation, localReceiverIdentity, identityHeaders };
