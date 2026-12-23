'use strict';
const assert = require('node:assert/strict');
const { decideConfirmation } = require('./confirmation.cjs');
const { isEmailPreview } = require('../acceptance/helpers/staff-queue.cjs');

// Runs inside the production GET/editor/POST journey. Only the temporary long
// System references are saved; the tested Library edits must all be discarded.
exports.verifyInheritanceInteractions = async (page, args, report, ready, scan, saveSettings) => {
  const read = scope => page.evaluate(async scope => {
    const response = await fetch(`/api/asap/staff/settings?orgId=${encodeURIComponent(scope)}`);
    if (!response.ok) throw new Error(`Inheritance witness GET ${response.status}`);
    return response.json();
  }, scope);
  const post = async (values, orgId = 'system') => {
    const current = await read(orgId);
    const result = await page.evaluate(async ({ values, version, orgId }) => {
      const session = await (await fetch('/api/asap/staff/session')).json();
      const response = await fetch('/api/asap/staff/settings', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ASAP-Antiforgery': session.antiforgeryToken },
        body: JSON.stringify({ orgId, version, ...values }) });
      return { status: response.status, body: await response.text() };
    }, { values, version: current.version, orgId });
    assert.equal(result.status, 200, result.body);
  };
  const reload = async () => { await page.reload({ waitUntil: 'networkidle' }); await ready(args.scopeId); };
  const discard = async () => {
    await decideConfirmation(page, () => page.locator('#settings-discard').click(), dialog => dialog.accept());
    await page.waitForFunction(() => document.getElementById('settings-save-title').textContent === 'No unsaved changes' &&
      !document.getElementById('settings-form').inert);
  };
  const original = await read('system');
  const originalPrompt = original.stored.configuredSystem.patron.loginPrompt;
  const originalTemplate = original.stored.templates.find(row => row.organizationId === '1' && row.templateKey === 'suggestion_submitted');
  const longPrompt = 'System login reference. '.repeat(12);
  const longBody = 'System submission reference.\n'.repeat(12);
  const witness = report.inheritanceInteractionWitness = { comparisons: [], pointerEvents: [], libraryPosts: [] };
  const requests = request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/asap/staff/settings' &&
        request.postDataJSON()?.orgId === args.scopeId) witness.libraryPosts.push(request.postDataJSON());
  };
  page.on('request', requests);
  try {
    await post({ patron: { loginPrompt: longPrompt }, templates: [{ templateKey: 'suggestion_submitted', body: longBody }] });
    await reload();
    const accepted = await read(args.scopeId);
    await page.locator('#settings-nav-patron').click();
    assert.equal(await page.locator('#settings-discard').isHidden(), true);
    await page.locator('#patron-login-prompt').focus();
    assert.equal(await page.locator('#settings-discard').isHidden(), true, 'Focus alone creates no draft.');
    const scalar = page.locator('[data-setting-section="patron"][data-setting-key="loginPrompt"]');
    await page.locator('#patron-login-prompt').fill('Library prompt');
    const cases = [
      { name: 'Patron login prompt', field: scalar, input: page.locator('#patron-login-prompt'), system: longPrompt },
      { name: 'Submission confirmation Body', field: page.locator('[data-template-key="suggestion_submitted"] [data-template-status="body"]'),
        input: page.locator('#email-submit-body'), system: longBody }
    ];
    for (const item of cases) {
      if (item.name.startsWith('Submission')) {
        await page.locator('#settings-nav-templates').click();
        const card = page.locator('[data-template-key="suggestion_submitted"]');
        if (await card.locator('[data-template-toggle]').getAttribute('aria-expanded') !== 'true') await card.locator('[data-template-toggle]').click();
        await item.input.fill('Library body');
      }
      const comparison = item.field.locator('details.settings-system-comparison');
      await comparison.locator('summary').press('Enter');
      assert.equal(await comparison.evaluate(node => node.open), true);
      await item.input.focus(); await item.input.press('End'); await item.input.pressSequentially('x');
      witness.comparisons.push({ name: item.name, open: await comparison.evaluate(node => node.open),
        contentVisible: await comparison.locator('p').isVisible(), content: await comparison.locator('p').textContent(),
        expected: item.system, focused: await item.input.evaluate(node => document.activeElement === node),
        value: await item.input.inputValue(), status: await item.field.locator('.settings-inheritance-status').textContent() });
      await scan(`inheritance-${item.name.startsWith('Patron') ? 'scalar' : 'template'}-comparison`);
    }
    await discard();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#settings-nav-patron').click();
    const title = page.locator('#patron-page-title');
    const acceptedTitle = await title.inputValue();
    await title.fill('Other guarded Library draft');
    await page.locator('#settings-nav-workflow').click();
    const provider = accepted.effective.externalSearchProviders.find(item => item.key === `audit_provider_inherited_${args.formatCode}`);
    assert.ok(provider);
    assert.equal(accepted.stored.libraryOverride.providers.some(item => item.id === provider.id), false);
    const row = page.locator(`#external-search-provider-editor [data-provider-id="${provider.id}"]`);
    const label = row.locator('input[type="text"]');
    await label.fill('Temporary provider draft');
    const reset = row.locator('[data-provider-status="label"] .settings-use-system');
    await reset.focus(); await reset.press('Enter');
    assert.equal(await label.inputValue(), provider.label);
    assert.equal(await label.evaluate(node => document.activeElement === node), true, 'Keyboard reset restores the editable field focus.');
    assert.match(await row.locator('[data-provider-status="label"]').textContent(), /Using system value.*Unsaved/);
    await scan('inheritance-mobile-provider-reset');
    await page.evaluate(() => {
      window.inheritancePointerEvents = [];
      for (const type of ['pointerdown', 'focusin', 'pointerup', 'click']) {
        document.addEventListener(type, event => {
          const button = document.getElementById('settings-discard'), bounds = button.getBoundingClientRect();
          window.inheritancePointerEvents.push({ type, target: event.target.id || event.target.className,
            y: bounds.y, height: bounds.height, active: document.activeElement?.id });
        }, true);
      }
    });
    await page.locator('#settings-discard').click();
    const dialog = page.locator('#confirmation-dialog[open]');
    witness.firstDiscardConfirmed = await dialog.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false);
    witness.pointerEvents = await page.evaluate(() => window.inheritancePointerEvents);
    if (witness.firstDiscardConfirmed) {
      await dialog.locator('.form-actions button').first().click();
      assert.equal(await label.inputValue(), provider.label);
      assert.equal(await page.locator('#settings-save').isEnabled(), true);
      await page.locator('#settings-nav-patron').click();
      assert.equal(await title.inputValue(), 'Other guarded Library draft');
      await page.locator('#settings-nav-workflow').click();
      // Repeat the exact field-reset/focus transition before the accepting click.
      await label.fill('Second temporary provider draft');
      await row.locator('[data-provider-status="label"] .settings-use-system').press('Enter');
      assert.equal(await label.evaluate(node => document.activeElement === node), true);
      await discard();
      assert.equal(await label.inputValue(), provider.label);
      assert.equal(await row.locator('[data-provider-status]').count(), 0);
      assert.deepEqual(await row.locator('.settings-inheritance-status').allTextContents(), ['Using system value']);
      await page.locator('#settings-nav-patron').click();
      assert.equal(await title.inputValue(), acceptedTitle);
      assert.equal(await page.locator('#settings-discard').isHidden(), true);
      witness.cancelPreservedAndAcceptDiscardedBoth = true;
      await scan('inheritance-mobile-discard-accepted');
    }
    assert.deepEqual((await read(args.scopeId)).stored.libraryOverride, accepted.stored.libraryOverride,
      'Comparison editing and Discard leave the exact accepted SQL state unchanged.');
  } finally {
    page.off('request', requests);
    await post({ patron: { loginPrompt: originalPrompt }, templates: [{ templateKey: 'suggestion_submitted', body: originalTemplate.body }] });
    await page.setViewportSize({ width: 1280, height: 900 });
    await reload();
  }
  assert.deepEqual(witness.libraryPosts, [], 'No tested Library draft may send an unintended POST.');
  assert.equal(witness.firstDiscardConfirmed, true, JSON.stringify(witness.pointerEvents));
  assert.equal(witness.cancelPreservedAndAcceptDiscardedBoth, true);
  for (const item of witness.comparisons) {
    assert.equal(item.open, true, `${item.name}: typing keeps the expanded reference open.`);
    assert.equal(item.contentVisible, true); assert.equal(item.content, item.expected); assert.equal(item.focused, true);
    assert.match(item.status, /Library setting.*Unsaved/);
  }
  if (saveSettings) {
    const editor = { read, post, reload, discard };
    await verifyTimeoutResetFeedback(page, args.scopeId, saveSettings, editor);
    await verifyScalarResetEdits(page, args.scopeId, saveSettings, editor);
    await verifyCustomizationDiscovery(page, args, report, ready, scan, saveSettings, editor);
    await verifyDuplicateTemplateResets(page, args, report, saveSettings, editor);
    await verifyLogoReset(page, args, report, ready, saveSettings, editor);
  }
};

