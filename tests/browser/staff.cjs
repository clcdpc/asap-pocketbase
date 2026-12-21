'use strict';
const { titleQueuePath, isReadRequest, readTitlePage } = require('../acceptance/helpers/staff-queue.cjs');
const { openPatronCodeConfiguration } = require('../acceptance/helpers/workflow-settings.cjs');
const { decideConfirmation, answerNextConfirmation, waitForConfirmation, rejectNativeDialogs } = require('./confirmation.cjs');

const assert = require('node:assert/strict');
const nextCopyCounts = require('./copy-counts.cjs');
const patronPlaceholders = require('./patron-email-placeholders.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');
const { verifyRoster: verifyStaffRosterNativeZoom, verifyAnalytics: verifyStaffAnalyticsNativeZoom } = require('./staff-native-zoom.cjs');
const settingsSpacingRecorder = require('./settings-spacing.cjs');
const { focusProof, settingsLayout, assertBoundedSettings } = require('./settings-accessibility.cjs');

async function revealRequestActions(page) {
  await page.locator('#request-dialog[open] .action-bar').waitFor();
  assert.equal(await page.locator('#request-dialog .request-more').count(), 0);
}

function parseArguments(argv) {
  if (argv.length !== 25) {
    throw new Error('Usage: node tests/browser/staff.cjs <baseURL> <artifactDirectory> <superId> <tenantId> <superEmail> <staffId> <staffEmail> <initialRequestId> <primaryRequestId> <blockedRequestId> <resolutionRequestId> <otherRequestId> <copySourceRequestId> <invalidClosedCopyId> <invalidClaimantId> <legacyRuleId> <mobileCopyId> <foreignStaffId> <invalidTenantStaffId> <unboundStaffId> <staleTitleAId> <staleTitleBId> <staleCopyAId> <staleCopyBId> <staleCreateSourceId>');
  }
  const parsed = new URL(argv[0]);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' ||
      parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('baseURL must be an absolute origin without a path or credentials.');
  }
  return {
    baseOrigin: parsed.origin,
    artifactRoot: path.resolve(argv[1]),
    superIdentity: { staffId: argv[2], tenantId: argv[3], email: argv[4] },
    staffIdentity: { staffId: argv[5], tenantId: argv[3], email: argv[6] },
    initialRequestId: argv[7],
    primaryRequestId: argv[8],
    blockedRequestId: argv[9],
    resolutionRequestId: argv[10],
    otherRequestId: argv[11],
    copySourceRequestId: argv[12],
    invalidClosedCopyId: argv[13],
    invalidClaimantId: argv[14],
    legacyRuleId: argv[15],
    mobileCopyId: argv[16],
    foreignStaffId: argv[17],
    invalidTenantStaffId: argv[18],
    unboundStaffId: argv[19],
    staleTitleAId: argv[20],
    staleTitleBId: argv[21],
    staleCopyAId: argv[22],
    staleCopyBId: argv[23],
    staleCreateSourceId: argv[24]
  };
}

function sameOrigin(url, origin) {
  try { return new URL(url).origin === origin; } catch { return false; }
}

async function createContext(browser, viewport, baseOrigin, identity, browserOptions = {}) {
  const context = await browser.newContext({
    viewport,
    ...browserOptions,
    extraHTTPHeaders: identity ? {
      'X-ASAP-Test-Staff-Id': identity.staffId,
      'X-ASAP-Test-Tenant-Id': identity.tenantId,
      'X-ASAP-Test-Staff-Email': identity.email
    } : undefined
  });
  const traffic = { externalRequests: 0 };
  await context.route('**/*', route => {
    if (sameOrigin(route.request().url(), baseOrigin)) {
      return route.continue().catch(error => {
        // A page-level delayed-response route may finish while this context is closing.
        if (!/Route is already handled|closed/i.test(error.message)) throw error;
      });
    }
    traffic.externalRequests += 1;
    return route.abort('blockedbyclient');
  });
  return { context, traffic };
}

// Persist completed phases even if the owned process expires before the final report.
// Only fixed scenario names and timings belong here, never URLs, payloads or page text.
async function timing(root, phase, start, metrics = {}) {
  const elapsedMs = Math.round(performance.now());
  await fs.appendFile(path.join(root, 'staff-timings.jsonl'),
    JSON.stringify({ phase, elapsedMs, durationMs: Math.round(elapsedMs - start), ...metrics }) + '\n');
}

async function scan(page, axeSource, artifactRoot, report, viewport, state) {
  const start = performance.now();
  // Inject once per document. Every checkpoint still runs all rules on the current DOM.
  if (!await page.evaluate(() => Boolean(window.axe))) await page.evaluate(axeSource);
  const injected = performance.now();
  const accessibility = await page.evaluate(async () => {
    const result = await axe.run({ resultTypes: ['violations'] });
    return result.violations.filter(item => ['serious', 'critical'].includes(item.impact));
  });
  const scanned = performance.now();
  const layout = await page.evaluate(() => ({
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    visibleImagesLoaded: [...document.images]
      .filter(image => {
        const bounds = image.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0;
      })
      .every(image => image.complete && image.naturalWidth > 0)
  }));
  const rendered = performance.now();
  await page.screenshot({ path: path.join(artifactRoot, `${viewport}-${state}.png`), fullPage: true });
  await timing(artifactRoot, viewport + '-' + state, start, {
    injectMs: Math.round(injected - start), axeMs: Math.round(scanned - injected),
    layoutMs: Math.round(rendered - scanned), screenshotMs: Math.round(performance.now() - rendered)
  });
  report.states.push({ viewport, state, accessibility, layout });
  assert.deepEqual(accessibility, [], `Serious or critical accessibility violation in ${viewport}/${state}`);
  assert.ok(layout.scrollWidth <= layout.width, `Horizontal document overflow in ${viewport}/${state}`);
  assert.equal(layout.visibleImagesLoaded, true, `Visible image failed in ${viewport}/${state}`);
}

async function waitForTitleGrid(page) {
  // The workspace is visible before the queue publishes its library choices.
  await page.waitForFunction(() => document.querySelector('#request-grid[aria-busy="false"] tbody:not([inert])') !== null);
}

async function assertReadableMobileQueue(page, selector = '#request-grid') {
  await page.locator(`${selector} tbody .grid-open`).first().waitFor();
  if (selector === '#additional-copy-grid') {
    const cards = await page.locator(selector).evaluate(root => {
      const wrapper = root.querySelector('.gridjs-wrapper'), row = root.querySelector('tbody tr');
      const action = row.querySelector('.additional-copy-open'), r = row.getBoundingClientRect(), b = action.getBoundingClientRect();
      return { cells: row.cells.length, display: getComputedStyle(row).display,
        overflow: wrapper.scrollWidth > wrapper.clientWidth + 1, right: r.right,
        viewport: innerWidth, actionWidth: b.width, rowWidth: r.width, actionHeight: b.height,
        nowrap: getComputedStyle(action).whiteSpace };
    });
    assert.equal(cards.cells, 6); assert.equal(cards.display, 'grid');
    assert.equal(cards.overflow, false); assert.ok(cards.right <= cards.viewport + 1);
    assert.ok(cards.actionWidth >= cards.rowWidth - 32); assert.ok(cards.actionHeight >= 44);
    assert.equal(cards.nowrap, 'nowrap');
    return;
  }
  const geometry = await page.locator(selector).evaluate(root => {
    const wrapper = root.querySelector('.gridjs-wrapper');
    const table = root.querySelector('table.gridjs-table');
    const row = root.querySelector('tbody tr');
    const cells = row ? [...row.querySelectorAll('td')] : [];
    const bounds = cells.map(cell => cell.getBoundingClientRect());
    return {
      wrapperClientWidth: wrapper ? wrapper.clientWidth : 0,
      wrapperScrollWidth: wrapper ? wrapper.scrollWidth : 0,
      wrapperRight: wrapper ? wrapper.getBoundingClientRect().right : 0,
      tableWidth: table ? table.getBoundingClientRect().width : 0,
      viewportWidth: innerWidth,
      cellCount: cells.length,
      overlaps: bounds.slice(1).some((current, index) => current.left < bounds[index].right - 1),
      nonPositiveCells: bounds.some(bounds => bounds.width <= 0)
    };
  });
  assert.equal(geometry.cellCount, 8,
    'Mobile queue should render all request columns');
  assert.equal(geometry.overlaps, false, 'Mobile queue cells must not overlap neighboring columns');
  assert.equal(geometry.nonPositiveCells, false, 'Mobile queue cells need stable positive widths');
  assert.ok(geometry.wrapperScrollWidth > geometry.wrapperClientWidth, 'Mobile queue should scroll inside its wrapper');
  assert.ok(geometry.tableWidth > geometry.viewportWidth, 'Mobile queue should retain readable column widths');
  assert.ok(geometry.wrapperRight <= geometry.viewportWidth + 1, 'Queue wrapper must stay inside the viewport');
}

async function session(context, baseOrigin) {
  const response = await context.request.get(`${baseOrigin}/api/asap/staff/session`);
  assert.equal(response.status(), 200, 'Could not load the staff session contract');
  return response.json();
}

async function mutate(context, baseOrigin, route, data) {
  const current = await session(context, baseOrigin);
  assert.equal(current.authenticated, true, 'Mutation identity was not authenticated');
  return context.request.post(`${baseOrigin}${route}`, {
    headers: { 'X-ASAP-Antiforgery': current.antiforgeryToken },
    data
  });
}

async function mutateDelete(context, baseOrigin, route, data) {
  const current = await session(context, baseOrigin);
  assert.equal(current.authenticated, true, 'Mutation identity was not authenticated');
  return context.request.delete(`${baseOrigin}${route}`, {
    headers: { 'X-ASAP-Antiforgery': current.antiforgeryToken },
    data
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function delayNextCandidateResponse(page, payload) {
  const pattern = '**/api/asap/staff/assignment-candidates?*';
  const requested = deferred();
  const release = deferred();
  const completed = deferred();
  let intercepted = false;
  const handler = async route => {
    if (intercepted) {
      await route.continue();
      return;
    }
    intercepted = true;
    requested.resolve();
    await release.promise;
    try {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload)
      });
    } finally {
      completed.resolve();
    }
  };
  await page.route(pattern, handler);
  return {
    requested: requested.promise,
    completed: completed.promise,
    release: release.resolve,
    dispose: () => page.unroute(pattern, handler)
  };
}

async function delayNextServerResponse(page, method, pathname) {
  const accepted = deferred();
  const release = deferred();
  const completed = deferred();
  let intercepted = false;
  const handler = async route => {
    const request = route.request();
    if (intercepted || request.method() !== method || new URL(request.url()).pathname !== pathname) {
      await route.continue();
      return;
    }
    intercepted = true;
    try {
      const response = await route.fetch();
      const body = await response.body();
      let json = null;
      try { json = JSON.parse(body.toString('utf8')); } catch { /* Not every mutation returns JSON. */ }
      accepted.resolve({ status: response.status(), json });
      await release.promise;
      await route.fulfill({ status: response.status(), headers: response.headers(), body });
      completed.resolve();
    } catch (error) {
      accepted.reject(error);
      completed.reject(error);
      throw error;
    }
  };
  await page.route('**/*', handler);
  return {
    accepted: accepted.promise,
    completed: completed.promise,
    release: release.resolve,
    dispose: () => page.unroute('**/*', handler)
  };
}

async function delayRecoveryErrorResponses(page) {
  const firstRequested = deferred();
  const firstRelease = deferred();
  const firstCompleted = deferred();
  const secondCompleted = deferred();
  let matchingRequests = 0;
  const handler = async route => {
    const request = route.request();
    if (request.method() !== 'POST' ||
        !/\/api\/asap\/staff\/hold-operations\/\d+\/resolve$/.test(new URL(request.url()).pathname)) {
      await route.continue();
      return;
    }
    matchingRequests += 1;
    if (matchingRequests > 2) {
      await route.continue();
      return;
    }
    const first = matchingRequests === 1;
    if (first) {
      firstRequested.resolve();
      await firstRelease.promise;
    }
    try {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'hold_provider_error',
          message: first ? 'Older hold recovery failed.' : 'Current hold recovery failed.'
        })
      });
      (first ? firstCompleted : secondCompleted).resolve();
    } catch (error) {
      (first ? firstCompleted : secondCompleted).reject(error);
      throw error;
    }
  };
  await page.route('**/*', handler);
  return {
    firstRequested: firstRequested.promise,
    firstCompleted: firstCompleted.promise,
    secondCompleted: secondCompleted.promise,
    releaseFirst: firstRelease.resolve,
    dispose: () => page.unroute('**/*', handler)
  };
}

async function runAnonymous(browser, args, axeSource, report) {
  for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const { context, traffic } = await createContext(browser, viewport, args.baseOrigin, null);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
    try {
      await page.goto(`${args.baseOrigin}/staff/`);
      await page.locator('#signed-out').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#workspace').isVisible(), false);
      assert.equal(
        await page.locator('.sign-in').getAttribute('href'),
        '/api/asap/staff/sign-in?returnUrl=%2Fstaff%2F'
      );
      await scan(page, axeSource, args.artifactRoot, report, name, 'anonymous-sign-in');
      assert.deepEqual(errors, [], `${name} anonymous shell raised a browser error`);
      assert.equal(traffic.externalRequests, 0, `${name} anonymous shell requested an external asset`);
    } finally {
      await context.close();
    }
  }
}

