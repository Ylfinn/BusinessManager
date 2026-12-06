'use strict';
const backup = require('./business-backup');
const native = require('./backup-native');
const stream = require('./backup-stream');
const validation = require('./backup-validation-store');
const fail = message => { throw Object.assign(new Error(message), { code: 'BACKUP_INTEGRITY_INVALID', status: 400 }); };

function settingsMatch(meta, supplied, format) {
  if (Number(meta.system_admin_role_id || 0) !== Number(supplied?.systemAdminRoleId || 0)) fail('备份管理员身份与预览不一致。');
  let stored;
  try { stored = JSON.parse(meta.settings_json || '{}'); } catch { fail('备份系统设置无效。'); }
  const presented = { ...(supplied || {}) }; stored.systemAdminRoleId = Number(meta.system_admin_role_id || 0);
  for (const settings of [stored, presented]) {
    if (Object.hasOwn(settings, 'amountFormatVersion') && settings.amountFormatVersion !== format) fail('备份设置中的金额格式与备份版本不一致。');
    delete settings.amountFormatVersion;
  }
  if (meta.commission_business_time_zone !== undefined) for (const settings of [stored, presented]) {
    if (Object.hasOwn(settings, 'commissionBusinessTimeZone') && settings.commissionBusinessTimeZone !== meta.commission_business_time_zone) fail('备份佣金业务时区与元数据不一致。');
    delete settings.commissionBusinessTimeZone;
  }
  for (const name of ['businessNoCounters','mobileLedgerIdentity','ledgerGeneration','databaseSchemaVersion','orderPricingVersion']) { delete stored[name]; delete presented[name]; }
  if (backup.checksum(stored) !== backup.checksum(presented)) fail('备份系统设置与预览不一致。');
}

function normalizedLegacySettingsMatch(meta, supplied, expected, rawSettings) {
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
      || !expected || typeof expected !== 'object' || Array.isArray(expected)) fail('备份系统设置与受信旧格式规范化预览不一致。');
  const presented = {...supplied}, normalized = {...expected};
  for (const settings of [presented,normalized]) {
    if (Object.hasOwn(settings,'amountFormatVersion') && settings.amountFormatVersion !== 1) fail('备份设置中的金额格式与备份版本不一致。');
    delete settings.amountFormatVersion;
    // These fields were deliberately excluded by the original full-snapshot
    // verifier. A reconstructed source owns fresh runtime identities; those
    // identities must never be imported from its portable preview settings.
    for (const key of ['mobileLedgerIdentity','ledgerGeneration','databaseSchemaVersion','orderPricingVersion']) delete settings[key];
    if (meta.commission_business_time_zone !== undefined && Object.hasOwn(settings,'commissionBusinessTimeZone')
        && settings.commissionBusinessTimeZone !== meta.commission_business_time_zone) fail('备份佣金业务时区与元数据不一致。');
  }
  // Early exports omitted derived counters or the authoritative timezone.
  // A supplied counter map still has to equal the trusted relational result;
  // an explicit timezone always has to equal the trusted normalizer above.
  if (!Object.hasOwn(presented,'businessNoCounters')) delete normalized.businessNoCounters;
  if (!Object.hasOwn(presented,'commissionBusinessTimeZone')
      && (meta.commission_business_time_zone !== undefined || !Object.hasOwn(rawSettings,'commissionBusinessTimeZone'))) delete normalized.commissionBusinessTimeZone;
  if (backup.checksum(presented) !== backup.checksum(normalized)) fail('备份系统设置与受信旧格式规范化预览不一致。');
}

