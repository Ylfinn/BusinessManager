'use strict';
process.once('message', message => {
  const Database = require('../../src/store/sqlite-driver').getNativeDatabase();
  const db = new Database(message.file, { readonly: true, fileMustExist: true });
  db.pragma('query_only=ON');
  process.send({ type: 'started' });
  // This deliberately long single native SQLite call cannot service a JS
  // AbortSignal. The production parent must terminate this owned readonly OS
  // process and observe its close event before cleaning the private copy.
  db.prepare('WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n').get();
  db.close(); process.send({ type: 'result', value: { quickCheck: 'ok', foreignKeysValid: true } }, () => process.disconnect());
});