async function runSuperAdmin(browser, args, axeSource, report) {
  assert.equal(args.primaryRequestId, '9007199254741993');
  const { context, traffic } = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  const bibLookupBodies = [];
  const observedSessions = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  page.on('response', response => {
    if (new URL(response.url()).pathname !== '/api/asap/staff/session') return;
    response.json().then(value => observedSessions.push({ status: response.status(),
      authenticated: value.authenticated, accessAllowed: value.accessAllowed,
      staff: value.staff && { id: value.staff.id, tenantId: value.staff.tenantId,
        authenticationEmail: value.staff.authenticationEmail, role: value.staff.role,
        organizationId: value.staff.organizationId } })).catch(() => {});
  });
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/asap/staff/bib-lookup') {
      bibLookupBodies.push(JSON.parse(request.postData() || '{}'));
    }
  });
  try {
    await page.goto(`${args.baseOrigin}/staff/?request=${encodeURIComponent(args.initialRequestId)}`);
    await page.locator('#workspace').waitFor({ state: 'visible' });
    await page.locator('#request-dialog[open]').waitFor();
    assert.deepEqual(errors, [], `Request detail raised a browser error: ${errors.join('; ')}`);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'close-request');
    assert.equal(new URL(page.url()).searchParams.get('request'), args.primaryRequestId);
    assert.equal(await page.locator('#library-scope').inputValue(), 'all');
    const format = page.getByLabel('Format', { exact: true });
    const publication = page.getByLabel('Publication timing', { exact: true });
    assert.equal(await format.evaluate(node => node.tagName), 'SELECT');
    assert.deepEqual(
      await format.locator('option').allTextContents(),
      ['Library eAudiobook', 'Book', 'Audiobook (Physical CD)', 'DVD', 'Music CD', 'eBook']
    );
    assert.equal(await format.inputValue(), 'book');
    assert.equal(await publication.evaluate(node => node.tagName), 'SELECT');
    assert.deepEqual(
      await publication.locator('option').evaluateAll(options => options.map(option => option.value)),
      ['Library early release', 'Library backlist', 'Historical browser publication']
    );
    assert.equal(await publication.inputValue(), 'Historical browser publication');
    assert.equal(await page.getByLabel('Audience note', { exact: true }).inputValue(), 'Historic audience');
    const binding = page.getByLabel('Binding *', { exact: true });
    assert.equal(await binding.evaluate(node => node.tagName), 'SELECT');
    assert.equal(await binding.inputValue(), 'historic');
    assert.deepEqual(
      await binding.locator('option').evaluateAll(options => options.map(option => option.value)),
      ['', 'hardback', 'paperback', 'historic']
    );
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'deep-link-detail');

    const storedBibPage = await context.newPage();
    const storedBibErrors = [];
    let storedBibPurchasePosts = 0;
    storedBibPage.on('pageerror', error => storedBibErrors.push(error.message)); rejectNativeDialogs(storedBibPage, storedBibErrors);
    storedBibPage.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith(`/title-requests/${args.primaryRequestId}/action`)) {
        storedBibPurchasePosts += 1;
      }
    });
    await storedBibPage.route(`**/api/asap/staff/title-requests/${args.primaryRequestId}*`, async route => {
      const response = await route.fetch();
      const request = await response.json();
      await route.fulfill({ response, json: { ...request, bibid: 9001,
        capabilities: { ...request.capabilities, canChangeBib: false } } });
    });
    await storedBibPage.goto(`${args.baseOrigin}/staff/?request=${args.primaryRequestId}`);
    await storedBibPage.locator('#request-dialog[open]').waitFor();
    await storedBibPage.getByRole('button', { name: 'Purchase', exact: true }).click();
    await storedBibPage.locator('.action-choice button[type="submit"]').click();
    await storedBibPage.getByText(/Search Polaris, select the matching BIB/).waitFor();
    assert.equal(storedBibPurchasePosts, 0, 'Purchase bypassed the verified-BIB gate');
    await storedBibPage.getByRole('button', { name: 'Search Polaris catalog' }).click();
    await storedBibPage.locator('#polaris-mode').selectOption('bib');
    await storedBibPage.locator('#polaris-query').fill('9001');
    await storedBibPage.locator('#polaris-form button[type=submit]').click();
    const verifyLockedBib = storedBibPage.getByRole('button', { name: 'Use BIB 9001' });
    await verifyLockedBib.waitFor();
    assert.equal(await verifyLockedBib.isEnabled(), true, 'An unchanged locked BIB could not be verified');
    await verifyLockedBib.click();
    await storedBibPage.getByText(/Polaris BIB 9001 verified for this request/).waitFor();
    assert.deepEqual(storedBibErrors, []);
    await storedBibPage.close();

    const gridProviders = page.locator('#request-grid tr')
      .filter({ has: page.locator(`a[data-request-id="${args.primaryRequestId}"]`) }).locator('.request-provider-links a');
    const savedUrls = () => gridProviders.evaluateAll(nodes => nodes.map(a => a.href));
    const detailProviders = page.locator('#request-dialog .research-links a');
    await detailProviders.first().waitFor();
    const initialUrls = await savedUrls();
    assert.equal(initialUrls.length, 2);
    const otherLibrary = page.locator('#request-grid tr').filter({ hasText: 'Other browser library title' });
    assert.deepEqual(await otherLibrary.locator('.request-provider-links a').evaluateAll(nodes => nodes.map(a => a.textContent.trim())),
      ['Browser vendor', 'Search Goodreads'], 'This request inherits Goodreads and has no identifier for WorldCat.');
    assert.deepEqual(await detailProviders.evaluateAll(nodes => nodes.map(a => a.href)), initialUrls);
    await page.getByLabel('Title', { exact: true }).fill('Browser staff title edited');
    const editedUrl = await detailProviders.first().getAttribute('href');
    assert.equal(new URL(editedUrl).searchParams.get('q'), 'Browser staff title edited');
    assert.deepEqual(await savedUrls(), initialUrls);
    await publication.selectOption('Library backlist');
    await page.getByLabel('Audience note', { exact: true }).fill('Edited audience');
    await binding.selectOption('hardback');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Request changes saved.').waitFor();
    await page.getByRole('button', { name: 'Unclaim' }).waitFor();
    await page.waitForFunction(({ id, href }) =>
      document.querySelector(`#request-grid a[data-request-id="${id}"]`)?.closest('tr')
        ?.querySelector('.request-provider-links a')?.href === href, { id: args.primaryRequestId, href: editedUrl });

    const currentRequest = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.primaryRequestId}`
    );
    assert.equal(currentRequest.status(), 200);
    const request = await currentRequest.json();
    const firstUnclaim = await mutate(
      context,
      args.baseOrigin,
      `/api/asap/staff/title-requests/${args.primaryRequestId}/unclaim`,
      { version: request.version }
    );
    assert.equal(firstUnclaim.status(), 200, await firstUnclaim.text());
    await page.getByRole('button', { name: 'Unclaim' }).click();
    await page.getByRole('button', { name: 'Claim', exact: true }).waitFor();
    assert.match(await page.locator('#app-status').textContent(), /changed|blocked|reload/i);

    let titleClaimPosts = 0;
    const observeTitleClaim = request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname ===
          `/api/asap/staff/title-requests/${args.primaryRequestId}/claim`) titleClaimPosts++;
    };
    page.on('request', observeTitleClaim);
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    const claimReview = page.locator('.request-workflow-panel .action-choice');
    await claimReview.waitFor();
    assert.equal(titleClaimPosts, 0, 'Opening the title Claim review does not mutate the request.');
    const titleClaimResponse = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/asap/staff/title-requests/${args.primaryRequestId}/claim`);
    await claimReview.getByRole('button', { name: 'Claim', exact: true }).click();
    assert.equal((await titleClaimResponse).status(), 200);
    page.off('request', observeTitleClaim);
    assert.equal(titleClaimPosts, 1, 'Explicit title Claim approval dispatches exactly once.');
    await page.getByRole('button', { name: 'Unclaim' }).waitFor();
    await page.getByRole('button', { name: 'Purchase', exact: true }).click();
    assert.match(await page.locator('.action-choice').textContent(), /Outstanding purchase/);
    await page.locator('.action-choice button[type="submit"]').click();
    await page.locator('#request-dialog').getByText('Outstanding purchase', { exact: true }).waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'edited-claimed-actioned');

    await page.getByRole('button', { name: 'Close request details' }).click();
    await page.getByRole('button', { name: 'Profile' }).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'profile-title');
    await page.locator('#weekly-email').fill('browser-weekly@example.org');
    await page.locator('#weekly-enabled').check();
    await page.locator('#mine-default').check();
    await page.getByRole('button', { name: 'Save profile' }).click();
    await page.getByText('Profile saved.').waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'profile-saved');

    await page.locator('[data-view="queue"]').click();
    await page.locator('#queue-view').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'queue-title');
    const suggestionTab = page.locator('[data-status="suggestion"]');
    await suggestionTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.status), 'outstanding_purchase');
    await page.keyboard.press('Enter');
    await page.locator('#library-scope').selectOption('2');
    assert.equal(await page.locator('#claim-filter').inputValue(), 'mine_unclaimed');
    await page.locator('#claim-filter').selectOption('all', { timeout: 10000 }).catch(async error => {
      const context = await page.evaluate(() => ({
        status: document.querySelector('#app-status')?.textContent,
        signedOutMessage: document.querySelector('#signed-out-message')?.textContent,
        queueHidden: document.querySelector('#queue-view')?.hidden,
        workspaceHidden: document.querySelector('#workspace')?.hidden,
        activeView: document.querySelector('.view-tab[aria-current="page"]')?.dataset.view,
        stage: document.querySelector('[data-status][aria-selected="true"]')?.dataset.status
      }));
      throw new Error(`${error.message}\n${JSON.stringify(context)}\n${JSON.stringify(observedSessions.slice(-6))}`);
    });
    await page.getByRole('link', { name: `Open request ${args.primaryRequestId}:`, exact: false }).waitFor();
    assert.equal(await page.getByText('Other browser library title', { exact: true }).count(), 0);
    assert.equal((await savedUrls())[0], editedUrl);
    const open = page.getByRole('link', { name: `Open request ${args.primaryRequestId}:`, exact: false });
    await open.click();
    await page.locator('#request-dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.classList.contains('grid-open'));
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('grid-open')), true);

    await open.click();
    await page.locator('#request-dialog[open]').waitFor();
    const patronName = page.locator('#request-dialog .patron-context .detail-grid > div')
      .filter({ has: page.locator('dt', { hasText: /^Patron$/ }) }).locator('dd a');
    const patronBarcode = page.locator('#request-dialog .patron-context .detail-grid > div')
      .filter({ has: page.locator('dt', { hasText: /^Barcode$/ }) }).locator('dd a');
    await patronName.waitFor(); await patronBarcode.waitFor();
    assert.equal(await patronName.getAttribute('href'), 'https://leap.example.test/patron/9901');
    assert.equal(await patronBarcode.getAttribute('href'), 'https://leap.example.test/patron/9901');
    assert.equal(await page.locator('#request-dialog .polaris-edit-tools a[href*="/patron/"]').count(), 0,
      'Patron navigation stays beside the patron name and barcode.');
    await page.locator('#request-dialog .research-links').getByRole('link', { name: 'Browser vendor', exact: true }).waitFor();
    const researchLabels = await page.locator('.research-links a').allTextContents();
    assert.deepEqual(researchLabels, ['Browser vendor', 'Search WorldCat']);
    assert.equal(await page.getByRole('link', { name: 'Search Goodreads' }).count(), 0);
    assert.match(await page.locator('#request-dialog').getByRole('link', { name: 'Browser vendor' }).getAttribute('href'),
      /q=Browser%20staff%20title%20edited/);

    await page.getByLabel('BIB ID', { exact: true }).fill('9001');
    const rowReadyForHold = page.locator('#request-grid').getByRole('button', {
      name: `Ready for hold request ${args.primaryRequestId}`, exact: true
    });
    assert.equal(await rowReadyForHold.count(), 1, 'The row workflow command remains distinct from the open detail toolbar');
    assert.equal(await rowReadyForHold.isDisabled(), true, 'The row command also respects the saved-BIB prerequisite.');
    const readyForHold = page.locator('#request-dialog[open] .action-bar').getByRole('button', { name: 'Ready for hold', exact: true });
    assert.equal(await readyForHold.isDisabled(), true, 'An unsaved BIB does not enable Ready for hold.');
    const searchCatalog = page.getByRole('button', { name: 'Search Polaris catalog' });
    await searchCatalog.focus();
    await page.keyboard.press('Enter');
    await page.locator('#polaris-dialog[open]').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'polaris-query');
    await page.keyboard.press('Escape');
    await page.locator('#polaris-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.textContent.includes('Search Polaris catalog')), true);

    await searchCatalog.click();
    for (const [mode, value] of [['identifier', '9780000000001'], ['title', 'Catalog title'], ['author', 'Catalog author']]) {
      await page.locator('#polaris-mode').selectOption(mode);
      await page.locator('#polaris-query').fill(value);
      await page.locator('#polaris-form button[type=submit]').click();
      await page.getByRole('button', { name: 'Use BIB 9001' }).waitFor();
    }
    await page.locator('#polaris-mode').selectOption('title_author');
    await page.locator('#polaris-title').fill('Catalog title');
    await page.locator('#polaris-author').fill('Catalog author');
    await page.locator('#polaris-form button[type=submit]').click();
    await page.getByRole('button', { name: 'Use BIB 9001' }).waitFor();
    assert.ok(bibLookupBodies.length > 0, 'Polaris lookup should send a request body');
    for (const body of bibLookupBodies) {
      assert.equal(typeof body.requestId, 'string');
      assert.equal(body.requestId, '9007199254741993');
    }

    const firstSearch = deferred();
    const releaseSearch = deferred();
    const staleSearch = async route => {
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.mode !== 'title' || body.query !== 'Older query') return route.continue();
      firstSearch.resolve();
      await releaseSearch.promise;
      try {
        await route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ status: 'found', totalMatches: 1,
            results: [{ bibId: 9002, title: 'Older catalog result' }] }) });
      } catch {
        // The newer query may have aborted the old browser request.
      }
    };
    await page.route('**/api/asap/staff/bib-lookup', staleSearch);
    await page.locator('#polaris-mode').selectOption('title');
    await page.locator('#polaris-query').fill('Older query');
    await page.locator('#polaris-form button[type=submit]').click();
    await firstSearch.promise;
    await page.locator('#polaris-query').fill('Current query');
    await page.locator('#polaris-form button[type=submit]').click();
    await page.getByRole('button', { name: 'Use BIB 9001' }).waitFor();
    releaseSearch.resolve();
    assert.equal(await page.getByText('Older catalog result').count(), 0);
    await page.unroute('**/api/asap/staff/bib-lookup', staleSearch);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'polaris-search');

    let applyFallbackDetail = false;
    const searchWithFallbackMetadata = async route => {
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.mode === 'title' && body.query === 'Fallback metadata') {
        const response = await route.fetch();
        const result = await response.json();
        applyFallbackDetail = true;
        await route.fulfill({ response, json: { ...result, status: 'found', totalMatches: 1,
          results: [{ bibId: 9001, title: 'Catalog title 9001', author: 'Catalog author',
            publication: '2026', format: 'Book', identifier: '9780000000001' }] } });
        return;
      }
      if (body.mode !== 'bib' || !applyFallbackDetail) return route.continue();
      const response = await route.fetch();
      const detail = await response.json();
      // Keep this deterministic detail for both the holdings prefetch and the
      // explicit selection verification until the route is removed below.
      await route.fulfill({ response, json: { ...detail, identifier: null, publication: '', format: null,
        holdingsSummary: { myLibraryCount: 3, otherLibraryCount: 4, consortiumCount: 7,
          isHoldable: true, hasHoldableAtMyLibrary: true },
        holdingsUnavailable: false, patronHasHold: true } });
    };
    await page.route('**/api/asap/staff/bib-lookup', searchWithFallbackMetadata);
    await page.locator('#polaris-mode').selectOption('title');
    await page.locator('#polaris-query').fill('Fallback metadata');
    await page.locator('#polaris-form button[type=submit]').click();
    await page.getByText(/Publication: 2026/).waitFor();
    await page.getByRole('button', { name: 'Use BIB 9001' }).click();
    await page.locator('#polaris-dialog').waitFor({ state: 'hidden' });
    await page.unroute('**/api/asap/staff/bib-lookup', searchWithFallbackMetadata);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('inputmode')), 'numeric');
    assert.equal(await page.getByLabel('Title', { exact: true }).inputValue(),
      'Catalog title 9001 (Browser staff title edited)');
    assert.equal(await page.getByLabel('Author', { exact: true }).inputValue(),
      'Browser Author');
    assert.equal(await page.getByLabel('Identifier', { exact: true }).inputValue(), '9780000002901');
    assert.equal(await page.getByLabel('Publication timing', { exact: true }).inputValue(), 'Library backlist');
    assert.equal(await page.getByLabel('Format', { exact: true }).inputValue(), 'book');
    const selectedMetadataContext = await page.locator('.polaris-selection-context').textContent();
    assert.match(selectedMetadataContext, /Polaris publication: 2026/);
    assert.match(selectedMetadataContext, /Polaris format: Book/);
    assert.match(selectedMetadataContext, /3 item\(s\) at this library, 4 elsewhere; holdable/);
    assert.match(selectedMetadataContext, /This patron already has a hold for this BIB/);
    await page.getByRole('link', { name: 'Open BIB in LEAP' }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Open BIB in LEAP' }).getAttribute('href'),
      'https://leap.example.test/bib/9001');
    assert.equal(await readyForHold.isDisabled(), true, 'Selecting a BIB without saving does not enable Ready for hold.');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Request changes saved.').waitFor();
    const bibSavedResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.primaryRequestId}`
    );
    assert.equal(bibSavedResponse.status(), 200);
    const bibSavedRequest = await bibSavedResponse.json();
    assert.equal(bibSavedRequest.bibid, 9001);
    assert.equal(bibSavedRequest.status, 'pending_hold', 'The refreshed server status owns the result of saving this BIB.');
    await page.locator('#request-dialog .status-badge').filter({ hasText: 'Pending hold' }).waitFor();
    assert.equal(await page.locator('#request-dialog[open] .action-bar').getByRole('button', { name: 'Ready for hold', exact: true }).count(), 0);

    await searchCatalog.click();
    await page.locator('#polaris-mode').selectOption('bib');
    await page.locator('#polaris-query').fill('9001');
    await page.locator('#polaris-form button[type=submit]').click();
    await page.getByText(/Publisher: Catalog publisher/).waitFor();
    await page.locator('#polaris-results .polaris-format-label').getByText('Book', { exact: true }).waitFor();
    await page.getByText(/Identifier: 9780000000001/).waitFor();
    await page.getByRole('button', { name: 'Use BIB 9001' }).click();
    await page.locator('.polaris-selection-context').filter({ hasText: 'Polaris format: Book' }).waitFor();
    assert.equal(await page.getByLabel('Publication timing', { exact: true }).inputValue(), 'Library backlist');
    assert.equal(await page.getByLabel('Format', { exact: true }).inputValue(), 'book');
    await page.getByLabel('Automatically place hold').uncheck();
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Save changes' }).click(), dialog => {
      assert.match(dialog.message(), /close without placing a hold/);
      return dialog.dismiss();
    });
    assert.equal(await page.getByRole('button', { name: 'Save changes' }).isEnabled(), true);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Save changes' }).click(), dialog => dialog.accept());
    await page.getByText('Request changes saved.').waitFor();
    const reconciledResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.primaryRequestId}`
    );
    assert.equal(reconciledResponse.status(), 200);
    const reconciledRequest = await reconciledResponse.json();
    assert.equal(reconciledRequest.title, 'Catalog title 9001 (Browser staff title edited)');
    assert.equal(reconciledRequest.author, 'Browser Author');
    assert.equal(reconciledRequest.identifier, '9780000002901');
    assert.equal(reconciledRequest.publication, 'Library backlist');
    assert.equal(reconciledRequest.format, 'book');
    assert.equal(reconciledRequest.status, 'closed');
    assert.equal(reconciledRequest.closeReason, 'purchased_no_hold');
    await page.locator('#request-dialog .status-badge').filter({ hasText: 'Closed' }).waitFor();
    assert.equal(await page.locator('#request-dialog[open] .action-bar').getByRole('button', { name: 'Place hold', exact: true }).count(), 0);

    await page.getByRole('button', { name: 'Close request details' }).click();
    const noConfig = async route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ externalSearchProviders: [], leapBibUrlPattern: '', leapPatronUrlPattern: '' }) });
    await page.route('**/api/asap/staff/research-configuration?*', noConfig);
    await page.goto(`${args.baseOrigin}/staff/?request=${args.primaryRequestId}`, { waitUntil: 'networkidle' });
    await page.locator('#request-dialog[open]').waitFor();
    assert.equal(await page.locator('.research-links a').count(), 0);
    await page.unroute('**/api/asap/staff/research-configuration?*', noConfig);
    assert.deepEqual(errors, [], `Super-admin browser flow raised an error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Super-admin browser flow requested an external asset');
  } finally {
    await context.close();
  }
}

async function runAnalytics(browser, args, axeSource, report) {
  const superContextState = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity,
    { timezoneId: 'America/Los_Angeles' }
  );
  const superPage = await superContextState.context.newPage();
  const superErrors = [];
  const analyticsRequests = [];
  superPage.on('pageerror', error => superErrors.push(error.message)); rejectNativeDialogs(superPage, superErrors);
  superPage.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/asap/staff/analytics') analyticsRequests.push(url);
  });
  const waitForApplied = page => page.waitForFunction(() =>
    document.querySelector('.analytics-status')?.textContent.includes('Analytics report updated.'));
  const assertReportMetrics = async (page, data) => {
    const valueFor = async label => Number((await page.locator('.analytics-card')
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator('.analytics-card-value').textContent()).replaceAll(',', ''));
    assert.equal(await valueFor('New suggestions'), Number(data.summary.newSuggestions));
    assert.equal(await valueFor('Open requests'), Number(data.summary.openRequests));
    assert.equal(await valueFor('Closed requests'), Number(data.summary.closedRequests));
    const average = Number(data.summary.averageDaysToHold || 0);
    const expectedAverage = average === 0 ? 'N/A' : average.toFixed(average >= 10 ? 0 : 1);
    assert.equal(await page.locator('.analytics-card').filter({ hasText: 'Avg days to hold' })
      .locator('.analytics-card-value').textContent(), expectedAverage);
  };
  const assertCurrentMetricsEqual = (expected, actual) => {
    assert.equal(actual.summary.openRequests, expected.summary.openRequests);
    assert.deepEqual(actual.stageCounts, expected.stageCounts);
    assert.deepEqual(actual.aging, expected.aging);
    assert.deepEqual(actual.exceptions, expected.exceptions);
  };
  const formatBusinessDate = value => new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric'
  }).format(new Date(`${value}T00:00:00Z`));
  const assertBusinessRange = async (page, data, startDate, endDate, hours) => {
    assert.equal(data.dateRange.key, 'custom');
    assert.equal(data.dateRange.startDate, startDate);
    assert.equal(data.dateRange.endDate, endDate);
    assert.equal(data.dateRange.timeZoneId, 'America/New_York');
    const start = Date.parse(data.dateRange.start);
    const endExclusive = Date.parse(data.dateRange.endExclusiveUtc);
    const startOffset = startDate === '2026-11-01' ? '-04:00' : '-05:00';
    assert.equal(start, Date.parse(`${startDate}T00:00:00${startOffset}`));
    assert.equal((endExclusive - start) / 3600000, hours);
    const summary = await page.locator('.analytics-range-summary').textContent();
    assert.ok(summary.includes(formatBusinessDate(startDate)));
    assert.ok(summary.includes(formatBusinessDate(endDate)));
    assert.ok(summary.includes('America/New_York'));
    await assertReportMetrics(page, data);
  };
  try {
    const initialReportPromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('scope') === 'all' && url.searchParams.get('range') === 'lastMonth' && response.status() === 200;
    });
    await superPage.goto(`${args.baseOrigin}/staff/?stage=analytics`);
    await superPage.locator('#analytics-container .analytics-shell').waitFor();
    const initialReport = await (await initialReportPromise).json();
    await waitForApplied(superPage);
    assert.equal(await superPage.evaluate(() => document.activeElement.id), 'analytics-title');
    assert.equal(await superPage.locator('#analytics-scope').inputValue(), 'all');
    assert.equal(await superPage.locator('#analytics-date-range').inputValue(), 'lastMonth');
    assert.equal(await superPage.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'America/Los_Angeles');
    assert.equal(initialReport.dateRange.timeZoneId, 'America/New_York');
    const initialSummary = await superPage.locator('.analytics-range-summary').textContent();
    assert.ok(initialSummary.includes(formatBusinessDate(initialReport.dateRange.startDate)));
    assert.ok(initialSummary.includes(formatBusinessDate(initialReport.dateRange.endDate)));
    await assertReportMetrics(superPage, initialReport);
    await superPage.getByText('Requests by stage', { exact: true }).waitFor();
    await superPage.getByText('New suggestions', { exact: true }).waitFor();

    let invalidScopeInjected = false;
    let allScopeRecoveryRequests = 0;
    let awaitingInitialRecovery = false;
    let failNextCustomRequest = false;
    let invalidCustomScopeInjected = false;
    await superPage.route('**/api/asap/staff/analytics*', async route => {
      const url = new URL(route.request().url());
      const scope = url.searchParams.get('scope');
      const range = url.searchParams.get('range');
      if (!invalidScopeInjected && scope === '2') {
        invalidScopeInjected = true;
        awaitingInitialRecovery = true;
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'invalid_scope', message: 'The analytics scope is invalid.' })
        });
        return;
      }
      if (awaitingInitialRecovery && scope === 'all') {
        awaitingInitialRecovery = false;
        allScopeRecoveryRequests += 1;
      }
      if (failNextCustomRequest && range === 'custom') {
        failNextCustomRequest = false;
        await route.abort('failed');
        return;
      }
      if (!invalidCustomScopeInjected && scope === '82' && range === 'custom') {
        invalidCustomScopeInjected = true;
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'invalid_scope', message: 'The analytics scope is invalid.' })
        });
        return;
      }
      await route.continue();
    });

    const recoveredBaselinePromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('scope') === 'all' && response.status() === 200;
    });
    await Promise.all([
      superPage.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' &&
          url.pathname === '/api/asap/staff/analytics' &&
          url.searchParams.get('scope') === '2' &&
          response.status() === 400;
      }),
      superPage.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' &&
          url.pathname === '/api/asap/staff/analytics' &&
          url.searchParams.get('scope') === 'all' &&
          response.status() === 200;
      }),
      superPage.locator('#analytics-scope').selectOption('2')
    ]);
    const recoveredBaseline = await (await recoveredBaselinePromise).json();
    await waitForApplied(superPage);
    assert.equal(invalidScopeInjected, true);
    assert.equal(allScopeRecoveryRequests, 1, 'Analytics invalid_scope recovery must issue one all-scope request');
    assert.equal(await superPage.locator('#analytics-scope').inputValue(), 'all');
    assert.equal(await superPage.locator('#analytics-scope').isEnabled(), true);
    assert.equal(await superPage.locator('#analytics-date-range').isEnabled(), true);
    assert.equal(await superPage.evaluate(() => document.activeElement.id), 'analytics-title');
    await assertReportMetrics(superPage, recoveredBaseline);
    assertCurrentMetricsEqual(initialReport, recoveredBaseline);

    const last90ReportPromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('scope') === 'all' && url.searchParams.get('range') === 'last90' && response.status() === 200;
    });
    await Promise.all([
      superPage.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' &&
          url.pathname === '/api/asap/staff/analytics' &&
          url.searchParams.get('scope') === 'all' &&
          url.searchParams.get('range') === 'last90';
      }),
      superPage.locator('#analytics-date-range').selectOption('last90')
    ]);
    const last90Report = await (await last90ReportPromise).json();
    await waitForApplied(superPage);
    assert.equal(await superPage.locator('#analytics-scope').inputValue(), 'all');
    assert.equal(await superPage.locator('#analytics-date-range').inputValue(), 'last90');
    await assertReportMetrics(superPage, last90Report);
    assertCurrentMetricsEqual(initialReport, last90Report);
    await scan(superPage, axeSource, args.artifactRoot, report, 'desktop', 'analytics-super-admin');

    const dateRange = superPage.locator('#analytics-date-range');
    const startInput = superPage.locator('#analytics-start-date');
    const endInput = superPage.locator('#analytics-end-date');
    const apply = superPage.locator('#analytics-apply-range');
    const beforeCustomSelect = analyticsRequests.length;
    await dateRange.focus();
    await superPage.keyboard.press('End');
    assert.equal(await dateRange.inputValue(), 'custom', 'Keyboard selection should choose Custom');
    await superPage.keyboard.press('Enter');
    await superPage.keyboard.press('Escape');
    await superPage.locator('.analytics-custom-range:not([hidden])').waitFor();
    assert.equal(analyticsRequests.length, beforeCustomSelect, 'Selecting Custom must not send a report request');
    const activeAnalyticsControl = () => superPage.evaluate(() => document.activeElement.id);
    const tabToAnalyticsControl = async controlId => {
      const path = [];
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if (await activeAnalyticsControl() === controlId) return path;
        await superPage.keyboard.press('Tab');
        path.push(await activeAnalyticsControl());
      }
      assert.fail(`Keyboard Tab did not reach ${controlId}: ${path.join(' → ')}`);
    };
    const rangeToStartPath = await tabToAnalyticsControl('analytics-start-date');
    assert.ok(rangeToStartPath.length > 0, 'Keyboard navigation should leave the native range select');
    await tabToAnalyticsControl('analytics-apply-range');
    await superPage.keyboard.press('Enter');
    assert.equal(analyticsRequests.length, beforeCustomSelect, 'Incomplete custom dates must not send a report request');
    assert.equal(await startInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await startInput.getAttribute('aria-describedby'), 'analytics-start-date-error');
    assert.equal(await activeAnalyticsControl(), 'analytics-start-date');

    const applyCustomFromKeyboard = async (startDate, endDate) => {
      assert.equal(await activeAnalyticsControl(), 'analytics-start-date',
        'The validation response should focus the first date field');
      await superPage.keyboard.type('03072026');
      assert.equal(await startInput.inputValue(), startDate, 'Keyboard input should complete the native start date');
      await tabToAnalyticsControl('analytics-end-date');
      await superPage.keyboard.type('03092026');
      assert.equal(await endInput.inputValue(), endDate, 'Keyboard input should complete the native end date');
      await tabToAnalyticsControl('analytics-apply-range');
      const responsePromise = superPage.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
          url.searchParams.get('range') === 'custom' && url.searchParams.get('startDate') === startDate &&
          url.searchParams.get('endDate') === endDate && response.status() === 200;
      });
      await superPage.keyboard.press('Enter');
      const response = await responsePromise;
      const data = await response.json();
      await waitForApplied(superPage);
      assert.equal(await superPage.evaluate(() => document.activeElement.id), 'analytics-apply-range',
        'Keyboard Apply keeps focus on its stable control after a successful render');
      return data;
    };

    const applyCustomWithFilledValues = async (startDate, endDate) => {
      await startInput.fill(startDate);
      await endInput.fill(endDate);
      const responsePromise = superPage.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
          url.searchParams.get('range') === 'custom' && url.searchParams.get('startDate') === startDate &&
          url.searchParams.get('endDate') === endDate && response.status() === 200;
      });
      await apply.click();
      const response = await responsePromise;
      const data = await response.json();
      await waitForApplied(superPage);
      return data;
    };

    const multiDay = await applyCustomFromKeyboard('2026-03-07', '2026-03-09');
    await assertBusinessRange(superPage, multiDay, '2026-03-07', '2026-03-09', 71);
    assertCurrentMetricsEqual(initialReport, multiDay);
    await scan(superPage, axeSource, args.artifactRoot, report, 'desktop', 'analytics-custom-dst-multi-day');

    const sameDay = await applyCustomWithFilledValues('2026-11-01', '2026-11-01');
    await assertBusinessRange(superPage, sameDay, '2026-11-01', '2026-11-01', 25);
    assertCurrentMetricsEqual(initialReport, sameDay);
    await scan(superPage, axeSource, args.artifactRoot, report, 'desktop', 'analytics-custom-dst-same-day');

    await startInput.fill('2026-11-10');
    await endInput.fill('2026-11-11');
    const previousAppliedSummary = await superPage.locator('.analytics-range-summary').textContent();
    const beforePendingScope = analyticsRequests.length;
    const selectedLibraryResponsePromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('scope') === '2' && url.searchParams.get('range') === 'custom' &&
        url.searchParams.get('startDate') === '2026-11-01' && url.searchParams.get('endDate') === '2026-11-01' &&
        response.status() === 200;
    });
    await superPage.locator('#analytics-scope').selectOption('2');
    const selectedLibraryReport = await (await selectedLibraryResponsePromise).json();
    await waitForApplied(superPage);
    assert.ok(analyticsRequests.length > beforePendingScope);
    assert.equal(await startInput.inputValue(), '2026-11-10');
    assert.equal(await endInput.inputValue(), '2026-11-11');
    assert.notEqual(await superPage.locator('.analytics-range-summary').textContent(), previousAppliedSummary);
    await assertBusinessRange(superPage, selectedLibraryReport, '2026-11-01', '2026-11-01', 25);

    const selectedPresetPromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('scope') === '2' && url.searchParams.get('range') === 'last90' && response.status() === 200;
    });
    await dateRange.selectOption('last90');
    const selectedPreset = await (await selectedPresetPromise).json();
    await waitForApplied(superPage);
    const last90Summary = await superPage.locator('.analytics-range-summary').textContent();
    const presetUrl = analyticsRequests.at(-1);
    assert.equal(presetUrl.searchParams.has('startDate'), false);
    assert.equal(presetUrl.searchParams.has('endDate'), false);
    const beforeReturningCustom = analyticsRequests.length;
    await dateRange.selectOption('custom');
    assert.equal(analyticsRequests.length, beforeReturningCustom, 'Returning to Custom preserves drafts without fetching');
    assert.equal(await startInput.inputValue(), '2026-11-10');
    assert.equal(await endInput.inputValue(), '2026-11-11');
    await assertReportMetrics(superPage, selectedPreset);

    await startInput.fill('2026-11-11');
    await endInput.fill('2026-11-10');
    const beforeReversedApply = analyticsRequests.length;
    await apply.focus(); await superPage.keyboard.press('Enter');
    assert.equal(analyticsRequests.length, beforeReversedApply, 'Reversed dates must fail before request dispatch');
    assert.equal(await endInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await superPage.evaluate(() => document.activeElement.id), 'analytics-end-date');
    assert.match(await superPage.locator('#analytics-end-date-error').textContent(), /on or after/);
    await scan(superPage, axeSource, args.artifactRoot, report, 'desktop', 'analytics-custom-invalid');

    await startInput.fill('2026-11-10');
    await endInput.fill('2026-11-11');
    failNextCustomRequest = true;
    const failedRequest = superPage.waitForEvent('requestfailed', request =>
      request.url().includes('/api/asap/staff/analytics') && request.url().includes('startDate=2026-11-10'));
    await apply.focus(); await superPage.keyboard.press('Enter');
    await failedRequest;
    const retry = superPage.getByRole('button', { name: 'Retry report', exact: true });
    await retry.waitFor({ state: 'visible' });
    assert.equal(await superPage.locator('.analytics-range-summary').textContent(), last90Summary,
      'A pre-dispatch failure keeps the last successful report summary');
    await scan(superPage, axeSource, args.artifactRoot, report, 'desktop', 'analytics-custom-failed');
    const retryResponsePromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('scope') === '2' && url.searchParams.get('range') === 'custom' &&
        url.searchParams.get('startDate') === '2026-11-10' && url.searchParams.get('endDate') === '2026-11-11' &&
        response.status() === 200;
    });
    await retry.click();
    const retried = await (await retryResponsePromise).json();
    await waitForApplied(superPage);
    await assertBusinessRange(superPage, retried, '2026-11-10', '2026-11-11', 48);

    await startInput.fill('2026-11-12');
    await endInput.fill('2026-11-13');
    const customInvalidScopePromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/asap/staff/analytics' && url.searchParams.get('scope') === '82' &&
        url.searchParams.get('range') === 'custom' && response.status() === 400;
    });
    const allCustomRecoveryPromise = superPage.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/asap/staff/analytics' && url.searchParams.get('scope') === 'all' &&
        url.searchParams.get('range') === 'custom' && url.searchParams.get('startDate') === '2026-11-10' &&
        url.searchParams.get('endDate') === '2026-11-11' && response.status() === 200;
    });
    await superPage.locator('#analytics-scope').selectOption('82');
    const [, customRecoveryResponse] = await Promise.all([customInvalidScopePromise, allCustomRecoveryPromise]);
    const customRecoveredReport = await customRecoveryResponse.json();
    await waitForApplied(superPage);
    assert.equal(await superPage.locator('#analytics-scope').inputValue(), 'all');
    assert.equal(await dateRange.inputValue(), 'custom');
    assert.equal(await startInput.inputValue(), '2026-11-12');
    assert.equal(await endInput.inputValue(), '2026-11-13');
    await assertBusinessRange(superPage, customRecoveredReport, '2026-11-10', '2026-11-11', 48);
    assertCurrentMetricsEqual(initialReport, customRecoveredReport);
    await scan(superPage, axeSource, args.artifactRoot, report, 'desktop', 'analytics-custom-recovery');
    assert.equal(invalidCustomScopeInjected, true);
    assert.equal(allScopeRecoveryRequests, 1, 'Analytics invalid_scope recovery must issue one all-scope request');

    assert.deepEqual(superErrors, [], `Super-admin Analytics raised a browser error: ${superErrors.join('; ')}`);
    assert.equal(superContextState.traffic.externalRequests, 0, 'Super-admin Analytics requested an external asset');
  } finally {
    await superContextState.context.close();
  }

  const staffContextState = await createContext(
    browser,
    { width: 390, height: 844 },
    args.baseOrigin,
    args.staffIdentity,
    { timezoneId: 'America/Los_Angeles' }
  );
  const staffPage = await staffContextState.context.newPage();
  const staffErrors = [];
  staffPage.on('pageerror', error => staffErrors.push(error.message)); rejectNativeDialogs(staffPage, staffErrors);
  try {
    const mobileAnalyticsRequests = [];
    staffPage.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname === '/api/asap/staff/analytics') mobileAnalyticsRequests.push(url);
    });
    await staffPage.goto(`${args.baseOrigin}/staff/?stage=analytics`);
    await staffPage.locator('#analytics-container .analytics-shell').waitFor();
    await waitForApplied(staffPage);
    assert.equal(await staffPage.evaluate(() => document.activeElement.id), 'analytics-title');
    assert.equal(await staffPage.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'America/Los_Angeles');
    assert.equal(await staffPage.locator('#analytics-scope').count(), 0);
    assert.equal(await staffPage.locator('#analytics-date-range').inputValue(), 'lastMonth');
    assert.match(await staffPage.locator('.analytics-range-summary').textContent(), /Test Library/);
    await Promise.all([
      staffPage.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' &&
          url.pathname === '/api/asap/staff/analytics' &&
          url.searchParams.get('range') === 'last90';
      }),
      staffPage.locator('#analytics-date-range').selectOption('last90')
    ]);
    await waitForApplied(staffPage);
    assert.equal(await staffPage.locator('#analytics-date-range').inputValue(), 'last90');
    assert.match(await staffPage.locator('.analytics-range-summary').textContent(), /Test Library/);
    await scan(staffPage, axeSource, args.artifactRoot, report, 'mobile', 'analytics-library-staff');

    await staffPage.locator('#analytics-date-range').selectOption('custom');
    await staffPage.locator('.analytics-custom-range:not([hidden])').waitFor();
    await scan(staffPage, axeSource, args.artifactRoot, report, 'mobile', 'analytics-library-custom-editor');
    const mobileStart = staffPage.locator('#analytics-start-date');
    const mobileEnd = staffPage.locator('#analytics-end-date');
    await mobileStart.fill('2026-11-01');
    await mobileEnd.fill('2026-11-01');
    const mobileSameDayResponsePromise = staffPage.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/asap/staff/analytics' &&
        url.searchParams.get('range') === 'custom' && url.searchParams.get('startDate') === '2026-11-01' &&
        url.searchParams.get('endDate') === '2026-11-01' && response.status() === 200;
    });
    await staffPage.locator('#analytics-apply-range').focus();
    await staffPage.keyboard.press('Enter');
    const mobileSameDay = await (await mobileSameDayResponsePromise).json();
    await waitForApplied(staffPage);
    assert.equal(mobileAnalyticsRequests.at(-1).searchParams.get('scope'), '2',
      'Ordinary staff reports remain scoped to their own library');
    await assertBusinessRange(staffPage, mobileSameDay, '2026-11-01', '2026-11-01', 25);
    await scan(staffPage, axeSource, args.artifactRoot, report, 'mobile', 'analytics-library-custom-same-day');
    assert.deepEqual(staffErrors, [], `Library-staff Analytics raised a browser error: ${staffErrors.join('; ')}`);
    assert.equal(staffContextState.traffic.externalRequests, 0, 'Library-staff Analytics requested an external asset');
  } finally {
    await staffContextState.context.close();
  }

  const analyticsNativeZoom = await verifyStaffAnalyticsNativeZoom({
    baseURL: args.baseOrigin,
    artifacts: args.artifactRoot,
    headers: {
      'X-ASAP-Test-Staff-Id': args.superIdentity.staffId,
      'X-ASAP-Test-Tenant-Id': args.superIdentity.tenantId,
      'X-ASAP-Test-Staff-Email': args.superIdentity.email
    }
  });

  report.analytics = {
    desktopSuperAdminScope: 'all',
    desktopRange: 'last90',
    invalidScopeRecovery: true,
    allScopeRecoveryRequests: 1,
    mobileLibraryOnly: true,
    browserTimezone: 'America/Los_Angeles',
    businessTimezone: 'America/New_York',
    appliedMetricsMatchEndpoint: true,
    currentMetricsUnchangedAcrossRanges: true,
    customMultiDayDstHours: 71,
    customSameDayDstHours: 25,
    incompleteDraftNoDispatch: true,
    scopeKeepsAppliedDatesAndDraft: true,
    presetOmitsCustomDates: true,
    keyboardApplyAndValidationFocus: true,
    keyboardOnlyCustomApply: true,
    preDispatchFailureRetry: true,
    customInvalidScopeRecovery: true,
    mobileCustomSameDay: true,
    nativeZoom: analyticsNativeZoom
  };
}

async function runStaleAssignmentCandidates(browser, args, report) {
  const { context, traffic } = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  const assignmentPosts = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname.endsWith('/assign')) assignmentPosts.push(url.pathname);
  });
  try {
    const candidatesResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/assignment-candidates?libraryOrgId=2`
    );
    assert.equal(candidatesResponse.status(), 200, await candidatesResponse.text());
    const candidatePayload = await candidatesResponse.json();
    const cases = [
      {
        name: 'title request',
        aId: args.staleTitleAId,
        bId: args.staleTitleBId,
        pageUrl: `${args.baseOrigin}/staff/?request=${args.staleTitleAId}`,
        apiPath: id => `/api/asap/staff/title-requests/${id}`,
        assignPath: id => `/api/asap/staff/title-requests/${id}/assign`,
        openLabel: id => `Open request ${id}`,
        pickerLabel: 'Assign to staff member',
        kicker: id => `Request ${id}`
      },
      {
        name: 'additional copy',
        aId: args.staleCopyAId,
        bId: args.staleCopyBId,
        pageUrl: `${args.baseOrigin}/staff/?stage=additional_copies&request=${args.staleCopyAId}`,
        apiPath: id => `/api/asap/staff/additional-copies/${id}`,
        assignPath: id => `/api/asap/staff/additional-copies/${id}/assign`,
        openLabel: id => `Open additional-copy task ${id}: Open details`,
        pickerLabel: 'Assign additional-copy task',
        kicker: id => `Additional copy ${id}`
      }
    ];

    for (const scenario of cases) {
      await page.goto(scenario.pageUrl);
      await page.locator('#request-dialog[open]').waitFor();
      await page.locator('#request-dialog-kicker').filter({ hasText: scenario.kicker(scenario.aId) }).waitFor();
      const beforeAResponse = await context.request.get(`${args.baseOrigin}${scenario.apiPath(scenario.aId)}`);
      assert.equal(beforeAResponse.status(), 200, await beforeAResponse.text());
      const beforeA = await beforeAResponse.json();

      const delayed = await delayNextCandidateResponse(page, candidatePayload);
      await revealRequestActions(page);
      await page.getByRole('button', { name: 'Assign', exact: true }).click();
      await delayed.requested;
      await page.keyboard.press('Escape');
      await page.locator('#request-dialog').waitFor({ state: 'hidden' });
      await page.locator(scenario.name === 'title request'
        ? `a.grid-open[data-request-id="${scenario.bId}"]`
        : `button.grid-open[aria-label="${scenario.openLabel(scenario.bId)}"]`).click();
      await page.locator('#request-dialog[open]').waitFor();
      await page.locator('#request-dialog-kicker').filter({ hasText: scenario.kicker(scenario.bId) }).waitFor();
      delayed.release();
      await delayed.completed;
      await page.waitForTimeout(50);
      assert.equal(
        await page.getByLabel(scenario.pickerLabel).count(),
        0,
        `Delayed ${scenario.name} A picker attached to B dialog`
      );
      await delayed.dispose();

      const unchangedAResponse = await context.request.get(`${args.baseOrigin}${scenario.apiPath(scenario.aId)}`);
      assert.equal(unchangedAResponse.status(), 200, await unchangedAResponse.text());
      const unchangedA = await unchangedAResponse.json();
      assert.equal(unchangedA.version, beforeA.version, `${scenario.name} A rowversion changed`);
      assert.equal(unchangedA.claimedByStaffUserId, beforeA.claimedByStaffUserId, `${scenario.name} A claimant changed`);

      await revealRequestActions(page);
      await page.getByRole('button', { name: 'Assign', exact: true }).click();
      const assignment = page.getByLabel(scenario.pickerLabel);
      await assignment.waitFor({ state: 'visible' });
      await assignment.locator(`option[value="${args.staffIdentity.staffId}"]`).waitFor({ state: 'attached' });
      await assignment.selectOption(args.staffIdentity.staffId);
      const expectedPost = scenario.assignPath(scenario.bId);
      const [assignedResponse] = await Promise.all([
        page.waitForResponse(response =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === expectedPost),
        assignment.locator('xpath=ancestor::form').getByRole('button', { name: 'Assign', exact: true }).click()
      ]);
      assert.equal(assignedResponse.status(), 200, await assignedResponse.text());
      await page.getByText('Claimed by Browser Staff', { exact: true }).waitFor();

      const assignedBResponse = await context.request.get(`${args.baseOrigin}${scenario.apiPath(scenario.bId)}`);
      assert.equal(assignedBResponse.status(), 200, await assignedBResponse.text());
      assert.equal((await assignedBResponse.json()).claimedByStaffUserId, args.staffIdentity.staffId);
      const finalAResponse = await context.request.get(`${args.baseOrigin}${scenario.apiPath(scenario.aId)}`);
      const finalA = await finalAResponse.json();
      assert.equal(finalA.version, beforeA.version, `${scenario.name} A changed after B assignment`);
      assert.equal(finalA.claimedByStaffUserId, beforeA.claimedByStaffUserId, `${scenario.name} A was assigned`);
      assert.equal(assignmentPosts.includes(scenario.assignPath(scenario.aId)), false, `${scenario.name} A received an assignment POST`);
      assert.equal(assignmentPosts.filter(pathname => pathname === expectedPost).length, 1);
      await page.getByRole('button', { name: 'Close request details' }).click();
      await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    }

    report.staleAssignmentCandidates = {
      titleRequestBOnly: true,
      additionalCopyBOnly: true
    };
    assert.deepEqual(errors, [], `Stale candidate browser flow raised an error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Stale candidate browser flow requested an external asset');
  } finally {
    await context.close();
  }
}

async function runOrdinaryTitleAssignment(browser, args, report) {
  const completed = {};
  for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const { context, traffic } = await createContext(browser, viewport, args.baseOrigin, args.staffIdentity);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
    try {
      await page.goto(`${args.baseOrigin}/staff/?request=${args.staleTitleAId}`);
      await page.locator('#request-dialog[open]').waitFor();
      await page.locator('#request-dialog-kicker').filter({ hasText: `Request ${args.staleTitleAId}` }).waitFor();

      const managementResponse = await context.request.get(`${args.baseOrigin}/api/asap/staff/users?orgId=2`);
      assert.equal(managementResponse.status(), 403, `${name} ordinary staff gained Staff Access list permission`);
      const candidatesResponse = await context.request.get(
        `${args.baseOrigin}/api/asap/staff/assignment-candidates?libraryOrgId=2`
      );
      assert.equal(candidatesResponse.status(), 200, await candidatesResponse.text());
      const candidates = (await candidatesResponse.json()).candidates;
      const candidateById = new Map(candidates.map(candidate => [candidate.id, candidate]));
      assert.ok(candidateById.has(args.invalidClaimantId), `${name} same-library peer was omitted`);
      assert.ok(candidateById.has(args.superIdentity.staffId), `${name} system super-admin was omitted`);
      assert.equal(candidateById.has(args.foreignStaffId), false, `${name} foreign staff candidate leaked`);

      await revealRequestActions(page);
      const assignButton = page.getByRole('button', { name: 'Assign', exact: true });
      await assignButton.waitFor({ state: 'visible' });
      for (const assigneeId of [args.invalidClaimantId, args.superIdentity.staffId]) {
        await revealRequestActions(page);
        await assignButton.click();
        const picker = page.getByLabel('Assign to staff member');
        await picker.waitFor({ state: 'visible' });
        await picker.locator(`option[value="${args.invalidClaimantId}"]`).waitFor({ state: 'attached' });
        await picker.locator(`option[value="${args.superIdentity.staffId}"]`).waitFor({ state: 'attached' });
        const optionIds = await picker.locator('option').evaluateAll(options => options.map(option => option.value));
        assert.equal(optionIds.includes(args.foreignStaffId), false, `${name} title picker leaked foreign staff`);
        await picker.selectOption(assigneeId);
        const [response] = await Promise.all([
          page.waitForResponse(candidate =>
            candidate.request().method() === 'POST' &&
            new URL(candidate.url()).pathname === `/api/asap/staff/title-requests/${args.staleTitleAId}/assign`),
          picker.locator('xpath=ancestor::form').getByRole('button', { name: 'Assign', exact: true }).click()
        ]);
        assert.equal(response.status(), 200, await response.text());
        await page.getByText(`Claimed by ${candidateById.get(assigneeId).displayName}`, { exact: true }).waitFor();
      }

      completed[name] = true;
      assert.deepEqual(errors, [], `${name} ordinary title assignment raised a browser error: ${errors.join('; ')}`);
      assert.equal(traffic.externalRequests, 0, `${name} ordinary title assignment requested an external asset`);
    } finally {
      await context.close();
    }
  }
  report.ordinaryTitleAssignment = completed;
}

async function runStaleMutationCompletions(browser, args, report) {
  const { context, traffic } = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    const candidateResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/assignment-candidates?libraryOrgId=2`
    );
    assert.equal(candidateResponse.status(), 200, await candidateResponse.text());
    const candidatePayload = await candidateResponse.json();

    const scenario = (type, id) => type === 'additional_copy'
      ? {
          apiPath: `/api/asap/staff/additional-copies/${id}`,
          openLabel: `Open additional-copy task ${id}: Open details`,
          kicker: `Additional copy ${id}`,
          picker: 'Assign additional-copy task',
          listPath: '/api/asap/staff/additional-copies',
          claimFilter: '#additional-copy-claim-filter'
        }
      : {
          apiPath: `/api/asap/staff/title-requests/${id}`,
          openLabel: `Open request ${id}`,
          kicker: `Request ${id}`,
          picker: 'Assign to staff member',
          listPath: titleQueuePath,
          claimFilter: '#claim-filter'
        };

    async function holdCurrentB(type, id, mutation) {
      const target = scenario(type, id);
      const originalUrl = page.url();
      const originalKicker = await page.locator('#request-dialog-kicker').textContent();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#request-dialog').isVisible(), true,
        'Escape must keep a consequential in-flight action visible until its result arrives');
      await page.locator('[data-view="profile"]').evaluate(node => node.click());
      assert.equal(page.url(), originalUrl, 'Unresolved mutations must block top-level navigation');
      assert.equal(await page.locator('#request-dialog-kicker').textContent(), originalKicker);
      const accepted = await mutation.accepted;
      // Once the POST is authoritative, its later queue refresh may complete after
      // navigating to B. Keep that real stale-completion boundary under test.
      const followup = accepted.status < 400
        ? await delayNextServerResponse(page, type === 'additional_copy' ? 'GET' : 'POST', target.listPath) : null;
      mutation.release();
      await mutation.completed;
      if (followup) await followup.accepted;
      else await page.locator('#app-status').filter({ hasText: /The task changed.*Reload before continuing/i }).waitFor();
      if (await page.locator('#request-dialog').isVisible()) {
        await page.getByRole('button', { name: 'Close request details' }).click();
      }
      await page.locator('#request-dialog').waitFor({ state: 'hidden' });
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('request'));
      if (type === 'additional_copy' &&
          await page.locator('[data-copy-status="closed"]').getAttribute('aria-selected') === 'true') {
        await page.locator('[data-copy-status="open"]').evaluate(node => node.click());
      }
      await page.locator(target.claimFilter).selectOption('all');
      const detailResponse = page.waitForResponse(response => response.request().method() === 'GET' &&
        new URL(response.url()).pathname === target.apiPath);
      await page.locator(type === 'additional_copy'
        ? `button.grid-open[aria-label="${target.openLabel}"]` : `a.grid-open[data-request-id="${id}"]`).evaluate(node => node.click());
      await detailResponse;
      await page.locator('#request-dialog-kicker').filter({ hasText: target.kicker }).waitFor();
      if (type === 'title_request') {
        await page.locator('#request-dialog .patron-context .detail-grid > div')
          .filter({ has: page.locator('dt', { hasText: /^Patron$/ }) }).locator('dd a').waitFor();
        assert.equal(await page.locator('#request-dialog .polaris-edit-tools a[href*="/patron/"]').count(), 0,
          'Title details do not duplicate patron navigation in the editor.');
        // Upper snapshot links can precede the accepted asynchronous research row.
        // Settle that legitimate update before capturing B's exact stale-result oracle.
        await page.locator('#request-dialog .research-links').getByRole('link', { name: 'Browser vendor', exact: true }).waitFor();
      }
      const beforeResponse = await context.request.get(`${args.baseOrigin}${target.apiPath}`);
      assert.equal(beforeResponse.status(), 200, await beforeResponse.text());
      const before = await beforeResponse.json();
      await page.waitForFunction(expectedClaim =>
        document.querySelector('#request-dialog-body')?.textContent.includes(expectedClaim),
      before.claimedByDisplayName ? `Claimed by ${before.claimedByDisplayName}` : 'Unclaimed');
      const visible = {
        title: await page.locator('#request-dialog-title').textContent(),
        kicker: await page.locator('#request-dialog-kicker').textContent(),
        body: await page.locator('#request-dialog-body').textContent(),
        url: page.url()
      };
      const candidates = await delayNextCandidateResponse(page, candidatePayload);
      await revealRequestActions(page);
      await page.getByRole('button', { name: 'Assign', exact: true }).click();
      await candidates.requested;
      visible.status = await page.locator('#app-status').textContent();
      return { target, before, visible, candidates, followup };
    }

    async function releaseMutationWithBPending(mutation, heldB) {
      try {
        mutation.release();
        await mutation.completed;
        if (heldB.followup) {
          heldB.followup.release();
          await heldB.followup.completed;
        }
        await page.waitForTimeout(100);
        assert.equal(await page.locator('#request-dialog').getAttribute('open'), '');
        assert.equal(await page.locator('#request-dialog-title').textContent(), heldB.visible.title);
        assert.equal(await page.locator('#request-dialog-kicker').textContent(), heldB.visible.kicker);
        assert.equal(await page.locator('#request-dialog-body').textContent(), heldB.visible.body);
        assert.equal(await page.locator('#app-status').textContent(), heldB.visible.status);
        assert.equal(page.url(), heldB.visible.url);
        const afterResponse = await context.request.get(`${args.baseOrigin}${heldB.target.apiPath}`);
        assert.equal(afterResponse.status(), 200, await afterResponse.text());
        const after = await afterResponse.json();
        assert.equal(after.version, heldB.before.version);
        assert.equal(after.claimedByStaffUserId, heldB.before.claimedByStaffUserId);
      } finally {
        heldB.candidates.release();
        await heldB.candidates.completed.catch(() => {});
        await heldB.candidates.dispose();
        mutation.release();
        await mutation.dispose();
        if (heldB.followup) {
          heldB.followup.release();
          await heldB.followup.dispose();
        }
      }
      await page.getByLabel(heldB.target.picker).waitFor({ state: 'visible' });
    }

    const copyPage = id => `${args.baseOrigin}/staff/?stage=additional_copies&request=${id}`;

    await page.goto(copyPage(args.staleCopyAId));
    await page.locator('#request-dialog-kicker').filter({ hasText: `Additional copy ${args.staleCopyAId}` }).waitFor();
    const staleCopyResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.staleCopyAId}`
    );
    const staleCopy = await staleCopyResponse.json();
    const externalClaim = await mutate(
      context,
      args.baseOrigin,
      `/api/asap/staff/additional-copies/${args.staleCopyAId}/claim`,
      { version: staleCopy.version }
    );
    assert.equal(externalClaim.status(), 200, await externalClaim.text());
    const externallyClaimed = await externalClaim.json();
    let delayedMutation = await delayNextServerResponse(
      page,
      'POST',
      `/api/asap/staff/additional-copies/${args.staleCopyAId}/claim`
    );
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    assert.equal((await delayedMutation.accepted).status, 409);
    let heldB = await holdCurrentB('additional_copy', args.staleCopyBId, delayedMutation);
    await releaseMutationWithBPending(delayedMutation, heldB);
    const conflictedAResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.staleCopyAId}`
    );
    const conflictedA = await conflictedAResponse.json();
    assert.equal(conflictedA.version, externallyClaimed.version);
    assert.equal(conflictedA.claimedByStaffUserId, args.superIdentity.staffId);

    await page.goto(copyPage(args.staleCopyAId));
    delayedMutation = await delayNextServerResponse(
      page,
      'POST',
      `/api/asap/staff/additional-copies/${args.staleCopyAId}/close`
    );
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Close task' }).click(), dialog => dialog.accept());
    assert.equal((await delayedMutation.accepted).status, 200);
    heldB = await holdCurrentB('additional_copy', args.staleCopyBId, delayedMutation);
    await releaseMutationWithBPending(delayedMutation, heldB);
    const closedAResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.staleCopyAId}`
    );
    assert.equal((await closedAResponse.json()).status, 'closed');

    await page.goto(copyPage(args.staleCopyAId));
    delayedMutation = await delayNextServerResponse(
      page,
      'DELETE',
      `/api/asap/staff/additional-copies/${args.staleCopyAId}`
    );
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Permanently delete task' }).click(), dialog => dialog.accept());
    assert.equal((await delayedMutation.accepted).status, 200);
    heldB = await holdCurrentB('additional_copy', args.staleCopyBId, delayedMutation);
    await releaseMutationWithBPending(delayedMutation, heldB);
    const deletedAResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.staleCopyAId}`
    );
    assert.equal(deletedAResponse.status(), 404);

    await page.goto(`${args.baseOrigin}/staff/?request=${args.staleTitleAId}`);
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    const titlePicker = page.getByLabel('Assign to staff member');
    await titlePicker.waitFor({ state: 'visible' });
    await titlePicker.selectOption(args.invalidClaimantId);
    delayedMutation = await delayNextServerResponse(
      page,
      'POST',
      `/api/asap/staff/title-requests/${args.staleTitleAId}/assign`
    );
    await titlePicker.locator('xpath=ancestor::form').getByRole('button', { name: 'Assign', exact: true }).click();
    assert.equal((await delayedMutation.accepted).status, 200);
    heldB = await holdCurrentB('title_request', args.staleTitleBId, delayedMutation);
    await releaseMutationWithBPending(delayedMutation, heldB);
    const assignedTitleAResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.staleTitleAId}`
    );
    const assignedTitleA = await assignedTitleAResponse.json();
    assert.equal(assignedTitleA.claimedByStaffUserId, args.invalidClaimantId);
    const forgedTitleUnclaim = await mutate(context, args.baseOrigin,
      `/api/asap/staff/title-requests/${args.staleTitleAId}/unclaim`,
      { version: assignedTitleA.version });
    assert.equal(forgedTitleUnclaim.status(), 403, await forgedTitleUnclaim.text());
    const { context: ordinaryTitleContext } = await createContext(
      browser, { width: 1280, height: 900 }, args.baseOrigin, args.staffIdentity);
    try {
      const forbidden = await mutate(ordinaryTitleContext, args.baseOrigin,
        `/api/asap/staff/title-requests/${args.staleTitleAId}/clear-claim`,
        { version: assignedTitleA.version });
      assert.equal(forbidden.status(), 403, await forbidden.text());
    } finally {
      await ordinaryTitleContext.close();
    }
    await page.goto(`${args.baseOrigin}/staff/?request=${args.staleTitleAId}`);
    await revealRequestActions(page);
    const titleClear = page.getByRole('button', { name: 'Clear claim' });
    await titleClear.waitFor();
    let titleClearPosts = 0;
    const observeTitleClear = request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname ===
          `/api/asap/staff/title-requests/${args.staleTitleAId}/clear-claim`) titleClearPosts++;
    };
    page.on('request', observeTitleClear);
    await titleClear.click();
    const titleClearReview = page.locator('#request-dialog .request-workflow-panel .action-choice');
    await titleClearReview.waitFor();
    assert.match(await titleClearReview.textContent(), /become unclaimed/);
    assert.equal(titleClearPosts, 0, 'Opening Clear claim review does not dispatch a mutation.');
    const titleClearResponse = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/asap/staff/title-requests/${args.staleTitleAId}/clear-claim`);
    await titleClearReview.getByRole('button', { name: 'Clear claim', exact: true }).click();
    assert.equal((await titleClearResponse).status(), 200);
    assert.equal(titleClearPosts, 1, 'Explicit Clear claim approval dispatches exactly once.');
    page.off('request', observeTitleClear);
    await page.locator('#request-dialog .detail-meta').filter({ hasText: 'Unclaimed' }).waitFor();
    await page.getByRole('tab', { name: 'Activity', exact: true }).click();
    await page.locator('#request-dialog .request-activity').filter({
      hasText: `Administrator cleared ${assignedTitleA.claimedByDisplayName}'s claim.`
    }).waitFor();
    const repeatedTitleClear = await mutate(context, args.baseOrigin,
      `/api/asap/staff/title-requests/${args.staleTitleAId}/clear-claim`,
      { version: assignedTitleA.version });
    assert.equal(repeatedTitleClear.status(), 409, await repeatedTitleClear.text());

    const createSourceResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.staleCreateSourceId}`);
    assert.equal(createSourceResponse.status(), 200);
    const createSource = await createSourceResponse.json();
    let staleCreateSubmissions = 0;
    const countStaleCreate = request => {
      if (request.method() === 'POST' && request.url().endsWith(`/title-requests/${args.staleCreateSourceId}/additional-copy`)) {
        staleCreateSubmissions += 1;
      }
    };
    page.on('request', countStaleCreate);
    for (const exit of ['back', 'top-level']) {
      await page.goto(`${args.baseOrigin}/staff/?stage=${createSource.status}&scope=all`);
      await waitForTitleGrid(page);
      await page.locator('#claim-filter').selectOption('all');
      await page.getByRole('link', { name: `Open request ${args.staleCreateSourceId}:`, exact: false }).click();
      await revealRequestActions(page);
      await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
      await page.locator('#additional-copy-create-dialog[open]').waitFor();
      if (exit === 'back') await page.goBack();
      else await page.evaluate(() => document.querySelector('[data-view="profile"]').click());
      await page.locator('#additional-copy-create-dialog').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#request-dialog').isVisible(), false);
      assert.equal(await page.locator('#request-dialog-body').evaluate(node => node.childElementCount), 0);
      await page.evaluate(() => document.querySelector('#additional-copy-create-form')
        .dispatchEvent(new Event('submit', { cancelable: true })));
      await page.waitForTimeout(50);
      assert.equal(staleCreateSubmissions, 0, 'a closed child dialog cannot dispatch a stale creation');
    }
    page.off('request', countStaleCreate);
    await page.goto(`${args.baseOrigin}/staff/?request=${args.staleCreateSourceId}`);
    const copyRecoveryIdentity = await page.evaluate(async () => {
      const { staff } = await (await fetch('/api/asap/staff/session')).json();
      const { copyCreationStorageKey } = await import('/staff/js/copy-creation.js');
      const { actorKey } = await import('/staff/js/session-identity.js');
      return { storageKey: copyCreationStorageKey(staff), actorKey: actorKey(staff) };
    });
    const copyRecoveryKey = copyRecoveryIdentity.storageKey;
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    await page.locator('#additional-copy-create-dialog[open]').waitFor();
    await page.locator('#additional-copy-reminder').uncheck();
    const createPath = `**/api/asap/staff/title-requests/${args.staleCreateSourceId}/additional-copy`;
    const noCommitCreate = route => route.fulfill({ status: 503, contentType: 'application/json',
      body: JSON.stringify({ code: 'notification_dependency_unavailable',
        message: 'Reminder configuration is temporarily unavailable. The task was not changed.' }) });
    await page.route(createPath, noCommitCreate);
    await page.getByRole('button', { name: 'Create task' }).click();
    await page.locator('#app-status').filter({ hasText: /The task was not changed/ }).waitFor();
    assert.equal(await page.evaluate(key => window.sessionStorage.getItem(key), copyRecoveryKey), null,
      'a definitive pre-mutation dependency error clears the pending attempt marker');
    assert.equal(await page.getByRole('button', { name: 'Create task' }).isEnabled(), true);
    await page.unroute(createPath, noCommitCreate);
    delayedMutation = await delayNextServerResponse(
      page,
      'POST',
      `/api/asap/staff/title-requests/${args.staleCreateSourceId}/additional-copy`
    );
    await page.getByRole('button', { name: 'Create task' }).click();
    const acceptedCreate = await delayedMutation.accepted;
    assert.equal(acceptedCreate.status, 200);
    const sourceDetail = await page.locator('#request-dialog .edit-form').elementHandle();
    const pendingAttempt = await page.evaluate(key =>
      JSON.parse(window.sessionStorage.getItem(key)), copyRecoveryKey);
    assert.equal(pendingAttempt.actorKey, copyRecoveryIdentity.actorKey, 'durable evidence captures the full session actor');
    assert.equal(pendingAttempt.sourceId, String(args.staleCreateSourceId),
      'the original source version must be saved before the task request is dispatched');
    const createdId = acceptedCreate.json.additionalCopyRequest.id;
    const createdCounts = nextCopyCounts(page);
    await page.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await page.locator('#additional-copy-create-dialog').isVisible(), true,
      'Cancel must retain an in-flight creation until the committed result is known');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#additional-copy-create-dialog').isVisible(), true,
      'Escape must retain an in-flight creation until the committed result is known');
    delayedMutation.release();
    await delayedMutation.completed;
    await delayedMutation.dispose();
    await page.locator('#app-status').filter({ hasText: `Additional-copy task ${createdId} created.` }).waitFor();
    await createdCounts();
    assert.equal(await page.evaluate(key => window.sessionStorage.getItem(key), copyRecoveryKey), null);
    await page.locator('#additional-copy-create-dialog').waitFor({ state: 'hidden' });
    const createdResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${createdId}`
    );
    assert.equal(createdResponse.status(), 200, await createdResponse.text());

    // The commit receipt precedes the authoritative parent refresh. Wait for
    // its old controls to retire before opening another child workflow.
    await page.waitForFunction(form => !form.isConnected, sourceDetail);
    await sourceDetail.dispose();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    await page.locator('#additional-copy-create-dialog[open]').waitFor();
    const uncertainPreview = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.staleCreateSourceId}/additional-copy`);
    assert.equal(uncertainPreview.status(), 200, await uncertainPreview.text());
    const uncertainSourceVersion = (await uncertainPreview.json()).version;
    let releaseOldCopyList;
    let oldCopyListReached;
    const oldCopyListAccepted = new Promise(resolve => { oldCopyListReached = resolve; });
    const oldCopyList = async route => {
      const held = new Promise(resolve => { releaseOldCopyList = resolve; });
      oldCopyListReached();
      await held;
      try {
        await route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ scope: 'all', status: 'open', items: [], availableLibraries: [] }) });
      } catch {
        // The mutation's uncertainty fence aborts this pre-mutation list request.
      }
    };
    await page.route(/\/api\/asap\/staff\/additional-copies\?/, oldCopyList);
    const oldListStarted = page.waitForRequest(candidate =>
      candidate.method() === 'GET' && /\/api\/asap\/staff\/additional-copies\?/.test(candidate.url()));
    await page.evaluate(() => document.querySelector('#refresh-additional-copies').click());
    await oldListStarted;
    await oldCopyListAccepted;
    const uncertainCreatePath = `**/api/asap/staff/title-requests/${args.staleCreateSourceId}/additional-copy`;
    const uncertainCreate = route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ committed: true, additionalCopyRequestId: '1', finalStatus: 'open' }) });
    await page.route(uncertainCreatePath, uncertainCreate);
    await page.getByRole('button', { name: 'Create task' }).click();
    await page.locator('#app-status').filter({ hasText: /Additional-copy creation could not be confirmed/ }).waitFor();
    await page.unroute(uncertainCreatePath, uncertainCreate);
    releaseOldCopyList();
    await page.unroute(/\/api\/asap\/staff\/additional-copies\?/, oldCopyList);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    assert.equal(await page.locator('#additional-copy-create-dialog').isVisible(), false,
      'an uncertain create cannot be retried from a fresh dialog before task-list refresh');
    await page.locator('#app-status').filter({ hasText: /Refresh the open additional-copy task list/ }).waitFor();
    await page.reload();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    assert.equal(await page.locator('#additional-copy-create-dialog').isVisible(), false,
      'an uncertain create remains blocked after a full page reload');
    await page.locator('#close-request').click();
    await page.waitForFunction(() => !new URL(location.href).searchParams.has('request'));
    await page.locator('.view-tab[data-view="additional-copies"]').click();
    await page.locator('[data-copy-status="closed"]').click();
    await page.locator('#refresh-additional-copies').click();
    await page.locator('.view-tab[data-view="queue"]').click();
    await page.locator('[data-status="hold_placed"]').click();
    await page.getByRole('link', { name: `Open request ${args.staleCreateSourceId}:`, exact: false }).click();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    await page.locator('#app-status').filter({ hasText: /Refresh the open additional-copy task list/ }).waitFor();
    assert.equal(await page.locator('#additional-copy-create-dialog').isVisible(), false,
      'the closed-task list cannot resolve an uncertain open-task creation');
    await page.locator('#close-request').click();
    await page.locator('.view-tab[data-view="additional-copies"]').click();
    await page.locator('[data-copy-status="open"]').click();
    await page.locator('#refresh-additional-copies').click();
    await page.locator('#additional-copy-create-review').waitFor();
    await page.locator('#additional-copy-create-review-summary').filter({ hasText: /Creation for BIB .* could not be confirmed/ }).waitFor();
    await page.locator('.view-tab[data-view="queue"]').click();
    await page.locator('#queue-view').waitFor({ state: 'visible' });
    const queueNavigationState = await page.evaluate(() => ({
      hidden: document.querySelector('#queue-view')?.hidden,
      activeTab: document.querySelector('.view-tab[aria-current="page"]')?.dataset.view,
      dialogOpen: document.querySelector('#request-dialog')?.open,
      url: window.location.href
    }));
    assert.equal(queueNavigationState.hidden, false, JSON.stringify(queueNavigationState));
    await page.locator('[data-status="hold_placed"]').click();
    await page.getByRole('link', { name: `Open request ${args.staleCreateSourceId}:`, exact: false }).click();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    assert.equal(await page.locator('#additional-copy-create-dialog').isVisible(), false,
      'a refreshed open list still requires the staff user to review matching tasks');
    await page.locator('#close-request').click();
    await page.locator('.view-tab[data-view="additional-copies"]').click();
    await page.getByRole('button', { name: 'I reviewed these tasks' }).click();
    assert.equal(await page.locator('#additional-copy-create-review').isVisible(), false);
    const reviewFocus = await page.locator('#refresh-additional-copies').evaluate(node => ({
      focused: document.activeElement === node,
      disabled: node.disabled,
      activeId: document.activeElement?.id,
      activeView: document.querySelector('.view-tab[aria-current="page"]')?.dataset.view
    }));
    assert.equal(reviewFocus.focused, true,
      `focus returns to the task-list refresh control after review acknowledgment: ${JSON.stringify(reviewFocus)}`);
    const earlierCreation = await mutate(context, args.baseOrigin,
      `/api/asap/staff/title-requests/${args.staleCreateSourceId}/additional-copy`,
      { version: uncertainSourceVersion, emailPurchaseReminder: false });
    assert.equal(earlierCreation.status(), 200, await earlierCreation.text());
    const earlierTaskId = (await earlierCreation.json()).additionalCopyRequest.id;
    await page.locator('.view-tab[data-view="queue"]').click();
    await page.locator('[data-status="hold_placed"]').click();
    await page.getByRole('link', { name: `Open request ${args.staleCreateSourceId}:`, exact: false }).click();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Additional copy', exact: true }).click();
    await page.locator('#additional-copy-create-dialog[open]').waitFor();
    const [fencedRetry] = await Promise.all([
      page.waitForResponse(candidate => candidate.request().method() === 'POST' &&
        candidate.url().endsWith(`/api/asap/staff/title-requests/${args.staleCreateSourceId}/additional-copy`)),
      page.getByRole('button', { name: 'Create task' }).click()
    ]);
    assert.equal(fencedRetry.status(), 409, await fencedRetry.text());
    assert.equal(fencedRetry.request().postDataJSON().version, uncertainSourceVersion,
      'the retry must submit the original source version, even after a newer preview');
    await page.locator('#additional-copy-create-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(key => window.sessionStorage.getItem(key), copyRecoveryKey), null,
      'the original-version retry fence clears after a definitive stale-version result');
    const refreshedTasks = await context.request.get(`${args.baseOrigin}/api/asap/staff/additional-copies?scope=all&status=open`);
    assert.equal(refreshedTasks.status(), 200, await refreshedTasks.text());
    const matchingTasks = (await refreshedTasks.json()).items.filter(item =>
      item.sourceTitleRequest === String(args.staleCreateSourceId));
    assert.deepEqual(matchingTasks.map(item => item.id).sort(), [createdId, earlierTaskId].sort(),
      'a retry after the earlier creation commits cannot create a second task');

    await page.goto(copyPage(createdId));
    delayedMutation = await delayNextServerResponse(
      page,
      'POST',
      `/api/asap/staff/additional-copies/${createdId}/claim`
    );
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    assert.equal((await delayedMutation.accepted).status, 200);
    heldB = await holdCurrentB('additional_copy', createdId, delayedMutation);
    await releaseMutationWithBPending(delayedMutation, heldB);
    const reopenedSameResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${createdId}`
    );
    assert.equal((await reopenedSameResponse.json()).claimedByStaffUserId, args.superIdentity.staffId);

    await page.goto(copyPage(createdId));
    delayedMutation = await delayNextServerResponse(
      page,
      'POST',
      `/api/asap/staff/additional-copies/${createdId}/unclaim`
    );
    await page.getByRole('button', { name: 'Unclaim' }).click();
    assert.equal((await delayedMutation.accepted).status, 200);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#request-dialog').isVisible(), true,
      'Escape must retain the in-flight unclaim until its result is known');
    await page.getByRole('button', { name: 'Sign out' }).evaluate(node => node.click());
    assert.equal(await page.locator('#workspace').isVisible(), true,
      'Sign-out must retain an unresolved task mutation');
    const signedOutFollowup = await delayNextServerResponse(page, 'GET', '/api/asap/staff/additional-copies');
    delayedMutation.release();
    await delayedMutation.completed;
    await signedOutFollowup.accepted;
    await page.getByRole('button', { name: 'Sign out' }).evaluate(node => node.click());
    await page.locator('#signed-out').waitFor({ state: 'visible' });
    signedOutFollowup.release();
    await signedOutFollowup.completed;
    await signedOutFollowup.dispose();
    await delayedMutation.dispose();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#workspace').isVisible(), false);
    assert.equal(await page.locator('#app-status').textContent(), '');
    const signedOutMutationResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${createdId}`
    );
    assert.equal(signedOutMutationResponse.status(), 200, await signedOutMutationResponse.text());
    assert.equal((await signedOutMutationResponse.json()).claimedByStaffUserId, null);

    report.staleMutationCompletions = {
      additionalCopyConflict: true,
      additionalCopyNonDelete: true,
      additionalCopyDelete: true,
      titleRequestAssign: true,
      additionalCopyCreate: true,
      sameIdRerender: true,
      signedOutContext: true
    };
    assert.deepEqual(errors, [], `Stale mutation browser flow raised an error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Stale mutation browser flow requested an external asset');
  } finally {
    await context.close();
  }
}