function validateFinanceMoneyRows(db, options = {}) {
  const { strictSafeInteger, moneyPolicy } = require('../shared/money');
  const periodFields = ['carried_opening_balance','opening_adjustment','adjusted_opening_balance','income_amount','expense_amount',
    'transfer_in_amount','transfer_out_amount','reconciliation_adjustment','reversal_adjustment','closing_balance','actual_balance'];
  const sources = [
    ['finance_account', 'SELECT a.*,a.currency AS inherited_currency FROM finance_account a', ['opening_balance']],
    ['finance_transaction', 'SELECT t.*,a.currency AS inherited_currency FROM finance_transaction t LEFT JOIN finance_account a ON a.id=t.account_id', ['amount']],
    ['finance_transaction_allocation', `SELECT x.*,t.currency AS transaction_currency,a.currency AS inherited_currency FROM finance_transaction_allocation x
      LEFT JOIN finance_transaction t ON t.id=x.transaction_id LEFT JOIN finance_account a ON a.id=t.account_id`, ['amount']],
    ['finance_reconciliation', 'SELECT r.*,a.currency AS inherited_currency FROM finance_reconciliation r LEFT JOIN finance_account a ON a.id=r.account_id', ['system_balance','actual_balance','difference']],
    ['finance_period_account_snapshot', 'SELECT s.*,a.currency AS inherited_currency FROM finance_period_account_snapshot s LEFT JOIN finance_account a ON a.id=s.account_id', periodFields]
  ];
  for (const [table, sql, fields] of sources) {
    let count = 0;
    for (const row of db.iterate(sql)) {
      const currency = String((table === 'finance_transaction_allocation' ? row.transaction_currency : row.currency) || row.inherited_currency || '').trim().toUpperCase();
      const step = moneyPolicy(currency, 'cash').step;
      for (const field of fields) {
        const value = table === 'finance_account' ? row[field] ?? 0 : row[field];
        const amount = strictSafeInteger(value, { label:'备份资金 '+table+'.'+field });
        if (amount % step !== 0) fail('备份资金 '+table+'.'+field+' 不符合 '+currency+' 的实际资金精度。');
      }
      if (++count % 1000 === 0) { options.signal?.throwIfAborted(); options.onProgress?.({phase:'validating-finance',table,rows:count}); }
    }
  }
}

