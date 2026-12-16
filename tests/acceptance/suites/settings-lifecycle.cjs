'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { decideConfirmation } = require('../../browser/confirmation.cjs');
const { checkpoint, visibleEvidence } = require('../helpers/accessibility.cjs');
const { api } = require('../helpers/settings-api.cjs');
const { browserCases, expectedRead, footerCases } = require('../helpers/settings-lifecycle-model.cjs');

const users = '/api/asap/staff/users';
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
    if (result === 'superseded') return;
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
  await nextRoster(t, result, gate.promise);
  try {
    const [request] = await Promise.all([page.waitForRequest(t.origin + users), confirm(page, action)]);
    assert.ok(await page.locator('#staff-refresh').isDisabled());
    await pending(request);
  } finally {
    gate.resolve();
  }
  await settled(page);
}

async function reversion(t) {
  const [editor] = await open(t, 1);
  const before = editor.user;
  await editor.name.fill('Discard this edit');
  const winner = await rename(t, before, 'Concurrent saved name');
  assert.notEqual(winner.version, before.version);
  await read(t, 'discard', 'ok', async () => {
    await editor.name.fill(before.displayName);
    assert.ok(await t.page.locator('#settings-discard').isHidden());
  });
  const accepted = await editor.name.inputValue();
  await editor.name.fill('Explicit save');
  const saved = await save(t, editor, winner.version, 'Explicit save');
  assert.equal(accepted, winner.displayName);
  assert.notEqual(saved.version, winner.version);
  const current = await persisted(t, before.id);
  assert.equal(current.displayName, 'Explicit save');
  assert.equal(current.version, saved.version);
  await evidence(t, 4, { initial: before.version, submitted: winner.version, persisted: current.version });
}

async function partial(t) {
  const { page } = t;
  const [editor] = await open(t);
  await editor.name.fill('Protected draft');
  await page.locator('#settings-nav-patron').press('Enter');
  const note = page.locator('#patron-login-note'), saved = await note.inputValue();
  await note.fill('Discard only if accepted');
  await read(t, 'discard', 'fail', async () => {
    assert.equal(await note.inputValue(), saved);
    assert.equal(await editor.name.inputValue(), 'Protected draft');
  });
  assert.ok(await page.locator('#settings-staff').isHidden());
  assert.ok(await page.locator('#settings-discard').isVisible());
  assert.ok(await page.locator('#settings-save').isDisabled());
  assert.equal(await editor.name.inputValue(), 'Protected draft');
  const status = page.locator('#settings-view [role="status"][aria-live="polite"]:visible');
  const messages = (await status.allInnerTexts()).find(text => /staff|roster/i.test(text));
  assert.ok(messages, 'Partial discard is announced outside inactive Staff Access');
  assert.match(messages, /discarded|reloaded|applied/i, 'Configuration acceptance is explicit');
  assert.match(messages, /kept|retained|preserved|remain|not discarded/i, 'Staff draft retention is explicit');
  assert.match(messages, /refresh roster.*staff access/i);
  assert.ok(await page.getByRole('tab', { name: 'Staff access' }).isEnabled());
  assert.ok((await accessibleText(page)).includes(messages), 'Partial discard reaches the native Chromium accessibility tree');
  await checkpoint(page, t.directory, t.id + '-failed');
  await read(t, 'discard', 'ok', async () => assert.equal(await editor.name.inputValue(), 'Protected draft'));
  assert.equal(await editor.name.inputValue(), editor.user.displayName);
  assert.ok(await page.locator('.settings-save-bar').isHidden());
  assert.ok(await focused(page.locator('#settings-refresh')));
  // Consume one approval while the other is waiting for configuration.
  await page.locator('#settings-nav-staff').press('Enter');
  await settled(page);
  const settings = t.origin + '/api/asap/staff/settings?orgId=system';
  const roster = Promise.withResolvers(), configuration = Promise.withResolvers();
  await nextRoster(t, 'ok', roster.promise);
  // Keep interception registered until this scenario's page closes. With two
  // one-shot routes, finishing the first can release the other held GET.
  await page.route(settings, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    await configuration.promise;
    return route.fulfill({ response });
  });
  await editor.name.fill('Repeated edit');
  try {
    await Promise.all([page.waitForRequest(t.origin + users), confirm(page, 'refresh')]);
    await Promise.all([page.waitForRequest(settings), confirm(page, 'reload')]);
    roster.resolve();
    await page.locator('#staff-refresh:enabled').waitFor();
    assert.ok(await page.locator('#settings-refresh').isDisabled(), 'Configuration is still pending');
    assert.equal(await editor.name.inputValue(), editor.user.displayName);
    assert.ok(await editor.save.isDisabled());
    assert.ok(await page.locator('#settings-discard').isHidden());
    await editor.name.fill('Repeated edit');
  } finally { roster.resolve(); configuration.resolve(); }
  await settled(page);
  assert.match(await page.locator('#settings-message').innerText(), /edits changed during reload/i);
  assert.equal(await editor.name.inputValue(), 'Repeated edit');
  assert.ok(await editor.save.isEnabled());
  assert.ok(await page.locator('#settings-discard').isVisible());
  await evidence(t, 0, { partialInAccessibilityTree: true, retryFocus: 'settings-refresh', replacementRetained: true });
}

