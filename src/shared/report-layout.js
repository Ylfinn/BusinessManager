'use strict';
const { moneyContext } = require('./money');
const moneyFields = require('./money-wire').fields;
const ORDER_MODULES = new Set(['orderManage','orderItemDetails','paymentFlowDetails','arrearsOrder','orderTrash']);
const edges = { top:'Top', bottom:'Bottom', left:'Left', right:'Right' };
const CENTER_COLUMNS = new Set([
  'index','id','lineNo','rank','quantity','salesQty','salesQuantity','goodsQty','returnsQty','returnQuantity','netSalesQuantity',
  'orderCount','itemCount','customerCount','transactionCount','pendingCount','stock','changeQty',
  'size','color','status','statusLabel','currencyCode','currency','discount','typeLabel','method','eventType',
  'accountingDate','lastPaymentTime','returnDate','occurredAt','enteredAt','openingDate','reconciliationDate','createdAt',
  'orderNo','returnNo','sourceOrderNo','transactionNo','sourceType','sourceId',
  '序号','排名','数量','销量','销售数量','商品数量','商品总数','订单总数','尺寸','颜色','状态','订单状态','币种','折扣','冲减方式','今日事件','订单日期','今日最后收款','退货时间',
  '退货单号','关联订单','订单号','发生时间','录入时间','期初日期','对账日期','流水号','来源','关联编号','方向','账户类型','类型'
]);
function cellAlignment(column = {}, value) {
  if (column.type === 'money' || moneyFields.has(column.key)) return 'right';
  if (column.type === 'integer' || column.type === 'percent' || CENTER_COLUMNS.has(column.key) || CENTER_COLUMNS.has(column.label)) return 'center';
  return typeof value === 'number' ? 'right' : 'left';
}
function columnWidth(column) {
  const width = Number(column?.width) || 16;
  if (column?.type === 'money') return Math.max(22, width);
  if (column?.type === 'integer') return Math.max(column.key === 'index' ? 12 : 22, width);
  return width;
}
function rowHeight(values, widths, minimum = 22) {
  let lines = 1;
  values.forEach((value, index) => {
    if (value && typeof value === 'object') value = value.value ?? value.result ?? '';
    const width = Math.max(4, Number(widths[index]?.width ?? widths[index]) || 16) - 2;
    let cellLines = 0;
    for (const text of String(value ?? '').split(/\r?\n/)) {
      const units = text.length + (text.match(/[^\u0000-\u00ff]/g)?.length || 0);
      cellLines += Math.max(1, Math.ceil(units / width));
    }
    lines = Math.max(lines, cellLines);
  });
  return Math.min(409, Math.max(minimum, 8 + lines * 14));
}
function orderGroups(sheet = {}) {
  if (sheet.query?.module) return ORDER_MODULES.has(sheet.query.module);
  return (sheet.columns || []).some(column => column.key === 'orderNo') && /订单|销售|收款/.test(String(sheet.title || sheet.name || ''));
}
function groupKey(sheet, row, sequence) {
  return orderGroups(sheet) ? String(row?.orderNo || `row-${sequence}`) : '';
}
function border(position, column, count) {
  const result = {}, strong = { style:'thin', color:{argb:'FF728AA6'} };
  if (position === 'single' || position === 'first') result.top = strong;
  if (position === 'single' || position === 'last') result.bottom = strong;
  if (column === 1) result.left = strong;
  if (column === count) result.right = strong;
  return result;
}
function rowBorder() {
  const line = { style:'thin', color:{argb:'FFD6DEE8'} };
  return { top:line, bottom:line };
}
function addLowStockFormatting(sheet, { startRow = 5, endRow, stockColumn = 5, warnColumn = 6 } = {}) {
  if (endRow < startRow) return;
  const stock = '$' + sheet.getColumn(stockColumn).letter, warn = '$' + sheet.getColumn(warnColumn).letter;
  // One bounded rule per sheet also clears the warning after an exported
  // stock or threshold is edited. Blank/non-numeric cells are not warnings.
  sheet.addConditionalFormatting({
    ref: `${stock.slice(1)}${startRow}:${stock.slice(1)}${endRow}`,
    rules: [{ type:'expression', formulae:[`AND(ISNUMBER(${stock}${startRow}),ISNUMBER(${warn}${startRow}),${stock}${startRow}<${warn}${startRow})`],
      // WPS reads the differential fill's background color, while Excel and
      // other renderers use its foreground color. Set both to the same red.
      style: { fill:{type:'pattern',pattern:'solid',fgColor:{argb:'FFDC2626'},bgColor:{argb:'FFDC2626'}}, font:{bold:true,color:{argb:'FFFFFFFF'}} } }]
  });
}
function xmlStyles() {
  let output='';
  for(const format of ['Text','Integer','Number','Money0','Money2','Money3','Money4']) {
    const digits=Number(format.replace('Money','')),decimal=format.startsWith('Money')?'.'+'0'.repeat(digits):'';
    const numFmt=format==='Text'?'@':format==='Integer'?'#,##0;[Red]-#,##0':format==='Number'?'#,##0.########':`#,##0${digits?decimal:''};[Red]-#,##0${digits?decimal:''}`;
    for(const position of ['body','single','first','middle','last'])for(const side of ['inner','left','right','both'])for(const horizontal of ['Left','Center','Right']) {
      const values=border(position,side==='left'||side==='both'?1:2,side==='right'||side==='both'?side==='both'?1:2:3);
      if(position==='body')for(const key of Object.keys(values))delete values[key];
      output+=`<Style ss:ID="R_${position}_${side}_${format}_${horizontal}"><Alignment ss:Vertical="Center" ss:Horizontal="${horizontal}" ss:WrapText="1"/><NumberFormat ss:Format="${numFmt}"/>${Object.keys(values).length?`<Borders>${Object.keys(values).map(key=>`<Border ss:Position="${edges[key]}" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#728AA6"/>`).join('')}</Borders>`:''}</Style>`;
    }
  }
  return output;
}
function cellFormat(column, row, decimalMoney) {
  if(moneyFields.has(column.key) || column.type === 'money' || row?.amountFields?.includes(column.key)) {
    const code=row?.currencyCode || row?.currency || row?.commissionCurrencyCode;
    const digits=code?moneyContext(code).minorDigits:2;
    return 'Money'+digits;
  }
  return 'Number';
}
function xmlRow(cells,position,columns,row,decimalMoney,serializeCell) {
  // A 120-point SpreadsheetML column is about 18 characters at the default
  // 11-point font. Keep extra room for Excel's print-time word wrapping.
  const height=rowHeight(cells,columns.map(()=>18),24);
  return `<Row ss:Height="${height}">${cells.map((cell,index)=> {
    const side=cells.length===1?'both':index===0?'left':index===cells.length-1?'right':'inner';
    const rawColumn=columns[index] || {};
    const column=row?.amountFields?.includes(rawColumn.key)?{...rawColumn,type:'money'}:rawColumn;
    let format=cell.type==='Number'?cellFormat(column,row,decimalMoney):'Text';
    if(format==='Number' && Number.isInteger(Number(cell.value)))format='Integer';
    const horizontal=cellAlignment(column,cell.value)[0].toUpperCase()+cellAlignment(column,cell.value).slice(1);
    return serializeCell({...cell,style:`R_${position}_${side}_${format}_${horizontal}`});
  }).join('')}</Row>`;
}
// One-row lookahead handles borders at group boundaries, including boundaries
// between database pages, without retaining an order or an export in memory.
function groupedRowWriter(write) {
  let pending=null;
  return {
    async append(record) {
      if(pending) {
        const last=Boolean(pending.key) && pending.key!==record.key;
        await write(pending,pending.key?pending.first?(last?'single':'first'):(last?'last':'middle'):'body');
        if(last)await write(null,'separator');
        record.first=last || !pending.key;
      } else record.first=true;
      pending=record;
    },
    async finish() {
      if(pending)await write(pending,pending.key?(pending.first?'single':'last'):'body');
      pending=null;
    }
  };
}
module.exports={orderGroups,groupKey,border,rowBorder,addLowStockFormatting,xmlStyles,xmlRow,groupedRowWriter,rowHeight,columnWidth,cellAlignment};
