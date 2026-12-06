import { ApiError, nowIso, sha256, base64UrlEncode } from "./core.js";

const CLAIM_MS = 5 * 60 * 1000;
export const backupClaimUntil = () => new Date(Date.now() + CLAIM_MS).toISOString();

// The marker body is unique, not empty: R2 ETags identify content, so changing
// only metadata would reuse the ETag and allow an earlier write to succeed.
export async function writeClaimedBackupObject(env, key, bytes, claim, active, options = {}) {
  const { retired, ...objectOptions } = options;
  const digest = options.customMetadata?.sha256 || base64UrlEncode(await sha256(bytes));
  const head = await env.BACKUPS.head(key);
  if (head && !head.customMetadata?.uploadClaim) {
    let storedDigest = head.customMetadata?.sha256;
    if (!storedDigest && key.endsWith("/manifest.json") && Number(head.size) <= 2 * 1024 * 1024) {
      const existing = await env.BACKUPS.get(key);
      storedDigest = existing ? base64UrlEncode(await sha256(await existing.arrayBuffer())) : "";
    }
    if (storedDigest !== digest || Number(head.size) !== bytes.byteLength) {
      throw new ApiError("BACKUP_CHUNK_CONFLICT", "已存储内容与本次提交不一致，请新建上传会话。", 409);
    }
    return;
  }
  const marker = await env.BACKUPS.put(key, new TextEncoder().encode(claim), {
    onlyIf: head ? { etagMatches:head.etag } : { etagDoesNotMatch:"*" }, customMetadata:{ uploadClaim:claim }
  });
  if (!marker || !await active()) {
    if (marker && retired && await retired()) await env.BACKUPS.delete(key);
    throw new ApiError("BACKUP_UPLOAD_EXPIRED", "上传处理状态已变化，请用相同内容重试。", 409);
  }
  const stored = await env.BACKUPS.put(key, bytes, { ...objectOptions, onlyIf:{ etagMatches:marker.etag },
    customMetadata:{ ...options.customMetadata, sha256:digest } });
  if (!stored) throw new ApiError("BACKUP_UPLOAD_EXPIRED", "上传处理状态已变化，请用相同内容重试。", 409);
}

export async function recoverBackupUploadClaims(env, upload) {
  const now = nowIso();
  const expired = (await env.DB.prepare(`SELECT * FROM backup_upload_chunk WHERE upload_id=? AND status='writing'
    AND (claim_until IS NULL OR claim_until<=?) LIMIT 50`).bind(upload.id,now).all()).results || [];
  for (const chunk of expired) {
    const claim = crypto.randomUUID();
    const acquired = await env.DB.prepare(`UPDATE backup_upload_chunk SET claim_id=?,claim_until=?
      WHERE upload_id=? AND chunk_index=? AND status='writing' AND claim_id=? AND (claim_until IS NULL OR claim_until<=?)`)
      .bind(claim,backupClaimUntil(),upload.id,chunk.chunk_index,chunk.claim_id,now).run();
    if (Number(acquired.meta?.changes || 0) !== 1) continue;
    const key = `${upload.object_prefix}/chunks/${String(chunk.chunk_index).padStart(6,"0")}.bin`;
    const head = await env.BACKUPS.head(key);
    const complete = head && !head.customMetadata?.uploadClaim && head.customMetadata?.sha256 === chunk.digest
      && Number(head.size) === Number(chunk.byte_size);
    // Removing a claim marker fences an already-started conditional payload
    // write. A late marker creation cannot write bytes after its D1 claim is lost.
    if (head?.customMetadata?.uploadClaim) await env.BACKUPS.delete(key);
    await env.DB.batch([
      env.DB.prepare("UPDATE backup_upload_chunk SET status=?,claim_id=NULL,claim_until=NULL WHERE upload_id=? AND chunk_index=? AND claim_id=?")
        .bind(complete?"complete":"reserved",upload.id,chunk.chunk_index,claim),
      env.DB.prepare(`UPDATE backup_upload SET
        inflight_writes=(SELECT COUNT(*) FROM backup_upload_chunk WHERE upload_id=? AND status='writing'),
        uploaded_bytes=COALESCE((SELECT SUM(byte_size) FROM backup_upload_chunk WHERE upload_id=? AND status='complete'),0),
        uploaded_chunks=(SELECT COUNT(*) FROM backup_upload_chunk WHERE upload_id=? AND status='complete') WHERE id=? AND changes()=1`)
        .bind(upload.id,upload.id,upload.id,upload.id)
    ]);
  }
  const current = await env.DB.prepare("SELECT * FROM backup_upload WHERE id=?").bind(upload.id).first();
  if (current?.completion_claim && current.status !== "complete"
    && (!current.completion_claim_until || current.completion_claim_until <= now)) {
    const claim = crypto.randomUUID();
    const acquired = await env.DB.prepare(`UPDATE backup_upload SET completion_claim=?,completion_claim_until=? WHERE id=?
      AND completion_claim=? AND (completion_claim_until IS NULL OR completion_claim_until<=?) AND status<>'complete'`)
      .bind(claim,backupClaimUntil(),upload.id,current.completion_claim,now).run();
    if (Number(acquired.meta?.changes || 0) === 1) {
      const key = `${upload.object_prefix}/manifest.json`;
      const head = await env.BACKUPS.head(key);
      if (head?.customMetadata?.uploadClaim) await env.BACKUPS.delete(key);
      await env.DB.prepare("UPDATE backup_upload SET completion_claim=NULL,completion_claim_until=NULL WHERE id=? AND completion_claim=?")
        .bind(upload.id,claim).run();
    }
  }
  return env.DB.prepare("SELECT * FROM backup_upload WHERE id=?").bind(upload.id).first();
}
