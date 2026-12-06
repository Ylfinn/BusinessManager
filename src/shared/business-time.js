(function (factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else globalThis.BusinessTime = factory();
})(function () {
function invalid(message) { throw Object.assign(new Error(message), { code: "BUSINESS_TIME_INVALID", status: 400 }); }
function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid('业务日期格式无效。');
  const [year, month, day] = value.split('-').map(Number), date = new Date(Date.UTC(year, month - 1, day));
  if (year < 100 || date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) invalid('业务日期不存在。');
  return value;
}
function parts(value, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  return Object.fromEntries(formatter.formatToParts(new Date(value)).filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
}
function wallEpoch(part) { return Date.UTC(part.year, part.month - 1, part.day, part.hour || 0, part.minute || 0, part.second || 0); }
function businessInstant(value, timeZone = "Africa/Lagos") {
  const source = String(value || "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(source);
  if (!match) invalid("资金日期格式无效。");
  const desired = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4] || 0), minute: Number(match[5] || 0), second: Number(match[6] || 0) };
  const wall = wallEpoch(desired), date = new Date(wall);
  if (desired.year < 100 || date.getUTCFullYear() !== desired.year || date.getUTCMonth() + 1 !== desired.month || date.getUTCDate() !== desired.day
      || desired.hour > 23 || desired.minute > 59 || desired.second > 59) invalid("资金日期或时间不存在。");
  if (match[8]) {
    const instant = Date.parse(source.replace(" ", "T"));
    if (!Number.isFinite(instant)) invalid("资金日期的时区偏移无效。");
    return new Date(instant).toISOString();
  }
  if (match[7]) invalid("带毫秒的时间必须明确时区。");
  const offsets = new Set();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const instant = wall + hours * 3600000;
    offsets.add(wallEpoch(parts(instant, timeZone)) - instant);
  }
  const candidates = [...offsets].map(offset => wall - offset).filter(instant => {
    const actual = parts(instant, timeZone);
    return Object.keys(desired).every(key => actual[key] === desired[key]);
  });
  if (candidates.length !== 1) invalid("此业务时间不存在或出现两次，请填写明确的时区偏移。");
  return new Date(candidates[0]).toISOString();
}
function businessDateTime(instant, timeZone = "Africa/Lagos") {
  const p = parts(instant, timeZone), two = value => String(value).padStart(2, "0");
  const date = `${p.year}-${two(p.month)}-${two(p.day)}`;
  return { date, dateTime: `${date} ${two(p.hour)}:${two(p.minute)}:${two(p.second)}` };
}
return { businessInstant, businessDateTime, calendarDate };
});
