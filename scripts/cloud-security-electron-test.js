const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('../vendor/test-runner/node_modules/playwright');
const electronPath = require('../vendor/test-runner/node_modules/electron');
const { createSecurityTestRuntime } = require('./fixtures/cloud-security.cjs');

(async () => {
  const runtime = await createSecurityTestRuntime();
  const root = path.resolve(__dirname, '..');
  const output = process.env.BUSINESS_MANAGER_RECOVERY_SCREENSHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-recovery-ui-'));
  fs.mkdirSync(output, { recursive: true });
  const desktop = path.join(runtime.directory, '桌面 Desktop'); fs.mkdirSync(desktop);
  const configFile = path.join(runtime.directory, 'release-config.json');
  fs.writeFileSync(configFile, JSON.stringify(runtime.config));
  let application, page;
  const errors = [];
  const cloudUsername = 'desktop_security_owner';
  const initialPassword = 'Desktop-security-123';
  const recoveredPassword = 'Desktop-recovered-123';
  const question = '我记得的第一位老师是谁？';
  const snapshots = [];
  const capture = async name => {
    const target = path.join(output, name + '.png');
    await page.screenshot({ path: target }); snapshots.push(target);
  };
  const saveVisibleCode = async (filename, prefix) => {
    await page.locator('.recovery-code-dialog').waitFor();
    const code = (await page.locator('.recovery-code-value').textContent()).trim();
    assert(code.startsWith(prefix + '-'));
    assert.equal(await page.locator('[data-save-recovery]').isDisabled(), false);
    await page.locator('[data-save-recovery]').click();
    await page.waitForFunction(() => document.querySelector('.recovery-save-status')?.textContent?.startsWith('已保存到桌面：'));
    const file = path.join(desktop, filename);
    assert(fs.existsSync(file), 'A real IPC save must create the document in the operating-system Desktop path.');
    const content = fs.readFileSync(file, 'utf8');
    assert(content.includes('恢复码：' + code));
    assert(!content.includes(initialPassword) && !content.includes(recoveredPassword));
    assert.equal(await page.locator('[data-save-recovery]').isDisabled(), true);
    return { code, file, content };
  };
  const sellerPost = async (route, body) => {
    const response = await fetch(runtime.baseUrl + route, { method: 'POST', headers: {
      'content-type': 'application/json', 'x-seller-test-token': runtime.bindings.SELLER_TEST_TOKEN
    }, body: JSON.stringify(body) });
    const data = await response.json(); assert(response.ok, data.error?.message || 'Seller test request failed'); return data;
  };
  try {
    application = await electron.launch({ executablePath: electronPath,
      args: ['--disable-gpu', '--disable-gpu-sandbox', '--user-data-dir=' + path.join(runtime.directory, 'chromium'), root], cwd: root,
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: path.join(runtime.directory, 'user-data'),
        BUSINESS_MANAGER_RELEASE_CONFIG: configFile, BUSINESS_MANAGER_DISABLE_GPU: '1' } });
    await application.evaluate(({ app }, target) => app.setPath('desktop', target), desktop);
    page = await application.firstWindow(); page.setDefaultTimeout(20000);
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('#cloudLoginForm').waitFor();
    assert(page.url().endsWith('/src/renderer/index.html'));
    assert((await page.title()).length > 0);
    await page.getByRole('button', { name: '注册', exact: true }).click();
    await page.locator('#cloudRegisterUsername').fill(cloudUsername);
    await page.locator('#cloudRegisterPassword').fill(initialPassword);
    await page.locator('#cloudRegisterPasswordConfirm').fill(initialPassword);
    await page.locator('#cloudRegisterSecurityQuestion').click();
    await page.locator('.smart-select-option').filter({ hasText: '自定义问题' }).click();
    await page.locator('#cloudRegisterCustomQuestion').fill(question);
    await page.locator('#cloudRegisterSecurityAnswer').fill('first teacher');
    await page.locator('#cloudRegisterSecurityAnswerConfirm').fill('wrong confirmation');
    await page.getByRole('button', { name: '注册云账号', exact: true }).click();
    await page.getByText('两次输入的密保答案不一致。', { exact: true }).waitFor();
    assert.equal(await page.locator('#cloudRegisterUsername').inputValue(), cloudUsername);
    assert.equal((await runtime.DB.prepare('SELECT COUNT(*) AS count FROM account').first()).count, 0);
    await page.locator('#cloudRegisterSecurityAnswerConfirm').fill('first teacher');
    await page.setViewportSize({ width: 680, height: 620 });
    await page.locator('#cloudRegisterUsername').scrollIntoViewIfNeeded();
    assert((await page.locator('#cloudRegisterUsername').boundingBox()).y >= 0, 'The top of a tall signup form must remain reachable.');
    await capture('cloud-registration-compact');
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.locator('#cloudRegisterUsername').scrollIntoViewIfNeeded();
    await capture('cloud-registration');
    await page.getByRole('button', { name: '注册云账号', exact: true }).click();
    const firstCloud = await saveVisibleCode(cloudUsername + '云账号恢复码.txt', 'BC');
    await capture('cloud-recovery-saved');
    await page.locator('[data-ack-recovery]').click();
    await page.locator('#cloudLicenseKey').waitFor();
    const forged = await page.evaluate(async () => {
      try { await window.desktopAPI.saveRecoveryDocument({ token: '../forged', path: 'ignored.txt', recoveryCode: 'forged' }); return ''; }
      catch (error) { return String(error.message); }
    });
    assert(forged.includes('RECOVERY_DOCUMENT_EXPIRED'));
    await page.locator('[data-cloud-logout]').click();
    await page.locator('#cloudLoginForm').waitFor();
    await page.getByRole('button', { name: '找回账户', exact: true }).click();
    await page.locator('#cloudRecoverUsername').fill(cloudUsername);
    await page.locator('[data-load-cloud-question]').click();
    await page.getByText(question, { exact: true }).waitFor();
    await page.locator('#cloudRecoverSecurityAnswer').fill('first teacher');
    await page.locator('#cloudRecoverUsername').fill('different_account');
    assert.equal(await page.locator('#cloudRecoverSecurityAnswer').inputValue(), '', 'Changing the account invalidates the previous question and answer.');
    assert(!(await page.locator('#cloudSecurityQuestionText').textContent()).includes(question));
    await page.locator('#cloudRecoverUsername').fill(cloudUsername);
    await page.locator('[data-load-cloud-question]').click();
    await page.getByText(question, { exact: true }).waitFor();
    await page.locator('#cloudRecoverSecurityAnswer').fill('wrong answer');
    await page.locator('#cloudRecoverPassword').fill(recoveredPassword);
    await page.locator('#cloudRecoverPasswordConfirm').fill(recoveredPassword);
    await page.getByRole('button', { name: '重设云账号密码', exact: true }).click();
    await page.locator('#cloudAccessStatus.error').filter({ hasText: '密保答案不正确' }).waitFor();
    assert.equal(await page.locator('#cloudRecoverUsername').inputValue(), cloudUsername);
    assert.equal(await page.locator('#cloudRecoverPassword').inputValue(), recoveredPassword);
    await page.locator('#cloudRecoverSecurityAnswer').fill('FIRST Teacher');
    await capture('cloud-security-recovery');
    await page.getByRole('button', { name: '重设云账号密码', exact: true }).click();
    const secondCloud = await saveVisibleCode(cloudUsername + '云账号恢复码 (2).txt', 'BC');
    assert.notEqual(secondCloud.code, firstCloud.code);
    assert.equal(fs.readFileSync(firstCloud.file, 'utf8'), firstCloud.content);
    await page.locator('[data-ack-recovery]').click();
    await page.locator('#cloudLicenseKey').waitFor();
    const license = await sellerPost('/v1/seller/license-keys', { label: 'recovery UI fixture', durationUnit: 'day', durationValue: 7,
      maxDevices: 1, cloudQuotaBytes: 20 * 1024 * 1024, features: ['backup', 'updates'], updateChannel: 'internal', reason: 'isolated recovery UI test' });
    await page.locator('#cloudLicenseKey').fill(license.licenseKey);
    await page.getByRole('button', { name: '验证并绑定当前设备', exact: true }).click();
    await page.locator('#loginPasswordConfirm').waitFor();
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('Admin-security-123');
    await page.locator('#loginPasswordConfirm').fill('Admin-security-123');
    await page.locator('#initialAdminSecurityAnswer').fill('x');
    await page.locator('#initialAdminSecurityAnswerConfirm').fill('x');
    await page.getByRole('button', { name: '完成管理员设置', exact: true }).click();
    await page.getByText(/INVALID_SECURITY_ANSWER/).waitFor();
    assert.equal(await page.locator('#loginPasswordConfirm').inputValue(), 'Admin-security-123');
    await page.locator('#appDialogOk').click();
    await page.locator('#appDialogBackdrop.hidden').waitFor({ state: 'attached' });
    await page.locator('#initialAdminSecurityAnswer').fill('local first teacher');
    await page.locator('#initialAdminSecurityAnswerConfirm').fill('local first teacher');
    await page.getByRole('button', { name: '完成管理员设置', exact: true }).click();
    const local = await saveVisibleCode('admin本地管理员账号恢复码.txt', 'BM');
    assert(!local.content.includes(firstCloud.code));
    await capture('local-recovery-saved');
    await page.locator('[data-ack-recovery]').click();
    await page.locator('#forgotAdminPassword').click();
    await page.locator('#adminRecoveryUsername').fill('admin');
    await page.locator('#adminRecoveryLookupForm button[type="submit"]').click();
    await page.locator('#adminRecoveryCredential').fill('local first teacher');
    await page.locator('#adminRecoveryNewPassword').fill('Admin-recovered-123');
    await page.locator('#adminRecoveryNewPasswordConfirm').fill('Admin-recovered-123');
    await page.locator('#adminRecoveryForm button[type="submit"]').click();
    const localRecovered = await saveVisibleCode('admin本地管理员账号恢复码 (2).txt', 'BM');
    assert.notEqual(localRecovered.code, local.code);
    assert.equal(fs.readFileSync(local.file, 'utf8'), local.content);
    await page.locator('[data-ack-recovery]').click();

    // Use the real IPC path to return to cloud login, then exercise a seller reset.
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('Admin-recovered-123');
    await page.locator('#loginForm button[type="submit"]').click();
    await page.waitForFunction(() => state.currentUser?.username === 'admin');
    const pendingDocument = await page.evaluate(() => window.desktopAPI.regenerateAdminRecoveryCode({ currentPassword: 'Admin-recovered-123' }));
    assert(pendingDocument.recoveryDocumentToken, 'Regenerating the local code also issues a document capability.');
    await page.evaluate(async () => applyCloudAuthorizationResult(await window.desktopAPI.cloudLogout()));
    await page.locator('#cloudLoginForm').waitFor();
    const expiredDocument = await page.evaluate(async token => {
      try { await window.desktopAPI.saveRecoveryDocument({ token }); return ''; } catch (error) { return error.message; }
    }, pendingDocument.recoveryDocumentToken);
    assert(expiredDocument.includes('RECOVERY_DOCUMENT_EXPIRED'), 'Logout revokes outstanding document exports.');
    const account = await runtime.DB.prepare('SELECT id FROM account WHERE username_key = ?').bind(cloudUsername).first();
    const reset = await sellerPost('/v1/seller/accounts/' + account.id + '/credentials/reset', { reason: 'isolated temporary-password UI check' });
    await page.locator('#cloudLoginUsername').fill(cloudUsername);
    await page.locator('#cloudLoginPassword').fill(reset.temporaryPassword);
    await page.getByRole('button', { name: '登录云账号', exact: true }).click();
    await page.locator('#cloudChangePasswordForm').waitFor();
    assert.equal(await page.evaluate(() => state.cloud?.active), false);
    const blocked = await page.evaluate(async () => {
      try { await window.desktopAPI.getAppState(); return ''; } catch (error) { return error.message; }
    });
    assert(blocked.includes('CLOUD_LICENSE_REQUIRED'), 'Temporary credentials must not read the local business database.');
    await page.locator('#cloudNewPassword').fill('After-reset-owner-123');
    await page.locator('#cloudNewPasswordConfirm').fill('After-reset-owner-123');
    await page.locator('#cloudChangeSecurityAnswer').fill('new private answer');
    await page.locator('#cloudChangeSecurityAnswerConfirm').fill('new private answer');
    await capture('cloud-temporary-password');
    await page.getByRole('button', { name: '保存新密码', exact: true }).click();
    await page.locator('#loginOverlay').waitFor({ state: 'visible' });
    const afterReset = await runtime.DB.prepare('SELECT security_question, security_answer_hash FROM account WHERE id = ?').bind(account.id).first();
    assert(afterReset.security_question && afterReset.security_answer_hash);
    assert.equal(await page.locator('#cloudChangePasswordForm').count(), 0);
    assert.deepEqual(errors, [], 'The flow must not raise renderer JavaScript errors.');
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ passed: true, url: page.url(), title: await page.title(),
      viewports: ['1280x1000', '680x620'], browser: 'Electron via Playwright; Browser plugin not available', errors, screenshots: snapshots,
      checks: ['registration confirmation', 'cloud answer recovery', 'account switch invalidation', 'cloud/local Desktop files',
        'same-name preservation', 'local answer recovery', 'temporary-password forced change', 'temporary-session business denial'] }, null, 2));
    console.log('CLOUD_SECURITY_ELECTRON_TEST_PASS ' + output);
  } catch (error) {
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
      fs.writeFileSync(path.join(output, 'failure.txt'), String(error.stack || error) + '\nRenderer errors: ' + JSON.stringify(errors));
    }
    throw error;
  } finally {
    if (application) await application.close().catch(() => {});
    await runtime.close();
  }
})().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
