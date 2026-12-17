'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { decideConfirmation } = require('../../browser/confirmation.cjs');
const { checkpoint, visibleEvidence } = require('../helpers/accessibility.cjs');
const { api } = require('../helpers/settings-api.cjs');
const { browserCases, expectedRead } = require('../helpers/settings-lifecycle-model.cjs');

const users = '/api/asap/staff/users';
const organizations = '/api/asap/staff/organizations';
const settings = '/api/asap/staff/settings?orgId=system';
const claimant = 'q1-claimant@example.org';
const seed = 588;
const settled = page => page.waitForFunction(() => !document.querySelector('#settings-form').inert &&
  !document.querySelector('#staff-refresh').disabled && !document.querySelector('#settings-refresh').disabled);
const focused = locator => locator.evaluate(control => control === document.activeElement);
const persisted = async (t, id) => (await api(t, 'GET', users)).users.find(user => user.id === id);

async function accessibleText(page) {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    return nodes.filter(node => !node.ignored && node.role.value === 'StaticText').map(node => node.name.value).join(' ');
  } finally {
    await session.detach();
  }
}

async function evidence(t, writes, details = {}) {
  assert.equal(t.mutations.length, writes, 'Exact guarded writes including fixture setup and rejected requests');
  await fs.writeFile(path.join(t.directory, t.id + '-state.json'), JSON.stringify({ ...details, mutations: t.mutations }, null, 2));
  await checkpoint(t.page, t.directory, t.id);
}

// Each writer creates its own identities. Read-only journeys always use the
// untouched Q1 account. The runner gives every sequence a fresh browser page.
async function open(t, count = 0) {
  const { page, origin } = t;
  const fixtures = [];
  if (count) {
    await page.goto(origin + '/staff/?stage=queue', { waitUntil: 'networkidle' });
    for (let index = 0; index < count; index++) {
      const email = t.id + '-' + index + '@example.org';
      const { user } = await api(t, 'POST', users, { email, organizationId: 2, role: 'staff' }, 201);
      fixtures.push(await rename(t, user, 'Alex Taylor'));
    }
  }
  await page.goto(origin + '/staff/?stage=settings&settingsScope=system#settings-staff', { waitUntil: 'networkidle' });
  if (!count) fixtures.push((await api(t, 'GET', users)).users.find(user => user.userPrincipalName === claimant));
  const editors = [];
  for (const user of fixtures) {
    const row = page.locator('[data-staff-id="' + user.id + '"]');
    await row.locator('.settings-staff-summary').press('Enter');
    const name = row.getByLabel(/^Display name/);
    assert.equal(await name.inputValue(), user.displayName);
    editors.push({ user, name, row, email: row.getByLabel(/^Email address/),
      save: row.getByRole('button', { name: 'Save changes', exact: true }) });
  }
  await settled(page);
  return editors;
}

async function rename(t, user, displayName) {
  return (await api(t, 'PATCH', users + '/' + user.id, { version: user.version, email: user.userPrincipalName,
    notificationEmail: user.userPrincipalName, displayName })).user;
}

async function save(t, editor, version, displayName, status = 200, email = editor.user.userPrincipalName) {
  const url = t.origin + users + '/' + editor.user.id;
  const [response] = await Promise.all([t.page.waitForResponse(url), editor.save.press('Enter')]);
  assert.equal(response.request().method(), 'PUT');
  assert.deepEqual(response.request().postDataJSON(), { version, displayName, email,
    role: editor.user.role, organizationId: editor.user.organizationId });
  assert.equal(response.status(), status);
  await t.page.locator('#settings-form:not([aria-busy])').waitFor();
  return (await response.json()).user;
}

const confirm = (page, action = 'discard') => decideConfirmation(page,
  () => page.locator({ discard: '#settings-discard', reload: '#settings-refresh', refresh: '#staff-refresh' }[action]).press('Enter'),
  () => page.locator('#confirmation-dialog[open] .form-actions button').last().press('Enter'));

// No write is intercepted. The exact same-origin GET alone can be delayed,
// failed, made incomplete or projected with one synthetic account change.
async function nextRoster(t, result, barrier) {
  await t.page.route(t.origin + users, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    await barrier;
    // Chromium owns the aborted request. Fulfilling it again throws.
    if (result === 'cancel') return;
    if (result === 'fail') return route.fulfill({ status: 503, json: { message: 'Roster unavailable' } });
    if (result === 'incomplete') return route.fulfill({ json: { users: [{}] } });
    const response = await route.fetch({ maxRedirects: 0 });
    if (result === 'ok') return route.fulfill({ response });
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, users: result(data.users) } });
  }, { times: 1 });
}

