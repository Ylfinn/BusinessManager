const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const outputDir = path.join(root, "secrets");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outputPath = path.join(outputDir, `cloud-bootstrap-${stamp}.json`);
const b64 = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const secret = () => crypto.randomBytes(48).toString("base64url");
const license = crypto.generateKeyPairSync("ed25519");
const backup = crypto.generateKeyPairSync("rsa", { modulusLength: 3072, publicExponent: 0x10001 });
const release = crypto.generateKeyPairSync("ed25519");
const licensePrivate = license.privateKey.export({ format: "jwk" });
const licensePublic = license.publicKey.export({ format: "jwk" });
const backupPrivate = backup.privateKey.export({ format: "jwk" });
const backupPublic = backup.publicKey.export({ format: "jwk" });
const releasePrivate = release.privateKey.export({ format: "jwk" });
const releasePublic = release.publicKey.export({ format: "jwk" });
const result = {
  generatedAt: new Date().toISOString(),
  warning: "Contains production private keys and peppers. Never commit or upload this file.",
  workerSecrets: {
    PASSWORD_PEPPER: secret(),
    RECOVERY_PEPPER: secret(),
    AUTH_TOKEN_PEPPER: secret(),
    LICENSE_KEY_PEPPER: secret(),
    RESTORE_TOKEN_PEPPER: secret(),
    LICENSE_SIGNING_PRIVATE_JWK_B64: b64(licensePrivate),
    LICENSE_SIGNING_PUBLIC_JWK_B64: b64(licensePublic),
    BACKUP_PRIVATE_JWK_B64: b64(backupPrivate),
    BACKUP_PRIVATE_JWKS_B64: b64({ "backup-v1": backupPrivate }),
    BACKUP_PUBLIC_JWK_B64: b64(backupPublic),
    RELEASE_PUBLISH_TOKEN: secret()
  },
  githubSecrets: {
    BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID: "license-v1",
    BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64: b64(licensePublic),
    BUSINESS_MANAGER_BACKUP_KEY_ID: "backup-v1",
    BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64: b64(backupPublic),
    BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64: b64(releasePublic),
    BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: b64(releasePrivate)
  },
  offlineCustody: {
    backupPrivateJwk: backupPrivate,
    releasePrivateJwk: releasePrivate,
    licensePrivateJwk: licensePrivate
  }
};
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
console.log(`Cloud bootstrap secrets created: ${outputPath}`);
console.log("Create two encrypted offline copies in separate secure locations, then configure Worker and GitHub secrets from this file.");
