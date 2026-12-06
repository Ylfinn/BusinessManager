const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  MOBILE_TLS_VALID_DAYS,
  MOBILE_TLS_RENEW_BEFORE_DAYS,
  ensureMobileTlsCredentials,
  validateMobileTlsCredentials
} = require("../src/mobile-server");

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-mobile-tls-"));
  try {
    const legacy=require("./fixtures/legacy-mobile-tls.json");
    const legacyRoot=path.join(root,"legacy");fs.mkdirSync(legacyRoot);
    for(const [file,value] of [["mobile-server-key.pem",legacy.key],["mobile-server-cert.pem",legacy.cert],["mobile-server-cert.json",JSON.stringify(legacy.meta)]])fs.writeFileSync(path.join(legacyRoot,file),value);
    const originalNow=Date.now;
    Date.now=()=>Date.parse(legacy.meta.generatedAt)+86400000;
    try {const kept=await ensureMobileTlsCredentials(legacyRoot,legacy.meta.addresses);assert.equal(kept.cert,legacy.cert,"A valid v3 certificate must remain unchanged after the library upgrade.");}
    finally{Date.now=originalNow;}
    const addresses = ["127.0.0.1", "192.168.10.20"];
    const first = await ensureMobileTlsCredentials(root, addresses);
    const firstMeta = JSON.parse(fs.readFileSync(path.join(root, "mobile-server-cert.json"), "utf8"));
    const certificate = new crypto.X509Certificate(first.cert);
    const validDays = (certificate.validToDate.getTime() - certificate.validFromDate.getTime()) / 86400000;
    assert.equal(certificate.ca, false);
    assert(certificate.keyUsage.includes("1.3.6.1.5.5.7.3.1"), "Certificate must be limited to TLS server authentication.");
    assert(Math.abs(validDays - MOBILE_TLS_VALID_DAYS) < 0.01, "Certificate validity must be 365 days.");
    assert(validateMobileTlsCredentials({ key: first.key, cert: first.cert, meta: firstMeta, addresses }));
    assert(!validateMobileTlsCredentials({
      key: first.key,
      cert: first.cert,
      meta: firstMeta,
      addresses,
      now: certificate.validToDate.getTime() - (MOBILE_TLS_RENEW_BEFORE_DAYS - 1) * 86400000
    }), "Certificates inside the 30-day renewal window must be rejected.");

    const reused = await ensureMobileTlsCredentials(root, addresses);
    assert.equal(reused.fingerprint, first.fingerprint, "A valid certificate should be reused.");

    fs.writeFileSync(path.join(root, "mobile-server-cert.json"), JSON.stringify({ ...firstMeta, fingerprint: "00:11" }), "utf8");
    const fingerprintRotated = await ensureMobileTlsCredentials(root, addresses);
    assert.notEqual(fingerprintRotated.fingerprint, first.fingerprint, "Fingerprint mismatch must rotate the certificate.");

    const addressRotated = await ensureMobileTlsCredentials(root, [...addresses, "192.168.10.21"]);
    assert.notEqual(addressRotated.fingerprint, fingerprintRotated.fingerprint, "Address changes must rotate the certificate.");
    assert.equal(new crypto.X509Certificate(addressRotated.cert).checkIP("192.168.10.21"), "192.168.10.21");

    const unrelated = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    const latestMeta = JSON.parse(fs.readFileSync(path.join(root, "mobile-server-cert.json"), "utf8"));
    assert(!validateMobileTlsCredentials({ key: unrelated, cert: addressRotated.cert, meta: latestMeta, addresses: [...addresses, "192.168.10.21"] }), "Mismatched private keys must be rejected.");
    console.log("MOBILE_TLS_TEST_PASS");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