async function read(t, action, result, pending) {
  const { page } = t;
  const gate = Promise.withResolvers();
  const cancel = page.locator('#settings-cancel-loading');
  const requests = [];
  const observe = request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && [users, organizations, '/api/asap/staff/settings'].includes(url.pathname)) {
      requests.push(url.pathname + url.search);
    }
  };
  page.on('request', observe);
  await nextRoster(t, result, gate.promise);
  try {
    const [request] = await Promise.all([page.waitForRequest(t.origin + users), confirm(page, action)]);
    assert.equal(await page.locator('#settings-form').evaluate(form => form.inert), action !== 'refresh');
    assert.ok(await page.locator('.settings-staff-roster').evaluate(row => !!row.closest('[inert]')));
    for (const id of ['staff-refresh', 'settings-refresh', 'settings-discard', 'settings-save']) {
      assert.ok(await page.locator('#' + id).evaluate(node =>
        node.matches(':disabled, [aria-disabled="true"]') || !!node.closest('[inert]')), id + ' unavailable while awaiting the roster');
    }
    assert.ok(await focused(cancel));
    await visibleEvidence(cancel);
    await pending?.();
    if (result === 'cancel') {
      // A queued cancellation can arrive after focus moved to a surviving tab.
      const keyboard = await focused(cancel);
      await Promise.all([page.waitForEvent('requestfailed', failed => failed === request),
        keyboard ? cancel.press('Enter') : cancel.dispatchEvent('click')]);
      assert.equal(request.failure().errorText, 'net::ERR_ABORTED');
    }
  } finally {
    gate.resolve();
  }
  await settled(page);
  page.off('request', observe);
  assert.deepEqual(requests.sort(), action === 'refresh' ? [users] : [organizations, settings, users]);
  assert.ok(await cancel.isHidden());
  if (result === 'cancel') assert.match(await page.locator('#settings-message').innerText(), /loading cancel/i);
  assert.ok(await page.locator('.settings-staff-roster').evaluate(row => !row.closest('[inert]')));
}

async function reversion(t) {
  const { page } = t;
  const [editor] = await open(t, 1);
  const before = editor.user;
  const winner = await rename(t, before, 'Concurrent saved name');
  assert.notEqual(winner.version, before.version);
  // Automatic reads still permit edits. A replacement with the same text
  // remains a draft until a newly authorized Discard succeeds.
  await page.locator('#settings-nav-patron').press('Enter');
  const gate = Promise.withResolvers();
  await nextRoster(t, 'ok', gate.promise);
  try {
    await Promise.all([page.waitForRequest(t.origin + users), page.locator('#settings-nav-staff').press('Enter')]);
    await editor.name.fill('Discard this edit');
    await editor.name.fill(before.displayName);
    assert.ok(await page.locator('#settings-discard').isHidden());
    await editor.name.fill('Discard this edit');
  } finally { gate.resolve(); }
  await settled(page);
  assert.equal(await editor.name.inputValue(), 'Discard this edit');
  assert.ok(await page.locator('#settings-discard').isEnabled());
  await read(t, 'discard', 'ok', async () => assert.equal(await editor.name.inputValue(), 'Discard this edit'));
  assert.equal(await editor.name.inputValue(), winner.displayName);
  await editor.name.fill('Explicit save');
  const saved = await save(t, editor, winner.version, 'Explicit save');
  assert.notEqual(saved.version, winner.version);
  const current = await persisted(t, before.id);
  assert.equal(current.displayName, 'Explicit save');
  assert.equal(current.version, saved.version);
  await evidence(t, 4, { initial: before.version, submitted: winner.version, persisted: current.version });
}

