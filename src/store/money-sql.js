const { checkedMinor, moneyContext, moneyPolicy, legacyMoneyStepFor } = require("../shared/money");
const { ratio, decimalRatio, parseRatio, serializeRatio, addRatio, scaleRatio, postRatio } = require("../shared/exact-ratio");

function exact(value) {
  if (value === null || value === undefined) return ratio(0n);
  if (typeof value === "string" && value.startsWith("{")) return parseRatio(JSON.parse(value));
  if (typeof value === "number") return ratio(BigInt(checkedMinor(value, "SQL 金额")));
  return decimalRatio(value);
}
function encoded(value) {
  if(value===undefined || value===null)value=ratio(0n);
  return value.denominator === 1n ? checkedMinor(value.numerator, "SQL 金额汇总") : JSON.stringify(serializeRatio(value));
}
function rawEncoded(value) {
  if(typeof value==='bigint')return value.toString();
  value ||= ratio(0n);
  // Intermediate groups may exceed a spendable safe integer before later
  // reversal groups cancel them. Store exact text and check only at the same
  // final posting/output boundary as the source query.
  return value.denominator === 1n ? value.numerator.toString() : JSON.stringify(serializeRatio(value));
}
function addAccumulator(sum,value) {
  let integer;
  if(value===null || value===undefined)integer=0n;
  else if(typeof value==='number')integer=BigInt(checkedMinor(value,'SQL 金额'));
  else if(typeof value==='string' && value.length<=256 && /^[+-]?\d+$/.test(value))integer=BigInt(value);
  if(typeof sum==='bigint' && integer!==undefined)return sum+integer;
  const next=addRatio(typeof sum==='bigint'?ratio(sum):sum,integer===undefined?exact(value):ratio(integer));
  return next.denominator===1n?next.numerator:next;
}
function registerMoneySql(db, engine) {
  const checked=fn=>{
    const wrapped=(...args)=>{try{return fn(...args);}catch(error){db.__moneySqlError=error;throw error;}};
    Object.defineProperty(wrapped,'length',{value:fn.length});
    return wrapped;
  };
  if(engine==='sqljs' && !db.__moneyErrorBoundary) {
    db.__moneyErrorBoundary=true;
    for(const name of ['exec','run']) {
      const original=db[name].bind(db);
      db[name]=(...args)=>{db.__moneySqlError=null;try{return original(...args);}catch(error){throw db.__moneySqlError || error;}finally{db.__moneySqlError=null;}};
    }
  }
  const scalar = (name, fn) => engine === "native" ? db.function(name, { deterministic: true }, checked(fn)) : db.create_function(name, checked(fn));
  scalar("money_rate", (amount, rate) => encoded(scaleRatio(decimalRatio(String(rate ?? 0), {exponent:true}), BigInt(checkedMinor(amount || 0)))));
  scalar("money_difference", (left, right) => encoded(addRatio(exact(left), scaleRatio(exact(right), -1n))));
  scalar("money_add", (left, right) => encoded(addRatio(exact(left),exact(right))));
  scalar("money_raw_add", (left, right) => rawEncoded(addRatio(exact(left),exact(right))));
  scalar("money_raw_difference", (left, right) => rawEncoded(addRatio(exact(left),scaleRatio(exact(right),-1n))));
  scalar("money_post", (value, currency, policy) => {
    const context = moneyContext(currency);
    const step = policy === "legacy-major" ? legacyMoneyStepFor(currency) * context.factor : moneyPolicy(currency, "business").step;
    return postRatio(exact(value), step);
  });
  scalar("money_exact_integer", value => {
    const result = exact(value);
    if (result.denominator !== 1n) throw new Error("已入账金额不能包含未处理的小数最小单位。");
    return checkedMinor(result.numerator);
  });
  // Posted fields dominate reporting. Keep their accumulator as one BigInt;
  // fractions use the same exact ratio path only when actually present.
  const aggregate = { start: () => 0n, step: checked(addAccumulator), result: checked(value=>typeof value==='bigint'?checkedMinor(value,'SQL 金额汇总'):encoded(value)) };
  if (engine === "native") db.aggregate("money_sum", aggregate);
  else db.create_aggregate("money_sum", { init: aggregate.start, step: aggregate.step, finalize: aggregate.result });
  const rawAggregate={...aggregate,result:checked(rawEncoded)};
  if(engine==='native')db.aggregate('money_raw_sum',rawAggregate);
  else db.create_aggregate('money_raw_sum',{init:rawAggregate.start,step:rawAggregate.step,finalize:rawAggregate.result});
  const sales={start:()=>new Map(),step:(groups,value,currency,policy,period)=>{
    const key=JSON.stringify([currency,policy,period]);groups.set(key,addAccumulator(groups.get(key)??0n,value));return groups;
  },result:groups=>{
    groups ||= new Map();
    let total=0n;
    for(const [key,value] of groups){const [currency,policy]=JSON.parse(key),context=moneyContext(currency);
      const step=policy==='legacy-major'?legacyMoneyStepFor(currency)*context.factor:moneyPolicy(currency,'business').step;
      total+=BigInt(postRatio(typeof value==='bigint'?ratio(value):value,step));}
    return checkedMinor(total);
  }};
  sales.step=checked(sales.step);sales.result=checked(sales.result);
  if(engine==='native')db.aggregate('money_sales_sum',sales);
  else db.create_aggregate('money_sales_sum',{init:sales.start,step:sales.step,finalize:sales.result});
}
module.exports = { registerMoneySql, exact, encoded, rawEncoded };
