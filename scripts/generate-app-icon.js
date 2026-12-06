const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");

function requirePlaywright() {
  try {
    return require("playwright");
  } catch (_error) {
    return require(path.join(root, "vendor", "test-runner", "node_modules", "playwright"));
  }
}

function browserExecutable() {
  const candidates = [
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe")
  ];
  const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!executable) throw new Error("生成应用图标需要本机 Chrome 或 Edge。");
  return executable;
}

(async () => {
  const source = path.join(root, "cloud", "site", "public", "favicon.svg");
  const output = path.join(root, "assets", "app-icon.png");
  const svg = fs.readFileSync(source, "utf8");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const { chromium } = requirePlaywright();
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable() });
  try {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
    await page.setContent(`<style>html,body{margin:0;width:512px;height:512px;background:transparent}svg{display:block;width:512px;height:512px}</style>${svg}`);
    await page.screenshot({ path: output, omitBackground: true });
  } finally {
    await browser.close();
  }
  console.log(output);
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
