'use strict';
const assert = require('node:assert/strict'), path = require('node:path');
const fixture = () => require('./fixtures/mobile-review-runtime.cjs')(path.resolve(__dirname,'../src/mobile/mobile.js'));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
(async () => {
  {
    const f=fixture(), old=deferred(); f.state.view='customers';f.selectCustomerDetail(f.state.customers[0]);f.hooks.api=()=>old.promise;
    const work=f.refreshCustomerOrders(); f.selectCustomerDetail(f.state.customers[1]);
    old.resolve({orders:[{orderNo:'OLD-CUSTOMER'}],total:1});await work;
    assert.equal(f.state.customerOrders.rows.length,0); assert.equal(f.state.selectedCustomerDetailId,11);
  }
  {
    const f=fixture(), old=deferred();f.state.view='customers';f.selectCustomerDetail(f.state.customers[0]);f.hooks.api=()=>old.promise;
    const button={dataset:{detail:'OLD-ORDER'}};
    f.bindOrderResultEvents({querySelectorAll: selector=>selector==='[data-detail]'?[button]:[]});
    const work=button.onclick();f.selectCustomerDetail(f.state.customers[1]);old.resolve({order:{orderNo:'OLD-ORDER'}});await work;
    assert.equal(f.state.orderDetail,null,'An order detail response must not replace a newly selected customer');
  }
  {
    const f=fixture(), old=deferred();f.state.view='customers';f.selectCustomerDetail(f.state.customers[0]);f.hooks.api=()=>old.promise;
    const work=f.refreshCustomerOrders();f.resetIdentityState();old.resolve({orders:[{orderNo:'OLD-SESSION'}],total:1});await work;
    assert.equal(f.state.customerOrders.rows.length,0);assert.equal(f.state.customerOrders.customerId,0);
  }
  {
    const f=fixture(), old=deferred();f.state.view='customers';f.selectCustomerDetail(f.state.customers[0]);
    f.hooks.api=url=>url.includes('customerOrderStatus=all')?old.promise:Promise.resolve({orders:[{orderNo:'PENDING',financialActive:false}],total:1});
    const work=f.refreshCustomerOrders();f.state.customerOrders.segment='pending';await f.refreshCustomerOrders();
    old.resolve({orders:[{orderNo:'OLD-ALL'}],total:1});await work;
    assert.equal(f.state.customerOrders.rows[0].orderNo,'PENDING'); assert.equal(f.state.customerOrders.loading,false);
    f.state.locale='en';
    assert(f.renderCustomerOrderResults().includes('Not in purchase totals'));assert(!f.renderCustomerOrderResults().includes('With debt'));
  }
  {
    const f=fixture(), old=deferred();f.state.view='customers';f.selectCustomerDetail(f.state.customers[0]);f.hooks.api=()=>old.promise;
    const work=f.refreshCustomerOrders();f.state.view='catalog';old.resolve({orders:[],total:0});await work;
    assert.equal(f.state.customerOrders.loading,false);assert.equal(f.state.customerOrders.customerId,0,'Returning to the customer must re-fetch a cancelled read');
  }
  {
    const f=fixture();f.state.view='customers';f.state.cart=[];await f.selectOrderForCustomerId(11);
    assert.equal(f.state.view,'catalog');assert.equal(f.state.selectedCustomerId,11);
    f.state.view='customers';f.state.cart=[{goodsId:21,quantity:2}];await f.selectOrderForCustomerId(10);
    assert.equal(f.state.view,'cart');assert.equal(f.state.cart[0].quantity,2);
  }
  {
    const f=fixture(), old=deferred();f.state.view='customers';f.hooks.verifyCustomer=()=>old.promise;
    const work=f.selectOrderForCustomerId(11);f.resetIdentityState();old.resolve({id:11,name:'客户乙'});await work;
    assert.equal(f.state.selectedCustomerId,0);assert.equal(f.state.view,'catalog');
  }
  {
    const f=fixture();f.state.customerPickerOpen=true;f.state.view='catalog';
    assert.equal((f.shell(f.renderCatalog()).match(/class="sheet-backdrop customer-picker-backdrop"/g)||[]).length,1,'Catalog customer selection must render one global picker');
    f.state.view='cart';
    assert.equal((f.shell(f.renderCart()).match(/class="sheet-backdrop customer-picker-backdrop"/g)||[]).length,1,'Cart customer selection must not duplicate the global picker');
  }
  {
    const f=fixture();f.state.view='orders';
    const order={orderNo:'PENDING',financialActive:false,payableAmount:1000,paidAmount:0,arrearsAmount:1000,items:[]};
    const pending=f.renderOrderCard(order,0,1),effective=f.renderOrderCard({...order,financialActive:true},0,1);
    assert(!pending.includes('order-card owing'));assert(pending.includes('待收款'));
    assert(effective.includes('order-card owing'));assert(effective.includes('欠款'));
  }
  {
    const f=fixture();f.state.view='customers';f.selectCustomerDetail(f.state.customers[0]);
    f.state.customerOrders={...f.state.customerOrders,page:2,segment:'arrears'};f.state.customerInfoExpanded=true;
    const snapshot=f.mobileHistoryState();assert.equal(snapshot.customerOrderPage,2);assert.equal(snapshot.customerOrderSegment,'arrears');assert.equal(snapshot.customerInfoExpanded,true);
    const order={orderNo:'DETAIL',payableAmount:1000,paidAmount:0,arrearsAmount:1000,items:[]};
    const third=f.renderOrderDetail(order);assert(third.includes('data-page-level="3"'));assert(third.includes('客户详情'));
    f.state.view='orders';const second=f.renderOrderDetail(order);assert(second.includes('data-page-level="2"'));
  }
  console.log('MOBILE_CUSTOMER_WORKBENCH_LIFECYCLE_PASS 10');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
