const assert = require("assert");
const fs = require("fs");
const path = require("path");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "app.js"), "utf8");
const guide = source.slice(source.indexOf("function usageGuideMenuSections"));
for (const needle of ["24 小时", "卡密有效期", "离线可用", "一次性临时密码", "云备份默认按客户账号分组"]) {
  assert(guide.includes(needle), `Usage guide is missing ${needle}.`);
}
assert(!guide.includes("云备份按设备独立保存，不会自动合并"), "Usage guide must not retain the obsolete backup-device wording.");
console.log("TUTORIAL_CONTENT_TEST_PASS");
