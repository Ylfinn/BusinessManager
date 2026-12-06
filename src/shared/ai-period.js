// Parse one complete period, then reject any unconsumed period expression.
// This module determines dates only; it never selects data or grants access.
function parseAiPeriod(question, now, timeZone, parseNumber) {
  const fail = () => { throw Object.assign(new Error('无法确定查询期间，请明确起止日期或天数后重试。'), { code: 'AI_PERIOD_CONFIRMATION_REQUIRED' }); };
  if (timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(now).map(p => [p.type, p.value]));
    now = new Date(+parts.year, +parts.month - 1, +parts.day);
  }
  const shifts = { 前年: -2, 去年: -1, 今年: 0, 明年: 1 };
  let value = String(question || '').replace(/上一个月|上个月|前一个月/g, '上月').replace(/下一个月|下个月/g, '下月')
    .replace(/上一周|上星期|上个星期/g, '上周').replace(/下一周|下星期|下个星期/g, '下周')
    .replace(/这个星期|本星期/g, '本周').replace(/上一个季度|上个季度|上一季度/g, '上季度')
    .replace(/下一个季度|下个季度|下一季度/g, '下季度')
    .replace(/([零一二两三四五六七八九十百千]+)(?=月|日|号)/g, word => {
    const number = parseNumber(word); return Number.isSafeInteger(number) ? String(number) : word;
  });
  value = value.replace(/(前年|去年|今年|明年)\s*(?=\d{1,2}月)/g, word => `${now.getFullYear() + shifts[word.trim()]}年`);
  if (/[上下]{2,}(?:个?月|周|季度)/.test(value)) fail();
  const calendar = (y, m, d) => {
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() + 1 !== m || date.getDate() !== d) fail();
    return date;
  };
  const endMonth = (y, m) => { calendar(y, m, 1); return new Date(y, m, 0); };
  const format = date => `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
  const hasPeriod = source => {
    // An arrears-age threshold is a business filter, not a requested date
    // interval (for example the built-in “欠款超过60天” question).
    const periods = source.replace(/(?:欠款|账龄|逾期|拖欠|未收款)(?:时间|天数|已)?\s*(?:超过|大于|达到|满|至少|为)?\s*[零一二两三四五六七八九十百千\d]+\s*天(?:以上)?/g, '');
    return /(?:\d{4}[\-/.]\d{1,2}|[零一二两三四五六七八九十百千\d]+\s*(?:年|月|日|号|天|季度)|前年|去年|今年|明年|今天|今日|当天|昨天|昨日|前天|明天|本月|当月|这个月|上月|上个月|下月|季度|半年|本周|这周|上周|下周|本年|上年度|上一年|本年度|同期|月底|月初|现在|(?:最近|近|过去).{0,8}(?:天|个月))/.test(periods);
  };
  const range = (match, start, end) => {
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) fail();
    const tail = value.slice(match.index + match[0].length), remainder = value.slice(0, match.index) + tail;
    if (hasPeriod(remainder) || /^\s*(?:到|至|~|—|-)/.test(tail)) fail();
    return { startDate: format(start), endDate: format(end) };
  };
  const match = expression => value.match(expression);
  let m = match(/(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?\s*(?:到|至|~|—|-)\s*(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?(?!\d)/);
  if (m) return range(m, calendar(+m[1],+m[2],+m[3]), calendar(+m[4],+m[5],+m[6]));
  m = match(/(?<!\d)(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日?\s*(?:到|至|~|—|-)\s*(?:(20\d{2})年)?(?:(\d{1,2})月)?(\d{1,2})日?(?!\d|月|年)/);
  if (m) return range(m, calendar(+(m[1] || now.getFullYear()),+m[2],+m[3]), calendar(+(m[4] || m[1] || now.getFullYear()),+(m[5] || m[2]),+m[6]));
  m = match(/(?<!\d)(?:(20\d{2})年)?(\d{1,2})月\s*(?:到|至|~|—|-)\s*(?:(20\d{2})年)?(\d{1,2})月/);
  if (m) return range(m, calendar(+(m[1] || now.getFullYear()),+m[2],1), endMonth(+(m[3] || m[1] || now.getFullYear()),+m[4]));
  m = match(/(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?(?!\d)/);
  if (m) { const day=calendar(+m[1],+m[2],+m[3]); return range(m,day,day); }
  m = match(/(?<!\d)(\d{1,2})月(\d{1,2})日(?!\d)/);
  if (m) { const day=calendar(now.getFullYear(),+m[1],+m[2]); return range(m,day,day); }
  m = match(/(?:最近|近|过去)([零一二两三四五六七八九十百千\d]+)天/);
  if (m) { const days=parseNumber(m[1]); if(!Number.isSafeInteger(days)||days<1||days>3660)fail(); return range(m,new Date(now.getFullYear(),now.getMonth(),now.getDate()-days+1),now); }
  m = match(/(?:最近|近|过去)([零一二两三四五六七八九十百千\d]+)个?月/);
  if (m) { const months=parseNumber(m[1]); if(!Number.isSafeInteger(months)||months<1||months>120)fail(); return range(m,new Date(now.getFullYear(),now.getMonth()-months+1,1),now); }
  m = match(/(?<!\d)(?:(20\d{2})年)?(\d{1,2})月/);
  if (m) return range(m,calendar(+(m[1] || now.getFullYear()),+m[2],1),endMonth(+(m[1] || now.getFullYear()),+m[2]));
  m = match(/(?:(20\d{2})年|(前年|去年|今年|明年))?第?([一二三四1-4])季度/);
  if (m) { const year=m[1]?+m[1]:now.getFullYear()+(shifts[m[2]]||0),q=parseNumber(m[3]); return range(m,calendar(year,(q-1)*3+1,1),endMonth(year,q*3)); }
  m = match(/(本|上|下)季度/);
  if (m) { const startMonth=Math.floor(now.getMonth()/3)*3+({本:0,上:-3,下:3})[m[1]]; return range(m,new Date(now.getFullYear(),startMonth,1),m[1]==='本'?now:new Date(now.getFullYear(),startMonth+3,0)); }
  m = match(/(?:(20\d{2})年|(前年|去年|今年|明年))?(上|下)半年/);
  if (m) { const y=m[1]?+m[1]:now.getFullYear()+(shifts[m[2]]||0),start=m[3]==='上'?1:7;return range(m,calendar(y,start,1),endMonth(y,start+5)); }
  m = match(/(今天|今日|当天|大前天|前天|昨天|昨日|明天)/);
  if (m) { const day=new Date(now.getFullYear(),now.getMonth(),now.getDate()+({今天:0,今日:0,当天:0,大前天:-3,前天:-2,昨天:-1,昨日:-1,明天:1})[m[1]]);return range(m,day,day); }
  m = match(/(本周|这周|上周|下周)/);
  if (m) { const start=now.getDate()-(now.getDay()+6)%7+({本周:0,这周:0,上周:-7,下周:7})[m[1]];return range(m,new Date(now.getFullYear(),now.getMonth(),start),['本周','这周'].includes(m[1])?now:new Date(now.getFullYear(),now.getMonth(),start+6)); }
  m = match(/(本月|这个月|当月|上个月|上月|下个月|下月)/);
  if (m) { const offset=({本月:0,这个月:0,当月:0,上个月:-1,上月:-1,下个月:1,下月:1})[m[1]];return range(m,new Date(now.getFullYear(),now.getMonth()+offset,1),offset===0?now:new Date(now.getFullYear(),now.getMonth()+offset+1,0)); }
  m = match(/去年同期/);
  if (m) return range(m,calendar(now.getFullYear()-1,1,1),calendar(now.getFullYear()-1,now.getMonth()+1,now.getDate()));
  m = match(/(20\d{2})年/);
  if(m)return range(m,calendar(+m[1],1,1),calendar(+m[1],12,31));
  m = match(/(前年|去年|今年|明年|本年度|本年|上年度|上一年)/);
  if(m){const offset=shifts[m[1]]??({'本年度':0,'本年':0,'上年度':-1,'上一年':-1})[m[1]],y=now.getFullYear()+offset;return range(m,calendar(y,1,1),offset===0?now:calendar(y,12,31));}
  if (hasPeriod(value)) fail();
  return {};
}
module.exports = { parseAiPeriod };
