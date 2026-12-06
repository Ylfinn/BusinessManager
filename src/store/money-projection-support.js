// Rebuildable read models. These tables do not change the business schema,
// backup contract or immutable money/rate snapshots.
const PROJECTION_VERSION = 7;
const FINANCIAL_FIELDS = ['order_count','quantity','order_amount','payable_amount','arrears','cash_amount',
  'prepayment_deduction','return_deduction','commission_deduction','settlement_amount','past_payment',
  'returns_amount','returns_quantity','return_count','receivable_reduction','arrival_amount','refund_amount',
  'customer_commission','sales_commission','sales_performance','active_order_amount'];
const FINANCIAL_DIMENSIONS = ['event_date','currency_code','customer_id','customer_key','customer','sales_rep_key','sales_rep','sales_policy','event_type','sales_rate'];
const GOODS_FIELDS = ['quantity','amount','active_quantity'];
const GOODS_DIMENSIONS = ['event_date','currency_code','customer_id','customer_key','sales_rep_key','goods_id','item_name','size','color'];
const COMMISSION_FIELDS = ['base_amount','earned_amount','deduction_amount','wallet_amount','offline_amount','deferred_amount','recovery_amount','balance_delta','recovery_delta'];
const COMMISSION_DIMENSIONS = ['customer_id','currency_code','period','entitlement_period','status','event_type'];
const REP_DIMENSIONS=FINANCIAL_DIMENSIONS.filter(column=>!['customer_id','customer_key','customer'].includes(column));
const GOODS_SCOPE_DIMENSIONS=GOODS_DIMENSIONS.filter(column=>!['customer_id','customer_key'].includes(column));
const MODELS = {
  financial: { table:'money_financial_rollup', source:'money_financial_event', dimensions:FINANCIAL_DIMENSIONS, fields:FINANCIAL_FIELDS },
  financialDay: {table:'money_financial_day_rollup',source:'money_financial_event',dimensions:REP_DIMENSIONS,fields:FINANCIAL_FIELDS,upstream:'financial'},
  financialRepMonth: {table:'money_financial_rep_month_rollup',source:'money_financial_event',dimensions:REP_DIMENSIONS,fields:FINANCIAL_FIELDS,month:true,upstream:'financialDay'},
  financialCustomerMonth: {table:'money_financial_customer_month_rollup',source:'money_financial_event',dimensions:FINANCIAL_DIMENSIONS,fields:FINANCIAL_FIELDS,month:true,upstream:'financial'},
  goods: { table:'money_goods_rollup', source:'money_goods_event', dimensions:GOODS_DIMENSIONS, fields:GOODS_FIELDS },
  goodsDay: {table:'money_goods_day_rollup',source:'money_goods_event',dimensions:GOODS_SCOPE_DIMENSIONS,fields:GOODS_FIELDS,upstream:'goods'},
  goodsMonth: {table:'money_goods_month_rollup',source:'money_goods_event',dimensions:GOODS_SCOPE_DIMENSIONS,fields:GOODS_FIELDS,month:true,upstream:'goodsDay'},
  commission: { table:'money_commission_rollup', source:'customer_commission_ledger', dimensions:COMMISSION_DIMENSIONS, fields:COMMISSION_FIELDS },
  returns: { table:'money_return_rollup',source:'money_return_event',dimensions:['customer_id','currency_code'],fields:['balance_delta'] }
};
const SOURCE_MODELS={financial:['financial','financialDay','financialRepMonth','financialCustomerMonth'],goods:['goods','goodsDay','goodsMonth'],returns:['returns']};
const AUXILIARY_TABLES = ['money_projection_control','money_projection_dirty','money_commission_change','money_fund_balance','money_return_event',...Object.values(MODELS).map(model=>model.table)];
const ACCESS_PATH_SQL = `
CREATE INDEX IF NOT EXISTS idx_payment_order_id_time ON order_payment(order_id,pay_time,id);
CREATE INDEX IF NOT EXISTS idx_adjustment_order_id ON financial_adjustment(order_id,id);
CREATE INDEX IF NOT EXISTS idx_receipt_finance_transaction ON customer_receipt(finance_transaction_id);
CREATE INDEX IF NOT EXISTS idx_refund_finance_transaction ON customer_refund(finance_transaction_id);
CREATE INDEX IF NOT EXISTS idx_receipt_original_customer ON customer_receipt(original_customer_id);
CREATE INDEX IF NOT EXISTS idx_refund_original_customer ON customer_refund(original_customer_id);
CREATE INDEX IF NOT EXISTS idx_correction_original_customer ON customer_fund_correction(original_customer_id);
CREATE INDEX IF NOT EXISTS idx_fund_source_customer_balance ON customer_fund_source(customer_id,source_kind,currency_code,available_minor,reserved_minor);
CREATE INDEX IF NOT EXISTS idx_money_goods_source_order ON money_goods_event(source_order_id);
CREATE INDEX IF NOT EXISTS idx_money_goods_source_adjustment ON money_goods_event(source_adjustment_id);
CREATE INDEX IF NOT EXISTS idx_money_event_customer_id_currency_date ON money_financial_event(customer_id,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_event_customer_header ON money_financial_event(currency_code,customer_id,customer_key,event_date,customer,sales_rep,arrears);
CREATE INDEX IF NOT EXISTS idx_money_event_rep_header ON money_financial_event(currency_code,sales_rep_key,event_date,sales_rep);
`;

