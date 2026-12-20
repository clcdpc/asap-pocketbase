'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { rejectNativeDialogs, decideConfirmation } = require('./confirmation.cjs');

async function main() {
  const [origin, artifacts, staffId, tenantId, email] = process.argv.slice(2);
  assert.ok(email, 'Usage: weekly-profile.cjs origin artifacts staffId tenantId email');
  assert.equal(new URL(origin).origin, origin);
  await fs.mkdir(artifacts, { recursive: true });
  const browser = await chromium.launch({ headless: true,
    ...(process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH } : {}) });
  const axe = await fs.readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  const headers = { 'X-ASAP-Test-Staff-Id': staffId, 'X-ASAP-Test-Tenant-Id': tenantId, 'X-ASAP-Test-Staff-Email': email };
  const report = { externalRequests: 0, pageErrors: [], posts: [], states: [] };
  const contexts = [];
  let conflictNext = false, primaryForNextSession;

  async function bind(context, { missingPrimary = false, primaryEmail } = {}) {
    contexts.push(context);
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      report.externalRequests++; return route.abort('blockedbyclient');
    });
    const page = context.pages()[0] || await context.newPage();
    page.on('pageerror', error => report.pageErrors.push(error.message));
    rejectNativeDialogs(page, report.pageErrors);
    await page.route('**/api/asap/staff/profile', async route => {
      const body = route.request().postDataJSON(); report.posts.push(body);
      assert.equal(Object.hasOwn(body, 'notificationEmail'), false);
      assert.equal(typeof body.newPatronRequestEmailEnabled, 'boolean');
      assert.equal(typeof body.automaticAssignmentEmailEnabled, 'boolean');
      const response = await route.fetch();
      if (conflictNext) {
        conflictNext = false;
        assert.equal(response.status(), 200, 'The first real SQL mutation advances rowversion.');
        const stale = await route.fetch();
        assert.equal(stale.status(), 409, 'The same original version must conflict in SQL.');
        primaryForNextSession = 'conflict-review@example.org';
        return route.fulfill({ response: stale });
      }
      return route.fulfill({ response });
    });
    await page.route('**/api/asap/staff/session', async route => {
      const response = await route.fetch();
      const session = await response.json();
      if (primaryEmail !== undefined) session.staff.notificationEmail = primaryEmail;
      if (missingPrimary) session.staff.notificationEmail = null;
      if (primaryForNextSession !== undefined) {
        session.staff.notificationEmail = primaryForNextSession;
        primaryForNextSession = undefined;
      }
      return route.fulfill({ response, json: session });
    });
    await page.goto(`${origin}/staff/?stage=profile`, { waitUntil: 'networkidle' });
    await page.locator('#profile-view:not([hidden])').waitFor();
    return page;
  }

  async function scan(page, name) {
    await page.evaluate(axe);
    const state = await page.evaluate(async () => ({
      violations: (await axe.run()).violations.filter(item => ['serious', 'critical'].includes(item.impact)),
      width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
      imagesLoaded: [...document.images].filter(image => image.getClientRects().length)
        .every(image => image.complete && image.naturalWidth > 0)
    }));
    report.states.push({ name, ...state });
    await page.screenshot({ path: path.join(artifacts, `${name}.png`), fullPage: true });
    assert.deepEqual(state.violations, [], name);
    assert.ok(state.scrollWidth <= state.width, `Horizontal overflow: ${name}`);
    assert.equal(state.imagesLoaded, true, `Missing image: ${name}`);
  }

  async function save(page) {
    const response = page.waitForResponse(item => item.url().endsWith('/api/asap/staff/profile') && item.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save profile', exact: true }).focus();
    await page.keyboard.press('Enter');
    const saved = await response;
    await page.locator('#app-status').filter({ hasText: /^Profile saved\.$/ }).waitFor();
    await page.getByRole('button', { name: 'Save profile', exact: true }).waitFor({ state: 'visible' });
    return (await saved.json()).staff;
  }

  try {
    const page = await bind(await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: headers }));
    const primary = page.locator('#notification-email');
    assert.equal(await page.getByText('Primary notification email', { exact: true }).count(), 1);
    assert.equal(await primary.textContent(), 'primary@example.org');
    assert.equal(await page.locator('#notification-email').evaluate(node => node.tagName), 'DD');
    assert.equal(await page.locator('input#notification-email').count(), 0, 'primary account text is not an input');
    assert.equal(await page.locator('#notification-email').getAttribute('tabindex'), null, 'account text is not a keyboard tab stop');
    assert.equal(await page.locator('#notification-email').getAttribute('aria-labelledby'), 'notification-email-label');
    assert.equal(await page.locator('#notification-email').getAttribute('aria-describedby'), 'notification-email-help');
    const selectedPrimary = await page.locator('#notification-email').evaluate(node => {
      const range = document.createRange(); range.selectNodeContents(node);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      return selection.toString();
    });
    assert.equal(selectedPrimary, 'primary@example.org', 'account email remains selectable and copyable');
    assert.deepEqual(await page.locator('#profile-form legend').allTextContents(), [
      'Email notifications', 'Weekly action summary', 'Reminder defaults', 'Display preferences'
    ]);
    const newRequestSubscription = page.getByRole('checkbox', { name: 'New purchase requests', exact: true });
    const automatic = page.getByRole('checkbox', { name: 'Automatic assignments', exact: true });
    assert.equal(await newRequestSubscription.isChecked(), true, 'New accounts are subscribed by default.');
    assert.equal(await automatic.isChecked(), true);
    assert.equal(await page.locator('#notification-email-help').textContent(), 'This address is managed through Staff Access.');
    for (const [name, help] of [
      ['New purchase requests', 'Receive an email whenever a patron submits a new purchase request to a library you manage, regardless of who is assigned to it.'],
      ['Automatic assignments', 'Receive an email when a purchase request is automatically assigned to you based on your library’s format rules.'],
      ['Receive a weekly action summary', 'Receive a weekly overview of outstanding suggestions, purchases awaiting catalog records and open additional-copy tasks.'],
      ['Purchase reminders', 'Preselect the option to email yourself a reminder when recording a purchase.'],
      ['Additional-copy reminders', 'Preselect the option to email yourself a reminder when creating an additional-copy task.'],
      ['Show my requests and unclaimed requests by default', 'Automatically apply the Mine + Unclaimed filter when opening the queue.']
    ]) {
      const input = page.getByRole('checkbox', { name, exact: true });
      const description = await input.getAttribute('aria-describedby');
      assert.equal(await page.locator('#' + description).innerText(), help);
    }
    const explanation = page.locator('#notification-explanation');
    async function checkPreferences(general, assigned, text) {
      assert.equal(await newRequestSubscription.isChecked(), general);
      assert.equal(await automatic.isChecked(), assigned);
      assert.equal(await explanation.getAttribute('aria-live'), 'polite');
      assert.equal(await explanation.innerText(), text);
      assert.equal(await page.getByText('You’ll still receive notifications when another staff member manually assigns a request to you.',
        { exact: true }).isVisible(), true);
    }
    const both = 'You’ll receive one email per new request. If it’s automatically assigned to you, you’ll receive the assignment email instead.';
    await checkPreferences(true, true, both);
    for (const [control, general, assigned, text] of [
      [automatic, true, false, 'You’ll receive all new request notifications, without separate automatic assignment emails.'],
      [newRequestSubscription, false, false, 'You won’t receive new request or automatic assignment notifications.'],
      [automatic, false, true, 'You’ll receive notifications only when a request is automatically assigned to you.'],
      [newRequestSubscription, true, true, both]
    ]) {
      const before = report.posts.length;
      await control.press('Space');
      await checkPreferences(general, assigned, text);
      assert.equal(await control.evaluate(input => document.activeElement === input && getComputedStyle(input).outlineStyle !== 'none'), true);
      assert.equal(report.posts.length, before);
      await save(page);
      await checkPreferences(general, assigned, text);
      await page.reload({ waitUntil: 'networkidle' });
      await checkPreferences(general, assigned, text);
    }
    const missingPage = await bind(await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: headers }),
      { missingPrimary: true });
    assert.equal(await missingPage.locator('#notification-email').textContent(),
      'No primary notification email is set.');
    assert.equal(await missingPage.locator('input#notification-email').count(), 0);
    await scan(missingPage, 'missing-primary');
    const longAddress = `${'long-address-segment-'.repeat(12)}@example.org`;
    const longPrimaryPage = await bind(await browser.newContext({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: headers }),
      { primaryEmail: longAddress });
    assert.equal(await longPrimaryPage.locator('#notification-email').textContent(), longAddress);
    await scan(longPrimaryPage, 'long-primary-mobile');
    const field = page.getByRole('textbox', { name: 'Additional email address (optional)', exact: true });
    assert.equal(await field.inputValue(), '', 'Absent preference remains blank.');
    assert.equal(await field.getAttribute('aria-describedby'), 'weekly-email-help');
    assert.equal(await page.locator('#weekly-email-help').innerText(), 'Send a copy of your weekly summary to this address in addition to your primary email. Turning off the weekly summary stops delivery to both addresses.');
    const beforeInvalid = report.posts.length;
    await field.fill('invalid');
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    assert.equal(await field.evaluate(node => node.validity.typeMismatch), true);
    assert.equal(report.posts.length, beforeInvalid, 'Browser email validation prevents an invalid mutation.');
    await field.fill(''); await save(page);
    assert.equal(report.posts.at(-1).weeklyActionSummaryEmail, null);
    await newRequestSubscription.focus(); await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'automatic-assignment-email-enabled');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'weekly-enabled');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'weekly-email');
    await field.fill('additional@example.org'); await newRequestSubscription.uncheck(); await save(page);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await field.inputValue(), 'additional@example.org');
    assert.equal(await newRequestSubscription.isChecked(), false, 'Saved opt-out survives a fresh session read.');
    assert.equal(await page.locator('#weekly-enabled').isChecked(), true);
    await scan(page, 'desktop');

    await field.fill('draft@example.org');
    await decideConfirmation(page, () => page.locator('[data-view="queue"]').click(), dialog => dialog.dismiss());
    assert.equal(await field.inputValue(), 'draft@example.org');
    await decideConfirmation(page, () => page.locator('[data-view="queue"]').click(), dialog => dialog.accept());
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    assert.equal(await field.inputValue(), 'additional@example.org');
    await field.fill('conflict@example.org'); conflictNext = true;
    const conflict = page.waitForResponse(item => item.url().endsWith('/api/asap/staff/profile') && item.status() === 409);
    await page.getByRole('button', { name: 'Save profile', exact: true }).click(); await conflict;
    await page.locator('#app-status').filter({ hasText: /changed|stale/i }).waitFor();
    assert.equal(await field.inputValue(), 'conflict@example.org', 'Conflict recovery reloads authoritative SQL preferences.');
    assert.equal(await page.locator('#notification-email').textContent(), 'conflict-review@example.org',
      'authoritative conflict recovery refreshes primary account text while the mutation is being reviewed');
    await field.fill('additional@example.org'); await page.locator('#weekly-enabled').uncheck(); await save(page);
    assert.equal(report.posts.at(-1).weeklyActionSummaryEnabled, false);
    assert.equal(await page.locator('#notification-email').textContent(), 'primary@example.org',
      'the next accepted session refresh replaces the prior authoritative account snapshot');
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await field.inputValue(), 'additional@example.org');
    assert.equal(await page.locator('#weekly-enabled').isChecked(), false);
    await page.emulateMedia({ colorScheme: 'dark' }); await scan(page, 'desktop-dark-preference');

    const mobile = await bind(await browser.newContext({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: headers }));
    const mobileAutomatic = mobile.getByRole('checkbox', { name: 'Automatic assignments', exact: true });
    await mobileAutomatic.press('Space');
    assert.equal(await mobileAutomatic.evaluate(input => document.activeElement === input && getComputedStyle(input).outlineStyle !== 'none'), true);
    assert.equal(await mobile.locator('#notification-explanation').innerText(), 'You won’t receive new request or automatic assignment notifications.');
    await scan(mobile, 'mobile');

    // Open the same saved profile behind a populated Queue, then opt out on the other page.
    const opening = page.waitForResponse('**/api/asap/staff/session');
    await page.goto(`${origin}/staff/?stage=suggestion`, { waitUntil: 'networkidle' });
    await page.locator('.grid-open').first().waitFor();
    await page.locator('[data-view="profile"]').click();
    const original = (await (await opening).json()).staff;
    assert.equal(original.automaticAssignmentEmailEnabled, true);
    await checkPreferences(false, true, 'You’ll receive notifications only when a request is automatically assigned to you.');
    const beforeOptOut = report.posts.length;
    const optedOut = await save(mobile);
    assert.equal(report.posts.at(-1).version, original.version);
    assert.equal(optedOut.automaticAssignmentEmailEnabled, false);
    assert.notEqual(optedOut.version, original.version);
    report.optOutVersion = optedOut.version;

    // Hold the real session response until the user has edited only the reminder.
    const reminder = page.locator('#purchase-default');
    const review = page.waitForResponse('**/api/asap/staff/session');
    await page.route('**/api/asap/staff/session', async route => {
      const response = await route.fetch();
      await reminder.check();
      await route.fulfill({ response });
    }, { times: 1 });
    await page.locator('[data-view="queue"]').click();
    assert.equal((await (await review).json()).staff.version, optedOut.version);
    const dialog = page.locator('#confirmation-dialog[open]');
    await dialog.getByRole('button', { name: 'Keep editing', exact: true }).click();
    assert.equal(await automatic.isChecked(), true);
    assert.equal(await reminder.isChecked(), true);
    assert.equal(report.posts.length, beforeOptOut + 1);
    const attempted = page.waitForResponse('**/api/asap/staff/profile');
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    const rejected = await attempted;
    assert.equal(rejected.status(), 409);
    assert.equal((await rejected.json()).code, 'stale_version');
    assert.deepEqual(report.posts.at(-1), { ...report.posts[beforeOptOut], automaticAssignmentEmailEnabled: true, purchaseReminderDefault: true });
    await page.locator('#app-status').filter({ hasText: /profile changed/i }).waitFor();
    await checkPreferences(false, false, 'You won’t receive new request or automatic assignment notifications.');
    assert.equal(await reminder.isChecked(), false);
    assert.equal(report.posts.length, beforeOptOut + 2, 'No automatic retry');

    const extension = path.join(__dirname, 'native-zoom-extension');
    const zoomContext = await chromium.launchPersistentContext(path.join(artifacts, 'zoom-profile'), {
      channel: 'chromium', headless: true, viewport: null, extraHTTPHeaders: headers,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--window-size=1280,900']
    });
    const zoomPage = await bind(zoomContext);
    const worker = zoomContext.serviceWorkers()[0] || await zoomContext.waitForEvent('serviceworker');
    const ratio = await zoomPage.evaluate(() => devicePixelRatio);
    const zoom = await worker.evaluate(async appOrigin => {
      const tab = (await chrome.tabs.query({})).find(tab => tab.url.startsWith(appOrigin));
      await chrome.tabs.setZoomSettings(tab.id, { mode: 'automatic', scope: 'per-tab' });
      await chrome.tabs.setZoom(tab.id, 2); return chrome.tabs.getZoom(tab.id);
    }, origin);
    assert.equal(zoom, 2);
    await zoomPage.waitForFunction(previous => Math.abs(devicePixelRatio / previous - 2) < 0.01, ratio);
    await scan(zoomPage, 'native-200-percent');
    const visualGeometry = await zoomPage.evaluate(() => {
      const selectors = ['#profile-form', '#notification-email-label', '#notification-email', '#notification-email-help',
        '#weekly-email-label', '#weekly-email', '#weekly-email-help', '#new-patron-request-email-enabled', '#automatic-assignment-email-enabled',
        '#notification-explanation', '#weekly-enabled', '#weekly-enabled-help', '#purchase-default',
        '#additional-copy-default', '#mine-default', '#profile-form .form-actions'];
      return { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
        bounds: Object.fromEntries(selectors.map(selector => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return [selector, { left: rect.left, right: rect.right, width: rect.width }];
        })) };
    });
    for (const [selector, rect] of Object.entries(visualGeometry.bounds)) {
      assert.ok(rect.left >= 0 && rect.right <= visualGeometry.width, `200% viewport bounds: ${selector}`);
    }
    const visualSession = await zoomContext.newCDPSession(zoomPage);
    const metrics = await visualSession.send('Page.getLayoutMetrics');
    assert.equal(metrics.visualViewport.zoom, 2);
    for (const [name, position] of [['top', 'top'], ['form', 'form'], ['bottom', 'bottom']]) {
      await zoomPage.evaluate(where => {
        const top = where === 'top' ? 0 : where === 'bottom' ? document.documentElement.scrollHeight :
          document.querySelector('#profile-form').getBoundingClientRect().top + scrollY - 20;
        scrollTo(0, top);
      }, position);
      await zoomPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const capture = await visualSession.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await fs.writeFile(path.join(artifacts, `native-200-viewport-${name}.png`), Buffer.from(capture.data, 'base64'));
    }
    await visualSession.detach();
    await fs.writeFile(path.join(artifacts, 'native-200-visual-report.json'), JSON.stringify(visualGeometry, null, 2));
    assert.equal(report.externalRequests, 0); assert.deepEqual(report.pageErrors, []);
  } finally {
    await fs.writeFile(path.join(artifacts, 'browser-results.json'), JSON.stringify(report, null, 2));
    for (const context of contexts) {
      for (const page of context.pages()) await page.unrouteAll({ behavior: 'wait' });
      await context.close();
    }
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
