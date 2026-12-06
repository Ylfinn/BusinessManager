"use strict";
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), assert = require("node:assert/strict");
const source = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
const functions = ["dialogGoodsLocalFieldValues", "createDialogGoodsOptionLoader"].map(name => {
  const match = source.match(new RegExp("function " + name + "\\([^]*?\\n\\}"));
  assert(match, name + " must exist");
  return match[0];
});
const context = {
  state: { data: { inventoryFilterRows: [] } },
  text: value => String(value ?? ""),
  uniqueValues: values => [...new Set(values.map(value => String(value ?? "").trim()).filter(Boolean))].sort(),
  availableGoodsColorOptions: values => [...values],
  queryDialogGoodsFieldValues: null,
  ensureDialogGoodsForSkuLoaded: async () => {}
};
vm.createContext(context); vm.runInContext(functions.join("\n"), context);
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture({ categoryId = 1, metadata = [], goods = [], query = true } = {}) {
  context.state.data.inventoryFilterRows = metadata;
  const requests = [], selections = [], loaded = [];
  const control = () => ({ value: "", options: [], attributes: {}, disabled: false,
    setAttribute(key, value) { this.attributes[key] = value; } });
  const goodsInput = { value: String(categoryId) }, size = control(), color = control();
  let active = true;
  context.queryDialogGoodsFieldValues = (field, filters) => new Promise((resolve, reject) => requests.push({ field, filters, resolve, reject }));
  context.ensureDialogGoodsForSkuLoaded = async (...args) => { loaded.push(args); };
  const loader = context.createDialogGoodsOptionLoader({ goodsInput, size, color, getGoods: () => goods,
    canQuery: () => query, isActive: () => active,
    optionsFor(control, values, preferred, placeholder) {
      control.options = [...values]; control.placeholder = placeholder;
      control.value = values.includes(preferred) ? preferred : preferred && values.length ? values[0] : "";
    },
    onSelected: notify => selections.push({ categoryId: goodsInput.value, size: size.value, color: color.value, notify })
  });
  return { loader, goodsInput, size, color, requests, selections, loaded, detach: () => { active = false; } };
}
(async () => {
  let f = fixture({ metadata: [{ categoryId: 2, size: "28", color: "NATURE" }] });
  const parent = f.loader.syncSizeOptions();
  assert.equal(f.size.disabled, true); assert.equal(f.size.attributes["aria-busy"], "true");
  f.goodsInput.value = "2";
  const leaf = f.loader.syncSizeOptions();
  assert.deepEqual(f.size.options, ["28"], "Bootstrap metadata must render before the database reply");
  assert.equal(f.size.disabled, false); assert.deepEqual(f.color.options, ["NATURE"]);
  f.requests[1].resolve(["28"]); await tick();
  assert.equal(f.requests[2].filters.categoryId, 2);
  f.requests[2].resolve(["NATURE"]); await leaf;
  f.requests[0].resolve(["16"]); await parent;
  assert.equal(f.size.value, "28"); assert.equal(f.color.value, "NATURE");
  assert.equal(f.requests.length, 3, "An old category response must not trigger a color request");
  assert.equal(f.selections.length, 1);

  f = fixture({ categoryId: 2, metadata: [
    { categoryId: 2, size: "28", color: "NATURE" },
    { categoryId: 2, size: "30", color: "#1" },
    { categoryId: 2, size: "30", color: "613" }
  ] });
  const sizeLoad = f.loader.syncSizeOptions("28", "NATURE");
  f.size.value = "30";
  const colorLoad = f.loader.syncColorOptions("#1");
  assert.deepEqual(f.color.options, ["#1", "613"]);
  f.color.value = "613";
  await f.loader.ensureSelectedGoodsLoaded(true);
  f.requests[0].resolve(["28", "30"]); await tick();
  assert.equal(f.size.value, "30", "A size refresh must preserve a valid user selection");
  assert.equal(f.color.value, "613");
  f.requests[2].resolve(["#1", "613"]); await sizeLoad;
  f.requests[1].resolve(["#1"]); await colorLoad;
  assert.equal(f.color.value, "613", "An earlier color refresh must not replace the later choice");
  assert(f.loaded.every(([, size, color]) => size === "30" && color === "613"));

  f = fixture({ categoryId: 2, metadata: [
    { categoryId: 2, size: "28", color: "NATURE" }, { categoryId: 2, size: "30", color: "#1" }
  ] });
  f.size.value = "28";
  const oldColor = f.loader.syncColorOptions();
  f.size.value = "30";
  const newColor = f.loader.syncColorOptions();
  f.requests[1].resolve(["#1"]); await newColor;
  f.requests[0].resolve(["NATURE"]); await oldColor;
  assert.deepEqual(f.color.options, ["#1"]); assert.equal(f.color.value, "#1");
  assert.equal(f.selections.length, 1);

  f = fixture({ categoryId: 9 });
  const cold = f.loader.syncSizeOptions();
  assert.equal(f.size.disabled, true); assert.equal(f.size.placeholder, "加载中…");
  f.requests[0].resolve(["32"]); await tick();
  assert.equal(f.size.value, "32"); assert.equal(f.size.disabled, false);
  assert.equal(f.color.disabled, true); assert.equal(f.color.placeholder, "加载中…");
  f.requests[1].resolve(["NATURE"]); await cold;
  assert.equal(f.color.disabled, false); assert.equal(f.color.attributes["aria-busy"], "false");
  assert.deepEqual(f.loaded[0], [9, "32", "NATURE"]);

  f = fixture({ categoryId: 9 });
  const detached = f.loader.syncSizeOptions();
  f.detach(); f.requests[0].resolve(["32"]); await detached;
  assert.equal(f.requests.length, 1); assert.equal(f.selections.length, 0);

  f = fixture({ categoryId: 2, metadata: [{ categoryId: 2, size: "30", color: "NATURE" }],
    goods: [{ categoryId: 2, size: "16", color: "#1" }], query: false });
  await f.loader.syncSizeOptions();
  assert.deepEqual(f.size.options, ["16"], "A restricted editor must only use its filtered local goods");
  assert.equal(f.requests.length, 0); assert.equal(f.size.value, "16"); assert.equal(f.color.value, "#1");
  console.log("RENDERER_GOODS_OPTIONS_PASS (warm metadata, cold loading, category and size races, selection preservation, detached rows, restricted editor)");
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
