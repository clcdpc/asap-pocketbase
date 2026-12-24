'use strict';
const { rejectNativeDialogs } = require('./confirmation.cjs');
const patronPlaceholders = require('./patron-email-placeholders.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const [baseURL, artifactDirectory, library, staffId, tenantId, email] = process.argv.slice(2);
  assert.ok(email, 'Usage: email-defaults.cjs baseURL artifacts library staff tenant email');
  const origin = new URL(baseURL).origin;
  assert.equal(baseURL, origin);
  const artifacts = path.resolve(artifactDirectory);
  const expectedData = JSON.parse(await fs.readFile(path.join(artifacts, 'expected.json'), 'utf8'));
  const patronExpected = Array.isArray(expectedData) ? expectedData : expectedData.patron;
  const patronSubjectEdit = item => item.subject + ' {{barcode}}' + (item.key === 'already_owned_pending' ? ' pending' : '');
  const staffExpected = Array.isArray(expectedData) ? [] : expectedData.staff;
  const expected = [...patronExpected, ...staffExpected];
  const axe = await fs.readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  const browser = await chromium.launch({ headless: true,
    ...(process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.ASAP_TEST_CHROMIUM_EXECUTABLE_PATH } : {}) });
  const report = { externalRequests: [], pageErrors: [], scans: [], pickers: [], saves: 0 };
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: {
    'X-ASAP-Test-Staff-Id': staffId, 'X-ASAP-Test-Tenant-Id': tenantId, 'X-ASAP-Test-Staff-Email': email
  } });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    report.externalRequests.push(route.request().url());
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.on('pageerror', error => report.pageErrors.push(error.message)); rejectNativeDialogs(page, report.pageErrors);
  const field = key => page.locator(`[data-template-key="${key}"]`);
  // Any expanded card can move the pane and dismiss an open picker when its preview arrives.
  const waitForPreviews = () => Promise.all(expected.map(item =>
    field(item.key).locator('.settings-template-delivered-html').waitFor({ state: 'attached' })));
  const snapshot = scope => page.evaluate(async scope => {
    const response = await fetch(`/api/asap/staff/settings?orgId=${scope}`);
    assertResponse(response);
    return response.json();
    function assertResponse(response) { if (!response.ok) throw new Error(`Settings GET ${response.status}`); }
  }, scope);
  async function open(scope) {
    await page.goto(`${origin}/staff/?stage=settings&settingsScope=${scope}`, { waitUntil: 'networkidle' });
    await page.locator('#settings-form').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings-scope').inputValue(), scope);
    await page.locator('#settings-nav-templates').click();
    assert.equal(await page.locator('#settings-template-editor [data-template-toggle][aria-expanded="false"]').count(), expected.length,
      'All built-in cards start collapsed on every accepted scope population.');
    for (const item of expected) await field(item.key).locator('[data-template-toggle]').click();
    await waitForPreviews();
    assert.equal(await field('staff_weekly_summary').locator('.settings-template-event').innerText(),
      'Sent weekly to staff who sign up. The summary covers one library or all libraries, depending on access.');
    const weekly = field('staff_weekly_summary');
    assert.equal(await weekly.getByRole('button', { name: 'Preview email formats' }).count(), 0);
    const format = weekly.getByRole('combobox', { name: 'Preview format' });
    assert.equal(await format.inputValue(), 'html');
    await weekly.locator('.settings-template-delivered-html').waitFor();
    assert.equal(await weekly.locator('.settings-template-delivered-text').isHidden(), true);
    await format.focus();
    await page.keyboard.press('End');
    await weekly.locator('.settings-template-delivered-text').waitFor();
    assert.equal(await format.evaluate(node => node === document.activeElement), true);
    const preview = await weekly.locator('.settings-template-delivered-text').textContent();
    assert.doesNotMatch(preview, /1\. Example/);
    assert.match(preview, /Suggestions awaiting review: 1\nAssigned to you: 1\nUnassigned: 0\nAge of oldest suggestion \(days\): 12/);
    assert.match(preview, /Open additional-copy tasks: 1\nAssigned to you: 0\nUnassigned: 1\nAge of oldest task \(days\): 0/);
    const triggers = await weekly.locator('.template-placeholder-trigger').all();
    assert.equal(triggers.length, 2);
    for (const trigger of triggers) {
      await trigger.press('Enter');
      const picker = weekly.locator('.template-placeholder-picker:visible');
      for (const key of ['unassignedSubmissionCount', 'unassignedAdditionalCopyCount', 'oldestSubmissionDays',
        'oldestAdditionalCopyDays', 'myAssignedSubmissionCount', 'myAssignedAdditionalCopyCount']) {
        const token = picker.locator('[data-placeholder-key="' + key + '"]');
        assert.equal(await token.isVisible(), true, scope + ' ' + key);
        assert.match(await token.locator('small').innerText(), /.+ Example: \d+$/);
      }
      for (const key of ['submissionItems', 'purchaseItems', 'additionalCopyItems']) {
        assert.equal(await picker.locator('[data-placeholder-key="' + key + '"]').count(), 1, key);
      }
      await page.keyboard.press('Escape');
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    }
    for (const item of staffExpected) {
      const editor = field(item.key).locator('.settings-template-fields');
      const help = editor.getByText('Use {{recipientName}} to insert the staff member’s name.', { exact: true });
      assert.equal(await help.isVisible(), true, item.key);
      assert.equal(await help.locator('code').textContent(), '{{recipientName}}');
      const helpId = await help.getAttribute('id');
      assert.deepEqual(await editor.locator('.template-placeholder-trigger').evaluateAll(
        buttons => buttons.map(button => button.getAttribute('aria-describedby'))), [helpId, helpId]);
    }
  }
  async function save() {
    const responsePromise = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/asap/staff/settings');
    await page.locator('#settings-save').click();
    const response = await responsePromise;
    assert.equal(response.status(), 200, await response.text());
    await page.locator('#settings-message').filter({ hasText: /^Settings saved\./ }).waitFor();
    report.saves++;
  }
  async function checkPreviewLifecycle() {
    const endpoint = origin + '/api/asap/staff/settings/email-preview';
    const card = field('suggestion_submitted');
    const body = card.locator('textarea');
    const subject = card.locator('input[type=text]');
    const html = card.locator('.settings-template-delivered-html');
    const plain = card.locator('.settings-template-delivered-text');
    const warning = card.locator('.settings-template-preview-diagnostics');
    const status = card.locator('.settings-template-preview-status');
    const previews = [], writes = [];
    const track = request => {
      if (request.method() === 'POST' && request.url() === endpoint) previews.push(request.postDataJSON());
      else if (!['GET', 'OPTIONS', 'HEAD'].includes(request.method())) writes.push(request.url());
    };
    page.on('request', track);
    // Hold an actual authenticated response until the new value has rendered.
    async function holdResponse(when) {
      const held = Promise.withResolvers(), release = Promise.withResolvers(), done = Promise.withResolvers();
      const handler = async route => {
        if (!when(route.request().postDataJSON())) return route.fallback();
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        held.resolve();
        await release.promise;
        await route.fulfill({ response });
        done.resolve();
      };
      await page.route(endpoint, handler);
      return { held: held.promise, finish: async () => {
        release.resolve();
        await done.promise;
        await page.unroute(endpoint, handler);
      } };
    }
    await html.waitFor();
    const scenario = card.locator('.settings-template-scenario');
    async function assignmentExamples(scope) {
      const notice = field('staff_new_patron_request');
      const assignment = notice.getByRole('combobox', { name: 'Assignment at submission', exact: true });
      const example = notice.locator('.settings-template-scenario');
      const delivered = notice.locator('.settings-template-delivered-html');
      const automatic = field('staff_automatic_assignment'), manual = field('staff_title_assignment');
      if (scope === library) {
        for (const row of [notice, automatic, manual]) await row.locator('[data-template-toggle]').click();
      }
      assert.equal(await page.locator('select.settings-template-assignment').count(), 1, 'Only New request has an assignment choice.');
      assert.equal(await assignment.inputValue(), 'assigned');
      assert.equal(await example.inputValue(), 'complete');
      async function check(status, complete) {
        await delivered.waitFor();
        const line = 'Assignment: ' + status;
        const text = await notice.locator('.settings-template-delivered-text').textContent();
        assert.ok(text.includes('\n' + line + '\nAutomatic hold requested: ' + (complete ? 'Yes' : 'No') + '\n'), text);
        assert.ok((await delivered.textContent()).includes(line + 'Automatic hold requested: '));
        assert.equal(text.includes("Author / creator: O'Brien & D’Arcy"), complete);
        assert.equal(await notice.locator('.settings-template-preview-diagnostics').textContent(), '');
        assert.equal(await page.locator('#settings-save').isDisabled(), true);
      }
      await check('Auto-assigned to Casey Reed', true);
      const stale = await holdResponse(draft => draft.templateKey === 'staff_new_patron_request' &&
        draft.autoAssigned && !draft.completeExample);
      await example.press('End');
      await stale.held;
      assert.equal(await delivered.count(), 0);
      await assignment.press('End');
      await delivered.waitFor();
      await stale.finish();
      await check('Unclaimed', false);
      assert.equal(await assignment.evaluate(node => node === document.activeElement), true);
      await example.press('Home');
      await check('Unclaimed', true);
      await assignment.press('Home');
      await example.press('End');
      await check('Auto-assigned', false);
      await assignment.press('End');
      await check('Unclaimed', false);

      for (const [row, subject, description] of [
        [automatic, 'Automatically assigned to you', 'automatically assigned to you based on the material format rules'],
        [manual, 'Assigned to you', 'Morgan Staff assigned request #9007199254740993 to you']
      ]) {
        for (const complete of [true, false]) {
          await row.locator('.settings-template-scenario').selectOption(complete ? 'complete' : 'missing');
          const html = row.locator('.settings-template-delivered-html');
          await html.waitFor();
          assert.equal(await row.locator('.settings-template-preview-subject').textContent(),
            subject + ' • #9007199254740993 • Example title');
          const text = await row.locator('.settings-template-delivered-text').textContent();
          assert.ok(text.includes(description));
          assert.equal(text.includes('Publication: October 15, 2026'), complete);
          assert.equal((await html.textContent()).includes("Author / creator: O'Brien & D’Arcy"), complete);
          assert.equal(await html.locator('a, [href]').count(), 0);
          assert.equal(await row.locator('.settings-template-preview-diagnostics').textContent(), '');
        }
      }
    }
    await assignmentExamples('system');
    const pending = await holdResponse(draft => draft.templateKey === 'suggestion_submitted' &&
      draft.orgId === 'system' && !draft.completeExample);
    await scenario.selectOption('missing');
    await pending.held;
    assert.equal(await html.count(), 0);
    assert.equal(await plain.count(), 0);
    assert.equal(await card.locator('.settings-template-preview-subject').count(), 0);
    assert.match(await status.innerText(), /Updating/);
    assert.equal(await page.locator('#settings-save').isDisabled(), true);
    await page.locator('#settings-scope').selectOption(library);
    await page.waitForFunction(id => document.getElementById('settings-scope').value === id &&
      !document.getElementById('settings-form').inert &&
      document.getElementById('email-submit-body').closest('fieldset').querySelector('[aria-expanded=false]') &&
      document.querySelector('[data-template-key="suggestion_submitted"] .settings-template-details').hidden, library);
    await page.locator('#settings-nav-templates').click();
    await card.locator('[data-template-toggle]').click();
    await html.waitFor();
    await pending.finish();
    assert.match(await html.textContent(), /Email defaults library/);
    assert.ok((await plain.textContent()).includes('?libraryOrgId=' + library));
    assert.equal(await scenario.inputValue(), 'complete');
    assert.equal(await warning.textContent(), '');
    assert.equal(await page.locator('#settings-save').isDisabled(), true);

    await assignmentExamples(library);
    const older = await holdResponse(draft => draft.body === 'Old {{unknown}}');
    await body.fill('Old {{unknown}}');
    await older.held;
    assert.match(await warning.textContent(), /Body: .*{{unknown}}/);
    await subject.fill('Draft {{pickupLocation}}');
    await body.fill('Line {{mis-typed}}');
    assert.match(await warning.textContent(), /Subject: .*{{pickupLocation}}.*Body: .*{{mis-typed}}/);
    await subject.fill('Updated {{title}}');
    const next = '  <img src="https://example.org/probe"> {{title}} & more\n{{patronPortalUrl}}';
    await body.evaluate((node, next) => {
      for (const value of ['One', 'Two', next]) {
        node.value = value;
        node.dispatchEvent(new Event('input', { bubbles: true }));
      }
      node.focus();
      node.setSelectionRange(2, 5);
    }, next);
    assert.equal(await html.count(), 0);
    assert.equal(await warning.textContent(), '');
    await html.waitFor();
    await older.finish();
    assert.equal(await card.locator('.settings-template-preview-subject').textContent(), 'Updated Example title');
    assert.equal(await html.locator('a, img, script, iframe').count(), 0);
    assert.equal(await html.locator('u').count(), 1);
    assert.equal(await html.textContent(), (await plain.textContent()).replace('\n', ''));
    assert.equal(await html.locator('br').count(), 1);
    assert.deepEqual(await body.evaluate(node => [node === document.activeElement, node.selectionStart, node.selectionEnd]), [true, 2, 5]);
    assert.equal(previews.some(draft => ['One', 'Two'].includes(draft.body)), false);
    assert.ok(previews.some(draft => draft.body === next && draft.orgId === library && draft.completeExample));
    for (const failure of [{ status: 503 }, { json: { subject: 'Invalid', bodyText: 'Invalid',
      bodyHtml: '<img src="https://example.org/blocked"><script>alert(1)</script>' } }]) {
      await page.route(endpoint, route => route.fulfill(failure), { times: 1 });
      await body.fill('Try ' + (failure.status || 'malformed'));
      await status.filter({ hasText: /Preview unavailable/ }).waitFor();
      assert.equal(await html.count(), 0);
      assert.equal(await plain.count(), 0);
      assert.equal(await body.evaluate(node => node === document.activeElement), true);
    }
    await body.fill('{{author}}');
    await scenario.selectOption('missing');
    await status.filter({ hasText: /blank body/ }).waitFor();
    assert.equal(await plain.textContent(), '');
    assert.equal(await warning.textContent(), '');
    assert.equal(await subject.inputValue(), 'Updated {{title}}');
    await checkCustomExamples(previews);
    const automatic = field('staff_automatic_assignment');
    await automatic.locator('textarea').fill('Assigned: {{assignmentStatus}}');
    await automatic.locator('.settings-template-delivered-html').waitFor();
    assert.match(await automatic.locator('.settings-template-preview-diagnostics').textContent(), /Body: .*{{assignmentStatus}}/);
    assert.ok(previews.every(draft => draft.templateKey === 'staff_new_patron_request'
      ? typeof draft.autoAssigned === 'boolean' : !Object.hasOwn(draft, 'autoAssigned')));
    assert.deepEqual(writes, []);
    page.off('request', track);
  }

  async function checkCustomExamples(previews) {
    const receipt = field('suggestion_submitted');
    for (const key of ['rejected', 'staff_additional_copy_assignment', 'staff_weekly_summary']) {
      await field(key).locator('[data-template-toggle]').click();
    }
    const weekly = field('staff_weekly_summary');
    const task = field('staff_additional_copy_assignment');
    await page.locator('#add-email-template').click();
    const added = page.locator('#email-templates-editor [data-template-id=""]').last();
    await added.locator('.template-display-name').fill('Timeout or manual');
    const rejected = [added, field('rejected')];
    for (const row of rejected) {
      assert.match(await row.locator('.settings-template-preview-note').textContent(), /including timeouts/);
      await row.locator('[data-template-field="subject"]').fill('Decision {{title}} • {{libraryName}}');
      await row.locator('textarea').fill('  {{title}} by {{author}} <&>\\nPortal: {{patronPortalUrl}}\nEnd');
    }
    await receipt.locator('textarea').fill('Submitted: {{submissionDate}}\nHold: {{autoHold}}\n' +
      'Preference: {{preferredPickupLocation}}\nCard: {{maskedBarcode}}\nISBN: {{identifier}}\nEdition: {{publication}}\nEnd');
    await weekly.locator('input[type=text]').fill('{{submissionCount}}/{{purchaseCount}}/{{additionalCopyCount}}');
    await weekly.locator('textarea').fill('Mine: {{myAssignedSubmissionCount}}/{{myAssignedAdditionalCopyCount}}\n' +
      'Unassigned: {{unassignedSubmissionCount}}/{{unassignedAdditionalCopyCount}}\nOldest: {{oldestSubmissionDays}}\n' +
      'Oldest task: {{oldestAdditionalCopyDays}}\n{{submissionItems}}\n{{purchaseItems}}\n{{additionalCopyItems}}');
    await task.locator('textarea').fill('Original: {{requestId}}\nTask: {{taskId}}\nCreated: {{taskCreatedDate}}\n' +
      'Assigned: {{assignmentDate}}\nAge: {{daysOpen}}\nOpen <record> & details: {{leapBibUrl}}\n{{researchLinks}}');
    const portal = 'https://trusted.example.org/patron/?libraryOrgId=' + library;
    const staff = id => 'https://trusted.example.org/staff/?request=' + id;
    const purchase = '1. Example purchase\nView request: ' + staff('9007199254740995') +
      '&stage=outstanding_purchase&scope=' + library;
    const all = [receipt, ...rejected, weekly, task];
    const text = row => row.locator('.settings-template-delivered-text').textContent();
    const html = row => row.locator('.settings-template-delivered-html');
    for (const complete of [true, false]) {
      for (const row of all) await row.locator('.settings-template-scenario').selectOption(complete ? 'complete' : 'missing');
      for (const row of all) {
        await html(row).waitFor();
        assert.equal(await row.locator('.settings-template-preview-diagnostics').textContent(), '');
        assert.equal(await html(row).locator('a, [href], img, [src], iframe, [tabindex]').count(), 0);
      }
      for (const row of rejected) {
        assert.equal(await row.locator('.settings-template-preview-subject').textContent(),
          'Decision Example title • Email defaults library');
        const expected = '  Example title' + (complete ? ' by Example creator' : '') + ' <&>' +
          (complete ? '\nPortal: ' + portal : '') + '\nEnd';
        assert.equal(await text(row), expected);
        assert.equal(await html(row).textContent(), expected.replaceAll('\n', ''));
        assert.equal(await html(row).locator('u').count(), complete ? 1 : 0);
      }
      const confirmation = 'Submitted: November 5, 2026\nHold: ' + (complete
        ? 'Yes\nPreference: South Branch\nCard: ••••0000\nISBN: 012345678X\nEdition: Coming soon' : 'No') + '\nEnd';
      assert.equal(await text(receipt), confirmation);
      assert.equal(await html(receipt).textContent(), confirmation.replaceAll('\n', ''));
      assert.equal(await weekly.locator('.settings-template-preview-subject').textContent(), complete ? '1/1/1' : '0/1/0');
      assert.equal(await text(weekly), complete
        ? "Mine: 1/0\nUnassigned: 0/1\nOldest: 12\nOldest task: 0\n1. Example title — O'Brien & D’Arcy\nView request: " +
          staff('9007199254740993') + '&stage=suggestion&scope=' + library + '\n' + purchase +
          '\n1. Example copy — 123456\nView task: ' + staff('9007199254740994') + '&stage=additional_copies&scope=' + library
        : 'Mine: 0/0\nUnassigned: 0/0\nNone\n' + purchase + '\nNone');
      assert.equal(await html(weekly).locator('u').count(), complete ? 3 : 1);
      const detached = await text(task);
      assert.ok(detached.startsWith((complete ? 'Original: 9007199254740993\n' : '') +
        'Task: 9007199254740994\nCreated: November 6, 2026\nAssigned: November ' + (complete ? '7' : '6') +
        ', 2026\nAge: ' + (complete ? '1' : '0') + '\n'), detached);
      assert.ok(detached.includes('Local catalog: https://local.test/?id=012345678X'));
      assert.equal(detached.includes('Title and author: https://example.com/search?title=Example%20title&author='), complete);
      assert.equal(detached.includes('Open <record> & details: https://leap.example.org/record/123456?id=123456&view=bib'), complete);
      assert.equal(await html(task).locator('u').filter({ hasText: 'Open <record> & details' }).count(), complete ? 1 : 0);
    }
    for (const row of rejected) {
      const subject = row.locator('[data-template-field="subject"]');
      const status = row.locator('.settings-template-preview-status');
      await subject.fill('{{author}}');
      await html(row).waitFor();
      assert.match(await status.textContent(), /blank subject/);
      assert.equal(await row.locator('.settings-template-preview-diagnostics').textContent(), '');
      const raw = ' by {{author}}';
      const start = previews.length;
      await subject.fill(raw);
      await html(row).waitFor();
      assert.ok(previews.slice(start).some(draft => draft.templateKey === 'rejected' && draft.orgId === library &&
        !draft.completeExample && draft.subject === raw));
      assert.equal(await subject.inputValue(), raw);
      assert.equal(await row.locator('.settings-template-preview-subject').textContent(), 'by');
      assert.equal(await status.textContent(), 'Preview updated.');
      assert.equal(await row.locator('.settings-template-preview-diagnostics').textContent(), '');
    }
  }

  async function checkHoldPreview(system) {
    const hold = field('hold_placed');
    const body = hold.locator('textarea');
    const draft = await body.inputValue();
    const format = hold.getByRole('combobox', { name: 'Preview format' });
    const html = hold.locator('.settings-template-delivered-html');
    const plain = hold.locator('.settings-template-delivered-text');
    const reminder = 'Please wait for your pickup notice before visiting the library.';
    const name = system ? 'Library Two' : 'Email defaults library';
    const expectedBody = 'Hello Alex Reader,\n\n' + name + ' has confirmed your hold.\n\n' + reminder +
      '\n\nExample title by Example creator\nFormat: Video Game\nLibrary card: ••••0000\nRequest #9007199254740993' +
      (system ? '' : '\n\nAlex Reader');
    await html.waitFor();
    assert.equal(await plain.textContent(), expectedBody);
    assert.equal(await html.textContent(), expectedBody.replaceAll('\n', ''));
    assert.equal(await html.locator('strong').textContent(), reminder);
    if (system) {
      assert.doesNotMatch(await hold.locator('.settings-template-preview').innerText(), /00000000000000|North Branch/);
    }
    await body.fill('Confirmed at ');
    const insert = hold.locator('.template-placeholder-trigger').nth(1);
    await insert.focus();
    await insert.press('Enter');
    const picker = hold.locator('.template-placeholder-picker:popover-open');
    assert.match(await picker.locator('[data-placeholder-key="maskedBarcode"]').innerText(), /recommended/i);
    await picker.locator('[data-placeholder-key="pickupLocation"]').press('Enter');
    assert.equal(await body.inputValue(), 'Confirmed at {{pickupLocation}}');
    await html.waitFor();
    assert.equal(await body.evaluate(node => node === document.activeElement), true);
    await format.selectOption('text');
    await plain.waitFor();
    assert.equal(await plain.textContent(), 'Confirmed at North Branch');
    assert.equal(await html.textContent(), 'Confirmed at North Branch');
    assert.equal(await html.locator('strong').count(), 0);
    const scenario = hold.getByRole('combobox', { name: 'Scenario' });
    await scenario.press('End');
    await plain.waitFor();
    assert.equal(await plain.textContent(), 'Confirmed at ');
    assert.equal(await hold.locator('.settings-template-preview-diagnostics').textContent(), '');
    await scenario.press('Home');
    await format.selectOption('html');
    await body.fill(draft);
  }
  async function checkPatronPickers() {
    for (const [key, tokens] of Object.entries(patronPlaceholders)) {
      const card = field(key);
      const triggers = await card.locator('.template-placeholder-trigger').all();
      assert.equal(triggers.length, 2);
      for (const trigger of triggers) {
        await trigger.press('Enter');
        const menu = card.locator('.template-placeholder-picker:popover-open');
        const options = await menu.locator('[data-placeholder-key]').evaluateAll(items =>
          items.map(item => [item.dataset.placeholderKey, item.querySelector('small').textContent]));
        assert.deepEqual(options.map(([token]) => token), tokens, key);
        for (const [token, description] of options) {
          assert.match(description, /.+ Example: .+/, token);
          if (token === 'maskedBarcode') assert.match(description, /recommended/i);
        }
        await page.keyboard.press('Escape');
      }
      if (key.startsWith('already_owned_')) {
        const pending = key === 'already_owned_pending';
        assert.equal(await card.locator('legend').textContent(), 'Already owned — ' + (pending ? 'Pending hold' : 'Closed without hold'));
        await card.locator('.settings-template-delivered-html').waitFor();
        const text = await card.locator('.settings-template-delivered-text').textContent();
        assert.equal(text.includes('We’ll try to place a hold'), pending);
        assert.equal(text.includes('without placing a hold'), !pending);
        assert.match(text, /ISBN\/UPC: 012345678X/);
        assert.doesNotMatch(text, /{{/);
        const scenario = card.locator('.settings-template-scenario');
        await scenario.selectOption('missing');
        await card.locator('.settings-template-delivered-html').waitFor();
        const sparse = await card.locator('.settings-template-delivered-text').textContent();
        assert.equal(sparse.includes('We’ll try to place a hold'), pending);
        assert.equal(sparse.includes('without placing a hold'), !pending);
        assert.doesNotMatch(sparse, /ISBN\/UPC:|Example creator|Library card:|{{/);
        await scenario.selectOption('complete');
        await card.locator('.settings-template-delivered-html').waitFor();
      }
    }
  }

  async function checkOwnedOverrides() {
    const pending = field('already_owned_pending');
    const closed = field('already_owned_closed');
    const rows = async () => (await snapshot(library)).stored.templates.filter(row =>
      String(row.organizationId) === library && row.templateKey.startsWith('already_owned_'));
    const inheritedPending = await pending.locator('input[type=text]').inputValue();
    const inheritedClosed = await closed.locator('textarea').inputValue();
    await pending.locator('input[type=text]').fill('Pending #{{requestId}}');
    await closed.locator('textarea').fill('Closed {{identifier}}');
    await save();
    await open(library);
    const stored = await rows();
    const localClosed = stored.find(item => item.templateKey === 'already_owned_closed');
    assert.deepEqual(stored.map(item => [item.templateKey, item.subject, item.body]).sort(), [
      ['already_owned_closed', null, 'Closed {{identifier}}'], ['already_owned_pending', 'Pending #{{requestId}}', null]
    ]);
    assert.equal(await pending.locator('input[type=text]').inputValue(), 'Pending #{{requestId}}');
    assert.equal(await closed.locator('textarea').inputValue(), 'Closed {{identifier}}');
    await pending.locator('[data-template-status="subject"] .settings-use-system').click();
    await save();
    await open(library);
    assert.equal(await pending.locator('input[type=text]').inputValue(), inheritedPending);
    assert.deepEqual((await rows()).find(item => item.templateKey === 'already_owned_closed'), localClosed);
    await closed.locator('[data-template-status="body"] .settings-use-system').click();
    await save();
    await open(library);
    assert.equal(await closed.locator('textarea').inputValue(), inheritedClosed);
    assert.ok((await rows()).every(item => item.subject === null && item.body === null));
  }
  async function scan(name) {
    await page.evaluate(axe);
    const violations = await page.evaluate(async () => (await axe.run()).violations
      .filter(item => ['serious', 'critical'].includes(item.impact)));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
      imagesLoaded: [...document.images].filter(image => {
        const bounds = image.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0;
      }).every(image => image.complete && image.naturalWidth > 0) }));
    report.scans.push({ name, violations, layout });
    await page.screenshot({ path: path.join(artifacts, `${name}.png`), fullPage: true });
    assert.deepEqual(violations, [], name);
    assert.ok(layout.scrollWidth <= layout.width, `Horizontal overflow: ${name}`);
    assert.equal(layout.imagesLoaded, true, `Missing image: ${name}`);
  }
  async function checkResearchPickers() {
    for (const key of ['staff_title_assignment', 'staff_new_patron_request', 'staff_automatic_assignment']) {
      const card = field(key);
      const body = card.locator('textarea');
      const before = await body.inputValue();
      await body.evaluate(node => node.setSelectionRange(node.value.length, node.value.length));
      const trigger = card.locator('.template-placeholder-trigger').nth(1);
      const picker = card.locator('.template-placeholder-picker:popover-open');
      const option = picker.locator('[data-placeholder-key="researchLinks"]');
      const focused = node => node === document.activeElement;
      async function openResearch() {
        await trigger.scrollIntoViewIfNeeded();
        await trigger.press('Enter');
        const index = await picker.locator('button').evaluateAll(buttons =>
          buttons.findIndex(button => button.dataset.placeholderKey === 'researchLinks'));
        assert.ok(index >= 0);
        for (let i = 0; i < index; i++) await page.keyboard.press('Tab');
        assert.equal(await option.evaluate(focused), true);
      }
      await openResearch();
      const description = await option.locator('small').textContent();
      assert.ok(description.includes('Title and author: https://example.com/search?title=Example%20title&author=O%27Brien%20%26%20D%E2%80%99Arcy'));
      assert.ok(description.includes('Local catalog: https://local.test/?id=012345678X'));
      const widths = node => ({ client: node.clientWidth, scroll: node.scrollWidth });
      const width = page.viewportSize().width;
      report.pickers.push({ key, width, menu: await picker.evaluate(widths), option: await option.evaluate(widths) });
      await scan(`${key}-picker-${width}`);
      await page.keyboard.press('Escape');
      assert.equal(await trigger.evaluate(focused), true);
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      assert.equal(await body.inputValue(), before);
      await openResearch();
      await page.keyboard.press('Enter');
      assert.equal(await body.evaluate(focused), true);
      assert.equal(await body.inputValue(), before + '{{researchLinks}}');
      await body.fill(before);
      await card.locator('.settings-template-delivered-html').waitFor();
    }
  }
  async function checkStaffItemPickers() {
    const additions = {
      staff_title_assignment: ['submissionDate', 'assignmentDate', 'daysOpen', 'autoHold', 'leapBibUrl'],
      staff_new_patron_request: ['submissionDate', 'autoHold', 'assignmentStatus'],
      staff_automatic_assignment: ['submissionDate'],
      staff_purchase_reminder: ['submissionDate', 'daysOpen', 'leapBibUrl'],
      staff_additional_copy_assignment: ['taskCreatedDate', 'assignmentDate', 'daysOpen', 'leapBibUrl'],
      staff_additional_copy_reminder: ['taskCreatedDate', 'daysOpen', 'leapBibUrl']
    };
    const all = new Set(Object.values(additions).flat().concat(['identifier', 'publication', 'researchLinks', 'assignmentStatus']));
    for (const [key, extras] of Object.entries(additions)) {
      const expectedKeys = ['identifier', 'publication', 'researchLinks', ...extras].sort();
      for (const trigger of await field(key).locator('.template-placeholder-trigger').all()) {
        await trigger.press('Enter');
        const picker = field(key).locator('.template-placeholder-picker:popover-open');
        const fields = await picker.locator('[data-placeholder-key]').evaluateAll(options => options.map(option =>
          [option.dataset.placeholderKey, option.querySelector('small').textContent]));
        assert.deepEqual(fields.map(([name]) => name).filter(name => all.has(name)).sort(), expectedKeys, key);
        for (const [name, help] of fields) {
          if (all.has(name)) assert.match(help, /.+ Example: .+/, key + ' ' + name);
          if (name === 'identifier') assert.match(help, /ISBN\/UPC.*012345678X/);
        }
        await page.keyboard.press('Escape');
        assert.equal(await trigger.evaluate(button => button === document.activeElement), true);
      }
    }
  }
  async function insertAssignmentStatus() {
    const card = field('staff_new_patron_request');
    const keys = ['recipientName', 'libraryName', 'requestId', 'title', 'author', 'format', 'identifier',
      'publication', 'submissionDate', 'researchLinks', 'requestUrl', 'autoHold', 'assignmentStatus'];
    for (const role of ['subject', 'body']) {
      const input = card.locator(`[data-template-field="${role}"]`);
      const trigger = input.locator('..').locator('.template-placeholder-trigger');
      const observe = () => input.evaluate(node => {
        const field = node.closest('.settings-template-field');
        const trigger = field.querySelector('.template-placeholder-trigger');
        const controls = trigger.getAttribute('aria-controls');
        const popup = field.querySelector('.template-placeholder-picker');
        const buttons = [...popup.querySelectorAll('button')];
        const active = document.activeElement;
        return {
          field: node.dataset.templateField, id: node.id, controls, picker: popup.id,
          expanded: trigger.getAttribute('aria-expanded'), open: popup.matches(':popover-open'),
          owner: active.closest('.template-placeholder-picker')?.id,
          focus: active.dataset.placeholderKey || active.getAttribute('aria-controls') || active.id || active.localName,
          target: buttons.findIndex(button => button.dataset.placeholderKey === 'assignmentStatus'),
          position: buttons.indexOf(active), pane: document.getElementById('settings-scroll').scrollTop,
          scroll: [scrollY, node.scrollLeft, node.scrollTop, popup.scrollTop],
          pending: [...document.querySelectorAll('.settings-template-preview-status')]
            .filter(status => status.textContent === 'Updating preview…')
            .map(status => status.closest('.settings-template-card').dataset.templateKey)
        };
      });
      const before = await input.inputValue();
      await input.evaluate(node => node.setSelectionRange(node.value.length, node.value.length));
      await trigger.scrollIntoViewIfNeeded();
      await trigger.press('Enter');
      const initial = await observe();
      for (const [position, key] of keys.entries()) {
        if (position) await page.keyboard.press('Tab');
        const actual = position ? await observe() : initial;
        assert.ok(actual.open && actual.expanded === 'true' && actual.controls === actual.picker &&
          actual.owner === initial.picker && actual.picker === initial.id + '-placeholders' && actual.target === keys.length - 1 &&
          actual.position === position && actual.focus === key, JSON.stringify({ initial, position, key, actual }));
      }
      await page.keyboard.press('Enter');
      assert.equal(await input.inputValue(), before + '{{assignmentStatus}}');
      assert.equal(await input.evaluate(node => node === document.activeElement), true);
      await input.fill(before);
      await card.locator('.settings-template-delivered-html').waitFor();
    }
  }
  try {
    await open('system');
    await checkPreviewLifecycle();
    await open('system');
    await checkPatronPickers();
    await checkStaffItemPickers();
    await insertAssignmentStatus();
    await checkHoldPreview(true);
    for (const item of patronExpected) {
      assert.equal(await field(item.key).locator('input[type=text]').inputValue(), item.subject);
      assert.equal(await field(item.key).locator('textarea').inputValue(), item.body);
      await field(item.key).locator('input[type=text]').fill(patronSubjectEdit(item));
      await field(item.key).locator('textarea').fill(item.body + '\n\n{{firstName}} {{lastName}}');
    }
    for (const item of staffExpected) {
      assert.equal(await field(item.key).locator('input[type=text]').inputValue(), item.subject);
      assert.equal(await field(item.key).locator('textarea').inputValue(), item.body);
      const preview = await field(item.key).locator('.settings-template-delivered-text').textContent();
      if (['staff_title_assignment', 'staff_new_patron_request', 'staff_automatic_assignment', 'staff_purchase_reminder'].includes(item.key)) {
        assert.doesNotMatch(preview, /Search the catalog|catalog\.example\.org/);
        assert.match(preview, /Search Amazon: https:\/\/www\.amazon\.com\/s\?k=Example%20title/);
        assert.match(preview, /Search WorldCat: https:\/\/www\.worldcat\.org\/search\?q=Example%20title/);
      }
      if (item.key === 'staff_title_assignment') assert.match(preview, /request=9007199254740993&stage=suggestion&scope=2/);
      if (item.key === 'staff_purchase_reminder') assert.match(preview, /request=9007199254740993&stage=outstanding_purchase&scope=2/);
      if (item.key === 'staff_additional_copy_reminder' || item.key === 'staff_additional_copy_assignment') {
        assert.match(preview, /request=9007199254740994&stage=additional_copies&scope=2/);
      }
    }
    if (staffExpected.length) {
      const assignment = field('staff_title_assignment');
      const assignmentTemplate = staffExpected.find(item => item.key === 'staff_title_assignment');
      assert.ok(assignmentTemplate);
      const toggle = assignment.locator('[data-template-toggle]');
      await toggle.focus();
      await toggle.press('Enter');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.press('Enter');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const rendered = await assignment.locator('.settings-template-delivered-text').textContent();
      assert.match(rendered, /Casey Staff/);
      assert.match(rendered, /Example title/);
      assert.match(rendered, /request=9007199254740993/);
      assert.match(await assignment.locator('.settings-template-preview-note').textContent(), /No email is sent/);
      const body = assignment.locator('textarea');
      const insertion = assignment.locator('.template-placeholder-trigger').nth(1);
      await waitForPreviews();
      await insertion.focus();
      await insertion.press('Enter');
      const picker = assignment.locator('.template-placeholder-picker:popover-open');
      const tokens = await picker.locator('[data-placeholder-key]')
        .evaluateAll(nodes => nodes.map(node => node.dataset.placeholderKey));
      assert.ok(tokens.includes('requestUrl'));
      assert.ok(tokens.includes('researchLinks'));
      assert.ok(tokens.includes('recipientName'));
      assert.ok(!tokens.includes('name'));
      assert.ok(!tokens.includes('barcode'));
      const researchToken = picker.locator('[data-placeholder-key="researchLinks"]');
      await researchToken.focus();
      await researchToken.press('Enter');
      assert.equal((await body.inputValue()).split('{{researchLinks}}').length, 3);

      await body.fill('Hello staff!');
      await body.evaluate(node => node.setSelectionRange(6, 11));
      await insertion.focus();
      await insertion.press('Enter');
      const recipientToken = picker.locator('[data-placeholder-key="recipientName"]');
      await recipientToken.focus();
      await recipientToken.press('Enter');
      assert.equal(await body.inputValue(), 'Hello {{recipientName}}!');
      assert.equal(await assignment.locator('input[type=text]').inputValue(), assignmentTemplate.subject);
      await body.fill(assignmentTemplate.body);
      await assignment.locator('input[type=text]').fill(assignmentTemplate.subject + ' — System');
    }
    await save();
    await open('system');
    for (const item of patronExpected) {
      assert.equal(await field(item.key).locator('input[type=text]').inputValue(), patronSubjectEdit(item));
      assert.equal(await field(item.key).locator('textarea').inputValue(), item.body + '\n\n{{firstName}} {{lastName}}');
    }
    for (const item of staffExpected) {
      assert.equal(await field(item.key).locator('input[type=text]').inputValue(),
        item.key === 'staff_title_assignment' ? item.subject + ' — System' : item.subject);
      assert.equal(await field(item.key).locator('textarea').inputValue(), item.body);
    }
    await scan('system-desktop');
    await open(library);
    await checkPatronPickers();
    await checkOwnedOverrides();
    await checkHoldPreview(false);
    for (const item of patronExpected) {
      assert.equal(await field(item.key).locator('input[type=text]').inputValue(), patronSubjectEdit(item));
      assert.equal(await field(item.key).locator('textarea').inputValue(), item.body + '\n\n{{firstName}} {{lastName}}');
      assert.equal(await field(item.key).locator('textarea').isDisabled(), false);
    }
    for (const item of staffExpected) {
      assert.equal(await field(item.key).locator('input[type=text]').inputValue(),
        item.key === 'staff_title_assignment' ? item.subject + ' — System' : item.subject);
      assert.equal(await field(item.key).locator('textarea').inputValue(), item.body);
      assert.equal(await field(item.key).locator('textarea').isDisabled(), false);
    }

    await field('suggestion_submitted').locator('textarea').fill('Library receipt {{title}} for {{name}}');
    if (staffExpected.length) {
      await field('staff_title_assignment').locator('input[type=text]').fill('Library staff subject for {{recipientName}}');
    }
    await save();
    const overridden = (await snapshot(library)).stored.templates.find(row => String(row.organizationId) === library && row.templateKey === 'suggestion_submitted');
    assert.ok(overridden);
    assert.equal(overridden.subject, null);
    assert.equal(overridden.body, 'Library receipt {{title}} for {{name}}');
    if (staffExpected.length) {
      const staffOverride = (await snapshot(library)).stored.templates.find(row =>
        String(row.organizationId) === library && row.templateKey === 'staff_title_assignment');
      assert.ok(staffOverride);
      assert.equal(staffOverride.subject, 'Library staff subject for {{recipientName}}');
      assert.equal(staffOverride.body, null);
    }
    await open('system');
    await field('suggestion_submitted').locator('input[type=text]').fill(expected[0].subject + ' {{barcode}} updated');
    if (staffExpected.length) {
      await field('staff_title_assignment').locator('textarea')
        .fill(staffExpected.find(item => item.key === 'staff_title_assignment').body + '\nSystem body update after library pin');
    }
    await save();
    await open(library);
    assert.equal(await field('suggestion_submitted').locator('input[type=text]').inputValue(),
      expected[0].subject + ' {{barcode}} updated');
    assert.equal(await field('suggestion_submitted').locator('textarea').inputValue(), 'Library receipt {{title}} for {{name}}');
    const receipt = field('suggestion_submitted');
    await receipt.locator('.settings-template-delivered-html').waitFor();
    assert.equal(await receipt.locator('.settings-template-delivered-text').textContent(), 'Library receipt Example title for Alex Reader');
    await receipt.locator('[data-template-status="body"] .settings-use-system').click();
    await receipt.locator('.settings-template-delivered-html').waitFor();
    assert.match(await receipt.locator('.settings-template-delivered-text').textContent(), /Example title by Example creator\nFormat: Video Game\nAutomatic hold requested: Yes\nPreferred pickup location: South Branch/);
    assert.match(await receipt.locator('.settings-template-delivered-text').textContent(), /\n\nAlex Reader$/);
    if (staffExpected.length) {
      const assignment = field('staff_title_assignment');
      assert.equal(await assignment.locator('input[type=text]').inputValue(), 'Library staff subject for {{recipientName}}');
      assert.equal(await assignment.locator('textarea').inputValue(),
        staffExpected.find(item => item.key === 'staff_title_assignment').body + '\nSystem body update after library pin');
      const local = 'Local catalog: https://local.test/?id=012345678X';
      const scenario = assignment.locator('.settings-template-scenario');
      const plain = assignment.locator('.settings-template-delivered-text');
      assert.ok((await plain.textContent()).includes('Title and author: https://example.com/search?'));
      await scenario.selectOption('missing');
      assert.doesNotMatch(await plain.textContent(), /Title and author:|Author \/ creator:|View record in LEAP/);
      assert.match(await assignment.locator('.settings-template-delivered-html').textContent(), /Local catalog/);
      assert.ok((await assignment.locator('.settings-template-delivered-text').textContent()).includes(local));
      assert.equal(await assignment.locator('.settings-template-delivered-html a').count(), 0);
    }
    const inherited = (await snapshot(library)).stored.templates.find(row => String(row.organizationId) === library && row.templateKey === 'suggestion_submitted');
    assert.deepEqual(inherited, overridden, 'A System edit must preserve the library override identity, version and sparse content.');
    await scan('library-desktop');
    await checkStaffItemPickers();
    await insertAssignmentStatus();
    await checkResearchPickers();
    await page.setViewportSize({ width: 390, height: 844 });
    await checkResearchPickers();
    await insertAssignmentStatus();
    const notice = field('staff_new_patron_request');
    const longTitle = 'X'.repeat(400);
    await notice.locator('textarea').fill('Hello {{recipientName}},\n\nTitle: {{title}} <' + longTitle +
      '> & details\\nAuthor / creator: {{author}}\n\nView request in ASAP: {{requestUrl}}');
    await notice.locator('.settings-template-scenario').selectOption('missing');
    const html = notice.locator('.settings-template-delivered-html');
    await html.waitFor();
    assert.equal(await html.locator('br').count(), 4);
    assert.equal(await html.locator('u').textContent(), 'View request in ASAP');
    assert.equal(await html.textContent(), 'Hello Casey Staff,Title: Example title <' + longTitle + '> & detailsView request in ASAP');
    assert.equal(await notice.locator('.settings-template-delivered-text').textContent(),
      'Hello Casey Staff,\n\nTitle: Example title <' + longTitle + '> & details\n\nView request in ASAP: https://trusted.example.org/staff/?request=9007199254740993&stage=suggestion&scope=' + library);
    await scan('library-mobile');
    assert.deepEqual(report.externalRequests, []);
    assert.deepEqual(report.pageErrors, []);
    assert.equal(report.saves, 6);
    assert.deepEqual(report.pickers.filter(({ menu, option }) =>
      menu.scroll > menu.client || option.scroll > option.client), [], 'Research examples must fit the open picker.');
  } finally {
    await fs.writeFile(path.join(artifacts, 'email-defaults-report.json'), JSON.stringify(report, null, 2));
    await context.close();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
