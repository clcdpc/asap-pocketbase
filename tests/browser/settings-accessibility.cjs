'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { decideConfirmation, rejectNativeDialogs } = require('./confirmation.cjs');
const { isEmailPreview } = require('../acceptance/helpers/staff-queue.cjs');
const { openPatronCodeConfiguration, pickerGeometry } = require('../acceptance/helpers/workflow-settings.cjs');

const sourceText = 'Prefix selected suffix';
const shortTemplateBody = 'one\ntwo\nthree\nfour\nfive\nsix';
const inheritedLoginNote = 'Choose your library.\nSign in with your library card.';
const rejectedLoginNote = 'Bring a favorite book.';
const loginNoteError = 'Include a library card reminder in the Login note.';
const patronPlaceholders = require('./patron-email-placeholders.cjs');
const keys = Object.keys(patronPlaceholders);
const frontend = path.resolve(__dirname, '../../src/Asap.Web/Frontend');
const fixtureStaff = { id: '20', displayName: 'Fixture Staff', userPrincipalName: 'fixture@example.org',
  notificationEmail: 'fixture@example.org', role: 'staff', organizationId: 2, active: true, version: 'user-v1' };
const organizations = [
  { id: 1, name: 'System', organizationCodeId: 1, parentOrganizationId: null, isActive: true, version: 'org1' },
  { id: 2, name: 'Library Two', organizationCodeId: 2, parentOrganizationId: 1, isActive: true, version: 'org2' },
  ...Array.from({ length: 25 }, (_, index) => ({
    id: index + 3, name: `Test Library ${index + 3}`, organizationCodeId: 2, parentOrganizationId: 1,
    isActive: false, version: `org${index + 3}`
  }))
];

function settingsData(scope) {
  const empty = { exists: false, values: [] };
  const templates = keys.map((templateKey, index) => ({ id: String(index + 1), organizationId: 1,
    templateKey, subject: sourceText, body: sourceText, enabled: true, version: 'template-v1' }));
  const configured = { workflow: { suggestionLimit: 5, suggestionLimitMessage: sourceText, holdPickupTimeoutDays: 14, autoPromote: true,
      commonAuthorsEnabled: true, excludedPromotionToms: ['aeb', 'ebk'],
      commonAuthorsLabel: 'Common creators', commonAuthorsHelp: 'Select creators', commonAuthorsMessage: 'Creator guidance' },
    patron: { successMessage: sourceText },
    email: { fromAddress: 'fixture@example.org', fromName: 'Fixture' },
    publicationOptions: empty,
    commonCreators: { exists: true, values: ['Fixture creator one', `A long fixture creator name ${'catalog label '.repeat(10)}`] },
    allowedPatronCodeIds: { exists: true, values: [1, 2] },
    providers: [], formats: [], templates, branding: { hasLogo: false, altText: 'Fixture' } };
  return { orgId: scope, version: 'settings-v1', organization: scope === 'system' ? null : { id: 2, name: 'Library Two', active: true },
    stored: { systemSettings: { patronEmbedAllowedOrigins: [], enabledLibraryOrgIds: [2], libraryOrgIds: organizations.slice(1).map(row => row.id) }, polaris: {},
      configuredSystem: configured, libraryOverride: scope === 'system' ? null : {
        workflow: null, patron: null, email: null,
        publicationOptions: empty, commonCreators: { exists: false, values: [] }, allowedPatronCodeIds: empty,
        providers: [], formats: [], templates: []
      },
      origins: [], providers: [], formats: [], customFields: [], formatRules: [], autoClaimRules: [], templates },
    effective: { formats: [], externalSearchProviders: [], customFields: [], logoAltText: 'Fixture' },
    publicPatron: scope === 'system' ? null : {
      url: 'https://fixture.example.org/patron/?libraryOrgId=2',
      iframe: '<iframe src="https://fixture.example.org/patron/?libraryOrgId=2">\n</iframe>',
      autoResize: '<script src="https://fixture.example.org/patron/embed.js"></script>'
    },
    emails: configured.email, templatePlaceholders: patronPlaceholders,
    patronCodeChoices: [], autoClaimStaff: [] };
}

async function focusProof(control) {
  return control.evaluate(node => {
    const bounds = node.getBoundingClientRect(), x = (bounds.left + bounds.right) / 2, y = (bounds.top + bounds.bottom) / 2;
    const hit = document.elementFromPoint(x, y);
    const style = getComputedStyle(node), extent = node.matches(':focus-visible')
      ? Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)) : 0;
    const pane = node.closest('#settings-scroll');
    const clip = pane && getComputedStyle(pane).overflowY === 'auto' ? pane.getBoundingClientRect() : null;
    const top = Math.max(0, clip?.top ?? 0), bottom = Math.min(innerHeight, clip?.bottom ?? innerHeight);
    const fullVerticalRequired = Boolean(node.closest('.settings-staff-roster, #staff-audit-history, #patron-login-note, .settings-system-comparison summary')) &&
      bounds.height + extent * 2 <= bottom - top;
    let caret = null;
    if (node.matches('input[type="text"], input[type="email"], textarea') && node.selectionEnd !== null) {
      const measure = document.createElement('canvas').getContext('2d');
      measure.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const lines = node.value.slice(0, node.selectionEnd).split('\n');
      const contentWidth = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const unwrapped = node.localName === 'input' || lines.every(line => measure.measureText(line).width <= contentWidth);
      if (unwrapped) {
        const left = bounds.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft) + measure.measureText(lines.at(-1)).width - node.scrollLeft;
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
        const lineTop = bounds.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) + (lines.length - 1) * lineHeight - node.scrollTop;
        const hit = document.elementFromPoint(left + 1, lineTop + lineHeight / 2);
        caret = { left, top: lineTop, height: lineHeight, visible: left >= Math.max(0, bounds.left) && left < Math.min(innerWidth, bounds.right) &&
          lineTop >= Math.max(top, bounds.top) && lineTop + lineHeight <= Math.min(bottom, bounds.bottom) && (hit === node || node.contains(hit)) };
      }
    }
    return { id: node.id, name: node.getAttribute('aria-label') || node.textContent.trim(),
      active: document.activeElement === node, inViewport: x >= 0 && x < innerWidth && y >= 0 && y < innerHeight,
      unobscured: hit === node || node.contains(hit), x, y,
      focusVisible: node.matches(':focus-visible'), outlineWidth: parseFloat(getComputedStyle(node).outlineWidth),
      bounds: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom }, outlineExtent: extent,
      fullVerticalRequired, fullVertical: bounds.top - extent >= top && bounds.bottom + extent <= bottom,
      caret,
      horizontal: node.localName === 'input' ? { scrollLeft: node.scrollLeft, scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth, roundedMaximum: node.scrollWidth - node.clientWidth } : null,
      contained: bounds.left >= 0 && bounds.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth,
      hit: hit?.id || hit?.className, limits: { top, bottom } };
  });
}

async function settingsLayout(page) {
  return page.locator('#settings-scroll').evaluate(pane => {
    const bar = document.querySelector('.settings-save-bar');
    const status = document.getElementById('app-status');
    return { pane: pane.getBoundingClientRect().toJSON(), footer: bar.getBoundingClientRect().toJSON(),
      status: status.getBoundingClientRect().height > 0 ? status.getBoundingClientRect().toJSON() : null,
      bounded: getComputedStyle(pane).overflowY === 'auto', innerHeight, pageY: scrollY, settingsY: pane.scrollTop,
      pageScrolls: document.documentElement.scrollHeight > innerHeight + 1,
      settingsScrolls: pane.scrollHeight > pane.clientHeight + 1 };
  });
}

function assertBoundedSettings(layout) {
  assert.ok(layout.bounded && !layout.pageScrolls && layout.pane.bottom <= layout.footer.top + 1 &&
    Math.abs(layout.innerHeight - layout.footer.bottom) <= 1, JSON.stringify(layout));
  assert.ok(!layout.status || layout.status.bottom <= layout.pane.top + 1,
    'A global status message stays above the Settings workspace and its footer.');
}

async function assertHiddenSettingsFooter(page) {
  const layout = await settingsLayout(page);
  assert.equal(layout.footer.width, 0, JSON.stringify(layout));
  assert.equal(layout.footer.height, 0, JSON.stringify(layout));
  return layout;
}

async function verifyOverviewShortcuts(page, scope, bounded) {
  const start = page.locator('#settings-nav-start');
  const overview = page.locator('#settings-start');
  const system = scope === 'system';
  const layout = await settingsLayout(page);
  if (bounded !== undefined) assert.equal(layout.bounded, bounded, JSON.stringify(layout));
  if (!layout.bounded) assert.equal(layout.pageScrolls, true);
  const assertRevealed = async control => {
    const proof = await focusProof(control);
    assert.ok(proof.fullVertical && proof.unobscured, JSON.stringify(proof));
    return proof;
  };
  const activate = async (shortcut, panel, heading, expectedScope = scope) => {
    await shortcut.press('Enter');
    await page.waitForFunction(id => document.activeElement.id === id, heading);
    const proof = await assertRevealed(page.locator(`#${heading}`));
    assert.ok(proof.active && proof.focusVisible && proof.outlineWidth >= 2, JSON.stringify(proof));
    assert.equal(await page.locator(`#settings-nav-${panel}`).getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#settings-scope').inputValue(), expectedScope);
    assert.equal(await page.locator('#settings-save').isDisabled(), true);
  };

  await start.click();
  assert.equal(await overview.locator('[data-settings-target]').count(), 6);
  for (const [name, panel, heading] of [
    ['Staff URL settings', 'staff', 'settings-application-url-heading'],
    ['Polaris settings', 'polaris', 'settings-polaris-heading'],
    [system ? 'Manage library participation' : 'Open System participation settings', 'polaris', 'settings-organization-catalog-heading'],
    ['Postmark settings', 'smtp', 'settings-postmark-heading'],
    ['View staff roster', 'staff', 'staff-roster-heading'],
    ['Public portal settings', 'patron', 'settings-public-patron-heading']
  ]) {
    const shortcut = overview.getByRole('button', { name, exact: true });
    const switchesScope = !system && ['Staff URL settings', 'Open System participation settings'].includes(name);
    await activate(shortcut, panel, heading, switchesScope ? 'system' : scope);
    if (name === 'Polaris settings') {
      for (const id of ['btn-test-polaris', 'btn-sync-organizations']) {
        const action = page.locator(`#${id}`);
        if (system) await assertRevealed(action);
        assert.equal(await action.isVisible(), system);
      }
      if (!system) await assertRevealed(page.locator('#polaris-library-participation'));
    }
    if (heading === 'settings-organization-catalog-heading') {
      const switches = page.locator('#settings-organizations-list').getByRole('switch');
      assert.equal(await switches.count(), 26);
      await assertRevealed(page.locator('#settings-participation-count'));
      await assertRevealed(page.locator('#settings-participation-count + p'));
      await assertRevealed(switches.first());
    }
    if (switchesScope) {
      await page.locator('#settings-scope').selectOption(scope);
      await page.waitForFunction(scope => window.accessibilitySettings.currentScope() === scope, scope);
    }
    await start.click();
  }

  await page.locator('#settings-nav-templates').click();
  await activate(page.getByRole('button', { name: 'Edit sender identity' }), 'smtp', 'settings-sender-heading');
  await start.click();
}

async function verifySectionJumps(page, prove) {
  await page.locator('#settings-nav-patron').click();
  const note = page.locator('#patron-login-note');
  const original = await note.inputValue();
  await note.fill('Unsaved navigation fixture');
  for (const [panel, links] of [
    ['patron', [
      ['Patron text', 'patron-text-heading'],
      ['Form setup', 'publication-options-heading'],
      ['Auto-claim rules', 'auto-claim-rules-heading']
    ]],
    ['templates', [
      ['Patron', 'patron-email-templates-title'],
      ['Staff', 'staff-email-templates-title']
    ]]
  ]) {
    await page.locator(`#settings-nav-${panel}`).click();
    const url = page.url(), scope = await page.locator('#settings-save-scope').innerText();
    for (const [label, heading] of links) {
      await page.locator(`#settings-${panel}`).getByRole('link', { name: label, exact: true }).press('Enter');
      await prove(page.locator(`#${heading}`));
      assert.equal(page.url(), url);
      assert.equal(await page.locator('#settings-save-scope').innerText(), scope);
      assert.equal(await page.locator('#settings-save').isEnabled(), true);
    }
  }
  await page.locator('#settings-nav-patron').click();
  assert.equal(await note.inputValue(), 'Unsaved navigation fixture');
  await note.fill(original);
  assert.equal(await page.locator('#settings-save').isDisabled(), true);
}

async function clampedHorizontalMaximum(control) {
  // scrollWidth/clientWidth are integer CSS pixels while scrollLeft can be a
  // fractional native pixel at browser zoom. Measure its exact clamp only
  // after the natural caret proof/capture, then restore that observed position.
  return control.evaluate(node => {
    const observed = node.scrollLeft;
    node.scrollLeft = node.scrollWidth;
    const maximum = node.scrollLeft;
    node.scrollLeft = observed;
    return { maximum, roundedMaximum: node.scrollWidth - node.clientWidth, restored: node.scrollLeft };
  });
}

async function pickerScrollReopen(page, captureView) {
  const receipts = [];
  const body = page.locator('#email-purchase-approved-body'), subject = page.locator('#email-purchase-approved-subject');
  const trigger = control => control.locator('xpath=..').locator('.template-placeholder-trigger');
  const snapshot = control => control.evaluate(node => ({ value: node.value, selection: [node.selectionStart, node.selectionEnd],
    page: [scrollX, scrollY, node.closest('#settings-scroll').scrollTop],
    field: [node.scrollTop, node.scrollLeft], active: document.activeElement === node }));
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const open = async control => {
    await trigger(control).click();
    assert.equal(await trigger(control).getAttribute('aria-expanded'), 'true');
  };
  const dismissed = async control => {
    await page.waitForFunction(id => document.querySelector(`[aria-controls="${id}-placeholders"]`).getAttribute('aria-expanded') === 'false',
      await control.getAttribute('id'));
    assert.equal(await trigger(control).evaluate(node => node === document.activeElement), true);
  };
  const insert = async (control, name, expectedField = null) => {
    const id = await control.getAttribute('id');
    await page.locator(`#${id}-placeholders [data-placeholder-key="title"]`).focus();
    const before = await snapshot(control);
    const value = `${before.value.slice(0, before.selection[0])}{{title}}${before.value.slice(before.selection[1])}`;
    await page.keyboard.press('Enter');
    const after = await snapshot(control);
    assert.equal(after.value, value);
    assert.deepEqual(after.selection, [before.selection[0] + 9, before.selection[0] + 9]);
    assert.equal(after.active, true);
    assert.deepEqual(after.page, before.page, `${name}: retain the post-opening page view`);
    assert.deepEqual(after.field, expectedField || before.field, `${name}: retain the current owned field view`);
    // Observe the natural settled result before any other editing action.
    await frames();
    const settled = await snapshot(control);
    assert.deepEqual(settled, after, `${name}: the restored view remains settled without test repair`);
    const screenshot = await captureView(name);
    await page.keyboard.press('Control+Z'); assert.equal(await control.inputValue(), before.value);
    assert.deepEqual(await control.evaluate(node => [node.selectionStart, node.selectionEnd]), before.selection);
    await page.keyboard.press('Control+Shift+Z'); assert.equal(await control.inputValue(), value);
    receipts.push({ name, before, after, settled, screenshot, nativeHistory: true });
  };
  await page.locator('[data-template-key="purchase_approved"] [data-template-toggle]').click();
  await body.fill(Array.from({ length: 50 }, (_, index) => `Line ${index} & é`).join('\n'));
  await body.evaluate(node => node.setSelectionRange(0, 0));
  assert.ok((await snapshot(body)).field[0] > 80, 'The Body starts with a distinct pre-blur scroll position.');
  await open(body);
  const bodyBeforeScroll = await snapshot(body);
  await body.evaluate(node => { node.scrollTop = 80; });
  await dismissed(body);
  assert.equal(await body.inputValue(), bodyBeforeScroll.value, 'Field scrolling never changes the Body draft.');
  await open(body);
  assert.equal((await snapshot(body)).field[0], 80);
  await insert(body, 'body-scroll-reopen');

  const prepareSubject = async () => {
    await subject.fill('Long subject '.repeat(60)); await subject.press('Home');
    await subject.evaluate(node => { node.setSelectionRange(8, 16); node.scrollLeft = 47; });
    assert.equal((await snapshot(subject)).field[1], 47);
    await trigger(subject).focus();
    assert.equal((await snapshot(subject)).field[1], 0, 'The native single-line blur really resets its horizontal view.');
    await open(subject);
  };
  await prepareSubject();
  await subject.evaluate(node => node.dispatchEvent(new Event('scroll')));
  await frames();
  assert.equal(await trigger(subject).getAttribute('aria-expanded'), 'true', 'A queued blur reset still matches the picker anchor.');
  await insert(subject, 'subject-blur-reopen', [0, 47]);

  await prepareSubject();
  const subjectBeforeScroll = await snapshot(subject);
  await subject.evaluate(node => { node.scrollLeft = 100; });
  await dismissed(subject);
  assert.equal(await subject.inputValue(), subjectBeforeScroll.value, 'Field scrolling never changes the Subject draft.');
  await open(subject);
  assert.equal((await snapshot(subject)).field[1], 100);
  await insert(subject, 'subject-field-scroll-reopen');

  await prepareSubject();
  const pageBeforeScroll = await snapshot(subject);
  await page.evaluate(() => {
    const pane = document.getElementById('settings-scroll');
    const owner = getComputedStyle(pane).overflowY === 'auto' ? pane : document.scrollingElement;
    owner.scrollTop += owner.scrollTop > 0 ? -Math.min(60, owner.scrollTop) : 60;
  });
  await dismissed(subject);
  assert.notDeepEqual((await snapshot(subject)).page, pageBeforeScroll.page, 'The page really moves before reopening.');
  await open(subject);
  await insert(subject, 'subject-page-scroll-reopen', [0, 47]);
  return receipts;
}

async function nativeHistory(page, { panel, id, trigger, option }, selection) {
  await page.locator(`#settings-nav-${panel}`).click();
  if (panel === 'templates') await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').click();
  const control = page.locator(`#${id}`), launch = page.getByRole('button', { name: trigger, exact: true });
  assert.equal(await control.inputValue(), sourceText, id);
  await control.focus(); await control.press('Home'); await page.keyboard.type('Before ');
  const before = `Before ${sourceText}`, start = 14, end = selection ? 22 : start;
  const token = option.includes('barcode_label') ? '{{barcode_label}}' : option.includes('next_available_date') ? '{{next_available_date}}' : '{{title}}';
  const inserted = `${before.slice(0, start)}${token}${before.slice(end)}`;
  await control.evaluate((node, positions) => node.setSelectionRange(...positions), [start, end]);
  await launch.focus(); await launch.press('Enter');
  const scroll = await control.evaluate(node => [scrollX, scrollY, node.scrollTop, node.scrollLeft, node.closest('#settings-scroll').scrollTop]);
  await page.locator(option).press('Enter');
  assert.equal(await control.inputValue(), inserted);
  assert.equal(await control.evaluate(node => node === document.activeElement), true);
  assert.deepEqual(await control.evaluate(node => [scrollX, scrollY, node.scrollTop, node.scrollLeft, node.closest('#settings-scroll').scrollTop]), scroll,
    `${id}: insertion preserves exact document, Settings and field scroll`);
  const adjacent = ' extra', prefix = inserted.slice(0, start + token.length), suffix = inserted.slice(start + token.length);
  const read = async () => {
    const value = await control.inputValue();
    assert.ok(value.startsWith(prefix) && value.endsWith(suffix), `${id}: native history retains neighboring source: ${value}`);
    const text = value.slice(prefix.length, value.length - suffix.length);
    assert.ok(adjacent.startsWith(text)); return text;
  };
  await page.keyboard.type(adjacent);
  let text = await read();
  for (let step = 0; text; step++) {
    assert.ok(step < adjacent.length); await page.keyboard.press('Control+Z');
    const next = await read(); assert.ok(next.length < text.length); text = next;
  }
  await page.keyboard.press('Control+Z');
  assert.equal(await control.inputValue(), before);
  assert.deepEqual(await control.evaluate(node => [node.selectionStart, node.selectionEnd]), [start, end]);
  // The ordinary typing before the token is a native edit too, and remains
  // independently undoable. No local JavaScript history can substitute for it.
  for (let step = 0; await control.inputValue() !== sourceText; step++) {
    assert.ok(step < 7); await page.keyboard.press('Control+Z');
    const value = await control.inputValue();
    assert.ok(value.endsWith(sourceText) && 'Before '.startsWith(value.slice(0, value.length - sourceText.length)), value);
  }
  assert.equal(await page.locator('#settings-save-title').textContent(), 'No unsaved changes');
  assert.equal(await page.locator('#settings-save').isDisabled(), true);
  for (let step = 0; await control.inputValue() !== before; step++) {
    assert.ok(step < 7); await page.keyboard.press('Control+Shift+Z');
  }
  await page.keyboard.press('Control+Shift+Z'); assert.equal(await control.inputValue(), inserted);
  assert.deepEqual(await control.evaluate(node => [node.selectionStart, node.selectionEnd]), [start + token.length, start + token.length]);
  text = await read();
  for (let step = 0; text.length < adjacent.length; step++) {
    assert.ok(step < adjacent.length); await page.keyboard.press('Control+Shift+Z');
    const next = await read(); assert.ok(next.length > text.length); text = next;
  }
  assert.equal(await page.locator('#settings-save-title').textContent(), 'Unsaved changes');
  assert.equal(await page.locator('#settings-save').isEnabled(), true);
  await launch.focus(); await launch.press('Enter'); await page.keyboard.press('Escape');
  assert.equal(await launch.evaluate(node => node === document.activeElement), true);
  await page.evaluate(() => window.accessibilitySettings.discardDraft());
}

// Composite every ancestor's background and group opacity. Reading only the
// text's computed color misses a disabled fieldset dimming its informational text.
async function contrast(page, selector, boundary = false) {
  return page.locator(selector).evaluate((node, boundary) => {
    const rgba = value => {
      const numbers = value.match(/[\d.]+/g).map(Number);
      return [...numbers.slice(0, 3), numbers[3] ?? 1];
    };
    const over = (top, bottom) => {
      const alpha = top[3] + bottom[3] * (1 - top[3]);
      return [...top.slice(0, 3).map((value, index) => alpha ?
        (value * top[3] + bottom[index] * bottom[3] * (1 - top[3])) / alpha : 0), alpha];
    };
    const rendered = (element, color) => {
      for (let current = element; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        color = over(color, rgba(style.backgroundColor));
        color[3] *= Number(style.opacity);
      }
      return over(color, [255, 255, 255, 1]);
    };
    const luminance = color => color.slice(0, 3).map(value => {
      const channel = value / 255; return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    const ratio = (a, b) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
    const style = getComputedStyle(node), foreground = rendered(node, rgba(boundary ? style.borderTopColor : style.color));
    const inside = rendered(node, [0, 0, 0, 0]), outside = rendered(node.parentElement, [0, 0, 0, 0]);
    return { foreground, inside, outside, ratios: [ratio(foreground, inside), ...(boundary ? [ratio(foreground, outside)] : [])],
      ancestorOpacities: [...function* () { for (let current = node; current; current = current.parentElement) yield Number(getComputedStyle(current).opacity); }()] };
  }, boundary);
}

function pickerSelections(page) {
  return page.locator('#promotion-toms-selection, #patron-code-selection').evaluateAll(inputs =>
    inputs.map(input => input.value));
}

async function verifyOffscreenPickerEnter(page, input, activeId) {
  const option = page.locator(`#${activeId}`);
  // Native track clicks can move the thumb over several animation frames.
  await page.waitForFunction(id => {
    const node = document.getElementById(id);
    const list = node.parentElement;
    const top = list.getBoundingClientRect().top + list.clientTop;
    const row = node.getBoundingClientRect();
    return row.bottom <= top || row.top >= top + list.clientHeight;
  }, activeId, { timeout: 5000 });
  const inputId = await input.getAttribute('id');
  await page.waitForFunction(id => !document.getElementById(id).hasAttribute('aria-activedescendant'),
    inputId, { timeout: 5000 });
  assert.equal(await option.getAttribute('data-active'), null);
  if (inputId === 'patron-code-picker') assert.equal(await option.getAttribute('aria-selected'), 'false');
  const selected = await pickerSelections(page);
  assert.equal(await input.evaluate(node => node === document.activeElement), true, 'The combobox has focus.');
  await page.keyboard.press('Enter');
  assert.deepEqual(await pickerSelections(page), selected, 'Enter cannot activate an offscreen option.');
  assert.equal(await input.getAttribute('aria-activedescendant'), null);
  assert.equal(await input.getAttribute('aria-expanded'), 'true');
}

function pickerScrollbarGeometry(list) {
  return list.evaluate(async node => {
    // Let the keyboard highlight's scroll reset reach the painted scrollbar.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = node.getBoundingClientRect();
    const border = parseFloat(getComputedStyle(node).borderRightWidth);
    const gutter = node.offsetWidth - node.clientWidth - node.clientLeft - border;
    const x = box.right - border - gutter / 2;
    const top = box.top + node.clientTop;
    const trackHeight = node.clientHeight - gutter * 2;
    const thumbHeight = Math.max(gutter, trackHeight * node.clientHeight / node.scrollHeight);
    const y = top + gutter + thumbHeight / 2;
    return { gutter, x, y, bottom: top + node.clientHeight - 1,
      scrollTop: node.scrollTop, range: node.scrollHeight - node.clientHeight,
      hitScrollbar: document.elementFromPoint(x, y) === node };
  });
}

async function dragPickerScrollbar(page, input, option) {
  const listId = await input.getAttribute('aria-controls');
  const list = page.locator(`#${listId}`);
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('ArrowDown');
  const activeId = await input.getAttribute('aria-activedescendant');
  assert.ok(activeId, `${listId} has a keyboard highlight before dragging.`);
  const optionIsReachable = () => option.evaluate(node => {
    const box = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(box.left + 16, box.top + box.height / 2));
  });
  assert.equal(await optionIsReachable(), false, 'The option starts outside the visible list.');
  const geometry = await pickerScrollbarGeometry(list);
  assert.ok(geometry.range > 0 && geometry.gutter > 0 && geometry.hitScrollbar, JSON.stringify(geometry));
  assert.equal(geometry.scrollTop, 0);
  await page.mouse.move(geometry.x, geometry.y);
  await page.mouse.down();
  try {
    assert.equal(await input.getAttribute('aria-expanded'), 'true', `${listId} stays open when grabbing its scrollbar.`);
    assert.equal(await list.evaluate(node => node.scrollTop), 0, 'The pointer grabbed the thumb.');
    await page.mouse.move(geometry.x, geometry.bottom, { steps: 12 });
    await page.waitForFunction(id => document.getElementById(id).scrollTop > 0, listId, { timeout: 5000 })
      .catch(error => { throw new Error(`${listId} did not scroll after dragging from ${JSON.stringify(geometry)}.`, { cause: error }); });
    assert.equal(await list.isVisible(), true, 'Dragging keeps the list open.');
  } finally {
    await page.mouse.up();
  }
  assert.equal(await input.getAttribute('aria-expanded'), 'true');
  assert.equal(await input.evaluate(node => node === document.activeElement), true, 'The combobox has focus after release.');
  await verifyOffscreenPickerEnter(page, input, activeId);
  assert.equal(await optionIsReachable(), true, 'Dragging makes the option reachable by mouse.');
  const draggedTo = await list.evaluate(node => node.scrollTop);
  await page.keyboard.press('ArrowUp');
  const trackActiveId = await input.getAttribute('aria-activedescendant');
  assert.equal(trackActiveId, await option.getAttribute('id'), 'ArrowUp highlights the visible last option.');
  await page.mouse.click(geometry.x, (geometry.y + geometry.bottom) / 2);
  await page.waitForFunction(({ id, top }) => document.getElementById(id).scrollTop < top,
    { id: listId, top: draggedTo }, { timeout: 5000 });
  assert.equal(await input.getAttribute('aria-expanded'), 'true', 'Clicking the scrollbar track keeps the picker open.');
  await verifyOffscreenPickerEnter(page, input, trackActiveId);
  return { ...geometry, draggedTo, afterTrack: await list.evaluate(node => node.scrollTop) };
}

function pickerOptionGeometry(option) {
  return option.evaluate(row => {
    const list = row.parentElement;
    const zoom = list.currentCSSZoom ?? 1;
    const listTop = list.getBoundingClientRect().top + list.clientTop * zoom;
    const { top, bottom, height } = row.getBoundingClientRect();
    return { top, bottom, height, midpoint: (top + bottom) / 2, listTop,
      listBottom: listTop + list.clientHeight * zoom, scrollTop: list.scrollTop };
  });
}

async function wheelPickerList(page, list, delta) {
  const box = await list.boundingBox();
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.wheel(0, delta);
}

async function verifyPartiallyClippedPickerEnter(page, input) {
  const listId = await input.getAttribute('aria-controls');
  const list = page.locator('#' + listId);
  const selections = await pickerSelections(page);
  await input.click();
  await page.keyboard.press('ArrowDown');
  const activeId = await input.getAttribute('aria-activedescendant');
  assert.ok(activeId);
  const option = list.locator('#' + activeId);
  const initial = await pickerOptionGeometry(option);
  const { settingsY } = await settingsLayout(page);
  const smallScroll = Math.round(initial.top - initial.listTop + initial.height / 4);
  const sliverScroll = Math.round(initial.bottom - initial.listTop - initial.height / 8);
  const wheelTo = async (offset, previous) => {
    await wheelPickerList(page, list, offset - previous);
    await page.waitForFunction(({ listId, target }) =>
      Math.abs(document.getElementById(listId).scrollTop - target) <= 1,
    { listId, target: initial.scrollTop + offset }, { timeout: 5000 });
    return pickerOptionGeometry(option);
  };

  const small = await wheelTo(smallScroll, 0);
  assert.ok(small.top < small.listTop && small.midpoint > small.listTop && small.midpoint < small.listBottom,
    JSON.stringify(small));
  assert.equal(await input.getAttribute('aria-activedescendant'), activeId, 'A visible midpoint keeps its highlight.');
  const sliver = await wheelTo(sliverScroll, smallScroll);
  assert.ok(sliver.midpoint < sliver.listTop && sliver.bottom > sliver.listTop, JSON.stringify(sliver));
  assert.equal(await input.getAttribute('aria-activedescendant'), null, 'A sliver does not keep the keyboard highlight.');
  assert.equal(await option.getAttribute('data-active'), null);
  if (listId === 'patron-code-options') assert.equal(await option.getAttribute('aria-selected'), 'false');
  await page.keyboard.press('Enter');
  assert.deepEqual(await pickerSelections(page), selections, 'Enter preserves both selections after partial clipping.');
  assert.equal(await input.getAttribute('aria-expanded'), 'true');
  assert.equal((await settingsLayout(page)).settingsY, settingsY, 'Clearing the highlight preserves the Settings scroll position.');
  return { small, sliver };
}

async function verifyPickerWheelBoundaries(page, input) {
  const listId = await input.getAttribute('aria-controls');
  const list = page.locator(`#${listId}`);
  const pane = page.locator('#settings-scroll');
  const paneBox = await pane.boundingBox();
  const inputBox = await input.boundingBox();
  const { top, range } = await pane.evaluate(node => ({ top: node.scrollTop, range: node.scrollHeight - node.clientHeight }));
  const tick = 120;
  // Leave room for the pane to scroll in either direction, with the input near its top.
  const paneTop = top + Math.round(inputBox.y - paneBox.y - 60);
  assert.ok(paneTop > tick && paneTop + tick < range);
  const wheelOutside = async delta => {
    await page.mouse.move(paneBox.x + 10, paneBox.y + paneBox.height / 2);
    await page.mouse.wheel(0, delta);
  };
  const waitForPane = target => page.waitForFunction(value =>
    Math.abs(document.getElementById('settings-scroll').scrollTop - value) <= 1, target, { timeout: 5000 });
  await input.press('Escape');
  await wheelOutside(paneTop - top);
  await waitForPane(paneTop);
  await input.click();
  const listRange = await list.evaluate(node => node.scrollHeight - node.clientHeight);
  assert.ok(listRange > tick);
  const wheelInside = delta => wheelPickerList(page, list, delta);
  await page.keyboard.press('ArrowDown');
  const activeId = await input.getAttribute('aria-activedescendant');
  assert.ok(activeId);
  await wheelInside(tick);
  await verifyOffscreenPickerEnter(page, input, activeId);

  const assertWheelContained = async (boundary, delta, target) => {
    await wheelInside(Math.sign(delta) * listRange);
    await page.waitForFunction(({ id, target }) => Math.abs(document.getElementById(id).scrollTop - target) <= 1,
      { id: listId, target }, { timeout: 5000 });
    await wheelInside(delta);
    // Let the compositor apply the wheel input before checking for scroll chaining.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(Math.abs(await pane.evaluate(node => node.scrollTop) - paneTop) <= 1,
      `${listId} contains wheel input at the ${boundary}.`);
    assert.equal(await input.getAttribute('aria-expanded'), 'true', `${listId} stays open at the ${boundary}.`);
  };

  await assertWheelContained('top', -tick, 0);
  await wheelOutside(tick);
  await waitForPane(paneTop + tick);
  await list.waitFor({ state: 'hidden', timeout: 5000 });
  await wheelOutside(-tick);
  await waitForPane(paneTop);
  await input.click();
  await assertWheelContained('bottom', tick, listRange);
  await input.press('Escape');
  return verifyPartiallyClippedPickerEnter(page, input);
}

async function verifyPickerEnterBeforeScrollEvent(page, input) {
  const selected = await pickerSelections(page);
  await input.click();
  await page.keyboard.press('ArrowDown');
  const proof = await input.evaluate(node => {
    const highlight = node.getAttribute('aria-activedescendant');
    const list = document.getElementById(node.getAttribute('aria-controls'));
    list.scrollTop = list.scrollHeight;
    // Dispatch within this task, while the browser still has a pending scroll event.
    const before = node.getAttribute('aria-activedescendant');
    const prevented = !node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return { highlight, before, prevented, after: node.getAttribute('aria-activedescendant') };
  });
  assert.ok(proof.highlight);
  assert.deepEqual(proof, { highlight: proof.highlight, before: proof.highlight, prevented: true, after: null });
  assert.deepEqual(await pickerSelections(page), selected);
  assert.equal(await input.getAttribute('aria-expanded'), 'true');
}

async function wheelSettingsWhileHoldingPickerThumb(page, input, activeId) {
  const list = page.locator('#' + await input.getAttribute('aria-controls'));
  const pane = page.locator('#settings-scroll');
  const selection = await pickerSelections(page);
  await input.click();
  await page.keyboard.press('ArrowDown');
  assert.equal(await input.getAttribute('aria-activedescendant'), activeId);
  const thumb = await pickerScrollbarGeometry(list);
  assert.ok(thumb.hitScrollbar && thumb.range > 0 && thumb.scrollTop === 0, JSON.stringify(thumb));
  const outsideX = (await list.boundingBox()).x - 6;
  const outer = await pane.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)),
    { x: outsideX, y: thumb.y });
  assert.equal(outer, true, 'The wheel starts over the Settings pane beside the picker.');
  const paneStart = await pane.evaluate(node => node.scrollTop);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  let highlightWhileClipped, paneEnd;
  try {
    await page.mouse.move(outsideX, thumb.y);
    await page.mouse.wheel(0, 3000);
    await page.waitForFunction(({ id, start }) => {
      const pane = document.getElementById('settings-scroll');
      const option = document.getElementById(id);
      return pane.scrollTop > start &&
        Math.abs(pane.scrollTop - (pane.scrollHeight - pane.clientHeight)) <= 1 &&
        (!option || option.getBoundingClientRect().bottom <= pane.getBoundingClientRect().top);
    }, { id: activeId, start: paneStart }, { timeout: 5000 });
    highlightWhileClipped = await input.getAttribute('aria-activedescendant');
    paneEnd = await pane.evaluate(node => node.scrollTop);
  } finally {
    await page.mouse.up();
  }
  assert.equal(await input.evaluate(node => node === document.activeElement), true, 'Releasing the thumb returns combobox focus.');
  await page.keyboard.press('Enter');
  assert.deepEqual(await pickerSelections(page), selection, 'Enter preserves selections after the Settings pane clips the list.');
  assert.equal(highlightWhileClipped, null, 'Scrolling the Settings pane clears the clipped highlight during the drag.');
  assert.equal(await input.getAttribute('aria-activedescendant'), null);
  assert.equal(await input.getAttribute('aria-expanded'), 'false');
  assert.equal(await pane.evaluate(node => node.scrollTop), paneEnd, 'Focus return and Enter preserve the Settings scroll position.');
  await page.keyboard.press('ArrowDown');
  assert.equal(await input.getAttribute('aria-activedescendant'), activeId, 'A deliberate arrow key can reopen and highlight a visible option.');
  await page.keyboard.press('Enter');
  assert.notDeepEqual(await pickerSelections(page), selection, 'Enter can still select the newly visible option.');
  return { paneStart, paneEnd };
}