async function coordinatedDiscard(t) {
  const { page } = t;
  const [editor] = await open(t);
  await editor.name.fill('Protected draft');
  await page.locator('#settings-nav-patron').press('Enter');
  const note = page.locator('#patron-login-note'), saved = await note.inputValue();
  const version = page.locator('#settings-version'), initial = await version.inputValue();
  await note.fill('Discard only if accepted');
  const retained = async () => {
    assert.equal(await version.inputValue(), initial);
    assert.equal(await note.inputValue(), 'Discard only if accepted');
    assert.equal(await editor.name.inputValue(), 'Protected draft');
  };
  // A distinct staged version makes premature acceptance observable.
  await page.route(t.origin + settings, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, version: 'staged-v2' } });
  }, { times: 1 });
  await read(t, 'discard', 'fail', retained);
  await retained();
  assert.ok(await page.locator('#settings-staff').isHidden());
  assert.ok(await page.locator('#settings-discard').isEnabled());
  assert.ok(await page.locator('#settings-save').isEnabled(), 'The original Patron draft and catalog remain available');
  const status = page.locator('#settings-roster-status[role="status"][aria-live="polite"]');
  const messages = await status.innerText();
  assert.match(messages, /Roster unavailable/i);
  assert.match(messages, /staff drafts.*retained/i);
  assert.match(messages, /settings edits.*retained/i);
  assert.match(messages, /refresh roster.*staff access/i);
  assert.doesNotMatch(await accessibleText(page), /settings (changes discarded|reloaded)/i);
  assert.ok(await page.getByRole('tab', { name: 'Staff access' }).isEnabled());
  assert.ok((await accessibleText(page)).includes(messages), 'Failure is announced outside inactive Staff Access');
  await checkpoint(page, t.directory, t.id + '-failed');
  await read(t, 'discard', 'ok', retained);
  assert.equal(await version.inputValue(), initial);
  assert.equal(await note.inputValue(), saved);
  assert.equal(await editor.name.inputValue(), editor.user.displayName);
  assert.equal(await status.textContent(), '');
  assert.ok(await page.locator('.settings-save-bar').isHidden());
  assert.ok(await focused(page.locator('#settings-refresh')));
  await evidence(t, 0, { initial, failure: messages, retryFocus: 'settings-refresh' });
}

async function focus(t) {
  const { page } = t;
  const [editor] = await open(t);
  const discard = page.locator('#settings-discard'), reload = page.locator('#settings-refresh');
  const cancel = page.locator('#settings-cancel-loading');
  for (const [action, result, target] of [
    ['reload', 'fail', 'settings-refresh'], ['refresh', 'incomplete', 'staff-refresh'],
    ['refresh', 'ok', 'staff-refresh'], ['reload', 'ok', 'settings-refresh']
  ]) {
    await editor.name.fill('Focus during ' + action);
    await read(t, action, result, async () => {
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.ok(await focused(cancel), 'Tab reaches Cancel loading during roster verification');
      const status = page.locator(action === 'refresh' ? '#settings-roster-status' : '#settings-message');
      const progress = await status.innerText();
      assert.match(progress, /loading|checking|refreshing/i);
      assert.ok((await accessibleText(page)).includes(progress), 'Progress remains accessible during verification');
    });
    assert.equal(await discard.isHidden(), result === 'ok');
    assert.ok(await focused(page.locator('#' + target)), action + ' ' + result + ' should focus ' + target);
  }
  await editor.name.fill('Account about to disappear');
  await read(t, 'refresh', rows => rows.filter(user => user.id !== editor.user.id));
  assert.equal(await editor.row.count(), 0);
  assert.ok(await focused(page.locator('#staff-refresh')), 'Removed account returns focus to Refresh roster');
  await page.locator('#settings-nav-patron').press('Enter');
  const note = page.locator('#patron-login-note');
  await note.fill('Temporary edit');
  for (const [path, status, json, reason] of [
    [settings, 503, { message: 'Configuration unavailable' }, /Configuration unavailable/],
    [organizations, 200, { data: [] }, /organization list is incomplete/i]
  ]) {
    await page.route(t.origin + path, route => route.request().method() === 'GET'
      ? route.fulfill({ status, json }) : route.fallback(), { times: 1 });
    await confirm(page);
    await page.locator('#settings-message').filter({ hasText: reason }).waitFor();
    assert.equal(await note.inputValue(), 'Temporary edit');
    assert.ok(await focused(discard));
    assert.ok(await discard.isEnabled());
  }
  await Promise.all([page.waitForResponse(t.origin + users), page.locator('#settings-nav-staff').press('Enter')]);
  await settled(page);
  await read(t, 'discard', 'fail', async () => assert.ok(await discard.isVisible()));
  assert.equal(await note.inputValue(), 'Temporary edit');
  assert.ok(await focused(discard), 'The still-needed footer retains the failed Discard action');
  await read(t, 'discard', 'ok');
  assert.ok(await page.locator('.settings-save-bar').isHidden());
  assert.ok(await focused(reload), 'Successful Discard returns lost footer focus to Reload');
  assert.ok(await reload.isEnabled());
  await visibleEvidence(reload);
  await evidence(t, 0, { focus: 'settings-refresh' });
}

