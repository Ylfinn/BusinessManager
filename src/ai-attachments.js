const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { parseDocumentFileIsolated } = require("./ai-document-runner");

const MAX_FILES = 5;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_CHARS = 24000;
const EXTENSIONS = ["xlsx", "xls", "csv", "tsv", "txt", "png", "jpg", "jpeg", "webp", "pdf"];
const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", pdf: "application/pdf" };

function attachmentError(message) {
  return Object.assign(new Error(message), { code: "AI_ATTACHMENT_INVALID", status: 400 });
}

// The renderer only receives opaque IDs. File paths originate in the native
// picker and immutable staged copies live outside all business backups.
function createAttachmentStore() {
  const entries = new Map();
  const operations = new Set();
  let directory;
  function dispose(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    try { fs.unlinkSync(entry.filePath); } catch (_) {}
  }
  function cleanup() {
    for (const [id, entry] of entries) if (entry.expiresAt < Date.now()) dispose(id);
  }
  function get(id, owner) {
    cleanup();
    const entry = entries.get(String(id || ""));
    if (!entry || entry.owner !== owner) throw attachmentError("附件已过期或不属于当前账号，请重新选择文件。");
    entry.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    return entry;
  }
  function list(ids, owner) {
    if (!Array.isArray(ids) || ids.length > MAX_FILES || new Set(ids).size !== ids.length) throw attachmentError("每条消息最多选择 5 个不同附件。");
    const rows = ids.map((id) => get(id, owner));
    if (rows.reduce((sum, row) => sum + row.bytes, 0) > MAX_TOTAL_BYTES) throw attachmentError("附件合计不能超过 50MB。");
    return rows;
  }
  function publicEntry(entry, preview = false) {
    return { id: entry.id, name: entry.name, bytes: entry.bytes, status: entry.needsVision ? "needs-vision" : "ready",
      characters: entry.text.length, truncated: entry.truncated, range: entry.range,
      ...(preview ? { text: entry.text } : {}) };
  }
  async function add(filePaths, owner, existingIds = []) {
    const existing = list(existingIds, owner);
    if (!Array.isArray(filePaths) || filePaths.length + existing.length > MAX_FILES) throw attachmentError("每条消息最多选择 5 个附件。");
    cleanup();
    if ([...entries.values()].filter((entry) => entry.owner === owner).length + filePaths.length > 30) throw attachmentError("未发送附件过多，请移除旧草稿附件后重试。");
    let total = existing.reduce((sum, entry) => sum + entry.bytes, 0);
    const created = [];
    const operation = { owner, cancelled: false }; operations.add(operation);
    try {
      for (const filePath of filePaths) {
        if (operation.cancelled) throw attachmentError("账号或账本已变化，请重新选择附件。");
        const extension = path.extname(filePath).slice(1).toLowerCase();
        const stat = fs.statSync(filePath);
        if (!EXTENSIONS.includes(extension) || !stat.isFile()) throw attachmentError("请选择支持的文本、表格、图片或 PDF 文件。");
        if (stat.size > MAX_FILE_BYTES || (total += stat.size) > MAX_TOTAL_BYTES) throw attachmentError("单个附件不能超过 25MB，合计不能超过 50MB。");
        directory ||= fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-ai-attachments-"));
        const id = crypto.randomUUID();
        const stagedPath = path.join(directory, `${id}.${extension}`);
        const entry = { id, owner, name: path.basename(filePath), bytes: stat.size, filePath: stagedPath,
          mimeType: MIME[extension] || "text/plain", text: "", expiresAt: Date.now() + 86400000 };
        entries.set(id, entry);
        created.push(entry);
        await fs.promises.copyFile(filePath, stagedPath, fs.constants.COPYFILE_EXCL);
        if ((await fs.promises.stat(stagedPath)).size !== stat.size) throw attachmentError("文件在读取时发生变化，请重新选择。");
        const parsed = await parseDocumentFileIsolated(stagedPath, { mode: "chat-attachment" });
        if (operation.cancelled) throw attachmentError("账号或账本已变化，请重新选择附件。");
        Object.assign(entry, parsed);
      }
      return created.map((entry) => publicEntry(entry));
    } catch (error) {
      created.forEach((entry) => { dispose(entry.id); try { fs.unlinkSync(entry.filePath); } catch (_) {} });
      throw error;
    } finally {
      operations.delete(operation);
    }
  }
  function clearOwner(ownerPrefix) {
    const matches = (owner) => !ownerPrefix || owner === ownerPrefix || (ownerPrefix.endsWith(":") && owner.startsWith(ownerPrefix));
    for (const operation of operations) if (matches(operation.owner)) operation.cancelled = true;
    for (const [id, entry] of entries) if (matches(entry.owner)) dispose(id);
  }
  function close() {
    clearOwner("");
    if (directory) { try { fs.rmdirSync(directory); } catch (_) {} }
    directory = undefined;
  }
  return { add, get, list, publicEntry, remove: (id, owner) => { get(id, owner); dispose(id); }, cleanup, clearOwner, close };
}

