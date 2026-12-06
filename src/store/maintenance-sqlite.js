// Physical maintenance must also work when business queries use sql.js.
// Node's bundled SQLite captures WAL through its online-backup API; it does
// not change the selected business engine or bypass the maintenance lease.
const fs = require('node:fs');
const sqlite = require('node:sqlite');
class MaintenanceSqlite {
  constructor(file, options = {}) {
    if (options.fileMustExist && !fs.existsSync(file)) throw new Error('维护数据库文件不存在。');
    this.db = new sqlite.DatabaseSync(file, { readOnly: options.readonly === true });
    this.open = true;
    this.readonly = options.readonly === true;
  }
  prepare(sql) {
    const statement = this.db.prepare(sql);
    // Store queries intentionally share parameter bags across scoped clauses.
    // Match better-sqlite3/sql.js when a particular clause does not use a key.
    statement.setAllowUnknownNamedParameters(true);
    return { reader: statement.columns().length > 0, columns: () => statement.columns(),
      run: (...args) => statement.run(...args), get: (...args) => statement.get(...args), all: (...args) => statement.all(...args),
      iterate: (...args) => statement.iterate(...args) };
  }
  exec(sql) { return this.db.exec(sql); }
  pragma(sql, options = {}) {
    const rows = this.db.prepare('PRAGMA ' + sql).all();
    return options.simple ? Object.values(rows[0] || {})[0] : rows;
  }
  function(name, options, fn) { return this.db.function(name, options, fn); }
  aggregate(name, options) { return this.db.aggregate(name, options); }
  backup(destination) { return sqlite.backup(this.db, destination); }
  get inTransaction() { return this.db.isTransaction; }
  close() { if (this.open) { this.db.close(); this.open = false; } }
}
module.exports = { MaintenanceSqlite };
