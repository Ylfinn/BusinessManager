'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const escape=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
const C='http://schemas.openxmlformats.org/drawingml/2006/chart',A='http://schemas.openxmlformats.org/drawingml/2006/main';
const REL='http://schemas.openxmlformats.org/package/2006/relationships';
const reference=(sheet,range)=>escape(`'${sheet.replace(/'/g,"''")}'!${range.replace(/([A-Z]+)(\d+)/g,'$$$1$$$2')}`);
function cache(points,numeric=false) {
  return `<c:ptCount val="${points.length}"/>${points.map((point,index)=>`<c:pt idx="${index}"><c:v>${escape(numeric?point.value:point.label)}</c:v></c:pt>`).join('')}`;
}
function chartXml(chart,index) {
  if(!chart.points.length || chart.points.some(p=>typeof p.value!=='number'||!Number.isFinite(p.value)))throw Error('图表必须使用精确可表示的数值。');
  const title=`<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100"><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:defRPr></a:pPr><a:r><a:t>${escape(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`;
  const refs=`<c:cat><c:strRef><c:f>${reference(chart.sheet,chart.categories)}</c:f><c:strCache>${cache(chart.points)}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>${reference(chart.sheet,chart.values)}</c:f><c:numCache><c:formatCode>${escape(chart.format)}</c:formatCode>${cache(chart.points,true)}</c:numCache></c:numRef></c:val>`;
  const colors=['3568EF','E58B2A','8B5CF6','16A085'];
  // Doughnut colors belong to individual collection types. A series-wide
  // blue fill can override those colors in spreadsheet applications.
  const shape=chart.type==='doughnut'?'':`<c:spPr><a:solidFill><a:srgbClr val="3568EF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>`;
  const series=`<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>${escape(chart.type==='bar'?'销量':'收款')}</c:v></c:tx>${shape}${chart.type==='doughnut'?chart.points.map((p,i)=>`<c:dPt><c:idx val="${i}"/><c:spPr><a:solidFill><a:srgbClr val="${/^[0-9A-F]{6}$/i.test(p.color)?p.color:colors[i%colors.length]}"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>`).join(''):''}${refs}</c:ser>`;
  let body;
  // Exact amounts are in the metric table. Omitting slice labels also avoids
  // overlapping zero-value labels in native Excel's doughnut import.
  if(chart.type==='doughnut')body=`<c:doughnutChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="270"/><c:holeSize val="60"/></c:doughnutChart>`;
  else {
    const cat=10000+index*2,val=cat+1;
    // WPS otherwise bottom-aligns category names inside the category slot.
    // Center the label text vertically so it shares the bar's center line.
    const categoryText='<c:txPr><a:bodyPr rot="0" anchor="ctr" anchorCtr="1" lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/><a:p><a:pPr algn="r"><a:spcBef><a:spcPts val="0"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft><a:defRPr sz="1000"><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>';
    body=`<c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:dLbls><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls><c:gapWidth val="100"/><c:axId val="${cat}"/><c:axId val="${val}"/></c:barChart>
    <c:catAx><c:axId val="${cat}"/><c:scaling><c:orientation val="maxMin"/></c:scaling><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorTickMark val="none"/>${categoryText}<c:crossAx val="${val}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>
    <c:valAx><c:axId val="${val}"/><c:scaling><c:orientation val="minMax"/><c:min val="0"/></c:scaling><c:axPos val="b"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E5EBF3"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:tickLblPos val="nextTo"/><c:crossAx val="${cat}"/><c:crosses val="max"/><c:crossBetween val="between"/></c:valAx>`;
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:lang val="zh-CN"/><c:chart>${title}<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${body}</c:plotArea>${chart.type==='doughnut'?'<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>':''}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000"><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr></c:chartSpace>`;
}
const anchor=value=>`<xdr:col>${value.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${value.row}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;
async function addReportCharts(filename,charts=[],{assertCurrent}={}) {
  if(!charts.length)return;
  assertCurrent?.();
  const unzipper=require('../vendor/ai-runtime/node_modules/unzipper'),archiver=require('../vendor/ai-runtime/node_modules/archiver');
  const directory=await unzipper.Open.file(filename),existing=new Map(directory.files.map(entry=>[entry.path,entry]));
  const read=async name=>{const entry=existing.get(name);if(!entry)throw Error('工作簿缺少 '+name);if(entry.uncompressedSize>4*1024*1024)throw Error('汇总工作表超出图表处理范围。');return (await entry.buffer()).toString('utf8');};
  if(existing.has('xl/drawings/drawing1.xml'))throw Error('日报图表位置已被占用。');
  const replacements=new Map();
  const sheet=await read('xl/worksheets/sheet1.xml');
  replacements.set('xl/worksheets/sheet1.xml',sheet.replace('</worksheet>','<drawing r:id="rIdReportCharts"/></worksheet>'));
  let types=await read('[Content_Types].xml');
  types=types.replace('</Types>',`<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>${charts.map((_,index)=>`<Override PartName="/xl/charts/chart${index+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`).join('')}</Types>`);
  replacements.set('[Content_Types].xml',types);
  const sheetRels='xl/worksheets/_rels/sheet1.xml.rels',relationship='<Relationship Id="rIdReportCharts" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>';
  replacements.set(sheetRels,existing.has(sheetRels)?(await read(sheetRels)).replace('</Relationships>',relationship+'</Relationships>'):`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${relationship}</Relationships>`);
  replacements.set('xl/drawings/drawing1.xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="${A}">${charts.map((chart,index)=>`<xdr:twoCellAnchor><xdr:from>${anchor(chart.from)}</xdr:from><xdr:to>${anchor(chart.to)}</xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${index+1}" name="日报图表 ${index+1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdChart${index+1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`).join('')}</xdr:wsDr>`);
  replacements.set('xl/drawings/_rels/drawing1.xml.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${charts.map((_,index)=>`<Relationship Id="rIdChart${index+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${index+1}.xml"/>`).join('')}</Relationships>`);
  charts.forEach((chart,index)=>replacements.set(`xl/charts/chart${index+1}.xml`,chartXml(chart,index)));
  const temporary=filename+'.charts-'+crypto.randomUUID(),archive=archiver('zip',{zlib:{level:6}}),output=fs.createWriteStream(temporary,{flags:'wx'});
  const writing=pipeline(archive,output);writing.catch(()=>{});
  try {
    for(const entry of directory.files)if(entry.type!=='Directory') {
      assertCurrent?.();
      archive.append(replacements.has(entry.path)?replacements.get(entry.path):entry.stream(),{name:entry.path});
    }
    for(const [name,content] of replacements)if(!existing.has(name))archive.append(content,{name});
    await Promise.all([archive.finalize(),writing]);assertCurrent?.();fs.renameSync(temporary,filename);
  } catch(error) {archive.abort();output.destroy();await writing.catch(()=>{});try{fs.unlinkSync(temporary);}catch{}throw error;}
}
module.exports={addReportCharts,chartXml};
