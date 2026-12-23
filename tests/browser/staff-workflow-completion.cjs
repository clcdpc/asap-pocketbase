'use strict';
const { readTitlePage } = require('../acceptance/helpers/staff-queue.cjs');
const { decideConfirmation, rejectNativeDialogs } = require('./confirmation.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const verifyMixedFieldLayout = require('./form-layout.cjs');
const verifyStaffNativeZoom = require('./staff-native-zoom.cjs');
const verifyRequestTable = require('./staff-request-table.cjs');
const statusTransitions = require('./staff-status-transitions.cjs');
const [baseURL, artifacts, staffId, tenantId, email, sourceId, library, barcode, pickup, title] = process.argv.slice(2);

(async () => {
  const browser = await chromium.launch({ headless: true });
  const report = { externalRequests: [], errors: [], lookups: [], states: [] };
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: { 'X-ASAP-Test-Staff-Id': staffId, 'X-ASAP-Test-Tenant-Id': tenantId, 'X-ASAP-Test-Staff-Email': email } });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === new URL(baseURL).origin) return route.continue();
      report.externalRequests.push(route.request().url()); return route.abort();
    });
    const page = await context.newPage();
    await statusTransitions.instrument(page);
    page.on('pageerror', error => report.errors.push(error.message)); rejectNativeDialogs(page, report.errors);
    page.on('request', request => {
      if (request.url().endsWith('/patron-lookup') && request.method() === 'POST') report.lookups.push(request.postDataJSON());
    });
    const axe = await fs.readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
    const scan = async state => {
      await page.evaluate(axe);
      const result = await page.evaluate(async () => ({
        violations: (await axe.run()).violations.filter(item => ['serious', 'critical'].includes(item.impact)),
        overflow: document.documentElement.scrollWidth > innerWidth,
        images: [...document.images].filter(node => node.getClientRects().length).every(node => node.complete && node.naturalWidth > 0)
      }));
      assert.deepEqual(result.violations, []); assert.equal(result.overflow, false); assert.equal(result.images, true);
      report.states.push({ state, ...result });
      await page.screenshot({ path: path.join(artifacts, `${state}.png`), fullPage: true });
    };
    const dialog = page.locator('#staff-suggestion-dialog');
    const quick = () => page.getByRole('button', { name: `New suggestion for patron ${barcode} from request ${sourceId}`, exact: true });
    const verifyFresh = async () => {
      await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).waitFor();
      assert.doesNotMatch(await page.locator('#app-status').textContent(), /Refreshing current Polaris/);
      const card = dialog.locator('.staff-patron-card');
      const text = await card.textContent();
      assert.match(text, /Fresh Browser Patron/); assert.match(text, /fresh-browser@example.org/);
      assert.match(text, /Fresh registered branch/); assert.match(text, /Recorded home library/);
      assert.match(text, /Browser servicing library/); assert.doesNotMatch(text, /Old Snapshot|old-snapshot@example.org|Historical ASAP pickup/);
      assert.equal(await dialog.getByLabel(/^Title/).inputValue(), '');
      assert.equal(await dialog.getByLabel(/^Author/).inputValue(), '');
      assert.equal(await dialog.getByLabel(/Identifier number/i).inputValue(), '');
      assert.equal(await dialog.getByLabel('Preferred pickup location', { exact: true }).inputValue(), '');
      const describedBy = await dialog.getByLabel('Preferred pickup location', { exact: true }).getAttribute('aria-describedby');
      assert.match(describedBy, /staff-suggestion-pickup-warning/);
      assert.match(describedBy, /staff-suggestion-pickup-refreshed/);
      assert.equal(await dialog.getByLabel('Preferred pickup location', { exact: true }).getAttribute('aria-required'), 'true');
      assert.match(await dialog.locator('#staff-suggestion-pickup-warning').textContent(), /missing or ineligible/i);
      assert.equal(await dialog.locator('#staff-suggestion-pickup-warning').isVisible(), true);
      assert.ok(await dialog.locator('#staff-suggestion-pickup-refreshed time').getAttribute('datetime'));
      assert.match(await dialog.locator('#staff-suggestion-pickup-help').textContent(), /Unfilled requests use the live preference when each hold is placed/i);
    };
    await page.goto(`${baseURL}/staff/?stage=queue&scope=${library}&status=suggestion`);
    // The fixture's session read shares this fresh context's cookies with asynchronous page startup.
    await page.locator('#request-grid[aria-busy="false"] tbody:not([inert]) .request-title-link').first().waitFor();
    report.statusTransitions = await statusTransitions.verify({ page, context, baseURL, library, scan });
    report.listActions = await verifyRequestTable({ page, context, baseURL, library, scan });
    await page.locator('#request-search').fill(barcode);
    await page.locator('#request-grid tbody:not([inert]) .grid-new-suggestion').waitFor({ state: 'visible' });
    await quick().waitFor(); await quick().focus(); await page.keyboard.press('Enter');
    await verifyFresh();
    assert.equal(await dialog.getByLabel(/^Title/).evaluate(node => node === document.activeElement), true);
    assert.equal(report.lookups.length, 1);
    assert.equal(report.lookups[0].barcode, barcode); assert.equal(report.lookups[0].libraryOrgId, Number(library));
    assert.equal(report.lookups[0].query, null, 'quick create uses explicit identity rather than name fallback');
    report.mixedFields = await verifyMixedFieldLayout(page, '#staff-suggestion-body');
    const aligned = await dialog.evaluate(root => {
      const date = root.querySelector('input[type="date"]'), pickup = root.querySelector('[aria-label="Preferred pickup location"]');
      return { date: date.getBoundingClientRect().toJSON(), pickup: pickup.getBoundingClientRect().toJSON() };
    });
    assert.ok(Math.abs(aligned.date.top - aligned.pickup.top) <= 1, 'Exact publication date and pickup start at the same height.');
    await dialog.getByRole('button', { name: 'Search Polaris catalog', exact: true }).click();
    assert.equal(await page.locator('#polaris-query').inputValue(), '');
    await page.keyboard.press('Escape');
    assert.equal(await dialog.getByRole('button', { name: 'Search Polaris catalog', exact: true }).evaluate(node => document.activeElement === node), true);
    await scan('quick-create-desktop');
    await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
    await scan('quick-create-zoom-200');
    await page.evaluate(() => { document.documentElement.style.zoom = ''; });
    await page.setViewportSize({ width: 390, height: 844 }); await scan('quick-create-mobile');
    await verifyMixedFieldLayout(page, '#staff-suggestion-body');
    await page.keyboard.press('Escape');
    assert.equal(await quick().evaluate(node => node === document.activeElement), true);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('link', { name: `Open request ${sourceId}:`, exact: false }).click();
    await page.locator('#request-dialog[open]').waitFor();
    const detail = page.locator('#request-dialog');
    await verifyMixedFieldLayout(page, '#request-dialog .request-details-panel');
    await detail.getByRole('tab', { name: 'Activity', exact: true }).click();
    assert.equal(await detail.locator('.request-activity li').count(), 80);
    await detail.locator('.request-middle').evaluate(node => { node.scrollTop = node.scrollHeight; });
    const footer = await detail.locator('.request-save-footer').boundingBox();
    assert.ok(footer.y + footer.height <= 900);
    await scan('detail-long-activity');
    await detail.getByRole('tab', { name: 'Details', exact: true }).click();
    assert.match(await page.locator('#request-dialog').textContent(), /Recorded ASAP pickup/);
    assert.match(await page.locator('#request-dialog').textContent(), /Historical ASAP pickup/);
    assert.match(await page.locator('#request-dialog').textContent(), /live Polaris pickup preference/);
    await page.locator('#request-dialog').getByRole('button', { name: `New suggestion for patron ${barcode} from request ${sourceId}`, exact: true }).click();
    await verifyFresh(); assert.equal(report.lookups.length, 2);
    await page.keyboard.press('Escape');
    assert.equal(await quick().evaluate(node => node === document.activeElement), true);

    await page.locator('#library-scope').selectOption('all');
    await page.locator('#refresh-queue:not([disabled])').waitFor();
    await quick().click();
    const scope = dialog.getByRole('combobox', { name: 'Servicing library', exact: true });
    assert.equal(await scope.inputValue(), '');
    assert.equal(await dialog.getByRole('searchbox').inputValue(), barcode);
    assert.equal(report.lookups.length, 2, 'All scope cannot silently select a servicing library');
    await scan('quick-create-all-scope');
    await scope.selectOption(library); await verifyFresh();
    assert.equal(report.lookups.length, 3);
    await dialog.getByLabel('Material format', { exact: true }).selectOption('book');
    await dialog.getByLabel(/^Title/).fill(title);
    await dialog.getByLabel(/^Author/).fill('Current staff author');
    await dialog.getByLabel(/Identifier number/i).fill('BROWSER-MATCH');
    await dialog.getByLabel(/Publication Timing/i).selectOption({ index: 1 });
    await dialog.getByLabel('Preferred pickup location', { exact: true }).selectOption(pickup);
    const catalog = dialog.getByRole('button', { name: 'Search Polaris catalog', exact: true });
    await catalog.click();
    assert.equal(await page.locator('#polaris-mode').inputValue(), 'title');
    assert.equal(await page.locator('#polaris-query').inputValue(), title);
    assert.equal(await page.locator('#polaris-author').inputValue(), '');
    await page.locator('#polaris-query').fill('Temporary query'); await page.keyboard.press('Escape');
    assert.equal(await dialog.getByLabel(/^Title/).inputValue(), title);
    assert.equal(await dialog.getByLabel(/^Author/).inputValue(), 'Current staff author');
    assert.equal(await dialog.getByLabel(/Identifier number/i).inputValue(), 'BROWSER-MATCH');
    await catalog.click(); assert.equal(await page.locator('#polaris-query').inputValue(), title); await page.keyboard.press('Escape');
    assert.equal(await dialog.getByLabel('Email patron confirmation (optional)', { exact: true }).isChecked(), false);
    const queueBefore = await readTitlePage(context.request, baseURL, { scope: library });
    assert.equal(queueBefore.status(), 200);
    const priorSuggestions = (await queueBefore.json()).total;
    const accepted = page.waitForResponse(response => response.url().endsWith('/staff/suggestions') && response.request().method() === 'POST');
    const detailLoaded = page.waitForResponse(response => /\/staff\/title-requests\/\d+$/.test(new URL(response.url()).pathname) && response.request().method() === 'GET')
      .then(response => ({ response }), error => ({ error }));
    await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).click();
    const response = await accepted; assert.equal(response.status(), 201, await response.text());
    const created = await response.json(); assert.equal(typeof created.id, 'string');
    assert.equal(created.notificationStatus, 'not_requested');
    const detailResult = await detailLoaded;
    assert.ok(detailResult.response, String(detailResult.error));
    const acceptedDetail = await detailResult.response.json();
    assert.equal(acceptedDetail.id, created.id);
    await page.locator('#request-dialog[open]').waitFor();
    assert.equal(await detail.getByRole('tab', { name: 'Details', exact: true }).getAttribute('aria-selected'), 'true');
    assert.equal(await detail.locator('.request-save-state').textContent(), 'All changes saved',
      JSON.stringify({ acceptedDetail, preview: await detail.locator('.pending-audit-preview').textContent() }));
    assert.equal(await detail.locator('.patron-context').getByText('Format', { exact: true }).count(), 0);
    await scan('created-detail');
    assert.ok((await page.locator('#request-dialog').textContent()).includes(acceptedDetail.title));
    await page.keyboard.press('Escape');
    await page.locator('#library-scope').selectOption(library);
    await page.locator('#refresh-queue:not([disabled])').waitFor();
    assert.equal(await page.locator('#library-scope').inputValue(), library);
    assert.equal(await page.locator('#status-tabs [aria-selected="true"]').getAttribute('data-status'), 'suggestion');
    const claims = page.locator('#claim-filter');
    await claims.selectOption('all');
    await page.getByRole('button', { name: `Requests (${priorSuggestions + 1})`, exact: true }).waitFor();
    const row = page.locator('#request-grid tr').filter({ has: page.getByRole('link', { name: `Open request ${created.id}:`, exact: false }) });
    await row.waitFor(); assert.match(await row.textContent(), /Browser claimant/); assert.match(await row.textContent(), /Another patron requested this/);
    await claims.selectOption('mine_unclaimed');
    await row.waitFor({ state: 'hidden' });
    await page.getByRole('link', { name: `Open request ${sourceId}:`, exact: false }).waitFor();
    await claims.selectOption('all');
    await row.waitFor();
    await scan('created-queue');
    await page.locator('#request-dialog[open]').waitFor({ state: 'hidden' });
    // These quick-create checks require code 1, before the late-denial scenario changes policy.
    report.nativeZoom = await verifyStaffNativeZoom({ baseURL, artifacts, sourceId, library, barcode,
      headers: { 'X-ASAP-Test-Staff-Id': staffId, 'X-ASAP-Test-Tenant-Id': tenantId, 'X-ASAP-Test-Staff-Email': email } });
    const zoomStates = ['table', 'closed-actions', 'detail', 'confirmation', 'new-suggestion', 'workflow-picker',
      'material-formats', 'format-rules-collapsed', 'format-rules-expanded', 'patron-placeholder', 'email-template-preview', 'email-template-picker'];
    assert.deepEqual(report.nativeZoom.map(state => [state.physicalWidth, state.name]),
      [1280, 1440].flatMap(width => zoomStates.map(name => [width, name])),
      'Every required state must be checked at each native-zoom viewport');
    for (const query of [`${barcode}-ineligible`, 'Excluded Patron']) {
      await page.getByRole('button', { name: 'New suggestion', exact: true }).click();
      await dialog.getByRole('searchbox').fill(query);
      await dialog.getByRole('button', { name: 'Look up patron', exact: true }).click();
      const status = dialog.locator('#staff-suggestion-status');
      await page.waitForFunction(() => document.querySelector('#staff-suggestion-status').textContent.includes('Polaris patron code'));
      assert.match(await status.textContent(), /selected servicing library.*Staff cannot override/);
      assert.equal(await status.getAttribute('role'), 'status');
      assert.equal(await status.getAttribute('aria-live'), 'polite');
      assert.equal(await dialog.getByRole('searchbox').inputValue(), query);
      assert.equal(await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).count(), 0);
      await scan(query === 'Excluded Patron' ? 'code-rejection-name-desktop' : 'code-rejection-barcode-desktop');
      await page.setViewportSize({ width: 390, height: 844 });
      await scan(query === 'Excluded Patron' ? 'code-rejection-name-mobile' : 'code-rejection-barcode-mobile');
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('button', { name: 'New suggestion', exact: true }).evaluate(node => node === document.activeElement), true);
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await page.getByRole('button', { name: 'New suggestion', exact: true }).click();
    await dialog.getByRole('searchbox').fill(`${barcode}-late-denied`);
    await dialog.getByRole('button', { name: 'Look up patron', exact: true }).click();
    const titleInput = dialog.getByLabel(/^Title/), notesInput = dialog.getByLabel('Staff notes', { exact: true });
    await titleInput.fill('Retained submission title');
    await dialog.getByLabel(/^Author/).fill('Retained author');
    await dialog.getByLabel(/Publication Timing/i).selectOption({ index: 1 });
    await notesInput.fill('Retained staff notes');
    await dialog.getByLabel('Email patron confirmation (optional)', { exact: true }).check();
    const deniedSubmission = page.waitForResponse(response => response.url().endsWith('/staff/suggestions') && response.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).click();
    const denied = await deniedSubmission;
    assert.equal(denied.status(), 403, await denied.text());
    assert.equal((await denied.json()).code, 'patron_ineligible');
    await page.waitForFunction(() => document.querySelector('#staff-suggestion-status').textContent.includes('Staff cannot override'));
    assert.equal(await titleInput.inputValue(), 'Retained submission title');
    assert.equal(await notesInput.inputValue(), 'Retained staff notes');
    assert.equal(await titleInput.evaluate(node => node.readOnly && !node.closest('[inert]')), true);
    assert.equal(await notesInput.evaluate(node => node.readOnly && !node.closest('[inert]')), true);
    assert.equal(await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).isDisabled(), true);
    const changePatron = dialog.getByRole('button', { name: 'Change patron', exact: true });
    assert.equal(await changePatron.evaluate(node => node === document.activeElement), true);
    assert.match(await dialog.ariaSnapshot(), /Retained submission title/);
    assert.match(await dialog.ariaSnapshot(), /Retained staff notes/);
    await titleInput.focus(); await page.keyboard.press('Control+A');
    assert.equal(await titleInput.evaluate(node => node.selectionStart === 0 && node.selectionEnd === node.value.length), true);
    await scan('code-rejection-retained-draft-desktop');
    await page.setViewportSize({ width: 390, height: 844 }); await scan('code-rejection-retained-draft-mobile');
    await decideConfirmation(page, () => changePatron.click(), confirmation => confirmation.accept());
    await dialog.getByRole('searchbox').fill(`${barcode}-ineligible`);
    await dialog.getByRole('button', { name: 'Look up patron', exact: true }).click();
    await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Create suggestion', exact: true }).isDisabled(), false);
    assert.equal(await dialog.getByLabel(/^Title/).evaluate(node => node.readOnly), false);
    await page.keyboard.press('Escape');
    assert.deepEqual(report.externalRequests, []); assert.deepEqual(report.errors, []);
    await context.close();
    await fs.writeFile(path.join(artifacts, 'browser-results.json'), JSON.stringify(report, null, 2));
  } finally { await browser.close(); }
  console.log('Staff queue/detail quick create, fresh context, explicit All scope and queue outcome passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