async function runStaleOperationErrorCompletion(browser, args, report) {
  const { context, traffic } = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  let responses = null;
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/?request=${args.resolutionRequestId}`);
    await page.getByText('Hold placement recovery', { exact: true }).waitFor();
    await fillOperatorResolution(page, true);
    responses = await delayRecoveryErrorResponses(page);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Resolve operation' }).click(), dialog => dialog.accept());
    await responses.firstRequested;

    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#request-dialog').isVisible(), true,
      'Escape must retain an in-flight hold resolution until its outcome is known');
    await page.locator('[data-status="suggestion"]').evaluate(node => node.click());
    assert.equal(new URL(page.url()).searchParams.get('request'), args.resolutionRequestId);
    assert.equal(await page.locator('[data-status="pending_hold"]').getAttribute('aria-selected'), 'true',
      'A pending recovery action must block request/status navigation');
    responses.releaseFirst();
    await responses.firstCompleted;
    await page.locator('#app-status').filter({ hasText: 'The hold recovery outcome could not be confirmed.' }).waitFor();
    await page.getByText('Hold placement recovery', { exact: true }).waitFor();
    await fillOperatorResolution(page, true);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Resolve operation' }).click(), dialog => dialog.accept());
    await responses.secondCompleted;
    await page.locator('#app-status').filter({ hasText: 'The hold recovery outcome could not be confirmed.' }).waitFor();
    const current = {
      title: await page.locator('#request-dialog-title').textContent(),
      kicker: await page.locator('#request-dialog-kicker').textContent(),
      recovery: await page.locator('#request-dialog .hold-operation').textContent(),
      status: await page.locator('#app-status').textContent()
    };

    responses.releaseFirst();
    await responses.firstCompleted;
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#request-dialog').getAttribute('open'), '');
    assert.equal(await page.locator('#request-dialog-title').textContent(), current.title);
    assert.equal(await page.locator('#request-dialog-kicker').textContent(), current.kicker);
    assert.equal(await page.locator('#request-dialog .hold-operation').textContent(), current.recovery);
    assert.equal(await page.locator('#app-status').textContent(), current.status);
    assert.equal(current.status, 'The hold recovery outcome could not be confirmed. Reload before trying again.');
    assert.equal(await page.getByRole('button', { name: 'Resolve operation' }).isEnabled(), true);
    report.staleMutationCompletions.holdOperationError = true;
    assert.deepEqual(errors, [], `Stale hold-recovery error flow raised a browser error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Stale hold-recovery error flow requested an external asset');
  } finally {
    if (responses) {
      responses.releaseFirst();
      await responses.firstCompleted.catch(() => {});
      await responses.dispose();
    }
    await context.close();
  }
}