async function independentFeedback(t, validationFirst) {
  const { page } = t;
  const [invalid, rejected] = await open(t, 2);
  const status = page.locator('#staff-access-status[role="status"][aria-live="polite"]');
  const correctionId = async control => {
    const descriptions = await control.evaluate(field => field.ariaDescribedByElements.map(el => ({ id: el.id, text: el.textContent })));
    assert.match(descriptions[0].text, /Used for sign-in and notifications/);
    assert.match(descriptions[1].text, /Email address is required/);
    return descriptions[1].id;
  };
  const validate = async () => {
    await invalid.email.fill('');
    await invalid.save.press('Enter');
    assert.ok(await focused(invalid.email));
    await correctionId(invalid.email);
  };
  const reject = async () => {
    await rejected.email.fill(claimant);
    await save(t, rejected, rejected.user.version, rejected.user.displayName, 409, claimant);
    assert.ok(await focused(rejected.save));
  };
  for (const act of validationFirst ? [validate, reject] : [reject, validate]) await act();
  const correction = status.locator('div').filter({ hasText: /Email address is required/ });
  const rejection = status.locator('div').filter({ hasText: /already exists/ });
  assert.ok((await rejection.innerText()).includes(rejected.user.userPrincipalName));
  assert.ok((await correction.innerText()).includes(invalid.user.userPrincipalName),
    'Single correction identifies its editor alongside an independent rejection');
  await page.locator('#staff-add-toggle').press('Enter');
  await page.locator('#staff-add-submit').press('Enter');
  assert.equal(await correction.count(), 2);
  assert.match(await correction.last().innerText(), /Add staff/i);
  const ids = [await correctionId(invalid.email), await correctionId(page.locator('#staff-add-email'))];
  assert.equal(new Set(ids).size, 2);
  await page.locator('#staff-add-email').press('Escape');
  assert.equal(await correction.count(), 1);
  await read(t, 'refresh', 'fail', async () => assert.equal(await rejection.count(), 1));
  await invalid.email.fill(invalid.user.userPrincipalName);
  assert.equal(await correction.count(), 0);
  assert.equal(await rejection.count(), 1);
  assert.match(await status.innerText(), /Roster unavailable/);
  await rejected.email.fill(rejected.user.userPrincipalName);
  assert.equal(await rejection.count(), 0);
  assert.match(await status.innerText(), /Roster unavailable/);
  assert.equal((await persisted(t, rejected.user.id)).version, rejected.user.version);
  await evidence(t, 5, { rejectedVersion: rejected.user.version, invalidWrites: 0, distinctDescriptions: ids.length });
}

async function review(t) {
  const { page } = t;
  const [editor] = await open(t, 1);
  await editor.name.fill('Committed name');
  await read(t, 'discard', 'fail');
  assert.ok(await editor.save.isEnabled());
  const rosterStatus = page.locator('#settings-roster-status');
  assert.match(await rosterStatus.innerText(), /staff drafts.*refresh roster/i);
  await nextRoster(t, 'fail');
  const saved = await save(t, editor, editor.user.version, 'Committed name');
  const reload = page.locator('#settings-refresh'), verification = page.locator('#staff-verification-status[role="status"]');
  assert.ok(await focused(reload), 'Keyboard Save returns to Reload when verification locks the editor');
  for (const cause of ['Roster unavailable', 'incomplete']) {
    if (cause === 'incomplete') {
      await nextRoster(t, 'incomplete');
      await Promise.all([page.waitForResponse(t.origin + users), reload.press('Enter')]);
      await page.locator('#settings-refresh:enabled').waitFor();
    }
    assert.ok(await page.locator('#settings-form[inert]').isVisible());
    assert.match(await verification.innerText(), /committed/i);
    assert.ok((await verification.innerText()).includes(cause));
    const exposed = await accessibleText(page);
    assert.ok(exposed.includes(cause));
    assert.match(exposed, /reload settings/i);
    assert.doesNotMatch(exposed, /refresh roster|staff drafts/i);
    assert.match(await rosterStatus.innerText(), /roster.*reload settings/i);
    assert.equal(t.mutations.length, 3, 'Failed verification cannot replay a committed staff save');
  }
  await checkpoint(page, t.directory, t.id + '-locked');
  const retry = Promise.withResolvers();
  await nextRoster(t, 'ok', retry.promise);
  try {
    await Promise.all([page.waitForRequest(t.origin + users), reload.press('Enter')]);
    assert.ok(await reload.isDisabled());
    assert.ok(await page.locator('#staff-refresh').isDisabled());
    assert.match(await verification.innerText(), /checking.*incomplete/i);
    assert.doesNotMatch(await accessibleText(page), /reload (?:before|settings|current)|refresh roster/i);
    assert.equal(t.mutations.length, 3);
  } finally { retry.resolve(); }
  await settled(page);
  assert.equal(await verification.textContent(), '');
  assert.equal(await rosterStatus.textContent(), '');
  assert.equal(await editor.name.inputValue(), 'Committed name');
  assert.equal((await persisted(t, editor.user.id)).version, saved.version);
  await evidence(t, 3, { submitted: editor.user.version, persisted: saved.version, incompleteKeptLocked: true });
}

