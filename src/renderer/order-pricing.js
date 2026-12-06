function orderPricingEditable(order = null) {
  return moneyV2() && state.data.settings?.orderPricingVersion===2 && isSystemAdminRoleRecord(currentRole()) && !onboardingSandboxActive()
    && (!order || (!order.deletedAt && !order.voidedAt && !order.collectionProcessed && !order.collectionProcessedAt
      && !order.financialEffective && !order.financialActive && !Number(order.paidAmount || 0) && !(order.paymentRecords || []).length));
}

function captureOrderPricingContext() {
  const userId=state.currentUser?.id, generation=state.data.settings?.ledgerGeneration;
  const epoch=window.BusinessMoneyProtocol?.contextEpoch;
  return ()=>state.currentUser?.id===userId && state.data.settings?.ledgerGeneration===generation
    && window.BusinessMoneyProtocol?.contextEpoch===epoch;
}

async function sendOrderPricingMutation(action,payload,meta) {
  const isCurrent=captureOrderPricingContext();
  const assertCurrent=()=>{if(!isCurrent())throw Object.assign(new Error('登录或账本已变化，请重新打开订单。'),{code:'MONEY_RESPONSE_STALE'});};
  try{const result=await window.desktopAPI.mutateDatabase({action,payload,meta});assertCurrent();return result;}
  catch(original) {
    if(!isCurrent() || original?.code==='MONEY_RESPONSE_STALE')throw original;
    if(!payload.operationId || payload.pricing===undefined)throw original;
    // The receipt query is serialized behind pending writes in the main process.
    // A missing response is not proof that the transaction rolled back.
    let receipt;
    try{receipt=await window.desktopAPI.queryDatabaseDetail({module:'orderPricingOperation',action,operationPayload:payload});}
    catch {throw original;}
    assertCurrent();
    if(!receipt.row?.committed)throw original;
    return {revision:receipt.appRevision,result:receipt.row,delta:{orders:{upsert:[receipt.row.order]},goods:{upsert:receipt.row.goods || []}}};
  }
}

function orderPricingEvidenceHtml(order, {print = false} = {}) {
  if (order?.pricingVersion !== 2) return '';
  const code = documentCurrencyCode(order), money = value => currencyMoneyFor(value,code);
  return `<section class="order-pricing-evidence${print ? ' print-pricing-evidence' : ''}">
    <h3>本单成交依据</h3><p>优惠前 ${money(order.originalAmount)} − 商品优惠 ${money(order.itemDiscountAmount)} − 整单优惠 ${money(order.orderDiscountAmount)} ＝ 应付本金 <strong>${money(order.orderAmount)}</strong></p>
    <div class="sheet-table-wrap"><table class="sheet-table"><thead><tr><th>商品</th><th>尺寸 / 颜色</th><th>基准单价</th><th>议定单价</th><th>数量</th><th>行价小计</th><th>整单优惠分摊</th><th>净成交额</th></tr></thead>
      <tbody>${sortedOrderLineItems(order.items || []).map(item=>`<tr><td>${escapeHtml(orderLineDisplayName(item))}</td><td>${escapeHtml(item.size || '')} / ${escapeHtml(item.color || '')}</td><td>${money(item.baseUnitPrice)}</td><td>${money(item.unitPrice)}</td><td>${item.quantity}</td><td>${money(item.linePriceAmount)}</td><td>${money(item.orderDiscountAllocated)}</td><td><strong>${money(item.amount)}</strong></td></tr>`).join('')}</tbody></table></div>
    <p class="muted">定价第 ${Number(order.pricingRevision || 1)} 次确认。退货按原行净成交额累计分摊；优惠不属于收款。</p></section>`;
}

function orderPricingPreviewHtml(preview) {
  const code=preview.currencyCode, money=value=>currencyMoneyFor(value ?? 0,code);
  const totals=[['originalAmount','优惠前金额'],['itemDiscountAmount','商品优惠'],['orderDiscountAmount','整单优惠'],['orderAmount','最终应付']];
  return '<h3>核对本单成交价</h3><dl class="pricing-totals">'
    + totals.map(([key,label])=>'<div'+(key==='orderAmount'?' class="pricing-total-final"':'')+'><dt>'+label+'</dt><dd data-pricing-total="'+key+'">'+money(preview[key])+'</dd></div>').join('')
    + '</dl><dl class="pricing-estimates"><div><dt>客户佣金估算</dt><dd>'+money(preview.commissionEstimate?.earnedAmount)+'</dd></div>'
    + '<div><dt>销售提成估算</dt><dd>'+money(preview.salesCommission)+'</dd></div>'
    + '<div><dt>预计现金收款</dt><dd>'+money(preview.commissionEstimate?.suggestedCashAmount)+'</dd></div></dl>'
    + '<p class="pricing-help">'+escapeHtml(preview.estimateNotice || '')+' 月阶梯、满额奖励及按件组件按原规则执行，优惠可能改变档位和奖励。</p>'
    + (preview.notices?.length ? '<p class="warning pricing-help">比例定价已按币种业务规则取整，请核对议定单价及最终应付金额。</p>' : '')
    + '<details class="pricing-breakdown"><summary>查看商品净额与优惠分摊</summary>'
    + orderPricingEvidenceHtml({...preview,pricingRevision:Number(preview.pricingRevision || 0)+1})+'</details>';
}

