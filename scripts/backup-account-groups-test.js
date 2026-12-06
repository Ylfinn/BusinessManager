const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const worker = fs.readFileSync(path.join(root, "cloud", "worker", "src", "backups.js"), "utf8");
const admin = fs.readFileSync(path.join(root, "cloud", "admin", "app.js"), "utf8");
assert(worker.includes('groupBy === "account"') && worker.includes("GROUP BY b.account_id, a.username"), "Backup API must support account grouping.");
assert(worker.includes("/v1/seller/accounts/:accountId/backups"), "Backup API must expose account detail route.");
assert(admin.includes("data-backup-account") && admin.includes("backup-account-groups"), "Seller UI must render expandable customer groups.");
console.log("BACKUP_ACCOUNT_GROUPS_TEST_PASS");
