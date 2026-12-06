const runtime = require("../cloud/worker/node_modules/miniflare");
const fs = require("node:fs");
const path = require("node:path");

// Miniflare 5 retains an explicit converter for its v4 test configuration.
// Keep isolation/storage settings intact through that supported adapter.
const convert = (options) => {
  if (!runtime.convertV4MiniflareOptions) return options;
  let prepared = { ...options };
  if (options.modulesRules) {
    if (options.modules !== true || options.modulesRules.some((rule) => rule.type !== "ESModule")) throw new Error("Unsupported test module rule; preserve its semantics explicitly.");
    // V5 no longer walks a filesystem module graph via modulesRules. Bundle the
    // same ESM entry (as Wrangler does) instead of silently discarding imports.
    const esbuild = require("../cloud/worker/node_modules/esbuild");
    const file = options.scriptPath || path.join(process.cwd(), "test-worker.js");
    const built = esbuild.buildSync({ stdin: { contents: options.script ?? fs.readFileSync(file, "utf8"), resolveDir: path.dirname(file), sourcefile: path.basename(file) },
      bundle: true, format: "esm", platform: "neutral", conditions: ["workerd", "worker", "browser"], external: ["node:*", "cloudflare:*"], write: false, logLevel: "silent" });
    prepared.script = built.outputFiles[0].text;
    delete prepared.scriptPath;
    delete prepared.modulesRules;
  }
  return runtime.convertV4MiniflareOptions(prepared);
};
class Miniflare extends runtime.Miniflare {
  constructor(options) { super(convert(options)); }
  setOptions(options) { return super.setOptions(convert(options)); }
}

module.exports = { ...runtime, Miniflare };