// This panel only carries instructions and the server's confirmed fingerprint.
// It never computes or grants a price itself. A changed draft invalidates it.
function createOrderPricingPanel({order = null, getRequest, watch = dom.modalBody, expanded = false}) {
  const node=document.createElement('details'); node.className='order-pricing-panel full'; node.open=expanded;
  node.dataset.previewState='idle';
  node.innerHTML='<summary>本单优惠<span class="pricing-summary-note">'+(order?.itemDiscountAmount || order?.orderDiscountAmount ? '已有优惠 · 点击查看或调整' : '默认无额外优惠 · 点击展开设置')+'</span></summary>'
    + '<div class="pricing-content"><p class="pricing-help">先设置商品优惠，再设置整单优惠。预览成交价后，填写原因并确认。</p>'
    + '<section class="pricing-section"><h3>商品优惠</h3><div class="pricing-lines"></div></section>'
    + '<section class="pricing-section"><h3>整单优惠</h3><div class="pricing-order-inputs">'
    + '<div class="pricing-order-field"><label>整单优惠方式</label><div data-pricing-slot="order-kind"></div></div>'
    + '<div class="pricing-order-field"><label for="pricing-order-value" data-pricing="order-value-label">优惠数值</label>'
    + '<div class="pricing-value-control"><input id="pricing-order-value" data-pricing="order-value" type="text" inputmode="decimal"><span data-pricing="order-unit"></span></div></div></div>'
    + '<p class="pricing-help" data-pricing="rules"></p></section>'
    + '<div class="pricing-actions"><button type="button" class="primary" data-pricing="preview">预览优惠</button>'
    + '<button type="button" class="ghost" data-pricing="reset">恢复本单基准价</button><span data-pricing="status" role="status">待预览</span></div>'
    + '<div class="pricing-review"><div class="pricing-result" data-pricing="result" aria-live="polite" tabindex="-1">设置好优惠后，点击“预览优惠”查看最终应付金额。</div>'
    + '<div class="pricing-approval" hidden><label for="pricing-reason">改价原因<span class="pricing-required">必填</span></label>'
    + '<textarea id="pricing-reason" data-pricing="reason" maxlength="500" rows="2" placeholder="例如：本次采购议价、客户促销优惠"></textarea>'
    + '<label class="pricing-confirm"><input type="checkbox" data-pricing="confirm" disabled>我已核对成交金额、优惠分摊及佣金估算</label></div></div></div>';
  const owner=state.modal, contextCurrent=captureOrderPricingContext(), code=documentCurrencyCode(order || {});
  let pending=0, preview=null, approvedRequest='', operationId='', active=false, reset=false, pricingEdited=false;
  const choices=new Map(), lines=node.querySelector('.pricing-lines');
  const priorItem=item=>{
    const id=item.lineId || item.sourceOrderLineId;
    const identified=id ? (order?.items || []).find(row=>row.lineId===id) : null;
    if(identified) return identified;
    const matching=(order?.items || []).filter(row=>Number(row.goodsId)===Number(item.goodsId));
    return matching.length===1 ? matching[0] : null;
  };
  const lineKey=item=>{
    const prior=priorItem(item);
    return String(item.pricingKey || prior?.pricingKey || item.lineId || prior?.lineId || 'goods:'+item.goodsId);
  };
  for(const item of order?.items || []) {
    const rule=order.pricingInstructions?.lines?.find(row=>row.pricingKey===item.pricingKey || row.lineId===item.lineId || row.goodsId===item.goodsId);
    if(rule) choices.set(lineKey(item),rule);
  }
  const orderKind=createSmartSelect({ariaLabel:'整单优惠方式',className:'pricing-kind-select',value:order?.pricingInstructions?.order?.kind || '',options:[
    {value:'',label:'不加整单优惠',description:'只应用上方的商品优惠'},
    {value:'amount',label:'固定金额优惠',description:'在商品优惠后，再减去指定金额'},
    {value:'pay-rate',label:'折后比例（%）',description:'按商品优惠后的金额打折，90 表示九折'}
  ]});
  orderKind.__smartNativeMirror.dataset.pricing='order-kind';
  node.querySelector('[data-pricing-slot="order-kind"]').appendChild(orderKind);
  const orderValue=node.querySelector('[data-pricing="order-value"]');
  orderValue.value=order?.pricingInstructions?.order?.value ?? '';
  const confirm=node.querySelector('[data-pricing="confirm"]'), output=node.querySelector('[data-pricing="result"]');
  const approval=node.querySelector('.pricing-approval'), review=node.querySelector('.pricing-review');
  const previewButton=node.querySelector('[data-pricing="preview"]'), resetButton=node.querySelector('[data-pricing="reset"]');
  const status=node.querySelector('[data-pricing="status"]');
  node.querySelector('[data-pricing="rules"]').textContent=code==='NGN'
    ? '折后比例 90 表示九折。NGN 单价与整单优惠按百元规则核对，比例取整会在预览中提示。'
    : '折后比例 90 表示九折。金额按本单币种精度核对，比例取整会在预览中提示。';
  const current=()=>node.isConnected && owner===state.modal && contextCurrent();
  const setBusy=busy=>{
    previewButton.disabled=busy; resetButton.disabled=busy;
    previewButton.textContent=busy ? '正在预览…' : '预览优惠';
    output.setAttribute('aria-busy',String(busy));
  };
  const syncOrderValue=()=>{
    const proportion=orderKind.value==='pay-rate';
    orderValue.disabled=!orderKind.value;
    node.querySelector('[data-pricing="order-value-label"]').textContent=proportion ? '折后比例' : '整单优惠金额';
    node.querySelector('[data-pricing="order-unit"]').textContent=proportion ? '%' : code;
    orderValue.placeholder=!orderKind.value ? '无需填写' : proportion ? '例如 90，表示九折' : '输入整单减免金额';
  };
  const syncLineValue=row=>{
    const kind=row.__pricingKind.value, input=row.querySelector('[data-pricing="line-value"]');
    const proportion=kind==='pay-rate';
    input.disabled=!kind;
    input.placeholder=!kind ? '无需填写' : proportion ? '例如 90' : kind==='unit-price' ? '输入成交单价' : '输入每件减价';
    row.querySelector('.pricing-value-unit').textContent=proportion ? '%' : code;
    row.querySelector('.pricing-input-hint').textContent=proportion ? '90 表示九折' : kind==='unit-reduction' ? '每件商品减去此金额' : kind==='unit-price' ? '本单每件商品的成交价' : '按本单基准价成交';
  };
  const readChoices=()=>{
    for(const row of lines.querySelectorAll('[data-pricing-goods]')) choices.set(row.dataset.pricingKey,{
      kind:row.__pricingKind.value,value:row.querySelector('[data-pricing="line-value"]').value.trim()});
  };
  const instructions=()=>{
    readChoices();
    if(reset) return {reset:true};
    const items=getRequest().items || order?.items || [];
    return {lines:items.map(item=>({item,key:lineKey(item),rule:choices.get(lineKey(item))})).filter(row=>row.rule?.kind)
      .map(({item,key,rule})=>({...rule,...(key.startsWith('goods:')?{goodsId:Number(item.goodsId)}:{pricingKey:key})})),
      order:orderKind.value ? {kind:orderKind.value,value:orderValue.value.trim()} : null};
  };
  const request=()=>({...getRequest(),pricing:instructions()});
  const invalidate=(message='商品、数量、客户或优惠已变化，请重新预览。')=>{
    pending++; preview=null; approvedRequest=''; operationId=''; confirm.checked=false; confirm.disabled=true; setBusy(false);
    node.dataset.previewState=active ? 'invalid' : 'idle'; status.textContent=active ? '需要重新预览' : '待预览';
    if(active) output.textContent=message;
  };
  const drawLines=()=>{
    readChoices();
    const items=getRequest().items || order?.items || [];
    disposeSmartControls(lines);
    if(!items.length) {lines.innerHTML='<p class="pricing-empty">请先在上方添加商品，再设置优惠。</p>';return;}
    lines.innerHTML='<div class="sheet-table-wrap"><table class="sheet-table"><thead><tr><th>商品</th><th>数量</th><th>基准单价</th><th>商品优惠方式</th><th>优惠数值</th></tr></thead><tbody>'
      + items.map(item=>{
        const goods=state.data.goods.find(goods=>Number(goods.id)===Number(item.goodsId));
        const name=item.itemName ? orderLineDisplayName(item) : goodsFullDisplayName(goods || item);
        const prior=priorItem(item);
        const base=prior?.baseUnitPrice ?? prior?.unitPrice ?? item.baseUnitPrice ?? goods?.price ?? item.unitPrice;
        return '<tr data-pricing-goods="'+Number(item.goodsId)+'" data-pricing-key="'+escapeHtml(lineKey(item))+'">'
          + '<td><strong class="pricing-product-name">'+escapeHtml(name)+'</strong><small class="pricing-product-variant">'+escapeHtml(item.size || '')+' / '+escapeHtml(item.color || '')+'</small></td>'
          + '<td>'+Number(item.quantity)+'</td><td class="pricing-base-price">'+(base===undefined ? '预览时核对' : currencyMoneyFor(base,code))+'</td>'
          + '<td class="pricing-kind-cell"></td><td><div class="pricing-value-control"><input data-pricing="line-value" aria-label="商品优惠金额或比例" type="text" inputmode="decimal"><span class="pricing-value-unit"></span></div><small class="pricing-input-hint"></small></td></tr>';
      }).join('')+'</tbody></table></div>';
    for(const row of lines.querySelectorAll('[data-pricing-goods]')) {
      const rule=choices.get(row.dataset.pricingKey);
      row.__pricingKind=createSmartSelect({ariaLabel:'商品优惠方式',className:'pricing-kind-select',value:rule?.kind || '',options:[
        {value:'',label:'保留基准价',description:'使用本单原来的基准单价'},
        {value:'unit-price',label:'直接设置单价',description:'填写本单议定的每件成交价'},
        {value:'unit-reduction',label:'每件减价',description:'从每件商品的基准价中减去指定金额'},
        {value:'pay-rate',label:'折后比例（%）',description:'按本单基准单价打折，90 表示九折'}
      ]});
      row.querySelector('.pricing-kind-cell').appendChild(row.__pricingKind);
      row.querySelector('[data-pricing="line-value"]').value=rule?.value ?? '';
      syncLineValue(row);
    }
  };
  const outsideChanged=event=>{
    if(node.contains(event.target) || event.target.closest('[data-key="remark"]')) return;
    invalidate();
    if(node.open) drawLines();
  };
  const insideChanged=event=>{
    if(['reason','confirm'].includes(event.target.dataset.pricing)) return;
    pricingEdited=true;
    reset=false; invalidate();
    if(event.target===orderKind || orderKind.contains(event.target)) syncOrderValue();
    const row=event.target.closest('[data-pricing-goods]');
    if(row) syncLineValue(row);
  };
  watch.addEventListener('input',outsideChanged); watch.addEventListener('change',outsideChanged);
  node.addEventListener('input',insideChanged); node.addEventListener('change',insideChanged);
  node.addEventListener('toggle',()=>{if(node.open && current()) drawLines();});
  syncOrderValue();
  async function runPreview(cancel=false) {
    active=true; invalidate(); reset=cancel;
    if(cancel) {
      choices.clear(); orderKind.value=''; orderValue.value=''; syncOrderValue();
      disposeSmartControls(lines); lines.replaceChildren();
    }
    drawLines(); const own=++pending;
    try {
      const body=request(), signature=JSON.stringify(body);
      setBusy(true); node.dataset.previewState='loading'; status.textContent='正在核对成交价…';
      output.textContent='正在核对商品基准价、优惠分摊与佣金估算…';
      const result=await window.desktopAPI.queryDatabaseDetail({module:'orderPricingPreview',...body});
      if(!current() || own!==pending) return;
      if(JSON.stringify(request())!==signature) {invalidate('订单内容已变化，本次预览已失效，请重新预览。');return;}
      preview=result.row; approvedRequest=signature; operationId=crypto.randomUUID();
      output.innerHTML=orderPricingPreviewHtml(preview);
      confirm.disabled=false; approval.hidden=false;
      node.dataset.previewState='ready'; status.textContent='预览已更新，请核对并确认';
      review.scrollIntoView({block:'nearest',behavior:'auto'});
    } catch(error) {
      if(current() && own===pending) {
        preview=null; node.dataset.previewState='error'; status.textContent='预览未完成，请检查输入';
        output.textContent=error.message || String(error); output.scrollIntoView({block:'nearest',behavior:'auto'});
      }
    } finally {if(current() && own===pending) setBusy(false);}
  }
  previewButton.onclick=()=>runPreview(false); resetButton.onclick=()=>runPreview(true);
  const cleanup=state.modal.cleanup;
  state.modal.cleanup=()=>{pending++;watch.removeEventListener('input',outsideChanged);watch.removeEventListener('change',outsideChanged);cleanup?.();};
  return {node,isCurrent:current,isContextCurrent:contextCurrent,getConfirmation() {
    if(!active) {
      if(pricingEdited) {
        const draft=instructions();
        const priorDiscount=order?.pricingInstructions?.order?.kind || order?.pricingInstructions?.lines?.some(rule=>rule.kind);
        if(draft.lines.length || draft.order || priorDiscount) throw new Error('优惠已设置，请先预览并确认后再保存。');
      }
      return null;
    }
    const reason=node.querySelector('[data-pricing="reason"]').value.trim();
    if(!current() || !preview || approvedRequest!==JSON.stringify(request()) || !confirm.checked) throw new Error('请重新预览并勾选确认本单优惠。');
    if(!reason) throw new Error('请填写本次改价原因。');
    return {pricing:JSON.parse(approvedRequest).pricing,reason,operationId,previewFingerprint:preview.previewFingerprint,
      expectedDatabaseRevision:preview.databaseRevision,preview};
  }};
}

