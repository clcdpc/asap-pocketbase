'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');

const JOURNEY_FIXTURES = [
  ['desktop', { width: 1280, height: 900 }, '20000000000801'],
  ['mobile', { width: 390, height: 844 }, '20000000000802']
];
const RESTORE_BARCODE = '20000000000901';

function parseArguments(argv) {
  if (argv.length !== 2) {
    throw new Error('Usage: node tests/browser/patron.cjs <baseURL> <artifactDirectory>');
  }

  let parsed;
  try {
    parsed = new URL(argv[0]);
  } catch {
    throw new Error('baseURL must be an absolute http:// or https:// origin.');
  }

  if (!['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username || parsed.password || parsed.pathname !== '/' ||
      parsed.search || parsed.hash) {
    throw new Error('baseURL must be an absolute http:// or https:// origin without a path or credentials.');
  }

  return { baseOrigin: parsed.origin, artifactRoot: path.resolve(argv[1]) };
}

function routeOriginIsAllowed(request, baseOrigin) {
  try {
    return new URL(request.url()).origin === baseOrigin;
  } catch {
    return false;
  }
}

async function createOriginGatedContext(browser, viewport, baseOrigin) {
  const context = await browser.newContext({ viewport });
  const traffic = { externalRequests: 0 };
  await context.route('**/*', route => {
    if (routeOriginIsAllowed(route.request(), baseOrigin)) return route.continue();
    traffic.externalRequests += 1;
    return route.abort('blockedbyclient');
  });
  return { context, traffic };
}

async function writeReport(artifactRoot, report) {
  await fs.writeFile(
    path.join(artifactRoot, 'browser-results.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );
}

async function scanMajorState(page, axeSource, artifactRoot, report, viewport, state) {
  await page.evaluate(axeSource);
  const accessibility = await page.evaluate(async () => {
    const result = await axe.run();
    return result.violations.filter(item => ['serious', 'critical'].includes(item.impact));
  });
  const layout = await page.evaluate(() => {
    const visibleImages = [...document.images].filter(image => {
      const bounds = image.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0;
    });
    return {
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      imagesLoaded: visibleImages.every(image => image.complete && image.naturalWidth > 0)
    };
  });

  await page.screenshot({
    path: path.join(artifactRoot, `${viewport}-${state}.png`),
    fullPage: true
  });
  report.majorStates.push({ viewport, state, layout, accessibility });
  await writeReport(artifactRoot, report);

  assert.deepEqual(accessibility, [], `Serious or critical accessibility violation in ${viewport}/${state}`);
  assert.ok(layout.scrollWidth <= layout.width, `Horizontal overflow in ${viewport}/${state}`);
  assert.equal(layout.imagesLoaded, true, `Visible image failed to load in ${viewport}/${state}`);
}

function assertCleanBrowser(traffic, pageErrors, scenario) {
  assert.deepEqual(pageErrors, [], `Uncaught browser error in ${scenario}`);
  assert.equal(traffic.externalRequests, 0, `Unexpected external browser request in ${scenario}`);
}

async function gotoPatron(page, baseOrigin) {
  await page.goto(`${baseOrigin}/patron/?libraryOrgId=2`, { waitUntil: 'networkidle' });
  await page.locator('#barcode').waitFor({ state: 'visible' });
}

async function fillSuggestion(page, viewport) {
  await page.locator('#format').selectOption('book');
  await page.locator('#title').fill(`Browser Journey ${viewport}`);
  await page.locator('#author').fill('Ada Example');
  await page.locator('#isbn').fill('9780000000001');
  await page.locator('#publication').selectOption({ label: 'Coming soon' });
  await page.locator('#preferred-pickup-branch').selectOption('101');
  await page.locator('#submit-btn').focus();
  await page.keyboard.press('Enter');
}

async function runJourney(browser, baseOrigin, artifactRoot, axeSource, report) {
  for (const [viewport, size, barcode] of JOURNEY_FIXTURES) {
    const { context, traffic } = await createOriginGatedContext(browser, size, baseOrigin);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', () => pageErrors.push(true));
    try {
      await gotoPatron(page, baseOrigin);
      await scanMajorState(page, axeSource, artifactRoot, report, viewport, 'login');

      await page.locator('#barcode').fill(barcode);
      await page.locator('#pin').fill('wrong');
      await page.locator('#pin').press('Enter');
      await page.locator('#login-error:not(.hidden)').waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        'login-error',
        'Wrong-PIN feedback did not receive focus'
      );
      await scanMajorState(page, axeSource, artifactRoot, report, viewport, 'invalid-login');

      await page.locator('#pin').fill('1234');
      await page.locator('#pin').press('Enter');
      await page.locator('#step-form:not(.hidden)').waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement === document.querySelector('#step-form h2')),
        true,
        'Suggestion heading did not receive focus after login'
      );
      const token = await page.evaluate(() => sessionStorage.getItem('asap_patron_token'));
      assert.ok(token, 'Bearer token was not stored in sessionStorage');

      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#step-form:not(.hidden)').waitFor();
      await scanMajorState(page, axeSource, artifactRoot, report, viewport, 'form');

      for (const format of ['ebook', 'eaudiobook']) {
        await page.locator('#format').selectOption(format);
        const content = page.locator('#econtent-msg-container');
        assert.equal(await content.isVisible(), true);
        const text = await content.textContent();
        assert.equal(text, `This is an ${format === 'ebook' ? 'eBook' : 'eAudiobook'} suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm`);
        assert.equal(await content.locator('p,br,div,img,script').count(), 0);
        const link = content.getByRole('link');
        assert.equal(await link.getAttribute('href'), 'https://help.libbyapp.com/en-us/6260.htm');
        assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
        assert.equal(await content.evaluate(node => getComputedStyle(node).whiteSpace), 'pre-wrap');
        assert.equal(await content.isVisible(), true, `${format} message must remain visible during its scan`);
        await scanMajorState(page, axeSource, artifactRoot, report, viewport, `${format}-message`);
      }
      await fillSuggestion(page, viewport);
      await page.locator('#step-success:not(.hidden)').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'success-title');
      assert.match(await page.locator('#success-body').textContent(), /updates\.\n\nThank you for using our suggestion service\.$/);
      assert.equal(await page.locator('#success-body p, #success-body div').count(), 0);
      await scanMajorState(page, axeSource, artifactRoot, report, viewport, 'success');

      await page.locator('#step-success .btn-submit-another').click();
      await fillSuggestion(page, viewport);
      await page.locator('#step-conflict:not(.hidden)').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'conflict-title');
      assert.doesNotMatch(await page.locator('#conflict-body').textContent(), /\{\{|<\/?(?:div|p|br)\b/);
      assert.match(await page.locator('#conflict-body').textContent(), /\n\nThank you for using this library's suggestion service\.$/);
      await scanMajorState(page, axeSource, artifactRoot, report, viewport, 'duplicate');

      await page.locator('#step-conflict .btn-logout').click();
      await page.locator('#step-login:not(.hidden)').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'barcode');
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('asap_patron_token')),
        null,
        'Logout did not clear the browser session token'
      );

      const revoked = await context.request.get(`${baseOrigin}/api/asap/patron/session`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(revoked.status(), 401, 'Logout did not revoke the server session');
      assertCleanBrowser(traffic, pageErrors, `${viewport} journey`);
    } finally {
      await context.close();
    }
  }
}

