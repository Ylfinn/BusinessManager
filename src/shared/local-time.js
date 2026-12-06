function validLocalDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function localDateParts(value = new Date()) {
  const date = validLocalDate(value);
  return {
    year: date.getFullYear(),
    month: pad2(date.getMonth() + 1),
    day: pad2(date.getDate()),
    hour: pad2(date.getHours()),
    minute: pad2(date.getMinutes()),
    second: pad2(date.getSeconds())
  };
}

function localDateStamp(value = new Date()) {
  const part = localDateParts(value);
  return `${part.year}-${part.month}-${part.day}`;
}

function localMonthStamp(value = new Date()) {
  const part = localDateParts(value);
  return `${part.year}-${part.month}`;
}

function localFileTimestamp(value = new Date()) {
  const part = localDateParts(value);
  return `${part.year}-${part.month}-${part.day}-${part.hour}-${part.minute}-${part.second}`;
}

function localCompactTimestamp(value = new Date()) {
  const part = localDateParts(value);
  return `${part.year}${part.month}${part.day}${part.hour}${part.minute}${part.second}`;
}

module.exports = {
  localDateParts,
  localDateStamp,
  localMonthStamp,
  localFileTimestamp,
  localCompactTimestamp
};