async function openOrderPricingDialog(row) {
  const isCurrent=captureModalReadOwner();
  const order=await documentDetailRowFromDatabase({entity:'orders'},row);
  if(!isCurrent()) return;
  if(!order || !orderPricingEditable(order)) return showToast('仅系统管理员可修改从未发生收款、抵扣或财务处理的订单。');
  openModal('本单优惠',[],{}); document.querySelector('.modal')?.classList.add('order-modal');
  const panel=createOrderPricingPanel({order,expanded:true,getRequest:()=>({businessNo:order.orderNo})}); dom.modalBody.appendChild(panel.node);
  $('modalSave').textContent='确认保存本单优惠';
  state.modal.onSave=async()=>{
    try {
      const confirmation=panel.getConfirmation();
      if(!confirmation) return showToast('请先预览本单优惠。');
      const {preview,...payload}=confirmation;
      const result=await sendOrderPricingMutation('desktop-order-pricing-save',{orderNo:order.orderNo,...payload},{baseRevision:Number(state.data.__revision || 0)});
      if(!panel.isContextCurrent())return;
      if(Number(result?.revision || 0)<Number(state.data.__revision || 0)) await scheduleBootstrapReconciliation('order-pricing-late-response');
      else applyDatabaseMutationResult(result);
      if(!panel.isCurrent()) {if(!state.modal && panel.isContextCurrent()) await renderTableAndStats();return;}
      closeModal(); await renderTableAndStats(); showToast('本单成交价已更新，商品价目和库存保持原样。');
    } catch(error){if(panel.isCurrent())showToast(error.message || String(error));}
  };
}