function resetChooser(page) {
  const trigger = page.locator('#settings-reset-trigger'), dialog = page.locator('#settings-reset-chooser');
  const choice = label => dialog.getByRole('button', { name: label, exact: true });
  const open = async () => {
    await trigger.press('Enter');
    await page.locator('#settings-reset-individual').press('Enter');
    await dialog.waitFor();
  };
  const choose = async label => {
    await open();
    await choice(label).press('Enter');
    assert.equal(await dialog.isHidden(), true);
  };
  return { trigger, dialog, choice, open, choose };
}

const active = locator => locator.evaluate(node => node === document.activeElement);

async function verifyTimeoutResetFeedback(page, scope, save, { read, post, reload }) {
  const workflow = { holdPickupTimeoutEnabled: true, holdPickupTimeoutDays: 9,
    pendingHoldTimeoutEnabled: true, pendingHoldTimeoutDays: 8 };
  await post({ workflow }, scope);
  await reload();
  await page.locator('#settings-nav-workflow').click();
  const before = await read(scope);
  const message = page.locator('#settings-message'), live = page.locator('#app-status');
  const days = page.locator('#hold-pickup-timeout-days');
  await page.locator('[data-setting-key="holdPickupTimeoutDays"] .settings-use-system').press('Enter');
  await resetChooser(page).open();
  await page.locator('[data-reset-choice="workflow.holdPickupTimeoutDays"]').press('Enter');
  assert.match(await message.textContent(), /using the System value is pending/);
  assert.match(await live.textContent(), /reset is already pending/);
  // Chromium exposes both incomplete numbers and valid empty drafts as value="".
  await days.press('ControlOrMeta+a');
  await days.press('-');
  assert.equal(await days.evaluate(input => input.validity.badInput), true);
  await page.locator('#hold-pickup-timeout-enabled').uncheck();
  assert.equal(await days.inputValue(), '9');
  assert.deepEqual([await message.textContent(), await live.textContent()], ['', '']);

  await page.locator('[data-setting-key="pendingHoldTimeoutDays"] .settings-use-system').press('Enter');
  const pending = await message.textContent();
  assert.match(pending, /using the System value is pending/);
  await page.locator('#pending-hold-timeout-days').fill('');
  await page.locator('#pending-hold-timeout-enabled').uncheck();
  assert.deepEqual([await message.textContent(), await live.textContent()], [pending, pending]);
  assert.deepEqual(await save(), { orgId: scope, version: before.version, patron: {}, email: {},
    workflow: { holdPickupTimeoutEnabled: false, pendingHoldTimeoutEnabled: false, pendingHoldTimeoutDays: null } });
  const saved = (await read(scope)).stored.libraryOverride.workflow;
  assert.equal(saved.holdPickupTimeoutDays, 9);
  assert.equal(saved.pendingHoldTimeoutDays, null);
  await reload();
  assert.equal(await days.inputValue(), '9');
  await post({ workflow: Object.fromEntries(Object.keys(workflow).map(key => [key, null])) }, scope);
}

