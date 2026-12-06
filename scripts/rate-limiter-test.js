const fs = require("fs");
const path = require("path");
const { checkRateLimit, disposeRateLimiter, RATE_LIMITS, resetRateLimitsForTests } = require("../src/security/rate-limiter");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

resetRateLimitsForTests();
checkRateLimit("user", "app:reset-state", "window-1");
checkRateLimit("user", "app:reset-state", "window-1");
let limited = false;
try { checkRateLimit("user", "app:reset-state", "window-1"); } catch (error) {
  limited = error?.code === "RATE_LIMIT_EXCEEDED" && error?.status === 429;
}
assert(limited, "Reset-state rate limit must reject the third request in its window.");
checkRateLimit("user", "app:reset-state", "window-2");

let missingContextRejected = false;
try { checkRateLimit("user", "app:reset-state"); } catch (error) {
  missingContextRejected = error?.code === "RATE_LIMIT_CONTEXT_REQUIRED";
}
assert(missingContextRejected, "Rate limiting must fail closed when the renderer window is missing.");

for (const action of ['missing:action', '__proto__', 'constructor', 'toString']) {
  let unknownRejected = false;
  try { checkRateLimit("user", action, "window-1"); } catch (error) {
    unknownRejected = error?.code === "RATE_LIMIT_ACTION_UNCONFIGURED";
  }
  assert(unknownRejected, `Unknown rate-limit actions must fail closed: ${action}`);
}
resetRateLimitsForTests();
const isolated = RATE_LIMITS['app:create-isolated-import'];
assert(isolated.maxRequests === 3 && isolated.windowMs === RATE_LIMITS['app:commit-import'].windowMs,
  'Isolated restore creation uses the existing import transaction budget');
for (let index = 0; index < 3; index++) checkRateLimit('user', 'app:create-isolated-import', 'window-1');
let isolatedLimited = false;
try { checkRateLimit('user', 'app:create-isolated-import', 'window-1'); }
catch (error) { isolatedLimited = error.code === 'RATE_LIMIT_EXCEEDED' && error.status === 429; }
assert(isolatedLimited, 'The fourth isolated restore request is limited');
checkRateLimit('user', 'app:create-isolated-import', 'window-2');
checkRateLimit('different-user', 'app:create-isolated-import', 'window-1');

const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
const actions = [...mainSource.matchAll(/checkRateLimit\([^\r\n]*?,\s*["']([^"']+)["']/g)].map((match) => match[1]);
const missing = [...new Set(actions)].filter((action) => !Object.prototype.hasOwnProperty.call(RATE_LIMITS, action));
assert(!missing.length, `Every checkRateLimit call must use a configured action. Missing: ${missing.join(", ")}`);
const windowScopedCalls = [...mainSource.matchAll(/checkRateLimit\([^\r\n]*?,\s*["'][^"']+["']\s*,\s*event\.sender\.id\s*\)/g)];
assert(windowScopedCalls.length === actions.length, "Every rate-limit call must include the trusted renderer window id.");
assert(disposeRateLimiter() === true, "Rate limiter cleanup timer should be disposable.");
assert(disposeRateLimiter() === false, "Rate limiter disposal should be idempotent.");
console.log("RATE_LIMITER_TEST_PASS");