function read(db, sql, params = {}) {
  const result=db.exec(sql,params)[0];
  return result ? result.values.map(values=>Object.fromEntries(result.columns.map((column,index)=>[column,values[index]]))) : [];
}
const scalar=(db,sql,params={})=>Object.values(read(db,sql,params)[0] || {})[0];
const integerDimension=column=>['customer_id','goods_id'].includes(column);
function rollupSchema(model) {
  return `CREATE TABLE IF NOT EXISTS ${model.table}(group_key TEXT PRIMARY KEY,
    ${model.dimensions.map(column=>`${column} ${integerDimension(column)?'INTEGER':'TEXT'}`).join(',')},
    event_count INTEGER NOT NULL,${model.fields.map(column=>`${column} TEXT NOT NULL DEFAULT '0'`).join(',')});
    CREATE INDEX IF NOT EXISTS idx_${model.table}_empty ON ${model.table}(event_count) WHERE event_count=0;`;
}
const ROLLUP_SCHEMA_SQL = Object.values(MODELS).map(rollupSchema).join('\n') + `
CREATE INDEX IF NOT EXISTS idx_money_financial_rollup_date ON money_financial_rollup(event_date,currency_code);
CREATE INDEX IF NOT EXISTS idx_money_financial_rollup_currency_date ON money_financial_rollup(currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_financial_rollup_customer ON money_financial_rollup(customer_id,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_financial_rollup_customer_key ON money_financial_rollup(customer_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_financial_rollup_rep ON money_financial_rollup(sales_rep_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_financial_order_customers ON money_financial_rollup(event_type,currency_code,event_date,sales_rep_key,customer_id);
CREATE INDEX IF NOT EXISTS idx_money_financial_rep_customers ON money_financial_rollup(event_type,currency_code,sales_rep_key,customer_id,event_date);
CREATE INDEX IF NOT EXISTS idx_money_financial_arrears_ref ON money_financial_rollup(currency_code,customer_id,customer_key,event_date,sales_rep_key) WHERE arrears>0;
${['financialDay','financialRepMonth','financialCustomerMonth','goodsDay','goodsMonth'].map(kind=>{
  const model=MODELS[kind];return `CREATE INDEX IF NOT EXISTS idx_${model.table}_date ON ${model.table}(currency_code,event_date);
    CREATE INDEX IF NOT EXISTS idx_${model.table}_rep ON ${model.table}(sales_rep_key,currency_code,event_date);`;
}).join('\n')}
CREATE INDEX IF NOT EXISTS idx_money_financial_customer_month_customer ON money_financial_customer_month_rollup(customer_id,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_financial_customer_month_key ON money_financial_customer_month_rollup(customer_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_goods_rollup_currency_date ON money_goods_rollup(currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_goods_rollup_rep ON money_goods_rollup(sales_rep_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_goods_rollup_customer ON money_goods_rollup(customer_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_goods_rollup_goods ON money_goods_rollup(goods_id,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_commission_rollup_customer ON money_commission_rollup(customer_id,currency_code,entitlement_period,status);
CREATE INDEX IF NOT EXISTS idx_money_commission_rollup_period ON money_commission_rollup(period,status,customer_id,currency_code);
CREATE INDEX IF NOT EXISTS idx_money_return_rollup_customer ON money_return_rollup(customer_id,currency_code);
`;
const SUPPORT_SCHEMA_SQL = `
${require('./money-return-projection').RETURN_EVENT_SCHEMA_SQL}
CREATE TABLE IF NOT EXISTS money_projection_control(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL,built_version INTEGER NOT NULL DEFAULT 0,refreshing INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO money_projection_control(id,schema_version,built_version) VALUES(1,${PROJECTION_VERSION},0);
CREATE TABLE IF NOT EXISTS money_projection_dirty(kind TEXT NOT NULL,source_id TEXT NOT NULL,PRIMARY KEY(kind,source_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS money_commission_change(sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  ${COMMISSION_DIMENSIONS.map(column=>`${column} ${integerDimension(column)?'INTEGER':'TEXT'}`).join(',')},
  event_count INTEGER NOT NULL,${COMMISSION_FIELDS.map(column=>`${column} TEXT NOT NULL`).join(',')});
CREATE TABLE IF NOT EXISTS money_fund_balance(customer_id INTEGER NOT NULL,currency_code TEXT NOT NULL,source_kind TEXT NOT NULL,
  source_count INTEGER NOT NULL,available_minor TEXT NOT NULL,reserved_minor TEXT NOT NULL,PRIMARY KEY(customer_id,currency_code,source_kind)) WITHOUT ROWID;
${ROLLUP_SCHEMA_SQL}`;
// A parent UPSERT can override a trigger's INSERT OR IGNORE conflict policy.
// Explicit UPSERT DO NOTHING remains idempotent inside those parent writes.
const mark=(kind,expression)=>`INSERT INTO money_projection_dirty(kind,source_id) VALUES('${kind}',${expression}) ON CONFLICT(kind,source_id) DO NOTHING;`;
const selectMarks=(kind,query)=>`INSERT INTO money_projection_dirty(kind,source_id) SELECT '${kind}',${query} ON CONFLICT(kind,source_id) DO NOTHING;`;
const currency=alias=>`COALESCE(NULLIF(${alias}.money_currency_code,''),NULLIF(json_extract(${alias}.payload_json,'$.currencyCode'),''),json_extract(${alias}.payload_json,'$.commissionCurrencyCode'))`;
const entitlement=alias=>`CASE WHEN ${alias}.source_type='historical_repair' AND ${alias}.event_type='settlement' THEN COALESCE(json_extract(${alias}.payload_json,'$.sourcePeriod'),${alias}.period) ELSE ${alias}.period END`;