async function verifyScalarResetEdits(page, scope, save, { read, post, reload }) {
  const title = page.locator('#patron-page-title');
  const barcode = page.locator('#patron-barcode-label');
  const message = page.locator('#settings-message'), live = page.locator('#app-status');
  const reset = key => page.locator(`[data-setting-key="${key}"] .settings-use-system`).press('Enter');
  const open = async () => { await reload(); await page.locator('#settings-nav-patron').click(); };
  await post({ patron: { pageTitle: 'Saved local title', barcodeLabel: 'Local barcode' } }, scope);
  await open();
  const before = await read(scope), system = before.systemValues.patron;
  assert.equal(await title.inputValue(), 'Saved local title');
  await reset('pageTitle');
  assert.equal(await title.inputValue(), system.pageTitle);
  assert.equal(await active(title), true);
  assert.match(await message.textContent(), /Page title: using the System value is pending/);
  assert.equal(await live.textContent(), await message.textContent());
  const pageTitle = 'Fresh library title';
  await title.fill(pageTitle);
  assert.match(await page.locator('[data-setting-key="pageTitle"] .settings-inheritance-status').textContent(), /Library setting.*Unsaved/);
  assert.deepEqual([await message.textContent(), await live.textContent()], ['', '']);
  await reset('barcodeLabel');
  await barcode.fill('Temporary');
  await barcode.fill(system.barcodeLabel);
  assert.deepEqual([await message.textContent(), await live.textContent()], ['', '']);
  assert.equal((await read(scope)).version, before.version);
  const patron = { pageTitle, barcodeLabel: system.barcodeLabel };
  assert.deepEqual(await save(), { orgId: scope, version: before.version, workflow: {}, patron, email: {} });
  const original = before.stored.configuredSystem.patron;
  const later = { pageTitle: 'Later System title', barcodeLabel: 'Later System barcode' };
  try {
    await post({ patron: later });
    await open();
    const saved = await read(scope);
    for (const [key, value] of Object.entries(patron)) assert.equal(saved.stored.libraryOverride.patron[key], value);
    assert.equal(await title.inputValue(), pageTitle);
    assert.equal(await barcode.inputValue(), patron.barcodeLabel);
    await reset('pageTitle');
    const pendingTitle = await message.textContent();
    await title.fill('  ');
    assert.deepEqual([await message.textContent(), await live.textContent()], [pendingTitle, pendingTitle]);
    await reset('barcodeLabel');
    const pendingBarcode = await message.textContent();
    await barcode.fill('\u0085');
    assert.deepEqual([await message.textContent(), await live.textContent()], [pendingBarcode, pendingBarcode]);
    assert.deepEqual(await save(), { orgId: scope, version: saved.version, workflow: {}, email: {},
      patron: { pageTitle: null, barcodeLabel: '\u0085' } });
    await open();
    assert.equal((await read(scope)).stored.libraryOverride.patron, null);
    assert.equal(await title.inputValue(), later.pageTitle);
    assert.equal(await barcode.inputValue(), later.barcodeLabel);
  } finally {
    await post({ patron: { pageTitle: original.pageTitle, barcodeLabel: original.barcodeLabel } });
  }
}