async function runAdditionalCopies(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/?request=${args.copySourceRequestId}`);
    await page.locator('#request-dialog[open]').waitFor();
    const sourceResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.copySourceRequestId}`
    );
    assert.equal(sourceResponse.status(), 200);
    const source = await sourceResponse.json();
    assert.equal(source.claimedAt, '2026-09-01T12:13:14Z');
    assert.equal(source.created, '2026-09-01T12:10:11Z');
    assert.equal(source.updated, '2026-09-01T12:14:15Z');
    assert.equal(new Date(source.claimedAt).toISOString(), '2026-09-01T12:13:14.000Z');
    const createAction = page.getByRole('button', { name: 'Additional copy', exact: true });
    await revealRequestActions(page);
    await createAction.click();
    await page.locator('#additional-copy-create-dialog[open]').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'cancel-additional-copy');
    assert.match(await page.locator('#additional-copy-create-summary').textContent(), /1 open additional-copy task.*BIB 92905/i);
    assert.equal(await page.locator('#additional-copy-reminder').isChecked(), false);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'additional-copy-create-preview');
    await page.keyboard.press('Escape');
    await page.locator('#additional-copy-create-dialog').waitFor({ state: 'hidden' });
    assert.equal(await createAction.evaluate(node => document.activeElement === node), true);

    await revealRequestActions(page);
    await createAction.click();
    await page.locator('#additional-copy-reminder').check();
    const [createResponse] = await Promise.all([
      page.waitForResponse(candidate =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === `/api/asap/staff/title-requests/${args.copySourceRequestId}/additional-copy`),
      page.getByRole('button', { name: 'Create task' }).click()
    ]);
    assert.equal(createResponse.status(), 200, await createResponse.text());
    const createdPayload = await createResponse.json();
    const created = createdPayload.additionalCopyRequest;
    assert.equal(createdPayload.committed, true);
    assert.equal(createdPayload.finalStatus, 'open');
    assert.equal(created.claimedByStaffUserId, args.superIdentity.staffId);
    assert.equal(created.libraryOrgName, 'Browser Source Library Snapshot');
    assert.equal(created.claimType, 'legacy');
    assert.equal(created.claimRuleId, args.legacyRuleId);
    assert.equal(created.claimedAt, '2026-09-01T12:13:14Z');
    assert.equal(new Date(created.claimedAt).toISOString(), '2026-09-01T12:13:14.000Z');
    assert.match(created.created, /Z$/);
    assert.match(created.updated, /Z$/);
    assert.equal(createdPayload.purchaseReminderEmail.requested, true);
    assert.equal(createdPayload.purchaseReminderEmail.queued, true);
    const { context: ordinaryStaffContext } = await createContext(
      browser, { width: 1280, height: 900 }, args.baseOrigin, args.staffIdentity);
    try {
      const forgedClear = await mutate(ordinaryStaffContext, args.baseOrigin,
        `/api/asap/staff/additional-copies/${created.id}/clear-claim`, { version: created.version });
      assert.equal(forgedClear.status(), 403, await forgedClear.text());
    } finally {
      await ordinaryStaffContext.close();
    }
    await page.locator('#app-status').filter({ hasText: `Additional-copy task ${created.id} created.` }).waitFor();

    await page.getByRole('button', { name: 'Close request details' }).click();
    await page.locator('[data-view="additional-copies"]').click();
    await page.waitForFunction(() => !document.getElementById('refresh-additional-copies').disabled);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'additional-copy-title');
    const openTab = page.locator('[data-copy-status="open"]');
    await openTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.copyStatus), 'closed');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.copyStatus), 'open');
    await page.locator('#additional-copy-claim-filter').selectOption('mine');
    await page.locator('#additional-copy-search').fill('Browser additional copy source');
    await page.getByRole('button', { name: `Open additional-copy task ${created.id}` }).waitFor();
    const copyRow = page.locator('#additional-copy-grid tbody tr').filter({ has: page.locator(`[data-copy-id="${created.id}"]`) });
    assert.equal(await copyRow.locator('td').count(), 6);
    assert.equal(await copyRow.locator('.additional-copy-open').innerText(), 'Open details');
    await copyRow.locator('[data-copy-column="title"] .additional-copy-title').click();
    await page.locator('#request-dialog[open]').waitFor();
    assert.match(await page.locator('#request-dialog-kicker').textContent(), new RegExp(`Additional copy ${created.id}$`));
    await page.keyboard.press('Escape');
    await page.waitForFunction(id => document.activeElement?.dataset.copyId === id, created.id);
    await copyRow.locator('.additional-copy-open').press('Space');
    await page.locator('#request-dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(id => document.activeElement?.dataset.copyId === id, created.id);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'additional-copy-grid');

    await page.getByRole('button', { name: `Open additional-copy task ${created.id}` }).click();
    await page.locator('#request-dialog[open]').waitFor();
    assert.equal(
      await page.getByRole('link', { name: 'Open source title request' }).getAttribute('href'),
      `/staff/?request=${args.copySourceRequestId}`
    );
    const closedCounts = nextCopyCounts(page);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Close task' }).click(), dialog => dialog.accept());
    await closedCounts();
    await page.getByRole('button', { name: 'Reopen task' }).waitFor();
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Reopen task' }).click(), dialog => {
      assert.match(dialog.message(), /return to open work/);
      return dialog.dismiss();
    });
    assert.equal(await page.getByRole('button', { name: 'Reopen task' }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Reopen task' }).evaluate(node => document.activeElement === node), true);
    const reopenedCounts = nextCopyCounts(page);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Reopen task' }).click(), dialog => {
      assert.match(dialog.message(), /return to open work/);
      return dialog.accept();
    });
    await page.getByRole('button', { name: 'Unclaim' }).waitFor();
    await reopenedCounts();
    const retainedResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${created.id}`
    );
    assert.equal(retainedResponse.status(), 200);
    const retained = await retainedResponse.json();
    assert.equal(retained.claimedByStaffUserId, args.superIdentity.staffId);
    assert.equal(retained.claimType, 'legacy');
    assert.equal(retained.claimRuleId, args.legacyRuleId);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'additional-copy-valid-reopen');

    await page.getByRole('button', { name: 'Unclaim' }).click();
    await page.getByRole('button', { name: 'Claim', exact: true }).waitFor();
    const unclaimedResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${created.id}`
    );
    const unclaimed = await unclaimedResponse.json();
    const claimTransportFailure = route => route.abort('failed');
    await page.route(`**/api/asap/staff/additional-copies/${created.id}/claim`, claimTransportFailure);
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await page.locator('#app-status').filter({ hasText: /additional-copy action outcome could not be confirmed/i })
      .waitFor({ timeout: 10000 }).catch(async error => {
        const context = await page.evaluate(() => ({
          status: document.querySelector('#app-status')?.textContent,
          dialogOpen: document.querySelector('#request-dialog')?.open,
          dialogText: document.querySelector('#request-dialog')?.textContent?.slice(0, 250),
          activeView: document.querySelector('.view-tab[aria-current="page"]')?.dataset.view
        }));
        throw new Error(`${error.message}\n${JSON.stringify(context)}`);
      });
    await page.unroute(`**/api/asap/staff/additional-copies/${created.id}/claim`, claimTransportFailure);
    const emptyClaimReply = route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ committed: true, finalStatus: 'open' }) });
    await page.route(`**/api/asap/staff/additional-copies/${created.id}/claim`, emptyClaimReply);
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await page.locator('#app-status').filter({ hasText: /additional-copy action outcome could not be confirmed/i }).waitFor();
    await page.unroute(`**/api/asap/staff/additional-copies/${created.id}/claim`, emptyClaimReply);
    const uncertainClaimReply = route => route.fulfill({ status: 503, contentType: 'application/json',
      body: JSON.stringify({ code: 'additional_copy_outcome_unconfirmed',
        message: 'The additional-copy outcome could not be confirmed. Reload before trying again.' }) });
    await page.route(`**/api/asap/staff/additional-copies/${created.id}/claim`, uncertainClaimReply);
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await page.locator('#app-status').filter({ hasText: /additional-copy action outcome could not be confirmed/i }).waitFor();
    await page.unroute(`**/api/asap/staff/additional-copies/${created.id}/claim`, uncertainClaimReply);
    const afterTransportFailure = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${created.id}`);
    assert.equal((await afterTransportFailure.json()).version, unclaimed.version);
    const externalClaim = await mutate(
      context,
      args.baseOrigin,
      `/api/asap/staff/additional-copies/${created.id}/claim`,
      { version: unclaimed.version }
    );
    assert.equal(externalClaim.status(), 200, await externalClaim.text());
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await page.locator('#app-status').filter({ hasText: /changed|reload/i }).waitFor();
    await page.getByRole('button', { name: 'Unclaim' }).waitFor();
    await page.getByRole('button', { name: 'Unclaim' }).click();
    await page.getByRole('button', { name: 'Claim', exact: true }).waitFor();
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    const assignment = page.getByLabel('Assign additional-copy task');
    await assignment.selectOption({ label: 'Browser Staff' });
    const assignmentPath = `**/api/asap/staff/additional-copies/${created.id}/assign`;
    const partialAssignment = async route => {
      const response = await route.fetch();
      const committed = await response.json();
      assert.equal(committed.committed, true);
      await route.fulfill({ response, json: { ...committed,
        notificationStatus: 'dispatch_failed', notificationReason: 'queue_unavailable' } });
    };
    await page.route(assignmentPath, partialAssignment);
    await assignment.locator('xpath=ancestor::form').getByRole('button', { name: 'Assign', exact: true }).click();
    await page.getByText('Claimed by Browser Staff', { exact: true }).waitFor();
    await page.locator('#app-status').filter({ hasText: /Assignment notification saved for delivery.*Automatic recovery is pending/ }).waitFor();
    assert.match(await page.locator('#app-status').getAttribute('class'), /warning/);
    await page.unroute(assignmentPath, partialAssignment);
    const assignedForClear = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${created.id}`);
    const assignedClaim = await assignedForClear.json();
    const forgedCopyUnclaim = await mutate(context, args.baseOrigin,
      `/api/asap/staff/additional-copies/${created.id}/unclaim`,
      { version: assignedClaim.version });
    assert.equal(forgedCopyUnclaim.status(), 403, await forgedCopyUnclaim.text());
    const staleClear = await mutate(context, args.baseOrigin,
      `/api/asap/staff/additional-copies/${created.id}/clear-claim`, { version: created.version });
    assert.equal(staleClear.status(), 409, await staleClear.text());
    await revealRequestActions(page);
    const clearClaim = page.getByRole('button', { name: 'Clear claim' });
    await clearClaim.waitFor();
    await decideConfirmation(page, () => clearClaim.click(), dialog => {
      assert.match(dialog.message(), /remain open and unclaimed/);
      return dialog.dismiss();
    });
    assert.equal(await clearClaim.evaluate(node => document.activeElement === node), true);
    await decideConfirmation(page, () => clearClaim.click(), dialog => dialog.accept());
    await page.locator('#request-dialog .detail-meta').filter({ hasText: 'Unclaimed' }).waitFor();
    const clearedTaskResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${created.id}`);
    const clearedTask = await clearedTaskResponse.json();
    assert.match(clearedTask.notes, /cleared another staff member's claim.*Previous claimant: Browser Staff/);
    const repeatedClear = await mutate(context, args.baseOrigin,
      `/api/asap/staff/additional-copies/${created.id}/clear-claim`, { version: assignedClaim.version });
    assert.equal(repeatedClear.status(), 409, await repeatedClear.text());
    const externalClose = await mutate(context, args.baseOrigin,
      `/api/asap/staff/additional-copies/${created.id}/close`, { version: clearedTask.version });
    assert.equal(externalClose.status(), 200);
    const conflictCounts = nextCopyCounts(page);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Close task' }).click(), dialog => dialog.accept());
    await conflictCounts();
    const deletedCounts = nextCopyCounts(page);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Permanently delete task' }).click(), dialog => dialog.accept());
    await deletedCounts();
    await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    await page.locator('#app-status').filter({ hasText: 'Additional-copy task deleted.' }).waitFor();

    const usersResponse = await context.request.get(`${args.baseOrigin}/api/asap/staff/users?orgId=2`);
    assert.equal(usersResponse.status(), 200);
    const users = await usersResponse.json();
    const invalidClaimant = users.users.find(user => user.id === args.invalidClaimantId);
    assert.ok(invalidClaimant, 'Could not find the retained-claim staff user');
    const beforeDeactivation = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.invalidClosedCopyId}`
    );
    assert.equal((await beforeDeactivation.json()).claimedByStaffUserId, args.invalidClaimantId);
    const deactivation = await mutateDelete(
      context,
      args.baseOrigin,
      `/api/asap/staff/users/${args.invalidClaimantId}`,
      { version: invalidClaimant.version }
    );
    assert.equal(deactivation.status(), 200, await deactivation.text());
    const deactivationResult = await deactivation.json();
    assert.equal(deactivationResult.cleanup.openAdditionalCopyClaimsCleared, 0);
    const retainedClosed = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.invalidClosedCopyId}`
    );
    assert.equal((await retainedClosed.json()).claimedByStaffUserId, args.invalidClaimantId);

    await page.locator('[data-copy-status="closed"]').click();
    await page.locator('#additional-copy-search').fill('');
    await page.locator('#additional-copy-claim-filter').selectOption('all');
    await page.getByRole('button', { name: `Open additional-copy task ${args.invalidClosedCopyId}` }).click();
    const reopenPath = `**/api/asap/staff/additional-copies/${args.invalidClosedCopyId}/reopen`;
    const advancedReopenDetail = async route => {
      const response = await route.fetch();
      const committed = await response.json();
      assert.equal(committed.status, 'open');
      await route.fulfill({ response, json: { ...committed, finalStatus: 'closed' } });
    };
    await page.route(reopenPath, advancedReopenDetail);
    answerNextConfirmation(page, dialog => dialog.accept());
    const [reopenResponse] = await Promise.all([
      page.waitForResponse(candidate =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === `/api/asap/staff/additional-copies/${args.invalidClosedCopyId}/reopen`),
      page.getByRole('button', { name: 'Reopen task' }).click()
    ]);
    assert.equal(reopenResponse.status(), 200, await reopenResponse.text());
    const reopened = await reopenResponse.json();
    assert.equal(reopened.claimClearedReason, 'claimant_inactive');
    assert.equal(reopened.claimedByStaffUserId, null);
    await page.locator('#app-status').filter({ hasText: /retained claim was cleared.*claimant inactive/i }).waitFor();
    assert.match(await page.locator('#app-status').textContent(), /Final state: Open/);
    await page.unroute(reopenPath, advancedReopenDetail);
    await page.getByText(/System cleared retained claim while reopening \(claimant_inactive\)/).waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'additional-copy-cleared-reopen');

    let postCommitClaimVersion;
    await page.route(`**/api/asap/staff/additional-copies/${args.invalidClosedCopyId}/claim`, async route => {
      const response = await route.fetch();
      const committed = await response.json();
      assert.equal(committed.committed, true);
      postCommitClaimVersion = committed.version;
      await route.fulfill({ response, json: { committed: true, request: null,
        finalStatus: committed.finalStatus, refreshUnavailable: true } });
    });
    await page.route(`**/api/asap/staff/additional-copies/${args.invalidClosedCopyId}`, route =>
      route.fulfill({ status: 401, contentType: 'application/json',
        body: JSON.stringify({ code: 'staff_session_invalid' }) }));
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await page.locator('#signed-out').waitFor({ state: 'visible' });
    assert.match(await page.locator('#signed-out-message').textContent(),
      /Task claimed\. Final state: Open\..*Sign in again to review the committed task/);
    assert.ok(postCommitClaimVersion, 'The committed claim must return a version for cleanup');
    const unclaimAfterSessionTest = await mutate(context, args.baseOrigin,
      `/api/asap/staff/additional-copies/${args.invalidClosedCopyId}/unclaim`,
      { version: postCommitClaimVersion });
    assert.equal(unclaimAfterSessionTest.status(), 200, await unclaimAfterSessionTest.text());

    const laterPage = await context.newPage();
    laterPage.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(laterPage, errors);
    await laterPage.goto(`${args.baseOrigin}/staff/?stage=additional_copies`);
    await laterPage.getByRole('button', { name: `Open additional-copy task ${args.invalidClosedCopyId}` }).click();
    await laterPage.getByRole('button', { name: 'Claim', exact: true }).click();
    await laterPage.getByRole('button', { name: 'Unclaim' }).waitFor();
    await laterPage.locator('#refresh-additional-copies').waitFor({ state: 'visible' });
    const laterClaimResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.invalidClosedCopyId}`);
    const laterClaim = await laterClaimResponse.json();
    await laterPage.locator('#close-request').click();
    await laterPage.route(/\/api\/asap\/staff\/additional-copies\?/, route =>
      route.fulfill({ status: 401, contentType: 'application/json',
        body: JSON.stringify({ code: 'staff_session_invalid' }) }));
    await laterPage.locator('#refresh-additional-copies').click();
    await laterPage.locator('#signed-out').waitFor({ state: 'visible' });
    assert.doesNotMatch(await laterPage.locator('#signed-out-message').textContent(), /Final state:/,
      'a later unrelated sign-out must not replay the earlier committed copy result');
    const laterUnclaim = await mutate(context, args.baseOrigin,
      `/api/asap/staff/additional-copies/${args.invalidClosedCopyId}/unclaim`,
      { version: laterClaim.version });
    assert.equal(laterUnclaim.status(), 200, await laterUnclaim.text());
    await laterPage.close();

    report.additionalCopy = {
      createdId: created.id,
      inheritedClaimType: created.claimType,
      inheritedClaimRuleId: created.claimRuleId,
      clearedReason: reopened.claimClearedReason
    };
    assert.deepEqual(errors, [], `Additional-copy browser flow raised an error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Additional-copy browser flow requested an external asset');
  } finally {
    await context.close();
  }
}

async function runScopedBlocked(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(
    browser,
    { width: 390, height: 844 },
    args.baseOrigin,
    args.staffIdentity
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/?request=${args.blockedRequestId}`);
    await page.locator('#request-dialog[open]').waitFor();
    await page.getByText('Hold placement recovery', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Identifier', { exact: true }).isDisabled(), true);
    assert.equal(await page.getByLabel('BIB ID', { exact: true }).isDisabled(), true);
    assert.equal(await page.getByLabel('Automatically place hold', { exact: true }).isDisabled(), true);
    assert.equal(await page.getByLabel('Title', { exact: true }).isEnabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Save changes' }).isEnabled(), false, 'A clean editor stays saved; Claim remains its explicit action.');
    assert.equal(await page.getByRole('button', { name: 'Claim', exact: true }).isEnabled(), true);
    await revealRequestActions(page);
    for (const name of ['Purchase', 'Already own', 'Reject', 'Close silently']) {
      assert.equal(await page.getByRole('button', { name, exact: true }).isDisabled(), true, `${name} should honor the operation barrier`);
    }
    assert.equal(await page.getByRole('button', { name: 'Reconcile provider state' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Resolve operation' }).count(), 0);
    assert.equal(await page.locator('#scope-field').isVisible(), false);
    const forbidden = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/title-requests/${args.otherRequestId}`
    );
    assert.equal(forbidden.status(), 404, 'Library staff could read another library request');
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'scoped-blocked-recovery');
    await page.getByRole('button', { name: 'Search Polaris catalog' }).click();
    await page.locator('#polaris-dialog[open]').waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'polaris-search-scoped');
    await page.keyboard.press('Escape');
    await page.locator('#polaris-dialog').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Close request details' }).click();
    await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    await assertReadableMobileQueue(page);
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'scoped-queue');

    await page.locator('[data-view="additional-copies"]').click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'additional-copy-title');
    await page.getByRole('button', { name: `Open additional-copy task ${args.mobileCopyId}` }).waitFor();
    const openTab = page.locator('[data-copy-status="open"]');
    await openTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.copyStatus), 'closed');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.copyStatus), 'open');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: `Open additional-copy task ${args.mobileCopyId}` }).waitFor();
    await page.locator('#additional-copy-claim-filter').selectOption('mine_unclaimed');
    await assertReadableMobileQueue(page, '#additional-copy-grid');
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'additional-copy-scoped-grid');
    const openCopy = page.getByRole('button', { name: `Open additional-copy task ${args.mobileCopyId}` });
    await openCopy.locator('xpath=ancestor::tr').locator('[data-copy-column="library"]').click();
    await page.getByText('The source title request is no longer available.', { exact: true }).waitFor();
    const managementResponse = await context.request.get(`${args.baseOrigin}/api/asap/staff/users?orgId=2`);
    assert.equal(managementResponse.status(), 403, 'Ordinary staff must not gain Staff Access list permission');
    const candidatesResponse = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/assignment-candidates?libraryOrgId=2`
    );
    assert.equal(candidatesResponse.status(), 200, await candidatesResponse.text());
    const candidatePayload = await candidatesResponse.json();
    for (const candidate of candidatePayload.candidates) {
      assert.deepEqual(Object.keys(candidate).sort(), ['displayName', 'id']);
    }
    const candidateIds = new Set(candidatePayload.candidates.map(candidate => candidate.id));
    const candidateById = new Map(candidatePayload.candidates.map(candidate => [candidate.id, candidate]));
    assert.ok(candidateIds.has(args.staffIdentity.staffId), 'Same-library staff candidate was omitted');
    assert.ok(candidateIds.has(args.superIdentity.staffId), 'System super-admin candidate was omitted');
    assert.equal(candidateIds.has(args.foreignStaffId), false, 'Foreign-library staff candidate leaked');
    assert.equal(candidateIds.has(args.invalidTenantStaffId), true, 'Stored tenant metadata incorrectly affected eligibility');
    assert.equal(candidateIds.has(args.unboundStaffId), true, 'Never-signed-in candidate was omitted');

    const beforeForeignAssignment = await context.request.get(
      `${args.baseOrigin}/api/asap/staff/additional-copies/${args.mobileCopyId}`
    );
    const beforeForeign = await beforeForeignAssignment.json();
    const rejectedForeign = await mutate(
      context,
      args.baseOrigin,
      `/api/asap/staff/additional-copies/${args.mobileCopyId}/assign`,
      { version: beforeForeign.version, assigneeId: args.foreignStaffId }
    );
    assert.equal(rejectedForeign.status(), 400, await rejectedForeign.text());
    assert.equal((await rejectedForeign.json()).code, 'assignee_ineligible');

    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    let assignment = page.getByLabel('Assign additional-copy task');
    await assignment.waitFor({ state: 'visible' });
    await assignment.locator(`option[value="${args.staffIdentity.staffId}"]`).waitFor({ state: 'attached' });
    await assignment.locator(`option[value="${args.superIdentity.staffId}"]`).waitFor({ state: 'attached' });
    let optionIds = await assignment.locator('option').evaluateAll(options => options.map(option => option.value));
    let optionLabels = await assignment.locator('option').allTextContents();
    assert.ok(optionIds.includes(args.staffIdentity.staffId));
    assert.ok(optionIds.includes(args.superIdentity.staffId));
    assert.equal(optionIds.includes(args.foreignStaffId), false);
    assert.ok(optionLabels.includes(candidateById.get(args.staffIdentity.staffId).displayName), `Same-library picker option missing: ${JSON.stringify(optionLabels)}`);
    assert.ok(optionLabels.includes(candidateById.get(args.superIdentity.staffId).displayName), `System super-admin picker option missing: ${JSON.stringify(optionLabels)}`);
    assert.equal(optionLabels.includes('Browser Foreign Staff'), false, `Foreign picker option leaked: ${JSON.stringify(optionLabels)}`);
    await assignment.selectOption(args.superIdentity.staffId);
    await assignment.locator('xpath=ancestor::form').getByRole('button', { name: 'Assign', exact: true }).click();
    await page.getByText(`Claimed by ${candidateById.get(args.superIdentity.staffId).displayName}`, { exact: true }).waitFor();

    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    assignment = page.getByLabel('Assign additional-copy task');
    await assignment.selectOption(args.staffIdentity.staffId);
    await assignment.locator('xpath=ancestor::form').getByRole('button', { name: 'Assign', exact: true }).click();
    await page.getByText('Claimed by Browser Staff', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Unclaim' }).waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'additional-copy-scoped-detail');
    let releaseUnclaimList;
    let listRequestStarted;
    let heldUnclaimList = false;
    const listRequestStartedPromise = new Promise(resolve => { listRequestStarted = resolve; });
    await page.route('**/api/asap/staff/additional-copies?**', async route => {
      if (heldUnclaimList) {
        await route.continue();
        return;
      }
      heldUnclaimList = true;
      await new Promise(resolve => {
        releaseUnclaimList = resolve;
        listRequestStarted();
      });
      await route.continue();
    });
    await page.getByRole('button', { name: 'Unclaim' }).click();
    await page.getByRole('button', { name: 'Claim', exact: true }).waitFor();
    await page.locator('#app-status').filter({ hasText: 'Task unclaimed.' }).waitFor();
    let listStartTimeout;
    try {
      await Promise.race([
        listRequestStartedPromise,
        new Promise((_, reject) => {
          listStartTimeout = setTimeout(() => reject(new Error('Additional-copy follow-up list did not start.')), 30000);
        })
      ]);
    } finally {
      clearTimeout(listStartTimeout);
    }
    await page.keyboard.press('Escape');
    await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(id =>
      document.activeElement?.dataset.copyId === id,
    args.mobileCopyId);
    releaseUnclaimList();
    await page.waitForFunction(() => !document.getElementById('refresh-additional-copies').disabled);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.locator('#signed-out').waitFor({ state: 'visible' });
    report.assignmentCandidates = {
      ordinaryStaffAssigned: args.staffIdentity.staffId,
      systemSuperAdminAssigned: args.superIdentity.staffId,
      foreignStaffExcluded: args.foreignStaffId
    };
    assert.deepEqual(errors, [], `Scoped browser flow raised an error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Scoped browser flow requested an external asset');
  } finally {
    await context.close();
  }
}

async function runOperatorResolution(browser, args, axeSource, report) {
  for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const { context, traffic } = await createContext(browser, viewport, args.baseOrigin, args.superIdentity);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
    try {
      await page.goto(`${args.baseOrigin}/staff/?request=${args.resolutionRequestId}`);
      await page.locator('#request-dialog[open]').waitFor();
      await page.getByText('Hold placement recovery', { exact: true }).waitFor();
      await page.getByText(/Operation \d+; attempt 2; epoch 3; frozen patron \*+2904; frozen BIB 92904\./).waitFor();
      const resolution = page.getByLabel('Resolution', { exact: true });
      const evidence = page.getByLabel('Evidence type', { exact: true });
      assert.equal(await resolution.inputValue(), 'succeeded');
      assert.equal(await evidence.inputValue(), 'authoritative_correlated_hold');
      assert.equal(await page.getByLabel('Proven final hold ID', { exact: true }).isVisible(), true);
      assert.equal(await page.getByLabel('Evidence provenance', { exact: true }).isVisible(), true);
      assert.equal(await page.getByLabel(/I attest that this evidence proves/).isVisible(), true);
      assert.equal(await page.getByLabel(/every responsible or superseded worker/).isVisible(), true);
      assert.equal(await page.getByLabel('Executor exclusion reference', { exact: true }).isVisible(), true);
      assert.equal(await page.getByLabel('Executor exclusion and in-flight work account', { exact: true }).isVisible(), true);
      assert.equal(await evidence.locator('option[value="fenced_never_dispatched"]').count(), 0);
      await resolution.focus();
      await page.keyboard.press('Tab');
      assert.equal(await evidence.evaluate(node => document.activeElement === node), true);
      await scan(page, axeSource, args.artifactRoot, report, name, 'operator-resolution');

      await fillOperatorResolution(page, false);
      const resolveButton = page.getByRole('button', { name: 'Resolve operation' });
      if (name === 'desktop') {
        let resolutionRequests = 0;
        page.on('request', request => {
          if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/resolve')) {
            resolutionRequests += 1;
          }
        });
        await resolveButton.click();
        await page.waitForTimeout(150);
        assert.equal(resolutionRequests, 0, 'Missing proof attestation must not issue a resolution request');
        assert.equal(
          await page.getByLabel(/I attest that this evidence proves/).evaluate(node => node.matches(':invalid')),
          true,
          'Missing operation-specific proof attestation should remain visibly invalid'
        );
      }
      await page.getByLabel(/I attest that this evidence proves/).check();
      const reason = page.getByLabel('Reason', { exact: true });
      await reason.focus();
      await page.keyboard.press('Tab');
      assert.equal(await resolveButton.evaluate(node => document.activeElement === node), true);
      await resolveButton.scrollIntoViewIfNeeded();
      const buttonBounds = await resolveButton.boundingBox();
      assert.ok(buttonBounds && buttonBounds.y >= 0 && buttonBounds.y + buttonBounds.height <= viewport.height,
        `${name} lower resolution command should be visible inside the scrolled dialog`);
      await scan(page, axeSource, args.artifactRoot, report, name, 'operator-resolution-lower');
      assert.deepEqual(errors, [], `${name} operator resolution raised a browser error`);
      assert.equal(traffic.externalRequests, 0, `${name} operator resolution requested an external asset`);
    } finally {
      await context.close();
    }
  }

  const { context, traffic } = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/?request=${args.resolutionRequestId}`);
    await page.getByText(/Operation \d+; attempt 2; epoch 3; frozen patron \*+2904; frozen BIB 92904\./).waitFor();
    await fillOperatorResolution(page, true);
    const provenIdInput = page.getByLabel('Proven final hold ID', { exact: true });
    await provenIdInput.fill('2147483648');
    await page.getByRole('button', { name: 'Resolve operation' }).click();
    await page.locator('#app-status').filter({ hasText: /positive Polaris hold ID/ }).waitFor();
    assert.equal(await provenIdInput.evaluate(input => document.activeElement === input), true);
    await provenIdInput.fill('8456');
    const uncertainResolutionPath = /\/api\/asap\/staff\/hold-operations\/\d+\/resolve$/;
    const readinessUnavailable = route => route.fulfill({ status: 503, contentType: 'application/json',
      body: JSON.stringify({ code: 'hold_resolution_dependency_unavailable',
        message: 'Hold resolution could not start because a dependency is unavailable. The operation was not changed.' }) });
    await page.route(uncertainResolutionPath, readinessUnavailable);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Resolve operation' }).click(), dialog => dialog.accept());
    await page.locator('#app-status').filter({ hasText: /The operation was not changed/ }).waitFor();
    assert.doesNotMatch(await page.locator('#app-status').textContent(), /outcome could not be confirmed/);
    await page.unroute(uncertainResolutionPath, readinessUnavailable);
    await fillOperatorResolution(page, true);
    const emptyResolutionReply = route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ committed: true,
        operationId: new URL(route.request().url()).pathname.match(/hold-operations\/(\d+)\/resolve$/)[1] }) });
    await page.route(uncertainResolutionPath, emptyResolutionReply);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Resolve operation' }).click(), dialog => dialog.accept());
    await page.locator('#app-status').filter({ hasText: /hold recovery outcome could not be confirmed/i }).waitFor();
    await page.unroute(uncertainResolutionPath, emptyResolutionReply);
    await fillOperatorResolution(page, true);
    const providerUncertain = route => route.fulfill({ status: 502, contentType: 'application/json',
      body: JSON.stringify({ code: 'hold_provider_error',
        message: 'The hold provider outcome could not be confirmed. Review the operation before retrying.' }) });
    await page.route(uncertainResolutionPath, providerUncertain);
    await decideConfirmation(page, () => page.getByRole('button', { name: 'Resolve operation' }).click(), dialog => dialog.accept());
    await page.locator('#app-status').filter({ hasText: /hold recovery outcome could not be confirmed/i }).waitFor();
    await page.getByText(/Operation \d+; attempt 2; epoch 3; frozen patron \*+2904; frozen BIB 92904\./).waitFor();
    await page.unroute(uncertainResolutionPath, providerUncertain);
    await fillOperatorResolution(page, true);
    answerNextConfirmation(page, dialog => dialog.accept());
    const [response] = await Promise.all([
      page.waitForResponse(candidate =>
        candidate.request().method() === 'POST' &&
        /\/api\/asap\/staff\/hold-operations\/\d+\/resolve$/.test(new URL(candidate.url()).pathname)),
      page.getByRole('button', { name: 'Resolve operation' }).click()
    ]);
    assert.equal(response.status(), 200, await response.text());
    assert.equal(response.request().postDataJSON().provenFinalHoldId, 8456);
    await page.locator('#app-status').filter({ hasText: /Hold operation .* resolved as succeeded/ }).waitFor();
    const statusValue = page.locator('#request-dialog .status-badge');
    await statusValue.filter({ hasText: 'Hold placed' }).waitFor();
    assert.equal((await statusValue.textContent()).trim(), 'Hold placed');
    assert.equal(await page.getByRole('button', { name: 'Resolve operation' }).count(), 0);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'operator-resolution-accepted');
    assert.deepEqual(errors, [], `Accepted operator resolution raised a browser error: ${errors.join('; ')}`);
    assert.equal(traffic.externalRequests, 0, 'Accepted operator resolution requested an external asset');
  } finally {
    await context.close();
  }
}

async function fillOperatorResolution(page, attestProof) {
  await page.getByLabel('Evidence reference', { exact: true }).fill('Support report SR-BROWSER-2904');
  await page.getByLabel('Evidence provenance', { exact: true }).fill('Polaris support final transaction report');
  await page.getByLabel('Connection to this exact attempt', { exact: true })
    .fill('Report identifies operation attempt 2, frozen patron ending 2904, and BIB 92904 as the completed transaction.');
  await page.getByLabel('Proven final hold ID', { exact: true }).fill('8456');
  await page.getByLabel(/every responsible or superseded worker/).check();
  await page.getByLabel('Executor exclusion reference', { exact: true }).fill('Operations record OPS-BROWSER-2904');
  await page.getByLabel('Executor exclusion and in-flight work account', { exact: true })
    .fill('All responsible and superseded workers and interactive hosts ended at 2026-09-13T13:00:00Z; the cited final report accounts for already-sent provider work.');
  await page.getByLabel(/I attest that the exclusion record identifies/).check();
  await page.getByLabel('Reason', { exact: true }).fill('Resolve from the documented final provider result after verified executor exclusion.');
  if (attestProof) await page.getByLabel(/I attest that this evidence proves/).check();
}

async function includeTitleFixture(route, row) {
  const query = route.request().postDataJSON();
  if (query.status !== row.status || query.scope !== 'all' && query.scope !== String(row.libraryOrgId)) return route.continue();
  const response = await route.fetch();
  const list = await response.json();
  const total = list.total + (list.items.some(item => item.id === row.id) ? 0 : 1);
  const items = [row, ...list.items.filter(item => item.id !== row.id)].slice(0, list.pageSize);
  return route.fulfill({ response, json: { ...list, items, total,
    anchorMatches: query.anchor?.id === row.id ? query.anchor.version === row.version : list.anchorMatches } });
}

async function routeClosedTitleList(page, baseOrigin, id) {
  const path = baseOrigin + titleQueuePath;
  const response = await page.request.get(baseOrigin + '/api/asap/staff/title-requests/' + id);
  assert.equal(response.status(), 200);
  const row = { ...await response.json(), status: 'closed' };
  const handler = route => includeTitleFixture(route, row);
  await page.route(path, handler);
  return () => page.unroute(path, handler);
}

function nextClosedTitlePage(page) {
  const response = page.waitForResponse(candidate => new URL(candidate.url()).pathname === titleQueuePath &&
    candidate.request().postDataJSON().status === 'closed');
  return async () => {
    assert.equal((await response).status(), 200);
    await page.locator('#request-grid[aria-busy="false"]').waitFor({ state: 'attached' });
  };
}