async function submitAdmissionLogin(page, expected) {
  const response = page.waitForResponse(r => r.url().endsWith('/patron/login'));
  await page.locator('#pin').press('Enter');
  const result = await response;
  assert.equal(result.status(), expected ? 200 : 403);
  if (expected) {
    assert.equal((await result.json()).effectiveLibraryOrgId, expected);
    await page.locator('#step-form').waitFor({ state: 'visible' });
  }
  return result.request().postDataJSON();
}

// Chromium can still paint a previous bitmap even when currentSrc is empty and naturalWidth is zero.
async function paintedLogo(page) {
  const logo = page.locator('#nav-logo');
  if (!await logo.isVisible()) return null;
  const screenshot = await logo.screenshot();
  return page.evaluate(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const drawing = document.createElement('canvas').getContext('2d');
    drawing.drawImage(image, Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1, 0, 0, 1, 1);
    return [...drawing.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, screenshot.toString('base64'));
}

async function runLibraryAdmission(browser, baseOrigin, artifactRoot, axeSource, report) {
  const { context, traffic } = await createOriginGatedContext(browser, { width: 360, height: 800 }, baseOrigin);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const visit = async id => {
    await page.goto(baseOrigin + '/patron/' + (id ? '?libraryOrgId=' + id : ''), { waitUntil: 'networkidle' });
    await page.locator('#barcode').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => sessionStorage.getItem('asap_patron_token')), null);
  };
  const login = async (card, expected) => {
    await page.locator('#barcode').fill(card);
    await page.locator('#pin').fill('1234');
    return submitAdmissionLogin(page, expected);
  };
  try {
    await visit(59602);
    await login('outside-admission', 59602);
    await visit(59601);
    await login('outside-admission', null);
    const error = page.locator('#login-error');
    await error.waitFor({ state: 'visible' });
    assert.match(await error.innerText(), /Receiving Library only accepts purchase suggestions from its own patrons/);
    assert.equal(await error.getAttribute('aria-live'), 'assertive');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'barcode');
    assert.equal(await page.locator('#pin').inputValue(), '');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('asap_patron_token')), null);
    await scanMajorState(page, axeSource, artifactRoot, report, 'mobile', 'outside-denied');
    await login('local-admission', 59601);
    await page.locator('#step-form .btn-logout').press('Enter');
    await page.locator('#step-login').waitFor({ state: 'visible' });
    assert.deepEqual(await paintedLogo(page), [255, 0, 0], 'Explicit logout lost the Receiving logo');
    assert.equal((await login('local-admission', 59601)).libraryOrgId, '59601');
    await visit(59602);
    await login('local-admission', 59602);
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#step-form').waitFor({ state: 'visible' });
    await page.locator('#format').selectOption('book');
    await page.locator('#title').fill('Browser outside request');
    await page.locator('#author').fill('Consortium Author');
    await page.locator('#publication').selectOption({ label: 'Coming soon' });
    await page.locator('#submit-btn').press('Enter');
    await page.locator('#step-success').waitFor({ state: 'visible' });
    await scanMajorState(page, axeSource, artifactRoot, report, 'mobile', 'outside-accepted');
    await visit(null);
    const prompt = page.locator('#ui-login-prompt');
    const systemTitle = await page.title();
    const systemPrompt = await prompt.textContent();
    assert.notEqual(systemTitle, 'Receiving suggestions');
    assert.notEqual(systemPrompt, 'Enter your Receiving card.');
    assert.equal(Object.hasOwn(await login('local-admission', 59601), 'libraryOrgId'), false);
    assert.equal(await page.title(), 'Receiving suggestions');
    assert.equal(await prompt.textContent(), 'Enter your Receiving card.');
    await page.locator('#step-form .btn-logout').press('Enter');
    await page.locator('#step-login').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'barcode');
    assert.equal(await page.title(), systemTitle);
    assert.equal(await page.locator('#main-title').textContent(), systemTitle);
    assert.equal(await prompt.textContent(), systemPrompt);
    await scanMajorState(page, axeSource, artifactRoot, report, 'mobile', 'generic-signout');
    assert.equal(Object.hasOwn(await login('outside-admission', 59602), 'libraryOrgId'), false);
    assert.equal(await page.title(), 'Home suggestions');
    assert.equal(await prompt.textContent(), 'Enter your Home card.');
    assertCleanBrowser(traffic, errors, 'library admission');
  } finally {
    await context.close();
  }
}

