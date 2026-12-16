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
  assert.deepEqual(submitted, { orgId: scope, version: conflict ? initial : winner,
    workflow: {}, patron: { loginNote: conflict ? 'Losing edit' : 'Explicit edit' }, email: {} });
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
  const scope = outcome === 'revert' ? 'system' : '47103';
  const { note, message, version, queue, reenter } = await open(t, scope);
  const baseline = await note.inputValue(), initial = await version();
  const reload = page.locator('#settings-refresh'), discard = page.locator('#settings-discard');
  const reads = [];
  const observe = request => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'GET' && [settings, '/api/asap/staff/users'].includes(pathname)) reads.push(pathname);
  };
  page.on('request', observe);
  const gate = Promise.withResolvers();
  await page.route(t.origin + settings + '?orgId=' + scope, async route => {
    if (!isRead(route.request())) return route.fallback();
    if (outcome === 'failed') {
      await gate.promise;
      return route.fulfill({ status: 503, json: { message: 'Reload unavailable' } });
    }
    // The browser aborts the held GET when Cancel loading is activated.
    if (outcome === 'cancel') return gate.promise;
    const response = await route.fetch({ maxRedirects: 0 });
    await gate.promise;
    return route.fulfill({ response });
  }, { times: 1 });
  if (outcome === 'failed') {
    // Let the context guard finish the three sibling GETs before the failure
    // permits departure. Leaving early can abort a route still being continued.
    const lookups = ['/organizations', '/polaris/patron-codes', '/polaris/promotion-toms'];
    try {
      await Promise.all([...lookups.map(path => page.waitForEvent('requestfinished', request =>
        request.method() === 'GET' && new URL(request.url()).pathname === '/api/asap/staff' + path)),
        reload.press('Enter')]);
    } finally { gate.resolve(); }
    await message.filter({ hasText: 'Reload unavailable' }).waitFor();
    await queue();
  } else {
    await note.fill('Discard this note');
    const cancel = page.locator('#settings-cancel-loading');
    try {
      const [request] = await Promise.all([page.waitForRequest(isRead), decideConfirmation(page, () => discard.press('Enter'), accept)]);
      assert.ok(await page.locator('#settings-form[inert]').isVisible());
      assert.ok(await cancel.evaluate(node => node === document.activeElement));
      assert.match(await message.innerText(), /discarding/i);
      assert.ok(await reload.isDisabled());
      assert.ok(await discard.isVisible());
      assert.equal(await note.inputValue(), 'Discard this note');
      assert.equal(await version(), initial);
      if (outcome === 'cancel') {
        await Promise.all([page.waitForEvent('requestfailed', r => r === request), cancel.press('Enter')]);
        assert.equal(request.failure().errorText, 'net::ERR_ABORTED');
      }
    } finally { gate.resolve(); }
    await page.locator('#settings-refresh:enabled').waitFor();
    assert.ok(await cancel.isHidden());
    if (outcome === 'revert') {
      assert.equal(await page.locator('.settings-save-bar').isHidden(), true);
      assert.match(await message.textContent(), /changes discarded/i);
      assert.ok(await reload.evaluate(node => node === document.activeElement));
      await note.fill('A new edit');
      await note.fill(baseline);
      assert.ok(await page.locator('.settings-save-bar').isHidden());
      assert.ok(await note.evaluate(node => node === document.activeElement));
    } else {
      assert.match(await message.innerText(), /loading cancel/i);
      assert.ok(await discard.evaluate(node => node === document.activeElement));
      assert.ok(await discard.isEnabled());
      assert.equal(await note.inputValue(), 'Discard this note');
      assert.equal(await version(), initial);
      await note.fill('Protected edit');
      await decideConfirmation(page, queue, dialog => dialog.dismiss());
      assert.equal(await note.inputValue(), 'Protected edit');
      await decideConfirmation(page, queue, accept);
    }
  }
  page.off('request', observe);
  assert.deepEqual(reads, [settings], 'Patron-only reads do not fetch the staff roster');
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
  { id: 'lifecycle-interruption', writes: false, requirements: ['#588 Cancel configuration loading, preserve edits and request fresh departure consent'],
    run: t => readOutcome(t, 'cancel') },
  { id: 'lifecycle-conflict', writes: true, requirements: ['#588 Confirmed departure retires retained-edit claims after SQL conflict'],
    run: t => concurrentEdit(t, '47104', true) },
  { id: 'lifecycle-revert-settings', writes: false, requirements: ['#588 Discard locks editing until success and a new edit can still be reverted'],
    run: t => readOutcome(t, 'revert') }
];
