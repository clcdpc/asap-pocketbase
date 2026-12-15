'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { decideConfirmation } = require('../../browser/confirmation.cjs');
const { checkpoint } = require('./accessibility.cjs');
const { api } = require('./settings-api.cjs');

const settings = '/api/asap/staff/settings';
const isRead = request => request.method() === 'GET' && new URL(request.url()).pathname === settings;
const accept = dialog => dialog.accept();

async function open(t, scope) {
  const { page } = t;
  const note = page.locator('#patron-login-note'), message = page.locator('#settings-message');
  const version = () => page.locator('#settings-version').inputValue();
  const queue = () => page.locator('[data-view="queue"]').click();
  const ready = async () => {
    await note.waitFor();
    await page.waitForFunction(scope => document.querySelector('#settings-version').value &&
      document.querySelector('#settings-scope').value === scope && !document.querySelector('#settings-form').inert &&
      !document.querySelector('#settings-refresh').disabled, scope);
  };
  await page.goto(t.origin + '/staff/?stage=settings&settingsScope=' + scope + '#settings-patron');
  await ready();
  const reenter = async () => {
    await page.locator('#queue-view').waitFor();
    const reads = [];
    const observe = request => {
      if (isRead(request)) reads.push(new URL(request.url()).searchParams.get('orgId'));
    };
    page.on('request', observe);
    await page.locator('#settings-view-tab').press('Enter');
    await ready();
    await page.locator('#settings-nav-workflow').click();
    await page.locator('#settings-nav-patron').click();
    page.off('request', observe);
    assert.deepEqual(reads, [scope], 'One fresh read per visit, none for categories');
    for (const selector of ['#settings-message', '#settings-save-detail', '#app-status']) {
      assert.equal(await page.locator(selector).textContent(), '', 'Retire previous feedback on return');
    }
    assert.equal(await page.locator('.settings-save-bar').isHidden(), true);
  };
  return { note, message, version, queue, reenter };
}

// Each writer owns a different seeded library for the entire suite. The second
// browser-side POST is a real UI Save, including the losing side of a conflict.
async function concurrentEdit(t, scope, conflict) {
  const { page } = t;
  const { note, message, version, queue, reenter } = await open(t, scope);
  const audits = async () => (await t.verify()).evidence.settings.find(row => row.organizationId === scope).audits;
  const read = () => api(t, 'GET', settings + '?orgId=' + scope);
  const initial = await version(), before = await audits();
  if (conflict) await note.fill('Losing edit');
  else await queue();
  await api(t, 'POST', settings, { orgId: scope, version: initial, patron: { loginNote: 'Concurrent note' } });
  const winner = (await read()).version;
  assert.notEqual(winner, initial);
  if (!conflict) {
    await reenter();
    assert.equal(await version(), winner);
    assert.equal(await note.inputValue(), 'Concurrent note');
    await note.fill('Explicit edit');
  }
  const saved = page.waitForResponse(response => response.url() === t.origin + settings && response.request().method() === 'POST');
  await page.locator('#settings-save').press('Enter');
  const response = await saved, submitted = response.request().postDataJSON();
  assert.equal(submitted.orgId, scope);
  assert.equal(submitted.version, conflict ? initial : winner);
  assert.equal(response.status(), conflict ? 409 : 200);
  if (conflict) {
    await message.filter({ hasText: /retained/i }).waitFor();
    await decideConfirmation(page, queue, dialog => dialog.dismiss());
    assert.equal(await note.inputValue(), 'Losing edit');
    assert.equal(await page.locator('#settings-save').isDisabled(), true);
    await decideConfirmation(page, queue, accept);
    await reenter();
    assert.equal(await note.inputValue(), 'Concurrent note');
  } else {
    await page.locator('.settings-save-bar').waitFor({ state: 'hidden' });
  }
  const persisted = await read();
  assert.equal(persisted.stored.libraryOverride.patron.loginNote, conflict ? 'Concurrent note' : 'Explicit edit');
  assert.equal(await version(), persisted.version);
  assert.equal(persisted.version === winner, conflict);
  assert.equal(await audits(), before + (conflict ? 1 : 2));
  assert.deepEqual(t.mutations.map(m => m.path), [settings, settings]);
  await fs.writeFile(path.join(t.directory, t.id + '-versions.json'), JSON.stringify({
    initial, winner, submitted: submitted.version, persisted: persisted.version, writes: t.mutations.length
  }));
  await checkpoint(page, t.directory, t.id);
}

