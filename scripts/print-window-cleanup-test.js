'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8');
function extract(name, next) {
  const start = source.indexOf('async function ' + name + '('), end = source.indexOf('\n' + next, start);
  assert(start >= 0 && end > start); return source.slice(start, end);
}
const functions = {
  html: extract('createHiddenPrintWindow', 'async function createHiddenPdfPrintWindow'),
  pdf: extract('createHiddenPdfPrintWindow', 'const DAILY_REPORT_COLORS')
};
(async () => {
  const results = [];
  for (const kind of ['html', 'pdf']) for (const failure of ['none', 'restrict', 'load', ...(kind === 'html' ? ['fonts', 'fit'] : [])]) {
    const windows = [], expected = new Error('Original print failure: ' + failure);
    class PrintWindow {
      constructor() { windows.push(this); this.destroyed = false; this.evaluations = 0;
        this.webContents = { executeJavaScript: async () => { this.evaluations++; if (failure === 'fonts' && this.evaluations === 1 || failure === 'fit' && this.evaluations === 2) throw expected; } }; }
      async loadFile() { if (failure === 'load') throw expected; }
      async loadURL() { if (failure === 'load') throw expected; }
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
    }
    const context = { BrowserWindow: PrintWindow, crypto: { randomUUID: () => 'fixture' },
      fs: { writeFileSync() {}, readFileSync: () => '<html>fixture</html>' }, pathToFileURL: file => ({ href: 'file:///' + file }),
      setTimeout: callback => { callback(); return 1; }, require: () => ({ protectedPrintHtml: value => value,
        restrictPrintWindow() { if (failure === 'restrict') throw expected; } }) };
    const create = vm.runInNewContext('(' + functions[kind] + ')', context);
    let result, error;
    try { result = await create('owned-print-fixture.' + kind); } catch (caught) { error = caught; }
    assert.equal(windows.length, 1);
    if (failure === 'none') { assert.equal(result, windows[0]); assert(!windows[0].destroyed, 'Successful windows remain owned by the caller'); }
    else { assert.equal(error, expected, 'Keep the original load/render error'); assert(windows[0].destroyed, kind + '/' + failure + ' must not leak a hidden window'); }
    results.push({ kind, failure, passed: true });
  }
  console.log('PRINT_WINDOW_CLEANUP_PASS', JSON.stringify(results));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
