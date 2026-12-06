const MAX_SEMVER_LENGTH = 200;
const NUMERIC_LENGTH_WIDTH = 6;

function numericPrecedencePart(value) {
  return `${String(value.length).padStart(NUMERIC_LENGTH_WIDTH, "0")}:${value}`;
}

export function parseSemVer(value) {
  const version = String(value || "").trim();
  if (!version || version.length > MAX_SEMVER_LENGTH) return null;
  const match = version.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((identifier) => /^\d+$/.test(identifier) && identifier.length > 1 && identifier.startsWith("0"))) return null;
  return {
    version,
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease,
    build: match[5] ? match[5].split(".") : []
  };
}

function prereleasePrecedencePart(identifiers) {
  return identifiers.map((identifier, index) => {
    const encoded = /^\d+$/.test(identifier)
      ? `0${numericPrecedencePart(identifier)}`
      : `1${identifier}!`;
    return `${encoded}${index < identifiers.length - 1 ? "1" : "0"}`;
  }).join("");
}

export function semVerPrecedence(value) {
  const parsed = typeof value === "object" && value ? value : parseSemVer(value);
  if (!parsed) return "";
  const core = [parsed.major, parsed.minor, parsed.patch].map(numericPrecedencePart).join("|");
  return `${core}|${parsed.prerelease.length ? `0${prereleasePrecedencePart(parsed.prerelease)}` : "1"}`;
}

export function compareSemVer(left, right) {
  const leftKey = semVerPrecedence(left);
  const rightKey = semVerPrecedence(right);
  if (!leftKey || !rightKey) return null;
  return leftKey === rightKey ? 0 : (leftKey > rightKey ? 1 : -1);
}