async function focus(t) {
  const { page } = t;
  const [editor] = await open(t);
  const cancel = editor.row.getByRole('button', { name: 'Cancel', exact: true });
  const discard = page.locator('#settings-discard'), reload = page.locator('#settings-refresh');
  for (const [action, result, target] of footerCases()) {
    await editor.name.fill('Focus during ' + action);
    await read(t, action, result, async () => {
      await discard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.ok(await focused(discard), 'Tab reaches Discard during roster verification');
    });
    assert.equal(await discard.isHidden(), result === 'ok');
    assert.ok(await focused(page.locator('#' + target)), action + ' ' + result + ' should focus ' + target);
  }
  await editor.name.fill('Return to field');
  await read(t, 'reload', 'ok', () => editor.name.focus());
  assert.ok(await focused(editor.name));
  for (const action of ['reload', 'refresh']) {
    await editor.name.fill('No footer focus');
    await read(t, action, 'ok', async () => {
      await discard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.ok(await focused(discard));
      await page.locator('#settings-save-title').click();
      assert.ok(await focused(page.locator('body')));
    });
    assert.ok(await focused(page.locator('body')), action + ' leaves unowned body focus alone');
  }
  await editor.name.fill('Discard this name');
  await read(t, 'reload', 'ok', () => cancel.focus());
  assert.ok(await cancel.isDisabled());
  assert.ok(await focused(editor.row.locator('.settings-staff-summary')), 'Disabled action returns focus to its account');
  await editor.name.fill('Account about to disappear');
  await read(t, 'refresh', rows => rows.filter(user => user.id !== editor.user.id), () => editor.name.focus());
  assert.equal(await editor.row.count(), 0);
  assert.ok(await focused(page.locator('#staff-refresh')), 'Removed account returns focus to Refresh roster');
  await page.locator('#settings-nav-patron').press('Enter');
  await page.locator('#patron-login-note').fill('Temporary edit');
  // A configuration failure leaves both the draft and the focused action available.
  const settings = t.origin + '/api/asap/staff/settings?orgId=system';
  await page.route(settings, route => route.request().method() === 'GET'
    ? route.fulfill({ status: 503, json: { message: 'Configuration unavailable' } }) : route.fallback(), { times: 1 });
  await confirm(page);
  await page.locator('#settings-message').filter({ hasText: 'Configuration unavailable' }).waitFor();
  assert.equal(await page.locator('#patron-login-note').inputValue(), 'Temporary edit');
  assert.ok(await focused(page.locator('#settings-discard')));
  assert.ok(await page.locator('#settings-discard').isEnabled());
  await Promise.all([page.waitForResponse(t.origin + users), page.locator('#settings-nav-staff').press('Enter')]);
  await settled(page);
  await read(t, 'discard', 'fail', async () => assert.ok(await page.locator('#settings-discard').isHidden()));
  assert.ok(await page.locator('.settings-save-bar').isHidden());
  assert.ok(await focused(reload), 'Failed roster read returns lost footer focus to Reload');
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
  await read(t, 'discard', 'fail', async () => assert.ok(await editor.save.isEnabled()));
  const partial = page.locator('#settings-roster-status');
  assert.match(await partial.innerText(), /staff drafts.*refresh roster/i);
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
    assert.match(await partial.innerText(), /roster.*reload settings/i);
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
  assert.equal(await partial.textContent(), '');
  assert.equal(await editor.name.inputValue(), 'Committed name');
  assert.equal((await persisted(t, editor.user.id)).version, saved.version);
  await evidence(t, 3, { submitted: editor.user.version, persisted: saved.version, incompleteKeptLocked: true });
}

