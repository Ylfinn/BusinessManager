// Production ledger defaults. Business fixtures belong in seed-data.js only.
module.exports = {
  customers: [],
  salesReps: [],
  goodsCategories: [],
  goods: [],
  orders: [],
  returns: [],
  sampleRecords: [],
  inventoryMoves: [],
  financialAdjustments: [],
  goodsPriceHistory: [],
  stockHistory: [],
  users: [
    { id: 1, nickname: "管理员", username: "admin", password: "admin123", phone: "", role: "管理员", remark: "", status: "启用" }
  ],
  roles: [
    { id: 1, name: "管理员", code: "admin", remark: "", scope: "全部" }
  ],
  devices: [],
  configs: [
    { id: 1, name: "系统配置", code: "sys_default", value: "on", type: "text", remark: "默认配置", isSystem: true },
    { id: 2, name: "公司名称", code: "company_name", value: "", type: "company", remark: "用于软件标题、登录页和打印单据", isSystem: true },
    { id: 3, name: "公司联系电话", code: "company_phone", value: "", type: "company", remark: "用于打印订单和退货单，可一行填写一个号码", isSystem: true },
    { id: 4, name: "时间显示", code: "island_clock_timezones", value: "[{\"label\":\"北京\",\"timeZone\":\"Asia/Shanghai\"}]", type: "display", remark: "顶部时间最多显示两个时区，两个时区会交替显示", isSystem: true },
    { id: 5, name: "货币符号", code: "currency_symbol", value: "₦", type: "display", remark: "由系统业务币种同步，只用于金额显示", isSystem: true },
    { id: 6, name: "货币代码", code: "currency_code", value: "NGN", type: "display", remark: "系统业务币种；切换币种不换算历史金额", isSystem: true }
  ],
  dictionaries: [
    {
      id: 1,
      name: "假发颜色",
      code: "wig_color",
      priority: 1,
      remark: "",
      items: ["NATURE", "1", "1B", "2", "4", "27", "30", "33", "99J", "350", "613", "BURG", "Purple", "P4/30", "P1B/30", "T1B/30", "T1B/99J", "TT4/30/4"].map((color, index) => ({ id: index + 1, name: color, code: color }))
    }
  ],
  settings: {
    customerCommissionRate: 0.05,
    salesCommissionRate: 0.003,
    initialAdminSetupRequired: true
  },
  auditLog: []
};