async function verifyPickerDismissal(page, input) {
  await input.click();
  assert.equal(await input.getAttribute('aria-expanded'), 'true');
  const box = await input.boundingBox();
  await page.mouse.click(box.x - 5, box.y + box.height / 2);
  assert.equal(await input.getAttribute('aria-expanded'), 'false', 'An outside click dismisses the picker.');
  await input.click();
  assert.equal(await input.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Tab');
  assert.equal(await input.getAttribute('aria-expanded'), 'false', 'Tab dismisses the picker.');
  assert.equal(await input.evaluate(node => !node.parentElement.contains(document.activeElement) &&
    document.activeElement !== document.body), true, 'Tab moves focus to the next control.');
}

async function verifyWorkflowScrollbars(page, writes) {
  const save = page.locator('#settings-save');
  const before = writes.length;
  const initialSelections = await pickerSelections(page);
  const assertBrowsingIsClean = async () => {
    assert.deepEqual(await pickerSelections(page), initialSelections);
    assert.equal(await page.evaluate(() => window.accessibilitySettings.isDirty()), false);
    assert.equal(await save.isDisabled(), true);
    assert.equal(writes.length, before);
  };

  const search = page.locator('#promotion-toms-search');
  const list = page.locator('#promotion-tom-options');
  const lateOption = list.locator('#promotion-tom-option-mt49');
  const chips = page.locator('#promotion-toms-chips');
  await search.click();
  assert.equal(await list.getByRole('option').count(), 52);
  const materials = await dragPickerScrollbar(page, search, lateOption);
  await verifyPickerEnterBeforeScrollEvent(page, search);
  const clippedMaterials = await verifyPickerWheelBoundaries(page, search);
  await assertBrowsingIsClean();
  await page.keyboard.press('ArrowUp');
  assert.equal(await search.getAttribute('aria-activedescendant'), 'promotion-tom-option-mt49');
  await page.keyboard.press('Enter');
  assert.equal(await chips.getByRole('button', { name: 'Remove Material type 49', exact: true }).count(), 1);
  assert.equal(await page.locator('#promotion-toms-count').textContent(), '· 3 selected');
  await list.locator('#promotion-tom-option-mt48').click();
  assert.equal(await chips.getByRole('button', { name: 'Remove Material type 48', exact: true }).count(), 1);
  assert.equal(await page.locator('#promotion-toms-count').textContent(), '· 4 selected');
  assert.equal(await lateOption.getAttribute('aria-selected'), 'true');

  await page.keyboard.press('ArrowUp');
  assert.equal(await search.getAttribute('aria-activedescendant'), 'promotion-tom-option-mt48');
  await page.keyboard.press('Escape');
  assert.equal(await search.getAttribute('aria-expanded'), 'false');
  assert.equal(await search.getAttribute('aria-activedescendant'), null);
  await verifyPickerDismissal(page, search);
  await chips.getByRole('button', { name: 'Remove Material type 48', exact: true }).click();
  await chips.getByRole('button', { name: 'Remove Material type 49', exact: true }).click();
  await assertBrowsingIsClean();

  const summary = page.locator('#patron-code-configuration summary');
  const patronSearch = page.locator('#patron-code-picker');
  const patronOption = page.locator('#patron-code-option-19');
  await summary.click();
  await patronSearch.fill('');
  await patronSearch.click();
  const patrons = await dragPickerScrollbar(page, patronSearch, patronOption);
  await verifyPickerEnterBeforeScrollEvent(page, patronSearch);
  const clippedPatrons = await verifyPickerWheelBoundaries(page, patronSearch);
  await assertBrowsingIsClean();
  await page.keyboard.press('ArrowUp');
  assert.equal(await patronSearch.getAttribute('aria-activedescendant'), 'patron-code-option-19');
  await page.keyboard.press('Enter');
  const patronChip = page.getByRole('button', { name: 'Remove Walk-in card 19 (19)', exact: true });
  assert.equal(await patronChip.count(), 1);
  assert.equal(await page.locator('#patron-code-count').textContent(), '3 patron codes selected.');
  await page.keyboard.press('ArrowDown');
  assert.equal(await patronSearch.getAttribute('aria-activedescendant'), 'patron-code-option-3');
  await page.keyboard.press('Escape');
  assert.equal(await patronSearch.getAttribute('aria-expanded'), 'false');
  await verifyPickerDismissal(page, patronSearch);
  await patronChip.click();
  await patronSearch.fill('Walk-in card 19');
  await patronOption.click();
  assert.equal(await patronChip.count(), 1);
  await patronChip.click();
  await summary.click();
  await assertBrowsingIsClean();
  return { materials, patrons, partialWheel: { materials: clippedMaterials, patrons: clippedPatrons } };
}

async function pickerPaint(option, screenshot) {
  return option.evaluate(async (node, png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);

    const luminance = (pixels, offset) => [0.2126, 0.7152, 0.0722].reduce((total, weight, channel) => {
      const value = pixels[offset + channel] / 255;
      return total + weight * (value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    }, 0);
    const ratio = (first, second) => (Math.max(first, second) + .05) / (Math.min(first, second) + .05);
    // Chromium can paint a text backplate that differs from the row background.
    const label = document.createRange();
    label.selectNodeContents(node.firstChild);
    const text = label.getBoundingClientRect();
    const pixels = context.getImageData(Math.ceil(text.left), Math.ceil(text.top),
      Math.floor(text.right) - Math.ceil(text.left), Math.floor(text.bottom) - Math.ceil(text.top)).data;
    const counts = new Map();
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const light = luminance(pixels, offset);
      counts.set(light, (counts.get(light) || 0) + 1);
    }
    const samples = [...counts.entries()].sort((first, second) => second[1] - first[1]);
    const background = samples[0][0];
    const readablePixels = samples.filter(([light]) => ratio(light, background) >= 4.5)
      .reduce((total, [, count]) => total + count, 0);

    const row = node.getBoundingClientRect();
    const stripWidth = 16;
    const edge = context.getImageData(Math.floor(row.left + row.width / 2) - stripWidth / 2,
      Math.ceil(row.top), stripWidth, 8).data;
    const lightAt = (x, y) => luminance(edge, (y * stripWidth + x) * 4);
    // Measure a continuous inset outline against the adjacent row fill.
    const outlineContrast = Math.max(...Array.from({ length: 5 }, (_, y) => Math.min(
      ...Array.from({ length: stripWidth }, (_, x) => ratio(lightAt(x, y + 1), lightAt(x, 7))))));
    return { background, readablePixels, outlineContrast };
  }, screenshot.toString('base64'));
}

async function verifyForcedColorPickers(page, scan, artifacts) {
  const results = [];
  await openPatronCodeConfiguration(page);
  for (const [width, height] of [[320, 760], [1280, 900]]) {
    await page.setViewportSize({ width, height });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme, forcedColors: 'active' });
      assert.equal(await page.evaluate(() => matchMedia('(forced-colors: active)').matches), true);
      for (const [input, term, id, materialSelected] of [
        ['promotion-toms-search', 'MT49', 'promotion-tom-option-mt49', false],
        ['promotion-toms-search', 'EBK', 'promotion-tom-option-ebk', true],
        ['patron-code-picker', 'Walk-in card 19', 'patron-code-option-19']
      ]) {
        const search = page.locator(`#${input}`);
        const option = page.locator(`#${id}`);
        for (const keyboard of [true, false]) {
          const name = `picker-${width}-${colorScheme}-${id}-${keyboard ? 'keyboard' : 'hover'}`;
          await search.click();
          await search.fill(term);
          if (keyboard) {
            await page.mouse.move(0, 0);
            await search.press('ArrowDown');
          } else {
            await option.hover();
          }
          assert.equal(await search.getAttribute('aria-activedescendant'), keyboard ? id : null, name);
          assert.equal(await option.evaluate(node => node.matches(':hover')), !keyboard, name);
          assert.equal(await option.getAttribute('aria-selected'), String(materialSelected ?? keyboard), name);
          const screenshot = await page.screenshot({ scale: 'css' });
          const file = `${name}.png`;
          await fs.writeFile(path.join(artifacts, file), screenshot);
          const paint = await pickerPaint(option, screenshot);
          assert.equal(paint.background > .5, colorScheme === 'light', `${name}: ${JSON.stringify(paint)}`);
          assert.ok(paint.readablePixels >= 24, `${name}: rendered label needs readable text: ${JSON.stringify(paint)}`);
          assert.ok(paint.outlineContrast >= 3, `${name}: rendered outline needs 3:1 contrast: ${JSON.stringify(paint)}`);
          if (keyboard) await scan(name);
          results.push({ file, ...paint });
          await search.press('Escape');
        }
      }
    }
  }
  await page.locator('#patron-code-configuration > summary').click();
  assert.equal(await page.locator('#settings-save').isDisabled(), true, 'Highlighting picker options leaves Settings clean.');
  return results;
}

async function verifySimultaneousPickerHighlights(page, artifacts) {
  const results = [];
  for (const forcedColors of ['none', 'active']) {
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme, forcedColors });
      for (const [inputId, term, keyboardCode, hoverCode] of [
        ['promotion-toms-search', 'Material type', 'mt0', 'mt1'],
        ['patron-code-picker', 'Walk-in card 0', '4', '5']
      ]) {
        const material = inputId === 'promotion-toms-search';
        if (!material) await openPatronCodeConfiguration(page);
        const prefix = material ? 'promotion-tom-option-' : 'patron-code-option-';
        const input = page.locator('#' + inputId);
        const keyboard = page.locator('#' + prefix + keyboardCode);
        const hover = page.locator('#' + prefix + hoverCode);
        const selection = page.locator(material ? '#promotion-toms-selection' : '#patron-code-selection');
        const before = JSON.parse(await selection.inputValue());
        await input.click();
        await input.fill(term);
        await page.keyboard.press('ArrowDown');
        await hover.hover();
        assert.equal(await input.getAttribute('aria-activedescendant'), prefix + keyboardCode);
        assert.equal(await keyboard.evaluate(node => node.matches(':hover')), false);
        assert.equal(await hover.evaluate(node => node.matches(':hover')), true);
        const outline = row => row.evaluate(node => {
          const style = getComputedStyle(node);
          return style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth);
        });
        const keyboardOutline = await outline(keyboard), hoverOutline = await outline(hover);
        assert.ok(keyboardOutline > hoverOutline, JSON.stringify({ inputId, forcedColors, colorScheme, keyboardOutline, hoverOutline }));
        const file = `simultaneous-${inputId}-${colorScheme}-${forcedColors}.png`;
        const screenshot = await page.screenshot({ scale: 'css' });
        await fs.writeFile(path.join(artifacts, file), screenshot);
        if (forcedColors === 'active') {
          for (const row of [keyboard, hover]) {
            const paint = await pickerPaint(row, screenshot);
            assert.equal(paint.background > .5, colorScheme === 'light', file);
            assert.ok(paint.readablePixels >= 24 && paint.outlineContrast >= 3, JSON.stringify({ file, paint }));
          }
        }
        await page.keyboard.press('Enter');
        assert.deepEqual(new Set(JSON.parse(await selection.inputValue())), new Set([...before, keyboardCode]),
          'Enter selects the keyboard-highlighted row.');
        await page.evaluate(() => window.accessibilitySettings.discardDraft());
        results.push({ file, keyboardOutline, hoverOutline, code: keyboardCode });
      }
    }
  }
  return results;
}

async function verifyPromotionTomLayout(page, scan, captureView, setChoicesAvailable) {
  const editor = page.locator('#excluded-promotion-toms');
  const search = page.getByRole('combobox', { name: 'Search or select material types' });
  const status = page.locator('#promotion-toms-status');
  const scopePicker = page.locator('#settings-scope');
  const measure = () => status.evaluate(control => {
    const help = document.getElementById('promotion-toms-help');
    help.scrollIntoView({ block: 'center' });
    const bounds = node => {
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom,
        left: rect.left, right: rect.right, height: rect.height };
    };
    const paragraph = id => {
      const node = document.getElementById(id);
      const box = node.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = [...range.getClientRects()];
      return { ...bounds(node), lines: lines.length, readable: lines.every(line =>
        line.top >= box.top - 1 && line.bottom <= box.bottom + 1 &&
        line.left >= box.left - 1 && line.right <= box.right + 1 &&
        document.elementFromPoint((line.left + line.right) / 2, (line.top + line.bottom) / 2) === node) };
    };
    return { help: paragraph(help.id), status: paragraph(control.id) };
  });
  const reload = async available => {
    setChoicesAvailable(available);
    await page.locator('#settings-refresh').click();
    await page.waitForFunction(() => window.accessibilitySettings.isReady());
  };
  const results = [];
  await search.press('ArrowDown');
  await page.locator('#promotion-tom-options [role="option"]').first().evaluate(option => { window.priorTomOption = option; });
  for (const { width, height, colorScheme, scope } of [
    { width: 782, height: 1054, colorScheme: 'dark', scope: '2' },
    { width: 390, height: 844, colorScheme: 'dark', scope: '2' },
    { width: 1280, height: 900, colorScheme: 'light', scope: 'system' }
  ]) {
    const name = `promotion-toms-${scope}-${colorScheme}-${width}`;
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    if (await scopePicker.inputValue() !== scope) {
      await scopePicker.selectOption(scope);
      await page.waitForFunction(value => window.accessibilitySettings.currentScope() === value &&
        window.accessibilitySettings.isReady(), scope);
    }
    await page.evaluate(() => window.priorTomOption.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.equal(await page.locator('#settings-save').isDisabled(), true, 'A retired option cannot edit a newer scope.');
    assert.equal(await page.locator('#promotion-tom-options').isHidden(), true);
    assert.equal(await editor.getAttribute('aria-describedby'), 'promotion-toms-help promotion-toms-status');
    assert.equal(await status.getAttribute('role'), 'status');
    await reload(false);
    const unavailable = await measure();
    const unavailableImage = await captureView(`${name}-unavailable`);
    assert.ok(unavailable.status.top >= unavailable.help.bottom,
      `${name}: status must start after the help text: ${JSON.stringify(unavailable)}`);
    assert.ok(unavailable.help.lines > 0 && unavailable.status.lines > 0);
    assert.ok(unavailable.help.readable && unavailable.status.readable, `${name}: every text line must be visible`);
    if (width === 390) assert.ok(unavailable.help.lines > 1 && unavailable.status.lines > 1, `${name}: both paragraphs wrap`);
    assert.equal(await page.locator('#promotion-toms-search').isDisabled(), true);
    assert.equal(await editor.isVisible(), scope === 'system');
    assert.equal(await editor.locator('.settings-picker-remove:disabled').count(), 2);
    if (scope !== 'system') assert.match(await page.locator('#promotion-toms-summary').innerText(), /System level.*2 selected/);
    await scan(`${name}-unavailable`);

    await reload(true);
    const available = await measure();
    const availableImage = await captureView(`${name}-available`);
    assert.equal(await status.textContent(), '');
    assert.equal(available.status.height, 0);
    assert.ok(available.help.lines > 0 && available.help.readable);
    assert.equal(await search.isVisible(), scope === 'system');
    await scan(`${name}-available`);
    results.push({ name, width, height, colorScheme, scope, available, availableImage, unavailable, unavailableImage });
  }
  return results;
}

async function verifyPromotionTomFooter(page, writes, height, index) {
  const before = writes.length;
  const input = page.locator('#promotion-toms-search');
  const selection = page.locator('#promotion-toms-selection');
  const first = 'mt' + index, next = 'mt' + (index + 1);
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const assertActive = async code => {
    assert.equal(await input.evaluate(node => document.activeElement === node), true);
    assert.equal(await input.getAttribute('aria-expanded'), 'true');
    assert.equal(await input.getAttribute('aria-activedescendant'), 'promotion-tom-option-' + code, `390x${height} ${code}`);
    const active = page.locator('#promotion-tom-options [data-active]');
    assert.equal(await active.getAttribute('data-tom-code'), code);
    const row = await pickerOptionGeometry(active);
    assert.ok(row.midpoint > row.listTop && row.midpoint < row.listBottom, JSON.stringify(row));
  };
  await page.setViewportSize({ width: 390, height });
  await page.locator('#settings-scroll').evaluate(pane => { pane.scrollTop = 0; });
  await frames();
  assert.equal((await assertHiddenSettingsFooter(page)).bounded, true);
  assert.equal(await page.evaluate(() => window.accessibilitySettings.isDirty()), false);
  await page.locator('#auto-promote').focus();
  await page.keyboard.press('Tab');
  assert.equal(await input.evaluate(node => document.activeElement === node), true);
  await page.keyboard.type('Material type');
  for (let step = 0; step <= index; step++) await page.keyboard.press('ArrowDown');
  await assertActive(first);
  await page.keyboard.press('Enter');
  await frames();
  assert.deepEqual(JSON.parse(await selection.inputValue()), ['aeb', 'ebk', first]);
  await assertActive(first);
  const dirty = await pickerGeometry(page, { selector: '#promotion-toms-search' });
  assert.equal(dirty.bounded, height !== 350);
  await page.keyboard.press('ArrowDown');
  await assertActive(next);
  await page.keyboard.press('Enter');
  assert.deepEqual(JSON.parse(await selection.inputValue()), ['aeb', 'ebk', first, next]);
  await assertActive(next);

  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await frames();
  assert.deepEqual(JSON.parse(await selection.inputValue()), ['aeb', 'ebk']);
  assert.equal((await assertHiddenSettingsFooter(page)).bounded, true);
  await assertActive(first);
  if (dirty.bounded) {
    // Place the focus outline just inside the future pane. The list still needs its own clearance.
    await input.evaluate((node, bottom) => {
      const style = getComputedStyle(node);
      const outline = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      node.closest('#settings-scroll').scrollTop += Math.ceil(node.getBoundingClientRect().bottom + outline - bottom);
    }, dirty.pane.bottom);
    await page.keyboard.press('Enter');
    await frames();
    await assertActive(first);
    await pickerGeometry(page, { selector: '#promotion-toms-search' });
    await page.keyboard.press('Enter');
    await frames();
    await assertHiddenSettingsFooter(page);
    await assertActive(first);
  }
  await input.fill('');
  await page.keyboard.press('Escape');
  assert.equal(writes.length, before);
}

async function verifyPromotionTomRapidSelection(page, writes, height) {
  const before = writes.length;
  const input = page.locator('#promotion-toms-search');
  const list = page.locator('#promotion-tom-options');
  const selection = page.locator('#promotion-toms-selection');
  await page.setViewportSize({ width: 390, height });
  await page.locator('#settings-scroll').evaluate(pane => { pane.scrollTop = 0; });
  await page.locator('#auto-promote').focus();
  await page.keyboard.press('Tab');
  await input.fill('Material type');
  await input.evaluate(async node => {
    // Select consecutive rows before Chromium delivers the first list scroll.
    const options = document.getElementById(node.getAttribute('aria-controls'));
    const scrolled = new Promise(resolve => options.addEventListener('scroll', resolve, { once: true }));
    for (const key of [...Array(8).fill('ArrowDown'), 'Enter', 'ArrowDown', 'Enter']) {
      node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
    if (!options.scrollTop) throw new Error('Consecutive selections must reach a scrolled row.');
    await scrolled;
  });
  const expected = ['aeb', 'ebk', 'mt7', 'mt8'];
  assert.deepEqual(JSON.parse(await selection.inputValue()), expected);
  assert.equal(await input.getAttribute('aria-activedescendant'), 'promotion-tom-option-mt8');
  const dirty = await pickerGeometry(page, { selector: '#promotion-toms-search' });

  if (dirty.bounded) {
    // Moving the input to the middle of the pane reduces list space independently of selection.
    const offset = await list.evaluate(node => node.scrollTop);
    await input.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await page.waitForFunction(() => !document.getElementById('promotion-toms-search').hasAttribute('aria-activedescendant'),
      undefined, { timeout: 5000 });
    assert.equal(await input.getAttribute('aria-expanded'), 'true');
    assert.equal(await list.evaluate(node => node.scrollTop), offset);
    await page.keyboard.press('ArrowDown');
    assert.equal(await input.getAttribute('aria-activedescendant'), 'promotion-tom-option-mt0');
  }

  // A subsequent list scroll owns its position, even if Enter beats the scroll event.
  await list.evaluate(async options => {
    const scrolled = new Promise(resolve => options.addEventListener('scroll', resolve, { once: true }));
    options.scrollTop = options.scrollHeight;
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await scrolled;
  });
  assert.equal(await input.getAttribute('aria-activedescendant'), null);
  assert.equal(await list.evaluate(node => node.scrollTop + node.clientHeight === node.scrollHeight), true);
  assert.deepEqual(JSON.parse(await selection.inputValue()), expected);
  await page.keyboard.press('ArrowUp');
  assert.equal(await input.getAttribute('aria-activedescendant'), 'promotion-tom-option-mt49');
  await page.evaluate(bounded => {
    if (bounded) document.getElementById('settings-scroll').scrollTop = 0;
    else window.scrollTo(0, 0);
  }, dirty.bounded);
  await list.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await input.getAttribute('aria-activedescendant'), null);
  await page.keyboard.press('Enter');
  assert.deepEqual(JSON.parse(await selection.inputValue()), expected);
  assert.equal(writes.length, before);
  await page.evaluate(() => window.accessibilitySettings.discardDraft());
}

async function verifyPromotionTomScrollOrder(page, writes) {
  const before = writes.length;
  const input = page.locator('#promotion-toms-search');
  const list = page.locator('#promotion-tom-options');
  await page.setViewportSize({ width: 390, height: 420 });
  for (const immediate of [true, false]) {
    await input.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await input.fill('Material type');
    for (let step = 0; step < 8; step++) await page.keyboard.press('ArrowDown');
    const option = list.locator('#promotion-tom-option-mt7');
    const initial = await pickerOptionGeometry(option);
    assert.equal(await input.getAttribute('aria-activedescendant'), 'promotion-tom-option-mt7');
    assert.ok(initial.scrollTop >= initial.height && initial.midpoint + initial.height > initial.listBottom);
    // Queue a pane scroll that will grow the list, then scroll the active midpoint out
    // of the current list. Enter must ignore that row on either side of event delivery.
    await input.evaluate(async (node, immediate) => {
      const options = document.getElementById(node.getAttribute('aria-controls'));
      const row = options.querySelector('[data-active]');
      const scrolled = new Promise(resolve => options.addEventListener('scroll', resolve, { once: true }));
      node.scrollIntoView({ block: 'end' });
      options.scrollTop -= row.getBoundingClientRect().height;
      if (immediate) node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await scrolled;
    }, immediate);
    if (!immediate) await page.keyboard.press('Enter');
    assert.equal(await input.getAttribute('aria-activedescendant'), null);
    const grown = await pickerOptionGeometry(option);
    assert.ok(initial.midpoint + initial.scrollTop - grown.scrollTop > initial.listBottom);
    assert.ok(grown.midpoint > grown.listTop && grown.midpoint < grown.listBottom);
    assert.deepEqual(JSON.parse(await page.locator('#promotion-toms-selection').inputValue()), ['aeb', 'ebk']);
    await page.keyboard.press('Escape');
  }
  assert.equal(writes.length, before);
}

async function verifyPromotionTomPendingScroll(page, writes) {
  const before = writes.length;
  await assertHiddenSettingsFooter(page);
  await page.locator('#settings-scroll').evaluate(pane => { pane.scrollTop = 0; });
  await page.locator('#promotion-toms-search').evaluate(async input => {
    // Keep the scroll from revealing the input pending until Enter shows the footer.
    const scrolled = new Promise(resolve => window.addEventListener('scroll', resolve, { once: true }));
    input.focus({ preventScroll: true });
    input.value = 'MT49';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    for (const key of ['ArrowDown', 'Enter']) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
    await scrolled;
  });
  const dirty = await pickerGeometry(page, { selector: '#promotion-toms-search' });
  assert.equal(dirty.bounded, false);
  assert.equal(await page.locator('#promotion-toms-search').getAttribute('aria-activedescendant'), 'promotion-tom-option-mt49');
  assert.equal(writes.length, before);
  await page.evaluate(() => window.accessibilitySettings.discardDraft());
}

