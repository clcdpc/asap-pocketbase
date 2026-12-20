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
    assert.equal(await field('staff_weekly_summary').locator('.settings-template-event').innerText(),
      'Sent weekly to staff who sign up. The summary covers one library or all libraries, depending on access.');
    const weekly = field('staff_weekly_summary');
    const preview = await weekly.locator('.settings-template-preview-body').textContent();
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
  async function checkHoldPreview(system) {
    const hold = field('hold_placed');
    const body = hold.locator('textarea');
    const draft = await body.inputValue();
    const render = hold.getByRole('button', { name: 'Preview email formats' });
    const html = hold.locator('.settings-template-delivered-html');
    const plain = hold.locator('.settings-template-delivered-text');
    const reminder = 'Please wait for your pickup notice before visiting the library.';
    const expectedBody = 'Hello Alex Reader,\n\nLibrary Two has confirmed your hold.\n\n' + reminder +
      '\n\nExample title\nFormat: Video Game\nLibrary card: ••••0000\nRequest #9007199254740993' +
      (system ? '' : '\n\nAlex Reader');
    await render.click();
    await plain.waitFor();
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
    assert.equal(await hold.locator('.settings-template-preview-body').textContent(), 'Confirmed at North Branch');
    await render.click();
    await plain.waitFor();
    assert.equal(await plain.textContent(), 'Confirmed at North Branch');
    assert.equal(await html.textContent(), 'Confirmed at North Branch');
    assert.equal(await html.locator('strong').count(), 0);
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
        await card.getByRole('button', { name: 'Preview email formats' }).click();
        const text = await card.locator('.settings-template-delivered-text').textContent();
        assert.equal(text.includes('We’ll try to place a hold'), pending);
        assert.equal(text.includes('without placing a hold'), !pending);
        assert.match(text, /ISBN\/UPC: 012345678X/);
        assert.doesNotMatch(text, /{{/);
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
    for (const key of ['staff_title_assignment', 'staff_new_patron_request']) {
      const card = field(key);
      const body = card.locator('textarea');
      const before = await body.inputValue();
      await body.evaluate(node => node.setSelectionRange(node.value.length, node.value.length));
      const trigger = card.locator('.template-placeholder-trigger').nth(1);
      const picker = card.locator('.template-placeholder-picker:popover-open');
      const option = picker.locator('[data-placeholder-key="researchLinks"]');
      const focused = node => node === document.activeElement;
      async function openResearch() {
        await trigger.press('Enter');
        const index = await picker.locator('button').evaluateAll(buttons =>
          buttons.findIndex(button => button.dataset.placeholderKey === 'researchLinks'));
        assert.ok(index >= 0);
        for (let i = 0; i < index; i++) await page.keyboard.press('Tab');
        assert.equal(await option.evaluate(focused), true);
      }
      await trigger.scrollIntoViewIfNeeded();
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
    for (const [index, selector] of ['input[type=text]', 'textarea'].entries()) {
      const input = card.locator(selector);
      const before = await input.inputValue();
      await input.evaluate(node => node.setSelectionRange(node.value.length, node.value.length));
      await card.locator('.template-placeholder-trigger').nth(index).press('Enter');
      const picker = card.locator('.template-placeholder-picker:popover-open');
      const steps = await picker.locator('button').evaluateAll(buttons =>
        buttons.findIndex(button => button.dataset.placeholderKey === 'assignmentStatus'));
      assert.ok(steps >= 0);
      for (let i = 0; i < steps; i++) await page.keyboard.press('Tab');
      assert.equal(await picker.locator('[data-placeholder-key="assignmentStatus"]').evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Enter');
      assert.equal(await input.inputValue(), before + '{{assignmentStatus}}');
      assert.equal(await input.evaluate(node => node === document.activeElement), true);
      await input.fill(before);
    }
  }
  try {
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
      const preview = await field(item.key).locator('.settings-template-preview-body').textContent();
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
      assert.match(await assignment.locator('.settings-template-preview-body').textContent(), /Casey Staff/);
      assert.match(await assignment.locator('.settings-template-preview-body').textContent(), /Example title/);
      assert.match(await assignment.locator('.settings-template-preview-body').textContent(), /request=9007199254740993/);
      assert.match(await assignment.locator('.settings-template-preview-note').textContent(), /No email is sent/);
      const body = assignment.locator('textarea');
      const insertion = assignment.locator('.template-placeholder-trigger').nth(1);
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
    await receipt.getByRole('button', { name: 'Preview email formats' }).click();
    await receipt.locator('.settings-template-delivered-text').waitFor();
    assert.equal(await receipt.locator('.settings-template-delivered-text').textContent(), 'Library receipt Example title for Alex Reader');
    await receipt.locator('[data-template-status="body"] .settings-use-system').click();
    await receipt.getByRole('button', { name: 'Preview email formats' }).click();
    await receipt.locator('.settings-template-delivered-html').waitFor();
    assert.match(await receipt.locator('.settings-template-delivered-text').textContent(), /Example title\nFormat: Video Game\nAutomatic hold requested: Yes\nPreferred pickup location: South Branch/);
    assert.match(await receipt.locator('.settings-template-delivered-text').textContent(), /\n\nAlex Reader$/);
    if (staffExpected.length) {
      const assignment = field('staff_title_assignment');
      assert.equal(await assignment.locator('input[type=text]').inputValue(), 'Library staff subject for {{recipientName}}');
      assert.equal(await assignment.locator('textarea').inputValue(),
        staffExpected.find(item => item.key === 'staff_title_assignment').body + '\nSystem body update after library pin');
      const local = 'Local catalog: https://local.test/?id=012345678X';
      assert.ok((await assignment.locator('.settings-template-preview-body').textContent()).includes(local));
      await assignment.getByRole('button', { name: 'Preview email formats' }).click();
      await assignment.locator('.settings-template-delivered-text').waitFor();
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
    await notice.getByRole('button', { name: 'Preview email formats' }).click();
    const html = notice.locator('.settings-template-delivered-html');
    await html.waitFor();
    assert.equal(await html.locator('br').count(), 4);
    assert.equal(await html.locator('u').textContent(), 'View request in ASAP');
    assert.equal(await html.textContent(), 'Hello Casey Staff,Title: Example title <' + longTitle + '> & detailsView request in ASAP');
    assert.equal(await notice.locator('.settings-template-delivered-text').textContent(),
      'Hello Casey Staff,\n\nTitle: Example title <' + longTitle + '> & details\n\nView request in ASAP: https://staff.example.org/staff/?request=9007199254740993&stage=suggestion&scope=2');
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
