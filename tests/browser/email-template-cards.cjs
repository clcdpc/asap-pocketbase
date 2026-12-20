'use strict';
const assert = require('node:assert/strict');
const { isReadRequest } = require('../acceptance/helpers/staff-queue.cjs');
const { decideConfirmation } = require('./confirmation.cjs');
const patronPlaceholders = require('./patron-email-placeholders.cjs');

async function geometry(card, stacked) {
  const result = await card.evaluate(node => {
    const rect = element => {
      const value = element.getBoundingClientRect();
      return { left: value.left, right: value.right, top: value.top, bottom: value.bottom, width: value.width };
    };
    const editor = node.querySelector('.settings-template-fields');
    const preview = node.querySelector('.settings-template-preview');
    const admin = node.querySelector('.settings-template-admin');
    return { card: rect(node), editor: rect(editor), preview: rect(preview), admin: rect(admin), viewport: innerWidth,
      devicePixelRatio, columns: getComputedStyle(node.querySelector('.settings-template-layout')).gridTemplateColumns,
      controls: [...editor.querySelectorAll('input, textarea, .template-placeholder-trigger')].map(rect),
      adminControls: [...admin.querySelectorAll('input, button')].map(rect) };
  });
  const diagnostic = JSON.stringify(result);
  for (const control of result.controls) {
    assert.ok(control.width > 0 && control.left >= result.editor.left - 1 && control.right <= result.editor.right + 1,
      `Each editor control fits its own column: ${JSON.stringify(result)}`);
    assert.ok(control.left >= 0 && control.right <= result.viewport + 1, `No child control is clipped by the viewport: ${diagnostic}`);
  }
  for (const control of result.adminControls) {
    assert.ok(control.width > 0 && control.left >= result.admin.left - 1 && control.right <= result.admin.right + 1 &&
      control.left >= 0 && control.right <= result.viewport + 1, `Administrative controls fit the card and viewport: ${diagnostic}`);
  }
  assert.ok(result.preview.left >= result.card.left && result.preview.right <= result.card.right + 1, diagnostic);
  if (stacked) assert.ok(result.preview.top >= result.editor.bottom, `Narrow layouts put the preview below its editor: ${diagnostic}`);
  else {
    assert.ok(result.preview.left >= result.editor.right, `Desktop preview sits beside the editor: ${diagnostic}`);
    const share = result.editor.width / (result.editor.width + result.preview.width);
    assert.ok(share >= .60 && share <= .65, `The desktop editor uses 60–65% of the two columns (${share}): ${diagnostic}`);
  }
  return result;
}

async function verifyTemplateSummary(page, card, name, { expanded = false, subjectText } = {}) {
  const toggle = card.locator('[data-template-toggle]');
  const subject = card.locator('.settings-template-subject-excerpt');
  assert.equal(await toggle.getAttribute('aria-expanded'), String(expanded));
  assert.equal(await card.locator('.settings-template-title').innerText(), name);
  assert.equal(await subject.isVisible(), true);
  assert.equal(await toggle.getAttribute('aria-describedby'), await subject.getAttribute('id'));
  const description = await subject.innerText();
  if (subjectText !== undefined) assert.equal(description, `Subject: ${subjectText}`);
  const id = await toggle.getAttribute('aria-controls');
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: `button[aria-controls="${id}"]` });
    const { nodes: [button] } = await session.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    assert.equal(button.role.value, 'button');
    assert.equal(button.name.value, name);
    assert.equal(button.description?.value, description);
  } finally {
    await session.detach();
  }
  await verifyUniqueSubjectIds(page);
  return subject.getAttribute('id');
}

async function verifyUniqueSubjectIds(page) {
  const ids = await page.locator('.settings-template-subject-excerpt').evaluateAll(subjects =>
    subjects.map(subject => [subject.id, [...document.querySelectorAll('[id]')].filter(node => node.id === subject.id).length]));
  for (const [id, count] of ids) {
    assert.ok(id, 'Each template subject has an ID.');
    assert.equal(count, 1, `Unique template subject ID ${id}`);
  }
}

