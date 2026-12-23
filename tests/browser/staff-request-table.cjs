'use strict';
const assert = require('node:assert/strict');
const { titleQueuePath, readTitlePage } = require('../acceptance/helpers/staff-queue.cjs');
const { titleQueuePage } = require('../helpers/staff-controller.cjs');
const { activateRowAction, actionGeometry, actionColumn } = require('../acceptance/helpers/request-actions.cjs');

module.exports = async function verifyRequestTable({ page, context, baseURL, library, scan }) {
  const grid = page.locator('#request-grid'), search = page.locator('#request-search');
  const checkProviderLinks = async () => {
    const requests = await grid.locator('tbody tr').evaluateAll(rows => rows.map(row => ({
      title: row.querySelector('.request-title-link').textContent,
      identifier: row.querySelector('td[data-request-column="identifier"] .request-cell-text').textContent,
      url: [...row.querySelectorAll('.request-provider-links a')].find(a => a.textContent.trim() === 'Library catalog')?.href
    })));
    for (const request of requests) {
      assert.deepEqual([...new URL(request.url).searchParams], [['title', request.title], ['id', request.identifier]]);
    }
  };
  const closeDetail = async () => {
    await page.keyboard.press('Escape');
    await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !new URL(location.href).searchParams.has('request'));
  };
  await page.locator('#library-scope').selectOption(library);
  await page.locator('#refresh-queue:not([disabled])').waitFor();
  await page.locator('#claim-filter').selectOption('all');
  await page.waitForFunction(() => document.querySelectorAll('#request-grid tbody tr').length === 25);
  // Use the fixture's authorized suggestions to exercise exact page-size boundaries.
  const listPath = `**${titleQueuePath}`;
  const fixtures = [];
  for (const page of [1, 2, 3]) {
    const response = await readTitlePage(context.request, baseURL, { scope: library, page });
    assert.equal(response.status(), 200, await response.text());
    fixtures.push(...(await response.json()).items);
  }
  let population = 51;
  const limitedList = async route => {
    const query = route.request().postDataJSON();
    const items = fixtures.slice(0, population)
      .map((item, index) => ({ ...item, workflowTags: [1, 5, 24, 25, 26].filter(limit => index < limit).map(String) }));
    await route.fulfill({ json: titleQueuePage(query, { items }) });
  };
  const summary = text => grid.locator('.gridjs-summary').filter({ hasText: text }).waitFor();
  const pages = grid.locator('.gridjs-pages');
  await page.route(listPath, limitedList);
  try {
    await page.locator('#refresh-queue').click();
    await summary('Showing 1 to 25 of 51 results');
    for (const limit of [26, 25, 24, 5, 1]) {
      await page.locator('#tag-filter').selectOption(String(limit));
      await summary(`Showing 1 to ${Math.min(25, limit)} of ${limit} results`);
      assert.equal(await pages.isVisible(), limit > 25);
      if (limit === 26) {
        await grid.getByRole('button', { name: 'Next', exact: true }).click();
        await summary('Showing 26 to 26 of 26 results');
        await grid.getByRole('button', { name: 'Previous', exact: true }).waitFor();
      } else {
        assert.equal(await grid.getByRole('button', { name: 'Next', exact: true }).count(), 0);
        assert.equal(await pages.locator('.gridjs-currentPage').evaluate(button => {
          button.focus(); return document.activeElement === button;
        }), false);
      }
    }
    await search.fill('no matching fixture title');
    await page.locator('#queue-empty').waitFor();
    assert.equal(await grid.isHidden(), true);
    await search.fill(''); await page.locator('#tag-filter').selectOption('all');
    await summary('Showing 1 to 25 of 51 results');
    await pages.getByText('3', { exact: true }).click();
    await summary('Showing 51 to 51 of 51 results');
    await page.locator('#refresh-queue').click();
    await page.locator('#refresh-queue:enabled').waitFor();
    await summary('Showing 51 to 51 of 51 results');
    population = 25;
    await page.locator('#refresh-queue').click();
    await summary('Showing 1 to 25 of 25 results');
    assert.equal(await pages.isHidden(), true);
  } finally {
    await page.unroute(listPath, limitedList);
  }
  await page.locator('#refresh-queue').click();
  await summary('Showing 1 to 25 of 56 results');
  assert.deepEqual(await grid.locator('th .gridjs-th-content').allTextContents(),
    ['Barcode', 'Bibliographic details', 'Format', 'Submitted', 'Library', 'Claim', 'Identifier', 'Actions']);
  for (const header of await grid.locator('th').all().then(headers => headers.slice(0, 7))) {
    const name = await header.locator('.gridjs-th-content').textContent();
    await header.focus();
    for (const [direction, next, key] of [
      ['ascending', 'descending', 'Enter'], ['descending', 'ascending', 'Enter'], ['none', 'ascending', 'Shift+Enter']
    ]) {
      await header.press(key);
      await page.waitForFunction(({ name, direction }) => [...document.querySelectorAll('#request-grid th')]
        .find(node => node.querySelector('.gridjs-th-content').textContent === name)?.getAttribute('aria-sort') === direction, { name, direction });
      assert.equal(await header.locator('button').getAttribute('aria-label'), `Sort ${name} ${next}`);
      assert.equal(await header.evaluate(node => node === document.activeElement), true);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 120)))));
    }
  }
  assert.equal(await grid.locator('th').last().getAttribute('aria-sort'), null);
  assert.equal(await grid.locator('th').last().locator('button').count(), 0, 'Actions remains unsortable.');
  await grid.locator('th:nth-child(2) button').click();
  await grid.locator('th:nth-child(2)[aria-sort="ascending"]').waitFor();
  await page.waitForFunction(() => document.querySelector('#request-grid .request-title-link')?.textContent === 'Quick-create source');
  await grid.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#request-grid .request-title-link')?.textContent === 'Table browser record 24');
  await checkProviderLinks();
  const offPage = grid.locator('.request-title-link').last();
  const offPageTitle = await offPage.textContent(), offPageId = await offPage.getAttribute('data-request-id');
  await offPage.click();
  await page.locator('#request-dialog-kicker').filter({ hasText: `Request ${offPageId}` }).waitFor();
  await closeDetail();
  await summary('Showing 26 to 50 of 56 results');
  await grid.getByRole('button', { name: 'Previous', exact: true }).click();
  await summary('Showing 1 to 25 of 56 results');
  assert.equal(await grid.locator(`[data-request-id="${offPageId}"]`).count(), 0);
  await page.locator('#recent-work summary').click();
  await page.locator('#recent-request-list button').filter({ hasText: offPageId }).click();
  await page.locator('#request-dialog-kicker').filter({ hasText: `Request ${offPageId}` }).waitFor();
  await closeDetail();
  await summary('Showing 1 to 25 of 56 results');
  await page.locator('#search-asap').click();
  await page.locator('#search-quick-input').fill(offPageTitle);
  await page.locator('#search-suggestions [role="option"]').filter({ hasText: offPageTitle }).click();
  await page.locator('#request-dialog-kicker').filter({ hasText: `Request ${offPageId}` }).waitFor();
  await closeDetail();
  await summary('Showing 1 to 25 of 56 results');
  const direct = await context.newPage();
  try {
    await direct.goto(`${baseURL}/staff/?scope=${library}&request=${offPageId}`);
    await direct.locator('#request-dialog-kicker').filter({ hasText: `Request ${offPageId}` }).waitFor();
  } finally { await direct.close(); }
  await grid.getByRole('button', { name: 'Next', exact: true }).click();
  await summary('Showing 26 to 50 of 56 results');
  const previous = await grid.locator('.request-title-link').first().elementHandle();
  await page.locator('#refresh-queue').click();
  await page.waitForFunction(node => !node.isConnected, previous);
  await previous.dispose();
  await page.waitForFunction(() => !document.querySelector('#refresh-queue').disabled &&
    document.querySelector('#request-grid .request-title-link')?.textContent === 'Table browser record 24');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
  assert.equal(await grid.locator('.gridjs-currentPage').textContent(), '2');
  assert.equal(await grid.locator('th:nth-child(2)').getAttribute('aria-sort'), 'ascending');
  assert.equal(await grid.locator('th:nth-child(2) button').getAttribute('aria-label'), 'Sort Bibliographic details descending');
  assert.match(await grid.locator('.gridjs-summary').textContent(), /26 to 50 of 56/);
  await checkProviderLinks();
  await search.fill('TABLE-BROWSER-00');
  await page.waitForFunction(() => document.querySelectorAll('#request-grid .request-title-link').length === 1);
  await checkProviderLinks();
  const row = grid.locator('tbody tr');
  const id = await row.locator('.request-title-link').getAttribute('data-request-id');
  const before = await (await context.request.get(`${baseURL}/api/asap/staff/title-requests/${id}`)).json();
  let release, started, completed;
  const held = new Promise(done => { release = done; }), pending = new Promise(done => { started = done; });
  const completion = new Promise(done => { completed = done; });
  const lookupRoute = '**/staff/bib-lookup';
  await context.route(lookupRoute, async route => {
    const body = route.request().postDataJSON();
    if (body.mode !== 'title') return route.continue();
    const response = await route.fetch(); started(body); await held;
    try { await route.fulfill({ response }); } catch (error) {
      if (!/closed|canceled|cancelled|invalid interception/i.test(error.message)) throw error;
    } finally { completed(); }
  });
  try {
    await row.getByRole('button', { name: 'Search Polaris for title: Table browser record 00', exact: true }).click();
    assert.equal(await page.locator('#request-dialog').isVisible(), false);
    assert.equal(await page.locator('#polaris-mode').inputValue(), 'title');
    assert.equal(await page.locator('#polaris-query').inputValue(), before.title);
    const lookup = page.locator('#polaris-dialog');
    await lookup.getByRole('button', { name: 'Search Polaris', exact: true }).click();
    assert.equal((await pending).query, before.title);
    await page.keyboard.press('Escape');
    await row.getByRole('button', { name: 'Search Polaris for author: Table browser author 00', exact: true }).click();
    assert.equal(await page.locator('#polaris-mode').inputValue(), 'author');
    assert.equal(await page.locator('#polaris-query').inputValue(), before.author);
    const found = page.waitForResponse(response => response.url().endsWith('/staff/bib-lookup') && response.request().postDataJSON().mode === 'author');
    const exact = page.waitForResponse(response => response.url().endsWith('/staff/bib-lookup') && response.request().postDataJSON().mode === 'bib');
    await lookup.getByRole('button', { name: 'Search Polaris', exact: true }).click();
    const response = await found; assert.equal(response.status(), 200, await response.text());
    assert.equal(response.request().postDataJSON().query, before.author);
    await lookup.getByText('Current Author lookup result retained', { exact: true }).waitFor();
    const detail = await exact;
    assert.deepEqual(detail.request().postDataJSON(), {
      requestId: id, libraryOrgId: Number(library), mode: 'bib', bibId: 394302, includePatronHolds: false
    });
    assert.equal(detail.status(), 200, await detail.text());
    const bib = await detail.json();
    assert.equal(bib.requestId, id);
    assert.equal(bib.libraryOrgId, Number(library));
    assert.equal(bib.bibId, 394302);
    assert.equal(bib.holdingsUnavailable, false);
    assert.deepEqual(bib.holdingsSummary, {
      myLibraryCount: 2, otherLibraryCount: 1, consortiumCount: 3, isHoldable: true, hasHoldableAtMyLibrary: true
    });
    const result = lookup.locator('.polaris-result');
    await result.getByText('Owned by you (2)', { exact: true }).waitFor();
    await result.getByText('Owned by consortium (3)', { exact: true }).waitFor();
    assert.match(await result.innerText(), /BIB: 394302/);
    const enriched = await result.innerText();
    release();
    await completion;
    assert.equal(await result.innerText(), enriched);
    assert.match(await lookup.textContent(), /Current Author lookup result retained/);
    assert.doesNotMatch(await lookup.textContent(), /Stale Title lookup result/);
    assert.equal(await page.locator('#polaris-mode').inputValue(), 'author');
    assert.equal(await lookup.getByRole('button', { name: /^Use BIB \d+ in form/ }).count(), 0,
      'Grid research cannot overwrite an editor draft. Workflow actions use their own confirmation.');
    await page.keyboard.press('Escape');
    await lookup.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#request-dialog').isVisible(), false);
    const after = await (await context.request.get(`${baseURL}/api/asap/staff/title-requests/${id}`)).json();
    assert.deepEqual(after, before, 'Catalog shortcuts must not modify the request or append activity.');
  } finally { release(); await context.unroute(lookupRoute); }
  const more = row.getByRole('button', { name: `More actions for request ${id}`, exact: true });
  const original = await actionGeometry(row);
  assert.ok(original.inline.length >= 1 && original.overflow.length >= 1);
  assert.equal(original.keys.filter(key => key === 'purchase').length, 1, 'Purchase appears once in the row action set.');
  assert.equal(original.inline[0], 'purchase');
  assert.equal(await row.locator('.request-row-actions > .primary-button[data-request-action="purchase"] .fa-shopping-cart').count(), 1);
  await actionColumn(page, 70);
  const expanded = await actionGeometry(row);
  assert.equal(expanded.more, 0);
  assert.deepEqual(expanded.inline, original.keys);
  assert.deepEqual(expanded.overflow, []);
  await actionColumn(page, 12);
  const narrow = await actionGeometry(row);
  assert.equal(narrow.inline[0], 'purchase');
  assert.ok(narrow.overflow.length > 0);
  await more.focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(id => document.querySelector(`#request-row-${id}-actions`).matches(':popover-open') &&
    document.querySelector(`[aria-controls="request-row-${id}-actions"]`).getAttribute('aria-expanded') === 'true', id);
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.requestAction), narrow.overflow[0],
    'Keyboard activation focuses the first overflow action.');
  const bounds = await page.locator(`#request-row-${id}-actions`).boundingBox(), viewport = page.viewportSize();
  assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
  await scan('table-more-keyboard');
  await page.keyboard.press('Escape');
  assert.equal(await more.evaluate(node => node === document.activeElement), true);
  await actionColumn(page);
  await row.locator('td').nth(2).click();
  await page.locator('#request-dialog[open]').waitFor();
  assert.equal(await page.locator('#request-dialog').getByLabel('Title', { exact: true }).inputValue(), before.title);
  assert.equal(await page.locator('#request-dialog .request-more').count(), 0);
  let silentClosePosts = 0;
  const observeSilentClose = request => {
    if (request.method() === 'POST' && request.url().endsWith(`/title-requests/${id}/action`)) silentClosePosts++;
  };
  page.on('request', observeSilentClose);
  await page.locator('#request-dialog').getByRole('button', { name: 'Close silently', exact: true }).press('Enter');
  const silentCloseReview = page.locator('#request-dialog .request-workflow-panel .action-choice');
  await silentCloseReview.waitFor();
  assert.equal(silentClosePosts, 0, 'Opening Close silently review does not dispatch a mutation.');
  await silentCloseReview.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(silentClosePosts, 0, 'Canceling Close silently review remains mutation-free.');
  page.off('request', observeSilentClose);
  assert.equal(await page.locator('#request-dialog').getByRole('button', { name: 'Close silently', exact: true }).evaluate(node => node === document.activeElement), true);
  await closeDetail();
  await row.locator('.request-title-link').focus(); await page.keyboard.press('Enter');
  await page.locator('#request-dialog[open] .edit-form').waitFor();
  await closeDetail();
  const actions = [];
  for (const [index, action, status] of [['00', 'Purchase', 'outstanding_purchase'], ['01', 'Reject', 'closed']]) {
    // Accepted actions follow the request to its new stage. Return through the
    // actual Suggestions tab before choosing the next independent request.
    await page.locator('#status-tabs [data-status="suggestion"]').click();
    await page.locator('#refresh-queue:not([disabled])').waitFor();
    await search.fill(`TABLE-BROWSER-${index}`);
    try {
      await page.waitForFunction(text => document.querySelectorAll('#request-grid .request-title-link').length === 1 &&
        document.querySelector('#request-grid .request-title-link').textContent === text, `Table browser record ${index}`);
    } catch (error) {
      throw new Error(`List action ${action}: ${JSON.stringify(await page.evaluate(() => ({
        url: location.href, search: document.querySelector('#request-search').value,
        summary: document.querySelector('#request-grid .gridjs-summary')?.textContent,
        titles: [...document.querySelectorAll('#request-grid .request-title-link')].map(node => node.textContent)
      })))}`, { cause: error });
    }
    const requestId = await row.locator('.request-title-link').getAttribute('data-request-id');
    await activateRowAction(row, action.toLowerCase());
    const dialog = page.locator('#request-dialog[open]');
    await dialog.locator('.action-choice button[type="submit"]:not([disabled])').waitFor();
    assert.equal(await dialog.getByLabel('Title', { exact: true }).inputValue(), `Table browser record ${index}`);
    const reminder = dialog.getByLabel('Send purchase reminder', { exact: true });
    if (await reminder.count()) await reminder.uncheck();
    const committed = page.waitForResponse(response => response.url().endsWith(`/title-requests/${requestId}/action`));
    await dialog.locator('.action-choice button[type="submit"]').click();
    const response = await committed; assert.equal(response.status(), 200, await response.text());
    const saved = await response.json(); assert.equal(saved.finalStatus, status);
    await page.waitForFunction(() => !document.querySelector('#request-dialog .action-choice'));
    actions.push({ id: requestId, status }); await closeDetail();
  }
  await page.locator('#status-tabs [data-status="suggestion"]').click();
  await page.locator('#refresh-queue:not([disabled])').waitFor();
  await search.fill('TABLE-BROWSER-02');
  await page.waitForFunction(() => document.querySelector('#request-grid .request-title-link')?.textContent === 'Table browser record 02');
  const claimId = await row.locator('.request-title-link').getAttribute('data-request-id');
  let claimPosts = 0;
  const observeClaim = request => {
    if (request.method() === 'POST' && request.url().endsWith(`/title-requests/${claimId}/claim`)) claimPosts++;
  };
  page.on('request', observeClaim);
  await activateRowAction(row, 'claim');
  const claimReview = page.locator('#request-dialog .request-workflow-panel .action-choice');
  await claimReview.waitFor();
  assert.equal(claimPosts, 0, 'Opening the title Claim review does not dispatch a mutation.');
  const claimResponse = page.waitForResponse(response => response.request().method() === 'POST' &&
    response.url().endsWith(`/title-requests/${claimId}/claim`));
  await claimReview.getByRole('button', { name: 'Claim', exact: true }).click();
  assert.equal((await claimResponse).status(), 200);
  assert.equal(claimPosts, 1, 'Explicit title Claim approval dispatches exactly once.');
  page.off('request', observeClaim);
  await page.locator('#request-dialog').getByRole('button', { name: 'Unclaim', exact: true }).waitFor();
  await page.locator('#request-dialog').getByRole('button', { name: 'Unclaim', exact: true }).click();
  await page.locator('#request-dialog').getByRole('button', { name: 'Claim', exact: true }).waitFor();
  await closeDetail();
  await page.locator('#status-tabs [data-status="closed"]').click();
  await search.fill('TABLE-BROWSER-01');
  await page.waitForFunction(() => document.querySelector('#request-grid .request-title-link')?.textContent === 'Table browser record 01');
  assert.deepEqual((await actionGeometry(row)).inline, ['reopen']);
  assert.equal(await row.locator('.request-row-more, [popover]').count(), 0, 'The sole Reopen command is direct');
  const closedId = await row.locator('.request-title-link').getAttribute('data-request-id');
  let reopenPosts = 0;
  const observeReopen = request => {
    if (request.method() === 'POST' && request.url().endsWith(`/title-requests/${closedId}/action`)) reopenPosts++;
  };
  page.on('request', observeReopen);
  await activateRowAction(row, 'reopen', 'Space');
  const reopenReview = page.locator('#request-dialog .request-workflow-panel .action-choice');
  await reopenReview.waitFor();
  assert.equal(reopenPosts, 0, 'Opening Reopen review does not dispatch a mutation.');
  await reopenReview.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(reopenPosts, 0, 'Canceling Reopen review remains mutation-free.');
  page.off('request', observeReopen);
  await page.locator('#request-dialog[open] .edit-form').waitFor(); await closeDetail();
  await page.locator('#status-tabs [data-status="suggestion"]').click();
  await page.locator('#request-grid[aria-busy="false"] .request-title-link').first().waitFor();
  await verifyRecentTitles(page, { library, offPageId, offPageTitle, closedId, closeDetail });
  return actions;
};