// Called only inside the bounded document utility process.
async function parseAttachmentText(filePath) {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  const size = fs.statSync(filePath).size;
  if (size > MAX_FILE_BYTES) throw attachmentError("附件超过 25MB。");
  let text = "", truncated = false, range = "全文";
  if (["png", "jpg", "jpeg", "webp"].includes(extension)) return { text, needsVision: true, truncated: false, range: "图片，发送时使用视觉线路" };
  if (extension === "pdf") {
    const { PDFParse } = require("../vendor/ai-runtime/node_modules/pdf-parse");
    const parser = new PDFParse({ data: fs.readFileSync(filePath) });
    try {
      const result = await parser.getText({ first: 40 });
      text = String(result.text || "");
      truncated = Number(result.total) > 40;
      range = truncated ? "前 40 页" : "全部可读页面";
    } finally { await parser.destroy(); }
    if (!text.trim()) return { text: "", needsVision: true, truncated: false, range: "扫描 PDF，发送时使用视觉线路" };
  } else if (["xlsx", "xls"].includes(extension)) {
    const XLSX = require("../vendor/ai-runtime/node_modules/@e965/xlsx");
    const workbook = XLSX.readFile(filePath, { sheetRows: 1001, cellFormula: false, cellHTML: false, cellStyles: false });
    const names = workbook.SheetNames.slice(0, 8);
    text = names.map((name) => {
      const sheet = workbook.Sheets[name];
      const fullRange = sheet["!fullref"] || sheet["!ref"];
      if (fullRange && XLSX.utils.decode_range(fullRange).e.r >= 1001) truncated = true;
      const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
      if (rows.some((row) => row.length > 40)) truncated = true;
      return `工作表：${name}\n${rows.map((row) => row.slice(0, 40).join("\t")).join("\n")}`;
    }).join("\n\n");
    truncated ||= workbook.SheetNames.length > 8;
    range = `前 ${names.length} 张工作表，每张最多 1001 行、40 列`;
  } else {
    // Limit input before decoding; avoid loading large text files into memory.
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const content = buffer.subarray(0, read);
      text = content[0] === 0xff && content[1] === 0xfe ? content.subarray(2).toString("utf16le") : content.toString("utf8").replace(/^\uFEFF/, "");
      truncated = read < size;
    } finally { fs.closeSync(fd); }
  }
  truncated ||= text.length > MAX_TEXT_CHARS;
  return { text: text.slice(0, MAX_TEXT_CHARS), needsVision: false, truncated,
    range: `${range}${truncated ? `；最多前 ${MAX_TEXT_CHARS.toLocaleString("en-US")} 个字符` : ""}` };
}

module.exports = { createAttachmentStore, parseAttachmentText, MAX_FILES, MAX_TEXT_CHARS, EXTENSIONS };
