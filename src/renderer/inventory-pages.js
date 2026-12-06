(function initializeRendererInventoryPages(global) {
  "use strict";

  function isDraft(row = {}) {
    return ["草稿", "draft"].includes(String(row?.status || ""));
  }

  function badgeTone(value, kind) {
    const label = String(value || "");
    let tone = "neutral";
    if (kind === "type") {
      if (label.includes("进") || label.includes("补") || label.includes("入")) tone = "blue";
      if (label.includes("库") || label.includes("盘") || label.includes("扣")) tone = "green";
    } else {
      if (label.includes("草稿")) tone = "blue";
      if (label.includes("提交") || label.includes("完成")) tone = "green";
    }
    return tone;
  }

  global.RendererInventoryPages = Object.freeze({ badgeTone, isDraft });
})(window);