async function verifyRecentTitles(page, { library, offPageId, offPageTitle, closedId, closeDetail }) {
  const unavailable = '9223372036854775807';
  const persisted = await page.evaluate(id => {
    const prefix = 'asap.staff.recent.title_request.';
    const key = Object.keys(sessionStorage).find(key => key.startsWith(prefix));
    if (Object.keys(localStorage).some(key => key.startsWith(prefix))) throw new Error('Recent Requests used local storage.');
    const items = JSON.parse(sessionStorage.getItem(key));
    items.push({ type: 'title_request', id });
    sessionStorage.setItem(key, JSON.stringify(items));
    return items;
  }, unavailable);
  assert.ok(persisted.length <= 8);
  assert.deepEqual(persisted, persisted.map(({ id }) => ({ type: 'title_request', id })));
  assert.ok(persisted.some(item => item.id === offPageId) && persisted.some(item => item.id === closedId));

  const grid = page.locator('#request-grid');
  const menu = page.locator('#recent-work summary');
  const item = id => page.locator(`#recent-request-list button[data-recent-id="${id}"]`);
  const summaries = '/api/asap/staff/title-requests/recent';
  const reads = [], record = request => {
    const url = new URL(request.url());
    if (url.pathname === summaries) reads.push(url.searchParams.getAll('ids'));
  };
  page.on('request', record);
  try {
    await page.reload();
    await page.locator('#request-grid[aria-busy="false"] .request-title-link').first().waitFor();
    assert.equal(await grid.locator(`[data-request-id="${offPageId}"], [data-request-id="${closedId}"]`).count(), 0);
    assert.equal(reads.length, 0, 'Closed Recent Requests does not load summaries.');
    await menu.click();
    await page.getByRole('button', { name: `${offPageTitle} · Request ${offPageId}`, exact: true }).waitFor();
    await page.getByRole('button', { name: `Table browser record 01 · Request ${closedId}`, exact: true }).waitFor();
    assert.equal(await item(unavailable).textContent(), `Request ${unavailable}`);
    assert.deepEqual(await page.locator('#recent-request-list button').evaluateAll(buttons => buttons.map(button => button.dataset.recentId)),
      persisted.map(entry => entry.id));
    const replacement = page.waitForResponse(response => new URL(response.url()).pathname === titleQueuePath);
    await page.locator('#refresh-queue').click();
    assert.equal((await replacement).status(), 200);
    await page.locator('#request-grid[aria-busy="false"] .request-title-link').first().waitFor();
    assert.deepEqual(reads, [persisted.map(entry => entry.id)], 'A queue refresh does not reload Recent Requests.');

    let entered, release, finished;
    const started = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const complete = new Promise(resolve => { finished = resolve; });
    const path = `**${summaries}?*`;
    const holdPreviousScope = async route => {
      if (new URL(route.request().url()).searchParams.get('scope') !== library) return route.continue();
      const response = await route.fetch();
      entered(response); await held;
      try { await route.fulfill({ response }); }
      catch (error) { if (!/closed|canceled|cancelled|invalid interception/i.test(error.message)) throw error; }
      finally { finished(); }
    };
    await page.route(path, holdPreviousScope);
    try {
      await menu.click(); await menu.click();
      const prior = await started;
      assert.equal(prior.status(), 200);
      assert.ok((await prior.json()).some(entry => entry.id === offPageId));
      const contracted = page.waitForResponse(response => new URL(response.url()).pathname === summaries &&
        new URL(response.url()).searchParams.get('scope') !== library);
      await page.locator('#library-scope').selectOption({ label: 'Recorded home library' });
      const response = await contracted;
      assert.equal(response.status(), 200);
      assert.deepEqual(await response.json(), []);
      release(); await complete;
      assert.equal(await item(offPageId).textContent(), `Request ${offPageId}`);
      assert.equal(await item(closedId).textContent(), `Request ${closedId}`);
    } finally { release(); await page.unroute(path); }

    await page.locator('#library-scope').selectOption(library);
    await page.getByRole('button', { name: `${offPageTitle} · Request ${offPageId}`, exact: true }).waitFor();
    await item(unavailable).click();
    await item(unavailable).waitFor({ state: 'detached' });
    await menu.click();
    await item(offPageId).click();
    await page.locator('#request-dialog-kicker').filter({ hasText: `Request ${offPageId}` }).waitFor();
    await closeDetail();
  } finally { page.off('request', record); }
}
