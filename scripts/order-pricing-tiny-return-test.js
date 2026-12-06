const assert=require('node:assert/strict');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),{store}=f,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Per unit regardless of allocated naira',type:process.argv.includes('--monthly')?'monthly_tier':'custom',currencyCode:'NGN',fulfillmentType:'monthly',components:[{type:'per_unit',amount:'100'}],...(process.argv.includes('--monthly')?{tiers:[{minAmount:'0',maxAmount:null,rate:0}]}:{})});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
  const category=await action('desktop-goods-category-save',{name:'Tiny allocated value'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'100',stock:2000,customerCommissionRate:0});
  await store.mutateFinanceInDatabase('desktop-finance-account-save',{...actor,name:'Cash',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01'});
  const accountId=f.readTable('finance_account')[0].id;await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{...actor,enabled:1});
  const input={...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:1000}],pricing:{order:{kind:'amount',value:'99900'}}};
  const preview=(await store.queryDatabaseDetail({module:'orderPricingPreview',...input})).row;
  const order=(await store.mutateDesktopOrderCreateInDatabase({...input,reason:'Small positive net value',operationId:'tiny-net-order-pricing-01',previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision})).order;
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'100',collection:true,paymentTenders:[{method:'现金',amount:'100',financeAccountId:accountId}]});
  const initial=f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0);
  assert.equal(initial,10000000);
  const result=await action('desktop-return-save',{customer:'Buyer',sourceOrderNo:order.orderNo,items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,size:'8',color:'NATURE',quantity:1,unitPrice:'100'}]});
  assert.equal(result.row.grossReturnAmount,0,'cumulative refund for 1 of 1000 items in a 100 naira line is 0 naira');
  assert.equal(f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),9990000,'one returned physical unit must reverse its 100 naira per-unit reward even when its net refund rounds to zero');
  const returnItems=quantity=>({customer:'Buyer',sourceOrderNo:order.orderNo,items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,size:'8',color:'NATURE',quantity,unitPrice:'100'}]});
  assert.equal((await action('desktop-return-save',returnItems(4))).row.grossReturnAmount,100);
  const last=await action('desktop-return-save',returnItems(995));assert.equal(last.row.grossReturnAmount,9900);
  assert.equal(f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),0);
  await action('desktop-return-delete',{id:last.row.id,returnNo:last.row.returnNo,reason:'Correct final return'});
  assert.equal(f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),9950000);

  const paidGoods=await action('desktop-goods-save',{categoryId:category.id,size:'10',color:'NATURE',originalPrice:'200',stock:10,customerCommissionRate:0});
  const freeGoods=await action('desktop-goods-save',{categoryId:category.id,size:'12',color:'NATURE',originalPrice:'0',stock:10,customerCommissionRate:0});
  const earnedFor=orderId=>f.readTable('customer_commission_ledger').filter(row=>row.order_id===orderId).reduce((sum,row)=>sum+row.earned_amount,0);
  const pricedOrder=async(items,discount,operationId)=>{
    const input={...actor,customer:'Buyer',items,pricing:{order:{kind:'amount',value:discount}}};
    const preview=(await store.queryDatabaseDetail({module:'orderPricingPreview',...input})).row;
    return (await store.mutateDesktopOrderCreateInDatabase({...input,reason:'Independent per-unit quantity boundary',operationId,
      previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision})).order;
  };
  const collect100=order=>store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'100',collection:true,
    paymentTenders:[{method:'现金',amount:'100',financeAccountId:accountId}]});
  const returnLine=(order,line,quantity)=>action('desktop-return-save',{customer:'Buyer',sourceOrderNo:order.orderNo,
    items:[{goodsId:line.goodsId,sourceOrderLineId:line.lineId,size:line.size,color:line.color,quantity,unitPrice:String(line.unitPrice/100)}]});

  // A catalog item that was already free earned no paid-quantity reward. It
  // cannot retain another item's reward after that paid item is fully returned.
  const withFree=await pricedOrder([{goodsId:paidGoods.id,quantity:1},{goodsId:freeGoods.id,quantity:1}],'100','tiny-net-originally-free-01');
  await collect100(withFree);
  assert.equal(earnedFor(withFree.id),10000,'one paid item earns 100 naira; the zero-price item earns zero');
  const paidLine=withFree.items.find(row=>row.goodsId===paidGoods.id),freeLine=withFree.items.find(row=>row.goodsId===freeGoods.id);
  const paidReturn=await returnLine(withFree,paidLine,1);
  assert.equal(paidReturn.row.grossReturnAmount,10000);
  assert.equal(paidReturn.row.commissionReversal,10000,'returning the only paid item reverses its entire 100 naira reward');
  assert.equal(earnedFor(withFree.id),0,'a pre-existing free item cannot acquire a reward during return reconciliation');
  const freeReturn=await returnLine(withFree,freeLine,1);
  assert.equal(freeReturn.row.grossReturnAmount,0);
  assert.equal(earnedFor(withFree.id),0,'returning the free item neither creates nor reverses commission');
  await action('desktop-return-delete',{id:freeReturn.row.id,returnNo:freeReturn.row.returnNo,reason:'Restore free catalog item'});
  assert.equal(earnedFor(withFree.id),0);
  await action('desktop-return-delete',{id:paidReturn.row.id,returnNo:paidReturn.row.returnNo,reason:'Restore originally paid item'});
  assert.equal(earnedFor(withFree.id),10000);

  // This zero remaining amount has a different origin: the original 100 naira
  // line was fully paid, then 999/1000 returned units rounded to all 100 naira.
  // The last retained physical item still owns its original 100 naira reward.
  const zeroTail=await pricedOrder([{goodsId:goods.id,quantity:1000}],'99900','tiny-net-zero-retained-tail-01');
  await collect100(zeroTail);
  assert.equal(earnedFor(zeroTail.id),10000000);
  const almostAll=await returnLine(zeroTail,zeroTail.items[0],999);
  assert.equal(almostAll.row.grossReturnAmount,10000);
  assert.equal(earnedFor(zeroTail.id),10000,'one physical item remains even when cumulative rounding consumes the complete net amount');
  const finalUnit=await returnLine(zeroTail,zeroTail.items[0],1);
  assert.equal(finalUnit.row.grossReturnAmount,0);
  assert.equal(earnedFor(zeroTail.id),0,'the final zero-value return reverses the last 100 naira reward');
  await action('desktop-return-delete',{id:finalUnit.row.id,returnNo:finalUnit.row.returnNo,reason:'Restore rounded zero-value final item'});
  assert.equal(earnedFor(zeroTail.id),10000);

  // Splitting one fully paid order into two receipts cannot turn a 100 naira
  // unit reversal into two independently rounded 50 naira reversals of zero.
  const splitPaid=await pricedOrder([{goodsId:goods.id,quantity:1000}],'99800','tiny-net-split-payment-01');
  await collect100(splitPaid);await collect100(splitPaid);
  const originalSplitPayments=structuredClone(f.readTable('order_payment').filter(row=>row.order_id===splitPaid.id));
  assert.deepEqual(originalSplitPayments.map(row=>row.commission_earned),[5000000,5000000]);
  for(const [index,refund] of [0,0,100,0].entries()) {
    const returned=await returnLine(splitPaid,splitPaid.items[0],1);
    assert.equal(returned.row.grossReturnAmount,refund,'200 naira over 1000 units has cumulative refunds 0,0,1,1 naira');
    assert.equal(returned.row.commissionReversal,10000,'each returned unit reverses exactly 100 naira across both original receipts');
    assert.equal(earnedFor(splitPaid.id),(999-index)*10000);
  }
  const splitRemainder=await returnLine(splitPaid,splitPaid.items[0],996);
  assert.equal(splitRemainder.row.grossReturnAmount,19900);
  assert.equal(earnedFor(splitPaid.id),0);
  await action('desktop-return-delete',{id:splitRemainder.row.id,returnNo:splitRemainder.row.returnNo,reason:'Restore split-payment final return'});
  assert.equal(earnedFor(splitPaid.id),9960000);
  assert.deepEqual(f.readTable('order_payment').filter(row=>row.order_id===splitPaid.id),originalSplitPayments,'quantity reconciliation must preserve both original payment snapshots');
  await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  console.log('ORDER_PRICING_TINY_RETURN_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
