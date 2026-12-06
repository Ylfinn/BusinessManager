export function csvCell(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  let text = String(value ?? "");
  // Text remains text even after a spreadsheet trims leading control characters.
  if (/^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(text) || /^[\p{Cc}\p{Cf}]/u.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""').replace(/[\r\n]+/g, " ")}"`;
}