async function verifyPromotionTomEnter(page, writes) {
  const search = page.getByRole('combobox', { name: 'Search or select material types' });
  const options = page.locator('#promotion-tom-options');
  const save = page.locator('#settings-save');
  const checkedCodes = () => page.locator('#promotion-toms-chips [data-tom-code]')
    .evaluateAll(chips => chips.map(chip => chip.dataset.tomCode));
  const settled = () => page.waitForFunction(() => window.accessibilitySettings.isReady() &&
    document.getElementById('settings-save-title').textContent === 'No unsaved changes');
  await page.locator('#settings-form').evaluate(form => {
    window.settingsSubmissions = 0;
    form.addEventListener('submit', () => window.settingsSubmissions++);
  });
  const results = [];
  const paneScroll = {};
  for (const [name, editor, value] of [
    ['clean', null, null],
    ['workflow', page.locator('#suggestion-limit'), '29'],
    ['exclusions', null, null],
    ['patron', page.locator('#patron-success-message'), 'Your suggestion has been received.']
  ]) {
    if (editor) {
      await page.locator(name === 'workflow' ? '#settings-nav-workflow' : '#settings-nav-patron').click();
      await editor.fill(value);
    }
    await page.locator('#settings-nav-workflow').click();
    if (name === 'workflow') {
      const selection = await pickerSelections(page);
      const before = writes.length;
      const submissions = await page.evaluate(() => window.settingsSubmissions);
      await search.fill('');
      await verifyPartiallyClippedPickerEnter(page, search);
      await search.click();
      await dragPickerScrollbar(page, search, options.locator('#promotion-tom-option-mt49'));
      assert.equal(await options.locator('#promotion-tom-option-ebk').getAttribute('aria-selected'), 'true');
      paneScroll.materials = await wheelSettingsWhileHoldingPickerThumb(page, search, 'promotion-tom-option-ebk');
      assert.equal(await options.locator('#promotion-tom-option-ebk').getAttribute('aria-selected'), 'false');
      await page.keyboard.press('Enter');
      await openPatronCodeConfiguration(page);
      const codeSearch = page.locator('#patron-code-picker');
      await verifyPartiallyClippedPickerEnter(page, codeSearch);
      await codeSearch.click();
      await dragPickerScrollbar(page, codeSearch, page.locator('#patron-code-option-19'));
      paneScroll.patrons = await wheelSettingsWhileHoldingPickerThumb(page, codeSearch, 'patron-code-option-3');
      await page.locator('#patron-codes-editor [data-code-id="3"] button').click();
      assert.deepEqual(await pickerSelections(page), selection);
      assert.equal(await editor.inputValue(), value, 'Picker browsing preserves the weekly limit draft.');
      assert.equal(await page.evaluate(() => window.settingsSubmissions), submissions);
      assert.equal(writes.length, before);
    }
    await search.fill('EBOOK');
    if (name === 'exclusions') await options.locator('[data-tom-code="ebk"]').click();
    const selected = await checkedCodes();
    assert.deepEqual(selected, ['clean', 'workflow'].includes(name) ? ['aeb', 'ebk'] : ['aeb']);
    assert.equal(await save.isEnabled(), name !== 'clean');
    const before = writes.length, submissions = await page.evaluate(() => window.settingsSubmissions);
    await search.scrollIntoViewIfNeeded();
    await search.press('Enter');
    assert.equal(await page.evaluate(() => window.settingsSubmissions), submissions, name);
    assert.equal(writes.length, before, name);
    assert.equal(await search.evaluate(input => input === document.activeElement && input.matches(':focus-visible')), true);
    assert.equal(await search.inputValue(), 'EBOOK');
    assert.equal(await options.getByRole('option').count(), 1);
    assert.deepEqual(await checkedCodes(), selected);
    assert.equal(await page.locator('#promotion-toms-count').textContent(), `· ${selected.length} selected`);
    assert.equal(await page.locator('#settings-scope').inputValue(), 'system');
    assert.equal(await page.locator('#settings-save-scope').textContent(), 'System level');
    assert.equal(await page.locator('#settings-nav-workflow').getAttribute('aria-selected'), 'true');
    assert.equal(await save.isEnabled(), name !== 'clean');
    if (editor) assert.equal(await editor.inputValue(), value);
    if (name !== 'clean') {
      await save.click();
      await settled();
      assert.equal(writes.length, before + 1);
      const payload = writes.at(-1);
      assert.equal(payload.orgId, 'system');
      assert.deepEqual(payload.workflow.excludedPromotionToms, name === 'exclusions' ? selected : undefined);
      assert.equal(payload.workflow.allowedPatronCodeIds, undefined);
      if (name === 'workflow') assert.equal(payload.workflow.suggestionLimit, Number(value));
      if (name === 'patron') assert.equal(payload.patron.successMessage, value);
      await page.locator('#settings-refresh').click();
      await settled();
      assert.deepEqual(await checkedCodes(), selected);
      if (editor) assert.equal(await editor.inputValue(), value);
    }
    results.push(name);
  }
  const limit = page.locator('#suggestion-limit');
  const before = writes.length;
  await limit.fill('30');
  assert.equal(await save.isEnabled(), true);
  await limit.press('Enter');
  await settled();
  assert.equal(writes.length, before + 1);
  assert.equal(writes.at(-1).workflow.suggestionLimit, 30);
  return { cases: results, paneScroll };
}

async function verifyEligibilitySwitchDraft(page, writes) {
  const enabled = page.locator('#patron-code-eligibility-enabled');
  const summary = page.locator('#patron-code-configuration > summary');
  const count = page.locator('#patron-code-configuration-count');
  const save = page.locator('#settings-save');
  const settled = () => page.waitForFunction(() => window.accessibilitySettings.isReady() &&
    document.getElementById('settings-save-title').textContent === 'No unsaved changes');
  const saveEligibility = async checked => {
    const before = writes.length;
    await save.click();
    await settled();
    assert.equal(writes.length, before + 1);
    assert.equal(writes.at(-1).workflow.patronCodeEligibilityEnabled, checked);
    assert.equal(await enabled.isChecked(), checked);
  };

  await enabled.check();
  await saveEligibility(true);
  await enabled.uncheck();
  assert.match(await summary.innerText(), /Unsaved changes/);
  assert.match(await count.innerText(), /2 allowed patron codes configured.*Restriction disabled/);
  await enabled.check();
  assert.equal(await summary.isHidden(), true);
  assert.equal(await save.isDisabled(), true);

  await enabled.uncheck();
  assert.match(await summary.innerText(), /Unsaved changes/);
  await decideConfirmation(page, () => page.locator('#settings-discard').click(), dialog => dialog.accept());
  await settled();
  assert.equal(await enabled.isChecked(), true);
  assert.equal(await summary.isHidden(), true);
  assert.equal(await save.isDisabled(), true);

  await enabled.uncheck();
  await saveEligibility(false);
  assert.doesNotMatch(await summary.innerText(), /Unsaved changes/);
  assert.match(await count.innerText(), /2 allowed patron codes configured.*Restriction disabled/);
}

async function verifyCssZoomPickerSelection(page) {
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  try {
    await page.locator('#patron-code-eligibility-enabled').check();
    for (const [input, term, activeId, chip] of [
      ['patron-code-picker', 'Visitor', 'patron-code-option-3', '#patron-codes-editor [data-code-id="3"]'],
      ['promotion-toms-search', 'Material type 0', 'promotion-tom-option-mt0', '#promotion-toms-chips [data-tom-code="mt0"]']
    ]) {
      const picker = page.locator(`#${input}`);
      await picker.fill(term);
      await picker.press('ArrowDown');
      assert.equal(await picker.getAttribute('aria-activedescendant'), activeId);
      await picker.press('Enter');
      assert.equal(await page.locator(chip).count(), 1, `${input} commits the visible option at 200% CSS zoom`);
      await picker.press('Escape');
    }
  } finally {
    await page.evaluate(() => {
      document.documentElement.style.zoom = '';
      return window.accessibilitySettings.discardDraft();
    });
  }
}

async function verifyWrappedPickerOptions(page) {
  const results = [];
  try {
    await openPatronCodeConfiguration(page);
    for (const [input, term, activeId, chip] of [
      ['promotion-toms-search', 'Material type 47', 'promotion-tom-option-mt47', '#promotion-toms-chips [data-tom-code="mt47"]'],
      ['patron-code-picker', 'Walk-in card 18', 'patron-code-option-18', '#patron-codes-editor [data-code-id="18"]']
    ]) {
      const picker = page.locator('#' + input);
      await picker.fill(term);
      const before = await settingsLayout(page);
      await picker.press('ArrowDown');
      assert.equal(await picker.getAttribute('aria-activedescendant'), activeId);
      const row = await pickerOptionGeometry(page.locator('#' + activeId));
      assert.ok(row.height > 2 * (row.listBottom - row.listTop), JSON.stringify(row));
      assert.ok(row.midpoint > row.listTop && row.midpoint < row.listBottom, JSON.stringify(row));
      const after = await settingsLayout(page);
      assert.deepEqual([after.settingsY, after.pageY], [before.settingsY, before.pageY]);
      await picker.press('Enter');
      assert.equal(await page.locator(chip).count(), 1, input);
      results.push({ input, ...row });
    }
    return results;
  } finally {
    await page.evaluate(() => window.accessibilitySettings.discardDraft());
  }
}

async function verifyCompactEligibility(page, captureView, scan) {
  const geometry = await page.locator('.settings-suggestion-limit').evaluate(grid => {
    const number = grid.querySelector('#suggestion-limit'), message = grid.querySelector('#suggestion-limit-message');
    const limit = number.getBoundingClientRect(), text = message.getBoundingClientRect();
    return { rows: message.rows, resize: getComputedStyle(message).resize, gap: text.left - limit.right,
      stacked: text.top >= limit.bottom && Math.abs(limit.left - text.left) <= 1,
      wide: innerWidth > 760 && grid.closest('.settings-panel').clientWidth >= 608,
      textareaWidth: text.width, numberWidth: limit.width };
  });
  assert.equal(geometry.rows, 2);
  assert.equal(geometry.resize, 'vertical');
  if (geometry.wide) {
    assert.ok(!geometry.stacked && geometry.gap >= 0 && geometry.gap < 48 && geometry.textareaWidth > geometry.numberWidth,
      JSON.stringify(geometry));
  } else assert.equal(geometry.stacked, true, JSON.stringify(geometry));
  const eligibility = page.locator('#patron-code-eligibility-enabled');
  const disclosure = page.locator('#patron-code-configuration');
  const summary = disclosure.locator('summary');
  const picker = page.locator('#patron-code-picker');
  const message = page.locator('#patron-code-eligibility-message');
  const count = page.locator('#patron-code-configuration-count');
  assert.equal(await eligibility.isChecked(), false);
  assert.equal(await picker.isHidden(), true);
  assert.match(await count.innerText(), /2 allowed patron codes configured.*Restriction disabled/);
  await eligibility.evaluate(input => input.closest('fieldset.settings-eligibility').scrollIntoView({ block: 'center' }));
  await captureView('submission-eligibility-disabled');
  await summary.press('Enter');
  assert.equal(await picker.isVisible(), true);
  assert.equal(await eligibility.isChecked(), false);
  const before = await message.inputValue();
  await message.fill('Draft eligibility message');
  await summary.press('Space');
  assert.equal(await picker.isHidden(), true);
  assert.match(await summary.innerText(), /Unsaved changes/);
  await summary.press('Enter');
  assert.equal(await message.inputValue(), 'Draft eligibility message');
  assert.equal(await page.locator('#patron-codes-editor li').count(), 2);
  await message.fill(before);
  await summary.press('Space');
  await eligibility.press('Space');
  assert.equal(await summary.isHidden(), true);
  assert.equal(await picker.isVisible(), true);
  await picker.scrollIntoViewIfNeeded();
  await captureView('submission-eligibility-enabled');
  await picker.fill('Visitor');
  await picker.press('ArrowDown');
  await pickerGeometry(page);
  await picker.press('Escape');
  await scan('submission-eligibility-enabled');
  await eligibility.press('Space');
  assert.equal(await picker.isHidden(), true);
  assert.equal(await page.locator('#settings-save').isDisabled(), true);
  return geometry;
}

async function verifyFocusAfterFooterGrowth(page, prove, scan) {
  await page.locator('#settings-nav-workflow').click();
  const checkbox = page.getByRole('checkbox', { name: 'Let patrons decline automatic holds', exact: true });
  const initial = await checkbox.isChecked();
  await checkbox.focus();
  await checkbox.evaluate(node => {
    const pane = node.closest('#settings-scroll');
    pane.scrollTop += node.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom + 10;
  });
  const before = await assertHiddenSettingsFooter(page);
  assert.ok(before.bounded && !before.pageScrolls && Math.abs(before.pane.bottom - before.innerHeight) <= 1,
    JSON.stringify(before));
  const focused = await focusProof(checkbox);
  assert.ok(focused.active && focused.fullVertical && before.pane.bottom - focused.bounds.bottom <= 11,
    'The focused checkbox starts fully visible near the lower edge of the pane.');

  await page.keyboard.press('Space');
  const after = await prove(checkbox);
  assert.equal(after.fullVertical, true, 'The first Space keeps the whole focus outline above the footer.');
  const shrunk = await settingsLayout(page);
  assertBoundedSettings(shrunk);
  assert.ok(shrunk.footer.height > 0 && Math.abs(before.pane.height - shrunk.pane.height - shrunk.footer.height) <= 1);
  assert.equal(await checkbox.isChecked(), !initial);

  await page.keyboard.press('Space');
  assert.equal(await checkbox.isChecked(), initial, 'A second Space toggles the same checkbox.');
  const restored = await assertHiddenSettingsFooter(page);
  assert.equal(restored.pane.height, before.pane.height);
  assert.equal(await checkbox.evaluate(node => node === document.activeElement), true);
  assert.ok(await checkbox.evaluate((node, scroll) => {
    const pane = node.closest('#settings-scroll');
    return Math.abs(pane.scrollTop - Math.min(scroll, pane.scrollHeight - pane.clientHeight)) <= 1;
  }, shrunk.settingsY), 'Reverting the final edit keeps the editor scroll position within its new range.');
  await scan('workflow-checkbox-after-toggle');
  await page.locator('#settings-nav-start').click();
}

async function verifyShortFooterFocus(page, prove, scan) {
  const viewport = page.viewportSize();
  const discard = () => page.evaluate(() => window.accessibilitySettings.discardDraft());
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await page.setViewportSize({ width: 390, height: 524 });
  await page.locator('#settings-nav-patron').click();
  await page.locator('#patron-login-note').fill('A library-specific draft');
  await page.keyboard.press('Tab');
  const comparison = page.locator('[data-setting-key="loginNote"] .settings-system-comparison summary');
  await prove(comparison);
  const disclosureLayout = await settingsLayout(page);
  assert.ok(disclosureLayout.pane.bottom <= disclosureLayout.footer.top + 1, JSON.stringify(disclosureLayout));
  const comparisonOpen = () => comparison.evaluate(summary => summary.parentElement.open);
  await page.keyboard.press('Enter');
  assert.equal(await comparisonOpen(), true);
  await page.keyboard.press('Space');
  assert.equal(await comparisonOpen(), false);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator('#patron-login-note').evaluate(note => note === document.activeElement), true);
  await frames();
  await comparison.evaluate(node => {
    const pane = node.closest('#settings-scroll'), bounded = getComputedStyle(pane).overflowY === 'auto';
    const owner = bounded ? pane : document.scrollingElement;
    owner.scrollTop += node.getBoundingClientRect().bottom - (bounded ? pane.getBoundingClientRect().bottom : innerHeight) + 2;
  });
  const disclosure = await comparison.boundingBox();
  await page.mouse.move(disclosure.x + disclosure.width / 2, disclosure.y + disclosure.height / 2);
  await page.mouse.down();
  await frames();
  assert.deepEqual(await comparison.boundingBox(), disclosure, 'Pointer focus leaves the disclosure in place until release.');
  assert.equal(await comparison.evaluate(node => node === document.activeElement), true);
  await page.mouse.up();
  assert.equal(await comparisonOpen(), true);
  await scan('short-viewport-system-value');
  await discard();

  await page.setViewportSize({ width: 390, height: 389 });
  await page.locator('#settings-nav-templates').click();
  await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').press('Enter');
  const body = page.locator('#email-submit-body');
  await body.focus();
  await page.keyboard.press('Control+End');
  assert.equal((await focusProof(body)).caret?.visible, true);
  const bodyTrigger = page.getByRole('button', { name: 'Insert placeholder into Submission confirmation Body', exact: true });
  await bodyTrigger.press('Enter');
  const editorScroll = () => body.evaluate(node => [node.scrollTop, node.scrollLeft]);
  const beforeInsertion = await editorScroll();
  await page.locator('#email-submit-body-placeholders [data-placeholder-key="title"]').press('Enter');
  const proof = await prove(body);
  assert.ok(proof.caret?.visible && proof.caret.top + proof.caret.height <= proof.limits.bottom, JSON.stringify(proof));
  const inserted = shortTemplateBody + '{{title}}';
  assert.equal(await body.inputValue(), inserted);
  assert.deepEqual(await body.evaluate(node => [node.selectionStart, node.selectionEnd]), [inserted.length, inserted.length]);
  assert.deepEqual(await editorScroll(), beforeInsertion);
  await page.keyboard.press('Control+Z');
  assert.equal(await body.inputValue(), shortTemplateBody);
  await page.keyboard.press('Control+Shift+Z');
  assert.equal(await body.inputValue(), inserted);
  await scan('short-viewport-template-caret');
  await discard();

  await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').press('Enter');
  await body.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' typed');
  assert.equal((await prove(body)).caret?.visible, true, 'Ordinary typing keeps the short-window Body caret visible.');
  assert.equal(await body.inputValue(), shortTemplateBody + ' typed');
  await scan('short-viewport-template-typing');
  await discard();

  await page.setViewportSize({ width: 390, height: 370 });
  await page.locator('#settings-nav-patron').click();
  const note = page.locator('#patron-login-note');
  await note.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('First line');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second line');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Third line');
  assert.equal((await prove(note)).caret?.visible, true, 'Multiline Login note typing keeps the caret visible.');
  assert.equal(await note.inputValue(), 'First line\nSecond line\nThird line');
  await scan('short-viewport-login-note-typing');
  await discard();

  await page.setViewportSize({ width: 390, height: 360 });
  await page.locator('#settings-nav-templates').click();
  await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').press('Enter');
  await bodyTrigger.press('Enter');
  assert.equal(await page.locator('#email-submit-body-placeholders').evaluate(node => node.matches(':popover-open')), true);
  await page.keyboard.press('Escape');
  assert.equal((await prove(bodyTrigger)).fullVertical, true, 'Escape restores the visible picker trigger and its outline.');
  await scan('short-viewport-picker-escape');

  await page.setViewportSize({ width: 390, height: 300 });
  await page.locator('#settings-nav-staff').click();
  await page.waitForFunction(() => document.getElementById('staff-roster-counts').textContent.includes('1 active account') &&
    !document.getElementById('staff-access-status').textContent);
  const row = page.locator('.settings-staff-row');
  await row.locator('.settings-staff-summary').press('Enter');
  await page.keyboard.press('Tab');
  const email = row.getByLabel(/^Email address/);
  await prove(email);
  // Place the clean editor at the bottom before typing, as a user can by scrolling.
  await email.evaluate(node => window.scrollBy({ top: node.getBoundingClientRect().bottom - innerHeight + 9, behavior: 'instant' }));
  assert.equal((await focusProof(email)).fullVertical, true);
  assert.equal(await row.getByText('Unsaved changes').isHidden(), true);
  await page.keyboard.type('x');
  const rosterFocus = await prove(email);
  const shortRosterLayout = await settingsLayout(page);
  assert.ok(!shortRosterLayout.bounded && shortRosterLayout.pageScrolls, JSON.stringify(shortRosterLayout));
  assert.equal(rosterFocus.fullVertical, true);
  assert.equal(await row.getByText('Unsaved changes').isVisible(), true);
  const revealedScroll = await page.evaluate(() => scrollY);
  await page.mouse.wheel(0, -12);
  await page.waitForFunction(previous => scrollY < previous, revealedScroll);
  const manualScroll = await page.evaluate(() => scrollY);
  await page.keyboard.type('y');
  await frames();
  assert.equal(await page.evaluate(() => scrollY), manualScroll, 'Later typing preserves deliberate page scrolling.');
  await scan('short-viewport-first-roster-edit');
  await discard();
  await page.setViewportSize(viewport);
}

async function assertVisibleWithoutScrolling(control) {
  const feedback = await control.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    return { id: node.id, visible: bounds.width > 0 && bounds.height > 0 && bounds.left >= 0 && bounds.right <= innerWidth &&
      bounds.top >= 0 && bounds.bottom <= innerHeight && node.contains(hit),
      top: bounds.top, bottom: bounds.bottom };
  });
  assert.ok(feedback.visible, `Expected visible feedback or reload without scrolling: ${JSON.stringify(feedback)}`);
}

async function verifyShortFooterOutcomes(page, pointerClick, prove, scan, writes, beforeLibraryRead, evidence) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 325 });
  await page.locator('#settings-nav-patron').click();
  const loginNote = page.locator('#patron-login-note');
  const formNote = page.locator('#patron-suggestion-form-note');
  const formDraft = 'Suggestions can take a few days to review.';
  const correctedLoginNote = 'Bring your library card to sign in.';
  const save = page.locator('#settings-save');
  const feedback = page.locator('#settings-message');
  const detail = page.locator('#settings-save-detail');
  const refresh = page.locator('#settings-refresh');
  const before = writes.length;
  await loginNote.fill(rejectedLoginNote);
  await formNote.fill(formDraft);
  const layout = await settingsLayout(page);
  assert.ok(!layout.bounded && layout.pageScrolls, JSON.stringify(layout));

  const [rejection] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/asap/staff/settings') && response.request().method() === 'POST'),
    save.press('Enter')
  ]);
  assert.equal(rejection.status(), 400);
  await page.waitForFunction(message => document.getElementById('settings-message').textContent === message, loginNoteError);
  assert.equal((await prove(save)).fullVertical, true);
  assert.equal(await detail.textContent(), loginNoteError);
  await assertVisibleWithoutScrolling(detail);
  assert.equal(await page.locator('#settings-save-title').isVisible(), true);
  assert.equal(writes.length, before + 1);
  assert.equal(await loginNote.inputValue(), rejectedLoginNote);
  assert.equal(await formNote.inputValue(), formDraft);
  await scan('short-viewport-save-rejection');

  await loginNote.fill(correctedLoginNote);
  await pointerClick(save);
  await page.waitForFunction(() => document.getElementById('settings-message').textContent === 'Settings saved.' &&
    document.querySelector('.settings-save-bar').hidden);
  await assertVisibleWithoutScrolling(feedback);
  await assertHiddenSettingsFooter(page);
  assert.equal(await page.locator('#settings-refresh').evaluate(node => node === document.activeElement), true);
  assert.equal(writes.length, before + 2, 'The corrected draft saves on the next click.');
  assert.equal(writes.at(-1).orgId, '2');
  assert.deepEqual(writes.at(-1).patron, { loginNote: correctedLoginNote, suggestionFormNote: formDraft });
  assert.equal(await loginNote.inputValue(), correctedLoginNote);
  assert.equal(await formNote.inputValue(), formDraft);
  await scan('short-viewport-save-success');

  const committedLoginNote = 'Library card sign-in remains available.';
  const refreshError = 'Library settings could not be read.';
  await loginNote.fill(committedLoginNote);
  beforeLibraryRead(() => ({ status: 503, json: { message: refreshError } }));
  try {
    await save.press('Enter');
    await feedback.filter({ hasText: 'Settings saved, but current values could not be refreshed.' }).waitFor();
  } finally {
    beforeLibraryRead(null);
  }
  assert.equal((await prove(refresh)).fullVertical, true);
  assert.ok((await feedback.textContent()).includes(refreshError), 'The saved outcome includes the failed read near Reload.');
  await assertVisibleWithoutScrolling(feedback);
  assert.equal(await save.isDisabled(), true);
  assert.match(await detail.textContent(), /The save committed. Reload current settings/);
  assert.equal(writes.length, before + 3);
  await scan('short-viewport-save-reload-needed');

  const scopeError = 'System settings could not be loaded.';
  await page.route('**/staff/settings?orgId=system', route =>
    route.fulfill({ status: 503, json: { message: scopeError } }), { times: 1 });
  const scope = page.locator('#settings-scope');
  await scope.selectOption('system');
  await feedback.filter({ hasText: scopeError }).waitFor();
  assert.equal(await scope.inputValue(), '2');
  const accessibleText = async () => {
    const { nodes } = await evidence.send('Accessibility.getFullAXTree');
    return nodes.filter(node => !node.ignored && node.role.value === 'StaticText').map(node => node.name.value).join(' ');
  };
  const recovery = await accessibleText();
  assert.ok(recovery.includes(refreshError), 'The refresh failure remains accessible after the scope announcement.');
  assert.ok(recovery.includes('The save committed. Reload current settings before editing again.'));
  assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), true);
  await refresh.focus();
  const actions = [save, page.locator('#settings-discard')];
  for (const action of actions) {
    assert.equal(await action.evaluate(button => Boolean(button.closest('[inert]'))), true);
    await action.evaluate(button => button.focus());
    assert.equal(await refresh.evaluate(button => button === document.activeElement), true);
  }

  await page.setViewportSize({ width: 390, height: 260 });
  const retryRead = Promise.withResolvers();
  const retryError = 'The library settings reload could not be completed.';
  beforeLibraryRead(() => retryRead.promise);
  try {
    await page.keyboard.press('Enter');
    await page.locator('#settings-refresh:disabled').waitFor();
    retryRead.resolve({ status: 503, json: { message: retryError } });
    await feedback.filter({ hasText: retryError }).waitFor();
    await page.locator('#settings-refresh:not(:disabled)').waitFor();
    assert.equal((await prove(refresh)).fullVertical, true, 'A failed keyboard reload returns visible focus to Reload.');
    await scan('short-viewport-reload-failure-focus');
  } finally {
    retryRead.resolve();
    beforeLibraryRead(null);
    await page.setViewportSize({ width: 390, height: 325 });
  }

  await refresh.press('Enter');
  await page.waitForFunction(() => window.accessibilitySettings.isReady());
  assert.equal(await feedback.textContent(), '');
  assert.equal(await detail.textContent(), '');
  assert.equal(writes.length, before + 3, 'Reload recovers without replaying the committed Save.');
  assert.equal(await loginNote.inputValue(), committedLoginNote);
  await assertHiddenSettingsFooter(page);
  const recovered = await accessibleText();
  assert.ok(!recovered.includes(refreshError) && !recovered.includes(retryError) && !recovered.includes('The save committed.'));
  assert.equal(await loginNote.isEditable(), true);
  for (const action of actions) {
    assert.equal(await action.evaluate(button => Boolean(button.closest('[inert]'))), false);
  }

  const reset = async () => {
    await pointerClick(page.locator('#settings-reset-trigger'));
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/asap/staff/settings/reset' &&
        response.request().method() === 'POST'),
      decideConfirmation(page, () => pointerClick(page.locator('#settings-reset')), async dialog => {
        assert.match(await page.locator('#confirmation-title').innerText(), /Library Two/);
        await dialog.accept();
      })
    ]);
    assert.equal(new URL(response.url()).searchParams.get('organizationId'), '2');
    return response;
  };
  const accepted = await reset();
  assert.equal(accepted.status(), 200);
  assert.equal(accepted.request().postDataJSON().version, 'settings-v2');
  await page.waitForFunction(() => document.getElementById('settings-message').textContent === 'Inherited overrides reset.' &&
    document.getElementById('settings-version').value === 'settings-v3' &&
    document.querySelector('.settings-save-bar').hidden);
  await assertVisibleWithoutScrolling(feedback);
  assert.equal(await loginNote.inputValue(), inheritedLoginNote);
  assert.equal(await formNote.inputValue(), '');
  assert.equal(await save.isDisabled(), true);
  await assertVisibleWithoutScrolling(refresh);
  const resetFocus = page.locator('#settings-reset-trigger:focus, #settings-refresh:focus');
  assert.equal(await resetFocus.count(), 1, 'The completed reset restores focus to a Settings header action.');
  await assertVisibleWithoutScrolling(resetFocus);
  await scan('short-viewport-reset-success');

  await loginNote.fill(correctedLoginNote);
  const stale = await reset();
  assert.equal(stale.status(), 409);
  assert.equal(stale.request().postDataJSON().version, 'settings-v3');
  await page.waitForFunction(() => document.getElementById('settings-save-title').textContent === 'Conflict; edits retained');
  assert.match(await page.locator('#settings-save-detail').innerText(), /discard changes and reload current settings/);
  assert.equal(await page.locator('#settings-save-detail').isVisible(), true);
  assert.match(await feedback.textContent(), /Your edits are retained.*reload before resetting/);
  await assertVisibleWithoutScrolling(feedback);
  const reload = page.locator('#settings-refresh');
  await assertVisibleWithoutScrolling(reload);
  assert.equal(await reload.isEnabled(), true);
  assert.equal(await loginNote.inputValue(), correctedLoginNote);
  assert.equal(await save.isDisabled(), true);
  await scan('short-viewport-reset-conflict');
  await decideConfirmation(page, () => pointerClick(reload), dialog => dialog.accept());
  await page.waitForFunction(() => window.accessibilitySettings.isReady() && document.getElementById('settings-version').value === 'settings-v4');
  assert.equal(await loginNote.inputValue(), inheritedLoginNote);

  await page.setViewportSize(viewport);
}

async function verifyShortFormSaveFocus(page, prove, scan, writes) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  await page.locator('#settings-nav-patron').click();
  const title = page.getByRole('textbox', { name: 'Success title', exact: true });
  const note = page.locator('#patron-login-note');
  const feedback = page.locator('#settings-message');
  const detail = page.locator('#settings-save-detail');
  const save = page.locator('#settings-save');
  const draft = 'Library suggestion received';
  const before = writes.length;

  await note.fill(rejectedLoginNote);
  await title.fill(draft);
  await title.press('Enter');
  await feedback.filter({ hasText: loginNoteError }).waitFor();
  assert.equal((await prove(save)).fullVertical, true);
  assert.equal(await detail.textContent(), loginNoteError);
  await assertVisibleWithoutScrolling(detail);
  assert.equal(await title.inputValue(), draft);
  assert.equal(await note.inputValue(), rejectedLoginNote);
  assert.equal(writes.length, before + 1);
  await scan('short-form-enter-save-rejection');

  const corrected = 'Bring your library card to sign in.';
  await note.fill(corrected);
  await title.press('Enter');
  await feedback.filter({ hasText: 'Settings saved.' }).waitFor();
  await assertHiddenSettingsFooter(page);
  assert.equal((await prove(page.locator('#settings-refresh'))).fullVertical, true);
  await assertVisibleWithoutScrolling(feedback);
  assert.equal(writes.length, before + 2);
  assert.deepEqual(writes.at(-1).patron, { loginNote: corrected, successTitle: draft });
  assert.equal(await title.inputValue(), draft);
  assert.equal(await note.inputValue(), corrected);
  await scan('short-form-enter-save-success');
  await page.setViewportSize(viewport);
}