async function runClosedDeletionControls(browser, args, axeSource, report) {
  const highId = '9007199254741993';
  const nextId = '9007199254741994';
  const { context, traffic } = await createContext(
    browser, { width: 390, height: 844 }, args.baseOrigin, args.superIdentity
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(args.baseOrigin + '/staff/', { waitUntil: 'networkidle' });
    const detailPath = args.baseOrigin + '/api/asap/staff/title-requests/' + args.staleTitleAId;
    const detailRoutePattern = detailPath + '*';
    const deletePath = args.baseOrigin + '/api/asap/staff/requests/' + args.staleTitleAId;
    const sourceResponse = await context.request.get(detailPath);
    assert.equal(sourceResponse.status(), 200);
    const source = await sourceResponse.json();
    const actorVersion = (await session(context, args.baseOrigin)).staff.version;
    const closedDetail = { ...source, status: 'closed', closeReason: 'rejected',
      capabilities: { ...source.capabilities, canChangeWorkflowState: true } };
    let singleDeletes = 0;
    const detailRoute = route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify(closedDetail) });
    const singleDeleteRoute = route => {
      singleDeletes += 1;
      assert.equal(route.request().postDataJSON().version, source.version);
      assert.equal(route.request().postDataJSON().actorVersion, actorVersion);
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ deleted: true }) });
    };
    await page.route(detailRoutePattern, detailRoute);
    const restoreList = await routeClosedTitleList(page, args.baseOrigin, closedDetail.id);
    await page.route(deletePath, singleDeleteRoute);
    await page.goto(args.baseOrigin + '/staff/?request=' + args.staleTitleAId);
    await revealRequestActions(page);
    await page.getByRole('button', { name: 'Permanently delete request' }).waitFor();
    assert.match(await page.locator('#request-dialog .request-metadata').textContent(),
      /Close reason:\s*Rejected/);
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'single-closed-title-delete');
    await revealRequestActions(page);
    const singleDelete = page.getByRole('button', { name: 'Permanently delete request' });
    await singleDelete.click();
    const singleDeleteReview = page.locator('#request-dialog .request-workflow-panel .action-choice');
    await singleDeleteReview.waitFor();
    assert.match(await singleDeleteReview.textContent(), /cannot be undone/);
    assert.equal(singleDeletes, 0, 'Opening single-delete review does not dispatch a mutation.');
    await singleDeleteReview.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(singleDeletes, 0);
    assert.equal(await singleDelete.evaluate(node => node === document.activeElement), true,
      'Canceling single-delete review returns focus to its opener.');
    await revealRequestActions(page);
    await singleDelete.click();
    const approvedDeleteReview = page.locator('#request-dialog .request-workflow-panel .action-choice');
    await approvedDeleteReview.waitFor();
    assert.equal(singleDeletes, 0, 'Opening the second delete review remains mutation-free.');
    const singleDeleteResponse = page.waitForResponse(response => response.request().method() === 'DELETE' &&
      new URL(response.url()).pathname === `/api/asap/staff/requests/${args.staleTitleAId}`);
    const closedPageRefreshed = nextClosedTitlePage(page);
    await approvedDeleteReview.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    const singleDeleteResult = await singleDeleteResponse;
    assert.equal(singleDeleteResult.status(), 200, await singleDeleteResult.text());
    assert.equal((await singleDeleteResult.json()).deleted, true);
    await page.locator('#request-dialog').waitFor({ state: 'hidden' });
    assert.equal(singleDeletes, 1);
    await closedPageRefreshed();
    await page.unroute(detailRoutePattern, detailRoute);
    await restoreList();
    await page.unroute(deletePath, singleDeleteRoute);
    await page.locator('[data-status="closed"]').click();
    await page.locator('#request-search').fill('a hidden unrelated filter');
    const title = {
      id: highId, type: 'title_request', title: 'Closed high ID title',
      status: 'closed', closeReason: 'rejected', version: 'AQIDBAUGBwg=',
      libraryOrgId: 2, libraryOrgName: 'Preview library'
    };
    const copy = {
      id: highId, type: 'additional_copy', title: 'Closed colliding copy',
      status: 'closed', version: 'AgMEBQYHCAk=',
      libraryOrgId: 2, libraryOrgName: 'Preview library'
    };
    const missingCopy = {
      ...copy, id: nextId, title: 'Closed missing copy', version: 'AwQFBgcICQo='
    };
    let titleLoads = 0;
    let copyLoads = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === titleQueuePath && request.postDataJSON().status === 'closed') titleLoads++;
    });
    await page.route('**/api/asap/staff/title-requests/closed-deletion-preview?*', route => {
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ scope: 'all', organizations: [], items: [title] }) });
    });
    await page.route(/\/api\/asap\/staff\/additional-copies\?scope=/, route => {
      copyLoads += 1;
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ scope: 'all', status: 'closed', availableLibraries: [],
          items: [copy, missingCopy] }) });
    });
    const sent = [];
    let sessionLoss = false;
    let actorChange = false;
    let timeoutFailure = false;
    let releaseFirstDelete;
    let firstDeleteRequested;
    const firstDeleteStarted = new Promise(resolve => { firstDeleteRequested = resolve; });
    let holdFirstDelete = true;
    await page.route(/\/api\/asap\/staff\/requests\/9007199254741993$/, async route => {
      sent.push({ path: new URL(route.request().url()).pathname,
        version: route.request().postDataJSON().version,
        actorVersion: route.request().postDataJSON().actorVersion });
      if (holdFirstDelete) {
        holdFirstDelete = false;
        const gate = new Promise(resolve => { releaseFirstDelete = resolve; });
        firstDeleteRequested();
        await gate;
      }
      return route.fulfill({ status: actorChange ? 409 : 200, contentType: 'application/json',
        body: JSON.stringify(actorChange ? { code: 'actor_changed_since_preview' } : { deleted: true }) });
    });
    await page.route(/\/api\/asap\/staff\/additional-copies\/900719925474199[34]$/, route => {
      const pathname = new URL(route.request().url()).pathname;
      sent.push({ path: pathname, version: route.request().postDataJSON().version,
        actorVersion: route.request().postDataJSON().actorVersion });
      return route.fulfill({ status: sessionLoss && pathname.endsWith(highId) ? 401
        : timeoutFailure && pathname.endsWith(highId) ? 503
        : pathname.endsWith(nextId) ? 404 : 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: sessionLoss && pathname.endsWith(highId) ? 'staff_session_invalid'
          : timeoutFailure && pathname.endsWith(highId) ? 'request_outcome_unconfirmed'
          : pathname.endsWith(nextId) ? 'not_found' : 'stale_version' }) });
    });
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    await page.locator('[data-view="queue"]').click();
    await page.getByRole('button', { name: 'Delete closed work...' }).click();
    await page.locator('#bulk-delete-dialog[open]').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'bulk-delete-scope');
    assert.equal(await page.locator('#bulk-delete-execute').isDisabled(), true);
    await page.locator('#bulk-delete-scope').selectOption('all');
    await page.getByRole('button', { name: 'Preview closed records' }).click();
    await page.locator('#bulk-delete-summary').filter({
      hasText: '1 closed title requests and 2 closed additional-copy tasks'
    }).waitFor();
    assert.equal(await page.locator('#bulk-delete-items li').count(), 3);
    assert.match(await page.locator('#bulk-delete-items').textContent(), /Title request 9007199254741993/);
    assert.match(await page.locator('#bulk-delete-items').textContent(), /Additional-copy task 9007199254741993/);
    assert.equal(await page.locator('#bulk-delete-execute').isDisabled(), true);
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'bulk-closed-preview');
    await page.locator('#bulk-delete-confirmation').fill('DELETE');
    await page.locator('#bulk-delete-execute').evaluate(button => {
      button.click();
      button.click();
    });
    await firstDeleteStarted;
    const bulkRoute = page.url();
    await page.evaluate(() => document.querySelector('[data-view="profile"]').click());
    await page.goBack();
    await page.waitForURL(bulkRoute);
    assert.equal(await page.locator('#bulk-delete-dialog').isVisible(), true);
    assert.equal(await page.locator('#queue-view').isVisible(), true);
    assert.equal(await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }), true, 'bulk deletion protects reload until the authoritative sequence completes');
    const bulkCounts = nextCopyCounts(page);
    releaseFirstDelete();
    await page.locator('#bulk-delete-results').filter({ hasText: 'Confirmed deleted: 1 of 3. Attempted: 3.' }).waitFor();
    await bulkCounts();
    assert.deepEqual(sent, [
      { path: '/api/asap/staff/requests/' + highId, version: title.version, actorVersion },
      { path: '/api/asap/staff/additional-copies/' + highId, version: copy.version, actorVersion },
      { path: '/api/asap/staff/additional-copies/' + nextId, version: missingCopy.version, actorVersion }
    ]);
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Title request 9007199254741993.*deleted/);
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Additional-copy task 9007199254741993.*stale/);
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Additional-copy task 9007199254741994.*not found/);
    await page.locator('#bulk-delete-summary').filter({ hasText: 'Both Closed views were refreshed from the server.' }).waitFor();
    assert.ok(titleLoads >= 2 && copyLoads >= 2, 'Both Closed views must refresh after partial deletion');
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'bulk-closed-results');
    await page.keyboard.press('Escape');
    await page.locator('#bulk-delete-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'bulk-delete-closed');
    actorChange = true;
    await page.getByRole('button', { name: 'Delete closed work...' }).click();
    await page.locator('#bulk-delete-scope').selectOption('all');
    await page.getByRole('button', { name: 'Preview closed records' }).click();
    await page.locator('#bulk-delete-items li').first().waitFor();
    await page.locator('#bulk-delete-confirmation').fill('DELETE');
    await page.locator('#bulk-delete-execute').click();
    await page.locator('#bulk-delete-results').filter({
      hasText: 'Confirmed deleted: 0 of 3. Attempted: 1.'
    }).waitFor();
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Title request 9007199254741993.*actor changed/);
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Additional-copy task 9007199254741993.*not attempted/);
    assert.equal(sent.length, 4, 'Actor change must stop the remaining batch');
    await page.keyboard.press('Escape');
    await page.locator('#bulk-delete-dialog').waitFor({ state: 'hidden' });
    actorChange = false;
    timeoutFailure = true;
    await page.getByRole('button', { name: 'Delete closed work...' }).click();
    await page.locator('#bulk-delete-scope').selectOption('all');
    await page.getByRole('button', { name: 'Preview closed records' }).click();
    await page.locator('#bulk-delete-items li').first().waitFor();
    await page.locator('#bulk-delete-confirmation').fill('DELETE');
    await page.locator('#bulk-delete-execute').click();
    await page.locator('#bulk-delete-results').filter({
      hasText: 'Confirmed deleted: 1 of 3. Attempted: 2.'
    }).waitFor();
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Additional-copy task 9007199254741993.*outcome unconfirmed/);
    assert.match(await page.locator('#bulk-delete-results').textContent(),
      /Additional-copy task 9007199254741994.*not attempted/);
    assert.equal(sent.length, 6, 'Unconfirmed outcome must stop the remaining batch');
    await page.keyboard.press('Escape');
    await page.locator('#bulk-delete-dialog').waitFor({ state: 'hidden' });
    timeoutFailure = false;
    sessionLoss = true;
    await page.goto(args.baseOrigin + '/staff/');
    await page.locator('[data-status="closed"]').click();
    await page.getByRole('button', { name: 'Delete closed work...' }).click();
    await page.locator('#bulk-delete-dialog[open]').waitFor();
    await page.locator('#bulk-delete-scope').selectOption('all');
    await page.getByRole('button', { name: 'Preview closed records' }).click();
    await page.locator('#bulk-delete-items li').first().waitFor();
    await page.locator('#bulk-delete-confirmation').fill('DELETE');
    await page.locator('#bulk-delete-execute').click();
    await page.locator('#signed-out-message').filter({
      hasText: 'Confirmed deleted: 1 of 3. Attempted: 2.'
    }).waitFor();
    assert.match(await page.locator('#signed-out-message').textContent(),
      /Title request 9007199254741993.*deleted/);
    assert.match(await page.locator('#signed-out-message').textContent(),
      /Additional-copy task 9007199254741993.*forbidden\/out of scope/);
    assert.match(await page.locator('#signed-out-message').textContent(),
      /Additional-copy task 9007199254741994.*not attempted/);
    assert.deepEqual(errors, []);
    assert.equal(traffic.externalRequests, 0);
  } finally {
    await context.close();
  }

  const ordinary = await createContext(browser, { width: 1280, height: 900 },
    args.baseOrigin, args.staffIdentity);
  try {
    const staffPage = await ordinary.context.newPage();
    await staffPage.goto(args.baseOrigin + '/staff/', { waitUntil: 'networkidle' });
    await staffPage.locator('[data-status="closed"]').click();
    assert.equal(await staffPage.locator('#bulk-delete-closed').isHidden(), true);
    const detail = await ordinary.context.request.get(
      args.baseOrigin + '/api/asap/staff/title-requests/' + args.staleTitleAId);
    assert.equal(detail.status(), 200);
    const denied = await mutateDelete(ordinary.context, args.baseOrigin,
      '/api/asap/staff/requests/' + args.staleTitleAId, { version: (await detail.json()).version });
    assert.equal(denied.status(), 403);
    assert.equal((await denied.json()).code, 'delete_forbidden');
  } finally {
    await ordinary.context.close();
  }
}

async function runStaffSuggestion(browser, args, axeSource, report) {
  const scopedState = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.staffIdentity
  );
  const scopedPage = await scopedState.context.newPage();
  const scopedErrors = [];
  scopedPage.on('pageerror', error => scopedErrors.push(error.message)); rejectNativeDialogs(scopedPage, scopedErrors);
  try {
    await scopedPage.goto(`${args.baseOrigin}/staff/`);
    await scopedPage.locator('#workspace').waitFor({ state: 'visible' });
    await waitForTitleGrid(scopedPage);
    await scopedPage.getByRole('button', { name: 'New suggestion', exact: true }).click();
    await scopedPage.locator('#staff-suggestion-dialog[open]').waitFor();
    const scopedLibrary = scopedPage.getByLabel('Servicing library', { exact: true });
    assert.equal(await scopedLibrary.isDisabled(), true, 'Ordinary staff must not edit suggestion scope');
    assert.equal(await scopedLibrary.inputValue(), '2');
    const scopedSession = await session(scopedState.context, args.baseOrigin);
    const forbiddenResponse = await scopedState.context.request.post(
      `${args.baseOrigin}/api/asap/staff/patron-lookup`,
      {
        headers: { 'X-ASAP-Antiforgery': scopedSession.antiforgeryToken },
        data: { query: '20000000000001', barcode: null, libraryOrgId: 3 }
      }
    );
    assert.equal(forbiddenResponse.status(), 403, await forbiddenResponse.text());
    const forbidden = await forbiddenResponse.json();
    assert.equal(forbidden.code, 'staff_scope_forbidden');
    assert.match(forbidden.message, /outside your authorized scope/i);
    await scopedPage.keyboard.press('Escape');
    await scopedPage.locator('#staff-suggestion-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(scopedErrors, [], `Ordinary staff suggestion flow raised an error: ${scopedErrors.join('; ')}`);
    assert.equal(scopedState.traffic.externalRequests, 0, 'Ordinary staff suggestion flow requested an external asset');
  } finally {
    await scopedState.context.close();
  }

  const raceState = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const racePage = await raceState.context.newPage();
  const raceErrors = [];
  const releaseConfiguration = deferred();
  const configurationRequested = deferred();
  const configurationResponse = await raceState.context.request.get(
    `${args.baseOrigin}/api/asap/staff/suggestion-configuration?libraryOrgId=2`
  );
  assert.equal(configurationResponse.status(), 200, await configurationResponse.text());
  const configurationBody = await configurationResponse.json();
  const delayedConfiguration = async route => {
    configurationRequested.resolve();
    await releaseConfiguration.promise;
    try {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(configurationBody)
      });
    } catch {
      // The browser is expected to abort this response after the scope changes.
    }
  };
  racePage.on('pageerror', error => raceErrors.push(error.message)); rejectNativeDialogs(racePage, raceErrors);
  await racePage.route('**/api/asap/staff/suggestion-configuration?*', delayedConfiguration);
  try {
    await racePage.goto(`${args.baseOrigin}/staff/`);
    await racePage.locator('#workspace').waitFor({ state: 'visible' });
    await waitForTitleGrid(racePage);
    await racePage.getByRole('button', { name: 'New suggestion', exact: true }).click();
    await racePage.locator('#staff-suggestion-dialog[open]').waitFor();
    const raceScope = racePage.getByLabel('Servicing library', { exact: true });
    await raceScope.selectOption('2');
    await racePage.getByLabel('Patron barcode or name', { exact: true }).fill('20000000000001');
    await racePage.getByRole('button', { name: 'Look up patron', exact: true }).click();
    await configurationRequested.promise;
    await raceScope.selectOption('');
    releaseConfiguration.resolve();
    await racePage.getByText('Choose a servicing library.', { exact: true }).waitFor();
    assert.equal(
      await racePage.getByRole('button', { name: 'Create suggestion', exact: true }).count(),
      0,
      'A stale configuration response must not render a creation form'
    );
    assert.deepEqual(raceErrors, [], `Suggestion configuration race raised an error: ${raceErrors.join('; ')}`);
    assert.equal(raceState.traffic.externalRequests, 0, 'Suggestion configuration race requested an external asset');
  } finally {
    releaseConfiguration.resolve();
    await racePage.unroute('**/api/asap/staff/suggestion-configuration?*', delayedConfiguration);
    await raceState.context.close();
  }

  const titleSeed = `Browser on behalf ${Date.now()}`;
  const desktopState = await createContext(
    browser,
    { width: 1280, height: 900 },
    args.baseOrigin,
    args.superIdentity
  );
  const desktopPage = await desktopState.context.newPage();
  const desktopErrors = [];
  let suggestionPosts = 0;
  desktopPage.on('pageerror', error => desktopErrors.push(error.message)); rejectNativeDialogs(desktopPage, desktopErrors);
  desktopPage.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/asap/staff/suggestions') {
      suggestionPosts += 1;
    }
  });
  try {
    await desktopPage.goto(`${args.baseOrigin}/staff/?scope=all`);
    await waitForTitleGrid(desktopPage);
    await desktopPage.locator('#workspace').waitFor({ state: 'visible' });
    assert.equal(await desktopPage.locator('#library-scope').inputValue(), 'all');
    await desktopPage.getByRole('button', { name: 'New suggestion', exact: true }).click();
    await desktopPage.locator('#staff-suggestion-dialog[open]').waitFor();
    const scope = desktopPage.getByLabel('Servicing library', { exact: true });
    assert.equal(await scope.inputValue(), '', 'All-library suggestion scope requires an explicit servicing library');
    await desktopPage.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Servicing library');
    assert.equal(await desktopPage.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Servicing library');
    await scope.selectOption('2');
    await desktopPage.getByLabel('Patron barcode or name', { exact: true }).fill('MULTIPLE');
    await desktopPage.getByRole('button', { name: 'Look up patron', exact: true }).click();
    await desktopPage.getByRole('button', { name: /Alex Example/ }).waitFor();
    assert.equal(await desktopPage.getByRole('button', { name: /Avery Example/ }).count(), 1);
    await desktopPage.getByRole('button', { name: /Avery Example/ }).click();

    const format = desktopPage.getByLabel('Material format', { exact: true });
    await format.waitFor();
    const formatOptions = await format.locator('option').evaluateAll(options =>
      options.map(option => ({ value: option.value, label: option.textContent.trim() })));
    assert.equal(formatOptions.some(option => option.value === 'ebook'), false,
      'Referral formats must be absent from staff creation choices');
    assert.equal(formatOptions.find(option => option.value === 'eaudiobook')?.label, 'Library eAudiobook',
      'The effective library label must be shown for an eligible digital format');
    assert.ok(formatOptions.findIndex(option => option.value === 'eaudiobook') <
      formatOptions.findIndex(option => option.value === 'book'),
    'Eligible format choices must follow configured library order');
    await format.selectOption('eaudiobook');
    assert.equal(await format.isDisabled(), false);
    const title = desktopPage.locator('#staff-suggestion-form label')
      .filter({ hasText: /title/i }).locator('input').first();
    await title.fill(titleSeed);
    const manualAuthor = 'Manually entered staff suggestion author';
    await desktopPage.getByLabel(/^Author/).fill(manualAuthor);
    const formatNotice = desktopPage.locator('.staff-format-notice');
    assert.equal(await formatNotice.isHidden(), true,
      'A format with effective behavior none must not show a referral message');
    assert.equal(await desktopPage.getByRole('button', { name: 'Create suggestion', exact: true }).isDisabled(), false);
    const publication = desktopPage.locator('#staff-suggestion-form label')
      .filter({ hasText: /publication timing/i }).locator('select').first();
    await publication.selectOption({ index: 1 });

    await desktopPage.getByRole('button', { name: 'Search Polaris catalog', exact: true }).click();
    await desktopPage.locator('#polaris-dialog[open]').waitFor();
    await desktopPage.locator('#polaris-mode').selectOption('title');
    await desktopPage.locator('#polaris-query').fill('Browser staff suggestion catalog');
    await desktopPage.locator('#polaris-form button[type=submit]').click();
    await desktopPage.getByRole('button', { name: 'Use BIB 9001' }).waitFor();
    await desktopPage.getByRole('button', { name: 'Use BIB 9001' }).click();
    await desktopPage.locator('#polaris-dialog').waitFor({ state: 'hidden' });
    assert.match(await title.inputValue(), /Catalog title 9001/);
    assert.equal(await format.inputValue(), 'eaudiobook',
      'Selecting a Polaris BIB must not change the staff-selected ASAP format');
    assert.equal(await desktopPage.getByLabel(/^Author/).inputValue(), manualAuthor);
    assert.equal(await desktopPage.getByLabel('Email patron confirmation (optional)', { exact: true }).isChecked(), false);
    assert.equal(await desktopPage.getByLabel('Automatically place hold', { exact: true }).isChecked(), true);
    const invalidSuggestionFields = await desktopPage.locator('#staff-suggestion-form').evaluate(form =>
      [...form.elements]
        .filter(element => !element.checkValidity())
        .map(element => ({
          name: element.name,
          type: element.type,
          value: element.value,
          label: element.closest('label')?.textContent?.trim() || element.getAttribute('aria-label')
        })));
    assert.deepEqual(invalidSuggestionFields, [], 'Configured suggestion fields must be valid before submit');
    await scan(desktopPage, axeSource, args.artifactRoot, report, 'desktop', 'staff-suggestion-editor');

    const createResponsePromise = desktopPage.waitForResponse(response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/asap/staff/suggestions');
    await desktopPage.evaluate(() => {
      const form = document.querySelector('#staff-suggestion-form');
      form.requestSubmit();
      form.requestSubmit();
    });
    const createResponse = await createResponsePromise;
    const created = await createResponse.json();
    assert.equal(createResponse.status(), 201, JSON.stringify(created));
    assert.equal(typeof created.id, 'string');
    report.staffSuggestion = { id: created.id, format: await format.inputValue() };
    assert.equal(suggestionPosts, 1, 'Double submit must issue one staff suggestion request');
    await desktopPage.locator('#staff-suggestion-dialog').waitFor({ state: 'hidden' });
    await desktopPage.locator('#request-dialog[open]').waitFor();
    assert.match(new URL(desktopPage.url()).searchParams.get('request') || '', /^[1-9]\d*$/);
    assert.match(await desktopPage.locator('#request-dialog-title').textContent(), /Catalog title 9001/i);
    await scan(desktopPage, axeSource, args.artifactRoot, report, 'desktop', 'staff-suggestion-created');
    assert.deepEqual(desktopErrors, [], `Staff suggestion browser flow raised an error: ${desktopErrors.join('; ')}`);
    assert.equal(desktopState.traffic.externalRequests, 0, 'Staff suggestion browser flow requested an external asset');
  } finally {
    await desktopState.context.close();
  }

  const mobileState = await createContext(
    browser,
    { width: 390, height: 844 },
    args.baseOrigin,
    args.superIdentity
  );
  const mobilePage = await mobileState.context.newPage();
  const mobileErrors = [];
  mobilePage.on('pageerror', error => mobileErrors.push(error.message)); rejectNativeDialogs(mobilePage, mobileErrors);
  try {
    await mobilePage.goto(`${args.baseOrigin}/staff/?scope=all`);
    await waitForTitleGrid(mobilePage);
    await mobilePage.locator('#workspace').waitFor({ state: 'visible' });
    assert.equal(await mobilePage.locator('#library-scope').inputValue(), 'all');
    await mobilePage.getByRole('button', { name: 'New suggestion', exact: true }).click();
    await mobilePage.locator('#staff-suggestion-dialog[open]').waitFor();
    const mobileScope = mobilePage.getByLabel('Servicing library', { exact: true });
    assert.equal(await mobileScope.inputValue(), '', 'Mobile All-library suggestion scope requires an explicit servicing library');
    await mobileScope.selectOption('2');
    await mobilePage.getByLabel('Patron barcode or name', { exact: true }).fill('MULTIPLE');
    await mobilePage.getByRole('button', { name: 'Look up patron', exact: true }).click();
    await mobilePage.getByRole('button', { name: /Alex Example/ }).waitFor();
    await scan(mobilePage, axeSource, args.artifactRoot, report, 'mobile', 'staff-suggestion-matches');
    await mobilePage.getByRole('button', { name: /Alex Example/ }).click();
    const mobileFormat = mobilePage.getByLabel('Material format', { exact: true });
    await mobileFormat.waitFor();
    const mobileFormatOptions = await mobileFormat.locator('option').evaluateAll(options =>
      options.map(option => ({ value: option.value, label: option.textContent.trim() })));
    assert.equal(mobileFormatOptions.some(option => option.value === 'ebook'), false);
    assert.equal(mobileFormatOptions.find(option => option.value === 'eaudiobook')?.label, 'Library eAudiobook');
    await scan(mobilePage, axeSource, args.artifactRoot, report, 'mobile', 'staff-suggestion-editor');
    await mobilePage.keyboard.press('Escape');
    await mobilePage.locator('#staff-suggestion-dialog').waitFor({ state: 'hidden' });
    assert.equal(await mobilePage.locator('#confirmation-dialog[open]').count(), 0, 'a clean suggestion editor needs no discard decision');
    assert.deepEqual(mobileErrors, [], `Mobile staff suggestion flow raised an error: ${mobileErrors.join('; ')}`);
    assert.equal(mobileState.traffic.externalRequests, 0, 'Mobile staff suggestion flow requested an external asset');
  } finally {
    await mobileState.context.close();
  }
}

async function loadDependencies() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch {
    throw new Error('Missing local Playwright. Run npm install with playwright@1.62.1.');
  }
  let axePath;
  try { axePath = require.resolve('axe-core/axe.min.js'); } catch {
    throw new Error('Missing local axe-core. Run npm install with axe-core@4.10.3.');
  }
  return { chromium, axeSource: await fs.readFile(axePath, 'utf8') };
}

async function launch(chromium) {
  const executablePath = process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH;
  if (executablePath) await fs.access(executablePath);
  return chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}

async function runDraftRoutingJourneys(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(browser, { width: 1280, height: 900 },
    args.baseOrigin, args.superIdentity);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  async function decideDiscard(action, discard = false, message = /Discard unsaved request/) {
    const confirmation = waitForConfirmation(page);
    const acting = action();
    const dialog = await confirmation;
    assert.match(dialog.message(), message);
    if (discard) await dialog.accept();
    else await dialog.dismiss();
    await acting;
  }
  try {
    await page.goto(`${args.baseOrigin}/staff/?stage=profile`);
    await page.locator('#profile-view').waitFor({ state: 'visible' });
    await page.reload();
    await page.locator('#profile-view').waitFor();
    assert.equal(await page.locator('#profile-view').isVisible(), true);
    const profileBaseline = await page.locator('#weekly-email').inputValue();
    await page.locator('#weekly-email').fill('unsaved-profile@example.org');
    const profileRoute = page.url();
    assert.equal(await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }), true);
    await decideDiscard(() => page.locator('[data-view="queue"]').click(), false, /Discard unsaved Profile/);
    assert.equal(page.url(), profileRoute);
    assert.equal(await page.locator('#weekly-email').inputValue(), 'unsaved-profile@example.org');
    await decideDiscard(() => page.locator('[data-view="queue"]').click(), true, /Discard unsaved Profile/);
    await page.locator('#queue-view').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#weekly-email').inputValue(), profileBaseline);
    await page.goBack(); await page.locator('#profile-view').waitFor({ state: 'visible' });
    await page.locator('#weekly-email').fill('forward-profile@example.org');
    await decideDiscard(() => page.goForward(), false, /Discard unsaved Profile/);
    await page.waitForURL(profileRoute);
    assert.equal(await page.locator('#profile-view').isVisible(), true);
    assert.equal(await page.locator('#weekly-email').inputValue(), 'forward-profile@example.org');
    await page.locator('#weekly-email').fill(profileBaseline);
    await page.goForward(); await page.locator('#queue-view').waitFor({ state: 'visible' });
    await page.locator('[data-view="queue"]').click();
    await page.locator('#library-scope').selectOption('2');
    await page.locator('#claim-filter').selectOption('all');
    const listUrl = page.url();
    const detail = page.locator('#request-dialog');
    const opener = page.getByRole('link', { name: `Open request ${args.primaryRequestId}:`, exact: false });
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await opener.click(); await page.locator('#request-dialog[open]').waitFor();
      await page.getByRole('button', { name: 'Close request details' }).click();
      await page.waitForURL(listUrl);
    }
    await page.goBack();
    assert.equal(await detail.isVisible(), false);
    assert.equal(new URL(page.url()).searchParams.get('scope'), 'all');
    await page.goBack();
    await page.locator('#profile-view').waitFor({ state: 'visible' });
    assert.equal(new URL(page.url()).searchParams.get('stage'), 'profile');
    await page.goForward(); await page.goForward();
    await page.locator('#library-scope').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#library-scope').value === '2');
    assert.equal(await page.locator('#library-scope').inputValue(), '2');
    await page.reload();
    await waitForTitleGrid(page);
    assert.equal(await page.locator('#library-scope').inputValue(), '2');
    await page.locator('#claim-filter').selectOption('all');
    await opener.click(); await page.locator('#request-dialog[open]').waitFor();
    const detailUrl = page.url();
    const title = page.getByLabel('Title', { exact: true });
    await title.fill('Unsaved browser draft');
    for (const action of ['close', 'escape', 'back', 'profile', 'sign-out']) {
      await decideDiscard(() => {
        if (action === 'close') return page.getByRole('button', { name: 'Close request details' }).click();
        if (action === 'escape') return page.keyboard.press('Escape');
        if (action === 'back') return page.goBack();
        if (action === 'profile') return page.evaluate(() => document.querySelector('[data-view="profile"]').click());
        return page.evaluate(() => document.getElementById('sign-out').click());
      });
      await page.waitForURL(detailUrl);
      assert.equal(await detail.isVisible(), true);
      assert.equal(await title.inputValue(), 'Unsaved browser draft');
    }
    await page.getByRole('button', { name: 'Unclaim', exact: true }).click();
    await page.locator('#app-status').filter({ hasText: /Save or revert/ }).waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'dirty-request-navigation');
    await decideDiscard(() => page.getByRole('button', { name: 'Close request details' }).click(), true);
    await page.waitForURL(listUrl);
    await page.goto(`${args.baseOrigin}/staff/?stage=suggestion&scope=2&request=${args.primaryRequestId}`);
    await page.locator('#request-dialog[open]').waitFor();
    await page.getByRole('button', { name: 'Close request details' }).click();
    await page.waitForFunction(() => !new URL(location.href).searchParams.has('request'));
    assert.equal(new URL(page.url()).searchParams.get('scope'), '2');

    await page.locator('[data-view="additional-copies"]').click();
    await page.locator('[data-copy-status="closed"]').click();
    await page.reload();
    await page.locator('[data-copy-status="closed"][aria-selected="true"]').waitFor();
    assert.equal(await page.locator('[data-copy-status="closed"]').getAttribute('aria-selected'), 'true');
    await page.locator('[data-copy-status="open"]').click();
    await page.goBack();
    await page.locator('[data-copy-status="closed"][aria-selected="true"]').waitFor();
    await page.goForward();
    await page.locator('[data-copy-status="open"][aria-selected="true"]').waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'copy-route-round-trip');
    await page.locator('[data-view="queue"]').click();
    await page.getByRole('button', { name: 'New suggestion', exact: true }).click();
    await page.getByLabel('Patron barcode or name', { exact: true }).fill('Unsaved patron lookup');
    await decideDiscard(() => page.keyboard.press('Escape'), false, /Discard the unsaved new suggestion/);
    assert.equal(await page.locator('#staff-suggestion-dialog').isVisible(), true);
    await decideDiscard(() => page.evaluate(() => document.querySelector('[data-view="profile"]').click()),
      false, /Discard the unsaved new suggestion/);
    assert.equal(await page.locator('#staff-suggestion-dialog').isVisible(), true);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'dirty-suggestion-navigation');
    await decideDiscard(() => page.keyboard.press('Escape'), true, /Discard the unsaved new suggestion/);

    await page.getByRole('button', { name: 'Operations', exact: true }).click();
    const dispatched = deferred();
    const release = deferred();
    let posts = 0;
    const operationRoute = async route => {
      posts += 1; dispatched.resolve(); await release.promise;
      const requestUrl = new URL(route.request().url());
      await route.fulfill({ status: 202, contentType: 'application/json',
        body: JSON.stringify({ code: 'queued', jobId: 'browser-weekly-job',
          organizationId: Number(requestUrl.searchParams.get('organizationId') || 1),
          manualRunId: requestUrl.searchParams.get('operationId') }) });
    };
    await page.route('**/api/asap/staff/workflow/weekly-summary/run-now?*', operationRoute);
    await page.evaluate(() => {
      document.getElementById('run-weekly-now').click();
      document.getElementById('run-weekly-now').click();
      document.getElementById('send-test-email').click();
    });
    await dispatched.promise;
    assert.equal(posts, 1);
    assert.equal(await page.locator('#send-test-email').isDisabled(), true);
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    release.resolve();
    await page.waitForFunction(() => !document.getElementById('run-weekly-now').disabled);
    assert.equal(await page.locator('#profile-view').isVisible(), true);
    await page.unroute('**/api/asap/staff/workflow/weekly-summary/run-now?*', operationRoute);
    assert.deepEqual(errors, []);
    assert.equal(traffic.externalRequests, 0);
  } finally {
    await context.close();
  }
}