async function verifyDistinctTemplateSummaries(page) {
  const selector = '#settings-template-editor [data-template-toggle]';
  const visible = await page.locator(selector).evaluateAll(toggles => toggles.map(toggle => ({
    name: toggle.querySelector('.settings-template-title').innerText,
    description: toggle.querySelector('.settings-template-subject-excerpt').innerText
  })));
  assert.ok(visible.length > 1);
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument');
    const { nodeIds } = await session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
    const names = [];
    for (const [index, nodeId] of nodeIds.entries()) {
      const { nodes: [button] } = await session.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
      assert.equal(button.role.value, 'button');
      assert.equal(button.name.value, visible[index].name);
      assert.equal(button.description?.value, visible[index].description);
      names.push(button.name.value.toLowerCase().replace(/\s+/g, ' '));
    }
    assert.equal(names.length, visible.length);
    assert.equal(new Set(names).size, names.length, JSON.stringify(names));
  } finally {
    await session.detach();
  }
}

async function verifyEmailTemplateCards({ page, scan, report, origin }) {
  const settleLayout = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.locator('#settings-nav-templates').click();
  const cards = page.locator('.settings-template-card');
  const count = await cards.count();
  const version = await page.locator('#settings-version').inputValue();
  assert.ok(version);
  assert.ok(count >= 5);
  assert.equal(await cards.locator('[data-template-toggle][aria-expanded="false"]').count(), count);
  const mutations = [];
  const previews = [];
  const trackMutation = request => {
    if (!isReadRequest(request, origin)) mutations.push(request.url());
    if (request.method() === 'POST' && request.url() === origin + '/api/asap/staff/settings/email-preview') {
      previews.push(request.postDataJSON());
    }
  };
  page.on('request', trackMutation);
  const receipt = { contexts: [], pickerFields: [], nativeHistory: false, collapsedValidation: false, stableRows: false };
  const verifyOptions = async (popup, keys) => {
    assert.equal(await popup.locator('details, summary, dl').count(), 0);
    assert.doesNotMatch(await popup.textContent(), /What (each placeholder|this) means/);
    const options = await popup.locator('[data-placeholder-key]').evaluateAll(buttons => buttons.map(button => {
      const description = document.getElementById(button.getAttribute('aria-describedby'));
      return { key: button.dataset.placeholderKey, name: button.querySelector('span')?.textContent,
        token: button.querySelector('code')?.textContent, label: button.getAttribute('aria-label'),
        description: description?.textContent, associated: description === button.querySelector('small'),
        visible: Boolean(description?.getBoundingClientRect().height) };
    }));
    assert.deepEqual(options.map(option => option.key), keys);
    for (const option of options) {
      assert.ok(option.name);
      assert.equal(option.token, `{{${option.key}}}`);
      assert.equal(option.label, `Insert ${option.name} — ${option.token}`);
      assert.ok(option.description?.includes(' Example: '));
      assert.equal(option.associated && option.visible, true);
    }
  };
  const verifyFieldPicker = async (control, keys, name) => {
    const original = await control.inputValue();
    await control.fill('Prefix selected suffix');
    await control.evaluate(node => node.setSelectionRange(7, 15));
    const trigger = control.locator('xpath=..').locator('.template-placeholder-trigger');
    const popup = page.locator(`#${await trigger.getAttribute('aria-controls')}`);
    await page.emulateMedia({ forcedColors: 'active' });
    await trigger.scrollIntoViewIfNeeded(); await settleLayout(); await trigger.focus(); await trigger.press('Space');
    await verifyOptions(popup, keys);
    assert.equal(await popup.locator('button').first().evaluate(node => node === document.activeElement), true);
    for (let index = 1; index < keys.length; index++) await page.keyboard.press('Tab');
    assert.equal(await popup.locator('button').last().evaluate(node => node === document.activeElement), true);
    for (let index = 1; index < keys.length; index++) await page.keyboard.press('Shift+Tab');
    assert.equal(await popup.locator('button').first().evaluate(node => node === document.activeElement), true);
    const focus = await popup.locator('button').first().evaluate(node => ({
      forced: matchMedia('(forced-colors: active)').matches, visible: node.matches(':focus-visible'),
      style: getComputedStyle(node).outlineStyle, width: parseFloat(getComputedStyle(node).outlineWidth)
    }));
    assert.equal(focus.forced && focus.visible, true);
    assert.ok(focus.style !== 'none' && focus.width > 0, JSON.stringify(focus));
    await scan(name);
    assert.equal(await popup.evaluate(node => node.matches(':popover-open')), true);
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    await trigger.press('Enter');
    for (let index = 0; index < keys.indexOf('title'); index++) await page.keyboard.press('Tab');
    assert.equal(await popup.locator('[data-placeholder-key="title"]').evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Space');
    assert.equal(await control.inputValue(), 'Prefix {{title}} suffix');
    assert.equal(await control.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Control+Z');
    assert.equal(await control.inputValue(), 'Prefix selected suffix');
    assert.deepEqual(await control.evaluate(node => [node.selectionStart, node.selectionEnd]), [7, 15]);
    await page.keyboard.press('Control+Shift+Z');
    assert.equal(await control.inputValue(), 'Prefix {{title}} suffix');
    await control.fill(original);
    await page.emulateMedia({ forcedColors: 'none' });
    receipt.pickerFields.push(name);
  };
  try {
    const card = page.locator('[data-template-key="suggestion_submitted"]');
    const toggle = card.locator('[data-template-toggle]');
    assert.match(await toggle.innerText(), /Subject:/);
    assert.doesNotMatch(await toggle.innerText(), /Body:/);
    const library = await page.locator('#settings-scope').inputValue() !== 'system';
    const builtinName = `Submission confirmation · ${library ? 'Inherited template' : 'System template'}`;
    await verifyTemplateSummary(page, card, builtinName);
    assert.equal(await card.locator('.settings-template-preview').isHidden(), true);
    await toggle.focus(); await toggle.press('Enter');
    const secondToggle = page.locator('[data-template-key="purchase_approved"] [data-template-toggle]');
    await secondToggle.press('Space');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await secondToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('#settings-save').isDisabled(), true, 'Opening multiple cards is presentation only.');
    assert.deepEqual(mutations, []);
    const subject = page.locator('#email-submit-subject');
    const body = page.locator('#email-submit-body');
    const trigger = card.getByRole('button', { name: 'Insert placeholder into Submission confirmation Subject', exact: true });
    assert.equal(await trigger.isDisabled(), false);
    assert.equal(await body.isDisabled(), false);
    const source = 'Prefix selected suffix';
    const inserted = 'Prefix {{title}} suffix';
    await subject.fill(source);
    await body.fill('<img src=x onerror=alert(1)>\nHello {{name}}: {{title}} {{unknown}}');
    assert.match(await card.locator('.settings-template-preview-diagnostics').textContent(), /Body: .*{{unknown}}/);
    assert.equal(await card.locator('.settings-template-delivered-text').textContent(),
      '<img src=x onerror=alert(1)>\nHello Alex Reader: Example title {{unknown}}');
    assert.equal(await card.locator('.settings-template-preview img').count(), 0);
    await subject.evaluate(node => {
      node.setSelectionRange(7, 15);
      window.__emailTemplateInputTypes = [];
      node.addEventListener('input', event => window.__emailTemplateInputTypes.push(event.inputType));
    });
    await trigger.focus(); await trigger.press('Enter');
    const popup = page.locator('#email-submit-subject-placeholders');
    const keys = patronPlaceholders.suggestion_submitted;
    await verifyOptions(popup, keys);
    assert.equal(await popup.locator('button').first().evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await popup.locator('[data-placeholder-key="title"]').evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await popup.locator('button').first().evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
    assert.equal(await subject.inputValue(), inserted);
    assert.equal(await subject.evaluate(node => node === document.activeElement), true);
    const adjacent = ' extra';
    const prefix = 'Prefix {{title}}';
    const suffix = ' suffix';
    const readAdjacent = async () => {
      const value = await subject.inputValue();
      assert.ok(value.startsWith(prefix) && value.endsWith(suffix), `Native history preserves the token and adjacent source: ${value}`);
      const remaining = value.slice(prefix.length, value.length - suffix.length);
      assert.ok(adjacent.startsWith(remaining), `Native history preserves an adjacent typing prefix: ${value}`);
      return remaining;
    };
    await page.keyboard.type(adjacent);
    let remaining = await readAdjacent();
    for (let step = 0; remaining.length; step++) {
      assert.ok(step < adjacent.length);
      await page.keyboard.press('Control+Z');
      const next = await readAdjacent();
      assert.ok(next.length < remaining.length); remaining = next;
    }
    await page.keyboard.press('Control+Z');
    assert.equal(await subject.inputValue(), source);
    assert.deepEqual(await subject.evaluate(node => [node.selectionStart, node.selectionEnd]), [7, 15]);
    await page.keyboard.press('Control+Shift+Z');
    assert.equal(await subject.inputValue(), inserted);
    remaining = await readAdjacent();
    for (let step = 0; remaining.length < adjacent.length; step++) {
      assert.ok(step < adjacent.length);
      await page.keyboard.press('Control+Shift+Z');
      const next = await readAdjacent();
      assert.ok(next.length > remaining.length); remaining = next;
    }
    assert.equal(await subject.inputValue(), `${prefix}${adjacent}${suffix}`);
    assert.deepEqual(await subject.evaluate(() => ['historyUndo', 'historyRedo'].map(type => window.__emailTemplateInputTypes.includes(type))), [true, true]);
    receipt.nativeHistory = true;
    receipt.pickerFields.push('email-template-subject');
    await verifyFieldPicker(body, keys, 'email-template-body-forced-colors');
    await toggle.click();
    assert.equal(await subject.isVisible(), false);
    assert.match(await card.locator('.settings-template-subject-excerpt').textContent(), /{{title}} extra/);
    await verifyTemplateSummary(page, card, builtinName);
    await toggle.click();
    assert.equal(await subject.inputValue(), `${prefix}${adjacent}${suffix}`);
    await trigger.scrollIntoViewIfNeeded(); await settleLayout(); await trigger.focus(); await trigger.press('Enter');
    const scrollBeforeDismissal = await page.locator('#settings-scroll').evaluate(pane => {
      const owner = getComputedStyle(pane).overflowY === 'auto' ? pane : document.scrollingElement;
      const before = owner.scrollTop;
      owner.scrollTop += before > 0 ? -Math.min(60, before) : 60;
      return before;
    });
    await page.waitForFunction(before => {
      const pane = document.getElementById('settings-scroll');
      const owner = getComputedStyle(pane).overflowY === 'auto' ? pane : document.scrollingElement;
      return owner.scrollTop !== before && document.getElementById('email-submit-subject-placeholders')?.matches(':popover-open') === false;
    }, scrollBeforeDismissal);
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true,
      'Real page scrolling dismisses the picker and restores its trigger focus.');
    assert.equal(await subject.inputValue(), `${prefix}${adjacent}${suffix}`);
    for (const [name, width, height, forced] of [
      ['email-template-desktop', 1280, 900, false], ['email-template-mobile', 390, 844, false],
      ['email-template-forced-colors', 1280, 900, true]
    ]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ forcedColors: forced ? 'active' : 'none' });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      let layout;
      try { layout = await geometry(card, width === 390); }
      catch (error) { await scan(`${name}-geometry-failure`, true); throw error; }
      await trigger.scrollIntoViewIfNeeded(); await settleLayout(); await trigger.focus(); await trigger.press('Enter');
      assert.equal(await popup.evaluate(node => node.matches(':popover-open')), true);
      const bounds = await popup.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height);
      await scan(name);
      assert.equal(await popup.evaluate(node => node.matches(':popover-open')), true, 'The viewport capture contains the open picker.');
      receipt.contexts.push({ name, layout, popup: bounds });
      await page.keyboard.press('Escape');
      assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    }
    await page.emulateMedia({ forcedColors: 'none' });
    if (library) {
      const staff = page.locator('[data-template-key="staff_title_assignment"]');
      const staffBody = staff.locator('[data-template-field="body"]');
      const correction = staff.locator('.settings-template-error');
      const inheritance = staff.locator('[data-template-status="body"]');
      await staff.locator('[data-template-toggle]').press('Enter');
      const inherited = await staffBody.inputValue();
      assert.match(inherited, /{{recipientName}}/);
      await staffBody.fill('Unsupported {{name}}');
      await page.locator('#settings-save').click();
      assert.match(await correction.innerText(), /unsupported placeholder {{name}}/);
      assert.equal(await staffBody.getAttribute('aria-invalid'), 'true');
      assert.equal(await staffBody.getAttribute('aria-describedby'), await correction.getAttribute('id'));
      assert.equal(await page.locator('#settings-message').textContent(), await correction.textContent());
      assert.equal(await page.locator('#app-status').textContent(), await correction.textContent());
      await inheritance.locator('.settings-use-system').press('Enter');
      assert.equal(await staffBody.inputValue(), inherited);
      assert.equal(await staffBody.evaluate(node => node === document.activeElement), true);
      assert.equal(await staffBody.getAttribute('aria-invalid'), null);
      assert.equal(await staffBody.getAttribute('aria-describedby'), null);
      assert.equal(await correction.textContent(), '');
      assert.equal(await staff.locator('.settings-template-preview-diagnostics').textContent(), '');
      await staff.locator('.settings-template-delivered-html').waitFor();
      assert.match(await inheritance.innerText(), /Using system value.*Unsaved/);
      assert.match(await page.locator('#settings-message').textContent(), /pending.*Save settings/);
      assert.equal(await page.locator('#app-status').textContent(), await page.locator('#settings-message').textContent());
      assert.equal(await page.locator('#settings-save-title').innerText(), 'Unsaved changes');
      assert.deepEqual(mutations, []);

      await card.locator('[data-template-status="subject"] .settings-use-system').click();
      assert.equal(await subject.isDisabled(), false); assert.equal(await trigger.isDisabled(), false);
      assert.doesNotMatch(await card.locator('.settings-template-preview-subject').textContent(), / extra/);
      await subject.fill(`${prefix}${adjacent}${suffix}`);
      assert.equal(await subject.inputValue(), `${prefix}${adjacent}${suffix}`);
    }
    await page.locator('#add-email-template').click();
    const added = page.locator('#email-templates-editor [data-template-id=""]').last();
    assert.equal(await added.locator('[data-template-toggle]').getAttribute('aria-expanded'), 'true');
    assert.equal(await added.locator('.template-display-name').evaluate(node => node === document.activeElement), true);
    await added.locator('.template-body').fill('Body with {{title}}');
    await added.locator('[data-template-toggle]').click();
    const addedSubjectId = await verifyTemplateSummary(page, added, `New rejection template · ${library ? 'Library template' : 'System template'}`);
    await page.locator('#settings-nav-workflow').click();
    await page.locator('#settings-save').click();
    assert.equal(await page.locator('#settings-templates').isVisible(), true);
    assert.equal(await added.locator('.template-subject').evaluate(node => node === document.activeElement), true);
    assert.equal(await added.locator('.template-subject').getAttribute('aria-invalid'), 'true');
    const templateError = await added.locator('[role="alert"]').textContent();
    assert.match(templateError, /Subject is required/);
    assert.equal(await page.locator('#settings-message').textContent(), templateError);
    assert.equal(await page.locator('#app-status').textContent(), templateError);
    await added.evaluate(node => node.scrollIntoView({ block: 'start' }));
    const invalidLayout = await geometry(added, false);
    await scan('email-template-invalid', true);
    receipt.contexts.push({ name: 'email-template-invalid', layout: invalidLayout });
    receipt.collapsedValidation = true;
    await added.locator('.template-subject').fill('Draft {{title}}');
    assert.equal(await added.locator('.template-subject').getAttribute('aria-invalid'), null);
    assert.equal(await added.locator('[role="alert"]').textContent(), '');
    assert.equal(await page.locator('#settings-message').textContent(), '', 'Correcting Subject clears its matching Settings validation notice.');
    assert.equal(await page.locator('#app-status').textContent(), '', 'Correcting Subject clears its matching shell validation notice.');
    for (const role of ['subject', 'body']) {
      await verifyFieldPicker(added.locator(`.template-${role}`),
        patronPlaceholders.rejected, `email-template-additional-${role}-forced-colors`);
    }
    for (const [name, width, height] of [['email-template-additional-desktop', 1280, 900], ['email-template-additional-mobile', 390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await added.evaluate(node => node.scrollIntoView({ block: 'start' }));
      let layout;
      try { layout = await geometry(added, width === 390); }
      catch (error) { await scan(`${name}-geometry-failure`, true); throw error; }
      await scan(name, true);
      receipt.contexts.push({ name, layout });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const addedKey = await added.getAttribute('data-template-key');
    const rowHandle = await added.elementHandle();
    await added.locator('.template-body').evaluate(node => node.setSelectionRange(0, 0));
    const addedTrigger = added.locator('.template-body').locator('xpath=..').locator('.template-placeholder-trigger');
    await addedTrigger.scrollIntoViewIfNeeded(); await settleLayout(); await addedTrigger.click();
    const addedPopupId = await addedTrigger.getAttribute('aria-controls');
    await page.waitForFunction(id => document.getElementById(id)?.matches(':popover-open') === true, addedPopupId);
    const retired = await page.locator('.template-placeholder-picker:popover-open [data-placeholder-key="title"]').elementHandle();
    // Use the stable UI ID after each move; array position is deliberately changing.
    const uiId = await rowHandle.getAttribute('data-template-ui-id');
    const moved = page.locator(`[data-template-ui-id="${uiId}"]`);
    while (await moved.locator('[aria-label="Move up"]').isEnabled()) {
      await moved.locator('[aria-label="Move up"]').click();
    }
    assert.equal(await moved.evaluate((node, original) => node === original, rowHandle), true);
    assert.equal(await moved.getAttribute('data-template-key'), addedKey);
    assert.equal(await moved.locator('.template-body').inputValue(), 'Body with {{title}}');
    assert.equal(await moved.locator('[data-template-toggle]').evaluate(node => node === document.activeElement), true);
    await retired.evaluate(node => node.click());
    assert.equal(await moved.locator('.template-body').inputValue(), 'Body with {{title}}', 'Reordering retires the old picker target.');
    if (await moved.locator('[aria-label="Delete"]').count()) {
      await moved.locator('[aria-label="Delete"]').click();
      assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-template-toggle], #add-email-template')), true);
      assert.equal(await page.locator(`#${addedSubjectId}`).count(), 0);
      await verifyUniqueSubjectIds(page);
    }
    receipt.stableRows = true;
    assert.ok(previews.length > 0, 'Open templates automatically preview drafts.');
    assert.deepEqual(mutations, [], 'Disclosure, editing, insertion, validation and row actions never autosave.');
    if (await page.locator('#settings-discard').isVisible()) {
      await decideConfirmation(page, () => page.locator('#settings-discard').click(), dialog => dialog.accept());
      await page.locator('#settings-discard').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#settings-version').inputValue(), version, 'Discard reloads the unchanged SQL-backed version.');
      assert.equal(await page.locator('.settings-save-bar').isVisible(), false);
    }
  } finally {
    page.off('request', trackMutation);
    await page.emulateMedia({ forcedColors: 'none' });
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  assert.equal(await cards.locator('[data-template-toggle][aria-expanded="false"]').count(), count);
  report.emailTemplateCards = receipt;
}

module.exports = { geometry, verifyDistinctTemplateSummaries, verifyEmailTemplateCards, verifyTemplateSummary };
