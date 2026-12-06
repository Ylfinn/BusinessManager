const CANONICAL_PERSON_NAME = "李多鱼";

function legacyPersonName() {
  return String.fromCodePoint(0x6768, 0x78ca);
}

function replaceLegacyPersonNameInText(value) {
  if (typeof value !== "string") return value;
  const legacy = legacyPersonName();
  return value.includes(legacy) ? value.split(legacy).join(CANONICAL_PERSON_NAME) : value;
}

function normalizeLegacyPersonNameInPlace(value, seen = new WeakSet()) {
  if (typeof value === "string") return replaceLegacyPersonNameInText(value);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      value[index] = typeof entry === "string"
        ? replaceLegacyPersonNameInText(entry)
        : normalizeLegacyPersonNameInPlace(entry, seen);
    }
    return value;
  }
  for (const [key, entry] of Object.entries(value)) {
    value[key] = typeof entry === "string"
      ? replaceLegacyPersonNameInText(entry)
      : normalizeLegacyPersonNameInPlace(entry, seen);
  }
  return value;
}

function containsLegacyPersonName(value) {
  const legacy = legacyPersonName();
  if (typeof value === "string") return value.includes(legacy);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsLegacyPersonName);
  return Object.values(value).some(containsLegacyPersonName);
}

module.exports = {
  CANONICAL_PERSON_NAME,
  legacyPersonName,
  replaceLegacyPersonNameInText,
  normalizeLegacyPersonNameInPlace,
  containsLegacyPersonName
};