async function verifyCustomizationDiscovery(page, args, report, ready, scan, saveSettings, { read, post, reload, discard }) {
  const key = 'staff_purchase_reminder', scope = args.scopeId;
  const system = await read('system');
  const original = system.stored.configuredSystem.templates.find(row => row.templateKey === key);
  const template = values => ({ templateKey: key, ...values });
  const librarySubject = 'Library reminder for {{recipientName}}', libraryBody = 'Library reminder body for {{recipientName}}';
  const laterSubject = 'Updated system reminder for {{recipientName}}';
  const rawTemplate = data => data.stored.libraryOverride.templates.find(row => row.templateKey === key);
  const scoped = page.locator('#settings-scope'), option = scoped.locator(`option[value="${scope}"]`);
  const nav = name => page.locator(`#settings-nav-${name}`).click();
  const { trigger, dialog, choice, open, choose } = resetChooser(page);
  const card = page.locator(`[data-template-key="${key}"]`);
  const subject = card.locator('[data-template-field="subject"]'), body = card.locator('[data-template-field="body"]');
  const resetSubject = card.locator('[data-template-status="subject"] .settings-use-system');
  const patronGroup = page.locator('#patron-text-heading');
  const senderGroup = page.locator('#settings-smtp [data-settings-group="sender"]');
  const currentTitle = page.locator('#patron-page-title');
  const badge = '.settings-customized';
  const writes = [];
  const record = request => {
    if (isEmailPreview(request, args.baseOrigin)) return;
    if (!['GET', 'HEAD'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/api/asap/staff/settings')) {
      writes.push(request.postDataJSON());
    }
  };
  await post({
    patron: { pageTitle: system.systemValues.patron.pageTitle },
    workflow: { commonAuthorsEnabled: false, commonAuthorsList: [], autoPromote: false,
      outstandingTimeoutEnabled: false, outstandingTimeoutSendEmail: true },
    email: { fromName: 'Library sender' },
    templates: [template({ subject: librarySubject, body: libraryBody })]
  }, scope);
  page.on('request', record);
  try {
    await reload();
    const accepted = await read(scope);
    await scoped.selectOption('system'); await ready('system');
    await nav('start');
    const orderedNames = await scoped.locator('option').allTextContents();
    await nav('patron');
    assert.equal(await option.textContent(), `${accepted.organization.name} (Customized)`);
    assert.deepEqual((await scoped.locator('option').allTextContents()).map(name => name.replace(/ \(Customized\)$/, '')), orderedNames);
    assert.equal(await patronGroup.locator(badge).count(), 0);
    assert.equal(await trigger.isHidden(), true);
    await nav('staff');
    assert.doesNotMatch(await option.textContent(), /\(Customized\)/);
    assert.equal(await scoped.inputValue(), 'system');
    await scoped.selectOption(scope); await ready(scope);
    await nav('patron');
    assert.equal(await patronGroup.locator(badge).count(), 1);
    assert.match(await currentTitle.locator('..').locator('.settings-inheritance-status').textContent(), /Matches system/);
    await currentTitle.fill('Unrelated patron draft');
    await open();
    assert.match(await dialog.locator('h3').allTextContents().then(values => values.join(', ')), /Email \/ Postmark, Workflow, Patron experience, Email templates/);
    assert.equal(await choice('Purchase reminder → Subject').count(), 1);
    assert.equal(await choice('Purchase reminder → Message body').count(), 1);
    assert.equal(await choice('Common creators → Common creator list').count(), 1);
    assert.equal(await choice('Automatic purchase promotion → Enable automatic purchase promotion').count(), 1);
    assert.equal(await choice('Timeout rules → Send auto-rejection email').count(), 1);
    assert.equal(await dialog.getByRole('button', { name: /Owned format|Owned reset witness/ }).count(), 0);
    assert.equal(await active(dialog.getByRole('button', { name: 'Close', exact: true })), true);
    await page.setViewportSize({ width: 320, height: 800 });
    await scan('customization-chooser-mobile');
    await page.emulateMedia({ colorScheme: 'dark' });
    await scan('customization-chooser-mobile-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isHidden(), true);
    assert.equal(await active(trigger), true);

    await choose('Purchase reminder → Subject');
    assert.equal(await card.locator('[data-template-toggle]').getAttribute('aria-expanded'), 'true');
    assert.equal(await active(resetSubject), true);
    assert.equal(await resetSubject.evaluate(node => node.matches(':focus-visible')), true);
    await card.locator('.settings-template-delivered-html').waitFor();
    assert.equal(await active(resetSubject), true);
    assert.equal(await card.locator('.settings-template-preview-subject').textContent(), 'Library reminder for Casey Staff');
    assert.equal((await read(scope)).version, accepted.version);
    assert.deepEqual(writes, [], 'Opening and choosing a target are read-only.');
    await resetSubject.press('Enter');
    assert.equal(await subject.inputValue(), original.subject);
    assert.equal(await body.inputValue(), libraryBody);
    assert.match(await card.locator('.settings-template-title').textContent(), /Customized/);
    await choose('Purchase reminder → Subject (reset pending)');
    assert.equal(await active(card.locator('[data-template-status="subject"]')), true);
    assert.equal(await subject.inputValue(), original.subject);
    await nav('patron');
    assert.equal(await currentTitle.inputValue(), 'Unrelated patron draft');
    await discard();
    await page.setViewportSize({ width: 1280, height: 900 });
    await choose('Purchase reminder → Subject');
    assert.equal(await subject.inputValue(), librarySubject);

    await nav('workflow');
    const timeout = page.locator('#outstanding-timeout-email');
    const sendEmail = timeout.locator('#outstanding-timeout-send-email');
    assert.match(await timeout.locator('summary').innerText(), /Customized/);
    assert.equal(await sendEmail.isHidden(), true);
    await choose('Timeout rules → Send auto-rejection email');
    const resetEmail = timeout.locator('[data-setting-key="outstandingTimeoutSendEmail"] .settings-use-system');
    assert.equal(await active(resetEmail), true);
    assert.equal(await sendEmail.isDisabled(), true);
    assert.equal(await sendEmail.isChecked(), true);
    await resetEmail.press('Enter');
    assert.match(await timeout.locator('summary').innerText(), /Unsaved changes/);
    await choose('Timeout rules → Send auto-rejection email (reset pending)');
    assert.equal(await active(timeout.locator('[data-settings-reset-key="workflow.outstandingTimeoutSendEmail"]')), true);
    assert.deepEqual(writes, []);
    await discard();

    await choose('Common creators → Common creator list');
    const creatorReset = page.locator('#common-creators-inherit-field .settings-use-system');
    assert.equal(await active(creatorReset), true);
    assert.equal(await page.locator('#common-authors-enabled').isChecked(), false);
    assert.equal(await page.locator('#common-authors-label').evaluate(node => node.inert), true);
    assert.deepEqual(writes, []);
    await decideConfirmation(page, () => creatorReset.press('Enter'), confirmation => confirmation.accept());
    const pendingCreators = page.locator('#common-creators-inherit-field .settings-inheritance');
    assert.equal(await active(pendingCreators), true);
    assert.match(await pendingCreators.textContent(), /Using system value · Unsaved/);
    assert.equal(await page.locator('[data-settings-group="commonCreators"]').locator(badge).count(), 1);
    await discard();

    await choose('Purchase reminder → Subject');
    await resetSubject.press('Enter');
    const rejectSave = route => route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { code: 'settings_invalid', message: 'Settings test rejection.' } })
      : route.fallback();
    const settingsRoute = '**/api/asap/staff/settings';
    await page.route(settingsRoute, rejectSave);
    try {
      await page.locator('#settings-save').click();
      await page.locator('#settings-message').filter({ hasText: 'Settings test rejection.' }).waitFor();
      assert.equal(await card.locator('.settings-template-title').locator(badge).count(), 1);
      assert.equal(rawTemplate(await read(scope)).subject, librarySubject);
    } finally {
      await page.unroute(settingsRoute, rejectSave);
    }
    const payload = await saveSettings();
    assert.deepEqual(payload.templates.map(item => ({ key: item.templateKey, subject: item.subject, hasBody: Object.hasOwn(item, 'body') })),
      [{ key, subject: null, hasBody: false }]);
    await reload();
    const saved = await read(scope);
    assert.equal(rawTemplate(saved).subject, null);
    assert.equal(rawTemplate(saved).body, libraryBody);
    assert.deepEqual(saved.stored.libraryOverride.workflow, accepted.stored.libraryOverride.workflow);
    assert.deepEqual(saved.stored.libraryOverride.formats, accepted.stored.libraryOverride.formats);
    assert.deepEqual(saved.stored.libraryOverride.templates.filter(item => item.isCustom),
      accepted.stored.libraryOverride.templates.filter(item => item.isCustom));
    await nav('templates');
    assert.match(await option.textContent(), / \(Customized\)$/);
    assert.equal(await card.locator('.settings-template-title').locator(badge).count(), 1);
    await open();
    assert.equal(await choice('Purchase reminder → Subject').count(), 0);
    assert.equal(await choice('Purchase reminder → Message body').count(), 1);
    await page.keyboard.press('Escape');
    await post({ templates: [template({ subject: laterSubject })] });
    await reload();
    await choose('Purchase reminder → Message body');
    assert.equal(await subject.inputValue(), laterSubject);
    assert.equal(await body.inputValue(), libraryBody);

    await choose('Patron text → Page title');
    await page.locator('[data-setting-key="pageTitle"] .settings-use-system').press('Enter');
    assert.equal(await patronGroup.locator(badge).count(), 1);
    await choose('Sender identity → From name');
    await page.locator('#settings-smtp [data-setting-key="fromName"] .settings-use-system').press('Enter');
    assert.equal(await senderGroup.locator(badge).count(), 1);
    assert.match(await option.textContent(), / \(Customized\)$/);
    await saveSettings();
    assert.equal(await senderGroup.locator(badge).count(), 0);
    assert.doesNotMatch(await option.textContent(), /\(Customized\)/);
    await nav('patron');
    assert.equal(await patronGroup.locator(badge).count(), 0);
    assert.ok(await page.locator('.settings-collection-legend').locator(badge).count() > 0);
    assert.match(await option.textContent(), / \(Customized\)$/, 'Library-owned records retain the section indicator.');
    report.customizationDiscovery = true;
  } finally {
    page.off('request', record);
    await post({ templates: [template({ subject: original.subject })] });
    await post({ workflow: { commonAuthorsEnabled: null, commonAuthorsList: null, autoPromote: null,
      outstandingTimeoutEnabled: null, outstandingTimeoutSendEmail: null },
      templates: [template({ reset: true })] }, scope);
    if (report.customizationDiscovery) await reload();
  }
}

