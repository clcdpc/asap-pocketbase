'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { checkpoint, nativeZoom } = require('../helpers/accessibility.cjs');
const { providerGeometry, chipGeometry, obscurePicker, pickerGeometry, openPatronCodeConfiguration } = require('../helpers/workflow-settings.cjs');
const { json, confirm } = require('../helpers/assertions.cjs');

async function openSettings(t, scope = 'system') {
  await t.page.goto(t.origin + '/staff/?stage=settings&settingsScope=' + scope + '#settings-workflow');
  await t.page.waitForFunction(scope => document.querySelector('#settings-version').value &&
    document.querySelector('#settings-scope').value === scope && !document.querySelector('#settings-form').inert &&
    !document.querySelector('#settings-refresh').disabled, scope);
  await t.page.locator('#settings-nav-workflow').click();
}
const selected = page => page.locator('#patron-codes-editor [data-code-id]').evaluateAll(chips => chips.map(chip => chip.dataset.codeId));
const picker = page => page.getByRole('combobox', { name: 'Allowed patron-code IDs', exact: true });
async function addCode(page, term) {
  await picker(page).fill(term);
  await picker(page).press('ArrowDown');
  await picker(page).press('Enter');
}
async function evidence(t, name, target) {
  if (target) await t.page.locator(target).evaluate(node => node.scrollIntoView({ block: 'start' }));
  const geometry = { providers: await providerGeometry(t.page), chips: await chipGeometry(t.page) };
  if (await t.page.locator('#patron-code-picker').getAttribute('aria-expanded') === 'true' &&
      await t.page.locator('.settings-save-bar.attention').count()) geometry.picker = await pickerGeometry(t.page);
  const cdp = await t.context.newCDPSession(t.page);
  try { geometry.metrics = await cdp.send('Page.getLayoutMetrics'); }
  finally { await cdp.detach(); }
  await fs.writeFile(path.join(t.directory, name + '-geometry.json'), JSON.stringify(geometry, null, 2));
  geometry.nativeViewportCapture = geometry.metrics.visualViewport.zoom === 2;
  await checkpoint(t.page, t.directory, name, { nativeViewport: geometry.nativeViewportCapture });
  return geometry;
}
async function unchanged(t, scope, before) {
  const after = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=' + scope);
  assert.equal(after.version, before.version, 'Browser drafts leave the authoritative SQL version unchanged');
  assert.deepEqual(after.stored, before.stored, 'Browser drafts preserve all stored Settings');
  assert.equal(t.mutations.length, 0);
}
async function discard(t) {
  if (!await t.page.locator('#settings-save').isEnabled()) return;
  const decision = confirm(t.page, 'Discard changes'); await t.page.locator('#settings-discard').click(); await decision;
  await t.page.waitForFunction(() => document.querySelector('#settings-save-title').textContent === 'No unsaved changes' && !document.querySelector('#settings-form').inert);
}
async function resetCodes(t) {
  const decision = confirm(t.page, 'Use system value'); await t.page.locator('#patron-codes-inherit-field .settings-use-system').click(); await decision;
}
async function providerKeyboard(page) {
  const row = page.locator('.settings-provider-row').first();
  await row.getByLabel('URL template', { exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await row.getByLabel('Enabled', { exact: true }).evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Space'); await page.keyboard.press('Space');
  if (await page.locator('#settings-scope').inputValue() !== 'system') {
    const reset = row.locator('[data-provider-status="isEnabled"] .settings-use-system');
    await reset.focus();
    assert.equal(await reset.evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle !== 'none'), true);
    return;
  }
  for (const name of ['Move down', 'Delete']) {
    await page.keyboard.press('Tab');
    assert.equal(await row.getByRole('button', { name, exact: true }).evaluate(node => {
      const style = getComputedStyle(node), r = node.getBoundingClientRect();
      return node === document.activeElement && r.left >= 0 && r.right <= innerWidth &&
        r.top >= 0 && r.bottom <= innerHeight && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
    }), true, name + ' is keyboard reachable with visible focus');
  }
}

async function pickerLayout(t, scope, name) {
  await openPatronCodeConfiguration(t.page);
  const input = picker(t.page);
  const message = t.page.locator('#patron-code-eligibility-message');
  const originalMessage = await message.inputValue();
  // Use ordinary local drafts, never a Settings POST, to activate the footer in
  // both scopes. Native zoom alone did not make the old system scenario dirty.
  await message.fill(originalMessage + ' Unsaved picker layout draft');
  assert.equal(await t.page.locator('#settings-save').isEnabled(), true);
  await obscurePicker(t.page);
  await input.focus();
  await pickerGeometry(t.page, { open: false });
  await input.fill('branch');
  await input.press('ArrowDown');
  const opened = await pickerGeometry(t.page);
  for (const key of ['ArrowDown', 'ArrowUp']) {
    await input.press(key);
    assert.equal((await pickerGeometry(t.page)).scrollTop, opened.scrollTop, key + ' scrolls only the list');
  }
  await evidence(t, name);
  await input.press('Escape');
  assert.equal((await pickerGeometry(t.page, { open: false })).scrollTop, opened.scrollTop, 'Escape preserves focus and scroll position');
  await input.fill('no matching patron code');
  await pickerGeometry(t.page, { open: false });
  await input.fill('');
  await input.press('ArrowUp');
  await pickerGeometry(t.page);
  await input.press('Tab');
  assert.equal(await input.getAttribute('aria-expanded'), 'false');
  assert.equal(await input.evaluate(node => node === document.activeElement), false, 'Tab leaves the combobox');
  await t.page.keyboard.press('Shift+Tab');
  await pickerGeometry(t.page, { open: false });
  await input.fill('branch');
  await input.press('ArrowDown');
  const choosing = await pickerGeometry(t.page);
  await input.press('Enter');
  assert.ok((await selected(t.page)).includes('17'), 'Enter selects the highlighted code');
  assert.equal(await input.inputValue(), '');
  const chosen = await pickerGeometry(t.page, { open: false });
  const reflow = chosen.inheritanceHeight - choosing.inheritanceHeight;
  const scroll = chosen.scrollTop - choosing.scrollTop;
  // The first direct edit adds ownership/reset content above the picker. Allow
  // only that measured reflow; focus and unobstructed visibility remain required.
  if (reflow === 0) assert.equal(scroll, 0, 'Selection preserves page position without ownership reflow');
  else {
    assert.ok(scroll >= Math.min(0, reflow) - 1 && scroll <= Math.max(0, reflow) + 1,
      'Selection scroll is bounded by ownership status reflow');
    assert.ok(Math.abs(chosen.input.top + scroll - choosing.input.top - reflow) <= 1,
      'Ownership status accounts for the picker position change');
  }
  await t.page.getByRole('button', { name: 'Remove Branch use card (17)', exact: true }).click();
  await message.fill(originalMessage);
  if (scope === '2') await discard(t);
  assert.equal(await t.page.locator('#settings-save').isDisabled(), true, 'Layout drafts return to baseline');
}

const scenarios = [
  { id: 's1-picker-draft', requirements: ['#392: grouping, saved/unknown IDs, description/ID search, keyboard, counts, no transient dirty state or duplicate IDs'], writes: false,
    run: async t => {
      await openSettings(t);
      const before = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=system');
      assert.deepEqual(await selected(t.page), ['1', '77']);
      const eligibility = t.page.locator('#patron-code-eligibility-enabled');
      const enabled = await eligibility.isChecked();
      if (await t.page.locator('#patron-code-configuration').count() && !enabled) {
        assert.match(await t.page.locator('#patron-code-configuration-count').innerText(), /2 allowed patron codes configured.*Restriction disabled/);
        assert.equal(await picker(t.page).isHidden(), true);
      }
      await openPatronCodeConfiguration(t.page);
      assert.equal(await eligibility.isChecked(), enabled, 'Opening the disclosure preserves eligibility policy.');
      await t.page.getByRole('button', { name: 'Remove Unavailable code (77)', exact: true }).waitFor();
      assert.equal(await t.page.locator('#patron-code-eligibility').count(), 1);
      assert.equal(await t.page.locator('#common-creators-editor').locator('..').locator('[id^="patron-code"]').count(), 0);
      assert.equal(await t.page.locator('#add-patron-code, #patron-codes-select-all, #patron-codes-clear-all, #patron-code-search').count(), 0);
      assert.equal(await t.page.locator('#settings-save').isDisabled(), true);
      await picker(t.page).fill('branch');
      assert.deepEqual(await t.page.locator('#patron-code-options').getByRole('option').allTextContents(), ['Branch use card (17)']);
      await picker(t.page).press('ArrowDown');
      assert.equal(await picker(t.page).getAttribute('aria-activedescendant'), 'patron-code-option-17');
      await evidence(t, t.id + '-popup');
      await picker(t.page).press('Escape');
      assert.equal(await picker(t.page).getAttribute('aria-expanded'), 'false');
      await picker(t.page).fill('27'); await picker(t.page).press('Tab');
      assert.equal(await t.page.locator('#settings-save').isDisabled(), true, 'Search, highlight and Tab never mark Settings dirty');
      await addCode(t.page, 'branch');
      assert.deepEqual(await selected(t.page), ['1', '77', '17']);
      assert.equal(await picker(t.page).inputValue(), '');
      assert.equal(await t.page.locator('#settings-save').isEnabled(), true);
      await picker(t.page).fill('17');
      assert.equal(await t.page.locator('#patron-code-options').getByRole('option').count(), 0, 'Selected IDs disappear from choices');
      await picker(t.page).press('Enter');
      await addCode(t.page, '27');
      assert.equal(await t.page.locator('#patron-code-count').innerText(), '4 patron codes selected.');
      const remove = t.page.getByRole('button', { name: 'Remove Branch use card (17)', exact: true });
      await remove.focus(); await t.page.keyboard.press('Enter');
      assert.equal(await t.page.getByRole('button', { name: 'Remove Consortium eCard (27)', exact: true }).evaluate(n => n === document.activeElement), true);
      await t.page.getByRole('button', { name: 'Remove Consortium eCard (27)', exact: true }).press('Enter');
      assert.deepEqual(await selected(t.page), ['1', '77']);
      assert.equal(await t.page.locator('#settings-save').isDisabled(), true, 'Returning to the original IDs clears the draft');
      await unchanged(t, 'system', before);
    } },
  { id: 's1-inheritance-draft', requirements: ['#392/#463: directly editable inherited chips, explicit empty library draft, pending reset and Discard'], writes: false,
    run: async t => {
      await openSettings(t, '2');
      const before = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=2');
      await openPatronCodeConfiguration(t.page);
      const inherit = t.page.locator('#patron-codes-inherit-field');
      assert.match(await inherit.innerText(), /Using system value/);
      assert.equal(await picker(t.page).isDisabled(), false);
      assert.equal(await t.page.locator('#patron-codes-editor button:enabled').count(), 2);
      assert.deepEqual(await selected(t.page), ['1', '77']);
      await evidence(t, t.id + '-inherited', '#patron-code-eligibility');
      while (await t.page.locator('#patron-codes-editor button').count()) await t.page.locator('#patron-codes-editor button').first().click();
      assert.equal(await t.page.locator('#patron-code-count').innerText(), '0 patron codes selected.');
      assert.match(await inherit.innerText(), /Library setting/);
      assert.equal(await picker(t.page).evaluate(n => n === document.activeElement), true);
      await resetCodes(t);
      assert.deepEqual(await selected(t.page), ['1', '77']);
      assert.match(await inherit.innerText(), /Using system value.*Unsaved/);
      await discard(t);
      await openPatronCodeConfiguration(t.page);
      while (await t.page.locator('#patron-codes-editor button').count()) await t.page.locator('#patron-codes-editor button').first().click();
      assert.deepEqual(await selected(t.page), [], 'Direct deletion prepares an explicit empty Library set after Discard');
      await addCode(t.page, '17');
      assert.equal(await t.page.locator('#patron-code-count').innerText(), '1 patron code selected.');
      await unchanged(t, '2', before);
    } },
  { id: 's1-catalog-unavailable', requirements: ['#392: failed GET preserves IDs, meaningful retry, successful lookup preserves an unrelated draft'], writes: false,
    run: async t => {
      const failLookup = route => route.abort('failed');
      await t.page.route('**/api/asap/staff/polaris/patron-codes?*', failLookup);
      await openSettings(t);
      const before = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=system');
      if (await t.page.locator('#patron-code-configuration').count() &&
          !await t.page.locator('#patron-code-eligibility-enabled').isChecked()) {
        assert.match(await t.page.locator('#patron-code-configuration-count').innerText(), /2 allowed patron codes configured.*Catalog unavailable/);
      }
      await openPatronCodeConfiguration(t.page);
      assert.deepEqual(await selected(t.page), ['1', '77']);
      assert.equal(await picker(t.page).isDisabled(), true);
      assert.match(await t.page.locator('#patron-code-availability').innerText(), /unavailable.*preserved/);
      assert.equal(await t.page.locator('#settings-save').isDisabled(), true);
      await t.page.locator('#patron-code-eligibility-message').fill('Unsaved message survives catalog retry');
      await t.page.unroute('**/api/asap/staff/polaris/patron-codes?*', failLookup);
      await t.page.getByRole('button', { name: 'Retry patron-code lookup', exact: true }).click();
      await picker(t.page).waitFor({ state: 'visible' });
      await t.page.locator('#patron-code-retry').waitFor({ state: 'hidden' });
      assert.equal(await picker(t.page).isEnabled(), true);
      assert.deepEqual(await selected(t.page), ['1', '77']);
      assert.equal(await t.page.locator('#patron-code-eligibility-message').inputValue(), 'Unsaved message survives catalog retry');
      await evidence(t, t.id);
      await unchanged(t, 'system', before);
    } },
  { id: 's1-provider-draft', requirements: ['#394: zero/one/multiple providers, persistent help, long URL, stable identities, add/edit/toggle/move/delete with no SQL writes'], writes: false,
    run: async t => {
      await openSettings(t);
      const before = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=system');
      const rows = t.page.locator('#external-search-provider-editor .settings-provider-row');
      const identities = await rows.evaluateAll(nodes => nodes.map(n => [n.dataset.providerId, n.dataset.providerKey]));
      const configured = before.stored.configuredSystem.providers;
      assert.ok(configured.length >= 4);
      assert.deepEqual(identities, configured.map(provider => [String(provider.id), provider.key]));
      await evidence(t, t.id + '-configured', '#external-search-provider-help');
      const longUrl = 'https://example.com/search?q={{title}}&context=' + 'long-value-'.repeat(50);
      await rows.first().getByLabel('Label', { exact: true }).fill('Draft provider');
      await rows.first().getByLabel('URL template', { exact: true }).fill(longUrl);
      const enabled = rows.first().getByLabel('Enabled', { exact: true });
      const draftEnabled = !await enabled.isChecked();
      await enabled.setChecked(draftEnabled);
      await rows.first().getByRole('button', { name: 'Move down', exact: true }).click();
      assert.deepEqual(await rows.nth(1).evaluate(n => [n.dataset.providerId, n.dataset.providerKey]), identities[0]);
      assert.equal(await rows.nth(1).getByLabel('URL template', { exact: true }).inputValue(), longUrl);
      assert.equal(await rows.nth(1).getByLabel('Enabled', { exact: true }).isChecked(), draftEnabled);
      while (await rows.count() > 1) await rows.last().getByRole('button', { name: 'Delete', exact: true }).click();
      await evidence(t, t.id + '-one', '#external-search-provider-help');
      await rows.first().getByRole('button', { name: 'Delete', exact: true }).click();
      const help = t.page.locator('#external-search-provider-help');
      await help.scrollIntoViewIfNeeded();
      assert.match(await help.innerText(), /\{\{title\}\} for the request title/);
      assert.match(await help.innerText(), /https:\/\/example.com\/search\?q=\{\{title\}\}/);
      assert.equal(await help.isVisible(), true);
      await evidence(t, t.id + '-empty', '#external-search-provider-help');
      await t.page.locator('#add-provider').click();
      assert.equal(await rows.count(), 1);
      assert.equal(await rows.first().getByLabel('Enabled', { exact: true }).isChecked(), false);
      const addedKey = await rows.first().getAttribute('data-provider-key');
      assert.ok(!identities.some(([, key]) => key === addedKey), 'Deleted saved provider keys are not reused');
      await unchanged(t, 'system', before);
    } },
  ...['system', '2'].map(scope => ({ id: 's1-layout-' + scope,
    requirements: ['#392; #394: actual pane width, desktop/mobile/native 200%, dirty-footer input/list intersections, inherited controls, keyboard focus and axe'], writes: false,
    run: async t => {
      await openSettings(t, scope);
      const before = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=' + scope);
      for (const width of [1440, 1000, 390]) {
        await t.page.setViewportSize({ width, height: 1000 });
        await t.page.locator('#external-search-provider-help').evaluate(node => node.scrollIntoView({ block: 'start' }));
        const geometry = await evidence(t, t.id + '-' + width);
        assert.equal(await t.page.locator('#settings-save').isDisabled(), true, 'Layout creates no draft');
        if (width === 1440) assert.ok(geometry.providers.paneWidth >= (scope === 'system' ? 720 : 820), 'Wide pane exercises single-row layout');
        if (scope === '2') {
          assert.equal(await t.page.locator('.settings-provider-row input[type="url"]').first().isEditable(), true);
          assert.equal(await t.page.locator('.settings-provider-row input[type="url"]').first().isEnabled(), true);
          await evidence(t, t.id + '-' + width + '-override');
          await providerKeyboard(t.page);
          await discard(t);
        } else await providerKeyboard(t.page);
        assert.equal(await t.page.locator('#settings-save').isDisabled(), true, 'Keyboard review returns provider values to baseline');
        await pickerLayout(t, scope, t.id + '-' + width + '-picker');
      }
      await t.page.setViewportSize({ width: 1440, height: 1000 });
      await nativeZoom(t.context, t.page, 2);
      {
        await pickerLayout(t, scope, t.id + '-native-200-picker');
        await t.page.locator('#external-search-provider-help').evaluate(node => node.scrollIntoView({ block: 'start' }));
        const geometry = await evidence(t, t.id + '-native-200-providers');
        assert.equal(geometry.metrics.visualViewport.zoom, 2);
        assert.equal(await t.page.locator('.settings-provider-row input[type="url"]').first().isEditable(), true);
        await providerKeyboard(t.page);
        if (scope === '2') await discard(t);
      } // Zoom is per-tab; the runner closes this page after the scenario.
      await unchanged(t, scope, before);
    } }))
];

module.exports = { id: 's1', requires: ['wslc-review-0.4.0', 'sql-server-2022', 'authorized-super-admin',
  'review-library-2', 'deterministic-providers', 'chromium-native-zoom'], mutations: false, scenarios,
  human: [['human-s1-accessibility', '#398: screen reader announcements, forced colors and visual acceptance']],
  uncovered: [['s1-persistence', '#392; #394: actual Settings Save, Discard, scope/version races and patron eligibility',
    'This suite exercises browser drafts only and cannot submit Settings mutations. Persisted save/empty override/null reset, concurrency and patron authorization remain in retained real-SQL integration/browser tests.']] };