async function kept(t) {
  const { page } = t;
  const [editor] = await open(t);
  const note = page.locator('#patron-login-note'), saved = await note.inputValue();
  await editor.name.fill('Discard this name');
  await read(t, 'refresh', 'ok', async () => {
    await page.locator('#settings-nav-patron').press('Enter');
    await note.fill('Later edit');
  });
  assert.equal(await note.inputValue(), 'Later edit');
  assert.ok(await focused(note));
  assert.equal(await editor.name.inputValue(), editor.user.displayName);
  assert.ok(await page.locator('#settings-save').isEnabled());
  assert.match(await accessibleText(page), /unsaved changes/i);
  await decideConfirmation(page, () => page.locator('[data-view="queue"]').press('Enter'), dialog => dialog.accept());
  await page.locator('#queue-view').waitFor();
  await Promise.all([page.waitForResponse(t.origin + settings),
    page.locator('#settings-view-tab').press('Enter')]);
  await note.waitFor();
  await settled(page);
  assert.equal(await note.inputValue(), saved);
  assert.doesNotMatch(await accessibleText(page), /newer edits|edits.*retained/i);
  assert.ok(await page.locator('.settings-save-bar').isHidden());
  await evidence(t, 0, { consumedOnDeparture: true });
}

async function destination(t) {
  const { page } = t;
  await open(t);
  const email = 'lifecycle-destination@example.org', targets = [];
  const deactivate = async id => {
    const library = (await api(t, 'GET', organizations)).data.find(row => row.id === id);
    assert.ok(library.isActive);
    await api(t, 'POST', organizations + '/' + id + '/deactivate', { version: library.version });
  };
  const role = page.locator('#staff-add-role'), library = page.locator('#staff-add-organization');
  const submit = page.locator('#staff-add-submit');
  page.on('request', request => {
    if (request.url() === t.origin + users && request.method() === 'POST') targets.push(request.postDataJSON());
  });
  await page.locator('#staff-add-toggle').press('Enter');
  await page.locator('#staff-add-email').fill(email);
  await role.selectOption('admin');
  await library.selectOption('47108');
  await deactivate(47108);
  const version = await page.locator('#settings-version').inputValue();
  await read(t, 'discard', 'fail');
  assert.equal(await page.locator('#settings-version').inputValue(), version);
  assert.equal(await library.inputValue(), '47108');
  assert.equal(await library.locator('option:checked').isDisabled(), false, 'Failed Discard did not accept the staged catalog');
  assert.equal(targets.length, 0);
  const blocked = async count => {
    assert.equal(await role.inputValue(), 'admin');
    await submit.press('Enter');
    assert.ok(await focused(library));
    assert.ok(await page.getByRole('combobox', { name: 'Library', exact: true, description: /select.*library/i }).isVisible());
    assert.equal(targets.length, count);
  };
  const create = async status => {
    const [response] = await Promise.all([page.waitForResponse(r => r.url() === t.origin + users &&
      r.request().method() === 'POST'), submit.press('Enter')]);
    assert.equal(response.status(), status);
    await settled(page);
    return response.json();
  };
  assert.equal((await create(409)).code, 'organization_inactive');
  await role.selectOption('staff');
  await role.selectOption('admin');
  await blocked(1);
  await checkpoint(page, t.directory, t.id + '-blocked');
  await library.selectOption('47107');
  await deactivate(47107);
  assert.equal((await create(409)).code, 'organization_inactive');
  await blocked(2);
  await library.selectOption('2');
  const { user } = await create(201);
  assert.deepEqual(targets, [47108, 47107, 2].map(organizationId => ({ email, role: 'admin', organizationId })));
  const matches = (await api(t, 'GET', users)).users.filter(row => row.userPrincipalName === email);
  assert.deepEqual(matches.map(row => [row.id, row.role, row.organizationId]), [[user.id, 'admin', 2]]);
  assert.equal(await role.inputValue(), 'staff');
  assert.equal(await page.locator('#staff-add-email').inputValue(), '');
  await evidence(t, 5, { targets, persisted: user.id });
}