async function kept(t) {
  const { page } = t;
  const [editor] = await open(t);
  const note = page.locator('#patron-login-note'), saved = await note.inputValue();
  await editor.name.fill('Discard this name');
  await read(t, 'discard', 'ok', async () => {
    await page.locator('#settings-nav-patron').press('Enter');
    await note.fill('Later edit');
  });
  assert.equal(await note.inputValue(), 'Later edit');
  assert.match(await accessibleText(page), /newer edits.*kept/i);
  await decideConfirmation(page, () => page.locator('[data-view="queue"]').press('Enter'), dialog => dialog.accept());
  await page.locator('#queue-view').waitFor();
  await Promise.all([page.waitForResponse(t.origin + '/api/asap/staff/settings?orgId=system'),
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
  const organizations = '/api/asap/staff/organizations';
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
  await read(t, 'discard', 'fail', async () => {});
  const blocked = async count => {
    assert.equal(await role.inputValue(), 'admin');
    await submit.press('Enter');
    assert.ok(await focused(library));
    assert.ok(await page.getByRole('combobox', { name: 'Library', exact: true, description: /select.*library/i }).isVisible());
    assert.equal(targets.length, count);
  };
  await role.selectOption('staff');
  await role.selectOption('admin');
  await blocked(0);
  await checkpoint(page, t.directory, t.id + '-blocked');
  await library.selectOption('47107');
  await deactivate(47107);
  const create = async status => {
    const [response] = await Promise.all([page.waitForResponse(r => r.url() === t.origin + users &&
      r.request().method() === 'POST'), submit.press('Enter')]);
    assert.equal(response.status(), status);
    await settled(page);
    return response.json();
  };
  assert.equal((await create(409)).code, 'organization_inactive');
  await blocked(1);
  await library.selectOption('2');
  const { user } = await create(201);
  assert.deepEqual(targets, [47107, 2].map(organizationId => ({ email, role: 'admin', organizationId })));
  const matches = (await api(t, 'GET', users)).users.filter(row => row.userPrincipalName === email);
  assert.deepEqual(matches.map(row => [row.id, row.role, row.organizationId]), [[user.id, 'admin', 2]]);
  assert.equal(await role.inputValue(), 'staff');
  assert.equal(await page.locator('#staff-add-email').inputValue(), '');
  await evidence(t, 4, { targets, persisted: user.id });
}

async function returnedAccount(t) {
  const [retained, peer] = await open(t, 2);
  await retained.name.fill('Retained edit');
  await peer.name.fill('Peer one');
  // Save supersedes the Discard GET. Only the Save verification omits the
  // peer draft. The next real roster establishes return at the SQL version.
  const version = await t.page.locator('#settings-version').inputValue();
  let first;
  await read(t, 'discard', 'superseded', async request => {
    await nextRoster(t, rows => rows.filter(row => row.id !== retained.user.id));
    [first] = await Promise.all([save(t, peer, peer.user.version, 'Peer one'),
      t.page.waitForEvent('requestfailed', failed => failed === request)]);
    assert.equal(request.failure().errorText, 'net::ERR_ABORTED');
  });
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
  await read(t, 'reload', 'superseded', async request => {
    const gate = Promise.withResolvers();
    await nextRoster(t, 'incomplete', gate.promise);
    const switchCategory = async () => {
      try {
        await Promise.all([page.waitForRequest(t.origin + users), page.waitForEvent('requestfailed', r => r === request)]);
        await page.locator('#settings-nav-patron').press('Enter');
      } finally { gate.resolve(); }
    };
    await Promise.all([switchCategory(), save(t, editor, user.version, 'My draft', 409)]);
  });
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
  const winner = await rename(t, user, 'Still active');
  const gate = Promise.withResolvers();
  await nextRoster(t, rows => rows.filter(account => account.id !== user.id), gate.promise);
  let response;
  try {
    [response] = await Promise.all([page.waitForResponse(t.origin + users + '/' + user.id),
      page.waitForRequest(t.origin + users),
      decideConfirmation(page, () => row.getByRole('button', { name: 'Deactivate', exact: true }).press('Enter'),
        dialog => dialog.accept())]);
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
  await page.locator('#settings-nav-patron').press('Enter');
  const automatic = Promise.withResolvers();
  await nextRoster(t, rows => rows.map(item => item.id === user.id ? { ...item, version: 'changed' } : item), automatic.promise);
  try {
    await Promise.all([page.waitForRequest(t.origin + users), page.locator('#settings-nav-staff').press('Enter')]);
    await row.getByRole('button', { name: 'Deactivate', exact: true }).press('Enter');
    await page.locator('#confirmation-dialog[open]').waitFor();
  } finally { automatic.resolve(); }
  await page.locator('#confirmation-dialog').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#staff-access-status').innerText(), /changed/i);
  await evidence(t, 4, { syntheticAbsence: true, submitted: user.version, current: current.version, outcome, obsoleteDecisionRetired: true });
}

async function explore(t, sequence) {
  const { page } = t;
  const [editor] = await open(t);
  const { action, edit, result, category, moveFocus } = sequence;
  const expected = expectedRead(sequence);
  const target = page.locator('#settings-nav-' + category);
  if (action === 'reload') {
    await editor.name.fill('Identical replacement');
    await read(t, action, 'ok', async () => {
      await editor.row.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
      await editor.name.fill('Identical replacement');
    });
    assert.equal(await editor.name.inputValue(), 'Identical replacement');
    assert.ok(await editor.save.isEnabled());
    assert.ok(await page.locator('#settings-discard').isVisible());
  }
  const projected = rows => rows.map(row => row.id === editor.user.id
    ? { ...row, displayName: 'Projected name', version: 'projected-v2' } : row);
  await editor.name.fill('Original edit');
  assert.ok(await page.locator('.settings-save-bar').isVisible());
  await read(t, action, result === 'ok' ? projected : result, async () => {
    assert.equal(await editor.name.inputValue(), 'Original edit');
    if (edit === 'revert') await editor.name.fill(editor.user.displayName);
    if (edit === 'new') await editor.name.fill('Newer edit');
    if (moveFocus) await target.focus();
    assert.equal(t.mutations.length, 0);
  });
  assert.equal(await target.getAttribute('aria-selected'), 'true');
  if (moveFocus) assert.ok(await focused(target), 'User focus survives delayed completion');
  assert.equal(await editor.name.inputValue(), expected.accepted ? 'Projected name' : edit === 'new' ? 'Newer edit' : 'Original edit');
  assert.equal(await page.locator('.settings-save-bar').isVisible(), expected.dirty);
  const status = await page.locator('#staff-access-status').innerText();
  if (result === 'fail') assert.match(status, /Roster unavailable/);
  if (result === 'incomplete') assert.match(status, /incomplete/i);
  if (edit === 'new') assert.match(status, /changed|retained|not applied/i);
  if (expected.partial) assert.doesNotMatch(await page.locator('#settings-message').innerText(), /^Settings changes discarded\.$/);
  assert.equal((await persisted(t, editor.user.id)).version, editor.user.version);
  await evidence(t, 0, { seed, sequence, expected, syntheticRoster: true });
}

const scenarios = [
  ...require('../helpers/settings-reentry.cjs'),
  { id: 'lifecycle-reversion', writes: true, requirements: ['#588: full reversion during Discard accepts the concurrent account version for explicit Save'], run: reversion },
  { id: 'lifecycle-partial', writes: false, requirements: ['#588: partial Discard, inactive Staff Access, accessible guidance and explicit recovery'], run: partial },
  { id: 'lifecycle-focus', writes: false, requirements: ['#587/#588: keyboard focus after failed roster verification hides the footer'], run: focus },
  ...['validation', 'rejection'].map(first => ({ id: 'lifecycle-' + first + '-first', writes: true,
    requirements: ['#588 B1/B2: distinguish simultaneous owners with identical names, Add, real rejection and failed roster'],
    run: t => independentFeedback(t, first === 'validation') })),
  { id: 'lifecycle-review', writes: true, requirements: ['#588 B3: failed and incomplete roster verification stays accessible and locked without replay'], run: review },
  { id: 'lifecycle-reconciliation', writes: true, requirements: ['#588: failed replacement verification and explicit recovery after a real conflict'], run: conflict },
  { id: 'lifecycle-removed', writes: true, requirements: ['#588: rejected deactivation outlives the absent editor'], run: removed },
  { id: 'lifecycle-return', writes: true, requirements: ['#588 B4: retained absent account returns at its original version before explicit Save'], run: returnedAccount },
  { id: 'lifecycle-kept', writes: false, requirements: ['#588: confirmed departure consumes the newer Patron draft and its notice'], run: kept },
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
