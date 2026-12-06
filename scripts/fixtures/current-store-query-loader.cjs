'use strict';
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), assert = require('node:assert/strict');
const repository = path.resolve(__dirname, '../..');
function createLoader() {
  const cache = new Map();
  const source = relative => fs.readFileSync(path.join(repository, relative), 'utf8');
  function load(relative, addition = '') {
    if (cache.has(relative)) return cache.get(relative).exports;
    if (relative === 'src/shared/mobile-order.js') addition = '\nmodule.exports.__sizeReview={compare:compareGoodsOrderForData,sortItems:sortOrderItemsForData,signature:normalizedOrderItemsSignatureForData};\n';
    const filename = path.join(repository, relative), compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = Module._nodeModulePaths(path.dirname(filename));
    cache.set(relative, compiled);
    const actualRequire = Module.createRequire(filename);
    compiled.require = request => {
      if (request === 'electron') return { app: { getPath: () => __dirname, getAppPath: () => repository, isPackaged: false } };
      if (request === './store/runtime-environment') return { getStoreEnvironment: () => null,
        storeApplication: () => ({ getPath: () => __dirname, getAppPath: () => repository, isPackaged: false }) };
      return actualRequire(request);
    };
    compiled._compile(source(relative) + addition, filename);
    return compiled.exports;
  }
  return { source, load, store() {
    return load('src/store.js', '\nmodule.exports.__sizeReview={configure:configureSqlJsConnection,nativeConfigure:configureNativeSqliteConnection,wrapNative:wrapNativeSqliteDatabase,catalog:goodsOrderBySql,sizeSql:goodsSizeOrderSql,stats:merchandisingStatsSortSql,inventory:inventorySituationSortSql,jsSize:goodsSizeSortValue,js:compareMerchandisingDbRows,detail:sortOrderDetailItemsFromDb,normalize:normalizeStateForSchemaV3,defaults:applyMobileDefaults,sync:syncGoods,list:listPayloadTableFromDb,rank:salesRankingRankOrderSql};\n').__sizeReview;
  }, mobileData() { return load('src/shared/mobile-order.js'); } };
}
module.exports = { repository, createLoader, assert };