async function returnedAccount(t) {
  const [retained, peer] = await open(t, 2);
  await retained.name.fill('Retained edit');
  await peer.name.fill('Peer one');
  // Cancel the Discard before saving. Only Save verification omits the
  // peer draft. The next real roster establishes return at the SQL version.
  const version = await t.page.locator('#settings-version').inputValue();
  await read(t, 'discard', 'cancel');
  assert.ok(await focused(t.page.locator('#settings-discard')));
  assert.equal(await retained.name.inputValue(), 'Retained edit');
  assert.equal(await peer.name.inputValue(), 'Peer one');
  assert.ok(await peer.save.isEnabled());
  assert.equal(t.mutations.length, 4);
  await nextRoster(t, rows => rows.filter(row => row.id !== retained.user.id));
  const first = await save(t, peer, peer.user.version, 'Peer one');
  assert.equal(await t.page.locator('#settings-version').inputValue(), version);
  assert.doesNotMatch(await t.page.locator('#settings-save-detail').innerText(), /organization list is unavailable/i);
  assert.equal(await t.page.locator('#settings-roster-status').textContent(), '');
  assert.equal(await retained.name.inputValue(), 'Retained edit');
  assert.ok(await retained.save.isDisabled());
  assert.match(await retained.row.innerText(), /no longer.*roster.*retained/i);
  await checkConflictGuidance(t.page, retained, /unavailable|no longer/i);
  await peer.name.fill('Peer two');
  await save(t, peer, first.version, 'Peer two');
  assert.equal(await retained.name.inputValue(), 'Retained edit');
  assert.ok(await retained.save.isEnabled());
  assert.doesNotMatch(await retained.row.innerText(), /no longer.*roster/i);
  const saved = await save(t, retained, retained.user.version, 'Retained edit');
  const current = await persisted(t, retained.user.id);
  assert.equal(current.displayName, 'Retained edit');
  assert.equal(current.version, saved.version);
  await evidence(t, 7, { syntheticAbsence: true, submitted: [peer.user.version, first.version, retained.user.version],
    persisted: current.version });
}

async function checkConflictGuidance(page, editor, reason) {
  assert.ok(await editor.save.isDisabled());
  assert.ok(await editor.row.getByRole('button', { name: 'Cancel', exact: true }).isEnabled());
  await page.locator('#settings-nav-patron').press('Enter');
  const detail = await page.locator('#settings-save-detail').innerText();
  assert.match(detail, reason);
  assert.match(detail, /cancel/i);
  assert.doesNotMatch(detail, /\bsave\b/i);
  assert.ok((await accessibleText(page)).includes(detail));
  await page.locator('#settings-nav-staff').press('Enter');
}

async function conflict(t) {
  const { page } = t;
  const [editor] = await open(t, 1);
  const { user, row, name } = editor;
  const winner = await rename(t, user, 'Concurrent change');
  await name.fill('My draft');
  await read(t, 'reload', 'fail');
  assert.equal(await name.inputValue(), 'My draft');
  assert.ok(await editor.save.isEnabled());
  const gate = Promise.withResolvers();
  await nextRoster(t, 'incomplete', gate.promise);
  const switchCategory = async () => {
    try {
      await page.waitForRequest(t.origin + users);
      await page.locator('#settings-nav-patron').press('Enter');
    } finally { gate.resolve(); }
  };
  await Promise.all([switchCategory(), save(t, editor, user.version, 'My draft', 409)]);
  assert.ok(await page.locator('#settings-staff').isHidden());
  const guidance = await page.locator('#settings-roster-status[role="status"]').innerText();
  assert.match(guidance, /roster.*staff drafts.*refresh roster.*staff access/i);
  assert.ok((await accessibleText(page)).includes(guidance));
  await checkpoint(page, t.directory, t.id + '-patron');
  await page.getByRole('tab', { name: 'Staff access' }).press('Enter');
  assert.ok(await page.getByRole('button', { name: 'Refresh roster' }).isEnabled());
  assert.match(await page.locator('#staff-access-status').innerText(), /incomplete.*failed.*409/is);
  assert.equal(await name.inputValue(), 'My draft');
  assert.ok(await editor.save.isEnabled());
  await save(t, editor, user.version, 'My draft', 409);
  assert.equal(await page.locator('#settings-roster-status').textContent(), '');
  await checkConflictGuidance(page, editor, /changed|conflict/i);
  await name.fill(user.displayName);
  const deactivate = row.getByRole('button', { name: 'Deactivate', exact: true });
  assert.ok(await deactivate.isDisabled());
  assert.ok(await editor.save.isDisabled());
  await row.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
  assert.equal(await name.inputValue(), winner.displayName);
  assert.ok(await deactivate.isEnabled());
  assert.equal((await persisted(t, user.id)).version, winner.version);
  await name.fill('Reviewed edit');
  const saved = await save(t, editor, winner.version, 'Reviewed edit');
  assert.equal((await persisted(t, user.id)).version, saved.version);
  await evidence(t, 6, { submitted: [user.version, user.version, winner.version], current: saved.version, guidance });
}

