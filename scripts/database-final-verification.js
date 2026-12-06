const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const cwd = path.resolve(__dirname, "..");
const distDir = path.join(cwd, "dist");
const reportPath = path.join(distDir, "database-final-verification-report.json");
const cmd = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "sh";
const includePortable = process.argv.includes("--include-portable") || process.env.BUSINESS_MANAGER_VERIFY_PORTABLE === "1";

function npmStep(name, script, timeoutMs) {
  const npmCli = process.env.npm_execpath || (process.platform === "win32" && process.env.APPDATA
    ? path.join(process.env.APPDATA, "npm", "node_modules", "npm", "bin", "npm-cli.js")
    : "");
  if (npmCli && fs.existsSync(npmCli)) {
    return {
      name,
      command: process.execPath,
      args: [npmCli, "run", script],
      timeoutMs
    };
  }
  return {
    name,
    command: cmd,
    args: process.platform === "win32"
      ? ["/d", "/s", "/c", `npm.cmd run ${script}`]
      : ["-lc", `npm run ${script}`],
    timeoutMs
  };
}

const steps = [
  {
    name: "all-regression-tests",
    command: process.execPath,
    args: ["scripts/run-all-tests.js"],
    // The complete regression now includes hundreds of isolated suites. This
    // outer watchdog is separate from every application performance threshold.
    timeoutMs: 3 * 60 * 60 * 1000
  },
  npmStep("vendor-audit", "audit:vendor", 3 * 60 * 1000),
  npmStep("native-sqlite-audit", "audit:native-sqlite", 3 * 60 * 1000),
  npmStep("mobile-security-audit", "audit:mobile-security", 3 * 60 * 1000),
  npmStep("ai-runtime-audit", "audit:ai-runtime", 3 * 60 * 1000)
];

if (includePortable) steps.push(
  {
    name: "portable-package-verify",
    command: process.execPath,
    args: ["scripts/package-portable.js", "--verify"],
    timeoutMs: 2 * 60 * 1000
  },
  {
    name: "portable-gui-smoke",
    command: process.execPath,
    args: ["scripts/portable-gui-smoke-test.js"],
    timeoutMs: 2 * 60 * 1000
  }
);

function runStep(step) {
  const startedAt = new Date();
  const result = spawnSync(step.command, step.args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: step.timeoutMs
  });
  const finishedAt = new Date();
  const elapsedMs = finishedAt.getTime() - startedAt.getTime();
  return {
    name: step.name,
    command: [step.command, ...step.args].join(" "),
    ok: result.status === 0,
    status: result.status,
    signal: result.signal || "",
    error: result.error?.message || "",
    elapsedMs,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    stdoutTail: String(result.stdout || "").split(/\r?\n/).slice(-40).join("\n").trim(),
    stderrTail: String(result.stderr || "").split(/\r?\n/).slice(-40).join("\n").trim()
  };
}

function writeReport(report) {
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

const startedAt = new Date();
const results = [];
for (const step of steps) {
  console.log(`[database-final] ${step.name}`);
  let result = runStep(step);
  if (!result.ok && /audit/i.test(step.name)) {
    console.warn(`[database-final] ${step.name} failed once; retrying to rule out transient npm audit endpoint errors`);
    result = runStep(step);
  }
  results.push(result);
  writeReport({
    ok: results.every((item) => item.ok),
    complete: results.length === steps.length,
    startedAt: startedAt.toISOString(),
    updatedAt: new Date().toISOString(),
    reportPath,
    includePortable,
    results
  });
  if (!result.ok) {
    console.error(`[database-final] ${step.name} failed; report written to ${reportPath}`);
    process.exit(1);
  }
}

const report = {
  ok: true,
  complete: true,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  reportPath,
  includePortable,
  results
};
writeReport(report);
console.log(JSON.stringify({ ok: true, reportPath }, null, 2));
console.log("DATABASE_FINAL_VERIFICATION_PASS");
