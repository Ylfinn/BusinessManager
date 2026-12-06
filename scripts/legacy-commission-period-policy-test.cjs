'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
if(process.argv.includes('--native') && !process.versions.electron){
  const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);
}
const format=Number(process.argv.find(arg=>arg.startsWith('--format='))?.slice(9));
if(!format){
  const outcomes=[];
  for(const entry of [{version:1},{version:2},{version:1,cross:true}]){
    const version=entry.version,result=require('node:child_process').spawnSync(process.execPath,[__filename,...process.argv.slice(2),'--format='+version,...(entry.cross?['--cross']:[])],
      {env:process.env,windowsHide:true,encoding:'utf8'});
    process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');
    outcomes.push({format:version,crossVersion:entry.cross===true,exitCode:result.status});if(result.status!==0){process.exitCode=1;break;}
  }
  console.log('LEGACY_COMMISSION_PERIOD_POLICY',JSON.stringify(outcomes));
}else{
  const helper=require('./store-source-fixture.cjs');
  const stability=helper.captureStability(['src/store.js','src/store/customer-commission.js','src/shared/money.js','src/shared/money-fields.json','src/store/money-migration.js'],[__filename,'fixtures/money-v2-runtime.cjs']);
  const actor={actor:'admin',actorUsername:'admin',actorId:1},native=process.argv.includes('--native');
  const record={name:'legacy-commission-period-policy',directory:helper.fixtureDirectory('legacy-period-outcome'),format,engine:native?'better-sqlite3':'node:sqlite',checks:[],
    qualification:'Real store mutation entry points and isolated historical ledger/payment rows; no live ledger or release acceptance.'};
  let f,api,activeFormat=format;
  const privateModulePath=path.resolve(__dirname,'../src/store/customer-commission.js'),Module=require('node:module');
  const privateModule=new Module(privateModulePath,module);privateModule.filename=privateModulePath;privateModule.paths=Module._nodeModulePaths(path.dirname(privateModulePath));
  privateModule._compile(fs.readFileSync(privateModulePath,'utf8')+'\nmodule.exports.__legacySettlementReference=settleLegacyCommissionCompatibility;module.exports.__legacyPolicySources=settledLegacyPolicySources;',privateModulePath);
  const legacyReference=value=>connection(db=>{
    db.run('BEGIN');try{const result=require('../src/shared/money-scope').withMoneyScope({amountFormatVersion:format,currencyCode:'NGN'},
      ()=>privateModule.exports.__legacySettlementReference(db,{...value,...actor}));db.run('COMMIT');return result;}
    catch(error){db.run('ROLLBACK');throw error;}
  });
  const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  async function connection(fn){const handle=await api.openSqliteDatabase(false);try{return await fn(handle.db);}finally{handle.db.close();}}
  const read=(sql,params={})=>connection(db=>api.sqlRows(db,sql,params));
  const mutation=(action,value)=>f.store.mutateCustomerCommissionInDatabase(action,{...value,...actor});
  const action=(name,value)=>f.store.mutateActionInDatabase(name,{...value,...actor});
  const check=(name,fn)=>{fn();record.checks.push({name,passed:true});};
  const unit=(value,currency='NGN')=>activeFormat===2?require('../src/shared/money').decimalToMinor(String(value),currency,{posting:false}):Number(value);
  async function originalFacts(){const result={};for(const table of ['order_payment','order_payment_item_allocation','sales_order','sales_order_item','stock_history','goods'])
    result[table]=hash(await read('SELECT * FROM '+table+' ORDER BY rowid'));return result;}
  async function makeCustomer(name){return action('desktop-customer-save',{name,salesRep:'Policy Rep'});}
  async function seed(customer,period,values,{currency='NGN',modern=[],returns=[],order=null}={}){
    await connection(db=>{
      db.run('BEGIN');try{
        const insert=(table,row)=>{const columns=Object.keys(row);db.run('INSERT INTO '+table+'('+columns.join(',')+') VALUES('+columns.map(column=>'$'+column).join(',')+')',
          Object.fromEntries(columns.map(column=>['$'+column,row[column]])));};
        let rule=api.sqlRows(db,"SELECT id FROM commission_rule WHERE code='legacy-product-rate-monthly'")[0];
        if(!rule){insert('commission_rule',{code:'legacy-product-rate-monthly',name:'Frozen legacy monthly',is_system:1,created_by:'system-migration',created_at:'2020-01-01',updated_at:'2020-01-01',payload_json:'{}'});rule={id:api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id};}
        let version=api.sqlRows(db,'SELECT id FROM commission_rule_version WHERE rule_id=$id AND version_no=1',{$id:rule.id})[0];
        if(!version){
          const frozen={code:'legacy-product-rate-monthly-v1',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly',currencyCode:'NGN',moneyStep:unit(100),payloadVersion:1};
          insert('commission_rule_version',{rule_id:rule.id,version_no:1,status:'retired',rule_type:'product_rate',basis_type:'actual_payment',tier_algorithm:'volume',fulfillment_type:'monthly',
            deduction_rate_scale:0,currency_code:'NGN',money_step:unit(100),business_time_zone:'Africa/Lagos',snapshot_json:JSON.stringify(frozen),
            created_by:'system-migration',created_at:'2020-01-01',updated_at:'2020-01-01',payload_json:JSON.stringify(frozen)});
          version={id:api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id};
        }
        const add=(amount,legacy,event='legacy_payment_earned')=>{
          const money=unit(amount,currency),time=period+'-15 12:00:00',suffix=crypto.randomUUID(),isReturn=event==='legacy_return_reversal';
          let paymentId=null;
          if(!isReturn){const payload={time,amount:money*20,cashAmount:money*20,commissionEarned:money,commissionDeferred:money,customerCommissionRate:0.05,
            customerCommissionRateLockedAt:time,currencyCode:currency};
            if(order)Object.assign(payload,{orderId:order.id,orderNo:order.orderNo,customerId:customer.id,customer:customer.name,salesRep:'Policy Rep',method:'cash',source:'legacy_collection',recordedAction:true});
            insert('order_payment',{...(order?{order_id:order.id,order_no:order.orderNo,customer_key:customer.name.toLowerCase(),sales_rep:'Policy Rep',sales_rep_key:'policy rep',method:'cash',source:'legacy_collection'}:{}),customer_id:customer.id,customer:customer.name,pay_time:time,amount:money*20,cash_amount:money*20,
              customer_commission_rate:0.05,customer_commission_rate_locked_at:time,commission_earned:money,commission_deferred:money,
              commission_event_key:'period-policy:'+suffix,commission_period:period,recorded_action:1,payload_json:JSON.stringify(payload)});
            paymentId=api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id;
            if(order){payload.id=paymentId;payload.commissionEventKey='period-policy:'+suffix;payload.commissionPeriod=period;
              db.run('UPDATE order_payment SET payload_json=$payload WHERE id=$id',{$payload:JSON.stringify(payload),$id:paymentId});
              const parent=api.sqlRows(db,'SELECT payload_json FROM sales_order WHERE id=$id',{$id:order.id})[0],saved=JSON.parse(parent.payload_json);
              Object.assign(saved,{paidAmount:money*20,arrearsAmount:0,financialEffective:true,paymentRecords:[...(saved.paymentRecords||[]),payload]});
              db.run('UPDATE sales_order SET paid_amount=$amount,arrears_amount=0,payload_json=$payload WHERE id=$id',{$amount:money*20,$payload:JSON.stringify(saved),$id:order.id});
            }
          }
          insert('customer_commission_ledger',{event_key:'period-policy:'+suffix,customer_id:customer.id,customer_name_snapshot:customer.name,period,event_type:legacy?event:'earn',occurred_at:time,
            payment_id:paymentId,...(order?{order_id:order.id}:{}),rule_version_id:legacy?version.id:null,currency_code:currency,base_amount:money*20,earned_amount:money,deferred_amount:money,
            status:'posted',source_type:isReturn?'return_order':'order_payment',source_id:String(paymentId||suffix),actor:legacy?'system-migration':'admin',created_at:time,
            payload_json:JSON.stringify(legacy?{migrated:true,preservedEarnedAmount:money}:{modern:true})});
        };
        for(const value of values)add(value,true);for(const value of returns)add(value,true,'legacy_return_reversal');for(const value of modern)add(value,false);
        db.run('COMMIT');
      }catch(error){db.run('ROLLBACK');throw error;}
    });
    return customer;
  }
  async function immutableEarnings(customer){return hash(await read("SELECT * FROM customer_commission_ledger WHERE customer_id=$id AND event_type<>'settlement' ORDER BY id",{$id:customer.id}));}
  async function commissionBook(){const result={};for(const table of ['customer','customer_commission_ledger','customer_commission_account','customer_commission_period',
    'customer_commission_payable','customer_commission_payable_item','customer_commission_settlement','business_no_counter','audit_log','dashboard_revision',
    'order_payment','order_payment_item_allocation','sales_order','sales_order_item','stock_history','goods','commission_rule_version','customer_return_account'])
    result[table]=hash(await read('SELECT * FROM '+table+' ORDER BY rowid'));return result;}
  async function rejectUnchanged(label,operation,predicate){const before=await commissionBook();await assert.rejects(operation,predicate);
    const after=await commissionBook();check(label+': rejection is atomic',()=>assert.deepEqual(after,before));}
  async function generateAndPay(customer,period,expected,{legacy=true,removeCustomer=false}={}){
    const original=await originalFacts(),earned=await immutableEarnings(customer);
    await mutation('desktop-commission-period-generate',{period});
    const payable=(await read('SELECT * FROM customer_commission_payable WHERE customer_id=$id AND period=$period',{$id:customer.id,$period:period}))[0];
    check(customer.name+': posted monthly entitlement',()=>assert.equal(payable.net_payable,unit(expected)));
    if(legacy){const saved=JSON.parse(payable.payload_json);check(customer.name+': original raw and major-unit step snapshot',()=>{
      assert.equal(saved.rawEntitlement,String(unit(expected-50)));assert.equal(saved.legacyMonthlyPolicy.moneyStep,String(unit(100)));
    });}
    await mutation('desktop-commission-period-review',{period,reason:'Independent frozen monthly policy review'});
    await mutation('desktop-commission-payable-settle',{payableId:payable.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'POLICY-'+period,reason:'Independent external payment'});
    await assert.rejects(mutation('desktop-commission-payable-settle',{payableId:payable.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'DUPLICATE',reason:'Duplicate must fail'}),/已复核|重复|结算/);
    await assert.rejects(legacyReference({customerId:customer.id,period,currencyCode:'NGN'}),/已结算/);
    const numbers=await read('SELECT counter_key,max_no FROM business_no_counter ORDER BY counter_key');
    const again=await mutation('desktop-commission-period-generate',{period,reopenReviewed:true,reason:'Recheck paid coverage'});
    check(customer.name+': no second payable or number reservation',()=>assert.equal(again.payableCount,0));
    assert.deepEqual(await read('SELECT counter_key,max_no FROM business_no_counter ORDER BY counter_key'),numbers);
    const currentFacts=await originalFacts(),currentEarnings=await immutableEarnings(customer);
    check(customer.name+': source payments, rates, stock and principal retained',()=>assert.deepEqual(currentFacts,original));
    check(customer.name+': original raw earnings retained',()=>assert.equal(currentEarnings,earned));
    const deletion=await f.store.queryCustomerDeleteBlockReason({id:customer.id});check(customer.name+': raw settled coverage permits cleanup',()=>assert.equal(deletion.reason,''));
    if(removeCustomer){await action('desktop-customer-delete',{id:customer.id});assert.equal((await read('SELECT id FROM customer WHERE id=$id',{$id:customer.id})).length,0);}
    return payable;
  }
  (async()=>{
    let bodyError;
    try{
      if(process.argv.includes('--cross')){
        let legacyBackup,legacyHash,paidCustomer,pendingCustomer,reviewedCustomer,noHashCustomer,paidId,pendingId,reviewedId,noHashId;
        f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',completeOnboarding:true,beforeMigration:async store=>{
          process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='0';process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE=native?'0':'1';
          f={root:process.env.BUSINESS_MANAGER_USER_DATA,store};api=helper.compileStore('openSqliteDatabase,sqlRows',f.root).api;
          await action('desktop-sales-rep-save',{name:'Policy Rep',baseSalary:0,commissionRate:0});
          const parent=async customer=>{
            const category=await action('desktop-goods-category-save',{name:'Cross-version '+customer.id});
            const goods=await action('desktop-goods-save',{name:'Historical source',categoryId:category.id,originalPrice:241000,stock:2,size:'8',color:'NATURE'});
            const order=(await store.mutateDesktopOrderCreateInDatabase({customer:customer.name,items:[{goodsId:goods.id,quantity:1}],...actor})).order;
            await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:0,collection:true,...actor});return order;
          };
          paidCustomer=await makeCustomer('V1 paid monthly');await seed(paidCustomer,'2018-01',[12050],{order:await parent(paidCustomer)});
          pendingCustomer=await makeCustomer('V1 pending monthly');await seed(pendingCustomer,'2018-02',[12050],{order:await parent(pendingCustomer)});
          reviewedCustomer=await makeCustomer('V1 reviewed monthly');await seed(reviewedCustomer,'2018-03',[12050],{order:await parent(reviewedCustomer)});
          noHashCustomer=await makeCustomer('V1 historical reviewed without hash');await seed(noHashCustomer,'2018-04',[12050],{order:await parent(noHashCustomer)});
          record.qualification+=' Cross-version case retains independent real zero collections with zero commission and replays isolated historical nonzero 241000 cash/base at frozen 5%; the legacy encoding is constructed, not a production capture.';
          const historical=await read(`SELECT p.id,p.recorded_action,p.amount,p.cash_amount,p.customer_commission_rate,p.customer_commission_rate_locked_at,
            l.base_amount,l.earned_amount,l.deferred_amount,l.order_id,l.payment_id,p.order_id AS paymentOrderId,s.paid_amount,s.arrears_amount
            FROM customer_commission_ledger l JOIN order_payment p ON p.id=l.payment_id JOIN sales_order s ON s.id=p.order_id
            WHERE l.event_type='legacy_payment_earned' ORDER BY p.id`);
          check('Historical encoding has nonzero cash/base, frozen five percent and matching parent payment facts',()=>{
            assert.equal(historical.length,4);for(const row of historical){
              assert.equal(row.recorded_action,1);assert.equal(row.amount,241000);assert.equal(row.cash_amount,241000);assert.equal(row.base_amount,row.cash_amount);
              assert.equal(row.customer_commission_rate,0.05);assert(row.customer_commission_rate_locked_at);assert.equal(row.earned_amount,12050);
              assert.equal(row.deferred_amount,row.earned_amount);assert.equal(row.base_amount*row.customer_commission_rate,row.earned_amount);
              assert.equal(row.order_id,row.paymentOrderId);assert.equal(row.payment_id,row.id);assert.equal(row.paid_amount,row.amount);assert.equal(row.arrears_amount,0);
            }
          });
          const zero=await read(`SELECT p.amount,p.cash_amount,p.commission_earned,p.commission_deferred,l.earned_amount,l.deferred_amount
            FROM order_payment p LEFT JOIN customer_commission_ledger l ON l.event_key=p.commission_event_key
            WHERE p.recorded_action=1 AND p.amount=0 ORDER BY p.id`);
          check('Independent recorded zero collections retain zero earned and deferred commission',()=>{
            assert.equal(zero.length,4);for(const row of zero){
              for(const field of ['amount','cash_amount','commission_earned','commission_deferred'])assert.equal(row[field],0);
              assert.equal(row.earned_amount??0,0);assert.equal(row.deferred_amount??0,0);
            }
          });
          await mutation('desktop-commission-period-generate',{period:'2018-01'});
          await mutation('desktop-commission-period-review',{period:'2018-01',reason:'Review original major-unit policy'});
          paidId=(await read("SELECT id FROM customer_commission_payable WHERE period='2018-01'"))[0].id;
          await mutation('desktop-commission-payable-settle',{payableId:paidId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'V1-PAID',reason:'Original V1 payment'});
          await mutation('desktop-commission-period-generate',{period:'2018-02'});
          pendingId=(await read("SELECT id FROM customer_commission_payable WHERE period='2018-02'"))[0].id;
          await mutation('desktop-commission-period-generate',{period:'2018-03'});
          await mutation('desktop-commission-period-review',{period:'2018-03',reason:'Original V1 approval before unit conversion'});
          reviewedId=(await read("SELECT id FROM customer_commission_payable WHERE period='2018-03'"))[0].id;
          await mutation('desktop-commission-period-generate',{period:'2018-04'});
          await mutation('desktop-commission-period-review',{period:'2018-04',reason:'Original historical approval with source items'});
          noHashId=(await read("SELECT id FROM customer_commission_payable WHERE period='2018-04'"))[0].id;
          await connection(db=>{const row=api.sqlRows(db,'SELECT payload_json FROM customer_commission_payable WHERE id=$id',{$id:noHashId})[0],saved=JSON.parse(row.payload_json);
            delete saved.basisFingerprint;db.run('UPDATE customer_commission_payable SET payload_json=$payload WHERE id=$id',{$id:noHashId,$payload:JSON.stringify(saved)});});
          legacyBackup=await store.queryBusinessBackupSnapshot();legacyHash=require('../src/store/business-backup').checksum(legacyBackup);
          await store.queryBusinessBackupInfo(legacyBackup.snapshot);
          const sourceBefore=JSON.stringify(legacyBackup),plan=require('../src/store/money-migration').planMoneyMigration(legacyBackup,
            {confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true});
          assert.equal(plan.canConvert,true,JSON.stringify(plan.issues));assert.equal(JSON.stringify(legacyBackup),sourceBefore);
          check('Real V1 generated and paid snapshots export and migrate without changing their source',()=>assert(plan.proposedBackup));
          check('Original complete source backup hash is preserved by conversion',()=>assert.equal(require('../src/store/business-backup').checksum(legacyBackup),legacyHash));
          return {confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true};
        }});
        activeFormat=2;record.directory=f.root;record.crossVersion=true;
        process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='0';process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE=native?'0':'1';
        api=helper.compileStore('openSqliteDatabase,sqlRows',f.root).api;
        const converted=JSON.parse((await read('SELECT payload_json FROM customer_commission_payable WHERE id=$id',{$id:paidId}))[0].payload_json),policy=converted.legacyMonthlyPolicy;
        check('Registered policy fields all scale from naira to kobo once',()=>{
          assert.equal(converted.rawEntitlement,'1205000');assert.equal(converted.deferredAmount,1210000);assert.equal(converted.entitlementStorageFormatVersion,2);
          assert.equal(policy.storageFormatVersion,2);assert.equal(String(policy.moneyStep),'10000');assert.equal(policy.rawDeferred,'1205000');
          assert.equal(policy.postedDeferred,'1210000');assert.equal(policy.rawEntitlement,'1205000');assert.equal(policy.postedEntitlement,'1210000');
          assert.equal(policy.roundingDifference,'5000');assert.deepEqual(policy.buckets.map(bucket=>[bucket.rawDeferred,bucket.postedDeferred]),[['1205000','1210000']]);
          assert.equal(require('../src/store/business-backup').checksum(legacyBackup),legacyHash);
        });
        const snapshot=await f.store.queryBusinessBackupSnapshot();await f.store.queryBusinessBackupInfo(snapshot.snapshot);
        check('Complete V2 backup verifier accepts converted policy money fields',()=>assert.equal(snapshot.snapshot.amountFormatVersion,2));
        const convertedSource=await read(`SELECT p.cash_amount,p.amount,p.customer_commission_rate,l.base_amount,l.earned_amount,l.deferred_amount,s.paid_amount
          FROM customer_commission_ledger l JOIN order_payment p ON p.id=l.payment_id JOIN sales_order s ON s.id=p.order_id
          WHERE l.event_type='legacy_payment_earned' ORDER BY p.id`);
        check('Converted source cash, base, raw entitlement, rate and paid principal retain their exact relationship',()=>{
          assert.equal(convertedSource.length,4);for(const row of convertedSource){
            assert.equal(row.cash_amount,24100000);assert.equal(row.amount,row.cash_amount);assert.equal(row.base_amount,row.cash_amount);
            assert.equal(row.paid_amount,row.amount);assert.equal(row.customer_commission_rate,0.05);assert.equal(row.earned_amount,1205000);assert.equal(row.deferred_amount,row.earned_amount);
          }
        });
        const paidAgain=await mutation('desktop-commission-period-generate',{period:'2018-01',reopenReviewed:true,reason:'Verify migrated paid raw coverage'});
        check('V1 paid raw entitlement remains covered after migration',()=>assert.equal(paidAgain.payableCount,0));
        const paidBlock=await f.store.queryCustomerDeleteBlockReason({id:paidCustomer.id});check('Converted paid evidence proves customer raw coverage while retaining its source order',()=>{
          assert.match(paidBlock.reason,/订单/);assert.doesNotMatch(paidBlock.reason,/佣金/);
        });
        await rejectUnchanged('Converted pending basis must be regenerated',()=>mutation('desktop-commission-period-review',
          {period:'2018-02',reason:'Old hash cannot approve new units'}),error=>error.code==='COMMISSION_PAYABLE_STALE');
        await mutation('desktop-commission-period-generate',{period:'2018-02'});
        await mutation('desktop-commission-period-review',{period:'2018-02',reason:'Review new minor-unit basis'});
        const result=await mutation('desktop-commission-payable-settle',{payableId:pendingId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'V2-PENDING',reason:'Post converted policy once'});
        check('Migrated pending monthly policy pays 12100 naira in kobo',()=>assert.equal(result.amount,1210000));
        await rejectUnchanged('Cross-version repeated payment',()=>mutation('desktop-commission-payable-settle',{payableId:pendingId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'DUPLICATE',reason:'Reject duplicate'}),/结算|已复核|重复/);
        const pendingAgain=await mutation('desktop-commission-period-generate',{period:'2018-02',reopenReviewed:true,reason:'Verify migrated pending paid coverage'});
        check('Cross-version generated entitlement is paid only once',()=>assert.equal(pendingAgain.payableCount,0));
        const raw=(await read("SELECT deferred_amount FROM customer_commission_ledger WHERE customer_id=$id AND event_type='legacy_payment_earned'",{$id:pendingCustomer.id}))[0].deferred_amount;
        check('Cross-version original ledger remains raw 12050 naira',()=>assert.equal(raw,1205000));
        const reviewed=(await read('SELECT * FROM customer_commission_payable WHERE id=$id',{$id:reviewedId}))[0],reviewedPayload=JSON.parse(reviewed.payload_json);
        check('V1 approval is invalidated while its original basis hash remains evidence',()=>{
          assert.equal(reviewed.status,'draft');assert.equal(reviewed.reviewed_at,null);assert.equal(reviewed.reviewed_by,null);
          assert.equal(reviewedPayload.basisFingerprint,'');assert.equal(reviewedPayload.basisReviewRequired,true);assert.match(reviewedPayload.sourceBasisFingerprint,/^[a-f0-9]{64}$/);
        });
        await rejectUnchanged('Converted V1 approval cannot pay without fresh review',()=>mutation('desktop-commission-payable-settle',
          {payableId:reviewedId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'UNAPPROVED',reason:'Old approval cannot spend new units'}),
          error=>error.code==='COMMISSION_PAYABLE_STATUS_INVALID');
        await mutation('desktop-commission-period-generate',{period:'2018-03',reopenReviewed:true,reason:'Rebuild converted approval basis'});
        await mutation('desktop-commission-period-review',{period:'2018-03',reason:'Approve new minor-unit snapshot'});
        const reviewedPayment=await mutation('desktop-commission-payable-settle',{payableId:reviewedId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'V2-REVIEWED',reason:'Fresh approval of preserved monthly entitlement'});
        check('Fresh review pays exactly the preserved policy amount',()=>assert.equal(reviewedPayment.amount,1210000));
        const noHash=(await read('SELECT * FROM customer_commission_payable WHERE id=$id',{$id:noHashId}))[0],noHashPayload=JSON.parse(noHash.payload_json);
        check('Historical reviewed source without a fingerprint still requires new-unit approval',()=>{
          assert.equal(noHash.status,'draft');assert.equal(noHash.reviewed_at,null);assert.equal(noHash.reviewed_by,null);
          assert.equal(noHashPayload.basisReviewRequired,true);assert.equal(noHashPayload.sourceBasisFingerprint,undefined);
        });
        await rejectUnchanged('Old no-hash approval cannot fall back to source items and pay',()=>mutation('desktop-commission-payable-settle',
          {payableId:noHashId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'NO-HASH-OLD',reason:'Historical approval is invalid after conversion'}),
          error=>error.code==='COMMISSION_PAYABLE_STATUS_INVALID');
        await mutation('desktop-commission-period-generate',{period:'2018-04',reopenReviewed:true,reason:'Regenerate no-hash historical basis'});
        await mutation('desktop-commission-period-review',{period:'2018-04',reason:'Review regenerated integer basis'});
        const noHashPayment=await mutation('desktop-commission-payable-settle',{payableId:noHashId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'V2-NO-HASH',reason:'Pay only after new approval'});
        check('Regenerated no-hash historical payable preserves the original policy amount',()=>assert.equal(noHashPayment.amount,1210000));
        await rejectUnchanged('No-hash migrated payable cannot pay twice',()=>mutation('desktop-commission-payable-settle',
          {payableId:noHashId,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'NO-HASH-TWICE',reason:'Reject duplicate payment'}),/结算|已复核|重复/);
        record.assertionsCompleted=true;
        await helper.finalize(record,null,async()=>{},stability);return;
      }
      if(format===2){f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',completeOnboarding:true});}
      else{
        const directory=helper.fixtureDirectory('legacy-monthly-v1');process.env.BUSINESS_MANAGER_USER_DATA=directory;
        process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='1';process.env.BUSINESS_MANAGER_NEW_LEDGER_V2='0';process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';
        const initial=helper.compileStore('loadState,mutateActionInDatabase,mutateCustomerCommissionInDatabase,queryCustomerDeleteBlockReason',directory).api;
        await initial.loadState();await initial.mutateActionInDatabase('desktop-onboarding-start',{mode:'new',...actor});
        const state=await initial.loadState(),currency=state.configs.find(row=>row.code==='currency_code');
        await initial.mutateActionInDatabase('desktop-system-record-save',{entity:'configs',...currency,value:'NGN',...actor});
        f={root:directory,store:initial};
      }
      record.directory=f.root;process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='0';process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE=native?'0':'1';
      api=helper.compileStore('openSqliteDatabase,sqlRows',f.root).api;
      await action('desktop-sales-rep-save',{name:'Policy Rep',baseSalary:format===2?'0':0,commissionRate:0});
      const old=await seed(await makeCustomer('Old entry '+format),'2020-01',[950,950,5950,4200]);
      const facts=await originalFacts(),oldEarned=await immutableEarnings(old);
      const settled=await legacyReference({customerId:old.id,period:'2020-01',currencyCode:'NGN',targetType:'offline'});
      check('Private archived compatibility reference sums raw before hundred-naira rounding',()=>assert.equal(settled.amount,unit(12100)));
      await assert.rejects(legacyReference({customerId:old.id,period:'2020-01',currencyCode:'NGN'}),/已结算/);
      const afterOld=await mutation('desktop-commission-period-generate',{period:'2020-01'});check('Legacy settlement is covered by new generation',()=>assert.equal(afterOld.payableCount,0));
      await mutation('desktop-commission-period-review',{period:'2020-01',reason:'Validate legacy covered period'});
      assert.deepEqual(await originalFacts(),facts);assert.equal(await immutableEarnings(old),oldEarned);
      const oldSettlement=JSON.parse((await read('SELECT payload_json FROM customer_commission_settlement WHERE customer_id=$id',{$id:old.id}))[0].payload_json);
      check('Legacy entry records raw entitlement for deletion coverage',()=>assert.equal(oldSettlement.rawEntitlement,String(unit(12050))));
      const oldBlock=await f.store.queryCustomerDeleteBlockReason({id:old.id});check('Legacy paid raw entitlement is fully covered',()=>assert.equal(oldBlock.reason,''));
      await generateAndPay(await seed(await makeCustomer('Generated legacy '+format),'2020-02',[950,950,5950,4200]),'2020-02',12100,{removeCustomer:true});
      await generateAndPay(await seed(await makeCustomer('Mixed legacy '+format),'2020-03',[950,950,5950,4200],{modern:[300]}),'2020-03',12400);
      await generateAndPay(await seed(await makeCustomer('Legacy return '+format),'2020-04',[12650],{returns:[-600]}),'2020-04',12100);
      const recovery=await seed(await makeCustomer('Legacy recovery reversal '+format),'2017-02',[12050]);
      await mutation('desktop-commission-adjustment-save',{customerId:recovery.id,currencyCode:'NGN',amount:format===2?'-100':-100,period:'2017-01',reason:'Actual prior-period recovery debt'});
      const recoveryFacts=await originalFacts(),recoveryEarnings=await immutableEarnings(recovery);
      await mutation('desktop-commission-period-generate',{period:'2017-02'});await mutation('desktop-commission-period-review',{period:'2017-02',reason:'Review rounded policy and recovery separately'});
      const recoveryPayable=(await read("SELECT * FROM customer_commission_payable WHERE customer_id=$id AND period='2017-02'",{$id:recovery.id}))[0];
      check('Recovery offsets posted payout without reducing original raw entitlement',()=>{
        assert.equal(recoveryPayable.net_payable,unit(12000));assert.equal(recoveryPayable.recovery_amount,unit(100));
        assert.equal(JSON.parse(recoveryPayable.payload_json).rawEntitlement,String(unit(12050)));
      });
      const recoveryPayment=await mutation('desktop-commission-payable-settle',{payableId:recoveryPayable.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'RECOVERY-1',reason:'Pay remaining posted amount'});
      let recoveryAccount=(await read('SELECT * FROM customer_commission_account WHERE customer_id=$id',{$id:recovery.id}))[0];
      check('Actual settlement consumes the separate recovery debt',()=>assert.equal(recoveryAccount.recovery_balance,0));
      const paidRecovery=(await read('SELECT revision FROM customer_commission_payable WHERE id=$id',{$id:recoveryPayable.id}))[0];
      await mutation('desktop-commission-payment-reverse',{payableId:recoveryPayable.id,payableRevision:paidRecovery.revision,settlementLedgerId:recoveryPayment.settlementLedgerId,reason:'Reverse external payment proof'});
      recoveryAccount=(await read('SELECT * FROM customer_commission_account WHERE customer_id=$id',{$id:recovery.id}))[0];
      check('Payment reversal restores recovery while retaining the original raw ledger',()=>assert.equal(recoveryAccount.recovery_balance,unit(100)));
      await mutation('desktop-commission-period-generate',{period:'2017-02',reopenReviewed:true,reason:'Rebuild after payment reversal'});
      await mutation('desktop-commission-period-review',{period:'2017-02',reason:'Review restored recovery before retry'});
      const repayment=await mutation('desktop-commission-payable-settle',{payableId:recoveryPayable.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'RECOVERY-2',reason:'Post one net payment after reversal'});
      check('Reviewed retry retains the original posted payout and recovery offset',()=>{assert.equal(repayment.amount,unit(12000));assert.equal(repayment.recoveryOffset,unit(100));});
      const recoveryAgain=await mutation('desktop-commission-period-generate',{period:'2017-02',reopenReviewed:true,reason:'Verify retry coverage'});
      check('Reversed and retried payment cannot regenerate entitlement',()=>assert.equal(recoveryAgain.payableCount,0));
      const recoveryBlock=await f.store.queryCustomerDeleteBlockReason({id:recovery.id});check('Raw entitlement and restored cash coverage reconcile after retry',()=>assert.equal(recoveryBlock.reason,''));
      assert.deepEqual(await originalFacts(),recoveryFacts);
      const recoveryOriginal=hash(await read("SELECT * FROM customer_commission_ledger WHERE customer_id=$id AND event_type<>'settlement' ORDER BY id",{$id:recovery.id}));
      assert.equal(recoveryOriginal,recoveryEarnings);
      await generateAndPay(await seed(await makeCustomer('Modern only '+format),'2020-05',[],{modern:[12050]}),'2020-05',12050,{legacy:false});
      const usd=await seed(await makeCustomer('USD exact '+format),'2020-06',[],{currency:'USD',modern:[format===2?12.34:12]});
      await mutation('desktop-commission-period-generate',{period:'2020-06'});
      const usdPayable=(await read('SELECT net_payable FROM customer_commission_payable WHERE customer_id=$id',{$id:usd.id}))[0];
      check('Other currency retains existing format precision',()=>assert.equal(usdPayable.net_payable,unit(format===2?12.34:12,'USD')));
      if(format===2){const mixed=await seed(await makeCustomer('Mixed minor precision'),'2020-07',[12050],{modern:[1.23]});
        await mutation('desktop-commission-period-generate',{period:'2020-07'});const mixedPayable=(await read('SELECT net_payable FROM customer_commission_payable WHERE customer_id=$id',{$id:mixed.id}))[0];
        check('Modern kobo remains outside old hundred-naira bucket',()=>assert.equal(mixedPayable.net_payable,unit(12101.23)));}
      const mergeSource=await seed(await makeCustomer('Merged source '+format),'2019-01',[12050]),
        mergeTarget=await seed(await makeCustomer('Merged target '+format),'2019-01',[12050]);
      const sourceEarnings=await immutableEarnings(mergeSource),targetEarnings=await immutableEarnings(mergeTarget),mergeFacts=await originalFacts();
      await mutation('desktop-commission-customer-merge',{sourceCustomerId:mergeSource.id,targetCustomerId:mergeTarget.id,reason:'Preserve both original monthly buckets'});
      await mutation('desktop-commission-period-generate',{period:'2019-01'});
      const merged=(await read('SELECT * FROM customer_commission_payable WHERE period=\'2019-01\' AND customer_id=$id',{$id:mergeTarget.id}))[0],mergedPolicy=JSON.parse(merged.payload_json);
      check('Original customer monthly buckets round before canonical merge',()=>{
        assert.equal(merged.net_payable,unit(24200));assert.equal(mergedPolicy.rawEntitlement,String(unit(24100)));
        assert.deepEqual(mergedPolicy.legacyMonthlyPolicy.buckets.map(bucket=>[bucket.customerId,bucket.rawDeferred,bucket.postedDeferred]),
          [mergeSource,mergeTarget].sort((a,b)=>a.id-b.id).map(customer=>[customer.id,String(unit(12050)),String(unit(12100))]));
      });
      await mutation('desktop-commission-period-review',{period:'2019-01',reason:'Independent merged monthly policy review'});
      await mutation('desktop-commission-payable-settle',{payableId:merged.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'MERGED',reason:'Pay original bucket entitlements'});
      const mergedAgain=await mutation('desktop-commission-period-generate',
        {period:'2019-01',reopenReviewed:true,reason:'Verify merged paid coverage'});
      check('Merged paid coverage does not regenerate either entitlement',()=>assert.equal(mergedAgain.payableCount,0));
      assert.deepEqual(await originalFacts(),mergeFacts);
      // Merge adds transfer events but the original earned rows remain byte-for-byte intact.
      const originalRows=async customer=>hash(await read("SELECT * FROM customer_commission_ledger WHERE customer_id=$id AND event_type NOT IN ('settlement','customer_merge_in','customer_merge_out') ORDER BY id",{$id:customer.id}));
      assert.equal(await originalRows(mergeSource),sourceEarnings);assert.equal(await originalRows(mergeTarget),targetEarnings);
      const paidSource=await seed(await makeCustomer('Paid before merge source '+format),'2016-01',[12050]),
        paidTarget=await seed(await makeCustomer('Paid before merge target '+format),'2016-01',[12050]);
      await mutation('desktop-commission-period-generate',{period:'2016-01'});await mutation('desktop-commission-period-review',{period:'2016-01',reason:'Review both original monthly buckets'});
      const beforeMergePayables=await read("SELECT * FROM customer_commission_payable WHERE period='2016-01' ORDER BY id");
      for(const payable of beforeMergePayables)await mutation('desktop-commission-payable-settle',{payableId:payable.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'PREMERGE-'+payable.id,reason:'Pay original customer entitlement'});
      await mutation('desktop-commission-customer-merge',{sourceCustomerId:paidSource.id,targetCustomerId:paidTarget.id,reason:'Merge after both original entitlements were paid'});
      const beforeMergeAgain=await mutation('desktop-commission-period-generate',{period:'2016-01',reopenReviewed:true,reason:'Check original paid source subsets after merge'});
      check('Two pre-merge paid policies retain their own source subsets',()=>assert.equal(beforeMergeAgain.payableCount,0));
      const swapped=JSON.parse(beforeMergePayables[0].payload_json);swapped.legacyMonthlyPolicy.buckets[0].customerId=paidTarget.id;
      await connection(db=>db.run('UPDATE customer_commission_payable SET payload_json=$payload WHERE id=$id',{$id:beforeMergePayables[0].id,$payload:JSON.stringify(swapped)}));
      await rejectUnchanged('Equal-valued merged source buckets cannot be substituted',()=>mutation('desktop-commission-period-generate',
        {period:'2016-01',reopenReviewed:true,reason:'Original customer identity must remain proved'}),error=>error.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED');
      await connection(db=>db.run('UPDATE customer_commission_payable SET payload_json=$payload WHERE id=$id',{$id:beforeMergePayables[0].id,$payload:beforeMergePayables[0].payload_json}));
      const wallet=await seed(await makeCustomer('Wallet legacy '+format),'2019-02',[12050]);
      await mutation('desktop-commission-period-generate',{period:'2019-02'});await mutation('desktop-commission-period-review',{period:'2019-02',reason:'Review wallet monthly policy'});
      const walletPayable=(await read('SELECT * FROM customer_commission_payable WHERE customer_id=$id AND period=\'2019-02\'',{$id:wallet.id}))[0];
      await mutation('desktop-commission-payable-settle',{payableId:walletPayable.id,settlementType:'wallet_credited',reason:'Credit original policy amount'});
      const walletBalance=(await read('SELECT available_balance FROM customer_commission_account WHERE customer_id=$id',{$id:wallet.id}))[0].available_balance;
      check('Wallet receives posted amount while raw source remains 12050',()=>assert.equal(walletBalance,unit(12100)));
      await rejectUnchanged('Paid wallet balance prevents customer deletion',()=>action('desktop-customer-delete',{id:wallet.id}),/余额|佣金|业务/);
      const walletAgain=await mutation('desktop-commission-period-generate',{period:'2019-02',reopenReviewed:true,reason:'Verify wallet paid coverage'});
      check('Wallet credit cannot pay the same raw entitlement twice',()=>assert.equal(walletAgain.payableCount,0));
      const damaged=await seed(await makeCustomer('Damaged policy '+format),'2019-03',[12050]);
      await mutation('desktop-commission-period-generate',{period:'2019-03'});await mutation('desktop-commission-period-review',{period:'2019-03',reason:'Review before evidence corruption'});
      const damagedPayable=(await read('SELECT * FROM customer_commission_payable WHERE customer_id=$id AND period=\'2019-03\'',{$id:damaged.id}))[0];
      await mutation('desktop-commission-payable-settle',{payableId:damagedPayable.id,settlementType:'offline_paid',paymentChannel:'external',externalPaymentReference:'DAMAGE',reason:'Original valid payment'});
      for(const mode of ['missing-policy','missing-evidence','wrong-raw','wrong-bucket','inflated-posted','empty-policy','empty-policy-missing-raw','empty-policy-missing-unit','empty-policy-missing-raw-and-unit','array-policy-missing-raw',
        'wrong-original-customer','wrong-frozen-rule','missing-frozen-rules','wrong-source-customer-set']){
        const payload=JSON.parse(damagedPayable.payload_json);
        if(mode==='missing-policy')delete payload.legacyMonthlyPolicy;
        if(mode==='missing-evidence'){delete payload.legacyMonthlyPolicy;delete payload.rawEntitlement;delete payload.deferredAmount;}
        if(mode==='wrong-raw')payload.rawEntitlement=String(unit(12000));
        if(mode==='wrong-bucket')payload.legacyMonthlyPolicy.buckets[0].postedDeferred=String(unit(12200));
        if(mode==='inflated-posted'){payload.deferredAmount=unit(12200);payload.legacyMonthlyPolicy.postedEntitlement=String(unit(12200));
          payload.legacyMonthlyPolicy.roundingDifference=String(unit(150));}
        if(mode.startsWith('empty-policy')||mode==='array-policy-missing-raw'){
          payload.legacyMonthlyPolicy=mode==='array-policy-missing-raw'?[]:{};payload.deferredAmount=unit(12050);
          if(mode.includes('missing-raw'))delete payload.rawEntitlement;
          if(mode.includes('missing-unit')||mode==='empty-policy-missing-raw-and-unit')delete payload.entitlementStorageFormatVersion;
        }
        if(mode==='wrong-original-customer')payload.legacyMonthlyPolicy.buckets[0].customerId=99999;
        if(mode==='wrong-frozen-rule')payload.legacyMonthlyPolicy.ruleVersionIds=[99999];
        if(mode==='missing-frozen-rules')delete payload.legacyMonthlyPolicy.ruleVersionIds;
        if(mode==='wrong-source-customer-set')payload.sourceCustomerIds=[99999];
        await connection(db=>db.run('UPDATE customer_commission_payable SET payload_json=$payload WHERE id=$id',{$payload:JSON.stringify(payload),$id:damagedPayable.id}));
        await rejectUnchanged(mode+' cannot erase paid/raw difference',()=>mutation('desktop-commission-period-generate',
          {period:'2019-03',reopenReviewed:true,reason:'Evidence must be independently proved'}),error=>error.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED');
        const block=await f.store.queryCustomerDeleteBlockReason({id:damaged.id});check(mode+': preflight exposes historical review reason',()=>assert.match(block.reason,/佣金.*核对/));
        await rejectUnchanged(mode+' cannot delete unresolved evidence',()=>action('desktop-customer-delete',{id:damaged.id}),/佣金|业务|依赖/);
      }
      await connection(db=>db.run('UPDATE customer_commission_payable SET payload_json=$payload WHERE id=$id',{$payload:damagedPayable.payload_json,$id:damagedPayable.id}));
      const missingRule=await seed(await makeCustomer('Missing freeze '+format),'2019-04',[12050]);
      await connection(db=>db.run('UPDATE customer_commission_ledger SET rule_version_id=NULL WHERE customer_id=$id',{$id:missingRule.id}));
      await rejectUnchanged('Missing frozen legacy policy cannot generate',()=>mutation('desktop-commission-period-generate',{period:'2019-04'}),
        error=>error.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED');
      const migrated=await seed(await makeCustomer('Archived paid '+format),'2020-08',[12050]);
      await connection(db=>{
        const when='2020-09-01 12:00:00',legacyPayload={amount:unit(12100),targetType:'offline'},
          sourcePayload=JSON.stringify({...legacyPayload,...(format===2?{currencyCode:'NGN',amountFormatVersion:2}:{})});
        db.run('BEGIN');try{
          db.run("INSERT INTO customer_commission_settlement(customer_id,customer_name,period,settled_at,amount,payload_json) VALUES($id,$name,'2020-08',$now,$amount,$payload)",
            {$id:migrated.id,$name:migrated.name,$now:when,$amount:unit(12100),$payload:sourcePayload});
          const settlementId=api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id;
          db.run("INSERT INTO customer_commission_period(period,business_time_zone,status,payload_json) VALUES('2020-08','Africa/Lagos','closed','{}')");
          const periodId=api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id,versionId=api.sqlRows(db,"SELECT v.id FROM commission_rule_version v JOIN commission_rule r ON r.id=v.rule_id WHERE r.code='legacy-product-rate-monthly' AND v.version_no=1")[0].id;
          db.run(`INSERT INTO customer_commission_ledger(event_key,customer_id,customer_name_snapshot,period,event_type,occurred_at,rule_version_id,currency_code,
            offline_amount,status,source_type,source_id,actor,created_at,payload_json)
            VALUES($event,$id,$name,'2020-08','legacy_offline_payment',$now,$version,'NGN',$amount,'posted','legacy_settlement',$source,'system-migration',$now,$payload)`,
            {$event:'legacy-settlement:'+settlementId,$id:migrated.id,$name:migrated.name,$now:when,$version:versionId,$amount:unit(12100),$source:String(settlementId),$payload:JSON.stringify({migrated:true,legacySettlement:legacyPayload})});
          const ledgerId=api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id;
          db.run(`INSERT INTO customer_commission_payable(payable_no,period_id,period,customer_id,customer_name_snapshot,currency_code,status,gross_earned,offline_paid,net_payable,
            settled_by,settled_at,created_at,updated_at,payload_json) VALUES($no,$periodId,'2020-08',$id,$name,'NGN','paid',$amount,$amount,0,'system-migration',$now,$now,$now,$payload)`,
            {$no:'LEGACY-202008-'+migrated.id,$periodId:periodId,$id:migrated.id,$name:migrated.name,$amount:unit(12100),$now:when,$payload:JSON.stringify({migrated:true,legacySettlementIds:[settlementId]})});
          const payableId=api.sqlRows(db,'SELECT last_insert_rowid() id')[0].id;
          db.run('INSERT INTO customer_commission_payable_item(payable_id,ledger_id,line_index,amount,payload_json) VALUES($id,$ledger,1,$amount,$payload)',
            {$id:payableId,$ledger:ledgerId,$amount:unit(12100),$payload:JSON.stringify({legacySettlementId:settlementId,targetType:'offline'})});db.run('COMMIT');
        }catch(error){db.run('ROLLBACK');throw error;}
      });
      const migratedBlock=await f.store.queryCustomerDeleteBlockReason({id:migrated.id});
      check('Actual archived settlement links prove raw coverage without treating paid amount as raw',()=>assert.equal(migratedBlock.reason,''));
      const archivedSource=(await read('SELECT id,payload_json FROM customer_commission_settlement WHERE customer_id=$id',{$id:migrated.id}))[0],
        archivedLedger=(await read("SELECT id,payload_json FROM customer_commission_ledger WHERE customer_id=$id AND event_type='legacy_offline_payment'",{$id:migrated.id}))[0];
      const setArchived=async(source,ledger)=>connection(db=>{db.run('BEGIN');try{
        db.run('UPDATE customer_commission_settlement SET payload_json=$payload WHERE id=$id',{$id:archivedSource.id,$payload:JSON.stringify(source)});
        db.run('UPDATE customer_commission_ledger SET payload_json=$payload WHERE id=$id',{$id:archivedLedger.id,$payload:JSON.stringify(ledger)});db.run('COMMIT');
      }catch(problem){db.run('ROLLBACK');throw problem;}});
      for(const specimen of [
        {name:'both explicit currencies conflict',source:{currencyCode:'USD'},copy:{currencyCode:'USD'}},
        {name:'source explicit currency conflicts',source:{currencyCode:'USD'}},
        {name:'nested explicit currency conflicts',copy:{currencyCode:'USD'}},
        {name:'both explicit currencies are unknown',source:{currencyCode:''},copy:{currencyCode:''}},
        {name:'both explicit formats conflict',source:{amountFormatVersion:format===2?1:2},copy:{amountFormatVersion:format===2?1:2}},
        {name:'source explicit format conflicts',source:{amountFormatVersion:format===2?1:2}},
        {name:'nested explicit format conflicts',copy:{amountFormatVersion:format===2?1:2}},
        {name:'both explicit formats are unknown',source:{amountFormatVersion:0},copy:{amountFormatVersion:0}}
      ]){
        const source=JSON.parse(archivedSource.payload_json),ledger=JSON.parse(archivedLedger.payload_json);
        Object.assign(source,specimen.source||{});Object.assign(ledger.legacySettlement,specimen.copy||{});await setArchived(source,ledger);
        const block=await f.store.queryCustomerDeleteBlockReason({id:migrated.id});
        check(specimen.name+': deletion preflight requires historical review',()=>assert.match(block.reason,/佣金.*核对/));
        await rejectUnchanged(specimen.name+': customer deletion retains all source evidence',()=>action('desktop-customer-delete',{id:migrated.id}),/佣金|业务|依赖/);
      }
      const explicitSource=JSON.parse(archivedSource.payload_json),explicitLedger=JSON.parse(archivedLedger.payload_json);
      for(const evidence of [explicitSource,explicitLedger.legacySettlement])Object.assign(evidence,{currencyCode:'NGN',amountFormatVersion:format});
      await setArchived(explicitSource,explicitLedger);
      const explicitBlock=await f.store.queryCustomerDeleteBlockReason({id:migrated.id});
      check('Explicit matching source and nested currency/format retain legitimate archived coverage',()=>assert.equal(explicitBlock.reason,''));
      const frozenId=(await read("SELECT v.id FROM commission_rule_version v JOIN commission_rule r ON r.id=v.rule_id WHERE r.code='legacy-product-rate-monthly' AND v.version_no=1"))[0].id;
      const rawProof={...explicitSource,rawEntitlement:String(unit(12050)),entitlementStorageFormatVersion:format,deferredAmount:unit(12100),
        legacyMonthlyPolicy:{version:1,currencyCode:'NGN',storageFormatVersion:format,moneyStep:String(unit(100)),ruleVersionIds:[frozenId],
          rawDeferred:String(unit(12050)),postedDeferred:String(unit(12100)),rawEntitlement:String(unit(12050)),postedEntitlement:String(unit(12100)),roundingDifference:String(unit(50)),
          buckets:[{customerId:migrated.id,rawDeferred:String(unit(12050)),postedDeferred:String(unit(12100))}]}};
      await setArchived(rawProof,{...explicitLedger,legacySettlement:structuredClone(rawProof)});
      const validRawBlock=await f.store.queryCustomerDeleteBlockReason({id:migrated.id});
      check('Explicit archived raw proof matching original source and SQL payment remains valid',()=>assert.equal(validRawBlock.reason,''));
      for(const mode of ['invalid-rounding-raw','same-rounded-total-different-raw','wrong-source-bucket','wrong-source-rule','missing-source-unit','empty-source-policy']){
        const evidence=structuredClone(rawProof);
        if(mode==='invalid-rounding-raw'||mode==='same-rounded-total-different-raw'){
          const raw=mode==='invalid-rounding-raw'?11900:12060;evidence.rawEntitlement=String(unit(raw));
          evidence.legacyMonthlyPolicy.rawEntitlement=String(unit(raw));evidence.legacyMonthlyPolicy.rawDeferred=String(unit(raw));
          evidence.legacyMonthlyPolicy.buckets[0].rawDeferred=String(unit(raw));evidence.legacyMonthlyPolicy.roundingDifference=String(unit(12100-raw));
        }
        if(mode==='wrong-source-bucket')evidence.legacyMonthlyPolicy.buckets[0].customerId=99999;
        if(mode==='wrong-source-rule')evidence.legacyMonthlyPolicy.ruleVersionIds=[99999];
        if(mode==='missing-source-unit')delete evidence.entitlementStorageFormatVersion;
        if(mode==='empty-source-policy')evidence.legacyMonthlyPolicy={};
        await setArchived(evidence,{...explicitLedger,legacySettlement:structuredClone(evidence)});
        const block=await f.store.queryCustomerDeleteBlockReason({id:migrated.id});
        check(mode+': explicit source evidence cannot be ignored during deletion preflight',()=>assert.match(block.reason,/佣金.*核对/));
        await rejectUnchanged(mode+': actual customer deletion retains raw and SQL evidence',()=>action('desktop-customer-delete',{id:migrated.id}),/佣金|业务|依赖/);
      }
      await setArchived(JSON.parse(archivedSource.payload_json),JSON.parse(archivedLedger.payload_json));
      const archivedFacts=await originalFacts();await assert.rejects(mutation('desktop-commission-period-generate',{period:'2020-08'}),/已复核|关闭/);
      assert.deepEqual(await originalFacts(),archivedFacts);
      await seed(migrated,'2020-08',[],{modern:[100]});const extraDebt=await f.store.queryCustomerDeleteBlockReason({id:migrated.id});
      check('A prior archived settlement cannot silently cover later modern entitlement',()=>assert(extraDebt.reason));
      const unknown=await seed(await makeCustomer('Unknown legacy source '+format),'2020-09',[12050]);
      await connection(db=>db.run("UPDATE customer_commission_ledger SET actor='unknown' WHERE customer_id=$id",{$id:unknown.id}));
      await assert.rejects(mutation('desktop-commission-period-generate',{period:'2020-09'}),error=>error.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED');
      record.checks.push({name:'Unknown old source cannot choose a rounding policy',passed:true});
      for(const scope of [{period:'2016-01'},{customerId:damaged.id},{period:'2016-01',customerId:paidSource.id}]){
        await connection(db=>{
          const originalExec=db.exec;let query,params,proof;
          db.exec=function(sql,...args){if(sql.includes('SELECT i.payable_id,l.customer_id,l.rule_version_id')){query=sql;params=args[0];}return originalExec.call(this,sql,...args);};
          try{proof=require('../src/shared/money-scope').withMoneyScope({amountFormatVersion:format,currencyCode:'NGN'},()=>privateModule.exports.__legacyPolicySources(db,scope));}
          finally{db.exec=originalExec;}
          assert(query,'Capture the actual scoped source proof SQL');
          const plan=api.sqlRows(db,'EXPLAIN QUERY PLAN '+query,params);
          check((scope.period&&scope.customerId?'Intersection':scope.period?'Period':'Customer')+' source proof query seeks paid and source-item indexes',()=>{
            assert(plan.some(row=>/SEARCH p USING/.test(row.detail)),JSON.stringify(plan));
            assert(plan.some(row=>/SEARCH i USING/.test(row.detail)),JSON.stringify(plan));
            assert(!plan.some(row=>/SCAN i\b/.test(row.detail)),JSON.stringify(plan));
            if(scope.period&&scope.customerId){assert.equal(proof.size,1);assert([...proof.values()].every(buckets=>[...buckets.keys()].every(id=>id===scope.customerId)));}
          });
        });
      }
      await connection(db=>check('Unscoped source proof query is rejected',()=>assert.throws(()=>privateModule.exports.__legacyPolicySources(db),error=>error.code==='COMMISSION_SOURCE_SCOPE_REQUIRED')));
      record.assertionsCompleted=true;
    }catch(error){bodyError=error;}
    await helper.finalize(record,bodyError,async()=>{},stability);
  })().catch(error=>helper.failEarly(error,'legacy-commission-period-policy'));
}
