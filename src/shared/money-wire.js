(function(root,factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('./money') : root.BusinessMoney);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.BusinessMoneyWire = api;
})(typeof globalThis === 'object' ? globalThis : this,function(money) {
  const FIELDS = new Set(`price originalPrice basePrice listPrice unitPrice discountedPrice amount baseSalary totalSalary
    orderAmount payableAmount paidAmount arrearsAmount cashAmount actualAmount actualPaidAmount returnDeduction commissionDeduction
    prepaymentDeduction returnSourceDeduction returnUntrackedDeduction returnBalance commissionBalance commissionRecoveryBalance
    openingBalance actualBalance systemBalance targetAmount feeAmount minAmount maxAmount bonusAmount thresholdAmount threshold
    manualUnitPrice currentUnitPrice deductionAmount grossAmount receivedAmount remaining refundDeduction refundDeductionAmount
    returnDeductionAmount commissionDeductionAmount commissionBalanceDeduction commissionAutoDeduction commissionEarned commissionWalletCredit
    commissionDeferred commissionRecoveryApplied paymentAmount commissionBase commissionAmount originalCommissionEarned commissionReversal
    commissionRecovery priceDifference beforePrice afterPrice beforeOriginalPrice afterOriginalPrice customerCommission salesCommission moneyStep
    baseAmount previousBase nextBase currentBaseAmount currentAmount remainingReceivable confirmedTotal confirmedUnitPrice tierMinAmount componentEarned eligibleBase deduction wallet deferred earned instantDeduction walletCredit
    recovery recoveryAmount recoveryDelta balanceDelta availableBalance recoveryBalance grossDeferred deferredRecovery recoveryOffset netPayable grossEarned
    offlinePaid offlineAmount reversalAmount settledAmount recoveryRaised remainingRecovery lifetimeEarned walletCredited deferredAmount earnedAmount adjustmentAmount balance balanceAfter closingBalance incomeAmount expenseAmount transferInAmount
    transferOutAmount openingAdjustment reconciliationAdjustment reversalAdjustment difference arrears returnsAmount pastPayment paymentCommission
    returnCommission receivedPlusCommission performanceAmount totalReceived actualReceived actualRefunded orderSettlement receivableReduction
    returnReceivableReduction grossReturnAmount commissionBenefitRetained commissionReturnedEligibleBase commissionInstantDeductionReversal
    commissionWalletCreditReversal commissionDeferredReversal commissionWalletBalanceDebit customerReturnBalance customerReturnReservedBalance
    customerCommissionBalance customerCommissionRecovery customerCommissionRecoveryOutstanding customerCommissionRecoveryApplied
    customerCommissionRecoveryRecredited salesCommissionRecovery salesCommissionRecoveryOutstanding salesCommissionRecoveryApplied
    deletedPreviousArrearsAmount salesAmount amountTotal paidTotal dueAmount totalAmount returnCreditAdjustment returnCreditDelta
    outstanding suggestedCashAmount automaticCommissionDeduction walletAmount recoveryApplied currentArrears
    prepayment reservedPrepayment availableReturnBalance reservedReturnBalance refundableReturnBalance availableDelta reservedDelta over30Amount over60Amount over90Amount
    commissionBalanceRestored rawAmount postedAmount priorAmount nextAmount carriedOpeningBalance adjustedOpeningBalance openingAmount
    amountDelta baseDelta instantDelta walletDelta deferredDelta earnedDelta walletLedgerDelta reversedAmount
    baseUnitPrice originalAmount linePriceAmount itemDiscountAmount orderDiscountAmount orderDiscountAllocated confirmedOrderAmount otherOrdersArrearsAmount`.split(/\s+/).filter(Boolean));
  function transform(value, { direction='encode', currencyCode=null, input=false, fieldCurrency=null } = {}) {
    const sourceEncoding = direction === 'encode' ? 'minor-integer' : 'decimal';
    const targetEncoding = direction === 'encode' ? 'decimal' : 'minor-integer';
    function visit(record, inherited, path, confirmedInherited=null) {
      if (Array.isArray(record)) return record.map((entry,index)=>visit(entry,inherited,`${path}[${index}]`,confirmedInherited));
      if (!record || typeof record !== 'object') return record;
      if (!input && record.amountEncoding === targetEncoding) return record;
      if (record.encoding === 'exact-ratio') return { ...record };
      const declared = record.currencyCode || record.commissionCurrencyCode || record.money_currency_code || record.currency_code
        || (typeof record.currency==='string'?record.currency:record.currency?.code) || (record.moneyStep!==undefined?record.code:null);
      const confirmedCurrency=record.confirmedCurrency || confirmedInherited;
      let currency = declared ? money.moneyContext(declared).currencyCode : inherited;
      if (Object.prototype.hasOwnProperty.call(record,'currencyCode') && record.currencyCode === null) currency=null;
      const result = {};
      for (const [key,entry] of Object.entries(record)) {
        if(['stockByColor','warnByColor'].includes(key)) {result[key]={...entry};continue;}
        if(key==='balances' && Array.isArray(entry) && entry.every(pair=>Array.isArray(pair) && pair.length===2 && typeof pair[0]==='string')) {
          result[key]=entry.map(([code,amount])=>[code,amount===null?null:direction==='encode'
            ? input && typeof amount==='string' ? amount : money.minorToDecimal(money.checkedMinor(amount),code)
            : money.decimalToMinor(amount,code,{posting:false})]);
          continue;
        }
        if(key==='balancesByCurrency' || key==='balancesByAccountType') {
          const convertMap=map=>Object.fromEntries(Object.entries(map).map(([code,amount])=>[code,amount===null?null:
            direction==='encode'?money.minorToDecimal(money.checkedMinor(amount),code):money.decimalToMinor(amount,code,{posting:false})]));
          result[key]=key==='balancesByCurrency'?convertMap(entry):Object.fromEntries(Object.entries(entry).map(([type,map])=>[type,convertMap(map)]));
          continue;
        }
        if ((FIELDS.has(key) || record.amountFields?.includes(key) || (key==='total' && /\.(fulfillment|priceChange)$/.test(path))) && entry !== null && entry !== undefined && entry !== '' && typeof entry !== 'object') {
          const amountCurrency=fieldCurrency?.(key,record,path) || (['confirmedTotal','confirmedUnitPrice'].includes(key)?confirmedCurrency:null) || currency;
          if (!amountCurrency) throw Object.assign(new Error(`金额字段 ${path}.${key} 缺少币种。`), { code:'MONEY_WIRE_CURRENCY_REQUIRED' });
          if (direction === 'encode') {
            // Inputs already written as decimal strings (new receipt forms)
            // are not converted a second time. All numeric inputs are minor units.
            result[key] = input && typeof entry === 'string' ? entry : money.minorToDecimal(money.checkedMinor(entry),amountCurrency);
          } else result[key] = money.decimalToMinor(entry,amountCurrency,{posting:false});
        } else result[key] = visit(entry,currency,`${path}.${key}`,confirmedCurrency);
      }
      if (record.amountEncoding === sourceEncoding) result.amountEncoding=targetEncoding;
      return result;
    }
    return visit(value,currencyCode,'result');
  }
  function envelope(value,currencyCode) {
    if (typeof value?.then === 'function') throw new TypeError('金额响应必须等待查询完成后编码。');
    if (!value || typeof value !== 'object' || value.amountEncoding === 'decimal') return value;
    const result=transform(value,{currencyCode});
    return { ...result, amountFormatVersion:2, amountEncoding:'decimal', currencyCode:result.currencyCode === undefined ? currencyCode : result.currencyCode };
  }
  return { fields:FIELDS, transform,envelope };
});
