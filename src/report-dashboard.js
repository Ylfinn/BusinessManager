'use strict';
const {rowHeight,rowBorder} = require('./shared/report-layout');
const METRICS = [
  ['今日有效订单数','orderCount',false,'单'],['今日销售数量','salesQuantity',false,'件'],['今日销售额','salesAmount',true],['今日应收额','payableAmount',true],
  ['今日新增欠款','newArrearsAmount',true],['今日现金实收','cashReceived',true],['预收款抵扣','prepaymentDeduction',true],['佣金余额抵扣','commissionDeduction',true],
  ['退货余额抵扣','returnDeduction',true],['今日总收款','totalReceived',true],['今日退货单数','returnCount',false,'单'],['今日退货数量','returnQuantity',false,'件'],
  ['今日退货金额','returnAmount',true],['今日净销售数量','netSalesQuantity',false,'件'],['今日净销售额','netSalesAmount',true]
];
const PALETTE={ink:'FF243447',muted:'FF617186',blue:'FF1F4E78',navy:'FF17365D',soft:'FFF0F5FC'};
const PAYMENT_TYPES = [
  {label:'现金实收',field:'cashReceived',color:'3568EF'},
  {label:'预收抵扣',field:'prepaymentDeduction',color:'E58B2A'},
  {label:'佣金抵扣',field:'commissionDeduction',color:'8B5CF6'},
  {label:'退货抵扣',field:'returnDeduction',color:'16A085'}
];
const font=(size=10,bold=false,color=PALETTE.ink)=>({name:'Microsoft YaHei',size,bold,color:{argb:color}});
function createReportDashboard(workbook,{date,companyName='',streaming=false,moneyCell,numericCell}={}) {
  const sheet=workbook.addWorksheet('今日汇总',{views:[{showGridLines:false}],pageSetup:{orientation:'landscape',fitToPage:true,fitToWidth:1,fitToHeight:0,
    margins:{left:0.25,right:0.25,top:0.35,bottom:0.35,header:0.15,footer:0.2}}});
  [8,16,12,12,12,12,12,12,12,12,12,12].forEach((width,index)=>{sheet.getColumn(index+1).width=width;});
  const charts=[],currencies=new Set();let nextRow=4,closed=false,lastCommitted=0;
  const span=(row,from,to,value,{size=10,bold=false,fill,color=PALETTE.ink,right=false,center=false,height=22,numFmt,bordered=false}={})=>{
    if(to>from)sheet.mergeCells(row,from,row,to);
    const cell=sheet.getCell(row,from);cell.value=value;cell.font=font(size,bold,color);
    cell.alignment={horizontal:center?'center':right?'right':'left',vertical:'middle',wrapText:true};
    if(fill)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:fill}};
    if(numFmt)cell.numFmt=numFmt;
    if(bordered)cell.border=rowBorder();
    const width=Array.from({length:to-from+1},(_,index)=>sheet.getColumn(from+index).width).reduce((sum,value)=>sum+value,0);
    sheet.getRow(row).height=Math.max(sheet.getRow(row).height || 0,rowHeight([value],[width],height));return cell;
  };
  span(1,1,12,'今日经营汇总',{size:16,bold:true,fill:PALETTE.navy,color:'FFFFFFFF',height:30});
  span(2,1,12,`${companyName?companyName+'　':''}业务日期：${date}　仅统计已办理收款的订单。`,{color:PALETTE.muted,height:24});
  sheet.getRow(3).height=10;
  const amount=(value,code,isMoney)=>isMoney?moneyCell(value,code):numericCell(value,'#,##0;[Red]-#,##0');
  const header=(row,cells)=>cells.forEach(([start,end,label,align='center'])=>span(row,start,end,label,{bold:true,fill:PALETTE.blue,color:'FFFFFFFF',height:25,center:align==='center'}));
  sheet.headerFooter.oddFooter='第 &P 页，共 &N 页';
  return {
    sheet,charts,
    append(source) {
      if(closed)throw Error('今日汇总已关闭。');
      const code=source.currencyCode;if(currencies.has(code))throw Error('日报币种汇总重复。');currencies.add(code);
      const products=Array.isArray(source.productHighlights)?source.productHighlights.slice(0,8):[];
      const start=nextRow,chartRows=Math.max(14,products.length+6),productHeader=start+6+chartRows;
      const metricHeader=productHeader+1+Math.max(1,products.length)+2,firstMetric=metricHeader+1;
      const paymentHeader=productHeader-5,firstPayment=paymentHeader+1;
      span(start,1,12,`币种：${code}`,{bold:true,fill:PALETTE.soft,color:PALETTE.blue,height:24});
      const kpis=[['今日销售额','salesAmount',1,3,true],['今日销量','salesQuantity',4,6,false],['今日总收款','totalReceived',7,9,true],['今日新增欠款','newArrearsAmount',10,12,true]];
      for(const [label,field,left,right,isMoney] of kpis) {
        span(start+1,left,right,label,{color:PALETTE.muted,fill:PALETTE.soft,height:24});
        const value=amount(source[field] ?? 0,code,isMoney),metric=METRICS.findIndex(row=>row[1]===field);
        const size=typeof value.value==='string'?12:String(value.value).length>12?14:18;
        span(start+2,left,right,{formula:`I${firstMetric+metric}`,result:value.value},{size,bold:true,fill:PALETTE.soft,color:PALETTE.blue,right:true,height:36,numFmt:value.numFmt});
      }
      span(start+3,1,12,'收款包含现金和余额抵扣；净销售为今日销售减今日退货。',{color:PALETTE.muted,height:22});
      span(start+4,1,12,'图表及下表展示优先级前 8 个有销量品种，完整数据见「商品销售」。',{color:PALETTE.muted,height:22});
      for(let row=start+5;row<productHeader;row++)sheet.getRow(row).height=22;
      header(productHeader,[[1,1,'序号'],[2,8,'商品品种（按优先级）'],[9,10,'销售数量'],[11,12,`销售金额（${code}）`]]);
      if(!products.length)span(productHeader+1,1,12,'今日暂无已收款订单商品。',{color:PALETTE.muted});
      const points=[];
      products.forEach((product,index)=>{
        const row=productHeader+index+1,height=22,bordered=true;
        span(row,1,1,index+1,{center:true,height,bordered});span(row,2,8,product.itemName,{height,bordered});
        const qty=amount(product.salesQuantity,code,false),money=amount(product.salesAmount,code,true);
        span(row,9,10,qty.value,{center:true,numFmt:qty.numFmt,height,bordered});span(row,11,12,money.value,{right:true,numFmt:money.numFmt,height,bordered});
        points.push({label:String(product.itemName || ''),value:qty.value});
      });
      header(metricHeader,[[1,8,'完整指标','left'],[9,10,'数值'],[11,12,'单位']]);
      METRICS.forEach(([label,field,isMoney,unit],index)=>{
        const row=firstMetric+index,formatted=amount(source[field] ?? 0,code,isMoney);
        span(row,1,8,label,{bordered:true});span(row,9,10,formatted.value,{right:isMoney,center:!isMoney,numFmt:formatted.numFmt,bordered:true});span(row,11,12,isMoney?code:unit,{center:true,bordered:true});
      });
      const safe=points.every(point=>typeof point.value==='number' && Number.isFinite(point.value));
      if(points.length && safe)charts.push({type:'bar',title:'商品销量（件，按优先级）',sheet:sheet.name,
        categories:`B${productHeader+1}:B${productHeader+products.length}`,values:`I${productHeader+1}:I${productHeader+products.length}`,
        points,format:'#,##0',from:{col:0,row:start+4},to:{col:6,row:productHeader-1}});
      else span(start+6,1,6,points.length?'销量超出 Excel 图表数值精度，请查看明细。':'今日暂无销量数据。',{color:PALETTE.muted});
      const payments=PAYMENT_TYPES.map(type=>({...type,...moneyCell(source[type.field] ?? 0,code)}));
      const safePayments=payments.every(row=>typeof row.value==='number' && Number.isFinite(row.value) && row.value>=0);
      const paymentTotal=safePayments?payments.reduce((sum,row)=>sum+row.value,0):0;
      header(paymentHeader,[[7,8,'收款类型'],[9,10,`金额（${code}）`],[11,12,'占比']]);
      payments.forEach((payment,index)=>{
        const row=firstPayment+index,metric=METRICS.findIndex(item=>item[1]===payment.field);
        span(row,7,8,payment.label,{fill:'FF'+payment.color,color:'FFFFFFFF',center:true,bordered:true});
        span(row,9,10,{formula:`I${firstMetric+metric}`,result:payment.value},{right:true,numFmt:payment.numFmt,bordered:true});
        const share=paymentTotal>0?{formula:`IF(SUM($I$${firstPayment}:$I$${firstPayment+3})=0,0,I${row}/SUM($I$${firstPayment}:$I$${firstPayment+3}))`,result:payment.value/paymentTotal}:'—';
        span(row,11,12,share,{center:true,numFmt:'0.0%',bordered:true});
      });
      if(safePayments && paymentTotal>0)charts.push({type:'doughnut',title:`收款结构（${code}）`,sheet:sheet.name,
        categories:`G${firstPayment}:G${firstPayment+3}`,values:`I${firstPayment}:I${firstPayment+3}`,
        points:payments,format:moneyCell('0',code).numFmt.split(';')[0],from:{col:6,row:start+4},to:{col:12,row:paymentHeader-1}});
      else span(start+6,7,12,payments.some(row=>typeof row.value!=='number')?'金额超出 Excel 图表数值精度，请查看指标。':payments.some(row=>row.value<0)?'存在负向收款，请查看完整指标。':'今日暂无收款。',{color:PALETTE.muted});
      nextRow=firstMetric+METRICS.length+2;
      if(streaming) {
        for(let row=lastCommitted+1;row<nextRow;row++)sheet.getRow(row).commit();
        lastCommitted=nextRow-1;
      }
    },
    finish() {
      if(closed)return;closed=true;
      if(!currencies.size) { span(4,1,12,'今日暂无经营数据。',{color:PALETTE.muted});nextRow=6; }
      sheet.pageSetup.printArea=`A1:L${Math.max(3,nextRow-2)}`;
      if(streaming)sheet.commit();
    }
  };
}
module.exports={createReportDashboard,METRICS};