async function openOrderPricingHistory(order) {
  openModal('本单优惠历史',[],{}); $('modalSave').classList.add('hidden');
  const owner=state.modal; let requestId=0;
  async function load(page) {
    const id=++requestId;
    try {
      const result=await window.desktopAPI.queryDatabaseList({module:'orderPricingHistory',businessNo:order.orderNo,page,pageSize:20});
      if(state.modal!==owner || id!==requestId) return;
      dom.modalBody.innerHTML=`<table class="sheet-table"><thead><tr><th>时间</th><th>管理员</th><th>原因</th><th>原本金</th><th>确认后本金</th></tr></thead><tbody>${result.rows.map(row=>`<tr><td>${escapeHtml(formatDateTime(row.createdAt))}</td><td>${escapeHtml(row.actorName)}</td><td>${escapeHtml(row.reason)}</td><td>${currencyMoneyFor(row.priorAmount,row.currencyCode)}</td><td>${currencyMoneyFor(row.nextAmount,row.currencyCode)}</td></tr>`).join('') || '<tr><td colspan="5">暂无本单优惠记录</td></tr>'}</tbody></table><div class="sheet-actions"><button data-history="prev" ${page===1?'disabled':''}>上一页</button><span>第 ${page} / ${result.pageCount} 页</span><button data-history="next" ${page>=result.pageCount?'disabled':''}>下一页</button></div>`;
      dom.modalBody.querySelector('[data-history="prev"]').onclick=()=>load(page-1); dom.modalBody.querySelector('[data-history="next"]').onclick=()=>load(page+1);
    }catch(error){if(state.modal===owner && id===requestId) dom.modalBody.textContent=error.message || String(error);}
  }
  await load(1);
}