async function verifyCreatorDeletionFocus(page, prove, scan, writes) {
  const before = writes.length;
  const rows = page.locator('#common-creators-editor [data-domain-row]');
  const remove = rows.last().locator('[data-row-action="delete"]');
  const toggle = page.getByRole('checkbox', { name: 'Show common creators' });
  const add = page.locator('#add-common-creator');
  await remove.press('Enter');
  assert.equal(await rows.count(), 1);
  const survivor = rows.locator('input');
  assert.equal((await prove(survivor)).fullVertical, true);
  assert.equal(await survivor.inputValue(), 'Fixture creator one');
  await page.keyboard.press('Tab');
  await prove(remove);
  await page.keyboard.press('Enter');
  assert.equal(await rows.count(), 0);
  assert.equal((await prove(add)).fullVertical, true);

  await page.keyboard.press('Enter');
  await rows.locator('input').fill('');
  await toggle.press('Space');
  assert.equal(await rows.isVisible(), false);
  await page.locator('#settings-save').press('Enter');
  await page.locator('#settings-draft-error').filter({ hasText: 'Remove or complete blank creator rows' }).waitFor();
  assert.equal(await add.evaluate(button => button.inert), true);
  await remove.press('Enter');
  assert.equal(await rows.count(), 0);
  assert.equal(await page.locator('#settings-draft-error').count(), 0);
  assert.equal(await add.evaluate(button => button.inert), true);
  assert.equal(await page.evaluate(() => document.activeElement.id || document.activeElement.tagName), 'common-authors-enabled');
  assert.equal((await prove(toggle)).fullVertical, true);
  await page.keyboard.press('Tab');
  assert.equal((await prove(page.locator('#add-provider'))).fullVertical, true);
  assert.equal(writes.length, before);
  await scan('disabled-creators-after-deletion');
  await page.evaluate(() => window.accessibilitySettings.discardDraft());
}

async function verifyShortLocalSaveValidation(page, prove, scan, writes, evidence) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  await page.locator('#settings-nav-workflow').click();
  const creator = page.locator('#common-creators-editor [data-domain-row] input').last();
  const save = page.locator('#settings-save');
  const feedback = page.locator('#settings-message');
  const detail = page.locator('#settings-save-detail');
  const error = 'Remove or complete blank creator rows before saving.';
  const title = page.locator('#patron-success-title');
  const label = page.locator('#common-authors-label');
  const textbox = async (name, index = 0) => {
    const { nodes } = await evidence.send('Accessibility.getFullAXTree');
    const field = nodes.filter(node => !node.ignored && node.role?.value === 'textbox' && node.name?.value === name).at(index);
    assert.ok(field, 'Expected accessible textbox ' + name);
    return field.description?.value || '';
  };
  const rows = page.locator('#common-creators-editor [data-domain-row]');
  const initialWrites = writes.length;
  for (let index = 0; index < 2; index++) {
    await page.locator('#add-common-creator').press('Enter');
    await creator.fill('');
  }
  const previous = rows.nth(-2);
  await save.press('Enter');
  assert.equal(await textbox('Creator', -2), error);
  await previous.locator('[data-row-action="down"]').press('Enter');
  assert.equal(await creator.getAttribute('aria-describedby'), 'settings-draft-error');
  assert.equal(await rows.last().locator('#settings-draft-error').isVisible(), true);
  assert.equal(await textbox('Creator', -1), error);
  assert.equal(await textbox('Creator', -2), '');
  await label.fill('Other draft label');
  await rows.last().locator('[data-row-action="up"]').press('Enter');
  assert.equal(await textbox('Creator', -2), error);
  assert.equal(await textbox('Creator', -1), '');
  assert.equal(await detail.textContent(), error);
  await scan('short-reordered-creator-validation');
  await previous.locator('input').fill('Completed creator');
  assert.equal(await textbox('Creator', -2), '');
  await save.press('Enter');
  assert.equal(await textbox('Creator', -1), error);
  assert.equal(writes.length, initialWrites);
  await rows.last().locator('[data-row-action="delete"]').press('Enter');
  assert.equal(await page.locator('#settings-draft-error').count(), 0);
  assert.equal(await detail.textContent(), '');
  await page.evaluate(() => window.accessibilitySettings.discardDraft());
  for (const [source, action] of [['textbox', creator], ['other-panel', title], ['same-panel', label], ['footer', save]]) {
    const before = writes.length;
    await creator.fill('');
    if (action === title) {
      await page.locator('#settings-nav-patron').click();
      await title.fill('Your request was received');
    }
    const description = action === title || action === label ? await action.getAttribute('aria-describedby') : null;
    await action.press('Enter');
    await feedback.filter({ hasText: error }).waitFor();
    if (action === title || action === label) {
      assert.equal(await action.getAttribute('aria-describedby'), description, source);
    }
    assert.equal((await prove(action === save ? save : creator)).fullVertical, true, source);
    assert.equal(await detail.textContent(), error);
    const correction = page.locator('#settings-draft-error');
    assert.equal(await correction.count(), 1);
    assert.equal(await correction.textContent(), error);
    assert.ok((await creator.getAttribute('aria-describedby') || '').split(/\s+/).includes('settings-draft-error'));
    assert.equal(await textbox('Creator', -1), error);
    assert.ok(!(await textbox('Creator')).includes(error));
    assert.ok(!(await textbox('Common creators label')).includes(error));
    if (action === save) {
      await assertVisibleWithoutScrolling(detail);
    } else {
      await assertVisibleWithoutScrolling(correction);
    }
    assert.equal(await creator.inputValue(), '');
    assert.equal(writes.length, before, 'Local validation sends no Save request.');
    await scan(`short-local-save-validation-${source}`);
    if (action === title) {
      await page.locator('#settings-nav-patron').click();
      assert.ok(!(await textbox('Success title')).includes(error));
      await page.locator('#settings-nav-workflow').click();
      assert.equal(await textbox('Creator', -1), error);
    }

    const corrected = `Corrected creator from the ${source}`;
    await creator.fill(corrected);
    assert.equal(await page.locator('#settings-draft-error').count(), 0);
    assert.doesNotMatch(await creator.getAttribute('aria-describedby') || '', /settings-draft-error/);
    assert.ok(!(await textbox('Creator', -1)).includes(error));
    assert.equal(await feedback.textContent(), '');
    assert.equal(await detail.textContent(), '');
    await (action === save ? save : creator).press('Enter');
    await feedback.filter({ hasText: 'Settings saved.' }).waitFor();
    await assertHiddenSettingsFooter(page);
    assert.equal(writes.length, before + 1);
    assert.equal(writes.at(-1).workflow.commonAuthorsList.at(-1), corrected);
    assert.equal(await creator.inputValue(), corrected);
  }
  const before = writes.length;
  await page.locator('#settings-nav-patron').click();
  const options = page.locator('#publication-options-editor input[data-publication-field="label"]');
  await options.first().fill('');
  await options.last().fill('');
  await title.press('Enter');
  await feedback.filter({ hasText: 'Publication options require' }).waitFor();
  assert.equal((await prove(save)).fullVertical, true);
  assert.equal(await detail.textContent(), await feedback.textContent());
  await assertVisibleWithoutScrolling(detail);
  assert.equal(await page.locator('#settings-draft-error').count(), 0);
  assert.doesNotMatch(await textbox('Success title'), /Publication options require/);
  assert.equal(writes.length, before);
  await scan('short-form-level-validation');
  await options.first().fill('Paperback');
  assert.equal(await detail.textContent(), '');
  await page.evaluate(() => window.accessibilitySettings.discardDraft());
  await page.setViewportSize(viewport);
}

async function verifyLogoDraftProtection(page, scan, beforeLibraryRead) {
  await page.locator('#settings-nav-patron').click();
  const logo = page.locator('#branding-logo');
  const preview = page.locator('#branding-preview');
  const scope = page.locator('#settings-scope');
  const discard = page.locator('#settings-discard');
  const message = page.locator('#settings-message');
  const ready = wanted => page.waitForFunction(id => window.accessibilitySettings.currentScope() === id &&
    window.accessibilitySettings.isReady(), wanted);
  const pickLogo = async palette => {
    await logo.evaluate((input, color) => {
      const bytes = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), char => char.charCodeAt(0));
      bytes[13] = color;
      const selection = new DataTransfer();
      selection.items.add(new File([bytes], 'logo.gif', { type: 'image/gif', lastModified: 0 }));
      input.files = selection.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, palette);
    await preview.waitFor();
    return preview.getAttribute('src');
  };
  const expectReplacement = async src => {
    const palette = await logo.evaluate(async input => input.files[0] &&
      new Uint8Array(await input.files[0].arrayBuffer())[13]);
    assert.equal(palette, 180, 'The replacement file is still selected.');
    assert.equal(await preview.getAttribute('src'), src, 'The replacement preview is preserved.');
    assert.equal(await preview.isVisible(), true);
  };
  const holdRead = () => {
    const started = Promise.withResolvers(), held = Promise.withResolvers();
    beforeLibraryRead(() => { started.resolve(); return held.promise; });
    return { started: started.promise, release() { beforeLibraryRead(null); held.resolve(); } };
  };

  await pickLogo(30);
  let read = holdRead();
  let replacement;
  try {
    await decideConfirmation(page, () => scope.selectOption('2'), dialog => dialog.accept());
    await read.started;
    replacement = await pickLogo(180);
  } finally {
    read.release();
  }
  await page.waitForFunction(() => document.getElementById('confirmation-dialog').open ||
    window.accessibilitySettings.currentScope() === '2');
  assert.equal(await page.evaluate(() => window.accessibilitySettings.currentScope()), 'system',
    'Approval for the first logo cannot accept another scope after replacement.');
  await page.locator('#confirmation-dialog[open] .form-actions button').first().click();
  await expectReplacement(replacement);
  await decideConfirmation(page, () => scope.selectOption('2'), dialog => dialog.accept());
  await ready('2');
  assert.equal(await logo.evaluate(input => input.files.length), 0, 'Fresh approval can discard the unchanged selection.');

  await pickLogo(30);
  read = holdRead();
  try {
    await decideConfirmation(page, () => discard.press('Enter'), dialog => dialog.accept());
    await read.started;
    replacement = await pickLogo(180);
  } finally {
    read.release();
  }
  await page.locator('#settings-refresh:not(:disabled)').waitFor();
  await expectReplacement(replacement);
  assert.match(await message.textContent(), /Settings edits changed during reload/);
  await scan('discard-retains-same-name-logo-replacement');
  await decideConfirmation(page, () => discard.press('Enter'), dialog => dialog.accept());
  await message.filter({ hasText: 'Settings changes discarded.' }).waitFor();
  assert.equal(await logo.evaluate(input => input.files.length), 0);
  await assertHiddenSettingsFooter(page);
}

async function verifyShortDiscardFocus(page, prove, scan, beforeLibraryRead) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  await page.locator('#settings-nav-workflow').click();
  const label = page.locator('#common-authors-label');
  const savedLabel = await label.inputValue();
  const draftLabel = 'Edited common creators label';
  await label.fill(draftLabel);

  const readHeld = Promise.withResolvers();
  const discard = page.locator('#settings-discard');
  const version = await page.locator('#settings-version').inputValue();
  beforeLibraryRead(() => readHeld.promise);
  try {
    await Promise.all([page.waitForRequest('**/api/asap/staff/settings?orgId=2'), confirmByKeyboard(page, discard)]);
    const cancel = await verifyReadLock(page, prove);
    await assert.rejects(label.click({ timeout: 350 }), /Timeout/);
    await scan('short-viewport-discard-pending');
    await cancel.press('Enter');
    await prove(discard);
    assert.equal(await label.inputValue(), draftLabel);
    assert.equal(await page.locator('#settings-version').inputValue(), version);
    assert.ok(await discard.isEnabled());
  } finally {
    beforeLibraryRead(null);
    readHeld.resolve();
  }

  await confirmByKeyboard(page, discard);
  await page.locator('#settings-message').filter({ hasText: 'Settings changes discarded.' }).waitFor();
  assert.equal(await label.inputValue(), savedLabel);
  await assertHiddenSettingsFooter(page);
  assert.ok((await prove(page.locator('#settings-refresh'))).fullVertical);
  await scan('short-viewport-discard-restores-reload');
  await page.setViewportSize(viewport);
}

async function verifyShortDiscardFeedback(page, prove, scan, beforeLibraryRead) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 240 });
  await page.locator('#settings-nav-patron').click();
  const note = page.locator('#patron-login-note');
  const saved = await note.inputValue();
  const discard = page.locator('#settings-discard');
  const detail = page.locator('#settings-save-detail');
  const message = page.locator('#settings-message');
  const reset = page.locator('#settings-reset-trigger');
  const approval = page.locator('#confirmation-dialog .form-actions button').last();
  const accept = () => decideConfirmation(page, () => page.keyboard.press('Enter'), async () => {
    await page.keyboard.press('Tab');
    assert.equal(await approval.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press('Enter');
  });
  const draft = 'Draft after a failed Discard reload';
  const error = 'Library settings could not be read.';
  await note.fill(draft);
  await page.locator('#settings-save').focus();
  await page.keyboard.press('Shift+Tab');
  await prove(discard);
  const read = Promise.withResolvers();
  beforeLibraryRead(() => read.promise);
  try {
    await accept();
    await page.locator('#settings-refresh:disabled').waitFor();
    assert.equal(await message.textContent(), 'Discarding settings changes...');
    assert.equal(await detail.textContent(), 'Discarding settings changes...');
    await prove(page.locator('#settings-cancel-loading'));
    await assertVisibleWithoutScrolling(message);
    assert.equal(await reset.isDisabled(), true, 'Reset is unavailable while Settings reloads.');
  } finally {
    beforeLibraryRead(null);
    read.resolve({ status: 503, json: { message: error } });
  }
  await message.filter({ hasText: error }).waitFor();
  assert.equal(await note.inputValue(), draft);
  assert.match(await detail.textContent(), /could not be read.*Discard changes again/);
  await prove(discard);
  await assertVisibleWithoutScrolling(detail);
  assert.equal(await reset.isEnabled(), true);
  await scan('short-discard-failure-feedback');
  await accept();
  await message.filter({ hasText: 'Settings changes discarded.' }).waitFor();
  await assertHiddenSettingsFooter(page);
  assert.equal(await note.inputValue(), saved);
  await prove(page.locator('#settings-refresh'));
  await page.setViewportSize(viewport);
}

async function verifyShortConflictDiscardFeedback(page, prove, scan, beforeLibraryRead) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  await page.locator('#settings-nav-patron').click();
  const note = page.locator('#patron-login-note');
  const saved = await note.inputValue();
  const draft = 'Draft retained after a reset conflict';
  const error = 'Library settings could not be read.';
  const discard = page.locator('#settings-discard');
  const reload = page.locator('#settings-refresh');
  const status = page.locator('#settings-message');
  const detail = page.locator('#settings-save-detail');
  const save = page.locator('#settings-save');
  const confirmDiscard = () => decideConfirmation(page, () => discard.press('Enter'), async () => {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  });
  await page.route('**/api/asap/staff/settings/reset?organizationId=2', route => route.fulfill({
    status: 409,
    json: { code: 'stale_version', message: 'These settings changed in another session.' }
  }), { times: 1 });
  await note.fill(draft);
  await page.locator('#settings-reset-trigger').press('Enter');
  await decideConfirmation(page, () => page.locator('#settings-reset').press('Enter'), dialog => dialog.accept());
  const title = page.locator('#settings-save-title');
  await title.filter({ hasText: 'Conflict; edits retained' }).waitFor();

  beforeLibraryRead(() => ({ status: 503, json: { message: error } }));
  try {
    await confirmDiscard();
    await status.filter({ hasText: error }).waitFor();
    await page.locator('#settings-refresh:not(:disabled)').waitFor();
  } finally {
    beforeLibraryRead(null);
  }
  assert.equal(await detail.textContent(), `${error} Copy any edits you need to keep, then discard changes and reload current settings before saving again.`);
  assert.equal(await title.textContent(), 'Conflict; edits retained');
  assert.equal(await note.inputValue(), draft);
  assert.equal(await save.isDisabled(), true);
  assert.equal((await prove(discard)).fullVertical, true);
  await assertVisibleWithoutScrolling(detail);
  await scan('short-conflict-discard-error');

  await confirmDiscard();
  await status.filter({ hasText: 'Settings changes discarded.' }).waitFor();
  await assertHiddenSettingsFooter(page);
  assert.equal(await detail.textContent(), '');
  assert.equal(await note.inputValue(), saved);
  assert.equal((await prove(reload)).fullVertical, true);
  await page.setViewportSize(viewport);
}

// Background reads still allow keyboard navigation into editors while data is pending.
async function withBackgroundReload(page, beforeLibraryRead, duringRead) {
  const gate = Promise.withResolvers();
  beforeLibraryRead(() => gate.promise);
  try {
    await Promise.all([page.waitForRequest('**/api/asap/staff/settings?orgId=2'),
      page.evaluate(() => { window.backgroundReload = window.accessibilitySettings.load({ silent: true }); })]);
    assert.ok(await page.locator('#settings-cancel-loading').isHidden());
    assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), false);
    await duringRead();
  } finally {
    beforeLibraryRead(null);
    gate.resolve();
  }
  assert.ok(await page.evaluate(() => window.backgroundReload));
}

async function verifyShortSavedRowReloadFocus(page, prove, scan, beforeLibraryRead) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  const reload = page.locator('#settings-refresh');

  for (const control of ['creator-textbox', 'creator-move-up', 'creator-move-down', 'creator-move-down-boundary',
    'publication-label', 'publication-enabled', 'publication-move-up', 'publication-move-down',
    'publication-move-down-boundary', 'publication-delete', 'draft-only-creator']) {
    const publication = control.startsWith('publication-');
    await page.locator(publication ? '#settings-nav-patron' : '#settings-nav-workflow').click();
    const rows = page.locator(publication ? '#publication-options-editor [data-domain-row]' : '#common-creators-editor [data-domain-row]');
    const inputs = rows.getByRole('textbox');
    const values = () => inputs.evaluateAll(nodes => nodes.map(node => node.value));
    const saved = await values();
    const moveUp = rows.last().locator('[data-row-action="up"]');
    let target = inputs.first(), restored = inputs.last();
    if (control === 'draft-only-creator') {
      await rows.last().getByRole('button', { name: 'Delete' }).click();
      await page.getByRole('button', { name: 'Add creator' }).click();
      target = inputs.last(); restored = reload;
      await target.fill(saved.at(-1));
    } else if (control.endsWith('-move-up')) {
      await inputs.last().fill('Edited saved row with focus on Move up');
      target = restored = moveUp;
    } else if (control.endsWith('-move-down') || control === 'publication-delete') {
      await inputs.first().fill('Edited saved row with focus on an available action');
      target = restored = rows.first().locator(control === 'publication-delete' ? '[data-row-action="delete"]' : '[data-row-action="down"]');
    } else if (control.endsWith('-move-down-boundary')) {
      await moveUp.click();
      assert.equal(await inputs.first().inputValue(), saved.at(-1));
      target = rows.first().locator('[data-row-action="down"]');
    } else {
      await moveUp.click();
      assert.equal(await target.inputValue(), saved.at(-1));
      await target.fill('Edited saved row after reordering');
      if (control === 'publication-enabled') {
        target = rows.first().getByRole('checkbox');
        restored = rows.last().getByRole('checkbox');
      }
    }

    await reload.focus();
    await withBackgroundReload(page, beforeLibraryRead, async () => {
      for (let step = 0; step < 60 && !await target.evaluate(node => node === document.activeElement); step++) {
        await page.keyboard.press('Tab');
      }
      assert.equal((await prove(target)).fullVertical, true);
    });

    assert.deepEqual(await values(), saved);
    if (control.endsWith('-move-down-boundary')) assert.equal(await rows.last().locator('[data-row-action="down"]').isDisabled(), true);
    await assertHiddenSettingsFooter(page);
    assert.equal(await restored.evaluate(node => node === document.activeElement), true, 'Background reload restores ' + control);
    assert.equal((await prove(restored)).fullVertical, true, control);
    await scan('short-background-reload-' + control + '-focus');
  }
  await page.setViewportSize(viewport);
}

async function verifyShortPatronCodeReloadFocus(page, prove, scan, beforeLibraryRead, setPatronCodeLookupAvailable) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  const label = page.locator('#common-authors-label');
  const savedLabel = await label.inputValue();
  const eligibility = page.locator('#patron-code-eligibility-enabled');
  const configuration = page.locator('#patron-code-configuration');
  const summary = configuration.locator('summary');
  const picker = page.locator('#patron-code-picker');

  for (const [target, lookupAvailable] of [[page.locator('#patron-code-eligibility-message'), true], [picker, false]]) {
    assert.equal(await eligibility.isChecked(), false);
    if (await configuration.evaluate(node => node.open)) await summary.press('Enter');
    const draftLabel = 'Edited while patron-code eligibility is disabled';
    await label.fill(draftLabel);
    setPatronCodeLookupAvailable(lookupAvailable);
    await withBackgroundReload(page, beforeLibraryRead, async () => {
      assert.equal(await label.inputValue(), draftLabel);
      await summary.press('Enter');
      for (let step = 0; step < 20 && !await target.evaluate(node => node === document.activeElement); step++) {
        await page.keyboard.press('Tab');
      }
      assert.equal((await prove(target)).fullVertical, true);
    });
    assert.equal(await label.inputValue(), savedLabel);
    assert.equal(await eligibility.isChecked(), false);
    await assertHiddenSettingsFooter(page);
    if (!lookupAvailable) assert.equal(await picker.isDisabled(), true);
    assert.equal(await configuration.evaluate(node => node.open), true);
    assert.equal((await prove(lookupAvailable ? target : summary)).fullVertical, true);
    await scan(lookupAvailable ? 'short-reload-keeps-patron-code-focus' : 'short-reload-restores-patron-code-summary-focus');
  }
  setPatronCodeLookupAvailable(true);
  await page.locator('#settings-refresh').click();
  await page.waitForFunction(() => window.accessibilitySettings.isReady() && !document.getElementById('patron-code-picker').disabled);
  assert.equal(await configuration.evaluate(node => node.open), false);
  await page.setViewportSize(viewport);
}

async function verifyPatronClipboard(page, prove, beforeLibraryRead) {
  const patronTab = page.locator('#settings-nav-patron');
  const iframeButton = page.locator('#copy-patron-iframe');
  const loaderButton = page.locator('#copy-patron-loader');
  const iframe = page.locator('#patron-iframe-markup');
  const loader = page.locator('#patron-loader-markup');
  const copyStatus = page.locator('#patron-copy-status');
  const settingsMessage = page.locator('#settings-message');
  const logoAlt = page.locator('#branding-alt');
  const loaderCopied = 'Auto-resizing loader markup copied.';
  const openIframe = 'Iframe markup could not be copied. Open the markup, then select the text and copy it manually.';
  const closeDisclosure = control => control.locator('..').locator('summary').press('Space');
  const assertSelected = async control => {
    await prove(control);
    assert.equal(await control.evaluate(input => input.readOnly && input.value.length > 0 &&
      input.selectionStart === 0 && input.selectionEnd === input.value.length), true);
  };

  await patronTab.click();
  const openPortal = page.getByRole('link', { name: 'Open portal', exact: true });
  assert.equal(await openPortal.getAttribute('href'), await page.locator('#patron-public-url').inputValue());
  assert.equal(await openPortal.getAttribute('target'), '_blank');
  assert.match(await openPortal.getAttribute('rel'), /noopener/);
  assert.ok(await page.getByRole('heading', { name: 'Embed on your website' }).isVisible());
  const previousMessage = await settingsMessage.textContent();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async () => { throw new Error('Clipboard denied'); } }
  }));
  for (const [suffix, field, label] of [
    ['iframe', 'patron-iframe-markup', 'Iframe markup'],
    ['loader', 'patron-loader-markup', 'Auto-resizing loader markup'],
    ['public-url', 'patron-public-url', 'Patron URL']
  ]) {
    const control = page.locator('#' + field);
    if (suffix !== 'public-url') assert.equal(await control.isHidden(), true);
    await page.locator('#copy-patron-' + suffix).click();
    await copyStatus.filter({ hasText: label + ' could not be copied. Select the text and copy it manually.' }).waitFor();
    assert.equal(await settingsMessage.textContent(), previousMessage);
    await assertSelected(control);
    if (suffix !== 'public-url') await closeDisclosure(control);
  }
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copiedText = text; }; });
  await loaderButton.click();
  await copyStatus.filter({ hasText: loaderCopied }).waitFor();
  assert.equal(await page.evaluate(() => window.copiedText), await loader.inputValue());
  assert.equal(await loader.isHidden(), true);
  assert.equal(await settingsMessage.textContent(), previousMessage);

  await page.evaluate(() => {
    window.clipboardAttempts = [];
    navigator.clipboard.writeText = () => new Promise((resolve, reject) => window.clipboardAttempts.push({ resolve, reject }));
  });
  const copy = async button => {
    await button.press('Enter');
    return page.evaluate(() => window.clipboardAttempts.length - 1);
  };
  const finishCopy = (index, success = false) => page.evaluate(({ index, success }) => {
    const { resolve, reject } = window.clipboardAttempts[index];
    if (success) resolve();
    else reject(new Error('Clipboard denied'));
  }, { index, success });
  const copyState = () => page.evaluate(() => ({
    focused: document.activeElement.id,
    disclosureOpen: document.getElementById('patron-iframe-markup').closest('details').open,
    loaderOpen: document.getElementById('patron-loader-markup').closest('details').open,
    markupSelection: ['patron-iframe-markup', 'patron-loader-markup'].map(id => {
      const control = document.getElementById(id);
      return [control.selectionStart, control.selectionEnd];
    }),
    feedback: document.getElementById('patron-copy-status').textContent,
    settingsMessage: document.getElementById('settings-message').textContent,
    scroll: [scrollY, document.getElementById('settings-scroll').scrollTop]
  }));
  const focusedCopy = await copy(iframeButton);
  assert.equal((await copyState()).focused, 'copy-patron-iframe');
  await finishCopy(focusedCopy);
  assert.equal(await copyStatus.textContent(), 'Iframe markup could not be copied. Select the text and copy it manually.');
  await assertSelected(iframe);
  await closeDisclosure(iframe);

  const unfocusedCopy = await copy(iframeButton);
  await logoAlt.fill('Keep this Branding draft');
  const selection = () => logoAlt.evaluate(input => [input.value, input.selectionStart, input.selectionEnd, input.selectionDirection]);
  await logoAlt.evaluate(input => input.setSelectionRange(4, 17, 'backward'));
  const editorDraft = await selection();
  const beforeDenial = await copyState();
  assert.equal(beforeDenial.focused, 'branding-alt');
  assert.equal(beforeDenial.disclosureOpen, false);
  const editorTop = () => logoAlt.evaluate(input => input.getBoundingClientRect().top);
  const beforeTop = await editorTop();
  await finishCopy(unfocusedCopy);
  assert.deepEqual(await copyState(), { ...beforeDenial, feedback: openIframe });
  assert.equal(await editorTop(), beforeTop, 'The feedback leaves the editor in the same place.');
  assert.deepEqual(await selection(), editorDraft, 'The clipboard failure preserves the Branding draft and selection.');
  await page.evaluate(() => window.accessibilitySettings.discardDraft());

  const returnedFocus = await copy(iframeButton);
  await logoAlt.focus();
  await iframeButton.focus();
  const returned = await copyState();
  assert.equal(returned.focused, 'copy-patron-iframe');
  await finishCopy(returnedFocus);
  assert.deepEqual(await copyState(), { ...returned, feedback: openIframe }, 'Returning focus cannot reclaim an attempt.');

  await logoAlt.focus();
  await iframeButton.evaluate(button => button.click());
  const copyStartedElsewhere = await page.evaluate(() => window.clipboardAttempts.length - 1);
  assert.equal((await copyState()).focused, 'branding-alt');
  await iframeButton.focus();
  const acquiredFocus = await copyState();
  await finishCopy(copyStartedElsewhere);
  assert.deepEqual(await copyState(), { ...acquiredFocus, feedback: openIframe }, 'Focus acquired after copying cannot own fallback.');

  const unavailableCopy = await copy(iframeButton);
  await iframe.evaluate(control => { control.disabled = true; });
  const unavailable = await copyState();
  await finishCopy(unavailableCopy);
  assert.deepEqual(await copyState(), { ...unavailable, feedback: openIframe }, 'An unavailable destination cannot receive fallback focus.');
  await iframe.evaluate(control => { control.disabled = false; });

  const olderFailure = await copy(iframeButton);
  await finishCopy(await copy(loaderButton), true);
  const newerSuccess = await copyState();
  assert.equal(newerSuccess.feedback, loaderCopied);
  assert.equal(newerSuccess.settingsMessage, previousMessage);
  assert.equal(newerSuccess.loaderOpen, false);
  await finishCopy(olderFailure);
  assert.deepEqual(await copyState(), newerSuccess, 'The older failure cannot replace success or open markup.');

  const olderSuccess = await copy(iframeButton);
  await finishCopy(await copy(loaderButton));
  await assertSelected(loader);
  const newerFailure = await copyState();
  assert.equal(newerFailure.feedback, 'Auto-resizing loader markup could not be copied. Select the text and copy it manually.');
  await finishCopy(olderSuccess, true);
  assert.deepEqual(await copyState(), newerFailure, 'The older success cannot replace failure or change selection.');
  await closeDisclosure(loader);

  const superseded = await copy(iframeButton);
  const pendingNewerCopy = await copy(loaderButton);
  const pendingState = await copyState();
  await finishCopy(superseded, true);
  assert.deepEqual(await copyState(), pendingState, 'The older success is ignored even while the newer copy is pending.');
  await finishCopy(pendingNewerCopy, true);
  assert.equal(await copyStatus.textContent(), loaderCopied);

  const assertRetiredCopy = async (context, leave, success = false) => {
    await patronTab.click();
    const attempt = await copy(iframeButton);
    await leave();
    const departed = await copyState();
    await finishCopy(attempt, success);
    assert.deepEqual(await copyState(), departed, `The clipboard completion is ignored after ${context}.`);
  };
  const workflowTab = page.locator('#settings-nav-workflow');
  await assertRetiredCopy('leaving Patron experience', () => workflowTab.click(), true);
  await assertRetiredCopy('leaving and returning to Patron experience', async () => {
    await workflowTab.click();
    await patronTab.click();
    await iframeButton.focus();
  });
  await assertRetiredCopy('leaving and reopening Settings', () => page.evaluate(async () => {
    if (!window.accessibilitySettings.suspend()) throw new Error('Could not leave the Settings view.');
    await window.accessibilitySettings.activate('patron');
  }));
  const readHeld = Promise.withResolvers();
  const readStarted = Promise.withResolvers();
  beforeLibraryRead(() => { readStarted.resolve(); return readHeld.promise; });
  try {
    await assertRetiredCopy('starting a reload before new values arrive', async () => {
      await page.evaluate(() => { window.clipboardReload = window.accessibilitySettings.load({ silent: true }); });
      await readStarted.promise;
    }, true);
  } finally {
    beforeLibraryRead(null);
    readHeld.resolve();
  }
  assert.equal(await page.evaluate(() => window.clipboardReload), true);
  await assertRetiredCopy('repopulating public links', () => page.evaluate(() => window.accessibilitySettings.discardDraft()));
  await assertRetiredCopy('changing scope', async () => {
    await page.locator('#settings-scope').selectOption('system');
    await page.waitForFunction(() => window.accessibilitySettings.currentScope() === 'system' && window.accessibilitySettings.isReady());
  });
  await page.locator('#settings-scope').selectOption('2');
  await page.waitForFunction(() => window.accessibilitySettings.currentScope() === '2' && window.accessibilitySettings.isReady());
  assert.equal(await page.locator('#settings-save').isDisabled(), true);
  await assertRetiredCopy('replacing the actor', () => page.evaluate(async () => {
    window.accessibilitySettings.setStaff({ id: '2', role: 'super_admin', organizationId: 1 });
    await window.accessibilitySettings.activate('patron');
  }), true);
  await page.locator('#settings-scope').selectOption('2');
  await page.waitForFunction(() => window.accessibilitySettings.currentScope() === '2' && window.accessibilitySettings.isReady());
  await assertRetiredCopy('disposing Settings', () => page.evaluate(() => window.accessibilitySettings.dispose()));
}