async function removed(t) {
  const { page } = t;
  const [editor] = await open(t, 1);
  const { user, row } = editor;
  const decision = page.locator('#confirmation-dialog[open]');
  const decideDuringRead = async result => {
    await page.locator('#settings-nav-patron').press('Enter');
    const automatic = Promise.withResolvers();
    await nextRoster(t, result, automatic.promise);
    try {
      await Promise.all([page.waitForRequest(t.origin + users), page.locator('#settings-nav-staff').press('Enter')]);
      await row.getByRole('button', { name: 'Deactivate', exact: true }).press('Enter');
      await decision.waitFor();
    } finally { automatic.resolve(); }
    await settled(page);
  };
  // An unchanged automatic read preserves the actual decision. A subsequent
  // SQL edit still wins because approval sends the originally shown version.
  await decideDuringRead('ok');
  const winner = await rename(t, user, 'Still active');
  assert.ok(await decision.isVisible());
  const gate = Promise.withResolvers();
  await nextRoster(t, rows => rows.filter(account => account.id !== user.id), gate.promise);
  let response;
  try {
    [response] = await Promise.all([page.waitForResponse(t.origin + users + '/' + user.id),
      page.waitForRequest(t.origin + users),
      decision.locator('.form-actions button').last().press('Enter')]);
    await page.locator('#settings-nav-patron').press('Enter');
  } finally { gate.resolve(); }
  assert.equal(response.request().method(), 'DELETE');
  assert.deepEqual(response.request().postDataJSON(), { version: user.version });
  assert.equal(response.status(), 409);
  await settled(page);
  assert.equal(await row.count(), 0);
  assert.ok(await page.locator('#settings-staff').isHidden());
  const outcome = await page.locator('#settings-message[role="status"]').innerText();
  assert.ok(outcome.includes(user.userPrincipalName));
  assert.match(outcome, /deactivation failed.*409.*no longer.*roster/i);
  assert.ok((await accessibleText(page)).includes(outcome));
  assert.ok(await focused(page.locator('#settings-nav-patron')) || await focused(page.locator('#settings-patron')));
  const current = await persisted(t, user.id);
  assert.ok(current.active);
  assert.equal(current.version, winner.version);
  await page.locator('#settings-nav-staff').press('Enter');
  await settled(page);
  await row.locator('.settings-staff-summary').press('Enter');
  const status = page.locator('#staff-access-status');
  await decideDuringRead(rows => rows.map(item => item.id === user.id ? { ...item, version: 'changed' } : item));
  await decision.waitFor({ state: 'hidden' });
  assert.match(await status.innerText(), /changed/i);
  await decideDuringRead(rows => rows.filter(item => item.id !== user.id));
  await decision.waitFor({ state: 'hidden' });
  assert.match(await status.innerText(), /no longer.*roster/i);
  assert.equal(await row.count(), 0);
  await Promise.all([page.waitForResponse(t.origin + users), page.locator('#staff-refresh').press('Enter')]);
  await settled(page);
  assert.ok(await row.isVisible());
  assert.doesNotMatch(await accessibleText(page), /no longer.*roster/i);
  assert.equal((await persisted(t, user.id)).version, winner.version);
  await evidence(t, 4, { syntheticAbsence: true, submitted: user.version, current: current.version, outcome, obsoleteDecisionRetired: true });
}