function sourceTriggerSql() {
  const statements=[];
  const trigger=(table,event,body,suffix='',when='')=>statements.push(`CREATE TRIGGER IF NOT EXISTS money_projection_${table}_${event.toLowerCase()}${suffix} AFTER ${event} ON ${table}${when?' WHEN '+when:''} BEGIN ${body} END;`);
  const versions=event=>event==='INSERT'?['NEW']:event==='DELETE'?['OLD']:['OLD','NEW'];
  for(const event of ['INSERT','UPDATE','DELETE']) {
    for(const table of ['money_financial_event','money_goods_event','money_return_event']) {
      trigger(table,event,'UPDATE money_projection_control SET built_version=0 WHERE id=1;', '_external',
        '(SELECT refreshing=0 AND built_version<>0 FROM money_projection_control WHERE id=1)');
    }
    for(const [table,kind] of [['sales_order','order'],['order_payment','payment'],['return_order','return'],['financial_adjustment','adjustment'],
      ['customer_receipt','receipt'],['customer_refund','refund'],['customer_fund_correction','fund-correction']]) {
      trigger(table,event,versions(event).map(alias=>mark(kind,`${alias}.id`)).join(''));
    }
    for(const [table,kind] of [['customer_fund_recovery_offset','fund-offset'],['customer_fund_merge_transfer','fund-merge'],['customer_commission_ledger','commission-return']]) {
      trigger(table,event,versions(event).map(alias=>mark(kind,`${alias}.id`)).join(''),'_return');
    }
    trigger('sales_order_item',event,versions(event).map(alias=>mark('order_goods',`${alias}.order_id`)).join(''));
    if (event === 'UPDATE') trigger('sales_order', event, mark('order_goods','OLD.id')+mark('order_goods','NEW.id'), '_active_goods', 'OLD.deleted_at IS NOT NEW.deleted_at');
    trigger('customer_fund_order_application',event,versions(event).map(alias=>mark('payment',`${alias}.payment_id`)).join(''));
    const parentChanges=['order_no','accounting_date','financial_effective','customer_id','customer_key','sales_rep_key','quantity']
      .map(column=>`OLD.${column} IS NOT NEW.${column}`).concat([`${currency('OLD')} IS NOT ${currency('NEW')}`,
        "json_extract(OLD.payload_json,'$.moneyMigrationSourceVersion') IS NOT json_extract(NEW.payload_json,'$.moneyMigrationSourceVersion')"]);
    trigger('sales_order',event,versions(event).map(alias=>mark('order_dependencies',`${alias}.id`)
      +selectMarks('return',`r.id FROM return_order r WHERE r.source_order_no=${alias}.order_no`)
      +selectMarks('adjustment',`a.id FROM financial_adjustment a WHERE a.order_no=${alias}.order_no`)).join(''),'_dependencies',event==='UPDATE'?parentChanges.join(' OR '):'');
    trigger('finance_transaction',event,versions(event).map(alias=>[
      ['receipt','customer_receipt'],['refund','customer_refund'],['fund-correction','customer_fund_correction']
    ].map(([kind,table])=>selectMarks(kind,`r.id FROM ${table} r WHERE r.finance_transaction_id=${alias}.id`)).join('')).join(''));
    const values=alias=>COMMISSION_DIMENSIONS.map(column=>column==='entitlement_period'?entitlement(alias):`${alias}.${column}`);
    trigger('customer_commission_ledger',event,versions(event).map(alias=>{
      const sign=alias==='OLD'?-1:1;
      return `INSERT INTO money_commission_change(${COMMISSION_DIMENSIONS.join(',')},event_count,${COMMISSION_FIELDS.join(',')}) VALUES(${values(alias).join(',')},${sign},${COMMISSION_FIELDS.map(column=>`${sign}*${alias}.${column}`).join(',')});`;
    }).join(''));
    trigger('customer_fund_source',event,versions(event).map(alias=>{
      const sign=alias==='OLD'?-1:1;
      return `INSERT INTO money_fund_balance(customer_id,currency_code,source_kind,source_count,available_minor,reserved_minor)
        VALUES(${alias}.customer_id,${alias}.currency_code,${alias}.source_kind,${sign},${sign}*${alias}.available_minor,${sign}*${alias}.reserved_minor)
        ON CONFLICT(customer_id,currency_code,source_kind) DO UPDATE SET source_count=source_count+excluded.source_count,
          available_minor=money_raw_add(available_minor,excluded.available_minor),reserved_minor=money_raw_add(reserved_minor,excluded.reserved_minor);`;
    }).join('')+versions(event).map(alias=>`DELETE FROM money_fund_balance WHERE customer_id=${alias}.customer_id AND currency_code=${alias}.currency_code AND source_kind=${alias}.source_kind AND source_count=0;`).join(''),
      '_balance', `(SELECT built_version=${PROJECTION_VERSION} FROM money_projection_control WHERE id=1)`);
  }
  trigger('customer','UPDATE',['receipt','refund','fund-correction'].map(kind=>{
    const table=kind==='fund-correction'?'customer_fund_correction':`customer_${kind}`;
    return selectMarks(kind,`r.id FROM ${table} r WHERE r.original_customer_id IN (OLD.id,NEW.id)`);
  }).join(''),'_identity',"OLD.id IS NOT NEW.id OR OLD.name IS NOT NEW.name OR OLD.name_key IS NOT NEW.name_key OR OLD.sales_rep IS NOT NEW.sales_rep");
  return statements.join('\n');
}
const SOURCE_TRIGGER_SQL = sourceTriggerSql();