async function verifySettingsReentry(page, prove, scan) {
  // Mount the shipped shell for real navigation, consent and live-region ownership.
  const { titleQueuePage } = require('../helpers/staff-controller.cjs');
  const staff = { id: '20', role: 'super_admin', organizationId: 1, displayName: 'Fixture Staff', version: 'actor-v1' };
  const reads = [], writes = [];
  const library = settingsData('2');
  let failure, pending;
  await page.route('https://asap.test/staff/?*', route => route.fulfill({ path: path.join(frontend, 'staff/index.html') }));
  await page.route('https://asap.test/api/asap/staff/**', async route => {
    const request = route.request(), url = new URL(request.url());
    const scope = url.searchParams.get('orgId');
    switch (url.pathname.split('/').at(-1)) {
      case 'session': return route.fulfill({ json: { authenticated: true, accessAllowed: true, staff, antiforgeryToken: 'fixture-token' } });
      case 'email-readiness': return route.fulfill({ json: {} });
      case 'counts': return route.fulfill({ json: { scope: 'all', openCount: 0, closedCount: 0 } });
      case 'queue': return route.fulfill({ json: titleQueuePage(request.postDataJSON(), { items: [], organizations: [organizations[1]] }) });
      case 'settings':
        if (request.method() !== 'GET') {
          writes.push(request.postDataJSON());
          return route.fulfill({ status: 409, json: { code: 'stale_version' } });
        }
        reads.push(scope);
        if (failure) return route.fulfill({ status: 503, json: { message: failure } });
        if (pending) await pending.promise;
        return route.fulfill({ json: scope === '2' ? library : settingsData(scope) });
      default: return route.fallback();
    }
  });
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=2#settings-patron', { waitUntil: 'networkidle' });
  const note = page.locator('#patron-login-note'), save = page.locator('#settings-save');
  const message = page.locator('#settings-message'), detail = page.locator('#settings-save-detail');
  const queue = page.locator('[data-view="queue"]'), reload = page.locator('#settings-refresh');
  const enter = async () => {
    await page.locator('#settings-view-tab').press('Enter');
    await note.waitFor();
    assert.equal(await message.textContent(), '');
    assert.equal(await detail.textContent(), '');
    assert.equal(await page.locator('#app-status').textContent(), '');
    await assertHiddenSettingsFooter(page);
  };
  await note.waitFor();
  await queue.click();
  await page.locator('#queue-view').waitFor();
  library.version = 'external';
  library.stored.libraryOverride.patron = { loginNote: 'Saved elsewhere' };
  await enter();
  assert.equal(await note.inputValue(), 'Saved elsewhere');
  await note.fill('Conflicting edit');
  await save.press('Enter');
  await message.filter({ hasText: 'Your edits are retained' }).waitFor();
  assert.deepEqual(writes.map(body => [body.orgId, body.version]), [['2', 'external']]);
  await decideConfirmation(page, () => queue.click(), dialog => dialog.dismiss());
  assert.equal(await note.inputValue(), 'Conflicting edit');
  assert.equal(await save.isDisabled(), true);
  await scan('conflict-canceled-departure');
  await decideConfirmation(page, () => queue.click(), dialog => dialog.accept());
  await page.locator('#queue-view').waitFor();
  assert.doesNotMatch(await message.textContent(), /retained/);
  await enter();
  assert.equal(await note.inputValue(), 'Saved elsewhere');
  failure = 'Reload unavailable';
  await reload.press('Enter');
  await message.filter({ hasText: failure }).waitFor();
  await prove(reload);
  await queue.click();
  await page.locator('#queue-view').waitFor();
  failure = null;
  await enter();
  await scan('recovered-library');

  await page.locator('#settings-scope').selectOption('system');
  await page.locator('#settings-save-scope').filter({ hasText: 'System level' }).waitFor({ state: 'attached' });
  assert.equal(await note.inputValue(), '');
  await note.fill('Draft awaiting discard');
  pending = Promise.withResolvers();
  try {
    await confirmByKeyboard(page, page.locator('#settings-discard'));
    await detail.filter({ hasText: 'Discarding settings changes...' }).waitFor();
    await verifyReadLock(page, prove);
    await note.focus();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-cancel-loading');
    assert.equal(await note.inputValue(), 'Draft awaiting discard');
    assert.equal(await save.isDisabled(), true);
    await page.locator('#settings-form').evaluate(form => form.requestSubmit());
    assert.equal(await page.locator('#confirmation-dialog').isHidden(), true);
    await scan('pending-discard-protects-draft');
  } finally { pending.resolve(); }
  await page.locator('#settings-refresh:not(:disabled)').waitFor();
  await prove(reload);
  assert.equal(await note.inputValue(), '');
  await assertHiddenSettingsFooter(page);
  assert.equal(await message.textContent(), 'Settings changes discarded.');
  assert.deepEqual(reads, ['2', '2', '2', '2', '2', 'system', 'system']);
  assert.equal(writes.length, 1);
}

async function verifyScopeDuringSave(page, scan, failRefresh) {
  const old = Promise.withResolvers();
  const writes = [], reads = [];
  const pattern = /\/api\/asap\/staff\/settings\?orgId=/;
  await page.route(pattern, async route => {
    const request = route.request();
    const scope = new URL(request.url()).searchParams.get('orgId');
    reads.push(scope);
    const snapshot = settingsData(scope);
    if (reads.length === 2) {
      await old.promise;
    } else if (writes.length) {
      if (failRefresh && reads.length === 3) return route.fulfill({ status: 503, json: { message: 'Refresh unavailable' } });
      snapshot.version = scope + '-current';
      snapshot.stored.configuredSystem.patron.loginNote = 'Saved System note';
    }
    return route.fulfill({ json: snapshot });
  });
  const endpoint = 'https://asap.test/api/asap/staff/settings';
  await page.route(endpoint, route => {
    const { orgId, version } = route.request().postDataJSON();
    writes.push([orgId, version]);
    return route.fulfill(orgId === 'system' ? { json: { code: 'saved', data: { orgId, version: 'ack' } } }
      : { status: 409, json: { code: 'stale_version' } });
  });
  const note = page.locator('#patron-login-note'), save = page.locator('#settings-save');
  const message = page.locator('#settings-message'), scope = page.locator('#settings-scope');
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-patron', { waitUntil: 'networkidle' });
  try {
    const [request] = await Promise.all([page.waitForRequest(/settings\?orgId=2$/), scope.selectOption('2')]);
    await note.fill('Saved System note');
    await save.press('Enter');
    await message.filter({ hasText: failRefresh ? 'Refresh unavailable' : 'Settings saved.' }).waitFor();
    await page.locator('#settings-form:not([aria-busy])').waitFor();
    old.resolve();
    const response = await request.response();
    if (response) await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await note.inputValue(), 'Saved System note');
    assert.equal(await scope.inputValue(), 'system');
    assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), failRefresh);
    if (failRefresh) {
      assert.match(await message.textContent(), /Refresh unavailable/);
      await scan('obsolete-library-after-refresh-failure');
      await page.locator('#settings-refresh').press('Enter');
      await page.locator('#settings-form:not([inert])').waitFor();
    }
    assert.equal(await page.locator('#settings-version').inputValue(), 'system-current');
    await scope.selectOption('2');
    await page.waitForFunction(() => document.querySelector('#settings-version').value === '2-current');
    assert.equal(await note.inputValue(), 'Saved System note');
    await note.fill('Library draft');
    await save.press('Enter');
    await message.filter({ hasText: 'Your edits are retained' }).waitFor();
    assert.deepEqual(writes, [['system', 'settings-v1'], ['2', '2-current']]);
    assert.deepEqual(reads, failRefresh ? ['system', '2', 'system', 'system', '2'] : ['system', '2', 'system', '2']);
  } finally {
    old.resolve();
    await page.unroute(pattern);
    await page.unroute(endpoint);
  }
}

async function verifyStaffOwnership(page, scan) {
  const endpoint = 'https://asap.test/api/asap/staff/users';
  const user = { id: '32', role: 'staff', organizationId: 2, active: true,
    userPrincipalName: 'account@example.org', notificationEmail: 'account@example.org', displayName: 'Original', version: 'v1' };
  const creates = [], saves = [];
  let unavailable = true;
  await page.route(endpoint, route => {
    if (route.request().method() === 'POST') {
      creates.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { code: 'invalid_staff_user', message: 'Synthetic rejection' } });
    }
    if (unavailable) return route.fulfill({ status: 503, json: { message: 'Roster unavailable' } });
    return route.fulfill({ json: { users: [user] } });
  });
  await page.route(endpoint + '/32', route => {
    saves.push(route.request().postDataJSON());
    Object.assign(user, { displayName: 'Updated', version: 'v2' });
    return route.fulfill({ status: 409, json: { code: 'stale_version' } });
  });
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  const status = page.locator('#staff-access-status'), reload = page.locator('#settings-refresh');
  const row = page.locator('[data-staff-id="32"]'), name = row.locator('input[type="text"]');
  await status.filter({ hasText: 'Roster unavailable' }).waitFor();
  unavailable = false;
  await reload.click();
  await row.waitFor();
  assert.equal(await status.textContent(), '');
  await row.locator('.settings-staff-summary').click();
  await name.fill('Draft');
  await row.getByRole('button', { name: 'Save changes' }).click();
  await status.filter({ hasText: /409.*draft/ }).waitFor();
  await decideConfirmation(page, () => reload.click(), dialog => dialog.dismiss());
  assert.equal(await name.inputValue(), 'Draft');
  assert.match(await status.textContent(), /409.*draft/);
  Object.assign(user, { displayName: 'Current', version: 'v3' });
  await decideConfirmation(page, () => reload.click(), dialog => dialog.accept());
  await page.getByLabel('Display name for Current', { exact: true }).waitFor();
  assert.equal(await name.inputValue(), 'Current');
  assert.equal(await status.textContent(), '');
  assert.deepEqual(saves.map(body => body.version), ['v1']);
  await scan('staff-conflict-discarded');

  const toggle = page.locator('#staff-add-toggle'), role = page.locator('#staff-add-role');
  const submit = page.locator('#staff-add-submit'), email = page.locator('#staff-add-email');
  await toggle.click();
  await role.selectOption('super_admin');
  await decideConfirmation(page, () => page.locator('[data-view="queue"]').click(), dialog => dialog.accept());
  await page.locator('#queue-view').waitFor();
  await page.locator('#settings-view-tab').press('Enter');
  await row.waitFor();
  await toggle.click();
  await email.fill('fresh@example.org');
  await submit.click();
  await status.filter({ hasText: 'Synthetic rejection' }).waitFor();
  assert.deepEqual(creates, [{ email: 'fresh@example.org', role: 'staff', organizationId: 2 }]);
  await role.selectOption('super_admin');
  await email.fill('intentional@example.org');
  await Promise.all([page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST'),
    submit.click()]);
  assert.deepEqual(creates.slice(1), [{ email: 'intentional@example.org', role: 'super_admin', organizationId: 1 }]);
  await page.locator('#settings-form:not([inert])').waitFor();
  await page.locator('#staff-add-cancel').click();
  await toggle.click();
  assert.equal(await role.inputValue(), 'staff');
  assert.equal(await email.inputValue(), '');
  assert.equal(await status.textContent(), '');
  await scan('staff-create-fresh');
}

async function verifyStaffCleanupReentry(page, scan) {
  const endpoint = 'https://asap.test/api/asap/staff/users';
  const user = { id: '33', role: 'staff', organizationId: 2, active: true, displayName: 'Reassigned',
    userPrincipalName: 'staff@example.org', notificationEmail: 'staff@example.org', version: 'v1' };
  const saves = [];
  let reads = 0;
  const settings = settingsData('system');
  settings.stored.systemSettings.enabledLibraryOrgIds = [2, 3];
  await page.route('https://asap.test/api/asap/staff/settings?*', route => route.fulfill({ json: settings }));
  await page.route('https://asap.test/api/asap/staff/organizations', route => route.fulfill({
    json: { data: organizations.map(org => org.id === 3 ? { ...org, isActive: true } : org) }
  }));
  await page.route(endpoint, route => {
    assert.equal(route.request().method(), 'GET');
    reads++;
    return route.fulfill({ json: { users: [user] } });
  });
  await page.route(endpoint + '/33', route => {
    assert.equal(route.request().method(), 'PUT');
    saves.push(route.request().postDataJSON());
    Object.assign(user, { organizationId: 3, version: 'v2' });
    return route.fulfill({ json: { user, cleanup: {
      rulesDeactivated: 2, openTitleClaimsCleared: 3, openAdditionalCopyClaimsCleared: 4
    } } });
  });
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  const row = page.locator('[data-staff-id="33"]'), cleanup = row.locator('.settings-cleanup-result');
  const library = row.getByLabel('Library for Reassigned');
  await row.locator('.settings-staff-summary').click();
  await library.selectOption('3');
  await row.getByRole('button', { name: 'Save changes' }).click();
  await page.locator('#staff-access-status.success').waitFor();
  const summary = 'Cleanup: 2 auto-claim rules deactivated; 3 open title claims cleared; 4 open additional-copy claims cleared.';
  assert.equal(await cleanup.innerText(), summary);
  assert.ok(await cleanup.isVisible());
  await page.locator('[data-view="queue"]').click();
  await page.locator('#queue-view').waitFor();
  await page.locator('#settings-view-tab').press('Enter');
  await library.waitFor();
  assert.equal(await library.inputValue(), '3');
  assert.equal(reads, 3);
  assert.deepEqual(saves.map(body => [body.version, body.organizationId]), [['v1', 3]]);
  assert.equal(await cleanup.innerText(), summary);
  assert.ok(await cleanup.isVisible());
  await scan('staff-cleanup-reentry');
}

async function staffLiveMessages(page) {
  const regions = page.locator(':is([role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]):visible:not([aria-live="off"])');
  return (await regions.allInnerTexts()).join('\n');
}

async function verifyStaffLibraryAfterFailure(page, scan) {
  const settings = settingsData('system');
  settings.stored.systemSettings.enabledLibraryOrgIds = [];
  const pending = Promise.withResolvers(), writes = [];
  await page.route('https://asap.test/api/asap/staff/organizations', route => route.fulfill({
    json: { data: organizations.map(org => org.id === 2 ? { ...org, isActive: false } : org) }
  }));
  await page.route('https://asap.test/api/asap/staff/settings?*', route => route.fulfill({ json: settings }));
  await page.route('https://asap.test/api/asap/staff/users**', async route => {
    if (route.request().method() !== 'GET') {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { code: 'invalid_staff_user', message: 'Synthetic rejection' } });
    }
    await pending.promise;
    return route.fulfill({ status: 503, json: { message: 'Roster unavailable' } });
  });
  await page.goto('about:blank');
  const form = page.locator('#staff-add-form'), library = form.getByRole('combobox', { name: 'Library' });
  const role = form.getByRole('combobox', { name: 'Role' }), submit = page.locator('#staff-add-submit');
  try {
    await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff');
    await page.locator('#staff-add-toggle').click();
    assert.equal(await library.inputValue(), '');
    assert.equal(await role.inputValue(), 'staff');
  } finally { pending.resolve(); }
  const failure = page.getByText('Roster unavailable', { exact: true });
  await failure.waitFor();
  assert.match(await staffLiveMessages(page), /Roster unavailable/);
  await page.locator('#staff-add-email').fill('new@example.org');
  await submit.click();
  const described = name => form.getByRole('combobox', { name, description: /no active library/i }).isVisible();
  assert.ok(await library.evaluate(select => select === document.activeElement));
  assert.deepEqual({
    library: await described('Library'), role: await described('Role'),
    announced: /no active library/i.test(await staffLiveMessages(page)),
    rosterError: await failure.isVisible(), writes
  }, { library: true, role: false, announced: true, rosterError: true, writes: [] });
  await scan('staff-library-validation-after-roster-failure');
  await role.selectOption('super_admin');
  assert.equal(await library.isDisabled(), true);
  assert.equal(await described('Library'), false);
  assert.doesNotMatch(await page.locator('#settings-staff').innerText(), /no active library/i);
  assert.ok(await failure.isVisible());
  await submit.click();
  await page.getByText(/Synthetic rejection/).first().waitFor();
  assert.deepEqual(writes, [{ email: 'new@example.org', role: 'super_admin', organizationId: 1 }]);
}

async function verifyStaffEmailAfterRefresh(page, scan, source) {
  const user = { id: '34', role: 'staff', organizationId: 2, active: false, displayName: 'Inactive account',
    userPrincipalName: null, notificationEmail: 'notify@example.org', version: 'v1' };
  const endpoint = 'https://asap.test/api/asap/staff/users', settings = 'https://asap.test/api/asap/staff/settings?*';
  const pending = Promise.withResolvers(), writes = [];
  let delay = false;
  await page.route(settings, async route => {
    if (delay && source === 'settings') await pending.promise;
    return route.fulfill({ json: settingsData('system') });
  });
  await page.route(endpoint + '**', async route => {
    if (route.request().method() !== 'GET') {
      writes.push(route.request().method());
      return route.fulfill({ status: 400, json: { code: 'invalid_staff_user' } });
    }
    if (delay && source === 'staff') await pending.promise;
    return route.fulfill({ json: { users: [user] } });
  });
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  await page.locator('#staff-show-inactive').check();
  const row = page.locator('[data-staff-id="34"]'), name = row.getByLabel('Display name for Inactive account');
  const email = row.getByLabel('Email address for Inactive account'), save = row.getByRole('button', { name: 'Save changes' });
  const checkEmail = async () => {
    assert.equal(await email.inputValue(), '');
    assert.ok(await row.getByRole('textbox', { name: /Email address/, description: /Used for sign-in and notifications/ }).isVisible());
    assert.ok(await row.getByRole('textbox', { name: /Email address/, description: /Email address is required/ }).isVisible(),
      source + ' refresh must keep the correction on the empty email');
    assert.ok(await page.getByText('Email address is required.', { exact: true }).isVisible());
  };
  await row.locator('.settings-staff-summary').click();
  await name.fill('Discard this edit');
  await save.click();
  await checkEmail();
  assert.ok(await email.evaluate(input => input === document.activeElement));
  assert.match(await staffLiveMessages(page), /Email address is required/);
  const refresh = page.locator('#' + source + '-refresh');
  delay = true;
  try {
    await Promise.all([page.waitForRequest(source === 'staff' ? endpoint : settings), confirmByKeyboard(page, refresh)]);
    assert.equal(await name.inputValue(), 'Discard this edit');
    await assert.rejects(row.locator('.settings-staff-actions .primary-button').click({ timeout: 350 }), /Timeout/);
    if (source === 'staff') {
      await page.locator('#settings-cancel-loading').press('Enter');
      assert.ok(await refresh.evaluate(button => button === document.activeElement && !button.disabled));
      assert.equal(await name.inputValue(), 'Discard this edit');
      await checkEmail();
    }
  } finally { pending.resolve(); }
  if (source === 'staff') await confirmByKeyboard(page, refresh);
  await page.locator('#staff-refresh:enabled').waitFor();
  assert.ok(await refresh.evaluate(button => button === document.activeElement));
  assert.equal(await name.inputValue(), 'Inactive account');
  assert.ok(await row.getByRole('button', { name: 'Cancel' }).isDisabled());
  assert.ok(await save.isEnabled());
  assert.deepEqual(writes, []);
  await checkEmail();
  await scan('staff-email-validation-after-' + source + '-refresh');
}

async function verifyStaffValidationRecovery(page, scan) {
  const pending = Promise.withResolvers();
  let reads = 0, writes = 0;
  await page.route('https://asap.test/api/asap/staff/users', async route => {
    if (route.request().method() !== 'GET') writes++;
    if (++reads === 2) {
      await pending.promise;
      return route.fulfill({ status: 503, json: { message: 'Roster unavailable' } });
    }
    return route.fulfill({ json: { users: [] } });
  });
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  const refresh = page.locator('#staff-refresh'), email = page.locator('#staff-add-email');
  const status = page.locator('#staff-access-status[role="status"][aria-live="polite"]');
  const required = 'Email address is required.';
  await page.locator('#staff-add-toggle').click();
  await page.locator('#staff-add-submit').click();
  assert.equal(await status.innerText(), required);
  assert.ok(await email.evaluate(input => input === document.activeElement));
  try {
    await Promise.all([page.waitForRequest('**/staff/users'), refresh.press('Enter')]);
    await assert.rejects(page.locator('#staff-add-cancel').click({ timeout: 350 }), /Timeout/);
  } finally { pending.resolve(); }
  await status.filter({ hasText: 'Roster unavailable' }).waitFor();
  assert.match(await staffLiveMessages(page), /Roster unavailable/);
  assert.ok(await page.getByRole('textbox', { name: 'Email address', description: /Used for sign-in and notifications/ }).isVisible());
  const during = await page.getByText(required, { exact: true }).isVisible();
  const described = await email.evaluate(input => input.ariaDescribedByElements.map(node => node.textContent));
  await scan('staff-validation-failed-roster');
  await refresh.click();
  await page.locator('#staff-refresh:enabled').waitFor();
  assert.equal(reads, 3);
  assert.equal(writes, 0);
  assert.ok(await email.isVisible());
  assert.equal(await email.inputValue(), '');
  assert.deepEqual([during, await status.innerText()], [true, required]);
  assert.ok(described.includes(required));
  assert.ok(await page.getByRole('textbox', { name: 'Email address', description: /Email address is required/ }).isVisible());
  await scan('staff-validation-recovered-roster');
  await email.fill('corrected@example.org');
  assert.equal(await status.textContent(), '');
  assert.equal(await email.getAttribute('aria-describedby'), 'staff-add-email-help');
}

async function verifyStaffDraftConflict(page, scan, outcome, account) {
  const endpoint = 'https://asap.test/api/asap/staff/users';
  const users = ['35', '36'].map(id => ({ id, role: 'staff', organizationId: 2, active: true, version: 'v1',
    displayName: 'Account ' + id, userPrincipalName: id + '@example.org', notificationEmail: id + '@example.org' }));
  const saved = { ...users[1], displayName: 'Intentional edit', version: 'v2' };
  const updated = { ...users[0], displayName: 'Changed elsewhere', version: 'v2' };
  const roster = account === 'changed' ? [updated, saved] : [saved];
  const writes = [];
  let reads = 0;
  const routeStaff = route => {
    const request = route.request();
    if (request.method() === 'GET') {
      assert.equal(request.url(), endpoint + '?orgId=2');
      return route.fulfill({ json: { users: ++reads === 1 ? users : roster } });
    }
    writes.push([request.method(), request.url(), request.postDataJSON().version]);
    if (outcome === 'uncertain') return route.fulfill({ status: 503, json: { message: 'Response lost' } });
    return route.fulfill({ json: { user: saved, cleanup: {
      rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0
    } } });
  };
  await page.route(endpoint + '**', routeStaff);
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=2#settings-staff', { waitUntil: 'networkidle' });
  const row = page.locator('[data-staff-id="35"]'), other = page.locator('[data-staff-id="36"]');
  for (const account of [row, other]) await account.locator('.settings-staff-summary').click();
  const email = row.getByLabel(/^Email address/), name = row.getByLabel(/^Display name/);
  const save = row.getByRole('button', { name: 'Save changes' }), cancel = row.getByRole('button', { name: 'Cancel' });
  const correction = page.getByText('Email address is required.', { exact: true });
  await name.fill('Retained name');
  await email.fill('');
  await save.click();
  assert.ok(await correction.isVisible());
  assert.ok(await row.getByRole('textbox', { description: 'Used for sign-in and notifications. Email address is required.', exact: true }).isVisible());
  if (outcome === 'successful' && account === 'changed') {
    const peer = other.getByLabel(/^Email address/), add = page.locator('#staff-add-email');
    await peer.fill('');
    await other.getByRole('button', { name: 'Save changes' }).click();
    assert.ok(await peer.evaluate(input => input === document.activeElement));
    await page.locator('#staff-add-toggle').click();
    await page.locator('#staff-add-submit').click();
    assert.ok(await add.evaluate(input => input === document.activeElement));
    const invalid = page.getByRole('textbox', { name: /^Email address/, description: /Used for sign-in and notifications.*Email address is required/ });
    assert.equal(await invalid.count(), 3);
    const ids = await invalid.evaluateAll(inputs => inputs.map(input =>
      input.ariaDescribedByElements.find(node => node.textContent.includes('Email address is required')).id));
    assert.equal(new Set(ids).size, 3);
    await scan('staff-concurrent-email-corrections');
    await add.press('Escape');
    assert.equal(await invalid.count(), 2);
    await peer.fill(users[1].userPrincipalName);
    assert.equal(await invalid.count(), 1);
    assert.ok(await row.getByRole('textbox', { description: /Email address is required/ }).isVisible());
  }
  assert.deepEqual(writes, []);
  await other.getByLabel(/^Display name/).fill('Intentional edit');
  await other.getByRole('button', { name: 'Save changes' }).click();
  if (outcome === 'uncertain') {
    await page.locator('#settings-message').filter({ hasText: /uncertain.*503/ }).waitFor();
    await page.locator('#settings-form[inert]:not([aria-busy])').waitFor();
    assert.equal(reads, 1);
    await page.locator('#settings-refresh').press('Enter');
  } else {
    await page.locator('#staff-access-status.success').waitFor();
  }
  await page.locator('#settings-form:not([inert])').waitFor();
  const guidance = account === 'changed'
    ? 'Saved values changed elsewhere. Your draft is retained. Cancel to load the saved values before editing again.'
    : 'This account is no longer in the current roster. Your draft is retained. Cancel to discard this draft.';
  await row.getByText(guidance, { exact: true }).waitFor();
  assert.equal(reads, 2);
  assert.equal(await email.inputValue(), '');
  assert.equal(await name.inputValue(), 'Retained name');
  assert.ok(await save.isDisabled());
  assert.ok(await cancel.isEnabled());
  assert.equal(await correction.count(), 0);
  assert.ok(await row.getByRole('textbox', { description: 'Used for sign-in and notifications.', exact: true }).isVisible());
  await scan(account + '-staff-draft-' + outcome);
  await cancel.click();
  if (account === 'changed') {
    assert.equal(await name.inputValue(), updated.displayName);
    assert.equal(await email.inputValue(), updated.userPrincipalName);
    assert.equal(await row.getByText(guidance).count(), 0);
  } else assert.equal(await row.count(), 0);
  assert.deepEqual(writes, [['PUT', endpoint + '/36', 'v1']]);
  await page.unroute(endpoint + '**', routeStaff);
}

async function verifyStaffRejections(page, scan) {
  const endpoint = 'https://asap.test/api/asap/staff/users';
  const users = ['37', '38'].map(id => ({ id, role: 'staff', organizationId: 2, active: true, version: 'v1',
    displayName: 'Pat Smith', userPrincipalName: id + '@example.org', notificationEmail: id + '@example.org' }));
  const writes = [];
  const routeStaff = async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: { users } });
    const { email, version } = request.postDataJSON();
    writes.push([request.method(), email, version]);
    if (email === 'corrected@example.org') {
      users[1] = { ...users[1], userPrincipalName: email, notificationEmail: email, version: 'v2' };
      return route.fulfill({ json: { user: users[1], cleanup: {
        rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0
      } } });
    }
    return route.fulfill({ status: 409, json: { code: 'identity_already_exists' } });
  };
  await page.route(endpoint + '**', routeStaff);
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  const status = page.locator('#staff-access-status');
  const row = id => page.locator('[data-staff-id="' + id + '"]');
  const restored = [];
  for (const { id } of users) {
    await row(id).locator('.settings-staff-summary').click();
    await row(id).getByLabel(/^Email address/).fill('duplicate@example.org');
    const save = row(id).getByRole('button', { name: 'Save changes' });
    await Promise.all([page.waitForResponse(endpoint + '/' + id), save.press('Enter')]);
    await page.locator('#settings-form:not([inert])').waitFor();
    restored.push(await save.evaluate(button => button === document.activeElement));
  }
  const duplicate = status.getByText(/already exists/);
  const messages = await duplicate.allInnerTexts();
  await row('38').getByLabel(/^Email address/).fill('corrected@example.org');
  await row('38').getByRole('button', { name: 'Save changes' }).click();
  await status.filter({ hasText: /Staff changes saved/ }).waitFor();
  assert.equal(await duplicate.count(), 1);
  const color = locator => locator.evaluate(element => getComputedStyle(element).color);
  const distinct = await color(duplicate) !== await color(status.getByText(/Staff changes saved/));
  assert.deepEqual({ restored, messages: new Set(messages).size, distinct },
    { restored: [true, true], messages: 2, distinct: true });
  assert.deepEqual(writes, [['PUT', 'duplicate@example.org', 'v1'], ['PUT', 'duplicate@example.org', 'v1'],
    ['PUT', 'corrected@example.org', 'v1']]);
  await scan('staff-same-name-rejection-and-success');
  await page.unroute(endpoint + '**', routeStaff);
}

