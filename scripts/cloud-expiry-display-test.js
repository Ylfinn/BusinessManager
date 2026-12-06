const assert = require("assert");
const fs = require("fs");
const path = require("path");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "app.js"), "utf8");
assert(source.includes("licenseExpiresAt") && source.includes("offlineUntil"), "Cloud expiry display must distinguish license and offline deadlines.");
assert(source.includes("performance.now()") && source.includes("data-cloud-countdown-until"), "Expiry countdown must use a monotonic clock and live DOM markers.");
assert(source.includes("showCloudPasswordChange"), "Temporary cloud credential login must enter a password-change gate.");
console.log("CLOUD_EXPIRY_DISPLAY_TEST_PASS");