function ensureProjectionSupport(db, rows=read) {
  // The legacy bootstrap creates these read models before monetary columns or
  // funds tables exist. Install source triggers only on a completed V2 shape.
  if(!rows(db,'PRAGMA table_info(sales_order)').some(column=>column.name==='money_currency_code')) return false;
  db.run('SAVEPOINT money_projection_schema');
  try {
    for(const [table,column,definition] of [['money_financial_event','active_order_amount','INTEGER NOT NULL DEFAULT 0'],
      ['money_goods_event','source_order_id','INTEGER'],['money_goods_event','source_adjustment_id','INTEGER'],
      ['money_goods_event','active_quantity','INTEGER NOT NULL DEFAULT 0']]) {
      if(!rows(db,`PRAGMA table_info(${table})`).some(row=>row.name===column))db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
    db.run(SUPPORT_SCHEMA_SQL);
    for (const kind of ['goods','goodsDay','goodsMonth']) {
      const table = MODELS[kind].table;
      if (!rows(db, `PRAGMA table_info(${table})`).some(row => row.name === 'active_quantity')) db.run(`ALTER TABLE ${table} ADD COLUMN active_quantity TEXT NOT NULL DEFAULT '0'`);
    }
    if(!rows(db,'PRAGMA table_info(money_projection_control)').some(row=>row.name==='refreshing'))db.run('ALTER TABLE money_projection_control ADD COLUMN refreshing INTEGER NOT NULL DEFAULT 0');
    if(scalar(db,'SELECT schema_version FROM money_projection_control WHERE id=1')!==PROJECTION_VERSION) {
      for(const trigger of rows(db,"SELECT name FROM sqlite_master WHERE type='trigger' AND substr(name,1,17)='money_projection_'")) {
        db.run('DROP TRIGGER "'+trigger.name.replaceAll('"','""')+'"');
      }
      db.run('UPDATE money_projection_control SET schema_version=$version,built_version=0,refreshing=0 WHERE id=1',{$version:PROJECTION_VERSION});
    }
    db.run(ACCESS_PATH_SQL);db.run(SOURCE_TRIGGER_SQL);
    db.run('RELEASE money_projection_schema');return true;
  }catch(error){try{db.run('ROLLBACK TO money_projection_schema');db.run('RELEASE money_projection_schema');}catch{}throw error;}
}
function projectionBuilt(db) {
  if(!scalar(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='money_projection_control'"))return false;
  return scalar(db,'SELECT built_version FROM money_projection_control WHERE id=1')===PROJECTION_VERSION;
}
function setProjectionRefreshing(db,value) {
  if(scalar(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='money_projection_control'")) {
    db.run('UPDATE money_projection_control SET refreshing=$value WHERE id=1',{$value:value?1:0});
  }
}
function projectionReady(db) {
  return projectionBuilt(db) && !scalar(db,'SELECT 1 FROM money_projection_dirty LIMIT 1') && !scalar(db,'SELECT 1 FROM money_commission_change LIMIT 1');
}
function projectionSource(db,kind) {return projectionReady(db)?MODELS[kind].table:MODELS[kind].source;}
function wholeMonthRange(filters={}) {
  if(filters.startDate && !/^\d{4}-\d{2}-01$/.test(filters.startDate))return false;
  if(filters.endDate) {
    const [year,month,day]=filters.endDate.split('-').map(Number);
    if(day!==new Date(Date.UTC(year,month,0)).getUTCDate())return false;
  }
  return true;
}
function financialMonthInterior(filters) {
  const from=filters.startDate || '',to=filters.endDate || '';
  if([from,to].some(value=>value && !/^\d{4}-\d{2}-\d{2}$/.test(value)))return null;
  const next=value=>{const [year,month]=value.split('-').map(Number),date=new Date(Date.UTC(year,month,1));return date.getUTCFullYear()>9999?null:date.toISOString().slice(0,10);};
  const start=from?(from.endsWith('-01')?from:next(from)):'';
  const end=to?(wholeMonthRange({endDate:to})?next(to):to.slice(0,7)+'-01'):'';
  if(start===null || end===null || (start && end && start>=end))return null;
  const params={},inside=[],outside=[];
  if(start){params.$rollupMonthFrom=start;inside.push('event_date>=$rollupMonthFrom');outside.push('event_date<$rollupMonthFrom');}
  if(end){params.$rollupMonthTo=end;inside.push('event_date<$rollupMonthTo');outside.push('event_date>=$rollupMonthTo');}
  if(!inside.length || !outside.length)return null;
  return {table:`(SELECT * FROM money_financial_customer_month_rollup WHERE ${inside.join(' AND ')}
    UNION ALL SELECT * FROM money_financial_rollup WHERE ${outside.join(' OR ')})`,params};
}
function reportProjectionSource(db,module,filters) {
  const goods=['merchandisingStats','salesRanking'].includes(module);
  const fine=goods?'goods':'financial';
  if(!projectionReady(db))return {table:MODELS[fine].source,kind:fine,customerReference:false,oldestReference:false};
  const customer=String(filters.exactCustomer || filters.customer || filters.customerName || '').trim();
  const whole=wholeMonthRange(filters);
  let kind=fine,customerReference=false,oldestReference=false;
  if(goods)kind=customer?'goods':whole?'goodsMonth':'goodsDay';
  else if(module==='dailySales') {
    if(!customer && !String(filters.search || filters.name || '').trim()){kind='financialDay';customerReference=true;}
  }else if(module==='salesRepStats' && !customer) {
    kind=whole?'financialRepMonth':'financialDay';customerReference=true;
  }else if(whole) {
    kind='financialCustomerMonth';oldestReference=module!=='salesRepStats';
  }else {
    const interior=financialMonthInterior(filters);
    if(interior)return {...interior,kind:'financialCustomerMixed',customerReference:false,oldestReference:module!=='salesRepStats'};
  }
  return {table:MODELS[kind].table,kind,customerReference,oldestReference};
}
function groupSelect(model,source,where='',signed=false) {
  const expressions=model.dimensions.map(column=>model.month && column==='event_date'?"substr(event_date,1,7)||'-01'":column);
  return `SELECT json_array(${expressions.join(',')}) AS group_key,${expressions.map((expression,index)=>`${expression} AS ${model.dimensions[index]}`).join(',')},${signed?'SUM(event_count)':'COUNT(*)'} AS event_count,
    ${model.fields.map(column=>`money_raw_sum(${column}) AS ${column}`).join(',')} FROM ${source} ${where} GROUP BY ${expressions.join(',')}`;
}
function addGroups(db,model,selection) {
  const columns=['group_key',...model.dimensions,'event_count',...model.fields];
  db.run(`INSERT INTO ${model.table}(${columns.join(',')}) ${selection}
    ON CONFLICT(group_key) DO UPDATE SET event_count=event_count+excluded.event_count,
    ${model.fields.map(column=>`${column}=money_raw_add(${model.table}.${column},excluded.${column})`).join(',')}`);
}
function subtractGroups(db,model,source) {
  const temp=`money_previous_${model.table}`;
  db.run(`CREATE TEMP TABLE ${temp} AS ${groupSelect(model,source)}`);
  db.run(`CREATE INDEX ${temp}_key ON ${temp}(group_key)`);
  db.run(`UPDATE ${model.table} SET event_count=event_count-(SELECT event_count FROM ${temp} d WHERE d.group_key=${model.table}.group_key),
    ${model.fields.map(column=>`${column}=money_raw_difference(${column},(SELECT d.${column} FROM ${temp} d WHERE d.group_key=${model.table}.group_key))`).join(',')}
    WHERE group_key IN (SELECT group_key FROM ${temp})`);
  db.run(`DROP TABLE ${temp}`);
  db.run(`DELETE FROM ${model.table} WHERE event_count=0`);
}
function rebuildRollups(db) {
  if(!scalar(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='money_projection_control'"))return;
  for(const [kind,model] of Object.entries(MODELS))if(kind!=='commission') {
    db.run(`DELETE FROM ${model.table}`);addGroups(db,model,groupSelect(model,model.upstream?MODELS[model.upstream].table:model.source,'',Boolean(model.upstream)));
  }
  const model=MODELS.commission;db.run(`DELETE FROM ${model.table}`);
  addGroups(db,model,groupSelect(model,`(SELECT *,${entitlement('l')} AS entitlement_period FROM customer_commission_ledger l)`));
  db.run('DELETE FROM money_fund_balance');
  db.run(`INSERT INTO money_fund_balance(customer_id,currency_code,source_kind,source_count,available_minor,reserved_minor)
    SELECT customer_id,currency_code,source_kind,COUNT(*),money_raw_sum(available_minor),money_raw_sum(reserved_minor)
    FROM customer_fund_source GROUP BY customer_id,currency_code,source_kind`);
  db.run('DELETE FROM money_projection_dirty');db.run('DELETE FROM money_commission_change');
  db.run('UPDATE money_projection_control SET built_version=$version WHERE id=1',{$version:PROJECTION_VERSION});
}
function dirtyFilter(kind,column) {return ` AND ${column} IN (SELECT source_id FROM money_projection_dirty WHERE kind='${kind}')`;}
function expandDirtyOrders(db) {
  db.run("INSERT OR IGNORE INTO money_projection_dirty SELECT 'order_goods',source_id FROM money_projection_dirty WHERE kind='order_dependencies'");
  for(const [kind,table] of [['payment','order_payment'],['adjustment','financial_adjustment']]) {
    db.run(`INSERT OR IGNORE INTO money_projection_dirty SELECT '${kind}',r.id FROM ${table} r JOIN money_projection_dirty d ON d.kind='order_dependencies' AND r.order_id=d.source_id`);
  }
  db.run("INSERT OR IGNORE INTO money_projection_dirty SELECT 'return',r.id FROM return_order r JOIN sales_order s ON s.order_no=r.source_order_no JOIN money_projection_dirty d ON d.kind='order_dependencies' AND s.id=d.source_id");
}
const financialSelection="event_key IN (SELECT kind||':'||source_id FROM money_projection_dirty WHERE kind IN ('order','payment','return','adjustment','receipt','refund','fund-correction') UNION ALL SELECT 'manual-refund:'||source_id FROM money_projection_dirty WHERE kind='return')";
const goodsSelection="source_order_id IN (SELECT source_id FROM money_projection_dirty WHERE kind='order_goods') OR source_adjustment_id IN (SELECT source_id FROM money_projection_dirty WHERE kind='adjustment')";
const returnSelection="event_key IN (SELECT kind||':'||source_id FROM money_projection_dirty WHERE kind IN ('payment','return','refund','fund-correction','fund-offset','fund-merge','commission-return'))";
function incrementalSources(db,insertSources) {
  if(!scalar(db,'SELECT 1 FROM money_projection_dirty LIMIT 1') && !scalar(db,'SELECT 1 FROM money_commission_change LIMIT 1'))return {changed:false};
  db.run('SAVEPOINT money_projection_flush');
  try {
    setProjectionRefreshing(db,true);
    expandDirtyOrders(db);
    const affected=Number(scalar(db,'SELECT COUNT(*) FROM money_projection_dirty') || 0);
    const kinds=new Set(read(db,'SELECT DISTINCT kind FROM money_projection_dirty').map(row=>row.kind));
    const filter=(kind,column)=>kinds.has(kind)?dirtyFilter(kind,column):' AND 0';
    for(const [kind,selection] of [['financial',financialSelection],['goods',goodsSelection],['returns',returnSelection]]) {
      const model=MODELS[kind];
      const previous=`money_projection_previous_${kind}`;
      db.run(`CREATE TEMP TABLE ${previous} AS SELECT * FROM ${model.source} WHERE ${selection}`);
      for(const target of SOURCE_MODELS[kind])subtractGroups(db,MODELS[target],previous);
      db.run(`DROP TABLE ${previous}`);
      db.run(`DELETE FROM ${model.source} WHERE ${selection}`);
    }
    insertSources((kind,column)=>kind==='adjustment-goods'
      ? kinds.has('order_goods') || kinds.has('adjustment')
        ? " AND (a.order_id IN (SELECT source_id FROM money_projection_dirty WHERE kind='order_goods') OR a.id IN (SELECT source_id FROM money_projection_dirty WHERE kind='adjustment'))" : ' AND 0'
      : filter(kind,column));
    require('./money-return-projection').insertMoneyReturnSources(db,filter);
    for(const [kind,selection] of [['financial',financialSelection],['goods',goodsSelection],['returns',returnSelection]]) {
      for(const target of SOURCE_MODELS[kind]) {
        const model=MODELS[target];addGroups(db,model,groupSelect(model,model.source,`WHERE ${selection}`));
      }
    }
    addGroups(db,MODELS.commission,groupSelect(MODELS.commission,'money_commission_change','',true));
    db.run('DELETE FROM money_commission_rollup WHERE event_count=0');
    db.run('DELETE FROM money_projection_dirty');db.run('DELETE FROM money_commission_change');
    setProjectionRefreshing(db,false);
    db.run('RELEASE money_projection_flush');return {changed:true,affectedSources:affected};
  }catch(error){try{db.run('ROLLBACK TO money_projection_flush');db.run('RELEASE money_projection_flush');}catch{}throw error;}
}
module.exports={PROJECTION_VERSION,FINANCIAL_FIELDS,GOODS_FIELDS,COMMISSION_FIELDS,MODELS,AUXILIARY_TABLES,
  ACCESS_PATH_SQL,ROLLUP_SCHEMA_SQL,SUPPORT_SCHEMA_SQL,SOURCE_TRIGGER_SQL,ensureProjectionSupport,
  projectionBuilt,projectionReady,projectionSource,wholeMonthRange,reportProjectionSource,setProjectionRefreshing,rebuildRollups,incrementalSources,read};
