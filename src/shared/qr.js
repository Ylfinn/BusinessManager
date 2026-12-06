const path = require("path");

const qrcode = require(path.join(__dirname, "..", "..", "vendor", "qr-runtime", "node_modules", "qrcode"));
const svgRenderer = require(path.join(__dirname, "..", "..", "vendor", "qr-runtime", "node_modules", "qrcode", "lib", "renderer", "svg"));

function qrSvg(value, options = {}) {
  const margin = Math.max(2, Math.trunc(Number(options.border ?? 6)) || 6);
  const scale = Math.max(4, Math.trunc(Number(options.scale ?? 12)) || 12);
  const qr = qrcode.create(String(value), { errorCorrectionLevel: options.errorCorrectionLevel || "M" });
  const width = (qr.modules.size + margin * 2) * scale;
  const svg = svgRenderer.render(qr, {
    margin,
    width,
    color: {
      dark: "#000000",
      light: "#ffffff"
    }
  });
  return svg
    .replace("<svg ", '<svg role="img" aria-label="Mobile order QR code" ')
    .replace(/\n$/, "");
}

module.exports = { qrSvg };