async function runOwnershipTransfers(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  const protectedUnload = () => page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented;
  });
  try {
    for (const source of ['profile', 'settings']) {
      await page.goto(`${args.baseOrigin}/staff/?stage=suggestion&scope=2&request=${args.primaryRequestId}`);
      await page.locator('#request-dialog[open]').waitFor();
      await page.getByRole('button', { name: 'Close request details' }).click();
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('request'));
      await page.locator(`[data-view="${source}"]`).click();
      await page.locator(`#${source}-view`).waitFor({ state: 'visible' });
      if (source === 'settings') {
        await page.locator('#settings-form').waitFor({ state: 'visible' });
        await page.locator('[data-settings-panel="patron"]').click();
      }
      const field = page.locator(source === 'profile' ? '#weekly-email' : '#patron-login-note');
      const draft = source === 'profile' ? 'transfer-draft@example.org' : 'Exact Settings transfer draft';
      await field.fill(draft); const sourceUrl = page.url();
      const detailPath = `**/api/asap/staff/title-requests/${args.primaryRequestId}*`;
      await page.route(detailPath, route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Transfer target unavailable' }) }));
      await page.locator('#recent-work summary').click();
      await decideConfirmation(page, () => page.locator('#recent-request-list button').first().click(), dialog => dialog.accept());
      await page.locator('#app-status').filter({ hasText: 'Transfer target unavailable' }).waitFor();
      assert.equal(await field.inputValue(), draft); assert.equal(page.url(), sourceUrl);
      assert.equal(await page.locator(`#${source}-view`).isVisible(), true);
      assert.equal(await page.locator('#request-dialog').isVisible(), false); assert.equal(await protectedUnload(), true);
      await scan(page, axeSource, args.artifactRoot, report, 'desktop', `${source}-failed-transfer-retains-draft`);
      await page.unroute(detailPath);
      const signOutPath = '**/api/asap/staff/sign-out';
      await page.route(signOutPath, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Sign Out response lost' }) }));
      await decideConfirmation(page, () => page.locator('#sign-out').click(), dialog => dialog.accept());
      await page.locator('#app-status').filter({ hasText: 'Your staff session is still active' }).waitFor();
      assert.equal(await field.inputValue(), draft); assert.equal(page.url(), sourceUrl);
      assert.equal(await page.locator(`#${source}-view`).isVisible(), true); assert.equal(await protectedUnload(), true);
      await scan(page, axeSource, args.artifactRoot, report, 'desktop', `${source}-unconfirmed-sign-out-retains-draft`);
      await page.unroute(signOutPath);
      await page.locator('#recent-work summary').click();
      await decideConfirmation(page, () => page.locator('#recent-request-list button').first().click(), dialog => dialog.accept());
      await page.locator('#request-dialog[open]').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('request'), args.primaryRequestId);
      assert.equal(await page.locator(`#${source}-view`).isVisible(), false); assert.equal(await protectedUnload(), false);
    }
    assert.deepEqual(errors, []); assert.equal(traffic.externalRequests, 0);
  } finally { await context.close(); }
}

async function verifyCrossPanelSettingsValidation(page, writeCount) {
  const save = page.locator('#settings-save');
  const leap = page.locator('#leap-bib-url-pattern'), sender = page.locator('#email-from-address');
  const limit = page.locator('#suggestion-limit'), message = page.locator('#suggestion-limit-message');
  const staffTab = page.locator('#settings-nav-staff'), workflowTab = page.locator('#settings-nav-workflow');
  const staffUrl = page.locator('#system-staff-url'), staffEmail = page.locator('#staff-add-email');
  const staffRow = page.locator('#settings-staff-users-list .settings-staff-row:not(.inactive)').first();
  const savedStaffUrl = await staffUrl.inputValue();
  const staffUrlDraft = new URL(savedStaffUrl.endsWith('/') ? '/staff' : '/staff/', page.url()).href;
  const saved = [await leap.inputValue(), await sender.inputValue(), await limit.inputValue(), await message.inputValue()];
  const draft = 'Keep this other Settings edit through validation.';
  const before = writeCount();
  const expectInvalid = async (panel, field, action = () => save.click()) => {
    await action();
    assert.equal(await page.locator(`#settings-nav-${panel}`).getAttribute('aria-selected'), 'true');
    assert.equal(await field.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return document.activeElement === node && hit === node;
    }), true, 'The invalid field receives focus in the viewport.');
    const reason = await field.evaluate(node => node.validationMessage);
    assert.ok(reason && (await page.locator('#settings-message.error').innerText()).includes(reason));
    assert.equal(await message.inputValue(), draft);
    assert.equal(writeCount(), before, 'Invalid Settings cannot dispatch a mutation.');
  };
  const expectStaffBlocker = async (email, label, submit) => {
    const emailDraft = await email.inputValue();
    await submit();
    await page.locator('#settings-message.warning').filter({ hasText: '1 unsaved draft is blocking this action.' }).waitFor();
    const recovery = page.locator('#settings-draft-blockers').getByRole('button', { name: label });
    assert.equal(await recovery.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    assert.equal(await staffTab.getAttribute('aria-selected'), 'true');
    assert.equal(await email.evaluate(node => node === document.activeElement && node.willValidate && node.validity.typeMismatch), true);
    assert.equal(await email.inputValue(), emailDraft);
    assert.equal(await staffUrl.inputValue(), staffUrlDraft);
    assert.equal(await message.inputValue(), draft);
    assert.equal(writeCount(), before, 'A competing roster draft blocks all writes.');
  };
  const expectInvalidStaffEmail = async (email, submit) => {
    await submit();
    assert.equal(await email.evaluate(node => node === document.activeElement && node.validity.typeMismatch), true,
      'The staff editor still uses its own native validation.');
    assert.equal(writeCount(), before);
  };

  await leap.fill('not-a-url');
  await page.locator('#settings-nav-smtp').click();
  await sender.fill('not-an-email');
  await workflowTab.click();
  await limit.fill('0');
  await message.fill(draft);
  await staffTab.click();
  await staffRow.waitFor();
  await staffUrl.fill(staffUrlDraft);
  await page.locator('#staff-add-toggle').click();
  await staffEmail.fill('independent-staff-draft');
  await expectInvalid('polaris', leap);
  await expectInvalid('polaris', leap, () => leap.press('Enter'));
  await leap.fill(saved[0]);
  await expectInvalid('smtp', sender);
  await sender.fill(saved[1]);
  await expectInvalid('workflow', limit);
  await limit.fill(saved[2]);
  await staffTab.click();
  await expectStaffBlocker(staffEmail, /New staff-account draft/, () => save.click());
  await expectStaffBlocker(staffEmail, /New staff-account draft/, () => staffEmail.press('Enter'));
  await workflowTab.click();
  await expectStaffBlocker(staffEmail, /New staff-account draft/, () => save.click());
  await expectInvalidStaffEmail(staffEmail, () => page.locator('#staff-add-submit').click());
  await page.locator('#staff-add-cancel').click();

  const rowEmail = staffRow.getByLabel(/^Email address/);
  await staffRow.locator('.settings-staff-summary').click();
  await rowEmail.fill('invalid-roster-email');
  await expectStaffBlocker(rowEmail, /Staff-account edits/, () => save.click());
  await expectInvalidStaffEmail(rowEmail, () => staffRow.getByRole('button', { name: 'Save changes' }).press('Enter'));
  await staffRow.getByRole('button', { name: 'Cancel', exact: true }).click();

  const disabledDays = page.locator('#hold-pickup-timeout-days');
  assert.equal(await disabledDays.isDisabled(), true);
  const savedMin = await disabledDays.getAttribute('min');
  // An inapplicable dependent field must remain outside native validation.
  await disabledDays.evaluate(node => { node.min = '999999'; });
  const saveDraft = async (workflowMessage, url) => {
    const accepted = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/asap/staff/settings');
    await save.click();
    const response = await accepted;
    assert.equal(response.status(), 200, await response.text());
    const payload = response.request().postDataJSON();
    assert.equal(payload.workflow.suggestionLimitMessage, workflowMessage);
    assert.equal(payload.systemSettings.staffUrl, url || null);
    await page.locator('#settings-message.success').filter({ hasText: /^Settings saved\.$/ }).waitFor();
    assert.equal(await message.inputValue(), workflowMessage);
    assert.equal(await staffUrl.inputValue(), url);
  };
  await saveDraft(draft, staffUrlDraft);
  assert.equal(writeCount(), before + 1);
  await disabledDays.evaluate((node, min) => node.setAttribute('min', min), savedMin);
  await staffUrl.fill(savedStaffUrl);
  await workflowTab.click();
  await message.fill(saved[3]);
  await saveDraft(saved[3], savedStaffUrl);
}

async function verifySettingsClipboardIsolation(page, writeCount) {
  await page.evaluate(() => {
    const writeText = navigator.clipboard.writeText;
    navigator.clipboard.writeText = () => new Promise(resolve => {
      window.finishPatronCopy = () => {
        navigator.clipboard.writeText = writeText;
        delete window.finishPatronCopy;
        resolve();
      };
    });
  });
  await page.locator('#copy-patron-iframe').press('Enter');
  assert.equal(await page.evaluate(() => typeof window.finishPatronCopy), 'function');
  await page.locator('#settings-nav-workflow').click();
  const limit = page.locator('#suggestion-limit'), message = page.locator('#suggestion-limit-message');
  const save = page.locator('#settings-save'), feedback = page.locator('#settings-message.error');
  const savedLimit = await limit.inputValue(), savedMessage = await message.inputValue();
  const draft = 'Keep this Workflow draft while the clipboard is pending.';
  const writes = writeCount();
  await limit.fill('0');
  await message.fill(draft);
  await save.click();
  assert.equal(await limit.evaluate(node => document.activeElement === node && !node.validity.valid), true);
  await feedback.filter({ hasText: 'Correct Weekly suggestion limit in Workflow.' }).waitFor();
  await message.focus();
  await message.evaluate(node => node.setSelectionRange(3, 17, 'backward'));

  const snapshot = () => page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const get = id => document.getElementById(id);
    const banner = get('app-status'), scroller = get('settings-scroll'), editor = get('suggestion-limit-message');
    const box = node => node.getBoundingClientRect().toJSON();
    return {
      feedback: get('settings-message').textContent,
      banner: { text: banner.textContent, className: banner.className, position: getComputedStyle(banner).position, box: box(banner) },
      layout: [box(get('settings-view')), box(scroller), box(get('settings-save').closest('.settings-save-bar')), box(editor)],
      scroll: [scrollX, scrollY, scroller.scrollLeft, scroller.scrollTop],
      focus: document.activeElement.id,
      selection: [editor.selectionStart, editor.selectionEnd, editor.selectionDirection],
      draft: [get('suggestion-limit').value, editor.value],
      clipboard: get('patron-copy-status').textContent
    };
  });
  const before = await snapshot();
  assert.equal(before.banner.text, before.feedback);
  assert.equal(before.banner.className, 'status-message error');
  assert.equal(before.banner.position, 'static');
  assert.ok(before.banner.box.height > 0, 'The real application banner occupies space above Settings.');
  assert.equal(before.focus, 'suggestion-limit-message');
  assert.deepEqual(before.selection, [3, 17, 'backward']);
  assert.deepEqual(before.draft, ['0', draft]);
  assert.equal(writeCount(), writes, 'The weekly limit blocks the first Save.');
  await page.evaluate(() => window.finishPatronCopy());
  assert.deepEqual(await snapshot(), before, 'A late copy cannot change validation, the banner, Settings layout, or the active editor.');
  await save.click();
  assert.equal(await limit.evaluate(node => document.activeElement === node && !node.validity.valid), true);
  assert.equal(writeCount(), writes, 'The weekly limit still blocks Save after the clipboard completes.');
  await limit.fill(savedLimit);
  await message.fill(savedMessage);
}

async function runNavigationSupport(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(
    browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage();
  const brandingSpacingRoot = path.join(args.artifactRoot, 'branding-preview-spacing');
  await fs.mkdir(brandingSpacingRoot, { recursive: true });
  const recordBrandingSpacing = settingsSpacingRecorder(page, brandingSpacingRoot);
  let navigationWrites = 0;
  page.on('request', request => {
    if (!isReadRequest(request, args.baseOrigin) &&
        new URL(request.url()).pathname.startsWith('/api/asap/staff/')) navigationWrites += 1;
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/?request=${args.primaryRequestId}`);
    await page.locator('#request-dialog[open]').waitFor();
    const recent = await page.evaluate(() => Object.keys(sessionStorage)
      .filter(key => key.startsWith('asap.staff.recent.title_request.'))
      .map(key => JSON.parse(sessionStorage.getItem(key))));
    assert.equal(recent.length, 1);
    assert.deepEqual(recent[0][0], { type: 'title_request', id: args.primaryRequestId });
    assert.equal(await page.locator('.related-requests').count(), 1);
    await page.getByRole('button', { name: 'Close request details' }).click();
    await page.locator('#request-search').fill('no such request in this queue');
    await page.locator('#recent-work summary').click();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'recent-request-switcher');
    await page.locator('#recent-request-list button').first().click();
    await page.locator('#request-dialog[open]').waitFor();
    assert.equal(await page.locator('#request-search').inputValue(), '',
      'Following a recent request must clear a filter that hides the target');
    assert.equal(new URL(page.url()).searchParams.get('request'), args.primaryRequestId);
    await page.getByRole('button', { name: 'Close request details' }).click();
    const staleRecentId = '9223372036854775807';
    await page.evaluate(({ staleId, existingId }) => {
      const key = Object.keys(sessionStorage).find(item => item.startsWith('asap.staff.recent.title_request.'));
      sessionStorage.setItem(key, JSON.stringify([
        { type: 'additional_copy', id: existingId },
        { type: 'title_request', id: staleId },
        { type: 'title_request', id: existingId }
      ]));
    }, { staleId: staleRecentId, existingId: args.primaryRequestId });
    await page.locator('#refresh-queue').click();
    await page.locator('#recent-work summary').click();
    await page.locator('#recent-request-list button').filter({ hasText: staleRecentId }).click();
    await page.waitForFunction(id => !document.querySelector('#recent-request-list')?.textContent.includes(id),
      staleRecentId);
    assert.equal(await page.locator('#request-dialog').isVisible(), false,
      'A stale recent item must not open an unauthorized or missing request');
    assert.equal(await page.locator('#recent-request-list button').count(), 1,
      'A type-colliding additional-copy recent item must be ignored');

    for (const filter of ['similar', 'unique']) {
      const listResponse = await readTitlePage(context.request, args.baseOrigin, { scope: 'all', similarity: filter });
      assert.equal(listResponse.status(), 200);
      const expected = (await listResponse.json()).total;
      await page.locator('#similar-filter').selectOption(filter);
      if (expected === 0) {
        await page.locator('#queue-empty').waitFor();
      } else {
        await page.locator('#request-grid .gridjs-summary').filter({ hasText: `of ${expected} results` }).waitFor();
      }
    }
    let releaseScopedQueue;
    const scopedQueueGate = new Promise(resolve => { releaseScopedQueue = resolve; });
    let scopedQueueRequested;
    const scopedQueueStarted = new Promise(resolve => { scopedQueueRequested = resolve; });
    const holdScopedQueue = async route => {
      if (route.request().postDataJSON().scope !== '2') return route.continue();
      scopedQueueRequested();
      await scopedQueueGate;
      await route.continue();
    };
    await page.route(`**${titleQueuePath}`, holdScopedQueue);
    const scopedQueueResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === titleQueuePath && response.request().postDataJSON().scope === '2');
    try {
      await page.locator('#library-scope').selectOption('2');
      await scopedQueueStarted;
      await page.waitForFunction(() => document.querySelectorAll('#request-grid a.grid-open').length === 0);
      assert.equal(await page.locator('#similar-filter').inputValue(), 'all');
      assert.equal(await page.locator('#queue-empty').isVisible(), false, 'An outstanding scope read is not an empty stage.');
      assert.match(await page.locator('#status-count-state').textContent(), /Counts loading/,
        'The deliberately held scope read keeps count feedback in its loading state');
    } finally {
      releaseScopedQueue();
      await scopedQueueResponse.catch(() => {});
      await page.unroute(`**${titleQueuePath}`, holdScopedQueue);
    }
    await scopedQueueResponse;
    await page.locator('#refresh-queue:not([disabled])').waitFor();
    await page.waitForFunction(() => document.querySelector('#status-count-state')?.textContent === '');
    const changedDetailPath = `**/api/asap/staff/title-requests/${args.primaryRequestId}*`;
    const changedListPath = `**${titleQueuePath}`;
    const primary = await (await context.request.get(`${args.baseOrigin}/api/asap/staff/title-requests/${args.primaryRequestId}`)).json();
    const changedRow = { ...primary, status: 'pending_hold' };
    const changedDetail = async route => {
      const response = await route.fetch();
      const request = await response.json();
      await route.fulfill({ response, json: { ...request, status: 'pending_hold' } });
    };
    const changedList = route => includeTitleFixture(route, changedRow);
    await page.route(changedDetailPath, changedDetail);
    await page.route(changedListPath, changedList);
    try {
      await page.locator('#recent-work summary').click();
      await page.locator('#recent-request-list button').first().click();
      await page.locator('#request-dialog[open]').waitFor();
      assert.equal(await page.locator('[data-status="pending_hold"]').getAttribute('aria-selected'), 'true');
      assert.equal(new URL(page.url()).searchParams.get('stage'), 'pending_hold');
      await page.getByRole('button', { name: 'Close request details' }).click();
      await page.getByRole('link', { name: `Open request ${args.primaryRequestId}:`, exact: false }).waitFor();
    } finally {
      await page.unroute(changedDetailPath, changedDetail);
      await page.unroute(changedListPath, changedList);
    }

    const inactiveConfigurationResponse = await context.request.get(`${args.baseOrigin}/api/asap/config?libraryOrgId=2`);
    assert.equal(inactiveConfigurationResponse.status(), 200);
    const inactiveConfiguration = await inactiveConfigurationResponse.json();
    const inactiveDetail = async route => {
      const response = await route.fetch();
      const request = await response.json();
      await route.fulfill({ response, json: { ...request, status: 'pending_hold',
        libraryOrgId: 999999, libraryOrgName: 'Inactive library' } });
    };
    const inactiveList = route => includeTitleFixture(route, { ...changedRow, libraryOrgId: 999999, libraryOrgName: 'Inactive library' });
    const inactiveConfig = route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify(inactiveConfiguration) });
    await page.route(changedDetailPath, inactiveDetail);
    await page.route(changedListPath, inactiveList);
    await page.route('**/api/asap/config?libraryOrgId=999999', inactiveConfig);
    try {
      await page.locator('#recent-work summary').click();
      await page.locator('#recent-request-list button').first().click();
      await page.locator('#request-dialog[open]').waitFor();
      assert.equal(await page.locator('#library-scope').inputValue(), 'all',
        'An inactive library recent item must use the authorized all-library queue');
      assert.equal(await page.locator('[data-status="pending_hold"]').getAttribute('aria-selected'), 'true');
      await page.getByRole('button', { name: 'Close request details' }).click();
    } finally {
      await page.unroute(changedDetailPath, inactiveDetail);
      await page.unroute(changedListPath, inactiveList);
      await page.unroute('**/api/asap/config?libraryOrgId=999999', inactiveConfig);
    }

    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=system#settings-polaris`);
    await page.locator('#leap-bib-url-pattern').waitFor({ state: 'visible' });
    await verifyCrossPanelSettingsValidation(page, () => navigationWrites);
    report.settingsNativeValidation = true;

    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=2#settings-smtp`);
    await page.locator('#settings-smtp').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#email-postmark-token').isDisabled(), true);
    assert.equal(await page.locator('#email-clear-postmark-token').isDisabled(), true);
    assert.equal(await page.locator('[data-setting-key="postmarkToken"] .settings-override-toggle').count(), 0);
    assert.equal(await page.locator('#settings-nav-smtp').textContent(), 'Email / Postmark');
    const readiness = await page.evaluate(async () =>
      (await fetch('/api/asap/staff/email-readiness')).json());
    if (readiness.state !== 'ready') {
      await page.locator('#email-readiness-warning').waitFor({ state: 'visible' });
    }

    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=2#settings-patron`);
    await page.locator('#settings-patron').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-scope').inputValue(), '2');
    assert.equal(await page.locator('#patron-public-url').inputValue(),
      `${args.baseOrigin}/patron/?libraryOrgId=2`);
    assert.match(await page.locator('#patron-loader-markup').inputValue(), /data-asap-suggestions/);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async () => { throw new Error('denied'); } }
    }));
    await page.locator('#copy-patron-iframe').click();
    await page.locator('#patron-copy-status').filter({ hasText: /could not be copied/ }).waitFor();
    assert.doesNotMatch(await page.locator('#patron-copy-status').textContent(), /copied\.$/);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async text => { window.__copiedPatronText = text; } }
    }));
    await page.locator('#copy-patron-loader').click();
    await page.locator('#patron-copy-status').filter({ hasText: /copied\./ }).waitFor();
    assert.equal(await page.evaluate(() => window.__copiedPatronText),
      await page.locator('#patron-loader-markup').inputValue());
    await verifySettingsClipboardIsolation(page, () => navigationWrites);
    report.settingsClipboardIsolation = true;

    await openPatronCodeConfiguration(page);
    while (await page.locator('#patron-codes-editor button').count()) await page.locator('#patron-codes-editor button').first().click();
    await page.locator('#patron-code-picker').fill('Adult');
    await page.locator('#patron-code-picker').press('ArrowDown');
    await page.locator('#patron-code-picker').press('Enter');
    assert.ok(await page.locator('#patron-codes-editor [data-code-id]').count() > 0);
    while (await page.locator('#patron-codes-editor button').count()) await page.locator('#patron-codes-editor button').first().click();

    await page.locator('#patron-code-eligibility-enabled').check();
    await page.locator('#patron-code-warning').filter({ hasText: /allows all patron codes/ }).waitFor();
    await page.locator('#settings-nav-patron').click();
    await page.locator('#branding-logo').setInputFiles({
      name: 'preview.gif', mimeType: 'image/gif',
      // An opaque 160×48 two-color GIF makes the preview visibly reviewable.
      buffer: Buffer.from('R0lGODlhoAAwAPAAAAddh/O8SCwAAAAAoAAwAAAIxgABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLlzBjypxJs6bNmzhz6tzJs6fPn0CDCh1KtKjRowQDKF3KtKnTp1CjSp1KtarVq1izat3KtavXr2DDih1LtqzZs2jTql3Ltq3bt3Djyp1Lt67du3jz6t3Lt6/fv4ADCx5MuLDhw4gTK17MuLHjx0yRSp5MubLly5gza97MubPnz6BDix5NurTp06hTq17NurXQgAA7', 'base64')
    });
    await page.locator('#branding-preview-source').filter({ hasText: /Unsaved image preview/ }).waitFor();
    await page.waitForFunction(() => {
      const image = document.getElementById('branding-preview');
      const bounds = image.getBoundingClientRect();
      return !image.hidden && image.complete && image.naturalWidth === 160 && image.naturalHeight === 48 &&
        bounds.width >= 128 && bounds.height >= 38;
    });
    const writesBeforePreview = navigationWrites;
    const selectedLogo = await page.locator('#branding-logo').inputValue();
    report.brandingVisiblePreview = [];
    for (const [layout, width] of [['columns', 1280], ['stacked', 390]]) {
      await page.setViewportSize({ width, height: 900 });
      const previewSpacing = await recordBrandingSpacing(`supplemental-branding-visible-preview-${layout}`);
      const visible = await page.locator('#branding-preview').evaluate(image => {
        const layout = image.closest('.settings-branding-layout');
        const controls = layout.querySelector(':scope > div');
        const source = controls.querySelector('#branding-preview-source');
        const bounds = element => element.getBoundingClientRect().toJSON();
        return { layout: bounds(layout), image: bounds(image), controls: bounds(controls), source: bounds(source),
          grid: bounds(controls.querySelector('.settings-grid')), sourceLabel: source.textContent,
          sourceProtocol: new URL(image.currentSrc).protocol, loaded: image.complete,
          naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight };
      });
      const screenshot = `branding-unsaved-visible-preview-${layout}.png`;
      report.brandingVisiblePreview.push({ mode: layout, scope: previewSpacing.scope, ...visible,
        screenshot, spacingReceipt: 'branding-preview-spacing/settings-spacing.json' });
      await page.screenshot({ path: path.join(args.artifactRoot, screenshot), fullPage: true });
      assert.equal(previewSpacing.scope, '2');
      assert.equal(visible.loaded, true); assert.equal(visible.sourceProtocol, 'blob:');
      assert.equal(visible.naturalWidth, 160); assert.equal(visible.naturalHeight, 48);
      assert.match(visible.sourceLabel, /Unsaved image preview/);
      assert.ok(visible.image.width >= 128 && visible.image.height >= 38, 'The loaded Branding preview is visibly sized.');
      assert.ok(visible.source.bottom <= visible.grid.top, 'Preview information stays above the editing controls.');
      for (const box of [visible.image, visible.controls, visible.source, visible.grid]) {
        assert.ok(box.left >= visible.layout.left && box.right <= visible.layout.right,
          `Branding stays inside the layout at ${width}px: ${JSON.stringify(visible)}`);
      }
      if (layout === 'columns') {
        assert.ok(visible.image.right < visible.controls.left && Math.abs(visible.image.top - visible.controls.top) < 1,
          'The preview and controls share the top of adjacent columns.');
      } else {
        assert.ok(visible.image.bottom < visible.controls.top && Math.abs(visible.image.left - visible.controls.left) < 1,
          'The preview stacks above the aligned controls on a narrow screen.');
      }
      assert.equal(await page.locator('#branding-logo').inputValue(), selectedLogo);
    }
    await fs.writeFile(path.join(brandingSpacingRoot, 'visible-preview.json'), JSON.stringify(report.brandingVisiblePreview, null, 2));
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(navigationWrites, writesBeforePreview, 'Capturing the visible preview never writes an API.');
    let prematureSettingsSaves = 0;
    const unexpectedSettingsSave = route => {
      prematureSettingsSaves += 1;
      return route.continue();
    };
    await page.route('**/api/asap/staff/settings', unexpectedSettingsSave);
    await page.locator('#settings-save').click();
    await page.locator('#settings-message').filter({ hasText: /selected logo image is still a draft/ }).waitFor();
    assert.equal(prematureSettingsSaves, 0, 'Main settings save must not discard an unuploaded image');
    assert.match(await page.locator('#branding-logo').inputValue(), /preview\.gif$/);
    await page.unroute('**/api/asap/staff/settings', unexpectedSettingsSave);
    let releaseLogoRequest;
    let signalLogoRequest;
    const logoRequestSeen = new Promise(resolve => { signalLogoRequest = resolve; });
    const heldLogoRequest = new Promise(resolve => { releaseLogoRequest = resolve; });
    const delayedLogo = async route => {
      signalLogoRequest();
      await heldLogoRequest;
      await route.fulfill({
        status: 409, contentType: 'application/json',
        body: JSON.stringify({ code: 'stale_version', message: 'The settings changed elsewhere.' })
      });
    };
    await page.route('**/api/asap/staff/settings/logo?orgId=2', delayedLogo);
    await decideConfirmation(page, () => page.locator('#save-branding-logo').click(), dialog => dialog.accept());
    await logoRequestSeen;
    assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), true);
    const brandingAltDuringSave = await page.locator('#branding-alt').inputValue();
    await page.locator('#branding-alt').evaluate(input => input.focus());
    await page.keyboard.type('late alternate text');
    assert.equal(await page.locator('#branding-alt').inputValue(), brandingAltDuringSave,
      'A later alternate-text draft must not be entered during an in-flight image save');
    await assert.rejects(() => page.locator('#discard-branding-draft').click({ timeout: 500 }));
    assert.match(await page.locator('#branding-logo').inputValue(), /preview\.gif$/,
      'An in-flight image selection cannot be discarded while its request may commit');
    await page.locator('#settings-scope').selectOption('system');
    assert.equal(await page.locator('#settings-scope').inputValue(), '2',
      'An in-flight logo save must retain its owning Settings scope');
    await page.locator('#settings-refresh').click();
    assert.match(await page.locator('#settings-message').textContent(), /Wait for the settings change to finish before reloading/);
    await assert.rejects(() => page.locator('#settings-discard').click({ timeout: 500 }));
    assert.match(await page.locator('#branding-logo').inputValue(), /preview\.gif$/);
    await page.locator('[data-view="queue"]').click();
    assert.equal(await page.locator('#settings-patron').isVisible(), true,
      'View navigation must wait for the logo save result');
    await page.evaluate(() => {
      const url = new URL(window.location.href);
      url.searchParams.set('settingsScope', 'system');
      window.history.pushState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.waitForFunction(() => new URL(location.href).searchParams.get('settingsScope') === '2');
    assert.match(await page.locator('#settings-message').textContent(), /Wait for the settings change/);
    releaseLogoRequest();
    await page.locator('#branding-status').filter({ hasText: /image preview is still unsaved/ }).waitFor();
    assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), false);
    await page.unroute('**/api/asap/staff/settings/logo?orgId=2', delayedLogo);
    assert.equal(await page.locator('#clear-branding-logo').isDisabled(), true,
      'A conflicting Settings version cannot clear the saved logo before explicit resolution');
    assert.equal(await page.locator('#save-branding-logo').isDisabled(), true);
    assert.doesNotMatch(await page.locator('#branding-preview-source').textContent(), /Save the image to publish/i,
      'A conflicted preview must not direct staff to a locked Save action');
    assert.equal(await page.locator('#settings-save-title').textContent(), 'Conflict; edits retained');
    const conflictLayout = await settingsLayout(page);
    assertBoundedSettings(conflictLayout);
    assert.match(await page.locator('#settings-save-detail').innerText(), /Copy any edits you need to keep/);
    assert.match(await page.locator('#branding-logo').inputValue(), /preview\.gif$/,
      'A logo conflict must retain the unsaved image selection');
    const systemEmbed = page.getByRole('button', { name: 'Open System embed settings' });
    await decideConfirmation(page, () => systemEmbed.click(), dialog => dialog.dismiss());
    assert.equal(await page.locator('#settings-scope').inputValue(), '2');
    assert.match(await page.locator('#branding-preview-source').textContent(), /Unsaved image preview/);
    await decideConfirmation(page, () => systemEmbed.click(), dialog => dialog.accept());
    await page.waitForFunction(() => !document.getElementById('settings-form').hidden &&
      document.getElementById('settings-scope').value === 'system');
    assert.equal(await page.locator('#branding-logo').inputValue(), '');
    assert.equal(await page.locator('#discard-branding-draft').isVisible(), false);
    assert.equal(await page.locator('#patron-public-links').isVisible(), false,
      'System scope must not display a library-specific patron URL');
    assert.equal(await systemEmbed.isVisible(), false);
    assert.match(await page.locator('#ui-system-not-enabled-msg').locator('..').textContent(), /\{\{library\}\}/);
    assert.match(await page.locator('#ui-misconfigured-msg').locator('..').textContent(), /\{\{library\}\}/);
    assert.equal(await page.locator('#branding-alt').inputValue(), 'Browser saved system alt');
    assert.match(await page.locator('#branding-preview-source').textContent(),
      /Effective alternate text: Browser saved system alt/);
    assert.doesNotMatch(await page.locator('#branding-preview-source').textContent(),
      /Unsaved alternate text draft/);
    const missingSystemAlt = async route => {
      const response = await route.fetch();
      const body = await response.json();
      const settings = body.data?.effective ? body.data : body;
      settings.stored.configuredSystem.branding.altText = null;
      settings.effective.logoAltText = 'Library Logo';
      await route.fulfill({ response, body: JSON.stringify(body) });
    };
    await page.route('**/api/asap/staff/settings?orgId=system', missingSystemAlt);
    try {
      await page.reload();
      await page.locator('#settings-patron').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#branding-alt').inputValue(), 'Library Logo');
    } finally {
      await page.unroute('**/api/asap/staff/settings?orgId=system', missingSystemAlt);
    }
    assert.match(await page.locator('#branding-preview-source').textContent(),
      /Effective alternate text: Library Logo/);
    assert.doesNotMatch(await page.locator('#branding-preview-source').textContent(),
      /Unsaved alternate text draft/);
    assert.equal(await page.locator('#branding-preview').getAttribute('alt'), 'Library Logo');

    await page.goto(`${args.baseOrigin}/staff/?stage=settings#settings-templates`);
    await page.locator('#settings-templates').waitFor({ state: 'visible' });
    const originalSubject = await page.locator('#email-submit-subject').inputValue();
    const submissionCard = page.locator('[data-template-key="suggestion_submitted"]');
    assert.equal(await submissionCard.locator('[data-template-toggle]').getAttribute('aria-expanded'), 'false');
    await submissionCard.locator('[data-template-toggle]').click();
    await page.evaluate(() => {
      const subject = document.getElementById('email-submit-subject');
      subject.focus();
      subject.setSelectionRange(0, 0);
      subject.dispatchEvent(new Event('select', { bubbles: true }));
    });
    const placeholderTrigger = page.getByRole('button', { name: 'Insert placeholder into Submission confirmation Subject', exact: true });
    const placeholderPicker = page.locator('#email-submit-subject-placeholders');
    await placeholderTrigger.click();
    await placeholderPicker.waitFor({ state: 'visible' });
    assert.equal(await placeholderPicker.evaluate(node => node.matches(':popover-open')), true);
    assert.equal(await placeholderTrigger.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await placeholderPicker.locator('button[data-placeholder-key]:visible')
      .evaluateAll(buttons => buttons.map(button => button.dataset.placeholderKey)),
      patronPlaceholders.suggestion_submitted);
    await placeholderPicker.locator('[data-placeholder-key="name"]').click();
    assert.equal(await page.locator('#email-submit-subject').inputValue(), `{{name}}${originalSubject}`);
    assert.equal(await placeholderPicker.evaluate(node => node.matches(':popover-open')), false);
    assert.equal(await placeholderTrigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#settings-save-title').textContent(), 'Unsaved changes');
    assert.equal(await page.locator('#email-submit-subject').evaluate(node => node === document.activeElement), true);
    assertBoundedSettings(await settingsLayout(page));
    await decideConfirmation(page, () => page.locator('#settings-discard').click(), dialog => dialog.accept());
    await page.waitForFunction(expected => document.getElementById('email-submit-subject').value === expected,
      originalSubject);
    assert.equal(await page.locator('.settings-save-bar.attention').count(), 0);
    assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
    assert.equal(await page.locator('#settings-discard').isHidden(), true);
    assert.equal(await page.locator('#settings-save').isDisabled(), true);
    assert.equal(await page.locator('#settings-reset-trigger').isHidden(), true);

    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=2#settings-workflow`);
    await page.locator('#settings-workflow').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-scope').inputValue(), '2');
    await page.locator('[data-view="queue"]').click();
    await page.locator('#queue-view').waitFor({ state: 'visible' });
    await page.locator('[data-view="settings"]').click();
    await page.locator('#settings-view').waitFor({ state: 'visible' });
    assert.equal(new URL(page.url()).searchParams.get('settingsScope'), '2');
    assert.equal(new URL(page.url()).hash, '#settings-workflow');
    await page.reload();
    await page.locator('#settings-workflow').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-scope').inputValue(), '2');

    await page.goto(`${args.baseOrigin}/staff/?stage=settings#settings-workflow`);
    await page.locator('#settings-workflow').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-scope').inputValue(), 'system');
    const scopedEmailReadiness = route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ state: new URL(route.request().url()).searchParams.get('organizationId') === '2'
        ? 'not_configured' : 'ready' })
    });
    await page.route('**/api/asap/staff/email-readiness*', scopedEmailReadiness);
    await page.locator('#settings-scope').selectOption('2');
    await page.waitForFunction(() => document.querySelector('#email-readiness-warning')?.textContent
      .includes('Email delivery is not configured'));
    await page.waitForFunction(() => !document.getElementById('settings-form').hidden &&
      !document.getElementById('settings-form').inert && document.getElementById('settings-save-scope').textContent !== 'System level');
    await page.locator('#settings-scope').selectOption('system');
    await page.locator('#email-readiness-warning').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !document.getElementById('settings-form').hidden &&
      !document.getElementById('settings-form').inert && document.getElementById('settings-save-scope').textContent === 'System level');
    await page.unroute('**/api/asap/staff/email-readiness*', scopedEmailReadiness);
    assert.equal(await page.locator('#settings-nav [role="tab"][tabindex="0"]').count(), 1);
    await page.locator('#settings-nav-workflow').focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-nav-patron');
    assert.equal(await page.locator('#settings-nav-workflow').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('#settings-nav') === null), true,
      'Tab must leave the Settings tablist after arrow navigation');
    await page.locator('#suggestion-limit').fill('17');
    await decideConfirmation(page, () => page.evaluate(() => {
      const url = new URL(window.location.href);
      url.searchParams.set('settingsScope', '2');
      window.history.pushState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }), dialog => dialog.dismiss());
    await page.waitForFunction(() => new URL(window.location.href).searchParams.get('settingsScope') === 'system');
    assert.equal(await page.locator('#suggestion-limit').inputValue(), '17',
      'A rejected Settings scope deep link must retain unsaved values');
    await page.locator('#settings-nav-patron').click();
    await page.locator('#settings-patron').waitFor({ state: 'visible' });
    await page.goBack();
    await page.locator('#settings-workflow').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#suggestion-limit').inputValue(), '17',
      'Back to a Settings subsection must preserve unsaved values');
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'settings-workflow-deep-link');
    await page.route('**/api/asap/staff/session', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        authenticated: true, accessAllowed: true, antiforgeryToken: 'replacement',
        staff: {
          id: args.staffIdentity.staffId, tenantId: args.staffIdentity.tenantId,
          authenticationEmail: args.staffIdentity.email, role: 'staff', organizationId: 2
        }
      })
    }));
    await decideConfirmation(page, () => page.locator('[data-view="queue"]').click(), dialog => dialog.accept());
    await page.locator('#workspace').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#recent-request-list button').count(), 0,
      'A replacement account must not inherit the previous account’s recents');
    assert.equal(await page.locator('#request-grid .request-title-link').count(), 0,
      'A replacement account must not inherit the previous account’s protected queue');
    assert.deepEqual(errors, []);
    assert.equal(traffic.externalRequests, 0);
  } finally {
    await context.close();
  }

  const ordinary = await createContext(browser, { width: 390, height: 844 }, args.baseOrigin,
    args.staffIdentity);
  try {
    const staffPage = await ordinary.context.newPage();
    await staffPage.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=system#settings-workflow`,
      { waitUntil: 'networkidle' });
    await staffPage.locator('#queue-view').waitFor({ state: 'visible' });
    assert.equal(await staffPage.locator('#settings-view').isVisible(), false,
      'A library staff account must not render a deep-linked Settings scope');
    assert.equal(ordinary.traffic.externalRequests, 0);
  } finally {
    await ordinary.context.close();
  }
}