async function runDelayedSystemLogo(browser, baseOrigin, artifactRoot, axeSource, report, expired) {
  const { context, traffic } = await createOriginGatedContext(browser, { width: 360, height: 800 }, baseOrigin);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const release = deferred();
  const delivered = deferred();
  const systemLogo = baseOrigin + '/jpl.png';
  const logo = page.locator('#nav-logo');
  const scenario = expired ? 'expired-late-logo' : 'signout-delayed-logo';
  try {
    // Hold the first load too. Otherwise Chromium can repaint the cached system image immediately.
    await page.route(systemLogo, async route => {
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
      delivered.resolve();
    });
    const requested = page.waitForRequest(systemLogo);
    await page.goto(baseOrigin + '/patron/', { waitUntil: 'domcontentloaded' });
    await requested;
    await page.locator('#nav-logo[src="/jpl.png"]').waitFor({ state: 'attached' });
    const systemTitle = await page.title();
    await page.locator('#barcode').fill('local-admission');
    await page.locator('#pin').fill('1234');
    assert.equal(Object.hasOwn(await submitAdmissionLogin(page, 59601), 'libraryOrgId'), false);
    await logo.evaluate(image => image.decode());
    assert.deepEqual(await paintedLogo(page), [255, 0, 0]);
    if (expired) {
      const token = await page.evaluate(() => sessionStorage.getItem('asap_patron_token'));
      const revoked = await context.request.post(baseOrigin + '/api/asap/patron/logout', {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(revoked.status(), 204);
      await page.locator('#title').fill('Expired session');
      await page.locator('#author').fill('Example Author');
      await page.locator('#publication').selectOption({ label: 'Coming soon' });
      const submitted = page.waitForResponse(baseOrigin + '/api/asap/patron/suggestions');
      await page.locator('#submit-btn').press('Enter');
      assert.equal((await submitted).status(), 401);
      await page.locator('#login-error').waitFor({ state: 'visible' });
      assert.match(await page.locator('#login-error').textContent(), /session has expired/);
    } else {
      await page.locator('#step-form .btn-logout').press('Enter');
    }
    await page.locator('#step-login').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.activeElement.id), expired ? 'login-error' : 'barcode');
    assert.equal(await page.title(), systemTitle);
    assert.equal(await logo.getAttribute('src'), '/jpl.png');
    await page.screenshot({ path: path.join(artifactRoot, `${scenario}-pending.png`), fullPage: true });
    assert.notDeepEqual(await paintedLogo(page), [255, 0, 0], `${scenario} still paints Receiving at login`);
    await page.locator('#barcode').fill('outside-admission');
    await page.locator('#pin').fill('1234');
    assert.equal(await page.locator('#login-btn').isEnabled(), true);
    assert.notDeepEqual(await paintedLogo(page), [255, 0, 0], `${scenario} still paints Receiving during input`);
    if (!expired) {
      release.resolve();
      await logo.evaluate(image => image.decode());
      assert.equal(await logo.evaluate(image => image.currentSrc), systemLogo);
      assert.equal(await logo.isVisible(), true);
      assert.notDeepEqual(await paintedLogo(page), [255, 0, 0], 'System logo did not replace Receiving');
      await scanMajorState(page, axeSource, artifactRoot, report, 'mobile', scenario);
    }
    assert.equal(Object.hasOwn(await submitAdmissionLogin(page, 59602), 'libraryOrgId'), false);
    await logo.evaluate(image => image.decode());
    assert.deepEqual(await paintedLogo(page), [0, 255, 0]);
    if (expired) {
      await page.locator('#title').fill('Home draft');
      release.resolve();
      await delivered.promise;
      await page.waitForLoadState('networkidle');
      assert.deepEqual(await paintedLogo(page), [0, 255, 0], 'Late system image replaced Home');
      assert.equal(await page.locator('#title').inputValue(), 'Home draft');
      await scanMajorState(page, axeSource, artifactRoot, report, 'mobile', scenario);
    }
    assertCleanBrowser(traffic, errors, scenario);
  } finally {
    release.resolve();
    await context.close();
  }
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function loginForRace(context, baseOrigin, barcode) {
  const response = await context.request.post(`${baseOrigin}/api/asap/patron/login`, {
    data: { barcode, pin: '1234', libraryOrgId: 2 }
  });
  assert.equal(response.status(), 200, 'Race fixture login failed');
  return (await response.json()).token;
}

async function runSessionRestoreRace(browser, baseOrigin, artifactRoot, report, oldToken, revokedOldSession) {
  const scenario = revokedOldSession ? 'restore-401-after-revocation' : 'restore-200';
  const newBarcode = '20000000000902';
  const { context, traffic } = await createOriginGatedContext(
    browser,
    { width: 1280, height: 900 },
    baseOrigin
  );
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', () => pageErrors.push(true));
  const releaseRestore = deferred();
  const restoreFetched = deferred();
  const restoreReleased = deferred();
  try {
    await gotoPatron(page, baseOrigin);
    await page.evaluate(token => sessionStorage.setItem('asap_patron_token', token), oldToken);

    if (revokedOldSession) {
      const headers = { Authorization: `Bearer ${oldToken}` };
      const active = await context.request.get(`${baseOrigin}/api/asap/patron/session?libraryOrgId=2`, { headers });
      assert.equal(active.status(), 200, 'Old race session was invalid before revocation');
      assert.equal((await active.json()).barcode, RESTORE_BARCODE);
      const logout = await context.request.post(`${baseOrigin}/api/asap/patron/logout`, { headers });
      assert.equal(logout.status(), 204, 'Could not revoke the old race session');
    }

    await page.route('**/api/asap/patron/session?libraryOrgId=2', async route => {
      const response = await route.fetch();
      const restoreStatus = response.status();
      restoreFetched.resolve();
      await releaseRestore.promise;
      await route.fulfill({ response });
      restoreReleased.resolve();
      assert.equal(restoreStatus, revokedOldSession ? 401 : 200, 'Unexpected restore fixture status');
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await restoreFetched.promise;
    await page.locator('#barcode').fill(newBarcode);
    await page.locator('#pin').fill('1234');
    await page.locator('#pin').press('Enter');
    await page.locator('#step-form:not(.hidden)').waitFor();
    assert.equal(
      await page.locator('#display-barcode').textContent(),
      newBarcode,
      'New login did not replace the displayed patron'
    );
    const newToken = await page.evaluate(() => sessionStorage.getItem('asap_patron_token'));
    assert.notEqual(newToken, oldToken, 'New login reused the old session token');

    releaseRestore.resolve();
    await restoreReleased.promise;
    await page.waitForLoadState('networkidle');
    await page.screenshot({
      path: path.join(artifactRoot, `auth-restore-race-${revokedOldSession ? 'revoked' : 'normal'}.png`),
      fullPage: true
    });
    const state = {
      displayedNewPatron: (await page.locator('#display-barcode').textContent()) === newBarcode,
      formVisible: await page.locator('#step-form').isVisible(),
      tokenUnchangedAfterRestore: await page.evaluate(
        token => sessionStorage.getItem('asap_patron_token') === token,
        newToken
      )
    };
    assert.equal(state.displayedNewPatron, true, 'Late session restore overwrote the newer login');
    assert.equal(state.formVisible, true, 'Late session restore hid the newer login form');
    assert.equal(state.tokenUnchangedAfterRestore, true, 'Late session restore changed the newer token');
    report.authRaces.push({ scenario, ...state });
    await writeReport(artifactRoot, report);
    assertCleanBrowser(traffic, pageErrors, scenario);
  } finally {
    releaseRestore.resolve();
    await context.close();
  }
}

async function runStartupRace(browser, baseOrigin, artifactRoot, report) {
  const oldBarcode = '20000000000911';
  const newBarcode = '20000000000912';
  const { context, traffic } = await createOriginGatedContext(
    browser,
    { width: 1280, height: 900 },
    baseOrigin
  );
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', () => pageErrors.push(true));
  const releaseConfig = deferred();
  const releaseLogin = deferred();
  const configFetched = deferred();
  const loginFetched = deferred();
  const loginReleased = deferred();
  try {
    const oldToken = await loginForRace(context, baseOrigin, oldBarcode);
    await gotoPatron(page, baseOrigin);
    await page.evaluate(token => sessionStorage.setItem('asap_patron_token', token), oldToken);

    await page.route('**/api/asap/config?*', async route => {
      const response = await route.fetch();
      configFetched.resolve();
      await releaseConfig.promise;
      await route.fulfill({ response });
    });
    await page.route('**/api/asap/patron/login', async route => {
      const response = await route.fetch();
      loginFetched.resolve();
      await releaseLogin.promise;
      await route.fulfill({ response });
      loginReleased.resolve(response.status());
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await configFetched.promise;
    await page.locator('#barcode').fill(newBarcode);
    await page.locator('#pin').fill('1234');
    await page.locator('#pin').press('Enter');
    await loginFetched.promise;

    const configDelivered = page.waitForResponse(response =>
      routeOriginIsAllowed(response.request(), baseOrigin) &&
      response.url().includes('/api/asap/config?')
    );
    releaseConfig.resolve();
    await configDelivered;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    releaseLogin.resolve();
    const loginStatus = await loginReleased.promise;
    assert.equal(loginStatus, 200, `Startup race login returned HTTP ${loginStatus}`);
    await page.locator('#step-form:not(.hidden)').waitFor();
    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: path.join(artifactRoot, 'auth-startup-race.png'), fullPage: true });

    const state = {
      displayedNewPatron: (await page.locator('#display-barcode').textContent()) === newBarcode,
      oldTokenReplaced: await page.evaluate(token => sessionStorage.getItem('asap_patron_token') !== token, oldToken)
    };
    assert.equal(state.displayedNewPatron, true, 'Startup restore superseded the in-flight user login');
    assert.equal(state.oldTokenReplaced, true, 'Startup race left the old session token active');
    report.authRaces.push({ scenario: 'startup-config-held-vs-new-login', ...state });
    await writeReport(artifactRoot, report);
    assertCleanBrowser(traffic, pageErrors, 'startup-config-held-vs-new-login');
  } finally {
    releaseConfig.resolve();
    releaseLogin.resolve();
    await context.close();
  }
}

async function loadDependencies() {
  let chromium;
  let axePath;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    throw new Error('Missing local Playwright. Run npm install with playwright@1.62.1.');
  }
  try {
    axePath = require.resolve('axe-core/axe.min.js');
  } catch {
    throw new Error('Missing local axe-core. Run npm install with axe-core@4.10.3.');
  }
  return { chromium, axeSource: await fs.readFile(axePath, 'utf8') };
}

async function launchBrowser(chromium) {
  const executablePath = process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH;
  if (executablePath) {
    try {
      await fs.access(executablePath);
    } catch {
      throw new Error('ASAP_TEST_CHROMIUM_EXECUTABLE_PATH does not point to a readable browser executable.');
    }
  }

  try {
    return await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {})
    });
  } catch {
    throw new Error(
      executablePath
        ? 'Configured Chromium could not be launched.'
        : 'The Playwright Chromium browser is unavailable. Run npx playwright install chromium or set ASAP_TEST_CHROMIUM_EXECUTABLE_PATH.'
    );
  }
}