async function verifyStaffRecovery(page, scan) {
  const users = ['30', '31'].map(id => ({ id, role: 'staff', organizationId: 2, active: true,
    userPrincipalName: id + '@example.org', notificationEmail: null, displayName: 'Account ' + id, version: 'v1' }));
  const writes = [];
  let reads = 0, sessionUnavailable = false;
  const session = 'https://asap.test/api/asap/staff/session';
  const staff = { id: '20', tenantId: 'fixture-tenant', role: 'super_admin', organizationId: 1, displayName: 'Fixture Staff', version: 'actor-v1' };
  const failedCheck = Promise.withResolvers();
  await page.route(session, async route => {
    if (sessionUnavailable) return route.fulfill(await failedCheck.promise);
    return route.fulfill({ json: { authenticated: true, accessAllowed: true, staff, antiforgeryToken: 'fixture-token' } });
  });
  await page.route('https://asap.test/api/asap/staff/users', route => {
    reads++;
    if (reads === 2 || reads === 3) return route.fulfill({ status: 503, json: { message: 'Roster review unavailable' } });
    return route.fulfill({ json: { users } });
  });
  await page.route('https://asap.test/api/asap/staff/users/30', route => {
    writes.push([route.request().method(), route.request().postDataJSON()]);
    return route.fulfill({ status: 503, json: { message: 'Response lost' } });
  });
  await page.goto('about:blank');
  await page.goto('https://asap.test/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  const name = id => page.getByLabel('Display name for Account ' + id, { exact: true });
  for (const { id } of users) {
    await page.locator('[data-staff-id="' + id + '"] .settings-staff-summary').click();
    await name(id).fill('Draft ' + id);
  }
  const header = page.locator('#settings-message'), status = page.locator('#app-status');
  const queue = page.locator('[data-view="queue"]');
  const settings = page.locator('#settings-view');
  const checkResolved = async () => {
    assert.equal(await header.textContent(), '');
    assert.doesNotMatch(await status.textContent(), /uncertain/i);
    assert.equal(await page.locator('#staff-access-status').textContent(), '');
    assert.doesNotMatch(await settings.ariaSnapshot(), /Roster review unavailable/);
  };
  await decideConfirmation(page, () => page.locator('#settings-discard').press('Enter'), dialog => dialog.accept());
  const issue = page.locator('#settings-roster-status');
  await issue.filter({ hasText: /refresh roster/i }).waitFor();
  assert.match(await issue.textContent(), /Roster review unavailable/);
  for (const { id } of users) assert.equal(await name(id).inputValue(), 'Draft ' + id);
  const save = page.locator('[data-staff-id="30"]').getByRole('button', { name: 'Save changes' });
  sessionUnavailable = true;
  await save.press('Enter');
  // Let the inert editor lose native focus before the session check finishes.
  await page.waitForFunction(() => document.querySelector('#settings-form').inert && document.activeElement === document.body);
  failedCheck.resolve({ status: 503, json: { message: 'Session check unavailable' } });
  await page.locator('#staff-access-status').filter({ hasText: 'Session check unavailable' }).waitFor();
  assert.doesNotMatch(await staffLiveMessages(page), /uncertain|may have committed/i);
  assert.deepEqual(writes, []);
  assert.equal(await name('30').inputValue(), 'Draft 30');
  assert.ok(await save.evaluate(button => button === document.activeElement && !button.disabled && !button.closest('[inert]')));
  await scan('session-check-failed-before-staff-save');
  sessionUnavailable = false;
  await save.press('Enter');
  await header.filter({ hasText: 'uncertain' }).waitFor();
  assert.match(await issue.innerText(), /staff drafts.*reload settings/i);
  assert.match(await status.textContent(), /uncertain.*503/);
  await page.locator('#settings-form[inert]:not([aria-busy])').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-refresh', 'Uncertain Save leaves keyboard access to recovery');
  await page.locator('#settings-refresh').press('Enter');
  await page.locator('#staff-verification-status').filter({ hasText: /Roster review unavailable/ }).waitFor();
  assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), true);
  const locked = (await accessibleNodes(page)).filter(node => node.role.value === 'StaticText')
    .map(node => node.name.value).join(' ');
  assert.match(locked, /uncertain/i);
  assert.match(locked, /reload settings/i);
  assert.doesNotMatch(locked, /refresh roster/i);
  assert.ok(locked.includes('Roster review unavailable'), 'The locked roster failure must reach the accessibility tree');
  await scan('locked-staff-review-failed');
  await page.locator('#settings-refresh').press('Enter');
  await page.locator('#settings-form:not([inert])').waitFor();
  assert.equal(reads, 4);
  assert.equal(await issue.textContent(), '');
  for (const { id } of users) assert.equal(await name(id).inputValue(), 'Draft ' + id);
  await checkResolved();
  await name('31').fill('Still editing');
  await scan('recovered-staff-with-competing-draft');
  await decideConfirmation(page, () => queue.click(), dialog => dialog.dismiss());
  assert.equal(await name('31').inputValue(), 'Still editing');
  await decideConfirmation(page, () => queue.click(), dialog => dialog.accept());
  await page.locator('#queue-view').waitFor();
  await page.locator('#settings-view-tab').press('Enter');
  await name('31').waitFor();
  assert.equal(await name('31').inputValue(), 'Account 31');
  await checkResolved();
  assert.deepEqual(writes, [['PUT', { version: 'v1', email: '30@example.org', displayName: 'Draft 30', role: 'staff', organizationId: 2 }]]);
  assert.equal(reads, 5, 'Reentry adds one fresh roster read');
  // Retire the tenant-bound session before restoring the ordinary shell fixture.
  await page.goto('about:blank');
  await page.unroute(session);
}

function confirmByKeyboard(page, opener) {
  return decideConfirmation(page, () => opener.press('Enter'), async () => {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  });
}

// Chromium omits inert descendants from its accessibility tree. DOM snapshots can include them.
async function accessibleNodes(page) {
  const evidence = await page.context().newCDPSession(page);
  try {
    const { nodes } = await evidence.send('Accessibility.getFullAXTree');
    return nodes.filter(node => !node.ignored);
  } finally { await evidence.detach(); }
}

async function verifyReadLock(page, prove, rosterOnly = false) {
  assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), !rosterOnly,
    'Only a global read locks ordinary settings');
  assert.equal(await page.locator('.settings-staff-roster').evaluate(node => Boolean(node.closest('[inert]'))), true,
    'An explicit read protects mounted staff editors through roster acceptance');
  for (const id of ['settings-refresh', 'staff-refresh']) {
    assert.ok(await page.locator('#' + id).isDisabled(), id + ' must not supersede an authorized read');
  }
  const discard = page.locator('#settings-discard');
  assert.ok(await discard.isDisabled() || await discard.evaluate(node => Boolean(node.closest('[inert]'))));
  const cancel = page.getByRole('button', { name: 'Cancel loading', exact: true });
  assert.ok((await prove(cancel)).fullVertical);
  const progress = page.locator((rosterOnly ? '#settings-roster-status' : '#settings-message') + '[role="status"][aria-live="polite"]');
  const message = await progress.innerText();
  assert.match(message, /loading|discarding|refreshing/i);
  const tree = await accessibleNodes(page);
  assert.ok(tree.some(node => node.role.value === 'StaticText' && node.name.value.includes(message)), message);
  assert.ok(tree.some(node => node.role.value === 'button' && node.name.value === 'Cancel loading'));
  assert.ok(!tree.some(node => node.role.value === 'button' && node.name.value === 'Add staff'));
  return cancel;
}

async function verifyUnavailableCancel(page, prove, scan) {
  const endpoint = 'http://asap.test/api/asap/staff/users';
  const account = { id: '30', displayName: 'Example 30 v1', userPrincipalName: '30@example.org',
    notificationEmail: '30@example.org', role: 'staff', organizationId: 2, active: true, version: 'v1' };
  const peer = { ...account, id: '31', displayName: 'Peer', userPrincipalName: '31@example.org', notificationEmail: '31@example.org' };
  const writes = [];
  const refresh = page.locator('#staff-refresh');
  const row = page.locator('[data-staff-id="30"]');
  for (const [action, result] of [['staff-refresh', 'empty'], ['settings-refresh', 'failed'],
    ['settings-discard', 'incomplete'], ['settings-refresh', 'canceled'], [null, 'peer'], [null, 'idle']]) {
    const gate = Promise.withResolvers();
    const remaining = result === 'peer' ? [peer] : [];
    let reads = 0, stopped = false;
    const routeStaff = async route => {
      const request = route.request();
      if (request.method() !== 'GET') {
        writes.push([request.method(), request.url(), request.postDataJSON()]);
        return route.fulfill({ status: 409, json: { code: 'stale_version' } });
      }
      if (++reads === 1) return route.fulfill({ json: { users: [account, ...remaining] } });
      if (reads === 3) {
        await gate.promise;
        if (stopped) return;
        if (result === 'failed') return route.fulfill({ status: 503, json: { message: 'Roster unavailable' } });
        if (result === 'incomplete') return route.fulfill({ json: { users: [{}] } });
      }
      return route.fulfill({ json: { users: remaining } });
    };
    await page.route(endpoint + '**', routeStaff);
    try {
      await refresh.press('Enter');
      await row.locator('.settings-staff-summary').press('Enter');
      await row.getByLabel(/^Display name/).fill('New Name');
      await row.getByRole('button', { name: 'Save changes' }).press('Enter');
      await row.getByText(/no longer in the current roster/).waitFor();
      await page.locator('#settings-form:not([inert])').waitFor();
      assert.deepEqual(writes.splice(0), [['PUT', endpoint + '/30', { version: 'v1', displayName: 'New Name',
        email: '30@example.org', role: 'staff', organizationId: 2 }]]);
      if (action) {
        const note = page.locator('#patron-login-note');
        const globalRead = action !== 'staff-refresh';
        if (globalRead) {
          await page.locator('#settings-nav-patron').press('Enter');
          await note.fill('Retain this configuration draft');
          await page.locator('#settings-nav-staff').press('Enter');
          await page.route('**/api/asap/staff/settings?orgId=system', route => route.fulfill({
            json: { ...settingsData('system'), version: 'unaccepted-v2' }
          }), { times: 1 });
        }
        const [request] = await Promise.all([page.waitForRequest(endpoint), confirmByKeyboard(page, page.locator('#' + action))]);
        const cancel = await verifyReadLock(page, prove, action === 'staff-refresh');
        await row.locator('button', { hasText: 'Cancel' }).dispatchEvent('click');
        assert.equal(await row.locator('input[type="text"]').inputValue(), 'New Name');
        assert.equal(await page.locator('#settings-version').inputValue(), 'settings-v1');
        if (globalRead) assert.equal(await note.inputValue(), 'Retain this configuration draft');
        if (result === 'canceled') await cancel.press('Enter');
        if (result === 'failed') await page.locator('#settings-nav-patron').press('Enter');
        const focus = await page.evaluate(() => document.activeElement.id);
        gate.resolve();
        const response = await request.response();
        if (response) await response.finished();
        await page.waitForFunction(() => !document.querySelector('#staff-refresh').disabled && !document.querySelector('#settings-refresh').disabled);
        assert.equal(reads, 3);
        assert.deepEqual(writes, []);
        if (result === 'empty') {
          assert.equal(await row.count(), 0);
          await prove(refresh);
          await assertHiddenSettingsFooter(page);
          await scan('discard-unavailable-empty');
          continue;
        }
        if (result === 'failed') assert.equal(await page.evaluate(() => document.activeElement.id), focus);
        else await prove(page.locator('#' + action));
        if (result !== 'canceled') {
          const feedback = await page.locator('#settings-roster-status').innerText();
          assert.match(feedback, result === 'failed' ? /Roster unavailable/ : /incomplete/);
          assert.match(feedback, /retained/i);
          assert.match(feedback, /refresh roster/i);
        }
        assert.equal(await page.locator('#settings-version').inputValue(), 'settings-v1');
        assert.equal(await note.inputValue(), 'Retain this configuration draft');
        if (result !== 'failed') await page.locator('#settings-nav-patron').press('Enter');
        await note.fill('');
        await page.locator('#settings-nav-staff').press('Enter');
        assert.equal(await row.getByLabel(/^Display name/).inputValue(), 'New Name');
      }
      const other = page.locator('[data-staff-id="31"]');
      if (remaining.length) {
        await other.locator('.settings-staff-summary').press('Enter');
        await other.getByLabel(/^Display name/).fill('Unrelated draft');
      }
      await row.getByRole('button', { name: 'Cancel' }).press('Enter');
      assert.equal(await row.count(), 0);
      await prove(refresh);
      assert.equal(await page.locator('#settings-discard').isVisible(), Boolean(remaining.length));
      assert.equal(reads, action ? 3 : 2);
      assert.deepEqual(writes, []);
      await scan('cancel-unavailable-' + result);
      if (remaining.length) {
        assert.equal(await other.getByLabel(/^Display name/).inputValue(), 'Unrelated draft');
        await other.getByRole('button', { name: 'Cancel' }).press('Enter');
      }
      await page.locator('#staff-refresh:enabled').waitFor();
    } finally {
      stopped = true;
      gate.resolve();
      await page.unroute(endpoint + '**', routeStaff);
    }
  }
  await refresh.press('Enter');
  await page.locator('#staff-refresh:enabled').waitFor();
}

async function verifyAutomaticDecisions(page, prove, scan) {
  const endpoint = 'http://asap.test/api/asap/staff/users';
  const refresh = page.locator('#staff-refresh');
  const dialog = page.locator('#confirmation-dialog');
  const deactivate = page.getByRole('button', { name: 'Deactivate', exact: true });
  const writes = [];
  const reject = route => {
    const request = route.request();
    writes.push([request.method(), request.url(), request.postDataJSON()]);
    return route.fulfill({ status: 400, json: { code: 'invalid_version' } });
  };
  await page.route(endpoint + '/*', reject);
  await page.locator('.settings-staff-summary').press('Enter');
  for (const [change, users] of [['unchanged', [fixtureStaff]], ['version', [{ ...fixtureStaff, version: 'user-v2' }]], ['absent', []]]) {
    if (change === 'absent') {
      await page.locator('#staff-add-toggle').click();
      await page.locator('#staff-add-submit').click();
    }
    await page.locator('#settings-nav-patron').press('Enter');
    const pending = Promise.withResolvers();
    await page.route(endpoint, async route => {
      await pending.promise;
      await route.fulfill({ json: { users } });
    }, { times: 1 });
    try {
      await Promise.all([page.waitForRequest(endpoint), page.locator('#settings-nav-staff').press('Enter')]);
      assert.ok(await page.locator('#settings-cancel-loading').isHidden());
      await deactivate.press('Enter');
      await dialog.waitFor();
    } finally { pending.resolve(); }
    await page.locator('#staff-refresh:enabled').waitFor();
    if (change === 'unchanged') {
      // The modal must remain actionable after the identical response.
      assert.ok(await dialog.isVisible());
      await scan('unchanged-automatic-roster-confirmation');
    } else {
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(writes.length, change === 'version' ? 1 : 2);
      if (change === 'absent') break;
      await deactivate.press('Enter');
      await dialog.waitFor();
    }
    await page.keyboard.press('Tab');
    await Promise.all([page.waitForResponse(endpoint + '/20'), page.keyboard.press('Enter')]);
    await page.locator('#staff-access-status').filter({ hasText: /Refresh roster to obtain the current staff version/ }).waitFor();
    await page.locator('#settings-form:not([inert])').waitFor();
  }
  await page.unroute(endpoint + '/*', reject);
  assert.deepEqual(writes, [['DELETE', endpoint + '/20', { version: 'user-v1' }],
    ['DELETE', endpoint + '/20', { version: 'user-v2' }]]);
  assert.equal(await page.locator('.settings-staff-row').count(), 0);
  await prove(refresh);
  const status = page.locator('#staff-access-status');
  assert.match(await status.innerText(), /no longer/i);
  assert.match(await status.innerText(), /Email address is required/);
  await page.locator('#settings-nav-patron').press('Enter');
  await page.locator('#settings-nav-staff').press('Enter');
  await page.locator('#staff-refresh:enabled').waitFor();
  await page.locator('.settings-staff-summary').waitFor();
  assert.doesNotMatch(await status.innerText(), /no longer/i);
  assert.ok(await page.getByRole('textbox', { name: 'Email address', description: /Email address is required/ }).isVisible());
  await page.locator('#staff-add-cancel').press('Enter');
}

