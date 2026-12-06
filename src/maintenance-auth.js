"use strict";
const fs = require("node:fs"), crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { verifyPasswordAsync, hashPassword } = require("./shared/mobile-order");
const dummy = hashPassword("maintenance-invalid-login");
function failure(message, code = "MAINTENANCE_AUTH_REQUIRED") { return Object.assign(new Error(message), { code, status: 403 }); }
function identity(file, username) {
  require('./shared/maintenance-journal').safePath(file);
  const wal = fs.existsSync(file + "-wal") && fs.statSync(file + "-wal").size > 0;
  const db = new DatabaseSync(wal ? file : require("node:url").pathToFileURL(file).href + "?immutable=1", { readOnly: true });
  try {
    const row = db.prepare("SELECT * FROM app_user WHERE username=?").get(username);
    if (!row) return null;
    const payload = JSON.parse(row.payload_json || "{}");
    const admin = Number(db.prepare("SELECT value FROM app_meta WHERE key='system_admin_role_id'").get()?.value);
    const disabled = payload.disabled === true || ["0", "off", "disabled", "inactive", "停用", "禁用", "停用中"].includes(String(row.status || payload.status || "").trim().toLowerCase());
    return { id: row.id, username: row.username, password: payload.password, admin: admin > 0 && row.role_id === admin && !disabled,
      generation: db.prepare("SELECT value FROM app_meta WHERE key='ledger_generation'").get()?.value || "",
      revision: db.prepare("SELECT revision FROM dashboard_revision WHERE id=1").get()?.revision || 0,
      fingerprint: crypto.createHash("sha256").update(JSON.stringify([row.id,row.username,row.role_id,admin,row.status,payload.password,payload.disabled])).digest("hex") };
  } finally { db.close(); }
}
function createMaintenanceAuth({ databasePath, clock = () => Date.now() }) {
  let session = null, epoch = 0, failures = 0, blockedUntil = 0;
  const current = username => { try { return identity(databasePath(), username); } catch { throw failure("无法读取管理员身份，只能进行诊断或受控恢复。"); } };
  function assert() {
    if (!session || clock() - session.lastSeen > 30 * 60 * 1000 || clock() - session.started > 8 * 60 * 60 * 1000) throw failure("请先登录管理员账号，再确认历史数据。");
    const user = current(session.username);
    if (!user?.admin || user.fingerprint !== session.fingerprint || user.generation !== session.generation) { session = null; throw failure("管理员身份或账本已改变，请重新登录。"); }
    session.lastSeen = clock(); return user;
  }
  return {
    async login({ username, password } = {}) {
      const requestEpoch = ++epoch;
      if (clock() < blockedUntil) throw failure("登录尝试过多，请稍后重试。");
      const user = current(String(username || "").trim());
      const valid = await verifyPasswordAsync(String(password || ""), user?.password || dummy);
      if (requestEpoch !== epoch) throw failure("登录请求已经失效。");
      if (!valid || !user?.admin) { if (++failures >= 5) { failures = 0; blockedUntil = clock() + 5 * 60 * 1000; } throw failure("账号密码错误或不具备管理员权限。"); }
      const fresh = current(user.username);
      if (!fresh?.admin || fresh.fingerprint !== user.fingerprint || fresh.generation !== user.generation) throw failure("登录期间身份或账本已变化。");
      failures = 0; session = { id:crypto.randomUUID(),username:user.username,fingerprint:user.fingerprint,generation:user.generation,started:clock(),lastSeen:clock() }; return { authenticated:true,username:user.username };
    },
    logout() { epoch++; session = null; },
    status() { try { const user=assert();return {authenticated:true,username:user.username}; } catch { return {authenticated:false}; } },
    assert,
    capture() {
      const user=assert(),captured=session;
      return { user, sessionId:captured.id, assert() { if (session!==captured) throw failure("操作期间登录已失效。"); const fresh=assert();if(fresh.revision!==user.revision)throw failure("账本已变化，请刷新维护核对项目。","REVISION_CONFLICT");return fresh; } };
    }
  };
}
module.exports = { createMaintenanceAuth };