async function verifyDuplicateTemplateResets(page, args, report, saveSettings, { read }) {
  const keys = ['a', 'b'].map(suffix => `rejection:audit_duplicate_${suffix}_${args.formatCode}`);
  const cards = keys.map(key => page.locator(`[data-template-key="${key}"]`));
  const subjects = ['Library duplicate A', 'Library duplicate B'];
  const subjectChoice = subject => `Duplicate rejection (${subject}) → Subject`;
  const { dialog, choice, open, choose } = resetChooser(page);
  const choices = () => dialog.locator('[data-reset-choice]').allTextContents();
  const before = await read(args.scopeId);
  await open();
  const savedChoices = await choices();
  for (const subject of subjects) {
    assert.equal(await choice(subjectChoice(subject)).count(), 1);
    assert.equal(await choice(`Duplicate rejection (${subject}) → Entire template`).count(), 1);
  }
  await page.keyboard.press('Escape');
  for (const [index, card] of cards.entries()) {
    await choose(subjectChoice(subjects[index]));
    const toggle = card.locator('[data-template-toggle]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.ok((await toggle.textContent()).includes(`Duplicate rejection (${subjects[index]})`));
    const reset = card.locator('[data-template-status="subject"] .settings-use-system');
    assert.equal(await active(reset), true);
    assert.equal(await reset.evaluate(node => node.matches(':focus-visible')), true);
  }
  const first = cards[0], subject = first.locator('.template-subject');
  const subjectStatus = first.locator('[data-template-status="subject"]');
  await subject.fill(subjects[1]);
  assert.equal(await active(subject), true);
  assert.equal(await subjectStatus.locator('.settings-inheritance-status').textContent(), 'Library setting · Unsaved');
  for (const card of cards) {
    const id = await card.getAttribute('data-template-source-id');
    assert.match(id, /^\d+$/);
    const name = `Duplicate rejection (Template ${id}) · Customized`;
    assert.equal(await card.getByRole('button', { name, exact: true }).getAttribute('aria-expanded'), 'true');
    assert.equal(await card.locator('.settings-template-subject-excerpt').innerText(), `Subject: ${subjects[1]}`);
  }
  assert.equal((await read(args.scopeId)).version, before.version);

  await open();
  assert.deepEqual(await choices(), savedChoices, 'The reset chooser still uses saved template summaries.');
  await page.keyboard.press('Escape');
  const firstChoice = subjectChoice(subjects[0]);
  await choose(firstChoice);
  await subjectStatus.locator('.settings-use-system').press('Enter');
  const inheritedSubject = 'System duplicate A';
  assert.equal(await subject.inputValue(), inheritedSubject);
  assert.equal(await active(subject), true);
  assert.equal(await subjectStatus.locator('.settings-inheritance-status').textContent(), 'Using system value · Unsaved');
  for (const [index, currentSubject] of [inheritedSubject, subjects[1]].entries()) {
    const name = `Duplicate rejection (${currentSubject}) · Customized`;
    assert.equal(await cards[index].getByRole('button', { name, exact: true }).getAttribute('aria-expanded'), 'true');
    assert.equal(await cards[index].locator('.settings-template-subject-excerpt').innerText(), `Subject: ${currentSubject}`);
  }
  await open();
  assert.deepEqual(await choices(), savedChoices.map(label => label === firstChoice ? `${label} (reset pending)` : label));
  await page.keyboard.press('Escape');
  const payload = await saveSettings();
  assert.deepEqual(payload.templates.map(item => [item.templateKey, item.subject]), [[keys[0], null]]);
  const after = (await read(args.scopeId)).stored.libraryOverride.templates;
  assert.equal(after.find(item => item.templateKey === keys[0]).subject, null);
  assert.equal(after.find(item => item.templateKey === keys[1]).subject, subjects[1]);
  report.duplicateTemplateResets = true;
}

async function verifyLogoReset(page, args, report, ready, saveSettings, { read, post, reload, discard }) {
  const scope = args.scopeId, label = 'Branding → Logo image';
  const image = { logoData: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', contentType: 'image/gif' };
  const { choice, open, choose } = resetChooser(page);
  const preview = page.locator('#branding-preview'), previewSource = page.locator('#branding-preview-source');
  const status = page.locator('#branding-status'), clear = page.locator('#clear-branding-logo');
  const badge = page.locator('[data-settings-group="branding"] .settings-customized');
  const logo = page.locator('#branding-logo'), title = page.locator('#patron-page-title');
  const libraryBranding = () => read(scope).then(data => data.stored.libraryOverride.branding);
  const waitForImage = async (organizationId, label) => {
    await preview.waitFor({ state: 'visible' });
    assert.equal(await preview.evaluate(node => node.complete && node.naturalWidth > 0 &&
      new URL(node.src).searchParams.get('libraryOrgId')), organizationId);
    assert.match(await previewSource.textContent(), label);
  };
  const stage = async () => {
    await choose(label);
    assert.equal(await active(clear), true);
    await clear.press('Enter');
    assert.match(await status.textContent(), /Logo reset pending/);
    assert.equal(await page.locator('#settings-save').isEnabled(), true);
    assert.equal(await page.locator('#settings-discard').isVisible(), true);
    assert.equal(await badge.count(), 1);
  };
  const writes = [];
  const record = request => {
    const path = new URL(request.url()).pathname;
    if (!isEmailPreview(request, args.baseOrigin) && request.method() === 'POST' && path.startsWith('/api/asap/staff/settings')) writes.push(path);
  };
  assert.equal((await read('system')).stored.configuredSystem.branding.hasLogo, false,
    'This fixture starts without a system image.');
  try {
    await post({ branding: { ...image, fileName: `system-reset-${args.formatCode}.gif` } });
    await post({ branding: { ...image, fileName: 'library-reset.gif', altText: 'Library reset alt text' } }, scope);
    await reload();
    const acceptedVersion = (await read(scope)).version;
    page.on('request', record);
    await choose(label);
    assert.equal(await active(clear), true);
    await waitForImage(scope, /Saved library logo/);
    assert.equal(await page.locator('#settings-save').isDisabled(), true);
    await logo.setInputFiles({ name: 'other-draft.gif', mimeType: image.contentType, buffer: Buffer.from(image.logoData, 'base64') });
    await stage();
    assert.equal(await logo.evaluate(node => node.files.length), 0, 'A reset and an upload cannot own the same draft.');
    await waitForImage('1', /Inherited system logo/);
    assert.equal(await preview.getAttribute('alt'), 'Library reset alt text');
    await choose(`${label} (reset pending)`);
    assert.equal(await active(status), true);
    assert.deepEqual(writes, []);
    await discard();
    await waitForImage(scope, /Saved library logo/);
    assert.equal(await status.textContent(), '');
    assert.equal((await read(scope)).version, acceptedVersion);
    assert.deepEqual(writes, []);

    await title.fill('Unrelated title saved with logo reset');
    await stage();
    const settingsRoute = '**/api/asap/staff/settings';
    const rejectSave = route => route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { code: 'settings_invalid', message: 'Logo reset test rejection.' } })
      : route.fallback();
    await page.route(settingsRoute, rejectSave);
    try {
      await page.locator('#settings-save').click();
      await page.locator('#settings-message').filter({ hasText: 'Logo reset test rejection.' }).waitFor();
      await choose(`${label} (reset pending)`);
      assert.equal(await active(status), true);
      await waitForImage('1', /Inherited system logo/);
      assert.equal(await badge.count(), 1);
      assert.equal((await read(scope)).version, acceptedVersion);
      assert.equal((await libraryBranding()).hasLogo, true);
      assert.equal(await title.inputValue(), 'Unrelated title saved with logo reset');
    } finally {
      await page.unroute(settingsRoute, rejectSave);
    }
    const saved = await saveSettings();
    assert.deepEqual(saved.branding, { clearLogo: true });
    assert.equal(saved.patron.pageTitle, 'Unrelated title saved with logo reset');
    assert.deepEqual(writes, ['/api/asap/staff/settings', '/api/asap/staff/settings']);
    await waitForImage(scope, /Inherited system logo/);
    assert.equal((await libraryBranding()).altText, 'Library reset alt text');
    assert.equal((await libraryBranding()).hasLogo, false);
    await open();
    assert.equal(await choice(label).count(), 0);
    await page.keyboard.press('Escape');

    await post({ branding: { clearLogo: true } });
    await post({ branding: { ...image, fileName: 'library-reset.gif' } }, scope);
    await reload();
    await stage();
    assert.equal(await preview.isHidden(), true);
    assert.equal(await preview.getAttribute('src'), null);
    assert.match(await previewSource.textContent(), /No logo configured/);
    const scopeControl = page.locator('#settings-scope');
    const postedBeforeSwitch = writes.length;
    await decideConfirmation(page, () => scopeControl.selectOption('system'), dialog => dialog.accept());
    await ready('system');
    assert.equal(await status.textContent(), '');
    assert.equal(await page.locator('#settings-save').isDisabled(), true);
    await scopeControl.selectOption(scope); await ready(scope);
    await waitForImage(scope, /Saved library logo/);
    assert.equal(writes.length, postedBeforeSwitch);
    await stage();
    assert.deepEqual((await saveSettings()).branding, { clearLogo: true });
    assert.equal((await libraryBranding()).hasLogo, false);
    assert.equal((await libraryBranding()).altText, 'Library reset alt text');
    assert.equal(await preview.isHidden(), true);
    report.logoReset = true;
  } finally {
    page.off('request', record);
    if ((await read('system')).stored.configuredSystem.branding.hasLogo) await post({ branding: { clearLogo: true } });
  }
}
