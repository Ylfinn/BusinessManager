(function(root) {
  if (!root.nativeDesktopAPI) return;
  const native=root.nativeDesktopAPI, wire=root.BusinessMoneyWire;
  let format=1, currency='NGN', generation=null;
  let epoch=0;
  let authenticationEpoch=0;
  let loggedOut=false;
  const retiredGenerations=new Set();
  const documents=new Map();
  const accounts=new Map();
  root.BusinessMoneyProtocol=Object.freeze({ get version(){return format;}, get currencyCode(){return currency;}, get contextEpoch(){return epoch;} });
  function remember(value) {
    if (!value || typeof value!=='object') return;
    if (value.settings?.amountFormatVersion===2 || value.amountFormatVersion===2) format=2;
    if (value.settings?.ledgerGeneration && value.settings.ledgerGeneration !== generation) {
      if(generation)retiredGenerations.add(generation);
      generation=value.settings.ledgerGeneration;epoch++;documents.clear();accounts.clear();
    }
    const config=value.configs?.find(row=>row.code==='currency_code');
    if (config?.value) currency=config.value;
    if (value.orderNo && (value.currencyCode || value.commissionCurrencyCode)) {
      documents.set(value.orderNo,value.currencyCode || value.commissionCurrencyCode);
      if (documents.size>2000) documents.delete(documents.keys().next().value);
    }
    if((value.id || value.accountId) && value.accountType && value.currency) accounts.set(Number(value.id || value.accountId),value.currency);
    for (const key of ['rows','orders','items','row','order','data','result','bootstrap','delta','upsert','accounts']) {
      const child=value[key];
      if (Array.isArray(child)) child.forEach(remember); else if(child && typeof child==='object') remember(child);
    }
  }
  function receive(value) {
    if(value?.amountFormatVersion===1 || value?.settings?.amountFormatVersion===1) format=1;
    remember(value);
    if (value?.amountFormatVersion===2 && value.amountEncoding==='decimal') return wire.transform(value,{direction:'decode',currencyCode:value.currencyCode || currency});
    return value;
  }
  function assertCurrent(started,value) {
    if(started!==epoch || retiredGenerations.has(value?.settings?.ledgerGeneration)) {
      throw Object.assign(new Error('登录或账本已变化，旧金额请求已取消。'),{code:'MONEY_RESPONSE_STALE'});
    }
  }
  const api={...native};
  api.login=async credentials=>{
    const started=++authenticationEpoch;
    const result=await native.login(credentials);
    if(started!==authenticationEpoch) throw Object.assign(new Error('登录请求已失效，请重新登录。'),{code:'MONEY_RESPONSE_STALE'});
    if(result?.authenticated) {
      epoch++;loggedOut=false;format=1;currency='NGN';documents.clear();accounts.clear();
    }
    return result?.authenticated ? receive(result) : result;
  };
  api.getSession=async()=>{
    const started=epoch, result=await native.getSession();
    assertCurrent(started,result);
    return result?.authenticated ? receive(result) : result;
  };
  for(const name of ['getAppState','bootstrapDatabase','queryDatabaseList','queryDatabaseStats','queryDatabaseDetail']) api[name]=async options=>{
    const started=epoch;
    let request=options;
    if(format===2 && ['commissionCollectionPreview','commissionReturnPreview','commissionRuleSimulation','orderPricingPreview','orderPricingOperation'].includes(options?.module)) {
      const code=options.rule?.currencyCode || options.currencyCode || documents.get(options.businessNo || options.sourceOrderNo || options.operationPayload?.orderNo) || currency;
      request=wire.transform(options,{currencyCode:code,input:true});
    }
    const value=await native[name](request);
    assertCurrent(started,value);
    // The customer-funds page already owns an explicit decimal UI contract.
    if(options?.module==='customerFunds') { remember(value); return value; }
    return receive(value);
  };
  api.mutateDatabase=async mutation=>{
    const started=epoch;
    let request=mutation;
    if(format===2) {
      const payload=mutation.payload || {};
      const accountCode=mutation.action?.includes('finance') ? accounts.get(Number(payload.fromAccountId || payload.accountId || payload.financeAccountId
        || (mutation.action==='desktop-finance-account-save'?payload.id:0))) : null;
      const code=payload.currencyCode || payload.currency || accountCode || documents.get(payload.orderNo || payload.sourceOrderNo) || currency;
      const fieldCurrency=(field,record)=>mutation.action==='desktop-finance-period-close-month' && field==='actualBalance' ? accounts.get(Number(record.accountId))
        : field==='targetAmount' ? accounts.get(Number(payload.toAccountId)) : field==='feeAmount' ? accounts.get(Number(payload.feeAccountId || payload.fromAccountId)) : null;
      request={...mutation,payload:mutation.action?.startsWith('desktop-customer-funds-') ? payload : wire.transform(payload,{currencyCode:code,input:true,fieldCurrency}),
        meta:{...mutation.meta,moneyProtocolVersion:2}};
    }
    const value=await native.mutateDatabase(request);
    assertCurrent(started,value);
    return mutation.action?.startsWith('desktop-customer-funds-') ? value : receive(value);
  };
  api.commitImport=async payload=>{const started=epoch,value=await native.commitImport(payload);assertCurrent(started,value);return receive(value);};
  api.onAppStateUpdated=callback=>native.onAppStateUpdated(value=>{
    if(loggedOut || retiredGenerations.has(value?.settings?.ledgerGeneration)) return;
    callback(receive(value));
  });
  api.logout=async()=>{authenticationEpoch++;epoch++;loggedOut=true;format=1;currency='NGN';documents.clear();accounts.clear();return native.logout();};
  Object.defineProperty(root,'desktopAPI',{value:Object.freeze(api),writable:false,configurable:false});
})(window);