async function explore(t, sequence) {
  const { page } = t;
  const [editor] = await open(t);
  const { action, result, category, moveFocus } = sequence;
  const expected = expectedRead(sequence);
  const target = page.locator('#settings-nav-' + category);
  const projected = rows => rows.map(row => row.id === editor.user.id
    ? { ...row, displayName: 'Projected name', version: 'projected-v2' } : row);
  await editor.name.fill('Original edit');
  assert.ok(await page.locator('.settings-save-bar').isVisible());
  await read(t, action, result === 'ok' ? projected : result, async () => {
    assert.equal(await editor.name.inputValue(), 'Original edit');
    // Dispatch directly as well as checking the keyboard lock. Stale events
    // must not start another read, discard the draft or open a confirmation.
    for (const button of [page.locator('#settings-refresh'), page.locator('#staff-refresh'), page.locator('#settings-discard'),
      editor.row.locator('.settings-staff-actions .secondary-button'), editor.row.locator('.settings-staff-actions .primary-button'),
      editor.row.locator('.settings-staff-footer .danger-button')]) {
      await button.dispatchEvent('click');
    }
    assert.equal(await page.locator('#confirmation-dialog[open]').count(), 0);
    assert.equal(await editor.name.inputValue(), 'Original edit');
    if (moveFocus) await target.focus();
    assert.equal(t.mutations.length, 0);
  });
  assert.equal(await target.getAttribute('aria-selected'), 'true');
  if (moveFocus) assert.ok(await focused(target), 'User focus survives delayed completion');
  assert.equal(await editor.name.inputValue(), expected.accepted ? 'Projected name' : 'Original edit');
  assert.equal(await page.locator('.settings-save-bar').isVisible(), expected.dirty);
  const status = await accessibleText(page);
  if (result === 'fail') assert.match(status, /Roster unavailable/);
  if (result === 'incomplete') assert.match(status, /incomplete/i);
  if (!expected.accepted) {
    assert.doesNotMatch(status, /settings changes discarded/i);
    assert.ok(await editor.save.isEnabled());
    await editor.name.fill('Deliberate replacement');
    assert.equal(await editor.name.inputValue(), 'Deliberate replacement');
  }
  assert.equal((await persisted(t, editor.user.id)).version, editor.user.version);
  await evidence(t, 0, { seed, sequence, expected, syntheticRoster: true });
}

const scenarios = [
  ...require('../helpers/settings-reentry.cjs'),
  { id: 'lifecycle-reversion', writes: true, requirements: ['#588: replacement during an automatic read survives until fresh Discard accepts the SQL version'], run: reversion },
  { id: 'lifecycle-partial', writes: false, requirements: ['#588: no partial Discard, inactive Staff Access, accessible guidance and explicit recovery'], run: coordinatedDiscard },
  { id: 'lifecycle-focus', writes: false, requirements: ['#587/#588: keyboard focus and accessible progress through successful and failed reads'], run: focus },
  ...['validation', 'rejection'].map(first => ({ id: 'lifecycle-' + first + '-first', writes: true,
    requirements: ['#588 B1/B2: distinguish simultaneous owners with identical names, Add, real rejection and failed roster'],
    run: t => independentFeedback(t, first === 'validation') })),
  { id: 'lifecycle-review', writes: true, requirements: ['#588 B3: failed and incomplete roster verification stays accessible and locked without replay'], run: review },
  { id: 'lifecycle-reconciliation', writes: true, requirements: ['#588: failed replacement verification and explicit recovery after a real conflict'], run: conflict },
  { id: 'lifecycle-removed', writes: true, requirements: ['#588: unchanged, changed and missing decision targets, rejected deactivation and authoritative return'], run: removed },
  { id: 'lifecycle-return', writes: true, requirements: ['#588 B4: retained absent account returns at its original version before explicit Save'], run: returnedAccount },
  { id: 'lifecycle-kept', writes: false, requirements: ['#588: roster refresh allows Patron edits and departure still requires consent'], run: kept },
  { id: 'lifecycle-destination', writes: true, requirements: ['#588: inactive and rejected destinations require explicit Library selection before creation'], run: destination },
  ...browserCases(seed).map((sequence, i) => ({ id: 'lifecycle-explore-' + (i + 1), writes: false,
    requirements: ['#588: delayed roster, independent focus, footer and draft ownership, seed ' + seed + ' ' + JSON.stringify(sequence)],
    run: t => explore(t, sequence) }))
];
module.exports = { id: 'settings-lifecycle', mutations: true, scenarios,
  requires: ['wslc-review-0.4.0', 'local-authentication', 'sql-server-2022', 'review-library-2', 'deterministic-providers'],
  human: [['lifecycle-human', '#398: actual screen-reader and visual review']],
  uncovered: [['lifecycle-context', '#588: actor replacement, uncertain mutation and additional ordering combinations',
    'Retained deterministic and native browser fixtures cover these outside this single-reviewer suite.']] };