async function verifySnapshotFile(index, db, options = {}) {
  const information = require('./backup-parser').validateContainer(index, options);
  if (information.legacy) fail('旧数据格式必须先经过隔离导入，不能当作完整关系表备份。');
  const format = require('./money-format').moneyFormatVersion(db, native.scalar);
  if (format !== information.amountFormatVersion) fail('备份金额格式与物理来源不一致。');
  const legacySource = options.expectedDataSource ?? options.normalizedData;
  if (format === 1 && legacySource === undefined) throw Object.assign(new Error('旧金额格式备份验证需要受信的规范化数据源。'),{code:'BACKUP_LEGACY_NORMALIZATION_REQUIRED',status:400});
  const expectedData = format === 1 ? typeof legacySource === 'function'
    ? await legacySource({db,rows:native.sqlRows,scalar:native.scalar,iterate:(sql,params)=>db.iterate(sql,params),arraySource:stream.arraySource,aiAsOf:information.aiAsOf})
    : legacySource : null;
  if (format === 1 && (!expectedData || Array.isArray(expectedData) || typeof expectedData !== 'object')) throw Object.assign(new Error('受信的旧金额格式规范化数据源没有返回有效数据。'),{code:'BACKUP_LEGACY_NORMALIZATION_REQUIRED',status:400});
  const meta = index.read('/snapshot/meta');
  const settings = index.has('/snapshot/data/settings') ? index.read('/snapshot/data/settings') : {};
  if (format === 1) {
    let rawSettings;
    try { rawSettings = JSON.parse(meta.settings_json || '{}'); } catch { fail('备份系统设置无效。'); }
    // Validate the raw format/timezone declarations, then compare the preview
    // with the trusted legacy normalizer. Person-name/default repairs must not
    // be mistaken for tampering, and no source metadata comparison is skipped.
    settingsMatch(meta,{...rawSettings,systemAdminRoleId:Number(meta.system_admin_role_id || 0)},format);
    normalizedLegacySettingsMatch(meta,settings,expectedData.settings,rawSettings);
    if (Number(meta.system_admin_role_id || 0) !== Number(settings.systemAdminRoleId || 0)) fail('备份管理员身份与预览不一致。');
  } else settingsMatch(meta, settings, format);
  if (backup.checksum(meta) !== backup.checksum(stream.metadataFromDatabase(db))) fail('备份系统元数据与物理来源不一致。');
  // Preview arrays influence import permission decisions. Their checksum alone
  // is not enough: compare each row with relational authority without assembling
  // any complete business list. V1 uses only the caller's trusted legacy
  // normalizer; V2 always compares its already-typed raw payload projection.
  for (const [key, table] of require('./relational-array-sources')) {
    const pointer = '/snapshot/data/' + key;
    if (index.node(pointer)?.kind !== 'array') fail('备份预览列表缺失：' + key);
    const physical = expectedData ? stream.iterateArraySource(expectedData[key])[Symbol.asyncIterator]()
      : db.iterate('SELECT payload_json FROM ' + native.quoted(table) + ' ORDER BY id');
    let count = 0;
    try {
      for (const row of index.iterateArray(pointer)) {
        const next = expectedData ? await physical.next() : physical.next();
        let payload;
        try { payload = next.done ? undefined : expectedData ? next.value : JSON.parse(next.value.payload_json); }
        catch { fail('备份关系数据快照无效：' + table); }
        if (!expectedData && table === 'audit_log') payload = require('./audit-payload').hydrateAuditPayload(payload);
        if (next.done || backup.checksum(row) !== backup.checksum(payload)) fail('备份 ' + key + ' 的预览内容与关系数据不一致。');
        if (++count % 1000 === 0) { options.signal?.throwIfAborted(); options.onProgress?.({ phase:'validating-preview', table, rows:count }); }
      }
      if (!(expectedData ? await physical.next() : physical.next()).done) fail('备份 ' + key + ' 的预览记录数与关系数据不一致。');
    } finally { await physical.return?.(); }
  }
  const tableNames = [];
  for (const module of index.keys('/snapshot/modules')) for (const table of index.keys('/snapshot/modules/' + module + '/tables')) {
    tableNames.push(table);
    const columns = native.sqlRows(db, 'PRAGMA table_info(' + native.quoted(table) + ')'), allowed = new Set(columns.map(column => column.name));
    if (!columns.length) fail('物理来源缺少关系表：' + table);
    const pointer = '/snapshot/modules/' + module + '/tables/' + table;
    const physical = db.iterate('SELECT * FROM ' + native.quoted(table) + ' ORDER BY ' + native.tableOrder(db, table));
    let count = 0;
    try {
      for (const row of index.iterateArray(pointer)) {
        if (!row || Array.isArray(row) || typeof row !== 'object' || Object.keys(row).some(key => !allowed.has(key))
          || Object.values(row).some(value => value !== null && !['string','number'].includes(typeof value))) fail('备份关系表字段或类型无效：' + table);
        if (format === 2) require('./money-v2-integrity').validateV2NumericRow(table, row, columns);
        else require('./backup-numeric').validateBackupNumericRow(table, row, columns);
        const next = physical.next();
        // Portable backups retain the pre-existing full audit shape. Restore
        // only the proven duplicate snapshot fields before comparing every
        // column; business values, spellings and all other fields stay exact.
        const physicalRow = !next.done && table === 'audit_log'
          ? require('./audit-payload').auditTableRowForBackup(next.value) : next.value;
        if (next.done || backup.checksum(row) !== backup.checksum(Object.fromEntries(Object.keys(row).map(key => [key, physicalRow[key]])))) fail('物理来源与备份关系表内容不一致：' + table);
        if (table === 'app_user' || table === 'role') {
          let payload; try { payload = JSON.parse(row.payload_json); } catch { fail('备份认证记录快照无效。'); }
          const fields = table === 'app_user' ? { id:'id', username:'username', role_id:'roleId', role:'role', status:'status' } : { id:'id', name:'name', code:'code', scope:'scope' };
          if (Object.entries(fields).some(([column, property]) => String(row[column] ?? '') !== String(payload[property] ?? ''))) fail('备份认证关系表与快照不一致。');
        }
        if (++count % 1000 === 0) { options.signal?.throwIfAborted(); options.onProgress?.({ phase:'validating-backup', table, rows:count }); }
      }
      if (!physical.next().done || count !== information.counts[table]) fail('物理来源与备份关系表记录数不一致：' + table);
    } finally { physical.return?.(); }
    const foreign = db.iterate('PRAGMA foreign_key_check(' + native.quoted(table) + ')');
    try { if (!foreign.next().done) fail('备份存在关联错误：' + table); } finally { foreign.return?.(); }
  }
  if (information.aiAsOf && (!Number.isFinite(Date.parse(information.aiAsOf)) || Date.parse(information.aiAsOf) > Date.now())) fail('AI 快照时间无效。');
  db.native.function('backup_ai_identity',{deterministic:true},value=>String(value ?? '').trim());
  const aiNow = information.aiAsOf || new Date().toISOString();
  if (native.scalar(db,'SELECT 1 FROM ai_provider_profile GROUP BY backup_ai_identity(id) HAVING COUNT(*)>1 LIMIT 1',{},0)
      || native.scalar(db,'SELECT 1 FROM ai_conversation WHERE expires_at >= $now GROUP BY backup_ai_identity(id) HAVING COUNT(*)>1 LIMIT 1',{$now:aiNow},0)) fail('备份 AI 记录编号重复。');
  if (native.scalar(db,`WITH provider_keys AS MATERIALIZED (SELECT backup_ai_identity(id) AS id FROM ai_provider_profile)
    SELECT 1 FROM ai_model m LEFT JOIN provider_keys p ON p.id=backup_ai_identity(m.provider_id)
    WHERE p.id IS NULL OR backup_ai_identity(m.model_id)='' LIMIT 1`,{},0)) fail('备份 AI 模型缺少有效供应商或模型编号。');
  const ai = stream.aiSourceFromDatabase(db, information.aiAsOf);
  const aiHash = await stream.hashCanonicalValue(ai, { filterKey: key => !/(api[-_]?key|authorization|token|secret|password|credential)/i.test(key) });
  if (aiHash.fileSha256 !== index.checksum('/snapshot/ai')) fail('物理来源与备份 AI 数据不一致。');
  const state = validation.createValidationTables(db, { tableNames, workDirectory: options.workDirectory });
  try {
    if (information.snapshotVersion >= 2) {
      const states = validation.rowIndex(state.tables, 'customer_return_account_state', 'customer_id');
      for (const account of state.tables.customer_return_account || []) {
        if (states.get(account.customer_id)?.status !== 'ready' || account.amount_format_version !== format || !Number.isSafeInteger(account.available_balance) || account.available_balance < 0) fail('备份退货账户的状态、金额格式或余额无效。');
        require('../shared/money').moneyContext(account.currency_code);
      }
    }
    if (format === 2) {
      validateFinanceMoneyRows(db, options);
      const issues = [];
      const sink = { push(issue) { if (issues.length >= 100) fail('付款快照存在过多关联错误。'); issues.push(issue); } };
      require('./money-migration').verifyEmbeddedMoney(state.tables, sink, {inheritCurrency:true});
      require('./money-migration').verifyEmbeddedPayments(state.tables, sink);
      if (issues.length) fail('商品行、付款及其分摊、渠道与原单嵌套快照不一致。');
      require('./money-v2-integrity').validateV2FundsTables(state.tables);
      // As with the object validator, always inspect immutable pricing history.
      // Both row and payload versions can otherwise be downgraded together to
      // evade a version-only prefilter while leaving confirmed history behind.
      await (options.validatePricing || require('./order-pricing').validatePricingSnapshot)({ version: information.snapshotVersion }, state.tables);
    }
  } finally { state.close(); }
  return { ...information, validation: 'relational-and-financial', requiresRelationalValidation: false };
}
module.exports = { settingsMatch, normalizedLegacySettingsMatch, validateFinanceMoneyRows, verifySnapshotFile };
