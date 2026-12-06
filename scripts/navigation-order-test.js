const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const appSource = fs.readFileSync(path.join(root, "src", "renderer", "app.js"), "utf8");
const moduleSource = fs.readFileSync(path.join(root, "src", "renderer", "module-config.js"), "utf8");
const orderMatch = appSource.match(/const DESKTOP_NAV_GROUP_ORDER = Object\.freeze\(\[([\s\S]*?)\]\);/);
assert(orderMatch, "Desktop navigation order must be declared in one authoritative constant.");
const order = [...orderMatch[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
assert.deepEqual(order, [
  "订单创建与收款", "欠款收款", "退货服务", "销售情况统计", "佣金和提成",
  "库存管理", "客户管理", "商品管理", "系统管理", "移动下单", "AI助手",
  "报表统计", "资金日记账", "云服务", "使用教程"
]);
const groups = [...moduleSource.matchAll(/group:\s*"([^"]+)"/g)].map((match) => match[1]);
for (const group of new Set(groups)) assert(order.includes(group), `Module group ${group} must have an explicit navigation position.`);
assert(appSource.includes("function renderNav()") && appSource.includes("groupedModules(allowed)"), "Navigation must render through the ordered grouping path.");
const tutorialNeedles = ["有效授权直接进入本地管理员登录", "数据库在线备份", "维护模式", "失败回滚", "日志位置"];
const guideSource = appSource.slice(appSource.indexOf("function usageGuideMenuSections"));
for (const needle of tutorialNeedles) assert(guideSource.includes(needle), `Usage guide is missing: ${needle}`);
console.log("NAVIGATION_ORDER_TEST_PASS");
