/* Local review artifacts only. Business activation remains in the maintenance coordinator. */
async function openMoneyMigrationReviewWorkspace(options = {}) {
  let advancedMode = options.advanced === true;
  openModal(advancedMode ? '金额升级高级核对' : '账本升级准备', [], {});
  const owner = state.modal, user = state.currentUser;
  const modal = document.querySelector('.modal');
  modal?.classList.add('money-migration-modal');
  $('modalSave').classList.add('hidden');
  $('modalCancel').textContent = '关闭并保留进度';
  const host = document.createElement('section'); host.className = 'money-migration-review';
  const progress = document.createElement('p'); progress.className = 'money-review-progress'; progress.setAttribute('role', 'status'); progress.hidden = true;
  const errorPanel=el('div','money-review-notice warning');errorPanel.setAttribute('role','alert');errorPanel.hidden=true;
  const content = document.createElement('div'); host.append(progress,errorPanel,content); dom.modalBody.append(host);
  let task = null, busy = false, sequence = 0, filter = {kind:'all', table:'', status:'all'};
  const drafts = new Map();
  const current = () => state.modal === owner && state.currentUser === user;
  owner.cleanup = () => { sequence++; modal?.classList.remove('money-migration-modal','money-upgrade-simple'); disposeSmartControls(host); };
  const names = {
    sales_order:'销售订单', sales_order_item:'订单商品', order_payment:'付款记录', order_payment_item_allocation:'付款分摊', order_payment_tender:'收款方式',
    return_order:'退货单', return_order_item:'退货商品', customer:'客户账户', goods:'商品', goods_price_history:'商品价格历史',
    sales_representative:'销售代表', sales_rep_salary_history:'底薪历史', financial_adjustment:'历史调整单',
    finance_transaction_allocation:'资金流水分摊', sampleRecords:'样品单展示', sample_record:'样品单', sample_record_item:'样品商品',
    inventoryMoves:'库存单展示', inventory_move:'库存单', inventory_move_item:'库存商品'
  };
  const issues = {
    MONEY_CURRENCY_REVIEW_REQUIRED:['缺少历史币种', '核对原始凭证后选择币种；相同币种的记录可以批量确认。'],
    MONEY_EMBEDDED_SNAPSHOT_CONFLICT:['商品明细与历史快照不一致', '先核对差异。已知金额的兼容快照可以按权威账本重建；身份或费率冲突仍须处理。'],
    MONEY_PRESENTATION_SNAPSHOT_CONFLICT:['展示快照与账本不一致', '核对账本值和展示快照；重建仅更新候选副本中的兼容快照。'],
    MONEY_PAYMENT_SNAPSHOT_CONFLICT:['付款快照不一致', '付款流水与订单内的付款副本不同；按账本核对后重建兼容快照。'],
    MONEY_PAYMENT_SQL_CONFLICT:['付款金额与快照不一致', '关系账本为准，核对下方原值后，可在候选副本中重建兼容快照。'],
    MONEY_SQL_SNAPSHOT_CONFLICT:['金额字段与快照不一致', '关系账本为准，核对下方原值后，可在候选副本中重建兼容快照。'],
    MONEY_FIELD_REVIEW_REQUIRED:['发现尚未识别的历史金额字段', '需要补充此旧字段的迁移规则；不能选择币种或忽略检查来跳过。'],
    MONEY_RECONCILIATION_REVIEW_REQUIRED:['身份、币种或历史费率仍有冲突', '这些差异不能通过重建快照或批量币种确认跳过。核对下方来源后处理原始记录，再重新检查。'],
    MONEY_LEGACY_PAYMENT_LEDGER_REFERENCE:['佣金台账仍引用旧付款记录', '需要核对原付款及台账的来源关联；此问题不能通过统一选择币种来解决。'],
    MONEY_LEGACY_PAYMENT_LEDGER_AMOUNT:['付款与佣金台账金额不一致', '双方都是历史关系数据，程序不会任选一方覆盖。请保留原始凭证并核对付款分摊、佣金权益及差额。'],
    MONEY_LEGACY_PAYMENT_LEDGER_MISSING:['付款缺少唯一有效佣金台账', '先核对付款与佣金权益的原始来源；不能补造台账或跳过校验。'],
    MONEY_PRESENTATION_IDENTITY_CONFLICT:['记录身份无法唯一对应', '需要检查单据编号或重复记录；不能按金额猜测对应关系。'],
    MONEY_RETURN_ACCOUNT_REVIEW_REQUIRED:['退货余额需要分币种核对', '先在历史检查与修复中完成分币种退货账户核对，再新建升级任务。']
  };
  const fieldNames = {commission_earned:'已计佣金',commissionEarned:'已计佣金',commission_deferred:'递延佣金',commissionDeferred:'递延佣金',
    commission_reversal:'退货冲减佣金',commissionReversal:'退货冲减佣金',commission_recovery:'佣金追回',commissionRecovery:'佣金追回',
    commission_auto_deduction:'本次佣金抵扣',commission_wallet_credit:'佣金转入余额',commission_recovery_applied:'抵消佣金追偿',
    commission_balance_deduction:'佣金余额抵扣','ledger.earned_amount':'佣金台账渠道合计',
    commission_event_key:'佣金事件标识',order_id:'原订单编号',currencyCode:'历史币种',id:'付款编号',
    base_salary:'底薪',before_price:'变更前价格',after_price:'变更后价格'};
  issues.MONEY_PAYMENT_LEDGER_REFERENCE_REVIEW_REQUIRED=issues.MONEY_LEGACY_PAYMENT_LEDGER_REFERENCE;
  issues.MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED=issues.MONEY_LEGACY_PAYMENT_LEDGER_AMOUNT;
  issues.MONEY_PAYMENT_LEDGER_MISSING_REVIEW_REQUIRED=issues.MONEY_LEGACY_PAYMENT_LEDGER_MISSING;
  const count = value => Number.isSafeInteger(Number(value)) ? Number(value).toLocaleString() : '0';
  function el(tag, className, text) { const node = document.createElement(tag); if(className)node.className=className; if(text!==undefined)node.textContent=String(text); return node; }
  function btn(text, action, className='ghost') { const node=el('button',className,text);node.type='button';node.onclick=()=>{if(!busy&&current())return action();};return node; }
  function choice(label, options, value='', onchange) {
    const control=createSmartSelect({ariaLabel:label,value,options});
    if(onchange)control.onchange=()=>{if(!busy&&current())onchange(control.value);};
    return control;
  }
  function clear() { disposeSmartControls(content); content.replaceChildren(); }
  async function perform(action, label='正在处理，请稍候…') {
    if(busy||!current())return;
    busy=true;const ticket=++sequence;errorPanel.hidden=true;progress.textContent=label;progress.hidden=false;content.inert=true;host.setAttribute('aria-busy','true');
    try { const result=await action();if(current()&&ticket===sequence)return result; }
    catch(error) { if(current()&&ticket===sequence){errorPanel.replaceChildren(el('strong','','本次操作遇到问题，请重新读取任务核对执行状态。'),el('p','',error.message||String(error)));errorPanel.hidden=false;errorPanel.scrollIntoView({block:'nearest'});showToast(error.message||String(error),{tone:'error',duration:7000});} }
    finally { if(current()&&ticket===sequence){busy=false;progress.hidden=true;content.inert=false;host.removeAttribute('aria-busy');} }
  }
  function summary(value) {
    return value.summary || {pendingCurrencyCount:(value.issues||[]).filter(row=>row.code==='MONEY_CURRENCY_REVIEW_REQUIRED'&&!row.selectedCurrency).length,
      currencyIssueCount:(value.issues||[]).filter(row=>row.code==='MONEY_CURRENCY_REVIEW_REQUIRED').length,
      otherIssueCount:(value.issues||[]).filter(row=>row.code!=='MONEY_CURRENCY_REVIEW_REQUIRED').length,confirmedCount:value.confirmedCount||0,groups:[]};
  }
  async function read(page=1) {
    if(!task)return;
    const result=await perform(()=>desktopAPI.moneyMigrationRead({taskId:task.taskId,page,filter}),'正在读取核对记录…');
    if(result)renderTask(result);
  }
  async function prepareTask(value) {
    const prepared=await perform(async()=>{
      if(typeof desktopAPI.moneyMigrationPrepare!=='function')throw new Error('当前程序尚未加载升级准备功能，请重新启动最新版。');
      const result=await desktopAPI.moneyMigrationPrepare({taskId:value.taskId,taskRevision:value.taskRevision});
      if(!current())return;
      if(!advancedMode&&!result.candidateReady&&Number(summary(result).pendingCurrencyCount)===0&&Number(summary(result).otherIssueCount)>0) {
        filter={kind:'conflict',table:'',status:'all'};
        return desktopAPI.moneyMigrationRead({taskId:result.taskId,page:1,filter});
      }
      return result;
    },'正在检查兼容性并准备新版账本…');
    if(prepared)renderTask(prepared);
    return prepared;
  }
  async function createPreparedTask() {
    const created=await perform(()=>desktopAPI.moneyMigrationCreate(),'正在保存账本副本并检查…');
    if(created&&current()){task=created;await prepareTask(created);}
  }
  async function afterSaved(value) {
    if(!advancedMode&&value.purpose!=='backup-restore')return prepareTask(value);
    renderTask(value);if(filter.kind!=='all'||filter.table||filter.status!=='all')await read(1);
  }
  function changeMode(advanced, value=task) {
    if(drafts.size)return showToast('请先保存已选币种，再切换核对方式。');
    advancedMode=advanced;
    modal?.classList.toggle('money-upgrade-simple',!advanced);
    const title=document.getElementById('modalTitle');if(title)title.textContent=advanced?'金额升级高级核对':'账本升级准备';
    if(value)renderTask(value);else listTasks();
  }
  async function saveDrafts() {
    if(!drafts.size)return showToast('请先选择需要确认的币种。');
    const result=await perform(()=>desktopAPI.moneyMigrationSave({taskId:task.taskId,taskRevision:task.taskRevision,resolutions:Object.fromEntries(drafts)}),'正在保存币种确认并重新检查…');
    if(result){drafts.clear();await afterSaved(result);}
  }
  async function bulk(currencyCode, table=filter.table||'') {
    if(!currencyCode)return showToast('请先选择币种，并根据原始凭证确认适用范围。');
    if(drafts.size)return showToast('请先保存已选币种，再执行跨页批量确认。');
    const checked=await perform(()=>desktopAPI.moneyMigrationRead({taskId:task.taskId,bulkPreview:{currencyCode,table}}),'正在核对跨页批量范围…');
    if(!checked||!current())return;
    const preview=checked.bulkPreview;
    if(!preview?.count)return showToast('此范围没有尚未确认的币种记录。');
    if(!await appConfirm(`范围：${names[preview.table]||'全部记录类型'}\n待确认：${count(preview.count)} 项（包含其他页）\n确认币种：${preview.currencyCode}\n\n请确认这些记录的原始凭证均使用此币种。已经确认的币种及单条例外会保留；不会处理金额冲突，也不会启用新账本。`,{title:'确认批量历史币种',okText:`确认 ${count(preview.count)} 项`})||!current())return;
    const result=await perform(()=>desktopAPI.moneyMigrationSave({taskId:checked.taskId,taskRevision:checked.taskRevision,bulk:{...preview,confirmed:true}}),'正在批量保存并重新检查…');
    if(result){await afterSaved(result);if(advancedMode)await read(1);}
  }
  async function reconcile() {
    if(drafts.size)return showToast('请先保存已选币种，再核对兼容快照。');
    const reason=reasonInput.value.trim();
    if(!reason)return showToast('请填写本次核对原因。');
    if(!reconcileCheck.checked)return showToast('请先核对差异并勾选确认。');
    if(!await appConfirm('将以 SQLite 关系账本中的已有金额重建候选副本的兼容快照。\n\n不修改原账本金额、费率、库存和封存来源，不采用旧 JSON 覆盖账本。身份、币种、费率和未知金额字段冲突仍会阻止升级。\n\n本次确认会与核对原因、来源指纹一起保存。完成后仍须生成候选并通过维护检查，才可启用。',{title:'确认按账本重建兼容快照',okText:'保存确认并重检'})||!current())return;
    const result=await perform(()=>desktopAPI.moneyMigrationSave({taskId:task.taskId,taskRevision:task.taskRevision,reconcile:{confirmed:true,reason,reviewFingerprint:task.reviewFingerprint,sourceChecksum:task.sourceChecksum}}),'正在重建候选兼容快照并核对…');
    if(result){renderTask(result);await read(1);}
  }
  let reasonInput, reconcileCheck;
  function renderTask(value) {
    modal?.classList.toggle('money-upgrade-simple',!advancedMode&&value.purpose!=='backup-restore');
    if(!advancedMode&&value.purpose!=='backup-restore')return renderSimpleTask(value);
    return renderAdvancedTask(value);
  }
  function renderUpgradeRequirements(value,parent) {
    for(const requirement of value.postUpgradeRequirements||[]) {
      const notice=el('div','money-review-notice warning money-review-requirements');notice.append(el('strong','','升级后的业务设置'));
      notice.append(el('p','',requirement.code==='COMMISSION_SETUP_CONFIRMATION_REQUIRED'?'请按当前币种明确确认佣金设置，历史费率和金额保留。可在升级前核对后重新准备，也可在升级后的首次业务前完成。':requirement.message||'请在升级后的首次业务前核对必要设置。'));
      if(requirement.code==='COMMISSION_SETUP_CONFIRMATION_REQUIRED'&&state.data.settings?.amountFormatVersion!==2)notice.append(btn('核对佣金设置',async()=>{
        const available=await perform(()=>desktopAPI.queryDatabaseList({module:'historicalRepairIssues',page:1,pageSize:1,filters:{search:'旧版客户佣金规则'}}),'正在检查当前币种的佣金设置入口…');
        if(!available||!current())return;const carryForward=(available.rows||[]).some(row=>row.kind==='commission-setup');
        closeModal();if(state.currentUser!==user)return;
        if(carryForward)return openHistoryRepairWorkbench({search:'旧版客户佣金规则',sourceRevision:available.sourceRevision,sourceGeneration:available.sourceGeneration});
        return setActive('commissionRuleManage');
      }));parent.append(notice);
    }
  }
  function renderSimpleTask(value) {
    if(!current())return;task=value;clear();
    const totals=summary(value),ready=Boolean(value.candidateReady),pending=Number(totals.pendingCurrencyCount)||0,blocked=Number(totals.otherIssueCount)||0;
    const head=el('div','money-review-heading');
    head.append(el('h3','',ready?'新版账本已准备好':pending?'确认历史币种后继续准备':blocked?'还有必要的历史差异需要处理':'继续准备新版账本'));
    head.append(el('p','money-review-caption','当前程序可以继续使用旧账本。升级准备保留原账本；只处理启用新版账本所必需的事项。'));
    content.append(head);
    const actions=el('div','money-review-toolbar');actions.append(btn('检查当前账本并重新准备',createPreparedTask),btn('高级核对',()=>changeMode(true)),btn('查看已保存进度',listTasks));content.append(actions);
    const preparation=value.compatibilityPreparation;
    if(preparation) {
      const notice=el('details','money-review-auto');notice.append(el('summary','','系统兼容处理记录'));
      notice.append(el('p','money-review-caption',Number(preparation.changeCount)>0?`系统已按可验证的原账本依据适配 ${count(preparation.changeCount)} 处兼容快照，保留历史台账金额、币种和规则。`:'系统已检查旧版兼容性，原账本金额和历史规则保留。'));
      content.append(notice);
    }
    if(ready) {
      const complete=el('div','money-review-ready');complete.append(el('strong','','兼容检查及新版账本校验已通过'));
      const counts=value.counts||{};complete.append(el('p','',`订单 ${count(counts.sales_order)} · 付款 ${count(counts.order_payment)} · 退货 ${count(counts.return_order)}`));
      renderUpgradeRequirements(value,complete);
      complete.append(el('p','money-review-caption','继续升级会暂停业务并打开维护窗口。管理员登录后核对升级摘要，再确认升级并启用。原账本备份保留。'));
      complete.append(btn('继续升级',()=>perform(()=>desktopAPI.moneyMigrationHandoff({taskId:value.taskId,taskRevision:value.taskRevision}),'正在安全停止业务并打开升级维护…'),'primary money-review-next'));
      content.append(complete);return;
    }
    if(pending) {
      const area=el('div','money-review-currency-group');area.append(el('h4','',`${count(pending)} 项历史记录需要确认币种`),el('p','money-review-caption','按原始凭证选择这一组记录使用的币种。已经确认的记录保留；使用不同币种的记录可在高级核对中分别选择。'));
      const group=choice('待确认币种的记录范围',[{value:'',label:`全部待确认记录（${count(pending)} 项）`},...(totals.groups||[]).filter(row=>Number(row.pending)>0).map(row=>({value:row.table,label:`${names[row.table]||row.table}（${count(row.pending)} 项）`}))]);
      const currency=choice('这组历史记录的币种',[{value:'',label:'按历史凭证选择币种'},...(value.currencies||[]).map(code=>({value:code,label:code}))]);
      area.append(group,currency,btn('确认这组币种并继续',()=>bulk(currency.value,group.value),'primary'),btn('分别选择记录币种',()=>changeMode(true)));content.append(area);
    }
    const hard=(value.issues||[]).filter(issue=>issue.code!=='MONEY_CURRENCY_REVIEW_REQUIRED'),groups=new Map();
    for(const issue of hard) {
      const key=JSON.stringify([issue.table||'',issue.id??'',issue.orderNo||issue.recordLabel||'']);
      if(!groups.has(key))groups.set(key,[]);groups.get(key).push(issue);
    }
    if(blocked) {
      content.append(el('p','money-review-notice warning',`还有 ${count(blocked)} 项业务差异需要处理。以下按本页记录合并显示；同一付款的已计和递延字段不会被当成两笔损失。`));
      const rows=el('div','money-review-rows');
      for(const entries of groups.values()) {
        const first=entries[0],article=el('article','money-review-row conflict'),rowHead=el('div','money-review-row-head');
        rowHead.append(el('span','money-review-tag',names[first.table]||'历史记录'),el('strong','',first.orderNo?`${first.orderNo} · 付款 ${first.id}`:first.recordLabel||first.id||'记录详情'));
        if(first.currencyCode)rowHead.append(el('span','money-review-tag',`币种 ${first.currencyCode}`));article.append(rowHead);
        const explanation=issues[first.code]||['历史依据需要核对','请查看该记录的原始凭证，处理后重新准备升级。'];article.append(el('h4','',explanation[0]),el('p','money-review-caption',first.message||explanation[1]));
        for(const issue of entries)if(issue.expectedValue!==undefined||issue.actualValue!==undefined) {
          const field=issue.field||issue.jsonField||issue.location||'',comparison=el('dl','money-review-comparison');
          if(fieldNames[field])article.append(el('p','',fieldNames[field]));
          const ledger=/^MONEY_(?:LEGACY_PAYMENT_LEDGER_|PAYMENT_LEDGER_)/.test(String(issue.code));
          for(const [label,amount]of [[ledger?'原佣金台账':'原账本依据',issue.expectedValue],[ledger?'旧付款记录':'待核对记录',issue.actualValue]]){const box=el('div','');box.append(el('dt','',label),el('dd','',amount===undefined?'缺失':amount===null?'空值':String(amount)));comparison.append(box);}article.append(comparison);
        }
        if(state.data.settings?.amountFormatVersion!==2&&(/^MONEY_(?:LEGACY_PAYMENT_LEDGER_|PAYMENT_LEDGER_)/.test(String(first.code))||first.code==='MONEY_RETURN_ACCOUNT_REVIEW_REQUIRED'))article.append(btn('处理这笔历史记录',()=>{
          const source={search:first.orderNo||first.recordLabel||'',sourceRevision:value.sourceRevision,sourceGeneration:value.sourceGeneration};closeModal();if(state.currentUser===user)return openHistoryRepairWorkbench(source);
        }));
        article.append(btn('查看完整核对依据',()=>{changeMode(true);filter={kind:'conflict',table:'',status:'all'};read(Number(value.page)||1);}));rows.append(article);
      }
      if(!hard.length)rows.append(el('p','money-review-caption',pending?'确认币种后会继续检查其余业务差异。':'请在高级核对中查看完整差异。'));content.append(rows);
      if(Number(value.pageCount)>1){const pages=el('div','money-review-footer');const previous=btn('上一页',()=>read(Number(value.page||1)-1)),next=btn('下一页',()=>read(Number(value.page||1)+1));previous.disabled=Number(value.page||1)<=1;next.disabled=Number(value.page||1)>=Number(value.pageCount);pages.append(previous,el('span','',`第 ${count(value.page||1)} / ${count(value.pageCount)} 页`),next);content.append(pages);}
    }
    if(!pending&&!blocked)content.append(btn('检查并准备升级',()=>prepareTask(value),'primary money-review-next'));
    else content.append(btn('处理后重新检查兼容性',()=>prepareTask(value),'ghost money-review-next'));
  }
  function renderAdvancedTask(value) {
    if(!current())return;task=value;clear();
    const totals=summary(value), ready=Boolean(value.candidateReady);
    const head=el('div','money-review-heading');head.append(el('h3','',ready?'候选已保存，等待维护启用':value.canConvert?'核对已通过，可以生成候选':'先确认币种，再核对差异'));
    head.append(el('p','money-review-caption',ready?(value.purpose==='backup-restore'?'旧备份已完成金额转换核对，当前账本未改变。':'候选数据库已生成并保存，当前账本未替换。'):'处理结果仅保存到独立核对任务；关闭窗口后可以继续。'));
    content.append(head);
    const cards=el('div','money-review-cards');
    for(const [label,amount,tone] of [['待确认币种',totals.pendingCurrencyCount,'pending'],['其他异常',totals.otherIssueCount,'conflict'],['已确认币种',totals.confirmedCount??value.confirmedCount,'done']]) {
      const card=el('div','money-review-stat '+tone);card.append(el('span','',label),el('strong','',count(amount)));cards.append(card);
    }
    content.append(cards);
    const topActions=el('div','money-review-toolbar');
    if(value.purpose!=='backup-restore')topActions.append(btn('返回简易升级',()=>changeMode(false)),btn('检查并准备升级',()=>prepareTask(value)));
    if(!ready)topActions.append(btn('重新检查此任务',async()=>{
      if(drafts.size)return showToast('请先保存已选币种。');
      const result=await perform(()=>desktopAPI.moneyMigrationSave({taskId:value.taskId,taskRevision:value.taskRevision,recheck:true}),'正在用最新兼容规则重新检查，已确认币种会保留…');
      if(result){renderTask(result);await read(1);}
    }));
    topActions.append(btn('返回任务列表',async()=>{if(drafts.size)return showToast('请先保存已选币种；也可关闭窗口放弃未保存选择。');await listTasks();}));
    topActions.append(btn('复制本页核对摘要',async()=>{
      const lines=[`金额升级核对 · 任务 ${value.taskId} · 版本 ${value.taskRevision}`,`待确认币种 ${totals.pendingCurrencyCount}；其他异常 ${totals.otherIssueCount}`,`以下为第 ${value.page||1} 页，共 ${value.pageCount||1} 页：`,...(value.issues||[]).map(issue=>`${names[issue.table]||'历史记录'} ${issue.orderNo||issue.recordLabel||issue.id||''} / ${issue.code} / ${issue.field||issue.location||''}${issue.expectedValue!==undefined?' / 来源值 '+issue.expectedValue:''}${issue.actualValue!==undefined?' / 待核对值 '+issue.actualValue:''}${issue.message?' / '+issue.message:''}`)];
      if(await copyTextToClipboard(lines.join('\n')))showToast('本页核对摘要已复制，可用于核对原始凭证。');
    }));
    content.append(topActions);
    if(ready&&value.purpose!=='backup-restore')renderUpgradeRequirements(value,content);
    if(value.purpose==='backup-restore')content.append(el('p','money-review-notice',`恢复来源：${value.sourceFileName||'旧备份'}。订单 ${count(value.counts?.sales_order)}，付款 ${count(value.counts?.order_payment)}，退货 ${count(value.counts?.return_order)}。当前账本会先保存独立安全备份。`));
    if(totals.otherIssueCount)content.append(el('p','money-review-notice warning',`仍有 ${count(totals.otherIssueCount)} 项非币种异常。它们会阻止升级；选择币种不会消除这些问题。展开差异后按下方说明处理。`));
    if(value.compatibilityPreparation)content.append(el('p','money-review-notice',`系统已处理 ${count(value.compatibilityPreparation.changeCount)} 处旧版兼容快照；原始来源和关系账本金额保持不变。`));
    else if(value.reconciliation?.changeCount)content.append(el('p','money-review-notice',`已确认按账本重建 ${count(value.reconciliation.changeCount)} 处兼容快照差异；原始来源和关系账本金额保持不变。`));
    if(!ready)renderFilters(value,totals);
    const rows=el('div','money-review-rows');
    if(!(value.issues||[]).length)rows.append(el('div','money-review-empty',value.canConvert?'核对已通过，可以生成升级候选库。':'此筛选范围没有记录，可切换其他分类。'));
    const pageControls=[];
    for(const issue of value.issues||[]) {
      const currency=issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED'&&issue.resolutionKey;
      const article=el('article','money-review-row '+(currency?'currency':'conflict'));
      const rowHead=el('div','money-review-row-head');
      rowHead.append(el('span','money-review-tag',names[issue.table]||'历史记录'),el('strong','',issue.orderNo?`${issue.orderNo} · 付款 ${issue.id}`:issue.recordLabel||issue.id||'记录详情'));
      if(issue.ledgerId!==undefined)rowHead.append(el('span','money-review-tag',`佣金台账 ${issue.ledgerId}`));
      if(issue.currencyCode)rowHead.append(el('span','money-review-tag',`币种 ${issue.currencyCode}`));
      if(issue.recordDate)rowHead.append(el('time','',issue.recordDate));article.append(rowHead);
      const information=issues[issue.code]||['需要核对的历史差异','此问题暂不能自动处理，请保留核对任务和原始凭证；不要直接修改数据库或忽略检查。'];
      article.append(el('h4','',currency&&issue.selectedCurrency?'已确定历史币种':information[0]),el('p','money-review-caption',currency&&issue.selectedCurrency?(issue.resolutionStatus==='inherited'?`按已确认的父单或同一记录引用确定为 ${issue.selectedCurrency}；无需重复选择，批量操作会保留。`:`已保存为 ${issue.selectedCurrency}；跨页批量确认会保留此选择。`):issue.message||information[1]));
      if(issue.originalValues&&Object.keys(issue.originalValues).length)article.append(el('p','money-review-original','原始金额：'+Object.entries(issue.originalValues).map(([key,amount])=>`${fieldNames[key]||key} ${amount}`).join(' / ')));
      if(currency) {
        const control=choice(`确认币种 ${issue.recordLabel||issue.id}`,(value.currencies||[]).map(code=>({value:code,label:code})),drafts.has(issue.resolutionKey)?drafts.get(issue.resolutionKey):(issue.selectedCurrency||''),next=>{
          if(drafts.size>=2000&&!drafts.has(issue.resolutionKey)){control.value=issue.selectedCurrency||'';return showToast('请先保存已选的 2,000 项，再继续选择。');}
          if(next===(issue.selectedCurrency||''))drafts.delete(issue.resolutionKey);else drafts.set(issue.resolutionKey,next||null);
          saveButton.textContent=`保存已选币种${drafts.size?'（'+count(drafts.size)+'）':''}`;
        });
        control.__smartNativeMirror.dataset.moneyResolution=issue.resolutionKey;
        control.__setSmartOptions?.([{value:'',label:'核对凭证后选择币种'},...(value.currencies||[]).map(code=>({value:code,label:code}))]);
        control.value=drafts.has(issue.resolutionKey)?drafts.get(issue.resolutionKey)||'':issue.selectedCurrency||'';
        control.disabled=ready;article.append(control);pageControls.push({issue,control});
      } else {
        const details=el('details','money-review-detail');details.append(el('summary','','查看具体差异与处理依据'));
        const field=issue.field||issue.jsonField||issue.location||'';
        if(field)details.append(el('p','',`字段：${fieldNames[field]||field}`));
        for(const evidence of issue.reconciliationEvidence||[])details.append(el('p','',`${names[evidence.table]||evidence.table} · ${evidence.id} · ${evidence.location}：${evidence.reason||'原始证据不一致'}`));
        if(issue.expectedValue!==undefined||issue.actualValue!==undefined) {
          const comparison=el('dl','money-review-comparison');
          const ledger=/^MONEY_(?:LEGACY_PAYMENT_LEDGER_|PAYMENT_LEDGER_)/.test(String(issue.code));
          const ledgerAmount=ledger&&String(issue.code).includes('_AMOUNT');
          for(const [label,amount] of [[ledgerAmount?'佣金台账金额':ledger?'佣金台账 / 预期关联':'关系账本 / 原始来源',issue.expectedValue],[ledgerAmount?'付款记录金额':ledger?'付款记录':'兼容快照',issue.actualValue]]){const box=el('div','');box.append(el('dt','',label),el('dd','',amount===undefined?'缺失':amount===null?'空值':String(amount)));comparison.append(box);}details.append(comparison);
        }
        details.append(el('code','',issue.code||'UNKNOWN_REVIEW_ISSUE'));article.append(details);
        if(!ready&&value.purpose!=='backup-restore'&&state.data.settings?.amountFormatVersion!==2
          && /^MONEY_(?:LEGACY_PAYMENT_LEDGER_|PAYMENT_LEDGER_)/.test(String(issue.code))) {
          article.append(btn('打开该订单的历史修复',async()=>{
            if(drafts.size)return showToast('请先保存已选币种，再打开历史修复。');
            const source={search:issue.orderNo||'',sourceRevision:value.sourceRevision,sourceGeneration:value.sourceGeneration};
            closeModal();
            if(state.currentUser===user)await openHistoryRepairWorkbench(source);
          }));
        }
      }
      rows.append(article);
    }
    content.append(rows);
    let saveButton;
    if(!ready&&pageControls.length) {
      const actions=el('div','money-review-toolbar');
      const pageCurrency=choice('本页批量币种',[{value:'',label:'选择本页统一币种'},...(value.currencies||[]).map(code=>({value:code,label:code}))]);
      actions.append(pageCurrency,btn('填入本页未确认项',()=>{
        if(!pageCurrency.value)return showToast('请先选择币种。');
        for(const {issue,control} of pageControls)if(!issue.selectedCurrency&&!drafts.has(issue.resolutionKey)) {
          if(drafts.size>=2000)break;control.value=pageCurrency.value;drafts.set(issue.resolutionKey,pageCurrency.value);
        }
        saveButton.textContent=`保存已选币种（${count(drafts.size)}）`;
      }));
      saveButton=btn(`保存已选币种${drafts.size?'（'+count(drafts.size)+'）':''}`,saveDrafts,'primary');actions.append(saveButton);content.append(actions);
    }
    const snapshotCodes=new Set(['MONEY_EMBEDDED_SNAPSHOT_CONFLICT','MONEY_PRESENTATION_SNAPSHOT_CONFLICT','MONEY_PAYMENT_SNAPSHOT_CONFLICT','MONEY_PAYMENT_SQL_CONFLICT','MONEY_SQL_SNAPSHOT_CONFLICT']);
    if(!ready&&!value.compatibilityPreparation&&!totals.reconciled&&(value.issues||[]).some(issue=>snapshotCodes.has(issue.code)))renderReconciliation(value);
    const footer=el('div','money-review-footer');
    footer.append(btn('上一页',()=>read(Number(value.page||1)-1)),el('span','',`第 ${count(value.page||1)} / ${count(value.pageCount||1)} 页 · 每页最多 50 项`),btn('下一页',()=>read(Number(value.page||1)+1)));
    footer.firstChild.disabled=Number(value.page||1)<=1;footer.lastChild.disabled=Number(value.page||1)>=Number(value.pageCount||1);content.append(footer);
    if(value.canConvert&&!ready)content.append(btn('生成升级候选库',async()=>{if(drafts.size)return showToast('请先保存币种选择。');const result=await perform(()=>desktopAPI.moneyMigrationBuild({taskId:value.taskId,taskRevision:value.taskRevision}),'正在生成并校验升级候选库…');if(result)renderTask(result);},'primary money-review-next'));
    if(ready)content.append(btn(value.purpose==='backup-restore'?'确认恢复到当前 V2 账本':'进入升级维护',async()=>{
      if(!await appConfirm(value.purpose==='backup-restore'?'将先备份当前账本，再使用已核对的旧备份替换业务数据，完成后重新启动。是否继续？':'进入维护将安全停止业务并重启；需要管理员重新登录，核对后才替换和启用候选账本。是否继续？',{title:'确认下一步',okText:'继续'})||!current())return;
      if(value.purpose==='backup-restore') {
        if(value.requiresFinanceClear&&!await appConfirm('此旧备份不包含资金账本，恢复会清空当前资金账户、流水、对账及账期记录。是否确认？',{title:'确认清空资金账',okText:'清空并恢复'}))return;
        await perform(()=>desktopAPI.moneyMigrationRestore({taskId:value.taskId,taskRevision:value.taskRevision,confirmed:true,confirmFinanceClear:value.requiresFinanceClear}));
      } else await perform(()=>desktopAPI.moneyMigrationHandoff({taskId:value.taskId,taskRevision:value.taskRevision}));
    },'primary money-review-next'));
  }
  function renderFilters(value,totals) {
    const area=el('div','money-review-filters');
    for(const [label,kind,status] of [['全部','all','all'],['待确认币种','currency','unconfirmed'],['已确认币种','currency','confirmed'],['其他异常','conflict','all']]) {
      const tab=btn(label,()=>{filter={...filter,kind,status};read(1);},filter.kind===kind&&filter.status===status?'primary':'ghost');area.append(tab);
    }
    const groups=totals.groups||[];
    area.append(choice('筛选记录类型',[{value:'',label:'全部记录类型'},...groups.map(group=>({value:group.table,label:`${names[group.table]||group.table}（${count(group.pending??group.total)} 待确认）`}))],filter.table,next=>{filter.table=next;read(1);}));content.append(area);
    if(Number(totals.pendingCurrencyCount)>0) {
      const bulkBar=el('div','money-review-bulk');
      const currency=choice('跨页批量币种',[{value:'',label:'选择要确认的币种'},...(value.currencies||[]).map(code=>({value:code,label:code}))]);
      bulkBar.append(el('div','',`批量范围：${names[filter.table]||'全部记录类型'}的未确认币种，包含其他页。已确认项保留。`),currency,btn('预览跨页批量确认',()=>bulk(currency.value),'primary'));content.append(bulkBar);
    }
  }
  function renderReconciliation(value) {
    const area=el('details','money-review-reconcile');area.append(el('summary','','处理金额快照差异：按权威账本重建兼容副本'));
    area.append(el('p','money-review-caption','先查看上方具体差异，再确认关系账本的历史金额。此操作仅重建候选兼容快照；身份、币种、费率及未知字段冲突不会被跳过。'));
    reasonInput=el('textarea','');reasonInput.rows=2;reasonInput.maxLength=500;reasonInput.placeholder='填写本次核对原因，例如：已核对历史凭证，按关系账本重建旧版展示快照';reasonInput.setAttribute('aria-label','兼容快照核对原因');
    const confirm=el('label','money-review-confirm');reconcileCheck=document.createElement('input');reconcileCheck.type='checkbox';confirm.append(reconcileCheck,el('span','','我已查看差异，确认以权威关系账本金额重建候选兼容快照。'));
    area.append(reasonInput,confirm,btn('确认重建兼容快照并重检',reconcile,'ghost'));content.append(area);
  }
  async function listTasks() {
    const rows=await perform(()=>desktopAPI.moneyMigrationList(),'正在读取已保存任务…');if(!rows||!current())return;clear();task=null;drafts.clear();filter={kind:'all',table:'',status:'all'};
    if(!advancedMode)return renderSimpleList(rows);
    content.append(el('h3','','金额升级核对工作台'),el('p','money-review-caption','① 自动检查旧版兼容性 → ② 确认历史币种与差异 → ③ 生成候选并进入维护。核对不会直接替换当前账本。'));
    if(state.data.settings?.amountFormatVersion!==2||state.data.settings?.databaseSchemaVersion===18)content.append(btn(state.data.settings?.amountFormatVersion===2?'核对并升级本单优惠结构':'新建升级核对任务',async()=>{const result=await perform(()=>desktopAPI.moneyMigrationCreate(),'正在保存来源副本并检查…');if(result)renderTask(result);},'primary'));
    else for(const encrypted of [false,true])content.append(btn(encrypted?'从旧加密备份恢复':'从旧 JSON 备份恢复',async()=>{const password=encrypted?await requestBackupPassword():'';if(password===null||!current())return;const result=await perform(()=>desktopAPI.moneyMigrationImport({encrypted,password}));if(result&&!result.canceled)renderTask(result);}));
    content.append(el('h4','','已保存任务'));
    if(!rows.length)content.append(el('p','money-review-empty','暂无任务。新建后会自动保存，随时可以关闭并继续。'));
    for(const row of rows) {
      const item=el('div','money-review-task');item.append(el('span','',`${row.createdAt||'时间未知'} · ${row.stage==='candidate-ready'?'候选已保存':row.stage==='invalid'?'恢复文件需要检查':'继续核对'}`),btn('打开任务',async()=>{const result=await perform(()=>desktopAPI.moneyMigrationRead({taskId:row.taskId,page:1,filter}));if(result)renderTask(result);}));content.append(item);
    }
  }
  function renderSimpleList(rows) {
    modal?.classList.add('money-upgrade-simple');
    const upgrade=state.data.settings?.amountFormatVersion!==2||state.data.settings?.databaseSchemaVersion===18;
    content.append(el('h3','',upgrade?'准备启用新版账本功能':'当前账本已启用新版功能'),el('p','money-review-caption',upgrade?'新版程序兼容原账本。需要新版资金功能时，系统会自动备份、检查兼容性并准备新版账本；只有必要的历史问题才需要确认。':'已有新版账本可以继续经营，旧备份恢复和详细记录在高级核对中处理。'));
    if(upgrade)content.append(btn('检查并准备账本升级',createPreparedTask,'primary money-review-next'));
    content.append(btn('高级核对',()=>changeMode(true)));
    if(rows.length){const saved=el('details','money-review-saved');saved.append(el('summary','','查看已保存的升级进度'));for(const row of rows){const item=el('div','money-review-task');item.append(el('span','',`${row.createdAt||'时间未知'} · ${row.stage==='candidate-ready'?'新版候选已准备':row.stage==='invalid'?'记录需要检查':'升级准备已保存'}`),btn('打开已保存进度',async()=>{const value=await perform(()=>desktopAPI.moneyMigrationRead({taskId:row.taskId,page:1,filter}));if(value)renderTask(value);}));saved.append(item);}content.append(saved);}
  }
  await listTasks();
}
