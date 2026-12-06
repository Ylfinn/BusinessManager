const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const PRINT_CSP = "default-src 'none'; script-src 'none'; connect-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
function protectedPrintHtml(html) {
  const css = fs.readFileSync(path.join(__dirname, "..", "renderer", "print.css"), "utf8");
  // The policy precedes untrusted markup. Resource requests are independently
  // denied by the isolated print session, including local file requests.
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}"><style>${css}</style>${html}`;
}
function restrictPrintWindow(win, filePath, { pdf = false } = {}) {
  const allowedFile = pathToFileURL(filePath).href;
  const internalPdfUrl=(url)=>pdf && (url===allowedFile || /^(?:chrome-extension:|chrome:|blob:|data:|about:blank)/.test(url));
  const session = win.webContents.session;
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.webRequest.onBeforeRequest((details, callback) => {
    const image = details.resourceType === "image" && /^data:image\/(?:png|jpeg|gif|webp|bmp|svg\+xml)[;,]/i.test(details.url);
    const font = details.resourceType === "font" && /^data:(?:font\/|application\/(?:font-|x-font-))/i.test(details.url);
    const internalPdf = internalPdfUrl(details.url);
    callback({ cancel: !((details.url === allowedFile && details.resourceType === "mainFrame") || image || font || internalPdf) });
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event,url) => {if(!internalPdfUrl(url || event.url || ""))event.preventDefault();});
  win.webContents.on("will-redirect", (event,url) => {if(!internalPdfUrl(url || event.url || ""))event.preventDefault();});
  win.webContents.on("will-frame-navigate", (event) => {if(!internalPdfUrl(event.url || ""))event.preventDefault();});
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
}
module.exports = { protectedPrintHtml, restrictPrintWindow };
