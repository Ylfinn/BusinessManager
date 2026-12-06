// Legacy cloud timestamps without an offset were SQLite UTC values.
function utcTimestamp(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return value.getTime();
  let source = String(value ?? "").trim();
  if (!source) return NaN;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(source)) source = source.replace(" ", "T") + "Z";
  return Date.parse(source);
}

function utcIso(value) {
  const timestamp = utcTimestamp(value);
  if (!Number.isFinite(timestamp)) throw new Error("无效的 UTC 时间。");
  return new Date(timestamp).toISOString();
}

if (typeof module !== "undefined" && module.exports) module.exports = { utcTimestamp, utcIso };
else globalThis.BusinessUtcTime = { utcTimestamp, utcIso };
