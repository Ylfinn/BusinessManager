'use strict';
const fs = require('node:fs'), path = require('node:path');
const value = process.argv.find(arg => arg.startsWith('--fixture='))?.slice(10);
if (!value) throw Error('Required: --fixture=<fixture.json>');
const fixture = JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
const ui = require('./fixtures/scale-electron-ui.cjs');
const root = path.join(fixture.root, 'evidence', 'ui-author-probe-' + Date.now().toString(36));
let session;
(async () => {
  try {
    session = await ui.launchSession(fixture, root, { diagnostic: true });
    const page = session.page;
    console.log('STARTUP', JSON.stringify(session.startup));
    console.log('INITIAL_TABLE', JSON.stringify(await ui.tableSnapshot(page)));
    await page.locator('.order-money-add').click();
    await page.locator('.order-modal').waitFor({ state: 'visible' });
    console.log('ORDER_FORM', JSON.stringify(await page.locator('#modalBody').evaluate(body => ({
      inputs: [...body.querySelectorAll('input,select,textarea')].map(input => ({ tag: input.tagName, type: input.type, key: input.dataset.key, role: input.dataset.role, value: input.value, placeholder: input.placeholder, hidden: input.type === 'hidden', className: input.className })),
      buttons: [...body.querySelectorAll('button')].map(button => ({ text: button.textContent.trim(), className: button.className, disabled: button.disabled }))
    }))));
    await page.screenshot({ path: path.join(root, 'order-form.png') });
  } finally { await session?.close(); console.log('AUTHOR_UI_PROBE', root); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
