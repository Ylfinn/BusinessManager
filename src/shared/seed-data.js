// Explicit development/test fixture; never the default for a production ledger.
module.exports = {
  ...structuredClone(require("./default-state")),
  customers: [
    {
      id: 1,
      name: "Grace Beauty",
      phone: "+234 800 000 0001",
      address: "Lagos",
      salesRep: "李多鱼",
      mobileEnabled: true,
      mobilePasswordHash: "pbkdf2:sha256:100000:business-manager-mobile-default-v1:bb62af64a9f2b9ec70282bff9c883d140ba31718d592dee090298fffe6c6c255",
      returnBalance: 0,
      commissionBalance: 1200
    }
  ],
  salesReps: [
    {
      id: 1,
      name: "李多鱼",
      commissionRate: 0.08,
      mobileEnabled: true,
      mobilePasswordHash: "pbkdf2:sha256:100000:business-manager-mobile-default-v1:bb62af64a9f2b9ec70282bff9c883d140ba31718d592dee090298fffe6c6c255"
    }
  ],
  goodsCategories: [
    { id: 1, parentId: 0, name: "假发", code: "wig", priority: 1, hide: false, discount: 1, stockWarn: 100, remarks: "" },
    { id: 2, parentId: 1, name: "假发颜色", code: "wig_color", priority: 1, hide: false, discount: 1, stockWarn: 5, remarks: "" }
  ],
  goods: [
    { id: 1, categoryId: 2, name: "Natural Wave", color: "NATURE", size: "30", price: 18000, discount: 1, stock: 18, warn: 5, promoted: 1, status: "启用" },
    { id: 2, categoryId: 2, name: "Purple Lace", color: "613", size: "8", price: 22000, discount: 0.95, stock: 8, warn: 6, promoted: 0, status: "启用" }
  ],
  orders: [
    {
      id: 1,
      orderNo: "SO-20260530-00001",
      date: "2026-05-30 21:29:56",
      customer: "Grace Beauty",
      salesRep: "李多鱼",
      quantity: 4,
      orderAmount: 76000,
      payableAmount: 76000,
      paidAmount: 50000,
      arrearsAmount: 26000,
      status: "待付款",
      items: [
        { goodsId: 1, itemName: "Natural Wave", size: "30", color: "NATURE", unitPrice: 18000, quantity: 4, amount: 72000 }
      ]
    }
  ],
  users: [
    { id: 1, nickname: "李多鱼", username: "admin", password: "admin123", phone: "", role: "管理员", remark: "", status: "启用" }
  ],
  devices: [
    { id: 1, deviceId: "D-1001", name: "Front Desk Pad" }
  ]
};
