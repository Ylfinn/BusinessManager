const rateLimiters = new Map();

const RATE_LIMITS = {
  'db:export-report-workbook': { maxRequests: 5, windowMs: 60000 },
  'db:export-report-workbook-from-database': { maxRequests: 5, windowMs: 60000 },
  'db:export-today-report': { maxRequests: 5, windowMs: 60000 },
  'db:export-finance-report': { maxRequests: 5, windowMs: 60000 },
  'print:render-preview': { maxRequests: 20, windowMs: 60000 },
  'app:export-data': { maxRequests: 10, windowMs: 60000 },
  'app:preview-import': { maxRequests: 6, windowMs: 60000 },
  'app:select-import-preview': { maxRequests: 6, windowMs: 60000 },
  'app:commit-import': { maxRequests: 3, windowMs: 10 * 60000 },
  'app:create-isolated-import': { maxRequests: 3, windowMs: 10 * 60000 },
  'app:reset-state': { maxRequests: 2, windowMs: 60 * 60000 },
  'app:save-state': { maxRequests: 20, windowMs: 60000 },
  'ai:query': { maxRequests: 20, windowMs: 60000 },
  'ai:restock': { maxRequests: 10, windowMs: 60000 },
  'db:mutate': { maxRequests: 100, windowMs: 60000 },
  'auth:admin-recovery-challenge': { maxRequests: 20, windowMs: 60000 },
  'auth:admin-recovery': { maxRequests: 10, windowMs: 60000 }
};

function getRateLimitKey(userId, windowId, action) {
  return JSON.stringify([String(userId), String(windowId), String(action)]);
}

function checkRateLimit(userId, action, windowId) {
  const config = Object.prototype.hasOwnProperty.call(RATE_LIMITS, action) ? RATE_LIMITS[action] : null;
  if (!config) {
    const error = new Error(`Rate limit action is not configured: ${action}`);
    error.code = 'RATE_LIMIT_ACTION_UNCONFIGURED';
    error.status = 500;
    throw error;
  }

  if (String(userId ?? "").trim() === "" || String(windowId ?? "").trim() === "") {
    const error = new Error("Rate limit context requires a user and window.");
    error.code = "RATE_LIMIT_CONTEXT_REQUIRED";
    error.status = 500;
    throw error;
  }

  const key = getRateLimitKey(userId, windowId, action);
  const now = Date.now();

  let limiter = rateLimiters.get(key);
  if (!limiter) {
    limiter = { requests: [], windowMs: config.windowMs, maxRequests: config.maxRequests };
    rateLimiters.set(key, limiter);
  }

  limiter.requests = limiter.requests.filter(timestamp => now - timestamp < limiter.windowMs);

  if (limiter.requests.length >= limiter.maxRequests) {
    const error = new Error('Rate limit exceeded. Please try again later.');
    error.code = 'RATE_LIMIT_EXCEEDED';
    error.status = 429;
    throw error;
  }

  limiter.requests.push(now);
  return true;
}

let cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, limiter] of rateLimiters.entries()) {
    limiter.requests = limiter.requests.filter(timestamp => now - timestamp < limiter.windowMs);
    if (limiter.requests.length === 0) {
      rateLimiters.delete(key);
    }
  }
}, 60000);
cleanupTimer.unref?.();

function disposeRateLimiter() {
  rateLimiters.clear();
  if (!cleanupTimer) return false;
  clearInterval(cleanupTimer);
  cleanupTimer = null;
  return true;
}

function resetRateLimitsForTests() {
  rateLimiters.clear();
}

module.exports = {
  checkRateLimit,
  disposeRateLimiter,
  RATE_LIMITS,
  resetRateLimitsForTests
};