async function runProfileSessionReplacementCase(browser, args, detectBeforeResponse, conflict = false) {
  const { context, traffic } = await createContext(
    browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/`);
    await waitForTitleGrid(page);
    const sessionResponse = await context.request.get(`${args.baseOrigin}/api/asap/staff/session`);
    assert.equal(sessionResponse.status(), 200);
    const originalSession = await sessionResponse.json();
    let releaseProfile;
    const profileGate = new Promise(resolve => { releaseProfile = resolve; });
    let profileRequested;
    const profileStarted = new Promise(resolve => { profileRequested = resolve; });
    let profileSubmissions = 0;
    await page.route('**/api/asap/staff/profile', async route => {
      profileSubmissions += 1;
      profileRequested();
      await profileGate;
      await route.fulfill({ status: conflict ? 409 : 200, contentType: 'application/json',
        body: conflict ? JSON.stringify({ message: 'The profile changed.' }) :
          JSON.stringify({ staff: { ...originalSession.staff,
            weeklyActionSummaryEmail: 'saved-before-switch@example.org' } }) });
    });
    await page.getByRole('button', { name: 'Profile' }).click();
    await page.locator('#weekly-email').fill('saved-before-switch@example.org');
    await page.getByRole('button', { name: 'Save profile' }).click();
    await profileStarted;
    await page.evaluate(() => document.querySelector('#profile-form')
      .dispatchEvent(new Event('submit', { cancelable: true })));
    await page.waitForTimeout(50);
    assert.equal(profileSubmissions, 1, 'an unresolved Profile save cannot dispatch again');
    assert.equal(await page.locator('#weekly-email').isDisabled(), true);
    await page.route('**/api/asap/staff/session', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ authenticated: true,
        accessAllowed: true, antiforgeryToken: 'replacement', staff: {
          id: args.staffIdentity.staffId, tenantId: args.staffIdentity.tenantId,
          authenticationEmail: args.staffIdentity.email, role: 'staff', organizationId: 2
        } }) }));
    if (detectBeforeResponse) {
      // The pending save protects the Profile route. A separate protected read
      // still detects replacement access before the unresolved POST returns.
      await page.locator('[data-view="queue"]').click();
      assert.equal(await page.locator('#profile-view').isVisible(), true);
      await page.evaluate(() => document.querySelector('#refresh-queue').click());
      await page.locator('#workspace').waitFor({ state: 'hidden' });
    }
    releaseProfile();
    await page.locator('#workspace').waitFor({ state: 'hidden' });
    const expectedMessage = conflict ? /Profile could not be saved.*Sign in again/i :
      /Profile saved.*Sign in again/i;
    await page.locator('#signed-out-message').filter({ hasText: expectedMessage }).waitFor();
    assert.match(await page.locator('#signed-out-message').textContent(), expectedMessage,
      'A profile response must report whether the save committed when the session changes');
    assert.equal(await page.locator('#recent-request-list button').count(), 0);
    await page.waitForTimeout(50);
    assert.deepEqual(errors, []);
    assert.equal(traffic.externalRequests, 0);
  } finally {
    await context.close();
  }
}

async function runProfileSessionReplacement(browser, args) {
  await runProfileSessionReplacementCase(browser, args, false);
  await runProfileSessionReplacementCase(browser, args, true);
  await runProfileSessionReplacementCase(browser, args, false, true);
}

async function runSettingsUnconfirmedSessionCase(browser, args) {
  const { context, traffic } = await createContext(
    browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=2#settings-patron`);
    await page.locator('#settings-patron').waitFor({ state: 'visible' });
    await page.locator('#branding-logo').setInputFiles({
      name: 'pending.gif', mimeType: 'image/gif',
      buffer: Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64')
    });
    let signalStarted;
    let releaseUpload;
    const started = new Promise(resolve => { signalStarted = resolve; });
    const gate = new Promise(resolve => { releaseUpload = resolve; });
    await page.route('**/api/asap/staff/settings/logo?orgId=2', async route => {
      signalStarted();
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ code: 'branding_saved', data: {
          organizationId: 2, hasLogo: true, version: 'pending-upload'
        } }) })
        .catch(error => { if (!/closed|handled|aborted/i.test(error.message)) throw error; });
    });
    await page.locator('#save-branding-logo').click();
    await started;
    await page.route('**/api/asap/staff/session', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ authenticated: true,
        accessAllowed: true, antiforgeryToken: 'replacement', staff: {
          id: args.staffIdentity.staffId, tenantId: args.staffIdentity.tenantId,
          authenticationEmail: args.staffIdentity.email, role: 'staff', organizationId: 2
        } }) }));
    await page.evaluate(async () => {
      const { loadStaffSession } = await import('/staff/js/http.js');
      try { await loadStaffSession(); } catch { /* Session replacement is the test trigger. */ }
    });
    await page.locator('#workspace').waitFor({ state: 'hidden' });
    await page.locator('#signed-out-message').filter({ hasText: /Settings change outcome is uncertain/ }).waitFor();
    assert.equal(traffic.externalRequests, 0);
    assert.deepEqual(errors, []);
    releaseUpload();
  } finally {
    await context.close();
  }
}

async function runStaffRoster(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage(), errors = [], writes = [];
  const spacingRoot = path.join(args.artifactRoot, 'staff-roster-spacing');
  await fs.mkdir(spacingRoot, { recursive: true });
  const recordSpacing = settingsSpacingRecorder(page, spacingRoot);
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  page.on('request', request => {
    if (/\/api\/asap\/staff\/users(?:\/|$)/.test(new URL(request.url()).pathname) && request.method() !== 'GET') {
      writes.push({ path: new URL(request.url()).pathname, method: request.method(), body: request.postDataJSON() });
    }
  });
  const token = (await session(context, args.baseOrigin)).antiforgeryToken;
  const headers = { 'X-ASAP-Antiforgery': token };
  const readUsers = async () => {
    const result = await context.request.get(`${args.baseOrigin}/api/asap/staff/users`);
    assert.equal(result.status(), 200, await result.text()); return (await result.json()).users;
  };
  const seed = async (email, displayName, notificationEmail = email) => {
    const created = await context.request.post(`${args.baseOrigin}/api/asap/staff/users`, { headers,
      data: { email, role: 'staff', organizationId: 2 } });
    assert.equal(created.status(), 201, await created.text());
    const user = (await created.json()).user;
    const named = await context.request.patch(`${args.baseOrigin}/api/asap/staff/users/${user.id}`, { headers,
      data: { version: user.version, email, displayName, notificationEmail } });
    assert.equal(named.status(), 200, await named.text()); return (await named.json()).user;
  };
  const rowFor = id => page.locator(`.settings-staff-row[data-staff-id="${id}"]`);
  const settled = () => page.waitForFunction(() => !document.getElementById('settings-form').inert &&
    !document.getElementById('settings-form').hasAttribute('aria-busy') && !document.getElementById('staff-refresh').disabled);
  const save = async (row, id, status = 200) => {
    const receipt = page.waitForResponse(response => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === `/api/asap/staff/users/${id}`);
    await row.getByRole('button', { name: 'Save changes', exact: true }).click();
    const result = await receipt; assert.equal(result.status(), status, await result.text()); await settled(); return result.json();
  };
  const capture = async (viewport, state) => {
    await recordSpacing(`roster-${viewport}-${state}`);
    await scan(page, axeSource, args.artifactRoot, report, viewport, state);
    const containment = await page.evaluate(() => [...document.querySelectorAll(
      '.settings-staff-row input, .settings-staff-row select, .settings-staff-row button, .settings-staff-toolbar button, .settings-staff-filter input, #staff-add-form input, #staff-add-form select, #staff-add-form button')]
      .filter(control => control.getBoundingClientRect().height > 0).map(control => {
        const bounds = control.getBoundingClientRect(), owner = control.closest('.settings-staff-row, .settings-staff-toolbar, .settings-staff-filter, #staff-add-form').getBoundingClientRect();
        return { name: control.getAttribute('aria-label') || control.id || control.textContent.trim(),
          contained: bounds.left >= owner.left - 1 && bounds.right <= owner.right + 1 && bounds.left >= -1 && bounds.right <= innerWidth + 1 };
      }));
    assert.ok(containment.length > 0); assert.deepEqual(containment.filter(item => !item.contained), [], `${state}: clipped roster controls`);
    report.states.at(-1).staffContainment = containment;
  };
  try {
    const first = await seed('roster.adams@example.org', 'Rosa Adams <roster>', 'roster.primary@example.org');
    const second = await seed('roster.zimmer@example.org', 'Beth Zimmer');
    const inactive = await seed('roster.inactive@example.org', 'Quinn Aardvark', 'inactive.primary@example.org');
    const deactivated = await context.request.delete(`${args.baseOrigin}/api/asap/staff/users/${inactive.id}`, { headers,
      data: { version: inactive.version } });
    assert.equal(deactivated.status(), 200, await deactivated.text());
    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=system#settings-staff`);
    await rowFor(first.id).waitFor(); await settled();
    assert.equal(await page.locator('.settings-staff-summary[aria-expanded="true"]').count(), 0);
    assert.equal(await page.locator('#staff-add-form').isHidden(), true);
    assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
    assert.equal(writes.length, 0);
    const firstRow = rowFor(first.id), secondRow = rowFor(second.id), inactiveRow = rowFor(inactive.id);
    const filter = page.getByRole('checkbox', { name: 'Show inactive accounts', exact: true });
    const countsFor = (users, show) => {
      const active = users.filter(user => user.active !== false).length, inactive = users.length - active;
      return `${active} active ${active === 1 ? 'account' : 'accounts'} · ${inactive} inactive ${show ? `${inactive === 1 ? 'account' : 'accounts'} shown` : 'hidden'}`;
    };
    const initialUsers = await readUsers();
    assert.equal(await filter.isChecked(), false);
    assert.equal(await inactiveRow.isHidden(), true);
    assert.equal(await page.locator('#staff-roster-counts').textContent(), countsFor(initialUsers, false));
    const disclosure = firstRow.locator('.settings-staff-summary');
    assert.equal(await firstRow.locator('.settings-staff-heading strong').textContent(), 'Rosa Adams <roster>');
    assert.equal(await firstRow.locator('roster').count(), 0, 'runtime display names remain text');
    await capture('desktop', 'staff-roster-collapsed');
    await filter.check();
    assert.equal(await page.locator('#staff-roster-counts').textContent(), countsFor(initialUsers, true));
    assert.equal(await inactiveRow.locator('.status-badge').textContent(), 'Inactive');
    await capture('desktop', 'staff-roster-inactive-revealed');
    const mountedInactive = await inactiveRow.getByLabel(/^Email address/).elementHandle();
    await inactiveRow.locator('.settings-staff-summary').press('Enter');
    await inactiveRow.getByLabel(/^Email address/).fill('invalid-inactive-email');
    await filter.evaluate(input => { input.checked = false; input.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.equal(await filter.evaluate(input => input === document.activeElement), true);
    assert.equal(await inactiveRow.isHidden(), true);
    assert.equal(await mountedInactive.evaluate(input => input.willValidate), false);
    assert.equal(await page.locator('#settings-save-title').textContent(), 'Unsaved changes');
    assert.match(await page.locator('#settings-save-detail').innerText(), /correct invalid staff entries or cancel/i);
    await capture('desktop', 'staff-roster-inactive-draft-hidden');
    await page.keyboard.press('Space');
    assert.equal(await mountedInactive.evaluate(input => input === document.querySelector(`[data-staff-id="${input.closest('article').dataset.staffId}"] input[type="email"]`)), true);
    assert.equal(await inactiveRow.getByLabel(/^Email address/).inputValue(), 'invalid-inactive-email');
    await inactiveRow.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.keyboard.press('Escape');
    await filter.uncheck();
    assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
    await disclosure.focus(); await page.keyboard.press('Enter');
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
    assert.equal(await firstRow.getByLabel(/^Email address/).inputValue(), first.userPrincipalName);
    assert.equal(await firstRow.locator('input[type="email"]').count(), 1);
    assert.equal(await firstRow.getByText('Used for sign-in and notifications.', { exact: true }).count(), 1);
    assert.equal(await firstRow.getByRole('button', { name: 'Save changes', exact: true }).isEnabled(), true);
    await capture('desktop', 'staff-roster-expanded-mismatch');
    await page.keyboard.press('Space');
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
    assert.equal(await firstRow.locator('fieldset').evaluate(fieldset => fieldset.disabled && fieldset.matches(':disabled')), true);
    await page.keyboard.press('Enter');
    await secondRow.locator('.settings-staff-summary').click();
    await firstRow.getByLabel(/^Email address/).fill('invalid-email');
    await page.keyboard.press('Escape');
    assert.equal(await disclosure.evaluate(button => document.activeElement === button), true);
    assert.equal(await firstRow.getByText('Unsaved changes', { exact: true }).isVisible(), true);
    assert.equal(await firstRow.getByLabel(/^Email address/).isDisabled(), true);
    await disclosure.click();
    await page.locator('#settings-nav-patron').click();
    assert.equal(await firstRow.locator('fieldset').evaluate(fieldset => fieldset.disabled), true);
    assert.equal(await firstRow.getByLabel(/^Email address/).evaluate(input => input.willValidate), false);
    const note = page.locator('#patron-login-note'), originalNote = await note.inputValue();
    await note.fill('Roster native validation ownership probe');
    await page.locator('#settings-save').click();
    await page.locator('#settings-message').filter({ hasText: 'unsaved draft is blocking this action' }).waitFor();
    assert.equal(writes.length, 0);
    await note.fill(originalNote);
    await page.locator('#settings-nav-staff').click();
    await firstRow.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal((await readUsers()).find(user => user.id === first.id).notificationEmail, 'roster.primary@example.org', 'pure UI lifecycle never rewrites mismatched accepted emails');
    const synchronized = await save(firstRow, first.id);
    assert.equal(synchronized.user.userPrincipalName, first.userPrincipalName);
    assert.equal(synchronized.user.notificationEmail, first.userPrincipalName);
    assert.equal(writes.length, 1);

    await firstRow.getByLabel(/^Display name/).fill('Rosa Zulu');
    await firstRow.getByLabel(/^Email address/).fill('roster.saved@example.org');
    await firstRow.getByLabel(/^Role/).selectOption('admin');
    await firstRow.getByLabel(/^Library/).selectOption('82');
    await secondRow.getByLabel(/^Display name/).fill('Independent draft');
    await secondRow.getByLabel(/^Role/).selectOption('admin');
    await page.locator('#settings-nav-patron').click();
    await note.fill('Competing global Settings draft');
    await page.locator('#settings-nav-staff').click();
    await firstRow.getByRole('button', { name: 'Save changes', exact: true }).click();
    await page.locator('#settings-message').filter({ hasText: 'unsaved draft is blocking this action' }).waitFor();
    assert.equal(writes.length, 1);
    await disclosure.click(); await disclosure.click();
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Rosa Zulu');
    assert.equal(await secondRow.getByLabel(/^Display name/).inputValue(), 'Independent draft');
    await page.locator('#settings-nav-patron').click(); await note.fill(originalNote); await page.locator('#settings-nav-staff').click();
    await page.waitForFunction(() => !document.getElementById('settings-message').textContent.includes('blocking this action') &&
      !document.getElementById('app-status').textContent.includes('blocking this action'));
    await capture('desktop', 'staff-roster-independent-drafts');
    let failNextRoster = true;
    const failCommittedReview = async route => {
      if (route.request().method() === 'GET' && failNextRoster) {
        failNextRoster = false;
        await route.fulfill({ status: 503, json: { message: 'Committed roster review unavailable' } });
      } else await route.fallback();
    };
    await page.route(`${args.baseOrigin}/api/asap/staff/users`, failCommittedReview);
    const independentReceipt = page.waitForResponse(response => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === `/api/asap/staff/users/${second.id}`);
    await secondRow.getByRole('button', { name: 'Save changes', exact: true }).click();
    const independentResponse = await independentReceipt;
    assert.equal(independentResponse.status(), 200, await independentResponse.text());
    const independent = await independentResponse.json();
    await page.waitForFunction(() => document.getElementById('settings-form').inert &&
      !document.getElementById('settings-form').hasAttribute('aria-busy') &&
      document.getElementById('staff-access-status').textContent.includes('could not be refreshed'));
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Rosa Zulu');
    assert.equal(await page.locator('#settings-save-title').textContent(), 'Saved; reload needed');
    assertBoundedSettings(await settingsLayout(page));
    assert.equal(await page.locator('#settings-save-detail').innerText(), 'The save committed. Reload current settings before editing again.');
    await capture('desktop', 'staff-roster-preserved-review');
    assert.equal(await page.locator('#settings-refresh').evaluate(button => button.closest('form') === null), true);
    const reviewRetry = page.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/asap/staff/users');
    await page.locator('#settings-refresh').click();
    assert.equal((await reviewRetry).status(), 200); await settled();
    await page.unroute(`${args.baseOrigin}/api/asap/staff/users`, failCommittedReview);
    assert.equal(await page.locator('#settings-save-title').textContent(), 'Unsaved changes');
    assert.equal(independent.user.displayName, 'Independent draft'); assert.equal(independent.user.role, 'admin');
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Rosa Zulu');
    assert.equal(await firstRow.getByLabel(/^Email address/).inputValue(), 'roster.saved@example.org');
    assert.equal(await firstRow.getByLabel(/^Role/).inputValue(), 'admin'); assert.equal(await firstRow.getByLabel(/^Library/).inputValue(), '82');
    assert.equal(await firstRow.getByText('Unsaved changes', { exact: true }).isVisible(), true);
    await firstRow.getByLabel(/^Email address/).fill(second.userPrincipalName);
    await save(firstRow, first.id, 409);
    const unchanged = (await readUsers()).find(user => user.id === first.id);
    assert.equal(unchanged.displayName, first.displayName); assert.equal(unchanged.role, first.role); assert.equal(unchanged.organizationId, 2);
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Rosa Zulu');
    const external = await context.request.patch(`${args.baseOrigin}/api/asap/staff/users/${first.id}`, { headers,
      data: { version: unchanged.version, email: first.userPrincipalName, displayName: 'External Adams', notificationEmail: first.userPrincipalName } });
    assert.equal(external.status(), 200, await external.text());
    await firstRow.getByLabel(/^Email address/).fill('roster.saved@example.org');
    await save(firstRow, first.id, 409);
    await firstRow.getByText(/Saved values changed elsewhere/).waitFor();
    assert.equal(await firstRow.getByRole('button', { name: 'Save changes', exact: true }).isDisabled(), true);
    await capture('desktop', 'staff-roster-conflict');
    await firstRow.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'External Adams');
    const mountedEmail = await firstRow.getByLabel(/^Email address/).elementHandle();
    await firstRow.getByLabel(/^Email address/).fill('roster.saved@example.org');
    await firstRow.getByLabel(/^Display name/).fill('Rosa Zulu');
    await firstRow.getByLabel(/^Role/).selectOption('admin'); await firstRow.getByLabel(/^Library/).selectOption('82');
    const beforeSave = writes.length;
    const accepted = await save(firstRow, first.id);
    assert.equal(writes.length, beforeSave + 1, 'unified Save dispatches exactly one mutation');
    assert.equal(writes.at(-1).method, 'PUT');
    assert.deepEqual(writes.at(-1).body, { version: (await external.json()).user.version, email: 'roster.saved@example.org',
      displayName: 'Rosa Zulu', role: 'admin', organizationId: 82 });
    assert.equal(accepted.user.notificationEmail, 'roster.saved@example.org');
    assert.equal(await mountedEmail.evaluate(input => input === document.querySelector(`[data-staff-id="${input.closest('article').dataset.staffId}"] input[type="email"]`)), true);
    assert.equal(await disclosure.evaluate(button => document.activeElement === button), true);
    const order = await page.locator('.settings-staff-row').evaluateAll(rows => rows.map(row => ({ id: row.dataset.staffId, inactive: row.classList.contains('inactive') })));
    assert.ok(order.findIndex(row => row.id === second.id) < order.findIndex(row => row.id === first.id));
    assert.ok(order.findIndex(row => row.id === first.id) < order.findIndex(row => row.id === inactive.id));
    assert.equal(order.some((row, index) => row.inactive && order.slice(index + 1).some(next => !next.inactive)), false);
    await capture('desktop', 'staff-roster-saved-reordered');
    assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
    assert.equal((await page.locator('#settings-message').textContent()).includes('blocking this action'), false);
    assert.equal((await page.locator('#app-status').textContent()).includes('blocking this action'), false);

    await firstRow.getByLabel(/^Display name/).fill('Lifecycle draft');
    const beforeLifecycle = writes.length;
    await decideConfirmation(page, () => firstRow.getByRole('button', { name: 'Deactivate', exact: true }).click(), dialog => dialog.accept());
    await page.locator('#settings-message').filter({ hasText: 'unsaved draft is blocking this action' }).waitFor();
    assert.equal(writes.length, beforeLifecycle); assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Lifecycle draft');
    await decideConfirmation(page, () => page.locator('#staff-refresh').click(), dialog => dialog.dismiss());
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Lifecycle draft');
    await decideConfirmation(page, () => page.locator('#staff-refresh').click(), dialog => dialog.accept()); await settled();
    assert.equal(await firstRow.getByLabel(/^Display name/).inputValue(), 'Rosa Zulu');
    await filter.check();
    await inactiveRow.locator('.settings-staff-summary').click();
    await decideConfirmation(page, () => inactiveRow.getByRole('button', { name: 'Reactivate', exact: true }).click(), dialog => dialog.dismiss());
    assert.equal(writes.length, beforeLifecycle);
    const reactivate = page.waitForResponse(response => new URL(response.url()).pathname === `/api/asap/staff/users/${inactive.id}/reactivate`);
    await decideConfirmation(page, () => inactiveRow.getByRole('button', { name: 'Reactivate', exact: true }).click(), dialog => dialog.accept());
    assert.equal((await reactivate).status(), 200); await settled();
    assert.deepEqual(Object.keys(writes.at(-1).body), ['version']);
    assert.equal((await readUsers()).find(user => user.id === inactive.id).notificationEmail, 'inactive.primary@example.org');
    assert.equal(await page.locator('#staff-roster-counts').textContent(), countsFor(await readUsers(), true));

    await page.emulateMedia({ colorScheme: 'dark' });
    await capture('desktop-dark', 'staff-roster-expanded');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 760, height: 900 });
    await capture('tablet', 'staff-roster-expanded');
    await page.setViewportSize({ width: 390, height: 844 });
    await capture('mobile', 'staff-roster-expanded');
    await page.locator('#staff-add-toggle').click();
    assert.equal(await page.locator('#staff-add-email').evaluate(input => input === document.activeElement), true);
    const beforeCreate = writes.length;
    await page.locator('#staff-add-submit').click();
    await page.locator('#staff-access-status').filter({ hasText: 'Email address is required.' }).waitFor();
    assert.equal(writes.length, beforeCreate);
    await page.locator('#staff-add-email').fill('sam');
    assert.equal(await page.locator('#staff-access-status').textContent(), '', 'A nonempty partial address retires its owned required notice.');
    await page.locator('#staff-add-submit').click();
    assert.equal(await page.locator('#staff-add-email').evaluate(input => input.validity.valid), false);
    assert.equal(writes.length, beforeCreate, 'Partial email input remains blocked by native validation.');
    await page.locator('#staff-add-email').fill('roster.ui@example.org');
    assert.equal(await page.locator('#staff-access-status').textContent(), '', 'Correcting Email retires its owned required-field notice.');
    await page.locator('#staff-add-role').selectOption('staff'); await page.locator('#staff-add-organization').selectOption('2');
    await capture('mobile', 'staff-roster-add');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#staff-add-form').isHidden(), true);
    await page.locator('#staff-add-toggle').click();
    assert.equal(await page.locator('#staff-add-email').inputValue(), 'roster.ui@example.org');
    const created = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/asap/staff/users');
    await page.locator('#staff-add-submit').click(); const result = await created;
    assert.equal(result.status(), 201, await result.text()); await settled();
    const newUser = (await result.json()).user;
    assert.equal(newUser.userPrincipalName, newUser.notificationEmail); assert.equal(newUser.displayName, null);
    assert.equal(await page.locator('#staff-add-form').isHidden(), true);
    assert.equal(await page.locator('#staff-add-toggle').evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator('#staff-roster-counts').textContent(), countsFor(await readUsers(), true));
    const scopedRoster = page.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/asap/staff/users' && new URL(response.url()).searchParams.get('orgId') === '82');
    await page.locator('#settings-scope').selectOption('82');
    const scopedUsers = (await (await scopedRoster).json()).users; await settled();
    await page.waitForFunction(expected => document.getElementById('staff-roster-counts').textContent === expected, countsFor(scopedUsers, false));
    assert.equal(await filter.isChecked(), false, 'A new scope starts with inactive accounts hidden.');
    assert.equal(await rowFor(first.id).isVisible(), true); assert.equal(await rowFor(second.id).count(), 0);
    await filter.check();
    assert.deepEqual((await page.locator('.settings-staff-row').evaluateAll(rows => rows.map(row => row.dataset.staffId))).sort(), scopedUsers.map(user => user.id).sort());
    assert.equal(await page.locator('#staff-roster-counts').textContent(), countsFor(scopedUsers, true));
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture('desktop', 'staff-roster-library-scope');
    const librarySummary = rowFor(first.id).locator('.settings-staff-summary');
    const writesBeforeDisclosure = writes.length;
    const draftTitleBeforeDisclosure = await page.locator('#settings-save-title').textContent();
    assert.equal(await librarySummary.getAttribute('aria-expanded'), 'false');
    await librarySummary.click();
    const librarySpacing = await recordSpacing('supplemental-staff-roster-library-expanded');
    report.staffRosterLibraryExpanded = { scope: librarySpacing.scope, staffId: first.id,
      screenshot: 'staff-roster-library-expanded.png', spacingReceipt: 'staff-roster-spacing/settings-spacing.json' };
    await page.screenshot({ path: path.join(args.artifactRoot, report.staffRosterLibraryExpanded.screenshot), fullPage: true });
    await fs.writeFile(path.join(spacingRoot, 'library-expanded.json'), JSON.stringify(report.staffRosterLibraryExpanded, null, 2));
    assert.equal(librarySpacing.scope, '82');
    assert.equal(await librarySummary.getAttribute('aria-expanded'), 'true');
    assert.equal(await rowFor(first.id).getByLabel(/^Email address/).isVisible(), true);
    await librarySummary.click();
    assert.equal(await page.locator('#settings-save-title').textContent(), draftTitleBeforeDisclosure);
    assert.equal(writes.length, writesBeforeDisclosure, 'Expanding the scoped roster never writes a staff record.');
    const nativeInactive = await seed('roster.native.inactive@example.org', 'Native Inactive');
    const nativeDisabled = await context.request.delete(`${args.baseOrigin}/api/asap/staff/users/${nativeInactive.id}`, { headers,
      data: { version: nativeInactive.version } });
    assert.equal(nativeDisabled.status(), 200, await nativeDisabled.text());
    const nativeZoom = await verifyStaffRosterNativeZoom({ baseURL: args.baseOrigin, artifacts: args.artifactRoot,
      headers: { 'X-ASAP-Test-Staff-Id': args.superIdentity.staffId, 'X-ASAP-Test-Tenant-Id': args.superIdentity.tenantId,
        'X-ASAP-Test-Staff-Email': args.superIdentity.email }, activeId: first.id, inactiveId: nativeInactive.id });
    assert.deepEqual(nativeZoom.map(state => [state.physicalWidth, state.name]), [1280, 1440].flatMap(width =>
      ['staff-roster-collapsed', 'staff-roster-expanded', 'staff-roster-filter-hidden', 'staff-roster-add'].map(name => [width, name])));
    assert.deepEqual(errors, []); assert.equal(traffic.externalRequests, 0);
    report.staffRoster = { disclosures: true, independentDrafts: true, singleEmail: true, atomicSave: true,
      conflictRecovery: true, lifecycle: true, create: true, nativeValidationOwner: true, keyboardFocus: true, responsiveContainment: true,
      activeFilter: true, scopedCounts: true, hiddenDrafts: true, ownedFeedbackRecovery: true, independentSaves: true, preservedReviewRecovery: true, nativeZoom };
  } finally { await context.close(); }
}

