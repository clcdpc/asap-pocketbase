'use strict';
const assert = require('node:assert/strict');
const { decideConfirmation } = require('./confirmation.cjs');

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
      assert.match(await row.locator('[data-provider-status="label"]').textContent(), /^Using system value$/);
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
    await verifyCustomizationDiscovery(page, args, report, ready, scan, saveSettings, { read, post, reload, discard });
  }
};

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
  const trigger = page.locator('#settings-reset-individual'), dialog = page.locator('#settings-reset-chooser');
  const choice = label => dialog.getByRole('button', { name: label, exact: true });
  const card = page.locator(`[data-template-key="${key}"]`);
  const subject = card.locator('[data-template-field="subject"]'), body = card.locator('[data-template-field="body"]');
  const resetSubject = card.locator('[data-template-status="subject"] .settings-use-system');
  const patronGroup = page.locator('[data-settings-group="patronText"]');
  const senderGroup = page.locator('#settings-smtp [data-settings-group="sender"]');
  const currentTitle = page.locator('#patron-page-title');
  const badge = '.settings-customized';
  const open = async () => {
    await trigger.press('Enter');
    await dialog.waitFor();
  };
  const choose = async label => {
    await open();
    await choice(label).press('Enter');
    assert.equal(await dialog.isHidden(), true);
  };
  const active = locator => locator.evaluate(node => node === document.activeElement);
  const writes = [];
  const record = request => {
    if (!['GET', 'HEAD'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/api/asap/staff/settings')) {
      writes.push(request.postDataJSON());
    }
  };
  await post({
    patron: { pageTitle: system.systemValues.patron.pageTitle },
    workflow: { commonAuthorsEnabled: false, commonAuthorsList: [], autoPromote: false },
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
    assert.equal(await choice('Suggestion and eligibility → Automatically promote approved purchases when an eligible catalog match is found').count(), 1);
    assert.equal(await dialog.getByRole('button', { name: /Owned format|Owned reset witness/ }).count(), 0);
    assert.equal(await active(dialog.getByRole('button', { name: 'Close' })), true);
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
      ? route.fulfill({ status: 400, json: { code: 'validation_error', message: 'Settings test rejection.' } })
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
    assert.equal(await page.locator('[data-settings-group="publicationAndFormats"]').locator(badge).count(), 1);
    assert.match(await option.textContent(), / \(Customized\)$/, 'Library-owned records retain the section indicator.');
    report.customizationDiscovery = true;
  } finally {
    page.off('request', record);
    await post({ templates: [template({ subject: original.subject })] });
    await post({ workflow: { commonAuthorsEnabled: null, commonAuthorsList: null, autoPromote: null },
      templates: [template({ reset: true })] }, scope);
    if (report.customizationDiscovery) await reload();
  }
}