async function readOutcome(t, outcome) {
  const { page } = t;
  const { note, message, version, queue, reenter } = await open(t, outcome === 'revert' ? 'system' : '47103');
  const baseline = await note.inputValue(), initial = await version();
  const reload = page.locator('#settings-refresh'), discard = page.locator('#settings-discard');
  const gate = Promise.withResolvers();
  await page.route(url => url.origin === t.origin && url.pathname === settings, async route => {
    if (!isRead(route.request())) return route.fallback();
    if (outcome === 'failed') return route.fulfill({ status: 503, json: { message: 'Reload unavailable' } });
    // Hold the real same-origin GET response. Falling back after the barrier
    // can dispatch an already-handled one-shot route to the context guard.
    const response = await route.fetch({ maxRedirects: 0 });
    await gate.promise;
    return route.fulfill({ response });
  }, { times: 1 });
  if (outcome === 'failed') {
    await reload.press('Enter');
    await message.filter({ hasText: 'Reload unavailable' }).waitFor();
    await queue();
  } else {
    await note.fill('Discard this note');
    try {
      await Promise.all([page.waitForRequest(isRead), decideConfirmation(page, () => discard.press('Enter'), accept)]);
      await note.fill(outcome === 'revert' ? baseline : 'Protected edit');
      assert.match(await page.locator('#settings-save-detail').textContent(), /discarding/i);
      assert.equal(await reload.isDisabled(), true);
      if (outcome === 'revert') assert.equal(await page.locator('#settings-save').isDisabled(), true);
      assert.equal(await discard.isHidden(), outcome === 'revert');
    } finally { gate.resolve(); }
    await page.locator('#settings-refresh:enabled').waitFor();
    if (outcome === 'revert') {
      assert.equal(await page.locator('.settings-save-bar').isHidden(), true);
      assert.match(await message.textContent(), /changes discarded/i);
      assert.equal(await note.evaluate(node => node === document.activeElement), true);
    } else {
      assert.match(await message.textContent(), /edits changed/i);
      assert.equal(await note.inputValue(), 'Protected edit');
      await decideConfirmation(page, queue, accept);
    }
  }
  if (outcome !== 'revert') await reenter();
  assert.equal(await note.inputValue(), baseline);
  assert.equal(await version(), initial);
  assert.deepEqual(t.mutations, []);
  await checkpoint(page, t.directory, t.id);
}

module.exports = [
  { id: 'lifecycle-reentry', writes: true, requirements: ['#588 Fresh visit and explicit Save at the accepted version'],
    run: t => concurrentEdit(t, '47102', false) },
  { id: 'lifecycle-failed-reload', writes: false, requirements: ['#588 Retire failed clean Reload on successful library return'],
    run: t => readOutcome(t, 'failed') },
  { id: 'lifecycle-interruption', writes: false, requirements: ['#588 Protect intervening edits and retire the warning on fresh return'],
    run: t => readOutcome(t, 'changed') },
  { id: 'lifecycle-conflict', writes: true, requirements: ['#588 Confirmed departure retires retained-edit claims after SQL conflict'],
    run: t => concurrentEdit(t, '47104', true) },
  { id: 'lifecycle-revert-settings', writes: false, requirements: ['#588 Full reversion during Discard offers only available actions'],
    run: t => readOutcome(t, 'revert') }
];
