const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const excludedDirectories = new Set([".git", "node_modules", "dist"]);
const textExtensions = new Set([".js", ".json", ".sql", ".md", ".html", ".css", ".txt", ".sh", ".yml", ".yaml"]);
const forbiddenPatterns = [
  new RegExp(["master", "plus"].join("[ _-]*"), "i"),
  new RegExp(["mp", "backup"].join(""), "i"),
  /\bMP-/i
];
const violations = [];

function auditFile(filePath) {
  const relativePath = path.relative(root, filePath);
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(relativePath)) violations.push({ file: relativePath, location: "path", pattern: pattern.source });
  }
  if (!textExtensions.has(path.extname(filePath).toLowerCase()) && path.basename(filePath) !== "package.json") return;
  const source = fs.readFileSync(filePath, "utf8");
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(line)) violations.push({ file: relativePath, line: index + 1, pattern: pattern.source });
    }
  }
}

function visit(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && excludedDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) visit(fullPath);
    else auditFile(fullPath);
  }
}

visit(root);
if (violations.length) {
  console.error(JSON.stringify({ ok: false, violations }, null, 2));
  process.exit(1);
}
console.log("BRAND_NAMESPACE_AUDIT_PASS");
