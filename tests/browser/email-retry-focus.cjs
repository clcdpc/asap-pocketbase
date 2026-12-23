'use strict';
const { isReadRequest } = require('../acceptance/helpers/staff-queue.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { rejectNativeDialogs } = require('./confirmation.cjs');

async function main() {
  const [origin, artifacts, scope, targetIds, staffId, tenantId, email] = process.argv.slice(2);
  const ids = targetIds?.split(',');
  const movements = ['other-closed', 'other-open', 'stay', 'filter', 'page'];
  assert.ok(email && ids?.length === movements.length && ids.every(id => /^[1-9]\d*$/.test(id)),
    'Usage: email-retry-focus.cjs origin artifacts scope id,id,id,id,id staff tenant email');
  assert.equal(new URL(origin).origin, origin);
  await fs.mkdir(artifacts, { recursive: true });
  const browser = await chromium.launch({ headless: true, ...(process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: {
    'X-ASAP-Test-Staff-Id': staffId, 'X-ASAP-Test-Tenant-Id': tenantId, 'X-ASAP-Test-Staff-Email': email
  } });
  const report = { externalRequests: 0, pageErrors: [], writes: [], scenarios: [], violations: [] };
  const releases = new Set();
  const axeSource = await fs.readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  const list = response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/asap/staff/email-operations' ||
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/asap/staff/email-operations/search';
  try {
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      report.externalRequests++; return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(20000);
    page.on('pageerror', error => report.pageErrors.push(error.message)); rejectNativeDialogs(page, report.pageErrors);
    page.on('request', request => {
      if (!isReadRequest(request, origin)) report.writes.push({ path: new URL(request.url()).pathname, method: request.method() });
    });
    const settled = async () => {
      await page.locator('#email-operations-table:not([aria-busy])').waitFor();
      await page.locator('#refresh-operations:not([disabled])').waitFor();
    };
    const visibleFocus = locator => locator.evaluate(node => node === document.activeElement &&
      node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none' &&
      parseFloat(getComputedStyle(node).outlineWidth) > 0);
    async function beforeActivation(url, id, change, fromSettings = false) {
      const held = Promise.withResolvers(), release = Promise.withResolvers();
      releases.add(release.resolve);
      // Keep this handler registered until fulfillment, including during list route changes.
      const queue = '**/api/asap/staff/workflow/queues*';
      await page.route(queue, async route => {
        const response = await route.fetch();
        held.resolve(response.status());
        if (await release.promise) await route.fulfill({ response });
      });
      const open = page.locator('#settings-email-test [data-email-test="operations"]:enabled');
      if (fromSettings) {
        await page.goto(url);
        await open.waitFor();
      }
      const initial = page.waitForResponse(response => list(response) && new URL(response.url()).searchParams.get('scope') === scope);
      if (fromSettings) await open.press('Enter');
      else await page.goto(url);
      assert.equal(await held.promise, 200);
      const data = await (await initial).json(), listed = data.items.find(item => item.id === id);
      assert.ok(listed.canRetry && listed.version);
      assert.equal(listed.organizationId, Number(scope));
      const retry = page.locator(`[data-email-retry-id="${id}"]:enabled`);
      await retry.waitFor();
      assert.ok(await page.locator('#refresh-operations').isDisabled());
      const reference = page.locator(`[data-email-reference="${id}"]`);
      await reference.focus();
      await page.keyboard.press('Tab');
      assert.ok(await visibleFocus(retry));
      const original = await retry.elementHandle();
      const search = page.locator('#email-search'), scopeControl = page.locator('#email-view-scope');
      let expected = retry;
      if (change === 'away') {
        await search.focus(); expected = search;
      } else if (change === 'reference') {
        await page.keyboard.press('Shift+Tab'); expected = reference;
      } else if (change === 'search' || change === 'scope') {
        const read = page.waitForResponse(list);
        expected = change === 'search' ? search : scopeControl;
        await expected.focus();
        if (change === 'search') await search.fill(id);
        else await scopeControl.selectOption('system');
        await read;
      } else if (change !== 'same') {
        // Re-read the same query with one authoritative result while the queue is pending.
        const other = data.items.find(item => item.canRetry && item.id !== id);
        const row = change === 'replaced' ? other : change === 'version'
          ? { ...listed, version: '//////////8=' } : { ...listed, canRetry: false };
        await page.route('**/api/asap/staff/email-operations?*', route =>
          route.fulfill({ json: { ...data, count: 1, items: [row] } }), { times: 1 });
        const read = page.waitForResponse(list);
        await page.locator('#email-filters').evaluate(form => form.requestSubmit());
        await read;
        expected = page.locator('#email-operations-table');
      }
      await page.locator('#email-operations-table:not([aria-busy])').waitFor();
      if (fromSettings) assert.ok(await visibleFocus(expected));
      const query = page.url();
      assert.equal(report.writes.length, 0);
      release.resolve(true); releases.delete(release.resolve);
      await settled();
      await page.unroute(queue);
      const replaced = !await original.evaluate(node => node.isConnected);
      await original.dispose();
      if (change === 'same' || change === 'version') assert.ok(await retry.isEnabled());
      if (change === 'replaced') assert.ok(await page.locator('#email-operations-table tbody button').isEnabled());
      if (change === 'revoked') assert.ok(await page.locator(`[data-email-reference="${id}"]`).isVisible());
      if (change === 'replaced' || change === 'revoked') assert.equal(await retry.count(), 0);
      if (fromSettings) assert.equal(page.url(), query);
      assert.equal(report.writes.length, 0);
      assert.ok(await visibleFocus(expected), `${fromSettings ? 'Settings' : 'Direct'} ${change}: focus landed on ${await page.evaluate(() =>
        document.activeElement.id || document.activeElement.tagName)} after queue completion (button replaced: ${replaced})`);
      return listed;
    }
    for (const [index, movement] of movements.entries()) {
      const id = ids[index], url = new URL('/staff/', origin);
      for (const [key, value] of Object.entries({ stage: 'operations', opSection: 'email', emailScope: scope,
        emailStatus: 'failed', emailTestScope: '1' })) url.searchParams.set(key, value);
      let listed;
      if (index === 0) {
        const settings = `${origin}/staff/?stage=settings&settingsScope=${scope}#settings-smtp`;
        const settingsVersions = [];
        for (const change of ['same', 'reference', 'away']) {
          settingsVersions.push((await beforeActivation(settings, id, change, true)).version);
        }
        for (const change of ['away', 'search', 'scope', 'version', 'replaced', 'revoked', 'same']) {
          listed = await beforeActivation(url.toString(), id, change);
        }
        assert.ok(settingsVersions.every(version => version === listed.version), 'Both routes retained the original SQL version');
      } else {
        const initial = page.waitForResponse(list);
        await page.goto(url.toString(), { waitUntil: 'networkidle' }); await settled();
        listed = (await (await initial).json()).items.find(item => item.id === id);
      }
      const row = page.locator('#email-operations-table tbody tr').filter({ has: page.getByText(id, { exact: true }) });
      const retry = row.getByRole('button', { name: 'Retry', exact: true });
      assert.equal(await retry.count(), 1, `${movement}: the real SQL row has certified retry permission`);
      let release, began;
      const gate = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { began = resolve; });
      releases.add(release);
      const pattern = `**/api/asap/staff/email-operations/${id}/retry`;
      let version, acknowledged;
      await page.route(pattern, async route => {
        assert.equal(route.request().method(), 'POST');
        version = route.request().postDataJSON().version;
        const response = await route.fetch();
        assert.equal(response.status(), 202, await response.text());
        acknowledged = await response.json();
        assert.equal(acknowledged.code, 'queued'); assert.equal(acknowledged.data.id, id);
        began(); await gate;
        try { await route.fulfill({ response }); } catch { /* Test teardown may close a failed scenario. */ }
      });
      if (index !== 0) await retry.focus();
      await page.keyboard.press('Enter');
      await Promise.race([started, new Promise((_, reject) => {
        const timeout = setTimeout(() => reject(new Error(`${movement}: actual retry never reached the persisted boundary`)), 10000);
        started.finally(() => clearTimeout(timeout));
      })]);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'email-operations-table', `${movement}: pending retry keeps useful focus`);
      assert.equal(version, listed.version);
      assert.equal(report.writes.length, index + 1);
      assert.deepEqual(report.writes[index], { method: 'POST', path: `/api/asap/staff/email-operations/${id}/retry` });
      assert.equal(await page.locator('#run-workflow-now').isDisabled(), true, 'the existing command guard stays active');
      let expectedFocus = 'email-operations-table';
      if (movement === 'filter') {
        const read = page.waitForResponse(list);
        await page.locator('#email-search').focus(); await page.locator('#email-search').fill('business_event');
        await read; await settled(); expectedFocus = 'email-search';
      }
      if (movement === 'page') {
        const read = page.waitForResponse(response => list(response) && new URL(response.url()).searchParams.get('page') === '2');
        await page.locator('#email-next').focus(); await page.locator('#email-next').press('Enter');
        await read; await page.locator('#email-page').filter({ hasText: 'Page 2' }).waitFor(); expectedFocus = 'email-next';
        assert.equal(await page.evaluate(() => document.activeElement?.id), expectedFocus);
      }
      await page.evaluate(axeSource);
      const violations = await page.evaluate(async () => (await axe.run()).violations.filter(item => ['serious', 'critical'].includes(item.impact)));
      report.violations.push(...violations); assert.deepEqual(violations, []);
      await page.screenshot({ path: path.join(artifacts, `${movement}-pending.png`), fullPage: true });
      const other = movement.startsWith('other-') ? ids[index + 1] : null;
      const reloadPattern = '**/api/asap/staff/email-operations?*';
      const reload = Promise.withResolvers();
      if (other) {
        const link = page.locator(`[data-email-reference="${other}"]`);
        await link.focus(); await link.press('Enter');
        await page.locator('#email-detail[open]').getByText('Email details loaded.').waitFor();
        assert.equal(await page.evaluate(() => document.activeElement.id), 'email-detail-close');
        if (movement === 'other-closed') {
          await page.keyboard.press('Escape');
          assert.ok(await link.evaluate(node => node === document.activeElement));
        }
        releases.add(reload.resolve);
        await page.route(reloadPattern, async route => { await reload.promise; await route.continue(); });
      }
      let loading, focusAfter;
      const refreshed = page.waitForResponse(list);
      release(); releases.delete(release);
      if (other) {
        await page.locator('#email-operations-table[aria-busy="true"]').waitFor();
        loading = await page.evaluate(() => ({
          focus: document.activeElement.id || document.activeElement.tagName,
          dialog: document.querySelector('#email-detail').open,
          cleared: document.querySelector('#email-detail-content').textContent === ''
        }));
        reload.resolve(); releases.delete(reload.resolve);
      }
      await refreshed; await settled();
      if (other) {
        await page.unroute(reloadPattern);
        assert.equal(await page.locator(`[data-email-reference="${other}"]`).count(), 1);
        focusAfter = await page.evaluate(() => document.activeElement.dataset.emailReference || null);
      } else {
        await page.waitForFunction(expected => document.activeElement?.id === expected, expectedFocus);
        focusAfter = await page.evaluate(() => document.activeElement?.id);
        assert.equal(focusAfter, expectedFocus, `${movement}: completion respects the user's current focus owner`);
      }
      if (movement === 'page') assert.equal(new URL(page.url()).searchParams.get('emailPage'), '2');
      assert.equal(await page.locator(`[data-email-retry-id="${id}"]`).count(), 0, 'the accepted pending row no longer supplies a retry action');
      await page.screenshot({ path: path.join(artifacts, `${movement}-completed.png`), fullPage: true });
      report.scenarios.push({ movement, id, version, status: acknowledged.code, other, loading,
        focusPending: 'email-operations-table', focusAfter });
      await page.unroute(pattern);
    }
    assert.equal(report.writes.length, ids.length);
    assert.ok(report.writes.every((item, i) => item.method === 'POST' && item.path === `/api/asap/staff/email-operations/${ids[i]}/retry`),
      'Only the explicit fixture retries may mutate the disposable SQL state.');
    assert.equal(report.externalRequests, 0); assert.deepEqual(report.pageErrors, []);
    for (const scenario of report.scenarios.filter(item => item.other)) {
      assert.deepEqual(scenario.loading, { focus: 'email-operations-table', dialog: false, cleared: true }, scenario.movement);
      assert.equal(scenario.focusAfter, scenario.other, scenario.movement);
    }
    console.log('Actual SQL-backed Retry preserves keyboard focus while pending, after completion and after filter/page movement');
  } finally {
    for (const release of releases) release();
    await fs.writeFile(path.join(artifacts, 'browser-results.json'), JSON.stringify(report, null, 2));
    await context.close(); await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
