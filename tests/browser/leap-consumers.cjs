'use strict';
const { rejectNativeDialogs } = require('./confirmation.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const [baseURL, artifacts, staffId, tenantId, email, requestId, unverifiedRequestId, expectedLatePatronId, copyId,
  unverifiedCopyId, scenario] = process.argv.slice(2);

(async () => {
  const browser = await chromium.launch({ headless: true });
  const report = { externalRequests: [], errors: [], states: [] };
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: { 'X-ASAP-Test-Staff-Id': staffId, 'X-ASAP-Test-Tenant-Id': tenantId, 'X-ASAP-Test-Staff-Email': email } });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === new URL(baseURL).origin) return route.continue();
      report.externalRequests.push(route.request().url()); return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', error => report.errors.push(error.message)); rejectNativeDialogs(page, report.errors);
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
    const checkAnchor = async (anchor, href) => {
      await anchor.waitFor();
      assert.equal(await anchor.getAttribute('href'), href);
      assert.equal(await anchor.getAttribute('target'), '_blank');
      assert.equal(await anchor.getAttribute('rel'), 'noopener noreferrer');
    };
    const bib = 'https://leap.example.test/#bib/9001/9001%EF%BB%BF';
    const patron = 'https://leap.example.test/#patron/7001';
    await page.goto(`${baseURL}/staff/?stage=pending_hold&scope=2`);
    const titleRow = page.locator('#request-grid tr').filter({ has: page.locator(`a[data-request-id="${requestId}"]`) });
    const copyRow = page.locator('#additional-copy-grid tr').filter({ has: page.locator(`button[data-copy-id="${copyId}"]`) });
    if (scenario === 'malformed-idn' || scenario === 'ambiguous-ip') {
      await checkAnchor(titleRow.locator('a[href*="#patron/"]'), patron);
      assert.equal(await titleRow.locator('.request-bib-link').count(), 0);
      const configuration = page.waitForResponse(response =>
        response.url().includes(`/staff/research-configuration?requestId=${requestId}`));
      await titleRow.locator('a.grid-open').click();
      assert.equal((await (await configuration).json()).leapBibUrlPattern, null);
      await page.locator('#request-dialog[open] .polaris-edit-tools').waitFor();
      assert.equal(await page.locator(`#request-${requestId}-bib-id`).inputValue(), '9001');
      assert.equal(await page.locator('#request-dialog a[href*="#bib/"], a[href*="xn--abc.test"]').count(), 0);
      await scan(`${scenario}-editor`);
      await page.keyboard.press('Escape');
      await page.locator('[data-view="additional-copies"]').click();
      await copyRow.waitFor();
      assert.match(await copyRow.innerText(), /9001/);
      assert.equal(await copyRow.locator('a').count(), 0);
      await copyRow.locator('button.grid-open').click();
      await page.locator('#request-dialog[open] dd').filter({ hasText: '9001' }).waitFor();
      assert.equal(await page.locator('#request-dialog dd a[href*="#bib/"], a[href*="xn--abc.test"]').count(), 0);
      await scan(`${scenario}-copy`);
      assert.deepEqual(report.externalRequests, []); assert.deepEqual(report.errors, []);
      await fs.writeFile(path.join(artifacts, `${scenario}-results.json`), JSON.stringify(report, null, 2));
      await context.close();
      return;
    }
    assert.equal(scenario, 'valid');
    await checkAnchor(titleRow.locator('a[href*="#bib/"]'), bib);
    await checkAnchor(titleRow.locator('a[href*="#patron/"]'), patron);
    await titleRow.locator('a[href*="#patron/"]').focus();
    assert.equal(await page.locator('#request-dialog').evaluate(node => node.open), false, 'external links have independent keyboard targets');
    await titleRow.locator('a.grid-open').click();
    await page.locator('#request-dialog[open]').waitFor();
    await checkAnchor(page.locator('#request-dialog .polaris-edit-tools a[href*="#bib/"]'), bib);
    const patronName = page.locator('#request-dialog .detail-grid dd').nth(0);
    const barcode = page.locator('#request-dialog .detail-grid dd').nth(1);
    await checkAnchor(patronName.locator('a'), patron);
    await checkAnchor(barcode.locator('a'), patron);
    assert.equal(await page.locator('#request-dialog .polaris-edit-tools a[href*="#patron/"]').count(), 0,
      'The lower research row does not duplicate patron navigation.');
    assert.equal(await patronName.locator('.grid-new-suggestion').count(), 1,
      'The adjacent New suggestion action appears once beside the patron name.');
    await patronName.locator('a').focus();
    assert.equal(await patronName.locator('a').evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await patronName.locator('.grid-new-suggestion').evaluate(node => node === document.activeElement),
      true, 'Keyboard navigation reaches the adjacent New suggestion action.');
    await barcode.locator('a').focus();
    assert.equal(await barcode.locator('a').evaluate(node => node === document.activeElement), true);
    await scan('title-detail'); await page.keyboard.press('Escape');
    await page.locator('[data-status="suggestion"]').click();
    const unverifiedRow = page.locator('#request-grid tr').filter({ has: page.locator(`a[data-request-id="${unverifiedRequestId}"]`) });
    await unverifiedRow.waitFor(); assert.equal(await unverifiedRow.locator('a[href*="#patron/"]').count(), 0);
    assert.equal(await unverifiedRow.locator('.request-bib-link').count(), 0, 'A positive BIB alone is not trusted.');
    const lateResearchResponse = page.waitForResponse(response => response.url().includes('/api/asap/staff/research-configuration') &&
      response.url().includes(`requestId=${unverifiedRequestId}`) && response.request().method() === 'GET');
    await unverifiedRow.locator('a.grid-open').click();
    await page.locator('#request-dialog[open]').waitFor();
    const lateResearch = await (await lateResearchResponse).json();
    assert.equal(lateResearch.patronId, Number(expectedLatePatronId),
      'The SQL-backed missing-snapshot fixture resolves through the authorized deterministic provider.');
    const latePatron = `https://leap.example.test/#patron/${expectedLatePatronId}`;
    const lateName = page.locator('#request-dialog .detail-grid dd').nth(0);
    const lateBarcode = page.locator('#request-dialog .detail-grid dd').nth(1);
    await checkAnchor(lateName.locator('a'), latePatron);
    await checkAnchor(lateBarcode.locator('a'), latePatron);
    assert.equal(await page.locator('#request-dialog .polaris-edit-tools a[href*="#bib/"]').count(), 0);
    assert.equal(await page.locator('#request-dialog .polaris-edit-tools a[href*="#patron/"]').count(), 0,
      'Accepted late configuration adds patron navigation beside its details only.');
    assert.equal(await lateName.locator('.grid-new-suggestion').count(), 1);
    await scan('late-patron-details');
    await page.setViewportSize({ width: 390, height: 844 }); await scan('late-patron-mobile');
    await page.keyboard.press('Escape'); await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('[data-view="additional-copies"]').click();
    await checkAnchor(copyRow.locator('a[href*="#bib/"]'), bib);
    const unverifiedCopy = page.locator('#additional-copy-grid tr').filter({ has: page.locator(`button[data-copy-id="${unverifiedCopyId}"]`) });
    assert.match(await unverifiedCopy.innerText(), /9002/);
    assert.equal(await unverifiedCopy.locator('a').count(), 0);
    await unverifiedCopy.locator('button.grid-open').click();
    await page.locator('#request-dialog[open] dd').filter({ hasText: '9002' }).waitFor();
    assert.equal(await page.locator('#request-dialog dd a[href*="#bib/"]').count(), 0);
    await page.keyboard.press('Escape');
    assert.equal(await copyRow.locator('a[href*="#patron/"]').count(), 0, 'copy tasks have no patron identity');
    await copyRow.locator('button.grid-open').click();
    await checkAnchor(page.locator('#request-dialog dd a[href*="#bib/"]'), bib);
    await page.setViewportSize({ width: 390, height: 844 }); await scan('copy-mobile');
    await page.keyboard.press('Escape'); await page.locator('[data-view="queue"]').click();
    await page.locator('#new-suggestion').click();
    const dialog = page.locator('#staff-suggestion-dialog');
    const servicing = dialog.locator('select[aria-label="Servicing library"]');
    await servicing.selectOption('2');
    await dialog.locator('input[type="search"]').fill('20000000000001');
    const verified = page.waitForResponse(response => response.url().endsWith('/patron-lookup') && response.request().method() === 'POST');
    await dialog.locator('button[type="submit"]').click();
    const lookup = await (await verified).json();
    const nativeId = lookup.patron.research.patronId;
    await checkAnchor(dialog.locator('#staff-patron-card-title a'), `https://leap.example.test/#patron/${nativeId}`);
    await dialog.locator('#staff-patron-card-title').scrollIntoViewIfNeeded();
    await scan('selected-patron'); await page.keyboard.press('Escape');

    // Defensive rendering against unusable research metadata is a separate
    // controlled response probe. Positive surfaces above used real SQL/API data.
    await page.route('**/api/asap/staff/additional-copies?*', async route => {
      const response = await route.fetch(); const data = await response.json();
      for (const row of data.items) row.research = { leapBibUrlPattern: 'javascript:alert({{bibid}})' };
      await route.fulfill({ response, json: data });
    });
    await page.locator('[data-view="additional-copies"]').click();
    await page.locator('#refresh-additional-copies').click();
    await page.locator('#refresh-additional-copies:not([disabled])').waitFor();
    assert.equal(await page.locator('#additional-copy-grid a').count(), 0, 'malformed destinations stay plain text');
    assert.deepEqual(report.externalRequests, []); assert.deepEqual(report.errors, []);
    await fs.writeFile(path.join(artifacts, 'browser-results.json'), JSON.stringify(report, null, 2));
    await context.close();
  } finally { await browser.close(); }
  console.log('LEAP queue/detail/copy/selected-patron consumers passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
