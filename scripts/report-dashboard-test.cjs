'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const ExcelJS = require('../vendor/ai-runtime/node_modules/exceljs'), XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx');
const unzipper = require('../vendor/ai-runtime/node_modules/unzipper');
const {createTodayReportWriter} = require('../src/today-report-workbook'), {addReportCharts} = require('../src/report-charts');
const {readReportDashboard} = require('./fixtures/report-workbook.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-report-dashboard-'));
const metadata = {amountFormatVersion:2,amountEncoding:'decimal'};
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const overview = (code, amount, quantity=3) => ({currencyCode:code,orderCount:1,salesQuantity:quantity,salesAmount:amount,payableAmount:amount,
  newArrearsAmount:'0',cashReceived:amount,prepaymentDeduction:'0',commissionDeduction:'0',returnDeduction:'0',totalReceived:amount,
  returnCount:0,returnQuantity:0,returnAmount:'0',netSalesQuantity:quantity,netSalesAmount:amount,
  productHighlights:[{itemName:'真人发假发 Body Wave & Straight',salesQuantity:quantity,salesAmount:amount}]});
(async () => {
  try {
    const file=path.join(root,'multi.xlsx'),writer=createTodayReportWriter(file,{date:'2026-11-20',companyName:'用户配置公司',maxSheetRows:9});
    const sources=[overview('USD','12.34'),{...overview('NGN','100.00'),cashReceived:'60.00',prepaymentDeduction:'20.00',commissionDeduction:'15.00',returnDeduction:'5.00'},overview('CNY','90071992547409.91',Number.MAX_SAFE_INTEGER)];
    for(let index=0;index<sources.length;index++)await writer.appendBusinessBatch({...metadata,section:'overviewByCurrency',rows:[sources[index]],processed:index+1,total:sources.length});
    const longCustomer='客户姓名'.repeat(20);
    await writer.appendBusinessBatch({...metadata,section:'orderPaymentRows',rows:Array.from({length:5},(_,index)=>({orderNo:'ORDER-'+(index+1),currencyCode:'USD',orderAmount:'12.34',quantity:2,todayPaymentCount:1,customer:index===0?longCustomer:'客户'}))});
    await writer.finalize();
    const book=XLSX.readFile(file,{cellNF:true}),summary=book.Sheets['今日汇总'];
    assert.equal(book.SheetNames[0],'今日汇总');assert(summary.A2.v.includes('用户配置公司'));
    const metrics=readReportDashboard(XLSX,summary);
    assert.equal(metrics.length,45);assert.equal(metrics.find(row=>row['币种']==='USD'&&row['指标']==='今日销售额')['数值'],12.34);
    assert.equal(metrics.find(row=>row['币种']==='NGN'&&row['指标']==='今日销售额')['数值'],100);
    assert.equal(metrics.find(row=>row['币种']==='CNY'&&row['指标']==='今日销售额')['数值'],'90071992547409.91');
    const formulas=Object.values(summary).filter(cell=>cell?.f);
    for(const cell of formulas.filter(cell=>/^I\d+$/.test(cell.f)))assert.equal(cell.v,summary[cell.f].v,'KPI and collection amounts must reference their complete metric values');
    const summaryRows=XLSX.utils.sheet_to_json(summary,{header:1,raw:true,defval:''});
    let activeCurrency='';
    const paymentRows=[];
    summaryRows.forEach((row,index)=>{
      if(/^币种：[A-Z]{3}$/.test(row[0]))activeCurrency=row[0].slice(3);
      if(['现金实收','预收抵扣','佣金抵扣','退货抵扣'].includes(row[6]))paymentRows.push({currency:activeCurrency,row:index+1,label:row[6],amount:row[8],share:row[10]});
    });
    assert.deepEqual(paymentRows.filter(row=>row.currency==='NGN').map(row=>[row.label,row.amount,row.share]),[
      ['现金实收',60,0.6],['预收抵扣',20,0.2],['佣金抵扣',15,0.15],['退货抵扣',5,0.05]
    ],'Collection types must show their own amounts and shares');
    assert.deepEqual(paymentRows.filter(row=>row.currency==='USD').map(row=>row.share),[1,0,0,0],'Zero receipts must not invent colored slice values');
    assert(paymentRows.filter(row=>row.currency==='CNY').every(row=>row.share==='—'),'Unsafe exact amounts must not imply precise chart shares');
    const zip=await unzipper.Open.file(file),chartEntries=zip.files.filter(entry=>/^xl\/charts\/chart\d+\.xml$/.test(entry.path));
    assert.equal(chartEntries.length,4,'Unsafe chart values must keep their exact table values without creating misleading charts');
    for(const entry of chartEntries) {
      const xml=(await entry.buffer()).toString('utf8');
      const refs=[...xml.matchAll(/<c:f>([^<]+)<\/c:f>/g)].map(match=>match[1].replace(/&apos;/g,"'").replace(/^'今日汇总'!/, '').replace(/\$/g,''));
      assert.equal(refs.length,2);
      const cached=[...xml.match(/<c:numCache>([\s\S]*?)<\/c:numCache>/)[1].matchAll(/<c:v>([^<]+)<\/c:v>/g)].map(match=>Number(match[1]));
      const range=XLSX.utils.decode_range(refs[1]),values=[];
      for(let row=range.s.r;row<=range.e.r;row++)values.push(summary[XLSX.utils.encode_cell({r:row,c:range.s.c})].v);
      assert.deepEqual(cached,values);
      if(xml.includes('<c:doughnutChart>')) {
        assert(!xml.includes('<c:dLbls>'),'Doughnut must not create overlapping zero labels');
        const series=xml.match(/<c:ser>([\s\S]*?)<\/c:ser>/)[1];
        assert(!series.split('<c:dPt>')[0].includes('<a:solidFill>'),'Collection colors must not be overridden by a series-wide fill');
        const colors=[...xml.matchAll(/<c:dPt>[\s\S]*?<a:srgbClr val="([A-F0-9]{6})"\/>[\s\S]*?<\/c:dPt>/g)].map(match=>match[1]);
        assert.deepEqual(colors,['3568EF','E58B2A','8B5CF6','16A085']);
        const labels=[...xml.match(/<c:strCache>([\s\S]*?)<\/c:strCache>/)[1].matchAll(/<c:v>([^<]+)<\/c:v>/g)].map(match=>match[1]);
        assert.deepEqual(labels,['现金实收','预收抵扣','佣金抵扣','退货抵扣']);
      }
      else {
        assert(xml.includes('<c:showLegendKey val="0"/>')&&xml.includes('<c:showPercent val="0"/>'));
        const axis=xml.match(/<c:catAx>([\s\S]*?)<\/c:catAx>/)[1];
        assert(/<a:bodyPr[^>]*anchor="ctr"/.test(axis),'Category names must explicitly share the bars\' vertical center');
        assert(axis.includes('<c:lblAlgn val="ctr"/>'),'Category labels must align on the center of each bar slot in WPS');
        assert(axis.includes('<c:majorTickMark val="none"/>'),'Category tick marks must not create stray labels in WPS');
        assert(axis.includes('<a:spcBef><a:spcPts val="0"/>')&&axis.includes('<a:spcAft><a:spcPts val="0"/>'),'Paragraph spacing must not push category labels down');
        assert(xml.includes('<c:crossBetween val="between"/>'),'Bar slots must be centered on category labels in WPS');
      }
    }
    const styled=new ExcelJS.Workbook();await styled.xlsx.readFile(file);
    const styledSummary=styled.getWorksheet('今日汇总');
    for(const payment of paymentRows) {
      const colors={现金实收:'FF3568EF',预收抵扣:'FFE58B2A',佣金抵扣:'FF8B5CF6',退货抵扣:'FF16A085'};
      assert.equal(styledSummary.getCell(payment.row,7).fill.fgColor.argb,colors[payment.label],'Collection table and chart colors must agree across currencies');
      assert.equal(styledSummary.getCell(payment.row,7).alignment.horizontal,'center');
      assert.equal(styledSummary.getCell(payment.row,9).alignment.horizontal,'right');
      assert.equal(styledSummary.getCell(payment.row,11).alignment.horizontal,'center');
    }
    const bodyRows=summaryRows.flatMap((row,index)=>typeof row[0]==='number' && Boolean(row[1]) || ['USD','NGN','CNY','单','件'].includes(row[10])?[index+1]:[]);
    assert(bodyRows.length>=48);
    for(const row of bodyRows)for(let column=1;column<=12;column++) {
      const border=styledSummary.getCell(row,column).border;
      assert.equal(border.top?.style,'thin',`Product/metric row ${row}, column ${column} must have a visible top rule`);
      assert.equal(border.bottom?.style,'thin',`Product/metric row ${row}, column ${column} must have a visible bottom rule`);
    }
    summaryRows.forEach((row,index)=>{
      const number=index+1;
      if(typeof row[0]==='number' && row[1]) {
        assert.equal(styledSummary.getCell(number,1).alignment.horizontal,'center','Product sequence numbers must be centered');
        assert.equal(styledSummary.getCell(number,2).alignment.horizontal,'left');
        assert.equal(styledSummary.getCell(number,9).alignment.horizontal,'center','Product quantities must be centered, including exact text quantities');
        assert.equal(styledSummary.getCell(number,11).alignment.horizontal,'right');
      } else if(['USD','NGN','CNY','单','件'].includes(row[10])) {
        assert.equal(styledSummary.getCell(number,9).alignment.horizontal,['单','件'].includes(row[10])?'center':'right');
        assert.equal(styledSummary.getCell(number,11).alignment.horizontal,'center');
      } else if(row[0]==='序号') {
        assert.equal(styledSummary.getCell(number,1).alignment.horizontal,'center');
        assert.equal(styledSummary.getCell(number,9).alignment.horizontal,'center');
      }
    });
    assert(styled.getWorksheet('订单与收款').getRow(5).height>80,'Long customer and product labels must have enough row height');
    assert(styled.getWorksheet('订单与收款').getColumn(8).width>=22,'Numeric money columns must fit the full Excel precision');
    assert(styled.getWorksheet('订单与收款').getColumn(7).width>=22,'Large integer statistics must fit their grouped number format');
    assert.equal(styled.getWorksheet('今日汇总').getCell('J6').master.address,'J6');
    assert.equal(styled.getWorksheet('今日汇总').getCell('L6').master.address,'J6','Each KPI must have a complete three-column value area');
    const kpiWidths=[1,4,7,10].map(first=>[first,first+1,first+2].reduce((sum,column)=>sum+styled.getWorksheet('今日汇总').getColumn(column).width,0));
    assert(kpiWidths.every(width=>width===kpiWidths[0]),'All four KPI areas must have the same total width');
    for(const [name,expected] of [['订单与收款',['ORDER-1','ORDER-2','ORDER-3']],['订单与收款 (2)',['ORDER-4','ORDER-5']]]) {
      const sheet=styled.getWorksheet(name);assert(sheet);assert(sheet.rowCount<=9);
      expected.forEach((order,index)=>{
        const row=5+index*2;assert.equal(sheet.getCell(row,4).value,order);
        assert.equal(sheet.getCell(row,7).value,2);assert.equal(sheet.getCell(row,7).alignment.horizontal,'center');
        assert.equal(sheet.getCell(row,10).value,1);assert.equal(sheet.getCell(row,10).alignment.horizontal,'center');
        assert.equal(sheet.getCell(row,8).alignment.horizontal,'right');
        assert.equal(sheet.getCell(row,1).border.top.style,'thin');assert.equal(sheet.getCell(row,1).border.left.style,'thin');
        assert.equal(sheet.getCell(row,20).border.bottom.style,'thin');assert.equal(sheet.getCell(row,20).border.right.style,'thin');
        if(index<expected.length-1){assert.equal(sheet.getRow(row+1).cellCount,0);assert.equal(sheet.getRow(row+1).height,12);}
      });
      assert.equal(sheet.rowCount,5+(expected.length-1)*2,'No leading or trailing separator at rollover');
    }
    for(const [name,source] of [['empty',null],['zero',overview('XOF','0',0)],['negative',overview('USD','-12.34',0)]]) {
      if(source)source.productHighlights=[];
      const target=path.join(root,name+'.xlsx'),small=createTodayReportWriter(target,{date:'2026-11-20'});
      if(source)await small.appendBusinessBatch({...metadata,section:'overviewByCurrency',rows:[source],processed:1,total:1});
      await small.finalize();const archived=await unzipper.Open.file(target);
      assert(!archived.files.some(entry=>entry.path.startsWith('xl/charts/')));
      const smallBook=XLSX.readFile(target,{cellNF:true});assert.equal(smallBook.SheetNames[0],'今日汇总');
      if(source){const read=readReportDashboard(XLSX,smallBook.Sheets['今日汇总']);assert.equal(read.length,15);
        assert.equal(read.find(row=>row['指标']==='今日销售额')['数值'],Number(source.salesAmount));}
      else assert(smallBook.Sheets['今日汇总'].A4.v.includes('暂无'));
    }
    const plain=path.join(root,'cancel.xlsx'),original=new ExcelJS.Workbook(),sheet=original.addWorksheet('今日汇总');
    sheet.addRow(['商品',1]);await original.xlsx.writeFile(plain);const before=hash(plain);
    const chart={type:'bar',title:'测试',sheet:'今日汇总',categories:'A1:A1',values:'B1:B1',points:[{label:'商品',value:1}],format:'#,##0',from:{col:0,row:2},to:{col:5,row:10}};
    let guardCalls=0;
    await assert.rejects(addReportCharts(plain,[chart],{assertCurrent(){if(++guardCalls===3)throw Error('Permission revoked during chart export');}}),/Permission revoked/);
    assert.equal(hash(plain),before);assert(!fs.readdirSync(root).some(name=>name.includes('.charts-')));
    await assert.rejects(addReportCharts(plain,[{...chart,points:[{label:'商品',value:Infinity}]}]),/精确可表示/);
    assert.equal(hash(plain),before);
    console.log('REPORT_DASHBOARD_PASS (multi-currency, collection colors/shares, row rules, native chart bindings, exact values, rollover, empty/negative data and cancellation cleanup)');
  } finally {
    assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));
    fs.rmSync(root,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