async function main() {
  const { baseOrigin, artifactRoot } = parseArguments(process.argv.slice(2));
  await fs.mkdir(artifactRoot, { recursive: true });
  const { chromium, axeSource } = await loadDependencies();
  const browser = await launchBrowser(chromium);
  const report = { majorStates: [], authRaces: [] };
  try {
    await runJourney(browser, baseOrigin, artifactRoot, axeSource, report);
    await runLibraryAdmission(browser, baseOrigin, artifactRoot, axeSource, report);
    await runDelayedSystemLogo(browser, baseOrigin, artifactRoot, axeSource, report, false);
    await runDelayedSystemLogo(browser, baseOrigin, artifactRoot, axeSource, report, true);
    // Exercise the same real session before and after revocation within the host's 20-login window.
    const setup = await browser.newContext();
    const oldToken = await loginForRace(setup, baseOrigin, RESTORE_BARCODE);
    await setup.close();
    await runSessionRestoreRace(browser, baseOrigin, artifactRoot, report, oldToken, false);
    await runSessionRestoreRace(browser, baseOrigin, artifactRoot, report, oldToken, true);
    await runStartupRace(browser, baseOrigin, artifactRoot, report);
    await writeReport(artifactRoot, report);
    assert.equal(report.majorStates.length, 19, 'Expected nineteen desktop/mobile journey states');
    assert.equal(report.authRaces.length, 3, 'Expected three authentication ordering cases');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(`Patron browser acceptance failed: ${error.message || 'unknown failure'}`);
  process.exitCode = 1;
});