async function runSourceComponents(artifacts) {
  await fs.mkdir(artifacts, { recursive: true });
  const axe = await fs.readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  const html = (await fs.readFile(path.join(frontend, 'staff/index.html'), 'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  const states = [];
  for (const configuration of [
    { name: 'desktop', width: 1280, height: 900, zoom: 1 }, { name: 'mobile', width: 390, height: 844, zoom: 1 },
    { name: 'native-200', width: 1280, height: 900, zoom: 2 },
    { name: 'native-200-wrapped', width: 1000, height: 900, zoom: 2 },
    { name: 'native-400', width: 1440, height: 900, zoom: 4 }
  ]) {
    const extension = path.join(__dirname, 'native-zoom-extension');
    const context = await chromium.launchPersistentContext(path.join(artifacts, `${configuration.name}-profile`), {
      channel: 'chromium', headless: true, viewport: configuration.zoom === 1 ? { width: configuration.width, height: configuration.height } : null,
      ignoreDefaultArgs: configuration.name === 'desktop' ? ['--hide-scrollbars'] : [],
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `--window-size=${configuration.width},${configuration.height}`]
    });
    const errors = [], external = [], writes = [];
    const wrappedPickerLabel = configuration.name === 'native-200-wrapped'
      ? ' · Extended catalog details describe this option and its use across participating libraries.'.repeat(24) : '';
    let tomChoicesAvailable = true, shortFooterFixtures = false;
    let patronCodeLookupAvailable = true;
    let savedPatronOverrides, savedCommonCreators, libraryVersion = 'settings-v1', systemSaveFixture;
    let configurationRead, rosterRead, releaseRosterRead, beforeLibraryRead;
    let organizationCatalog = organizations;
    try {
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (!['http://asap.test', 'https://asap.test'].includes(url.origin)) { external.push(url.href); return route.abort(); }
        if (url.pathname === '/api/asap/staff/session') return route.fulfill({ json: { authenticated: true, antiforgeryToken: 'fixture-token' } });
        if (route.request().method() === 'POST' && isEmailPreview(route.request(), new URL(page.url()).origin)) {
          // This source-only fixture inserts only the title token into otherwise literal drafts.
          const { subject, body } = route.request().postDataJSON();
          const bodyText = body.replaceAll('{{title}}', 'Example title');
          const bodyHtml = bodyText.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
            .replaceAll('é', '&#xE9;').replaceAll('\n', '<br>');
          return route.fulfill({ json: { subject: subject.replaceAll('{{title}}', 'Example title').trim(), bodyText, bodyHtml } });
        }
        if (url.pathname === '/api/asap/staff/settings') {
          if (route.request().method() !== 'GET') {
            const body = route.request().postDataJSON();
            writes.push(body);
            if (body.orgId === 'system' && systemSaveFixture) {
              const configured = systemSaveFixture.stored.configuredSystem;
              Object.assign(configured.workflow, body.workflow);
              Object.assign(configured.patron, body.patron);
              systemSaveFixture.version = `settings-v${writes.length + 1}`;
              return route.fulfill({ json: { code: 'saved', data: { orgId: body.orgId, version: systemSaveFixture.version } } });
            }
            if (body.orgId === '2') {
              if (body.patron.loginNote === rejectedLoginNote) {
                return route.fulfill({ status: 400, json: { code: 'settings_invalid', message: loginNoteError } });
              }
              savedPatronOverrides = body.patron;
              if (Array.isArray(body.workflow.commonAuthorsList)) savedCommonCreators = body.workflow.commonAuthorsList;
              libraryVersion = 'settings-v2';
            }
            return route.fulfill({ json: { code: 'saved', data: { orgId: body.orgId, version: 'settings-v2' } } });
          }
          if (configurationRead) await configurationRead;
          const scope = url.searchParams.get('orgId');
          const data = scope === 'system' && systemSaveFixture || settingsData(scope);
          if (shortFooterFixtures) {
            if (data.organization) data.organization.name = 'Library Two ' + 'LongLibraryName'.repeat(6);
            data.stored.configuredSystem.patron.loginNote = inheritedLoginNote;
            data.stored.configuredSystem.publicationOptions = { exists: true, values: [
              { id: 'book', label: 'Printed book', enabled: true, sortOrder: 10 },
              { id: 'video', label: 'Video', enabled: true, sortOrder: 20 }
            ] };
            data.stored.templates[0].body = shortTemplateBody;
          }
          if (data.orgId === '2') {
            const response = await beforeLibraryRead?.();
            if (response) return route.fulfill(response);
            if (savedPatronOverrides) data.stored.libraryOverride.patron = savedPatronOverrides;
            if (savedCommonCreators) data.stored.libraryOverride.commonCreators = { exists: true, values: savedCommonCreators };
            data.version = libraryVersion;
          }
          return route.fulfill({ json: data });
        }
        if (url.pathname === '/api/asap/staff/settings/reset' && route.request().method() === 'POST') {
          // A concurrent change after the first reset invalidates the next reset's version.
          if (libraryVersion === 'settings-v3') libraryVersion = 'settings-v4';
          if (route.request().postDataJSON().version !== libraryVersion) {
            return route.fulfill({ status: 409, json: { code: 'stale_version', message: 'These settings changed in another session.' } });
          }
          savedPatronOverrides = undefined;
          savedCommonCreators = undefined;
          libraryVersion = 'settings-v3';
          return route.fulfill({ json: { code: 'reset', data: { orgId: '2', version: libraryVersion } } });
        }
        if (url.pathname === '/api/asap/staff/organizations') return route.fulfill({ json: { data: organizationCatalog } });
        if (url.pathname === '/api/asap/staff/polaris/promotion-toms') return route.fulfill({ json: { data: tomChoicesAvailable ? [
          { searchCode: 'ebk', description: 'eBook' }, { searchCode: 'aeb', description: 'eAudiobook' },
          ...Array.from({ length: 50 }, (_, index) => ({
            searchCode: `mt${index}`, description: `Material type ${index}${index === 47 ? wrappedPickerLabel : ''}`
          }))
        ] : [] } });
        if (url.pathname === '/api/asap/staff/polaris/patron-codes') {
          if (!patronCodeLookupAvailable) return route.fulfill({ status: 503, json: { message: 'Patron-code lookup unavailable' } });
          return route.fulfill({ json: { data: [
            { id: 1, description: 'Adult' }, { id: 2, description: 'Child' }, { id: 3, description: 'Visitor' },
            ...Array.from({ length: 16 }, (_, index) => ({
              id: index + 4, description: `Walk-in card ${String(index + 4).padStart(2, '0')}${index + 4 === 18 ? wrappedPickerLabel : ''}`
            }))
          ] } });
        }
        if (url.pathname === '/api/asap/staff/email-operations/test-context') {
          const organizationId = Number(url.searchParams.get('organizationId'));
          return route.fulfill({ json: { code: 'ok', data: { organizationId, configurationVersion: 'a'.repeat(64),
            scopeName: organizationId === 1 ? 'System' : 'Library Two', fromAddress: 'fixture@example.org',
            fromName: 'Fixture', recipient: 'reviewer@example.org', deliveryMode: 'file', state: 'ready' } } });
        }
        if (url.pathname === '/api/asap/staff/users') {
          if (route.request().method() !== 'GET') { writes.push({ staff: route.request().postDataJSON() }); return route.fulfill({ status: 400, json: { message: 'Unexpected staff mutation in the presentation fixture.' } }); }
          if (rosterRead) await rosterRead;
          return route.fulfill({ json: { canAssignSuperAdmin: true, users: [fixtureStaff] } });
        }
        if (url.pathname === '/staff/') return route.fulfill({ contentType: 'text/html', body: html });
        const file = path.resolve(frontend, `.${decodeURIComponent(url.pathname)}`);
        assert.ok(file.startsWith(frontend + path.sep));
        return route.fulfill({ path: file });
      });
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      const page = context.pages()[0] || await context.newPage();
      page.on('pageerror', error => errors.push(error.message)); rejectNativeDialogs(page, errors);
      await page.goto('http://asap.test/staff/', { waitUntil: 'networkidle' });
      const initialRatio = await page.evaluate(() => devicePixelRatio);
      const zoom = await worker.evaluate(async value => {
        const tab = (await chrome.tabs.query({})).find(item => item.url.startsWith('http://asap.test/'));
        await chrome.tabs.setZoomSettings(tab.id, { mode: 'automatic', scope: 'per-tab' });
        await chrome.tabs.setZoom(tab.id, value); return chrome.tabs.getZoom(tab.id);
      }, configuration.zoom);
      assert.ok(Math.abs(zoom - configuration.zoom) < .000001, `Actual browser zoom: ${zoom}`);
      await page.waitForFunction(({ ratio, zoom }) => Math.abs(devicePixelRatio / ratio - zoom) < .01, { ratio: initialRatio, zoom });
      await page.evaluate(async () => {
        document.getElementById('workspace').hidden = false; document.getElementById('queue-view').hidden = true;
        document.getElementById('settings-view').hidden = false;
        document.getElementById('app-status').textContent = '';
        const { createSettingsController } = await import('/staff/js/settings.js');
        const { createNavigationController } = await import('/staff/js/navigation.js');
        const actor = { id: '1', role: 'super_admin', organizationId: 1 };
        const navigation = createNavigationController({ router: { busy: () => false }, sessionIdentity: { actor: () => actor }, announce() {},
          getFeatures: () => [{ key: 'settings', inspectDeparture: window.accessibilitySettings.inspectDeparture,
            discardDeparture: () => { if (window.accessibilitySettings.isDirty()) window.accessibilitySettings.discardDraft(); } }] });
        window.accessibilitySettings = createSettingsController({ root: document.getElementById('settings-view'),
          tab: document.getElementById('settings-view-tab'), announce() {}, prepareDeparture: navigation.prepareDeparture });
        window.accessibilitySettings.bind(); window.accessibilitySettings.setStaff(actor);
        await window.accessibilitySettings.activate();
      });
      assert.equal(await page.evaluate(() => window.accessibilitySettings.isReady()), true,
        await page.locator('#settings-message').textContent());
      const receipt = { ...configuration, physicalWidth: configuration.width, physicalHeight: configuration.height,
        zoom, focus: [], creatorFallbacks: [], history: [], scrollCases: [], contrasts: [], accessibility: [] };
      const evidence = await context.newCDPSession(page);
      const captureView = async name => {
        const capture = await evidence.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = `${configuration.name}-${name}.png`;
        await fs.writeFile(path.join(artifacts, file), Buffer.from(capture.data, 'base64'));
        return file;
      };
      const scan = async name => {
        await page.evaluate(axe);
        const result = await page.evaluate(async () => ({ violations: (await axe.run()).violations.filter(item => ['serious', 'critical'].includes(item.impact)),
          overflow: document.documentElement.scrollWidth > innerWidth,
          missingImages: [...document.images].filter(node => node.getClientRects().length &&
            (!node.complete || node.naturalWidth === 0)).map(node => node.src),
          clippedControls: [...document.querySelectorAll('#settings-form :is(input, select, textarea, button), .settings-toolbar :is(select, button), .settings-save-bar button')]
            .filter(node => node.getClientRects().length && !node.closest('[popover]')).filter(node => {
              const bounds = node.getBoundingClientRect(), owner = (node.closest('fieldset, .settings-field, .settings-template-field, .settings-save-bar') || node.parentElement).getBoundingClientRect();
              return bounds.left < -1 || bounds.right > innerWidth + 1 || bounds.left < owner.left - 1 || bounds.right > owner.right + 1;
            }).map(node => node.id || node.getAttribute('aria-label') || node.textContent.trim()) }));
        receipt.accessibility.push({ name, ...result });
        assert.deepEqual(result.violations, [], `${configuration.name}/${name}: axe`);
        assert.equal(result.overflow, false, `${configuration.name}/${name}: page overflow`);
        assert.deepEqual(result.missingImages, [], `${configuration.name}/${name}: images`);
        assert.deepEqual(result.clippedControls, [], `${configuration.name}/${name}: child containment`);
      };
      const prove = async control => {
        // No scroll/focus repair, and this evidence precedes axe.
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const proof = await focusProof(control); receipt.focus.push(proof);
        const capture = await evidence.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        proof.screenshot = `${configuration.name}-focus-${receipt.focus.length}.png`;
        await fs.writeFile(path.join(artifacts, proof.screenshot), Buffer.from(capture.data, 'base64'));
        assert.equal(proof.active && proof.inViewport && proof.unobscured && proof.contained && proof.focusVisible && proof.outlineWidth >= 2 &&
          (!proof.fullVerticalRequired || proof.fullVertical),
          true, JSON.stringify(proof));
        return proof;
      };
      const footer = page.locator('.settings-save-bar');
      const resetTrigger = page.locator('#settings-reset-trigger');
      const scopeSelector = page.getByRole('combobox', { name: 'Settings scope', exact: true });
      const reload = page.locator('#settings-refresh');
      receipt.cleanSystem = await assertHiddenSettingsFooter(page);
      assert.equal(await scopeSelector.locator('option:checked').textContent(), 'System level');
      assert.equal(await resetTrigger.isHidden(), true);
      if (configuration.name === 'desktop') {
        await captureView('clean-system-settings');
        await page.locator('#settings-nav-staff').press('Enter');
        await page.locator('#staff-refresh:enabled').waitFor();
        await verifyAutomaticDecisions(page, prove, scan);
        await verifyUnavailableCancel(page, prove, scan);
        await page.locator('.settings-staff-summary').press('Enter');
        const name = page.getByLabel('Display name for Fixture Staff');
        const discard = page.locator('#settings-discard');
        const refreshRoster = page.locator('#staff-refresh');
        const loginNote = page.locator('#patron-login-note');
        for (const action of [reload, refreshRoster]) {
          await name.fill('Pending discard');
          rosterRead = new Promise(resolve => { releaseRosterRead = resolve; });
          try {
            await Promise.all([page.waitForRequest('**/api/asap/staff/users'), confirmByKeyboard(page, action)]);
            await verifyReadLock(page, prove, action === refreshRoster);
            await assert.rejects(name.click({ timeout: 350 }), /Timeout/);
            // Queued events bypass the browser's inert hit testing and native disabled checks.
            for (const control of [reload, discard, refreshRoster, page.locator('#staff-add-toggle'),
              page.locator('.settings-staff-editor .danger-button'), page.locator('.settings-staff-actions .primary-button')]) {
              await control.dispatchEvent('click');
            }
            assert.equal(await page.locator('#confirmation-dialog').isHidden(), true);
            assert.ok(await page.locator('#staff-add-form').isHidden());
            assert.equal(await name.inputValue(), 'Pending discard');
            assert.ok(await discard.isVisible());
            await scan('locked-' + await action.getAttribute('id'));
            if (action === refreshRoster) {
              await page.locator('#settings-nav-patron').press('Enter');
              await loginNote.fill('An unrelated draft');
              await loginNote.press('End');
            }
          } finally {
            releaseRosterRead();
            rosterRead = null;
          }
          if (action === refreshRoster) {
            await page.locator('#staff-refresh:enabled').waitFor({ state: 'attached' });
            await prove(loginNote);
            assert.equal(await loginNote.inputValue(), 'An unrelated draft');
            await loginNote.fill('');
            await page.locator('#settings-nav-staff').press('Enter');
            await page.locator('#staff-refresh:enabled').waitFor();
          } else await prove(action);
          await footer.waitFor({ state: 'hidden' });
          assert.equal(await name.inputValue(), 'Fixture Staff');
          await scan('footer-focus-after-' + await action.getAttribute('id'));
        }
        // Deliberate focus departure survives either barrier, even when the footer disappears.
        for (const action of [reload, discard]) {
          const gate = Promise.withResolvers();
          const endpoint = action === reload ? '**/api/asap/staff/settings?orgId=system' : '**/api/asap/staff/users';
          if (action === reload) await name.fill('Discard on reload');
          else {
            await page.locator('#settings-nav-patron').press('Enter');
            await loginNote.fill('Only a configuration edit');
            await Promise.all([page.waitForResponse(endpoint), page.locator('#settings-nav-staff').press('Enter')]);
            await page.locator('#staff-refresh:enabled').waitFor();
          }
          if (action === reload) configurationRead = gate.promise;
          else rosterRead = gate.promise;
          try {
            await Promise.all([page.waitForRequest(endpoint), confirmByKeyboard(page, action)]);
            await verifyReadLock(page, prove);
            assert.ok(await discard.isVisible());
            if (action === discard) {
              assert.equal(await loginNote.inputValue(), 'Only a configuration edit');
            }
            await page.locator('#settings-save-title').click();
            assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY');
          } finally {
            gate.resolve();
            configurationRead = rosterRead = null;
          }
          await footer.waitFor({ state: 'hidden' });
          await page.locator('#staff-refresh:enabled').waitFor();
          assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY', 'Leave deliberate focus departure alone');
        }
        await page.locator('#settings-nav-start').press('Enter');
        organizationCatalog = organizations.slice(0, 1);
        await reload.click();
        await page.locator('#settings-save-detail').filter({ hasText: 'The organization list is unavailable or incomplete.' }).waitFor();
        assert.equal(await page.evaluate(() => window.accessibilitySettings.isDirty()), false);
        assert.equal(await page.locator('#settings-save').isDisabled(), true);
        await scan('clean-settings-incomplete-organization-list');
        organizationCatalog = organizations;
        await reload.click();
        await page.waitForFunction(() => window.accessibilitySettings.isReady());
        await assertHiddenSettingsFooter(page);
      }
      if (configuration.name === 'mobile') await verifyFocusAfterFooterGrowth(page, prove, scan);
      const orientation = configuration.width / zoom <= 760 ? 'horizontal' : 'vertical';
      assert.equal(await page.locator('#settings-nav').getAttribute('aria-orientation'), orientation);
      const firstTab = page.locator('#settings-nav-start'); await firstTab.focus(); await page.keyboard.press(orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight');
      assert.equal(await page.locator('#settings-nav-polaris').evaluate(node => node === document.activeElement), true);
      assert.equal(await firstTab.getAttribute('aria-selected'), 'true');
      await page.keyboard.press('Enter'); assert.equal(await page.locator('#settings-nav-polaris').getAttribute('aria-selected'), 'true');
      await firstTab.click();
      const verifyShortcuts = async scope => {
        await verifyOverviewShortcuts(page, scope, configuration.zoom === 1 ? true : undefined);
        if (configuration.name !== 'mobile') return;
        const viewport = page.viewportSize();
        await page.setViewportSize({ width: 390, height: 260 });
        await page.waitForFunction(() => !document.getElementById('settings-view').classList.contains('bounded'));
        await verifyOverviewShortcuts(page, scope, false);
        await page.setViewportSize(viewport);
        await page.waitForFunction(() => document.getElementById('settings-view').classList.contains('bounded'));
      };
      await verifyShortcuts('system');
      if (configuration.name === 'desktop') {
        await page.locator('#settings-nav-smtp').click();
        const sender = page.locator('#email-from-name');
        await sender.fill('Fixture sender draft');
        await page.locator('#settings-nav-templates').click();
        assert.match(await page.locator('#email-template-sender').textContent(), /^Unsaved sender draft: Fixture sender draft/);
        await page.getByRole('button', { name: 'Edit sender identity' }).press('Enter');
        assert.equal(await sender.inputValue(), 'Fixture sender draft');
        await sender.fill('Fixture');
        await page.locator('#settings-nav-templates').click();
        assert.match(await page.locator('#email-template-sender').textContent(), /^Saved sender: Fixture <fixture@example.org>/);
        await page.locator('#settings-nav-smtp').click();
        const address = page.locator('#email-from-address');
        await address.fill('invalid sender');
        await page.locator('#settings-nav-templates').click();
        await page.locator('#settings-save').click();
        assert.equal(await address.evaluate(node => node === document.activeElement), true,
          'Native validation reveals and focuses the sole From address editor.');
        assert.equal(writes.length, 0);
        const senderNotice = await page.locator('#settings-message').innerText();
        await page.locator('#settings-nav-workflow').click();
        const pickup = page.locator('#hold-pickup-timeout-enabled');
        const days = page.locator('#hold-pickup-timeout-days');
        await pickup.check();
        await pickup.uncheck();
        assert.equal(await page.locator('#settings-message').innerText(), senderNotice,
          'Disabling a timeout preserves validation feedback for the sender.');
        await page.locator('#settings-nav-smtp').click();
        await address.fill('fixture@example.org');
        await page.locator('#settings-nav-workflow').click();
        await pickup.check();
        await days.fill('');
        await days.press('-');
        assert.equal(await days.evaluate(input => input.validity.badInput), true);
        await page.locator('#settings-save').click();
        assert.match(await page.locator('#settings-message').innerText(), /Correct Unpicked hold days/);
        assert.equal(writes.length, 0);
        await pickup.uncheck();
        assert.equal(await days.inputValue(), '14', 'Turning off the rule restores its saved Days after malformed input.');
        assert.equal(await page.locator('#settings-message').innerText(), '');
        assert.equal(await page.locator('#settings-save').isDisabled(), true);

        const limit = page.locator('#suggestion-limit');
        const savedLimit = await limit.inputValue();
        const detail = page.locator('#settings-save-detail');
        await limit.fill('0');
        await page.locator('#settings-save').click();
        const minimum = await limit.evaluate(input => input.validationMessage);
        assert.equal(await limit.evaluate(input => input.validity.rangeUnderflow), true);
        assert.equal(await detail.innerText(), 'Correct Weekly suggestion limit in Workflow. ' + minimum);
        await limit.fill('1001');
        const maximum = await limit.evaluate(input => input.validationMessage);
        assert.equal(await limit.evaluate(input => input.validity.rangeOverflow), true);
        assert.notEqual(maximum, minimum);
        assert.equal(await detail.innerText(), 'Correct Weekly suggestion limit in Workflow. ' + maximum);
        await limit.fill('0');
        assert.equal(await detail.innerText(), 'Correct Weekly suggestion limit in Workflow. ' + minimum);
        await limit.fill(savedLimit);
        assert.equal(await detail.textContent(), '');
        assert.equal(writes.length, 0);

        await page.locator('#add-provider').press('Enter');
        const url = page.locator('#external-search-provider-editor input[type="url"]');
        await url.fill('invalid URL');
        await page.locator('#settings-save').press('Enter');
        await prove(url);
        assert.match(await detail.textContent(), /Correct URL template/);
        await page.locator('#external-search-provider-editor [data-row-action="delete"]').press('Enter');
        await assertHiddenSettingsFooter(page);
        await page.locator('#settings-nav-patron').press('Enter');
        const note = page.locator('#patron-login-note');
        const saved = await note.inputValue();
        await note.fill('New draft after provider removal');
        assert.equal(await detail.textContent(), '');
        assert.equal(await page.locator('#settings-message').textContent(), '');
        await scan('provider-validation-retired');
        await note.fill(saved);
        await assertHiddenSettingsFooter(page);
      }
      for (const name of ['start', 'polaris', 'smtp', 'staff', 'workflow', 'patron', 'templates']) {
        await page.locator(`#settings-nav-${name}`).click();
        await page.evaluate(() => window.scrollTo(0, 0));
        await scan(`consolidated-${name}`);
        await captureView(`consolidated-${name}`);
      }
      await verifySectionJumps(page, prove);
      assert.equal(await page.locator('#open-patron-portal').isHidden(), true);
      if (configuration.name === 'desktop') {
        for (const [width, orientation, display] of [[760, 'horizontal', 'flex'], [1280, 'vertical', 'grid']]) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForFunction(value => document.getElementById('settings-nav').getAttribute('aria-orientation') === value, orientation);
          assert.equal(await page.locator('#settings-nav').evaluate(node => getComputedStyle(node).display), display);
        }
      }
      await page.locator('#settings-nav-workflow').click();
      await page.locator('#settings-workflow').waitFor({ state: 'visible' });
      if (configuration.name === 'desktop') {
        // Cover rows still visible, partially clipped and beyond the new list edge.
        // Near the end, document scrolling clamps scrollTop before the return to a pane.
        for (const [height, index] of [[420, 0], [420, 2], [420, 3], [500, 4], [500, 25], [350, 0], [350, 48]]) {
          await verifyPromotionTomFooter(page, writes, height, index);
        }
        await verifyPromotionTomScrollOrder(page, writes);
        for (const height of [420, 350]) await verifyPromotionTomRapidSelection(page, writes, height);
        await verifyPromotionTomPendingScroll(page, writes);
        await page.setViewportSize({ width: configuration.width, height: configuration.height });
        await page.waitForFunction(() => document.getElementById('settings-view').classList.contains('bounded'));
      }
      receipt.submissionEligibility = await verifyCompactEligibility(page, captureView, scan);
      if (configuration.name === 'desktop') {
        await verifyCssZoomPickerSelection(page);
        receipt.pickerCssZoomSelection = true;
        receipt.workflowScrollbars = await verifyWorkflowScrollbars(page, writes);
      }
      if (configuration.name === 'native-200-wrapped') receipt.wrappedPickerOptions = await verifyWrappedPickerOptions(page);
      for (const rule of ['outstanding', 'hold-pickup', 'pending-hold', 'additional-copy']) {
        const enabled = page.locator('#' + rule + '-timeout-enabled');
        const days = page.locator('#' + rule + '-timeout-days');
        assert.equal(await days.isDisabled(), true);
        await enabled.focus();
        await page.keyboard.press('Space');
        await page.keyboard.press('Tab');
        await prove(days);
        const daysBounds = await days.boundingBox();
        const enabledBounds = await enabled.boundingBox();
        assert.ok(enabledBounds.x + enabledBounds.width < daysBounds.x, 'Enabled appears before Days in the same row.');
        await page.keyboard.press('Shift+Tab');
        await prove(enabled);
        await page.keyboard.press('Space');
      }
      const promotionToms = page.locator('#excluded-promotion-toms');
      const searchToms = promotionToms.getByRole('combobox', { name: 'Search or select material types' });
      const options = promotionToms.getByRole('listbox');
      const ebook = options.locator('[data-tom-code="ebk"]');
      const chips = promotionToms.locator('#promotion-toms-chips li');
      await page.locator('#auto-promote').focus();
      await page.keyboard.press('Tab');
      await prove(searchToms);
      assert.equal(await chips.count(), 2);
      assert.equal(await options.count(), 0, 'The closed picker has no visible catalog options.');
      const closedHeight = (await promotionToms.boundingBox()).height;
      await captureView('promotion-exclusions-closed');
      await searchToms.press('ArrowDown');
      assert.equal(await options.getByRole('option').count(), 52);
      assert.equal((await promotionToms.boundingBox()).height, closedHeight, 'Browsing the catalog takes no space in the form.');
      await captureView('promotion-exclusions-open');
      await searchToms.fill('EBOOK');
      assert.equal(await options.getByRole('option').count(), 1);
      assert.equal(await ebook.getAttribute('aria-selected'), 'true');
      assert.equal(await page.locator('#promotion-toms-count').textContent(), '· 2 selected');
      assert.equal(await page.locator('#settings-save').isDisabled(), true);
      await searchToms.press('ArrowDown');
      await searchToms.press('Enter');
      assert.equal(await page.locator('#promotion-toms-count').textContent(), '· 1 selected');
      assert.equal(await page.locator('#settings-save').isEnabled(), true);
      assert.equal(await ebook.getAttribute('aria-selected'), 'false');
      await searchToms.fill('MT49');
      await searchToms.press('ArrowDown');
      await searchToms.press('Enter');
      assert.equal(await chips.count(), 2);
      receipt.promotionPicker = await pickerGeometry(page, { selector: '#promotion-toms-search' });
      await captureView('promotion-exclusions-filtered');
      await scan('promotion-exclusions-open');
      await searchToms.fill('no such material');
      assert.equal(await page.locator('#promotion-toms-no-matches').innerText(), 'No material types match this search.');
      await searchToms.press('Escape');
      assert.equal(await searchToms.getAttribute('aria-expanded'), 'false');
      assert.equal(await chips.count(), 2, 'Escape and filtering preserve all selected exclusions.');
      await chips.locator('button').nth(1).press('Enter');
      await prove(chips.locator('button').first());
      await searchToms.fill('EBK');
      await searchToms.press('ArrowDown');
      await searchToms.press('Enter');
      await searchToms.press('Escape');
      assert.equal(await chips.count(), 2);
      assert.equal(await page.locator('#settings-save').isDisabled(), true);
      if (configuration.name === 'desktop') {
        receipt.promotionTomLayout = await verifyPromotionTomLayout(page, scan, captureView, value => { tomChoicesAvailable = value; });
        receipt.forcedColorPickers = await verifyForcedColorPickers(page, scan, artifacts);
        receipt.simultaneousPickerHighlights = await verifySimultaneousPickerHighlights(page, artifacts);
        for (const [name, width, height, colorScheme, forcedColors] of [
          ['320-forced-colors', 320, 760, 'light', 'active'],
          ['short-dark', 390, 350, 'dark', 'none']
        ]) {
          await page.setViewportSize({ width, height });
          await page.emulateMedia({ colorScheme, forcedColors });
          await searchToms.fill('MT49');
          await searchToms.press('ArrowDown');
          await searchToms.press('Enter');
          if (name === 'short-dark') {
            await page.waitForFunction(() => !document.getElementById('settings-view').classList.contains('bounded'),
              undefined, { timeout: 5000 });
          }
          const layout = await pickerGeometry(page, { selector: '#promotion-toms-search' });
          if (name === 'short-dark') assert.equal(layout.bounded, false, 'Short windows use native document scrolling.');
          await scan(`promotion-picker-${name}`);
          await captureView(`promotion-picker-${name}`);
          await page.evaluate(() => window.accessibilitySettings.discardDraft());
        }
        await page.setViewportSize({ width: configuration.width, height: configuration.height });
        await page.emulateMedia({ colorScheme: 'light', forcedColors: 'none' });
        await verifyCreatorDeletionFocus(page, prove, scan, writes);
      }
      const addCreator = page.locator('#add-common-creator');
      await addCreator.press('Enter');
      const creatorRows = page.locator('#common-creators-editor .settings-creator-row');
      const newCreator = creatorRows.last();
      assert.equal(await newCreator.getByLabel('Creator', { exact: true }).count(), 1);
      assert.equal(await newCreator.locator('input').evaluate(input => input === document.activeElement), true,
        `${configuration.name}: Add creator focuses the new row input.`);
      await newCreator.locator('input').fill(`A newly added very long creator ${'catalog label '.repeat(10).trimEnd()}`);
      const commonCreatorGeometry = await page.evaluate(() => {
        const rect = node => {
          const bounds = node.getBoundingClientRect();
          return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
            width: bounds.width, height: bounds.height };
        };
        const editor = document.getElementById('common-creators-editor');
        return { viewport: { width: innerWidth, height: innerHeight }, devicePixelRatio,
          scrollWidth: document.documentElement.scrollWidth, editor: rect(editor),
          rows: [...editor.querySelectorAll('.settings-creator-row')].map(row => ({
            row: rect(row), label: rect(row.querySelector('.settings-domain-field span')),
            input: rect(row.querySelector('input')), actions: rect(row.querySelector('.settings-row-actions')),
            buttons: [...row.querySelectorAll('.settings-row-actions button')].map(button => ({
              name: button.getAttribute('aria-label'), disabled: button.disabled, ...rect(button)
            }))
          })) };
      });
      assert.ok(commonCreatorGeometry.rows.length >= 3, `${configuration.name}: existing and added creators are rendered.`);
      assert.ok(commonCreatorGeometry.scrollWidth <= commonCreatorGeometry.viewport.width,
        `${configuration.name}: common creators do not create page overflow: ${JSON.stringify(commonCreatorGeometry)}`);
      const compact = commonCreatorGeometry.editor.width >= 520;
      for (const row of commonCreatorGeometry.rows) {
        assert.ok(row.label.bottom <= row.input.top + 1 && Math.abs(row.label.left - row.input.left) < 1 &&
          Math.abs(row.label.right - row.input.right) < 1,
        `${configuration.name}: Creator label sits above and aligns with its input: ${JSON.stringify(row)}`);
        assert.ok(row.input.width > 0 && row.actions.width > 0);
        for (const control of [row.input, row.actions, ...row.buttons]) {
          assert.ok(control.left >= row.row.left - 1 && control.right <= row.row.right + 1,
            `${configuration.name}: creator control stays inside its row: ${JSON.stringify({ row, control })}`);
        }
        if (compact) {
          assert.ok(row.actions.left > row.input.right && Math.abs(row.actions.top - row.input.top) < 1 &&
            Math.abs(row.actions.bottom - row.input.bottom) < 1,
          `${configuration.name}: wide creator rows place actions on the input line: ${JSON.stringify(row)}`);
        } else {
          assert.ok(row.actions.top >= row.input.bottom - 1,
            `${configuration.name}: narrow creator rows wrap actions below the input: ${JSON.stringify(row)}`);
        }
      }
      assert.equal(commonCreatorGeometry.rows[0].buttons[0].disabled, true, 'The first row keeps Move up disabled.');
      assert.equal(commonCreatorGeometry.rows.at(-1).buttons[1].disabled, true, 'The last row keeps Move down disabled.');
      await captureView('common-creators');
      receipt.commonCreatorLayout = { compact, ...commonCreatorGeometry };
      await scan('common-creators');
      if (configuration.name === 'native-200-wrapped') {
        assert.equal(zoom, 2, 'Boundary fallback coverage uses actual native browser zoom 200%.');
        assert.ok(commonCreatorGeometry.editor.width < 520,
          `The 1000px native-200 window must exercise the wrapped creator layout: ${JSON.stringify(commonCreatorGeometry)}`);
        const valuesBeforeMove = await creatorRows.locator('input').evaluateAll(inputs => inputs.map(input => input.value));
        const moveExpected = [valuesBeforeMove[1], valuesBeforeMove[0], ...valuesBeforeMove.slice(2)];
        const moveUp = creatorRows.nth(1).locator('[data-row-action="up"]');
        assert.equal(await moveUp.isDisabled(), false, 'The second creator can move to the first position.');
        await moveUp.focus();
        await page.keyboard.press('Enter');
        assert.deepEqual(await creatorRows.locator('input').evaluateAll(inputs => inputs.map(input => input.value)), moveExpected,
          'Move up changes the whole-list order before focusing the first row.');
        const proveCreatorFallback = async (name, expectedValues, expectedIndex) => {
          const inputs = creatorRows.locator('input');
          assert.deepEqual(await inputs.evaluateAll(nodes => nodes.map(input => input.value)), expectedValues,
            `${name}: the whole creator list has the expected order.`);
          const target = creatorRows.nth(expectedIndex).locator('input');
          await prove(target);
          const focus = receipt.focus.at(-1);
          const geometry = await page.evaluate(() => {
            const rect = node => {
              const bounds = node.getBoundingClientRect();
              return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
                width: bounds.width, height: bounds.height };
            };
            const input = document.activeElement;
            const row = input.closest('.settings-creator-row');
            const label = row.querySelector('.settings-domain-field span');
            const actions = row.querySelector('.settings-row-actions');
            const style = getComputedStyle(input);
            const extent = (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0);
            const clearance = Math.max(6, extent) + 1;
            const viewport = window.visualViewport;
            const offsetLeft = viewport?.offsetLeft || 0, offsetTop = viewport?.offsetTop || 0;
            const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
            const usable = { left: offsetLeft + clearance, right: offsetLeft + width - clearance,
              top: offsetTop + clearance, bottom: offsetTop + height - clearance };
            const pane = input.closest('#settings-scroll');
            if (getComputedStyle(pane).overflowY === 'auto') {
              const bounds = pane.getBoundingClientRect();
              usable.top = Math.max(usable.top, bounds.top + clearance);
              usable.bottom = Math.min(usable.bottom, bounds.bottom - clearance);
            }
            const inputBounds = rect(input), labelBounds = rect(label), rowBounds = rect(row), actionBounds = rect(actions);
            const ring = { left: inputBounds.left - extent, right: inputBounds.right + extent,
              top: inputBounds.top - extent, bottom: inputBounds.bottom + extent };
            const inside = bounds => bounds.left >= usable.left && bounds.right <= usable.right &&
              bounds.top >= usable.top && bounds.bottom <= usable.bottom;
            return { value: input.value, focused: document.activeElement === input, focusVisible: input.matches(':focus-visible'),
              rowIndex: [...document.querySelectorAll('#common-creators-editor .settings-creator-row')].indexOf(row),
              viewport: { width: innerWidth, height: innerHeight, zoom: devicePixelRatio }, usable, row: rowBounds,
              label: labelBounds, input: inputBounds, ring, actions: actionBounds,
              buttons: [...row.querySelectorAll('.settings-row-actions button')].map(button => ({
                name: button.getAttribute('aria-label'), disabled: button.disabled
              })), labelVisible: inside(labelBounds), ringVisible: inside(ring),
              labelAboveInput: labelBounds.bottom <= inputBounds.top + 1 && Math.abs(labelBounds.left - inputBounds.left) < 1 &&
                Math.abs(labelBounds.right - inputBounds.right) < 1,
              actionsBelowInput: actionBounds.top >= inputBounds.bottom - 1,
              scrollWidth: document.documentElement.scrollWidth, overflow: document.documentElement.scrollWidth > innerWidth };
          });
          assert.equal(focus.active, true, `${name}: the fallback input owns focus.`);
          assert.equal(focus.focusVisible, true, `${name}: keyboard focus remains visible.`);
          assert.ok(focus.outlineWidth >= 2, `${name}: the input retains its focus outline.`);
          assert.equal(geometry.focused, true);
          assert.equal(geometry.focusVisible, true);
          assert.equal(geometry.rowIndex, expectedIndex, `${name}: focus targets the expected surviving row.`);
          assert.equal(geometry.value, expectedValues[expectedIndex]);
          assert.equal(geometry.viewport.zoom, 2);
          assert.ok(geometry.labelVisible, `${name}: Creator label fits the usable viewport: ${JSON.stringify(geometry)}`);
          assert.ok(geometry.ringVisible, `${name}: the whole focus ring fits the usable viewport: ${JSON.stringify(geometry)}`);
          assert.equal(geometry.labelAboveInput, true, `${name}: the Creator label remains above its input.`);
          assert.equal(geometry.actionsBelowInput, true, `${name}: wrapped rows retain input-before-actions order.`);
          assert.deepEqual(geometry.buttons.map(button => button.name), ['Move up', 'Move down', 'Delete']);
          assert.equal(geometry.scrollWidth <= geometry.viewport.width, true, `${name}: no horizontal page overflow.`);
          assert.equal(geometry.overflow, false);
          const scanName = `common-creators-${name}`;
          receipt.creatorFallbacks.push({ name, expectedValues, expectedIndex, focus, ...geometry });
          await scan(scanName);
        };
        await proveCreatorFallback('move-to-first', moveExpected, 0);
        assert.equal(await creatorRows.first().locator('[data-row-action="up"]').isDisabled(), true,
          'The newly first creator keeps Move up disabled.');

        const deleteExpected = moveExpected.slice(0, -1);
        const deleteLast = creatorRows.last().locator('[data-row-action="delete"]');
        assert.equal(await deleteLast.isDisabled(), false, 'The last creator can be deleted.');
        await deleteLast.focus();
        await page.keyboard.press('Enter');
        assert.deepEqual(await creatorRows.locator('input').evaluateAll(inputs => inputs.map(input => input.value)), deleteExpected,
          'Delete removes only the last creator before focusing its previous row.');
        await proveCreatorFallback('delete-last', deleteExpected, 1);
      }
      await page.evaluate(() => window.accessibilitySettings.discardDraft());
      assert.equal(await page.locator('#settings-save').isDisabled(), true, 'Discard retires the source fixture draft.');
      for (const [panel, names] of [
        ['polaris', ['LEAP BIB record URL pattern', 'LEAP patron record URL pattern']],
        ['patron', ['Nonparticipating-library message', 'Misconfigured system message']]
      ]) {
        await page.locator(`#settings-nav-${panel}`).click();
        for (const name of names) {
          assert.equal(await page.getByRole('textbox', { name, exact: true }).count(), 1, 'Visible field names omit their associated help.');
        }
      }
      for (const [panel, selector] of [['staff', '#system-staff-url'], ['polaris', '#leap-bib-url-pattern']]) {
        await page.locator(`#settings-nav-${panel}`).click();
        const result = await contrast(page, selector, true); receipt.contrasts.push({ selector, ...result });
        assert.ok(result.ratios.every(value => value >= 3), `${selector}: ${JSON.stringify(result)}`);
      }
      await page.evaluate(() => { document.getElementById('settings-view').hidden = true; document.getElementById('queue-view').hidden = false; });
      for (const selector of ['#request-search', '#claim-filter', '#tag-filter']) {
        const result = await contrast(page, selector, true); receipt.contrasts.push({ selector, ...result });
        assert.ok(result.ratios.every(value => value >= 3), `${selector}: ${JSON.stringify(result)}`);
      }
      await page.evaluate(() => { document.getElementById('settings-view').hidden = false; document.getElementById('queue-view').hidden = true; });
      for (const field of [
        { panel: 'workflow', id: 'suggestion-limit-message', trigger: 'Insert placeholder into Suggestion limit message', option: '#suggestion-limit-placeholder-picker [data-suggestion-placeholder="next_available_date"]' },
        { panel: 'templates', id: 'email-submit-subject', trigger: 'Insert placeholder into Submission confirmation Subject', option: '#email-submit-subject-placeholders [data-placeholder-key="title"]' },
        { panel: 'templates', id: 'email-submit-body', trigger: 'Insert placeholder into Submission confirmation Body', option: '#email-submit-body-placeholders [data-placeholder-key="title"]' },
        { panel: 'patron', id: 'patron-success-message', trigger: 'Insert placeholder into Success message', option: '#patron-success-message-placeholders [data-patron-placeholder="barcode_label"]' }
      ]) {
        for (const selection of [false, true]) {
          await nativeHistory(page, field, selection); receipt.history.push({ id: field.id, selection });
        }
      }
      await page.locator('#settings-nav-templates').click();
      await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').press('Enter');
      const body = page.locator('#email-submit-body');
      for (const [id, value, offset, scrollTop] of [
        ['email-submit-subject', 'Long subject '.repeat(60), 740, 0],
        ['email-submit-body', Array.from({ length: 60 }, (_, index) => `Line ${index}: selected content`).join('\n'), 900, 180]
      ]) {
        const control = page.locator(`#${id}`);
        await control.fill(value);
        if (id.endsWith('subject')) await control.press('End');
        await control.evaluate((node, saved) => { node.setSelectionRange(saved.offset, saved.offset + 8); node.scrollTop = saved.scrollTop; }, { offset, scrollTop });
        let before, after, horizontal = null;
        if (id.endsWith('body')) {
          const launch = page.getByRole('button', { name: 'Insert placeholder into Submission confirmation Body', exact: true });
          await launch.focus(); await launch.press('Enter');
          before = await control.evaluate(node => [scrollX, scrollY, node.scrollTop, node.scrollLeft]);
          await page.locator(`#${id}-placeholders [data-placeholder-key="title"]`).press('Enter');
          after = await control.evaluate(node => [scrollX, scrollY, node.scrollTop, node.scrollLeft]);
        } else {
          before = await control.evaluate(node => [scrollX, scrollY, node.scrollTop, node.scrollLeft]);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const beforeGeometry = await focusProof(control);
          assert.equal(beforeGeometry.caret?.visible, true, JSON.stringify(beforeGeometry));
          await page.keyboard.press('Shift+Tab');
          assert.equal(await page.getByRole('button', { name: 'Insert placeholder into Submission confirmation Subject', exact: true })
            .evaluate(node => node === document.activeElement), true);
          await page.keyboard.press('Enter');
          await control.evaluate(node => node.dispatchEvent(new Event('scroll')));
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await page.locator(`[aria-controls="${id}-placeholders"]`).getAttribute('aria-expanded'), 'true',
            'A queued field scroll at its opening position cannot dismiss the picker.');
          const pageBefore = await page.evaluate(() => [scrollX, scrollY]);
          await page.locator(`#${id}-placeholders [data-placeholder-key="title"]`).press('Enter');
          after = await control.evaluate(node => [scrollX, scrollY, node.scrollTop, node.scrollLeft]);
          const afterGeometry = await focusProof(control);
          assert.equal(afterGeometry.caret?.visible, true, JSON.stringify(afterGeometry));
          assert.equal(afterGeometry.active, true);
          assert.deepEqual(after.slice(0, 2), pageBefore, 'A long Subject picker preserves the post-opening page scroll.');
          const replacementScreenshot = await captureView('subject-replacement');
          const clampAfter = await clampedHorizontalMaximum(control);
          assert.equal(clampAfter.restored, after[3]);
          assert.equal(after[3], Math.min(before[3], clampAfter.maximum), 'Replacement preserves pre-blur scroll with only normal browser clamping.');
          assert.equal(await control.inputValue(), `${value.slice(0, offset)}{{title}}${value.slice(offset + 8)}`);
          await page.keyboard.press('Control+Z'); assert.equal(await control.inputValue(), value);
          assert.deepEqual(await control.evaluate(node => [node.selectionStart, node.selectionEnd]), [offset, offset + 8]);
          await page.keyboard.press('Control+Shift+Z');
          assert.equal(await control.inputValue(), `${value.slice(0, offset)}{{title}}${value.slice(offset + 8)}`);
          assert.equal((await focusProof(control)).caret?.visible, true);
          horizontal = { before: beforeGeometry, after: afterGeometry, pageBefore, clampAfter, replacementScreenshot };
          await control.fill(value); await control.press('End');
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const endBefore = await control.evaluate(node => ({ scrollLeft: node.scrollLeft, max: node.scrollWidth - node.clientWidth }));
          assert.equal((await focusProof(control)).caret?.visible, true);
          await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter');
          await control.evaluate(node => node.dispatchEvent(new Event('scroll')));
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await page.locator(`[aria-controls="${id}-placeholders"]`).getAttribute('aria-expanded'), 'true');
          const endPage = await page.evaluate(() => [scrollX, scrollY]);
          await page.locator(`#${id}-placeholders [data-placeholder-key="title"]`).press('Enter');
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const endAfter = await control.evaluate(node => ({ scrollLeft: node.scrollLeft, max: node.scrollWidth - node.clientWidth,
            page: [scrollX, scrollY], selection: [node.selectionStart, node.selectionEnd] }));
          assert.equal(await control.inputValue(), `${value}{{title}}`);
          assert.deepEqual(endAfter.page, endPage);
          assert.deepEqual(endAfter.selection, [value.length + 9, value.length + 9]);
          assert.ok(endAfter.max > endBefore.max);
          assert.equal((await focusProof(control)).caret?.visible, true);
          const endScreenshot = await captureView('subject-end-caret');
          const endClamp = await clampedHorizontalMaximum(control);
          assert.equal(endAfter.scrollLeft, endClamp.maximum, 'End insertion makes precisely the additional horizontal room required for its new caret.');
          assert.equal(endClamp.restored, endAfter.scrollLeft);
          await page.keyboard.type('X'); await page.keyboard.press('Control+Z');
          assert.equal(await control.inputValue(), `${value}{{title}}`, 'Undo retains the adjacent token when undoing later typing.');
          await page.keyboard.press('Control+Z'); assert.equal(await control.inputValue(), value);
          await page.keyboard.press('Control+Shift+Z'); assert.equal(await control.inputValue(), `${value}{{title}}`);
          horizontal.endCaret = { before: endBefore, after: endAfter, clamp: endClamp, screenshot: endScreenshot };
          await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter');
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await page.locator(`[aria-controls="${id}-placeholders"]`).getAttribute('aria-expanded'), 'true');
          await control.evaluate(node => { node.scrollLeft = 1; });
          await page.waitForFunction(id => document.querySelector(`[aria-controls="${id}-placeholders"]`).getAttribute('aria-expanded') === 'false', id);
          assert.equal(await page.locator(`[aria-controls="${id}-placeholders"]`).evaluate(node => document.activeElement === node), true,
            'Genuine later editor scrolling dismisses the picker and returns focus to its trigger.');
          horizontal.queuedFieldScrollRetained = true; horizontal.laterFieldScrollDismissed = true;
        }
        assert.ok(id.endsWith('body') ? before[2] > 0 : before[3] > 0, `${id}: the field really is scrolled`);
        if (id.endsWith('body')) assert.deepEqual(after, before, `${id}: preserve nonzero field and page scroll`);
        receipt.scrollCases.push({ id, before, after, horizontal });
      }
      receipt.pickerScrollReopen = await pickerScrollReopen(page, captureView);
      await page.evaluate(() => window.accessibilitySettings.discardDraft());
      await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').press('Enter');
      await page.locator('#email-submit-subject').focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
      const originalBody = await body.inputValue();
      const cleanBody = await focusProof(body);
      await assertHiddenSettingsFooter(page);
      await page.keyboard.type('x');
      const dirtyBody = await prove(body);
      assert.equal(await footer.isVisible(), true);
      if (['desktop', 'mobile'].includes(configuration.name)) {
        const showEditor = cleanBody.bounds.bottom + cleanBody.outlineExtent > dirtyBody.limits.bottom;
        const allowance = showEditor ? Math.max(0, cleanBody.limits.bottom - dirtyBody.limits.bottom) : 0;
        const movedUp = cleanBody.bounds.top - dirtyBody.bounds.top;
        assert.ok(cleanBody.caret?.visible && dirtyBody.caret?.visible && movedUp >= -1 && movedUp <= allowance + 1,
          `The first edit keeps the caret visible and moves the editor only when it needs room: ${JSON.stringify({ clean: cleanBody, dirty: dirtyBody })}`);
        receipt.dirtyLayout = await settingsLayout(page);
        assertBoundedSettings(receipt.dirtyLayout);
      }
      if (configuration.name === 'desktop') await captureView('dirty-settings');
      const typedBody = await body.evaluate(node => [node.value, node.selectionStart, node.selectionEnd]);
      await page.keyboard.press('Control+Z');
      assert.equal(await body.inputValue(), originalBody);
      await assertHiddenSettingsFooter(page);
      assert.equal(await body.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Control+Shift+Z');
      assert.deepEqual(await body.evaluate(node => [node.value, node.selectionStart, node.selectionEnd]), typedBody);
      assert.equal(await footer.isVisible(), true);
      const receiptCard = page.locator('[data-template-key="suggestion_submitted"]');
      await receiptCard.locator('.settings-template-delivered-html').waitFor();
      assert.equal(await receiptCard.locator('.settings-template-delivered-text').textContent(), typedBody[0]);
      assert.equal(await body.evaluate(node => node === document.activeElement), true);
      await scan('first-dirty-body');
      await page.evaluate(() => window.accessibilitySettings.discardDraft());
      await page.locator('[data-template-key="suggestion_submitted"] [data-template-toggle]').press('Enter');
      const bodyTrigger = page.getByRole('button', { name: 'Insert placeholder into Submission confirmation Body', exact: true });
      await bodyTrigger.focus(); await bodyTrigger.press('Enter');
      const beforeBodyInsertion = await focusProof(body);
      const beforeInsertion = await body.evaluate(node => ({
        page: [scrollX, scrollY, node.closest('#settings-scroll').scrollTop], editor: [node.scrollTop, node.scrollLeft],
      }));
      await page.locator('#email-submit-body-placeholders [data-placeholder-key="title"]').press('Enter');
      assert.equal(await body.inputValue(), `${sourceText}{{title}}`);
      await prove(body);
      const bodyFocus = receipt.focus.at(-1);
      assert.equal(bodyFocus.caret?.visible, true, 'Direct Body insertion restores a visible caret.');
      const afterInsertion = await body.evaluate(node => ({
        page: [scrollX, scrollY, node.closest('#settings-scroll').scrollTop], editor: [node.scrollTop, node.scrollLeft],
      }));
      assert.deepEqual(afterInsertion.editor, beforeInsertion.editor, 'Insertion preserves both editor scroll offsets.');
      const lostSpace = beforeBodyInsertion.limits.bottom - bodyFocus.limits.bottom;
      if (lostSpace > 0 && beforeBodyInsertion.bounds.bottom + bodyFocus.outlineExtent > bodyFocus.limits.bottom) {
        const movedUp = beforeBodyInsertion.bounds.top - bodyFocus.bounds.top;
        const revealInset = await body.evaluate(node =>
          parseFloat(getComputedStyle(node.closest('#settings-scroll')).scrollPaddingBottom) +
          parseFloat(getComputedStyle(node).scrollMarginBottom));
        const revealDistance = beforeBodyInsertion.bounds.bottom + revealInset - bodyFocus.limits.bottom;
        assert.ok(movedUp >= -1 && movedUp <= revealDistance + 1,
          `The first insertion can scroll far enough to reveal the editor: ${JSON.stringify({ movedUp, revealDistance })}`);
        assert.deepEqual(afterInsertion.page.slice(0, 2), beforeInsertion.page.slice(0, 2));
      } else {
        assert.deepEqual(afterInsertion.page, beforeInsertion.page, 'Insertion preserves the current Settings view.');
      }
      await scan('direct-body-picker-insertion');
      await page.evaluate(() => window.accessibilitySettings.discardDraft());
      if (configuration.name === 'native-200-wrapped') {
        rosterRead = new Promise(resolve => { releaseRosterRead = resolve; });
      }
      await page.locator('#settings-nav-staff').click();
      const row = page.locator('.settings-staff-row'); await row.waitFor();
      if (rosterRead) {
        await page.locator('#staff-access-status').filter({ hasText: /Loading staff access/ }).waitFor();
        const wrapped = await page.locator('.settings-staff-toolbar').evaluate(toolbar => {
          const heading = toolbar.querySelector('h3').getBoundingClientRect();
          const actions = toolbar.querySelector('.settings-inline-actions').getBoundingClientRect();
          const bounds = toolbar.getBoundingClientRect();
          return actions.top >= heading.bottom && actions.left >= bounds.left && actions.right <= bounds.right;
        });
        assert.equal(wrapped, true, 'The roster actions wrap inside the narrow native viewport.');
      }
      const rowSummary = row.locator('.settings-staff-summary');
      await assertHiddenSettingsFooter(page);
      await rowSummary.press('Shift+Tab');
      await prove(page.locator('#staff-audit-history'));
      await page.keyboard.press('Tab');
      await prove(rowSummary);
      await page.keyboard.press('Enter'); await page.keyboard.press('Tab');
      const email = row.locator('input[type="email"]'); await page.keyboard.press('Control+a'); await page.keyboard.type('x'); await prove(email);
      assert.equal(await footer.isVisible(), true);
      assert.equal(await email.inputValue(), 'x');
      assert.match(await page.locator('#settings-save-detail').innerText(), /correct invalid staff entries or cancel/i);
      if (rosterRead) {
        const draftEmail = await email.inputValue();
        assert.notEqual(draftEmail, 'fixture@example.org');
        releaseRosterRead();
        await page.locator('#staff-access-status').filter({ hasText: /Edits changed during roster reload/ }).waitFor();
        await prove(email);
        assert.equal(await email.inputValue(), draftEmail, 'The late roster read retains the first edit.');
        receipt.lateRosterReadFocus = receipt.focus.at(-1);
      }
      await scan('first-dirty-staff-email');
      if (configuration.name === 'mobile') {
        const revealed = await settingsLayout(page);
        assertBoundedSettings(revealed);
        const detail = page.locator('#settings-save-detail');
        const original = await detail.textContent();
        await detail.evaluate(node => { node.textContent = 'Reload current settings before editing again. '.repeat(4); });
        const wrapped = await settingsLayout(page);
        assertBoundedSettings(wrapped);
        assert.ok(wrapped.footer.height > revealed.footer.height, 'Wrapped guidance increases the actual footer height.');
        assert.ok(Math.abs(revealed.pane.height - wrapped.pane.height - (wrapped.footer.height - revealed.footer.height)) <= 1,
          'The content viewport gives the footer exactly the extra space it needs.');
        await detail.evaluate((node, value) => { node.textContent = value; }, original);
        const restored = await settingsLayout(page);
        assert.equal(restored.pane.height, revealed.pane.height);
        assert.equal(restored.settingsY, revealed.settingsY);
        const status = page.locator('#app-status');
        await status.evaluate(node => { node.textContent = 'A staff update is available for review.'; });
        const withStatus = await settingsLayout(page);
        assert.ok(withStatus.status?.height > 0);
        assertBoundedSettings(withStatus);
        await status.evaluate(node => { node.textContent = ''; });
        receipt.wrappedFooter = { revealed, wrapped, restored, withStatus };
        const emailBounds = await email.boundingBox();
        await page.mouse.move(emailBounds.x + emailBounds.width / 2, emailBounds.y + emailBounds.height / 2);
        await page.mouse.wheel(0, -24);
        await page.waitForFunction(previous => document.getElementById('settings-scroll').scrollTop < previous, revealed.settingsY);
        const manualScroll = (await settingsLayout(page)).settingsY;
        await page.keyboard.type('y');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal((await settingsLayout(page)).settingsY, manualScroll, 'Later typing preserves the user’s Settings scroll.');
      }
      for (let index = 0; index < 6; index++) { await page.keyboard.press('Tab'); await prove(page.locator(':focus')); }
      await page.keyboard.press('Tab'); await prove(page.locator('#settings-discard'));
      await page.keyboard.press('Shift+Tab'); await prove(row.getByRole('button', { name: 'Save changes', exact: true }));
      await page.keyboard.press('Shift+Tab');
      assert.equal(await row.getByRole('button', { name: 'Cancel', exact: true }).evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Enter'); await prove(email);
      assert.equal(await email.inputValue(), 'fixture@example.org');
      await page.keyboard.press('Tab');
      const displayName = row.locator('input[type="text"]');
      await page.keyboard.type(' x'); await prove(displayName);
      await row.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
      const role = row.locator('select').first();
      await page.keyboard.press('ArrowUp');
      assert.equal(await role.inputValue(), 'admin'); await prove(role);
      await row.getByRole('button', { name: 'Cancel', exact: true }).click();
      const rowCancel = row.getByRole('button', { name: 'Cancel', exact: true });
      const interruption = rosterRead ? 'Edits changed during roster reload. The new roster was not applied.' : '';
      const staffStatus = page.locator('#staff-access-status');
      const requireEmail = async () => {
        await email.fill(''); await row.getByRole('button', { name: 'Save changes', exact: true }).click();
        await prove(email);
        assert.ok(await row.getByRole('textbox', { name: /Email address/,
          description: /Used for sign-in and notifications\. Email address is required\./ }).isVisible());
        assert.match(await staffLiveMessages(page), /Email address is required\./);
        if (interruption) assert.ok(await staffStatus.getByText(interruption, { exact: true }).isVisible());
      };
      const checkRetired = async () => {
        assert.deepEqual(await email.evaluate(input => input.ariaDescribedByElements.map(node => node.textContent)),
          ['Used for sign-in and notifications.']);
        assert.doesNotMatch(await page.locator('#settings-staff').textContent(), /Email address is required/);
        assert.equal(await staffStatus.textContent(), interruption);
      };
      await requireEmail();
      await rowCancel.click(); await prove(email);
      assert.equal(await email.inputValue(), 'fixture@example.org');
      assert.equal(await page.evaluate(() => window.accessibilitySettings.isDirty()), false);
      await checkRetired();
      await requireEmail();
      await page.keyboard.press('Escape'); await prove(row.locator('.settings-staff-summary'));
      assert.equal(await email.inputValue(), '', 'Row Escape retains its draft.');
      assert.equal(await page.evaluate(() => window.accessibilitySettings.isDirty()), true);
      await checkRetired();
      await row.locator('.settings-staff-summary').press('Enter'); await rowCancel.click();
      if (interruption) {
        await page.locator('#staff-refresh').click();
        await page.locator('#staff-refresh:enabled').waitFor();
        assert.equal(await staffStatus.textContent(), '', 'A successful roster refresh resolves the interruption.');
      }
      await page.locator('#staff-add-toggle').click(); // Give the edge-click setup page scroll room at desktop height too.
      await email.fill('pointer-draft@example.org');
      await page.evaluate(() => document.getElementById('staff-show-inactive').focus({ preventScroll: true }));
      // Settle the setup focus reveal before arranging the pointer target.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      // Arrange the button at the visible bottom edge before pointerdown.
      // Nothing scrolls or refocuses the target before pointerup.
      await rowCancel.evaluate(node => {
        const pane = node.closest('#settings-scroll'), bounded = getComputedStyle(pane).overflowY === 'auto';
        const owner = bounded ? pane : document.scrollingElement;
        owner.scrollTop += node.getBoundingClientRect().bottom - (bounded ? pane.getBoundingClientRect().bottom : innerHeight);
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const pointerBefore = await rowCancel.boundingBox();
      const pointerLayout = await settingsLayout(page);
      const visibleBottom = pointerLayout.bounded ? pointerLayout.pane.bottom : pointerLayout.innerHeight;
      assert.ok(Math.abs(pointerBefore.y + pointerBefore.height - visibleBottom) <= 1, JSON.stringify(pointerBefore));
      const point = { x: pointerBefore.x + pointerBefore.width / 2, y: Math.min(visibleBottom - 1, pointerBefore.y + pointerBefore.height - 1) };
      await page.mouse.move(point.x, point.y); await page.mouse.down();
      const pointerDown = await rowCancel.boundingBox();
      assert.deepEqual(pointerDown, pointerBefore, 'Pointer focus cannot move a roster button before release.');
      await page.mouse.up();
      assert.equal(await email.inputValue(), 'fixture@example.org', 'One real lower-edge pointer click activates Cancel.');
      assert.equal(await page.evaluate(() => window.accessibilitySettings.isDirty()), false);
      receipt.rosterPointer = { before: pointerBefore, down: pointerDown, point, clicked: true };
      await page.locator('#staff-add-toggle').click();
      await row.locator('.settings-staff-summary').press('Enter'); await prove(row.locator('.settings-staff-summary'));
      if (configuration.name === 'native-200') {
        const summary = row.locator('.settings-staff-summary');
        receipt.rosterKeyboardReveal = [];
        for (const clipped of [24, 64]) {
          await page.locator('#staff-roster-counts').click();
          // Set up a genuinely clipped row, then use only native pointer and
          // keyboard input. Do not repair its focus or scroll after activation.
          const limits = await summary.evaluate((node, clipped) => {
            const pane = node.closest('#settings-scroll'), bounded = getComputedStyle(pane).overflowY === 'auto';
            const bounds = pane.getBoundingClientRect();
            const owner = bounded ? pane : document.scrollingElement;
            const limits = bounded ? { top: bounds.top, bottom: bounds.bottom } : { top: 0, bottom: innerHeight };
            owner.scrollTop += node.getBoundingClientRect().bottom - limits.bottom - clipped;
            return limits;
          }, clipped);
          const before = await summary.boundingBox();
          assert.ok(before.y > limits.top && before.y + before.height >= limits.bottom + clipped - 1, JSON.stringify({ before, limits, clipped }));
          const expanded = await summary.getAttribute('aria-expanded');
          await page.mouse.move(before.x + 20, before.y + 12); await page.mouse.down();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const down = await summary.boundingBox();
          assert.deepEqual(down, before, 'Pointer focus leaves a clipped summary stationary until release.');
          await page.mouse.up();
          assert.notEqual(await summary.getAttribute('aria-expanded'), expanded, 'One stationary pointer click toggles the summary.');
          const pointer = await focusProof(summary);
          assert.equal(pointer.active, true);
          assert.equal(pointer.focusVisible, false);
          assert.equal(pointer.fullVertical, false, 'The pointer-focused row remains clipped before switching to keyboard.');
          await page.keyboard.press('Enter'); await prove(summary);
          assert.equal(await summary.getAttribute('aria-expanded'), expanded, 'Enter activates the same focused summary.');
          receipt.rosterKeyboardReveal.push({ clipped, before, down, pointer, keyboard: receipt.focus.at(-1) });
        }
      }
      await page.locator('#staff-add-toggle').press('Enter');
      await page.locator('#staff-add-submit').click();
      assert.equal(await page.locator('#staff-access-status').textContent(), 'Email address is required.');
      await page.keyboard.press('Escape'); await prove(page.locator('#staff-add-toggle'));
      assert.equal(await page.locator('#staff-access-status').textContent(), '');
      await page.locator('#staff-add-toggle').press('Enter');
      await page.locator('#staff-add-submit').click();
      await page.locator('#staff-add-email').fill('sam'); await prove(page.locator('#staff-add-email'));
      assert.equal(await page.locator('#staff-access-status').textContent(), '', 'Nonempty partial input retires only its obsolete required notice.');
      const staffWritesBefore = writes.length;
      await page.locator('#staff-add-submit').click();
      assert.equal(await page.locator('#staff-add-email').evaluate(node => node.validity.valid), false);
      assert.equal(writes.length, staffWritesBefore, 'A partial email does not dispatch a mutation.');
      await page.locator('#staff-add-email').fill('corrected@example.org');
      assert.equal(await page.locator('#staff-access-status').textContent(), '');
      await page.keyboard.press('Escape'); await prove(page.locator('#staff-add-toggle'));
      await page.locator('#staff-add-toggle').press('Enter');
      assert.equal(await page.locator('#staff-add-email').inputValue(), 'corrected@example.org', 'Escape preserves the Add draft.');
      await page.locator('#staff-add-email').fill(''); await page.locator('#staff-add-submit').click();
      assert.equal(await page.locator('#staff-access-status').textContent(), 'Email address is required.');
      await page.locator('#staff-add-cancel').click();
      assert.equal(await page.locator('#staff-access-status').textContent(), '');
      await page.locator('#staff-add-toggle').press('Enter');
      assert.equal(await page.locator('#staff-add-email').inputValue(), '', 'Cancel resets the Add draft.');
      await page.keyboard.press('Escape');
      await scan('staff-create-escape');
      await page.evaluate(() => window.accessibilitySettings.discardDraft());
      await page.locator('#settings-nav-workflow').click();
      await page.locator('#suggestion-limit-message').fill('Pointer save draft');
      const pointerClick = async button => {
        await button.scrollIntoViewIfNeeded();
        const before = await button.boundingBox();
        await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2); await page.mouse.down();
        const after = await button.boundingBox(); assert.deepEqual(after, before, 'Focusing a global action cannot move its click target');
        await page.mouse.up();
      };
      await pointerClick(page.locator('#settings-save'));
      await page.waitForFunction(() => document.getElementById('settings-message').textContent === 'Settings saved.' &&
        document.querySelector('.settings-save-bar').hidden)
        .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify({ writes, message: await page.locator('#settings-message').textContent(),
          invalid: await page.locator('#settings-form :invalid').evaluateAll(nodes => nodes.map(node => ({ id: node.id, validation: node.validationMessage }))) })}`); });
      await assertHiddenSettingsFooter(page);
      assert.equal(await reload.evaluate(node => node === document.activeElement), true);
      assert.equal(writes.length, 1, 'One pointer click dispatches exactly one settings save');
      await page.locator('#suggestion-limit-message').fill('Pointer discard draft');
      await pointerClick(page.locator('#settings-discard'));
      await page.locator('#confirmation-dialog[open]').waitFor(); await page.keyboard.press('Escape');
      await page.locator('#confirmation-dialog').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#settings-discard').evaluate(node => node === document.activeElement), true);
      assert.equal(await page.locator('#suggestion-limit-message').inputValue(), 'Pointer discard draft');
      await decideConfirmation(page, () => pointerClick(page.locator('#settings-discard')), dialog => dialog.accept());
      await page.locator('#settings-message').filter({ hasText: 'Settings changes discarded.' }).waitFor();
      await assertHiddenSettingsFooter(page);
      assert.equal(await reload.evaluate(node => node === document.activeElement), true);
      shortFooterFixtures = configuration.name === 'mobile';
      if (shortFooterFixtures) await verifyLogoDraftProtection(page, scan, callback => { beforeLibraryRead = callback; });
      else await page.locator('#settings-scope').selectOption('2');
      await page.waitForFunction(() => window.accessibilitySettings.currentScope() === '2' && window.accessibilitySettings.isReady());
      receipt.cleanLibrary = await assertHiddenSettingsFooter(page);
      assert.equal(await scopeSelector.locator('option:checked').textContent(), 'Library Two');
      assert.equal(await resetTrigger.isEnabled(), true);
      assert.equal(await resetTrigger.isVisible(), true);
      if (configuration.name === 'desktop') {
        await firstTab.click();
        await captureView('clean-library-settings');
        await resetTrigger.press('Enter');
        await page.keyboard.press('Escape');
        await prove(resetTrigger);
        await resetTrigger.press('Enter');
        await page.locator('#settings-reset-individual').press('Enter');
        await page.locator('#settings-reset-chooser').waitFor();
        await page.keyboard.press('Escape');
        await prove(resetTrigger);
        await assertHiddenSettingsFooter(page);
      }
      if (configuration.zoom === 1) await verifyShortcuts('2');
      if (shortFooterFixtures) {
        await page.setViewportSize({ width: 320, height: 844 });
        await page.locator('#settings-nav-patron').click();
        await page.locator('#patron-login-note').fill('A library-specific draft');
        assert.match(await page.locator('#settings-save-scope').textContent(), /LongLibraryName/);
        await page.locator('#settings-save-scope').evaluate(node => node.scrollIntoView({ block: 'nearest' }));
        await scan('library-footer-long-name-reflow');
        await page.evaluate(() => window.accessibilitySettings.discardDraft());
        await page.setViewportSize({ width: 390, height: 844 });
        await verifyShortFooterFocus(page, prove, scan);
        assert.equal(writes.length, 1, 'The short-viewport keyboard checks do not save drafts.');
        await verifyShortFooterOutcomes(page, pointerClick, prove, scan, writes, callback => { beforeLibraryRead = callback; }, evidence);
        await verifyShortDiscardFocus(page, prove, scan, callback => { beforeLibraryRead = callback; });
        await verifyShortDiscardFeedback(page, prove, scan, callback => { beforeLibraryRead = callback; });
        await verifyShortConflictDiscardFeedback(page, prove, scan, callback => { beforeLibraryRead = callback; });
        await verifyShortSavedRowReloadFocus(page, prove, scan, callback => { beforeLibraryRead = callback; });
        await verifyShortPatronCodeReloadFocus(page, prove, scan, callback => { beforeLibraryRead = callback; },
          available => { patronCodeLookupAvailable = available; });
        await verifyShortFormSaveFocus(page, prove, scan, writes);
        await verifyShortLocalSaveValidation(page, prove, scan, writes, evidence);
      }
      if (configuration.name === 'native-400') {
        await page.locator('#settings-nav-patron').click();
        const note = page.locator('#patron-login-note');
        await note.focus();
        const clean = await settingsLayout(page);
        assert.equal(clean.footer.height, 0);
        await page.keyboard.type('x');
        assert.equal((await prove(note)).caret?.visible, true);
        const short = await settingsLayout(page);
        assert.ok(!short.bounded && short.pageScrolls && short.footer.height > clean.footer.height, JSON.stringify({ clean, short }));
        assert.equal(await note.inputValue(), 'x');
        await scan('library-draft-at-native-400');

        await page.setViewportSize({ width: configuration.width, height: 2800 });
        await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-scroll')).overflowY === 'auto');
        const tall = await settingsLayout(page);
        assertBoundedSettings(tall);
        assert.equal((await prove(note)).caret?.visible, true);
        await page.setViewportSize({ width: configuration.width, height: 805 });
        await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-scroll')).overflowY === 'visible');
        const shortAgain = await settingsLayout(page);
        assert.ok(shortAgain.pageScrolls && shortAgain.pane.bottom <= shortAgain.footer.top + 1, JSON.stringify(shortAgain));
        assert.equal((await prove(note)).caret?.visible, true);
        assert.equal(await note.inputValue(), 'x');
        receipt.libraryFooterResize = { clean, short, tall, shortAgain };
        const resetTrigger = page.locator('#settings-reset-trigger');
        await resetTrigger.press('Enter');
        assert.equal(await page.locator('#settings-reset').isVisible(), true);
        assert.equal(await page.locator('#settings-reset-individual').isEnabled(), true);
        await page.keyboard.press('Escape');
        await prove(resetTrigger);
        await decideConfirmation(page, () => page.locator('#settings-discard').click(), dialog => dialog.accept());
        await footer.waitFor({ state: 'hidden' });
        await page.locator('#settings-message').filter({ hasText: 'Settings changes discarded.' }).waitFor();
        await assertHiddenSettingsFooter(page);
        assert.equal(await note.inputValue(), '');
      }
      await firstTab.click();
      assert.equal(await page.locator('#promotion-toms-search').isDisabled(), true);
      assert.equal(await page.locator('#excluded-promotion-toms').isHidden(), true);
      assert.equal(await page.locator('#manage-library-participation').innerText(), 'Open System participation settings');
      const summary = await contrast(page, '#organizations-status-message'); receipt.contrasts.push({ selector: '#organizations-status-message', ...summary });
      assert.ok(summary.ratios[0] >= 4.5, JSON.stringify(summary));
      await page.locator('#settings-nav-polaris').click();
      assert.equal(await page.locator('#polaris-host').isDisabled(), true);
      assert.equal(await page.locator('#polaris-host').isHidden(), true);
      for (const selector of ['#settings-polaris .settings-managed-summary p:first-child', '#polaris-library-participation']) {
        const result = await contrast(page, selector); receipt.contrasts.push({ selector, ...result });
        assert.ok(result.ratios[0] >= 4.5, `${selector}: ${JSON.stringify(result)}`);
      }
      const session = await context.newCDPSession(page), metrics = await session.send('Page.getLayoutMetrics');
      const capture = await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await fs.writeFile(path.join(artifacts, `${configuration.name}.png`), Buffer.from(capture.data, 'base64')); await session.detach();
      receipt.cdpZoom = metrics.visualViewport.zoom;
      assert.ok(Math.abs(receipt.cdpZoom - zoom) < .000001, `CDP zoom: ${receipt.cdpZoom}; tab zoom: ${zoom}`);
      await page.evaluate(axe);
      const layout = await page.evaluate(async () => ({ width: innerWidth, height: innerHeight, devicePixelRatio,
        scale: visualViewport.scale, htmlZoom: getComputedStyle(document.documentElement).zoom, bodyZoom: getComputedStyle(document.body).zoom,
        overflow: document.documentElement.scrollWidth > innerWidth,
        violations: (await axe.run()).violations.filter(item => ['serious', 'critical'].includes(item.impact)),
        images: [...document.images].filter(node => node.getClientRects().length).every(node => node.complete && node.naturalWidth > 0),
        browser: navigator.userAgent }));
      Object.assign(receipt, layout); assert.equal(layout.overflow, false); assert.equal(layout.images, true);
      assert.equal(layout.scale, 1); assert.equal(layout.htmlZoom, '1'); assert.equal(layout.bodyZoom, '1'); assert.deepEqual(layout.violations, []);
      if (configuration.name === 'desktop') {
        systemSaveFixture = settingsData('system');
        await page.locator('#settings-scope').selectOption('system');
        await page.waitForFunction(() => window.accessibilitySettings.currentScope() === 'system' && window.accessibilitySettings.isReady());
        receipt.promotionTomEnter = await verifyPromotionTomEnter(page, writes);
        await verifyEligibilitySwitchDraft(page, writes);
        receipt.eligibilitySwitchDraft = true;
        systemSaveFixture = undefined;
        await page.locator('#settings-scope').selectOption('2');
        await page.waitForFunction(() => window.accessibilitySettings.currentScope() === '2' && window.accessibilitySettings.isReady());
      }
      if (configuration.name === 'desktop' || configuration.name === 'mobile') {
        await verifyPatronClipboard(page, prove, callback => { beforeLibraryRead = callback; });
        receipt.clipboardOwnership = true;
      }
      if (configuration.name === 'desktop') {
        await verifySettingsReentry(page, prove, scan);
        await verifyScopeDuringSave(page, scan, false);
        await verifyScopeDuringSave(page, scan, true);
        for (const outcome of ['successful', 'uncertain']) {
          await verifyStaffDraftConflict(page, scan, outcome, 'unavailable');
          await verifyStaffDraftConflict(page, scan, outcome, 'changed');
        }
        await verifyStaffRejections(page, scan);
        await verifyStaffRecovery(page, scan);
        await verifyStaffOwnership(page, scan);
        await verifyStaffEmailAfterRefresh(page, scan, 'staff');
        await verifyStaffEmailAfterRefresh(page, scan, 'settings');
        await verifyStaffLibraryAfterFailure(page, scan);
        await verifyStaffCleanupReentry(page, scan);
        await verifyStaffValidationRecovery(page, scan);
      }
      assert.deepEqual(errors, []); assert.deepEqual(external, []); states.push(receipt);
      await fs.writeFile(path.join(artifacts, `${configuration.name}.json`), JSON.stringify(receipt, null, 2));
    } catch (error) {
      const page = context.pages()[0];
      const diagnostic = { ...configuration, errors, external, error: error.stack };
      if (page) {
        const session = await context.newCDPSession(page);
        const capture = await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        diagnostic.metrics = await session.send('Page.getLayoutMetrics');
        diagnostic.focus = await page.locator(':focus').count() ? await focusProof(page.locator(':focus')) : null;
        await fs.writeFile(path.join(artifacts, `${configuration.name}-failure.png`), Buffer.from(capture.data, 'base64'));
        await session.detach();
      }
      await fs.writeFile(path.join(artifacts, `${configuration.name}-failure.json`), JSON.stringify(diagnostic, null, 2));
      throw error;
    } finally { releaseRosterRead?.(); await context.close(); }
  }
  return states;
}

module.exports = { contrast, focusProof, settingsLayout, assertBoundedSettings };
if (require.main === module) runSourceComponents(path.resolve(process.argv[2])).then(states => {
  console.log(JSON.stringify(states.map(state => ({ name: state.name, zoom: state.zoom, cdpZoom: state.cdpZoom,
    width: state.width, height: state.height, focus: state.focus.length, history: state.history.length, violations: state.violations.length }))));
}).catch(error => { console.error(error); process.exitCode = 1; });