async function runCurrentStaffPreferenceRevisions(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const external = await createContext(browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  const original = (await session(context, args.baseOrigin)).staff;
  async function reviseStaff(displayName, notificationEmail) {
    const current = await session(external.context, args.baseOrigin);
    const result = await external.context.request.patch(`${args.baseOrigin}/api/asap/staff/users/${original.id}`, {
      headers: { 'X-ASAP-Antiforgery': current.antiforgeryToken },
      data: { version: current.staff.version, email: original.authenticationEmail, displayName, notificationEmail }
    });
    assert.equal(result.status(), 200, await result.text());
    return (await session(external.context, args.baseOrigin)).staff;
  }
  try {
    await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=system#settings-staff`);
    await page.locator('#settings-form').waitFor({ state: 'visible' });
    await page.locator('#settings-nav-staff').click();
    const row = page.locator(`.settings-staff-row[data-staff-id="${original.id}"]`);
    await row.waitFor();
    await row.locator('.settings-staff-summary').click();
    await row.getByLabel(/^Display name/).fill('Authoritative browser actor');
    assert.equal(await row.getByLabel(/^Email address/).inputValue(), original.userPrincipalName,
      'The editor displays the stored authentication email; session authenticationEmail is its normalized identity key.');
    const profileSaved = page.waitForResponse(response => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === `/api/asap/staff/users/${original.id}`);
    await row.getByRole('button', { name: 'Save changes', exact: true }).click();
    const profileResponse = await profileSaved;
    assert.equal(profileResponse.status(), 200, await profileResponse.text());
    await page.locator('#staff-access-status').filter({ hasText: /Staff changes saved/ }).waitFor();
    await page.waitForFunction(() => !document.getElementById('settings-form').inert);
    const revised = (await session(context, args.baseOrigin)).staff;
    assert.notEqual(revised.version, original.version, 'real SQL Staff Access metadata write advances rowversion');
    assert.equal(revised.userPrincipalName, original.userPrincipalName);
    assert.equal(revised.notificationEmail, revised.userPrincipalName);
    for (const key of ['id', 'tenantId', 'authenticationEmail', 'role', 'organizationId']) assert.equal(revised[key], original[key]);
    assert.equal(await page.locator('#staff-identity').textContent(), revised.displayName);
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    assert.equal(await page.locator('#notification-email').textContent(), revised.notificationEmail);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'staff-access-current-preferences');

    for (const kind of ['Title', 'Additional Copy']) {
      const copy = kind === 'Additional Copy', id = copy ? args.staleCopyBId : args.staleTitleAId;
      const detailPath = `/api/asap/staff/${copy ? 'additional-copies' : 'title-requests'}/${id}`;
      const deletePath = `/api/asap/staff/${copy ? 'additional-copies' : 'requests'}/${id}`;
      const source = await context.request.get(args.baseOrigin + detailPath);
      assert.equal(source.status(), 200, await source.text());
      const snapshot = await source.json();
      const detailRoute = route => route.fulfill({ status: 200, contentType: 'application/json',
        json: { ...snapshot, status: 'closed', capabilities: { ...snapshot.capabilities, canDelete: true } } });
      await page.route(args.baseOrigin + detailPath + '*', detailRoute);
      const restoreList = copy ? null : await routeClosedTitleList(page, args.baseOrigin, id);
      const versions = [];
      let latest = (await session(context, args.baseOrigin)).staff;
      const deleteRoute = async route => {
        if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
        const payload = route.request().postDataJSON();
        assert.equal(payload.version, snapshot.version, `${kind} deletion retains the current request version`);
        versions.push(payload.actorVersion);
        if (versions.length === 2) {
          const result = await route.fetch();
          assert.equal(result.status(), 409, await result.text());
          assert.equal((await result.json()).code, 'actor_changed_since_preview', 'real backend rejects externally revised actor');
          await route.fulfill({ response: result });
        } else {
          assert.equal(versions.at(-1), latest.version, `${kind} deletion uses accepted authoritative staff rowversion`);
          await route.fulfill({ status: 200, json: { deleted: true } });
        }
      };
      await page.route(args.baseOrigin + deletePath, deleteRoute);
      const stage = copy ? '[data-copy-status="closed"]' : '[data-status="closed"]';
      await page.locator(copy ? '[data-view="additional-copies"]' : '[data-view="queue"]').click();
      await page.locator(stage).click();
      await page.evaluate(({ id, copy }) => {
        const url = new URL(location.href); url.searchParams.set('request', id);
        url.searchParams.set('stage', copy ? 'additional_copies' : 'closed');
        if (copy) url.searchParams.set('copyStatus', 'closed');
        history.pushState({}, '', url); dispatchEvent(new PopStateEvent('popstate'));
      }, { id, copy });
      await page.locator('#request-dialog[open]').waitFor();
      const remove = async () => {
        const button = page.getByRole('button', { name: copy ? 'Permanently delete task' : 'Permanently delete request', exact: true });
        if (copy) {
          await revealRequestActions(page);
          await decideConfirmation(page, () => button.click(), dialog => dialog.accept());
          return;
        }
        const priorDeletes = versions.length;
        const review = page.locator('#request-dialog .request-workflow-panel .action-choice');
        if (!await review.isVisible()) {
          await revealRequestActions(page);
          await button.click();
          await review.waitFor();
        }
        assert.equal(versions.length, priorDeletes, 'Opening title-delete review does not dispatch a DELETE.');
        const approve = review.getByRole('button', { name: 'Delete permanently', exact: true });
        assert.equal(await approve.isEnabled(), true, 'The current closed request remains authorized for deletion.');
        const response = page.waitForResponse(result => result.request().method() === 'DELETE' &&
          new URL(result.url()).pathname === deletePath);
        const closedPageRefreshed = nextClosedTitlePage(page);
        await approve.click();
        const result = await response;
        assert.equal(result.status(), priorDeletes === 1 ? 409 : 200, await result.text());
        await closedPageRefreshed();
      };
      await remove(); await page.locator('#request-dialog').waitFor({ state: 'hidden' });
      assert.equal(versions.length, 1, `${kind} uses the Staff Access revision on its first deliberate delete`);
      await page.evaluate(({ id }) => {
        const url = new URL(location.href); url.searchParams.set('request', id);
        history.pushState({}, '', url); dispatchEvent(new PopStateEvent('popstate'));
      }, { id });
      await page.locator('#request-dialog[open]').waitFor();
      latest = await reviseStaff(`External browser ${kind}`, 'external-revision@example.org');
      await remove();
      await page.locator('#app-status').filter({ hasText: /changed.*Reload|no longer actionable/i }).waitFor();
      assert.equal(versions.length, 2, 'authoritative conflict cannot automatically replay deletion');
      assert.equal(await page.locator('#staff-identity').textContent(), latest.displayName);
      assert.equal((await session(context, args.baseOrigin)).staff.version, latest.version,
        'An explicit retry uses the refreshed Staff Access rowversion.');
      const currentTitle = await context.request.get(args.baseOrigin + detailPath);
      assert.equal(currentTitle.status(), 200);
      assert.equal((await currentTitle.json()).version, snapshot.version,
        'The retained Delete review still refers to the current, unchanged title request version.');
      await remove(); await page.locator('#request-dialog').waitFor({ state: 'hidden' });
      assert.equal(versions.length, 3); assert.equal(versions[2], latest.version);
      if (restoreList) await restoreList();
      await page.unroute(args.baseOrigin + detailPath + '*', detailRoute);
      await page.unroute(args.baseOrigin + deletePath, deleteRoute);
    }
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.locator('#settings-nav-polaris').click();
    await page.route('**/api/asap/staff/polaris/test', route => route.fulfill({ status: 502, json: { code: 'polaris_unavailable' } }));
    await page.locator('#btn-test-polaris').click();
    await page.locator('#polaris-test-result').filter({ hasText: 'Polaris is unavailable.' }).waitFor();
    assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'polaris-diagnostic-unavailable');
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    await page.locator('#profile-view').waitFor({ state: 'visible' });
    assert.deepEqual(errors, []); assert.equal(traffic.externalRequests + external.traffic.externalRequests, 0);
  } finally {
    await reviseStaff(original.displayName, original.notificationEmail);
    await context.close(); await external.context.close();
  }
}

async function runSettingsLayout(browser, args, axeSource, report) {
  const sections = [
    { name: 'start', rows: [] },
    { name: 'polaris', rows: [
      ['polaris-host', 'polaris-access-id', 'polaris-api-key'],
      ['polaris-domain', 'polaris-admin-user', 'polaris-admin-pass'],
      ['polaris-workstation-id', 'polaris-system-user-id'],
      ['leap-bib-url-pattern', 'leap-patron-url-pattern']
    ] },
    { name: 'smtp', rows: [['email-from-address', 'email-from-name']] },
    { name: 'staff', rows: [['staff-add-email', 'staff-add-role', 'staff-add-organization']] },
    { name: 'patron', rows: [
      ['patron-page-title', 'patron-barcode-label', 'patron-pin-label'], ['patron-login-prompt', 'patron-login-note'],
      ['patron-ebook-message', 'patron-eaudiobook-message'], ['ui-system-not-enabled-msg', 'ui-misconfigured-msg']
    ] },
    { name: 'workflow', rows: [['outstanding-timeout-send-email', 'outstanding-timeout-rejection-template-id']] },
    { name: 'templates', rows: [] }
  ];
  for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const { context, traffic } = await createContext(browser, viewport, args.baseOrigin, args.superIdentity);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
    try {
      for (const section of sections) {
        await page.goto(`${args.baseOrigin}/staff/?stage=settings&settingsScope=system#settings-${section.name}`);
        await page.locator(`#settings-${section.name}`).waitFor({ state: 'visible' });
        await page.waitForFunction(() => !document.getElementById('settings-form').hidden);
        if (section.name === 'staff') await page.locator('#staff-add-toggle').click();
        assert.equal(await page.locator('.settings-save-bar.attention').count(), 0);
        assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
        assert.equal(await page.locator('#settings-save').isDisabled(), true);
        assert.equal(await page.locator('#settings-discard').isHidden(), true);
        assert.equal(await page.locator('#settings-reset-trigger').isHidden(), true);
        if (section.name === 'start') {
          const header = await page.evaluate(() => {
            const header = document.querySelector('.settings-header');
            const toolbar = header.querySelector('.settings-toolbar');
            return {
              columns: getComputedStyle(header).gridTemplateColumns.split(' ').length,
              headingLeft: header.querySelector('.settings-heading').getBoundingClientRect().left,
              toolbarLeft: toolbar.getBoundingClientRect().left,
              headerBottom: header.getBoundingClientRect().bottom,
              workspaceTop: document.querySelector('.settings-layout').getBoundingClientRect().top,
              navigation: getComputedStyle(document.getElementById('settings-nav')).display,
              sidebar: getComputedStyle(document.querySelector('.settings-sidebar')).position
            };
          });
          assert.equal(header.columns, name === 'desktop' ? 2 : 1);
          assert.equal(header.navigation, name === 'desktop' ? 'grid' : 'flex');
          assert.equal(header.sidebar, name === 'desktop' ? 'sticky' : 'static');
          assert.ok(header.headerBottom <= header.workspaceTop, 'Settings content must follow the compact header');
          if (name === 'desktop') {
            assert.ok(header.headingLeft < header.toolbarLeft, 'Settings title must sit left of the scope toolbar');
          }
          await page.locator('#settings-scope').focus();
          await page.keyboard.press('Tab');
          assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-refresh');
          await page.keyboard.press('Tab');
          assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-nav-start');
          const reload = page.waitForResponse(response => response.url().endsWith('/api/asap/staff/settings?orgId=system'));
          await page.locator('#settings-refresh').click();
          assert.equal((await reload).status(), 200);
          await page.locator('#settings-refresh:not([disabled])').waitFor();
          assert.equal(await page.locator('#settings-message').textContent(), '', 'Routine Settings load completes quietly');

          const failurePath = '**/api/asap/staff/settings?orgId=system';
          const failureMessage = 'Settings could not be loaded. Check your connection, then reload current values before editing or saving this settings context.';
          await page.route(failurePath, route => route.fulfill({
            status: 503, contentType: 'application/json', body: JSON.stringify({ message: failureMessage })
          }));
          try {
            await page.setViewportSize({ ...viewport, width: name === 'desktop' ? 761 : 320 });
            await page.locator('#settings-refresh').click();
            await page.locator('#settings-message').filter({ hasText: failureMessage }).waitFor();
            assert.equal(await page.locator('#settings-title').evaluate(title => title.scrollWidth <= title.clientWidth), true,
              'A long Settings error must wrap without squeezing the title');
            await scan(page, axeSource, args.artifactRoot, report, name, 'settings-compact-header-error');
          } finally {
            await page.unroute(failurePath);
            await page.setViewportSize(viewport);
          }
          await page.locator('#settings-refresh').click();
          await page.locator('#settings-refresh:not([disabled])').waitFor();
          assert.equal(await page.locator('#settings-message').textContent(), '', 'Recovery clears its own transient loading state');
          assert.equal(await page.locator('#settings-start :is(input, textarea, select)').count(), 0);
        }

        if (section.name === 'patron') {
          const draft = page.locator('#ui-misconfigured-msg');
          const otherField = page.locator('#ui-system-not-enabled-msg');
          const original = await draft.inputValue();
          const draftValue = 'Layout draft';
          await otherField.focus();
          await page.keyboard.press('Tab');
          assert.equal(await draft.evaluate(node => node === document.activeElement), true);
          await page.keyboard.press('Control+A');
          await page.keyboard.type(draftValue);
          assertBoundedSettings(await settingsLayout(page));
          assert.equal(await page.locator('#settings-save-title').innerText(), 'Unsaved changes');
          assert.equal(await page.locator('#settings-save-detail').isHidden(), true);
          const firstDirtyFocus = await focusProof(draft);
          assert.ok(firstDirtyFocus.active && firstDirtyFocus.inViewport && firstDirtyFocus.unobscured && firstDirtyFocus.caret?.visible,
            `First edit preserves the field and caret in view before test scrolling or axe. ${JSON.stringify(firstDirtyFocus)}`);
          assert.equal(await page.locator('#settings-save').isDisabled(), false);
          assert.equal(await page.locator('#settings-discard').isVisible(), true);
          await otherField.focus();
          assert.equal(await otherField.evaluate(node => node === document.activeElement), true);
          assertBoundedSettings(await settingsLayout(page));

          await page.locator('#settings-nav-polaris').click();
          const polaris = page.locator('#settings-polaris');
          await polaris.waitFor();
          assertBoundedSettings(await settingsLayout(page));
          await page.setViewportSize({ ...viewport, height: 540 });
          const host = page.locator('#polaris-host');
          await host.focus();
          const beforeScroll = await settingsLayout(page);
          assertBoundedSettings(beforeScroll);
          await page.locator('#settings-scroll').evaluate(pane => { pane.scrollTop += 100; });
          const afterScroll = await settingsLayout(page);
          assert.ok(afterScroll.settingsY > beforeScroll.settingsY, 'Settings content scrolls independently.');
          assert.equal(await host.evaluate(node => node === document.activeElement), true);
          assert.deepEqual(afterScroll.footer, beforeScroll.footer, 'The footer stays at the workspace bottom while content scrolls.');
          await page.setViewportSize(viewport);
          await page.locator('#settings-nav-patron').click();
          assert.equal(await draft.inputValue(), draftValue);

          await draft.evaluate(control => control.scrollIntoView({ block: 'end' }));
          const contentReachable = await draft.evaluate(control => {
            const bounds = control.getBoundingClientRect();
            const bar = document.querySelector('.settings-save-bar').getBoundingClientRect();
            return bounds.bottom <= bar.top && document.elementFromPoint(
              bounds.left + bounds.width / 2, bounds.top + bounds.height / 2) === control;
          });
          assert.equal(contentReachable, true, 'The relocated message remains reachable above the attention bar');
          await scan(page, axeSource, args.artifactRoot, report, name, 'settings-attention-save-bar');
          await draft.fill(original);
          assert.equal(await page.locator('.settings-save-bar.attention').count(), 0);
          assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
          assert.equal(await page.locator('#settings-save').isDisabled(), true);
          assert.equal(await page.locator('#settings-discard').isHidden(), true);
        }
        let timeoutDraft = null;
        if (section.name === 'workflow') {
          const rule = page.locator('#outstanding-timeout-enabled');
          const email = page.locator('#outstanding-timeout-send-email');
          timeoutDraft = { rule, email, ruleEnabled: await rule.isChecked(), emailEnabled: await email.isChecked() };
          await rule.check();
          await email.check();
        }
        const rows = await page.evaluate(ids => ids.map(row => row.map(id =>
          document.getElementById(id).closest('.settings-field').getBoundingClientRect().toJSON())), section.rows);
        for (const row of rows) {
          for (const [index, first] of row.slice(0, -1).entries()) {
            const second = row[index + 1];
            if (name === 'desktop') {
              assert.ok(Math.min(first.bottom, second.bottom) > Math.max(first.top, second.top) && first.right < second.left,
                `${section.name} places related controls in one row in DOM order.`);
            } else {
              assert.ok(first.bottom <= second.top && Math.abs(first.left - second.left) < 1,
                `${section.name} stacks related controls in DOM order.`);
            }
          }
        }
        if (timeoutDraft) {
          await timeoutDraft.email.setChecked(timeoutDraft.emailEnabled);
          await timeoutDraft.rule.setChecked(timeoutDraft.ruleEnabled);
          assert.equal(await page.locator('#settings-save').isDisabled(), true);
        }
        if (section.name === 'staff') {
          const staffUrl = page.locator('#system-staff-url');
          const useCurrentAddress = page.getByRole('button', { name: 'Use current address', exact: true });
          const savedUrl = await staffUrl.inputValue();
          assert.equal(savedUrl, new URL('/staff/', args.baseOrigin).href);
          assert.equal(await useCurrentAddress.isHidden(), true, 'Matching Staff URL needs no suggestion.');
          await staffUrl.fill('https://layout.example.test/staff/');
          const input = await staffUrl.boundingBox();
          const action = await useCurrentAddress.boundingBox();
          assert.ok(input && action);
          if (name === 'desktop') {
            assert.ok(input.x + input.width < action.x && Math.abs(input.y + input.height - action.y - action.height) < 1);
          } else {
            assert.ok(input.y + input.height <= action.y && Math.abs(input.x - action.x) < 1);
          }
          await staffUrl.fill(savedUrl);
          assert.equal(await useCurrentAddress.isHidden(), true);
          assert.equal(await page.locator('#settings-save').isDisabled(), true);
        }
        if (section.name === 'polaris') {
          if (name === 'desktop') {
            const columns = row => row.map(({ left, right }) => [left, right]);
            assert.deepEqual(columns(rows[0]), columns(rows[1]), 'Polaris API and staff credentials use the same columns.');
          }
          await page.locator('#polaris-host').focus();
          for (const id of ['polaris-access-id', 'polaris-api-key', 'polaris-domain', 'polaris-admin-user',
            'polaris-admin-pass', 'polaris-workstation-id', 'polaris-system-user-id']) {
            await page.keyboard.press('Tab');
            assert.equal(await page.evaluate(() => document.activeElement.id), id);
          }
        }
        await scan(page, axeSource, args.artifactRoot, report, name, `settings-${section.name}-layout`);
      }
      assert.deepEqual(errors, [], `${name} settings raised browser errors`);
      assert.equal(traffic.externalRequests, 0, `${name} settings requested external assets`);
      await page.locator('.view-tab[data-view="queue"]').click();
      await page.locator('#queue-view').waitFor({ state: 'visible' });
      assert.equal(await page.locator('body').evaluate(body => getComputedStyle(body).display), 'block',
        'Requests resumes ordinary document layout after leaving Settings.');
    } finally {
      await context.close();
    }
  }
}

async function runOperationalCatalogCommits(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
  try {
    const titleResponse = await readTitlePage(context.request, args.baseOrigin, { scope: '2' });
    assert.equal(titleResponse.status(), 200);
    const title = (await titleResponse.json()).items[0];
    assert.ok(title, 'Operational retirement journey requires a real persisted Title projection');
    const copyResponse = await context.request.get(`${args.baseOrigin}/api/asap/staff/additional-copies?scope=2&status=open`);
    assert.equal(copyResponse.status(), 200);
    const copy = (await copyResponse.json()).items[0];
    assert.ok(copy, 'Operational retirement journey requires a real persisted Copy projection');
    await page.goto(`${args.baseOrigin}/staff/?stage=${title.status}&scope=2`);
    await waitForTitleGrid(page);
    await page.locator('#claim-filter').selectOption('all');
    await page.getByRole('link', { name: `Open request ${title.id}:`, exact: false }).waitFor();
    await page.locator('[data-view="additional-copies"]').click();
    await page.locator('#additional-copy-claim-filter').selectOption('all');
    await page.getByRole('button', { name: `Open additional-copy task ${copy.id}: Open details`, exact: true }).waitFor();
    await page.locator('[data-view="operations"]').click();
    await page.locator('#operations-scope').selectOption('2');
    await page.locator('[data-view="settings"]').click();
    await page.locator('#settings-form').waitFor({ state: 'visible' });
    await page.getByRole('tab', { name: 'Polaris', exact: true }).click();
    const organizations = await context.request.get(`${args.baseOrigin}/api/asap/staff/organizations`);
    const library = (await organizations.json()).data.find(item => item.id === 2);
    assert.equal(library.isActive, true);
    const participation = page.locator(`#settings-organization-catalog [data-organization-id="${library.id}"]`).getByRole('switch');
    await participation.waitFor();
    await page.waitForFunction(() => !document.querySelector('#settings-form').hasAttribute('aria-busy') && !document.querySelector('#settings-form').inert);
    assert.equal(await participation.getAttribute('aria-checked'), 'true');
    // The participation change starts an authoritative title read while Settings is still active.
    const failQueue = route => route.fulfill({ status: 503, contentType: 'application/json',
      json: { message: 'Forced unavailable queue after confirmed participation change' } });
    await page.route(`**${titleQueuePath}`, failQueue);
    await page.route('**/api/asap/staff/additional-copies?*', failQueue);
    await decideConfirmation(page, () => participation.click(), dialog => dialog.accept());
    await page.locator('#settings-message').filter({ hasText: `${library.name} deactivated.` }).waitFor();
    await page.waitForFunction(() => !document.querySelector('#settings-form').hasAttribute('aria-busy'));
    assert.equal(await participation.getAttribute('aria-checked'), 'false');
    assert.equal(await page.locator('#request-grid .request-title-link').count(), 0);
    assert.equal(await page.locator('#additional-copy-grid .grid-open').count(), 0);
    assert.equal(await page.locator('#operations-scope').inputValue(), 'all');
    await page.locator('[data-view="queue"]').click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get('scope') === 'all');
    await page.locator('#app-status').filter({ hasText: 'Forced unavailable queue' }).waitFor();
    assert.equal(await page.locator('#request-grid .request-title-link').count(), 0);
    for (const selector of ['#library-scope', '#additional-copy-library-scope', '#operations-scope']) {
      assert.equal(await page.locator(`${selector} option[value="2"]`).count(), 0);
    }
    await page.locator('#new-suggestion').click();
    await page.locator('#staff-suggestion-dialog[open]').waitFor();
    assert.equal(await page.getByLabel('Servicing library', { exact: true }).locator('option[value="2"]').count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('#staff-suggestion-dialog').waitFor({ state: 'hidden' });
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'operational-catalog-deactivated-unavailable');
    await page.locator('[data-view="additional-copies"]').click();
    await page.locator('#app-status').filter({ hasText: 'Forced unavailable queue' }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('scope'), 'all');
    assert.equal(await page.locator('#additional-copy-grid .grid-open').count(), 0);
    await page.unroute(`**${titleQueuePath}`, failQueue);
    await page.unroute('**/api/asap/staff/additional-copies?*', failQueue);
    await page.locator('[data-view="settings"]').click();
    await page.getByRole('tab', { name: 'Polaris', exact: true }).click();
    await participation.waitFor();
    await page.waitForFunction(() => !document.querySelector('#settings-form').hasAttribute('aria-busy') && !document.querySelector('#settings-form').inert);
    assert.equal(await participation.getAttribute('aria-checked'), 'false');
    await decideConfirmation(page, () => participation.click(), dialog => dialog.accept());
    await page.locator('#settings-message').filter({ hasText: `${library.name} activated.` }).waitFor();
    await page.waitForFunction(() => !document.querySelector('#settings-form').hasAttribute('aria-busy'));
    assert.equal(await participation.getAttribute('aria-checked'), 'true');
    await page.locator('[data-view="queue"]').click();
    await page.locator('#library-scope option[value="2"]').waitFor({ state: 'attached' });
    await page.locator('#library-scope').selectOption('2');
    await page.getByRole('link', { name: `Open request ${title.id}:`, exact: false }).waitFor();
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'operational-catalog-reactivated');
    assert.deepEqual(errors, [], 'Operational catalog commits raised browser errors');
    assert.equal(traffic.externalRequests, 0, 'Operational catalog commits requested external assets');
  } finally { await context.close(); }
}

async function runRejectionNotificationAndReopen(browser, args, axeSource, report) {
  const { context, traffic } = await createContext(browser, { width: 1280, height: 900 }, args.baseOrigin, args.superIdentity);
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message)); rejectNativeDialogs(page, pageErrors);
  const pathname = `/api/asap/staff/title-requests/${args.staleTitleBId}/action`;
  const detailURL = `${args.baseOrigin}/api/asap/staff/title-requests/${args.staleTitleBId}`;
  try {
    await page.goto(`${args.baseOrigin}/staff/`);
    await waitForTitleGrid(page);
    await page.locator('#claim-filter').selectOption('all');
    const queue = await readTitlePage(context.request, args.baseOrigin, { scope: 'all' });
    assert.equal(queue.status(), 200);
    const suggestions = (await queue.json()).total;
    const count = total => page.locator('#requests-count').filter({ hasText: `(${total})` }).waitFor({ state: 'attached' });
    await page.goto(`${args.baseOrigin}/staff/?request=${args.staleTitleBId}`);
    await page.locator('#request-dialog[open]').waitFor();
    const before = await (await context.request.get(detailURL)).json();
    async function chooseRejection() {
      await revealRequestActions(page);
      await page.getByRole('button', { name: 'Reject', exact: true }).click();
      await page.getByLabel('Rejection template', { exact: true }).selectOption({ label: 'Browser acceptance rejection' });
      await page.locator('.action-choice button[type="submit"]:not([disabled])').waitFor();
    }
    async function action(button, status) {
      const responsePromise = page.waitForResponse(response => response.request().method() === 'POST' &&
        new URL(response.url()).pathname === pathname);
      let dispatches = 0;
      const observeAction = request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === pathname) dispatches++;
      };
      page.on('request', observeAction);
      const buttonLabel = (await button.textContent()).trim();
      const isReviewSubmit = await button.evaluate(node => node.closest('.action-choice') !== null);
      if (isReviewSubmit) {
        assert.equal(dispatches, 0, 'The selected rejection review has not dispatched before its explicit submit.');
        await button.click();
      } else {
        await button.click();
        const review = page.locator('#request-dialog .request-workflow-panel .action-choice');
        await review.waitFor();
        assert.equal(dispatches, 0, `${buttonLabel} opens an inline review without dispatching a mutation.`);
        const submit = review.locator('button[type="submit"]:not([disabled])');
        await submit.waitFor();
        const expectedLabel = buttonLabel === 'Reopen' ? 'Reopen request' : buttonLabel;
        assert.equal((await submit.textContent()).trim(), expectedLabel);
        await submit.click();
      }
      const response = await responsePromise;
      page.off('request', observeAction);
      const body = await response.json();
      assert.equal(dispatches, 1, 'Explicit action approval dispatches exactly once.');
      assert.equal(response.status(), status, JSON.stringify(body));
      return body;
    }
    await chooseRejection();
    const edited = await mutate(context, args.baseOrigin, pathname,
      { action: 'edit', version: before.version, notes: 'Concurrent staff note' });
    assert.equal(edited.status(), 200, await edited.text());
    const concurrentWinner = await (await context.request.get(detailURL)).json();
    const stale = await action(page.locator('.action-choice button[type="submit"]'), 409);
    assert.equal(stale.code, 'stale_version');
    await page.locator('#app-status').filter({ hasText: /changed|stale|reload|review/i }).waitFor();
    assert.deepEqual(await (await context.request.get(detailURL)).json(), concurrentWinner,
      'A stale rejection must preserve the current version, notes, history and capabilities.');
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'rejection-stale-version');
    await chooseRejection();
    const accepted = await action(page.locator('.action-choice button[type="submit"]'), 200);
    assert.equal(accepted.committed, true);
    assert.equal(accepted.notificationStatus, 'queued');
    await count(suggestions - 1);
    await page.locator('#request-dialog .status-badge').filter({ hasText: 'Closed' }).waitFor();
    await page.locator('#app-status').filter({ hasText: /Rejection email queued; delivery is pending/ }).waitFor();
    assert.match(await page.locator('.request-activity').textContent(), /Selected rejection template: Browser acceptance rejection/);
    await scan(page, axeSource, args.artifactRoot, report, 'desktop', 'rejection-queued');
    await action(page.getByRole('button', { name: 'Reopen', exact: true }), 200);
    await count(suggestions);
    await page.locator('#request-dialog .status-badge').filter({ hasText: 'Suggestion' }).waitFor();
    const reopened = await (await context.request.get(detailURL)).json();
    assert.equal(reopened.claimedByStaffUserId, args.superIdentity.staffId);
    assert.equal(reopened.claimType, 'manual');
    assert.equal(reopened.claimRuleId, null);
    await revealRequestActions(page);
    await action(page.getByRole('button', { name: 'Close silently', exact: true }), 200);
    await count(suggestions - 1);
    await page.locator('#request-dialog .status-badge').filter({ hasText: 'Closed' }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await scan(page, axeSource, args.artifactRoot, report, 'mobile', 'rejection-reopen-silent-close');
    report.rejectionNotificationAndReopen = true;
    assert.deepEqual(pageErrors, []);
    assert.equal(traffic.externalRequests, 0);
  } finally {
    await context.close();
  }
}

async function main() {
  const segment = process.env.ASAP_TEST_STAFF_SEGMENT;
  assert.ok(['workspace', 'workflows'].includes(segment), 'Expected a staff journey segment');
  const args = parseArguments(process.argv.slice(2));
  await fs.mkdir(args.artifactRoot, { recursive: true });
  const { chromium, axeSource } = await loadDependencies();
  const browser = await launch(chromium);
  const report = { states: [] };
  async function run(journey, ...parameters) {
    const start = performance.now();
    await journey(browser, args, ...parameters);
    await timing(args.artifactRoot, journey.name, start);
  }
  try {
    await timing(args.artifactRoot, segment + '-startup', 0);
    if (segment === 'workspace') {
      await run(runAnonymous, axeSource, report);
      await run(runDraftRoutingJourneys, axeSource, report);
      await run(runNavigationSupport, axeSource, report);
      await run(runOwnershipTransfers, axeSource, report);
      await run(runSettingsUnconfirmedSessionCase);
      await run(runProfileSessionReplacement);
      await run(runSuperAdmin, axeSource, report);
      await run(runAnalytics, axeSource, report);
    } else {
      await run(runStaleAssignmentCandidates, report);
      await run(runOrdinaryTitleAssignment, report);
      await run(runStaleMutationCompletions, report);
      await run(runStaleOperationErrorCompletion, report);
      await run(runAdditionalCopies, axeSource, report);
      await run(runOperatorResolution, axeSource, report);
      await run(runScopedBlocked, axeSource, report);
      await run(runStaffSuggestion, axeSource, report);
      await run(runClosedDeletionControls, axeSource, report);
      await run(runCurrentStaffPreferenceRevisions, axeSource, report);
      await run(runStaffRoster, axeSource, report);
      await run(runSettingsLayout, axeSource, report);
      await run(runOperationalCatalogCommits, axeSource, report);
      await run(runRejectionNotificationAndReopen, axeSource, report);
    }
    assert.equal(report.states.length, segment === 'workspace' ? 24 : 59);
    await fs.writeFile(
      path.join(args.artifactRoot, `staff-${segment}-results.json`),
      JSON.stringify(report, null, 2),
      'utf8'
    );
  } finally {
    const start = performance.now();
    await browser.close();
    await timing(args.artifactRoot, 'browserClose', start);
  }
}

main().catch(error => {
  console.error(`Staff browser acceptance failed: ${error.stack || error.message || 'unknown failure'}`);
  process.exitCode = 1;
});
