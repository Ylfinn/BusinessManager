const {checkedMinor,moneyContext}=require('../shared/money');
const CURRENCY_PROFILE_SCHEMA_SQL=`CREATE TABLE IF NOT EXISTS goods_currency_price (
  goods_id INTEGER NOT NULL REFERENCES goods(id) ON DELETE CASCADE,currency_code TEXT NOT NULL,
  original_price INTEGER NOT NULL,price INTEGER NOT NULL,discount TEXT NOT NULL,confirmed_at TEXT NOT NULL,
  PRIMARY KEY(goods_id,currency_code));`;
function saveGoodsCurrencyPrice(db,row) {
  const currency=moneyContext(row.currencyCode).currencyCode;
  db.run(`INSERT INTO goods_currency_price(goods_id,currency_code,original_price,price,discount,confirmed_at)
    VALUES($id,$currency,$original,$price,$discount,$now) ON CONFLICT(goods_id,currency_code) DO UPDATE SET
    original_price=excluded.original_price,price=excluded.price,discount=excluded.discount,confirmed_at=excluded.confirmed_at
    WHERE original_price<>excluded.original_price OR price<>excluded.price OR discount<>excluded.discount`,{
    $id:row.id,$currency:currency,$original:checkedMinor(row.originalPrice ?? row.price),$price:checkedMinor(row.price),$discount:String(row.discount ?? 1),$now:new Date().toISOString()});
  db.run('UPDATE goods SET money_currency_code=$currency WHERE id=$id',{$currency:currency,$id:row.id});
}
function selectCurrencyProfiles(db,rows,currency) {
  currency=moneyContext(currency).currencyCode;
  const configs=rows(db,'SELECT payload_json FROM system_config').map(entry=>{
    try{return JSON.parse(entry.payload_json);}catch{return null;}
  }).filter(Boolean);
  const period=require('../shared/mobile-order').salesSalaryPeriodForData({configs});
  for(const entry of rows(db,`SELECT g.payload_json,p.* FROM goods_currency_price p JOIN goods g ON g.id=p.goods_id WHERE p.currency_code=$currency`,{$currency:currency})) {
    const row={...JSON.parse(entry.payload_json),currencyCode:currency,amountFormatVersion:2,originalPrice:entry.original_price,price:entry.price,discount:Number(entry.discount)};
    db.run('UPDATE goods SET price=$price,discount=$discount,money_currency_code=$currency,payload_json=$payload WHERE id=$id',{
      $id:entry.goods_id,$price:row.price,$discount:row.discount,$currency:currency,$payload:JSON.stringify(row)});
  }
  for(const entry of rows(db,`SELECT r.id,r.payload_json,h.base_salary FROM sales_representative r JOIN sales_rep_salary_history h ON h.sales_rep_id=r.id
    WHERE h.money_currency_code=$currency AND h.effective_period<=$period AND h.effective_period=(SELECT MAX(x.effective_period) FROM sales_rep_salary_history x WHERE x.sales_rep_id=r.id AND x.money_currency_code=$currency AND x.effective_period<=$period)`,{$currency:currency,$period:period})) {
    const row={...JSON.parse(entry.payload_json),currencyCode:currency,amountFormatVersion:2,baseSalary:entry.base_salary};
    db.run('UPDATE sales_representative SET base_salary=$salary,money_currency_code=$currency,payload_json=$payload WHERE id=$id',{
      $id:row.id,$salary:row.baseSalary,$currency:currency,$payload:JSON.stringify(row)});
  }
}
module.exports={CURRENCY_PROFILE_SCHEMA_SQL,saveGoodsCurrencyPrice,selectCurrencyProfiles};
