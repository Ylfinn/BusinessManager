const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const worker = fs.readFileSync(path.join(root, "cloud", "worker", "src", "seller-console.js"), "utf8");
const auth = fs.readFileSync(path.join(root, "cloud", "worker", "src", "auth.js"), "utf8");
const admin = fs.readFileSync(path.join(root, "cloud", "admin", "app.js"), "utf8");
assert(worker.includes("/credentials/reset") && worker.includes("account-credentials-reset"), "Credential reset must be an audited seller endpoint.");
assert(worker.includes("temporaryPassword") && worker.includes("recoveryCode"), "Reset response must return one-time credentials.");
assert(!worker.includes("passwordHash: passwordHash") && !worker.includes("recoveryHash: recoveryHash"), "Credential hashes must not be returned to the seller UI.");
assert(worker.includes("must_change_password = 1") && worker.includes("credential_reset_expires_at"), "Temporary credentials must expire and require first-login password change.");
assert(admin.includes("只显示这一次") && admin.includes("credential-reset"), "Seller UI must warn that reset credentials are one-time.");
console.log("SELLER_CREDENTIAL_RESET_TEST_PASS");
