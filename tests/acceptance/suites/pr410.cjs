'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Blocked } = require('../helpers/reporting.cjs');
const { requireFixture, must } = require('../helpers/environment.cjs');
const { checkpoint, confirmationKeyboard, nativeZoom, zoomEvidence } = require('../helpers/accessibility.cjs');
const { detail, json, openFixture, actionButton, choose, confirm, inlineConfirmation, unchanged, submit } = require('../helpers/assertions.cjs');

const titlePath = f => '/api/asap/staff/title-requests/' + f.id + '/action';
const confirmation = page => page.locator('#confirmation-dialog[open]');
const reviewSubmit = review => review.locator('button[type=submit]');
async function reviewCheckpoint(t, review, name = t.id + '-review') {
  await review.scrollIntoViewIfNeeded();
  await checkpoint(t.page, t.directory, name, { visible: [review.locator('h3, p, label, button')] });
}
async function outcomeCheckpoint(t, name = t.id + '-complete') {
  const title = t.page.locator('#request-dialog-title');
  await title.scrollIntoViewIfNeeded();
  await checkpoint(t.page, t.directory, name, { visible: [title, t.page.locator('#request-dialog .status-badge')] });
}
async function profileCheckpoint(t, form, preference, name) {
  const title = t.page.locator('#profile-title');
  const save = form.getByRole('button', { name: 'Save profile', exact: true });
  const groups = form.locator('fieldset');
  assert.equal(await title.innerText(), 'Profile');
  assert.equal(await groups.count(), 4);
  assert.deepEqual(await groups.locator('legend').allTextContents(), [
    'Email notifications', 'Weekly action summary', 'Reminder defaults', 'Display preferences'
  ]);
  assert.equal(await groups.locator('input').count(), 7);
  const [email, ...remaining] = await groups.all();
  const evidence = group => [group, group.locator('legend'), group.locator('label'), group.locator('input')];

  // Profile spans two viewports. Keep the original capture name on the purchase reminder.
  await title.evaluate(node => node.scrollIntoView({ behavior: 'instant', block: 'center' }));
  await checkpoint(t.page, t.directory, name + '-top', {
    visible: [title, ...evidence(email), email.locator('#notification-explanation')]
  });
  await save.evaluate(node => node.scrollIntoView({ behavior: 'instant', block: 'center' }));
  await checkpoint(t.page, t.directory, name, { visible: [...remaining.flatMap(evidence), preference, save] });
  assert.equal(t.mutations.length, 0);
}
async function fresh(t, key, expected) {
  const environment = await t.verify();
  const fixture = requireFixture(environment.evidence, key, expected);
  return fixture;
}
async function requestDraft(t, key = 'draft') {
  const f = await fresh(t, key);
  await openFixture(t.page, t.origin, f);
  const before = await detail(t.context, t.origin, f);
  const notes = t.page.locator('#request-dialog').getByLabel('Notes', { exact: true });
  await notes.fill('Synthetic acceptance unsaved draft');
  await t.page.locator('.request-save-state').filter({ hasText: 'Unsaved changes' }).waitFor();
  return { f, before, notes };
}
async function discard(t, trigger, approve) {
  await trigger();
  await confirmation(t.page).waitFor();
  await confirm(t.page, approve ? 'Discard changes' : 'Keep editing');
}
async function waitStatus(t, f, expected) {
  const deadline = Date.now() + 10000;
  let current;
  do {
    current = await detail(t.context, t.origin, f);
    if (current.status === expected) return current;
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  assert.equal(current.status, expected, 'Authoritative final status');
}
async function purchase(t, key, expected, reminder, duplicate = false) {
  const f = await fresh(t, key, { bibid: expected === 'outstanding_purchase' ? null :
    expected === 'pending_hold' ? 941003 : 941004, verified: expected !== 'outstanding_purchase' });
  await openFixture(t.page, t.origin, f);
  const before = await detail(t.context, t.origin, f);
  const createsTask = expected === 'closed';
  const approval = createsTask ? 'Create additional-copy task' : 'Confirm purchase';
  let review = await choose(t.page, 'Purchase', approval);
  assert.equal(await confirmation(t.page).count(), 0);
  assert.equal(await review.locator('p').textContent(), expected === 'outstanding_purchase'
    ? 'Purchase moves this request to Outstanding purchase. A reminder is optional.'
    : createsTask ? 'This request already has a verified BIB ID. Confirming closes this request without placing a hold.'
      : 'This request already has a verified BIB ID. Confirming moves it straight to Pending hold, where ASAP will try to place the hold automatically.');
  const checkbox = review.getByRole('checkbox', { name: createsTask ? 'Email me a purchase reminder' : 'Send purchase reminder', exact: true });
  if (expected !== 'pending_hold') {
    const session = await json(t.context, t.origin, '/api/asap/staff/session');
    assert.equal(await checkbox.isChecked(), createsTask ? session.staff.additionalCopyReminderDefault : session.staff.purchaseReminderDefault);
    await checkbox.setChecked(reminder);
  } else {
    assert.equal(await checkbox.count(), 0);
  }
  await reviewCheckpoint(t, review);
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  await unchanged(t.context, t.origin, f, before);
  assert.equal(t.mutations.length, 0, 'Review/cancel performs no mutation');
  review = await choose(t.page, 'Purchase', approval);
  if (expected !== 'pending_hold') await checkbox.setChecked(reminder);
  await t.page.evaluate(prefix => {
    window.acceptancePurchaseNotices = [];
    const status = document.querySelector('#app-status');
    new MutationObserver(() => {
      const text = status.textContent;
      if (text.startsWith(prefix) && window.acceptancePurchaseNotices.at(-1) !== text) {
        window.acceptancePurchaseNotices.push(text);
      }
    }).observe(status, { childList: true, subtree: true, characterData: true });
  }, createsTask ? 'Additional-copy task created.' : 'Workflow action completed.');
  const outcome = await submit(t.page, reviewSubmit(review), f, 200, duplicate);
  assert.equal(outcome.committed, true);
  assert.equal(outcome.finalStatus, expected);
  await t.page.locator('#request-dialog .status-badge').filter({ hasText:
    expected === 'outstanding_purchase' ? 'Outstanding purchase' : expected === 'pending_hold' ? 'Pending hold' : 'Closed' }).waitFor();
  const current = await waitStatus(t, f, expected);
  assert.notEqual(current.version, before.version);
  assert.equal(await confirmation(t.page).count(), 0, 'No replacement confirmation');
  assert.equal(t.mutations.filter(m => m.path === titlePath(f)).length, 1, 'Exactly one action HTTP request');
  const accepted = t.mutations.find(m => m.path === titlePath(f));
  assert.equal(accepted.action, 'purchase');
  assert.equal(accepted.emailPurchaseReminder, reminder);
  assert.equal(accepted.version, before.version);
  assert.equal(current.activity.filter(e => e.eventType === 'status_changed').length -
    before.activity.filter(e => e.eventType === 'status_changed').length, 1, 'Exactly one committed transition');
  if (createsTask) {
    assert.equal(current.closeReason, 'purchased_no_hold');
    assert.match(outcome.additionalCopyRequestId, /^[1-9]\d*$/);
    assert.equal(current.additionalCopyRequestId, outcome.additionalCopyRequestId);
    const task = await json(t.context, t.origin, '/api/asap/staff/additional-copies/' + outcome.additionalCopyRequestId);
    assert.equal(task.sourceTitleRequest, f.id);
    assert.equal(task.bibid, f.bibid);
    assert.equal(task.status, 'open');
    assert.equal(outcome.notificationStatus, 'not_requested');
    assert.equal(current.activity.filter(e => e.eventType === 'additional_copy_created').length, 1);
  }
  const evidence = (await t.verify()).evidence;
  if (expected === 'outstanding_purchase') {
    const reminderRows = evidence.outbox.filter(o => o.key.startsWith('purchase-reminder:' + f.id + ':'));
    assert.equal(reminderRows.length, reminder ? 1 : 0, 'Reminder choice matches the authoritative outbox');
  }
  assert.equal(await t.page.evaluate(() => window.acceptancePurchaseNotices.length), 1,
    'One normalized success presentation; identical queue-refresh reannouncements share the same presentation');
  await outcomeCheckpoint(t);
}

const scenarios = [
  { id: 'staff-shell', requirements: ['#401: authenticated staff UI and browser guards'], writes: false,
    run: async t => {
      await t.page.goto(t.origin + '/staff/?scope=2');
      await t.page.locator('#workspace').waitFor({ state: 'visible' });
      await t.page.locator('#request-grid .request-title-link:visible, #queue-empty:visible').first().waitFor();
      await checkpoint(t.page, t.directory, t.id, { visible: [t.page.locator('#queue-title'), t.page.locator('#staff-identity')] });
    } },
  { id: 'confirmation-desktop-mobile-zoom', requirements: ['#401: stacked dialog, keyboard, Escape, focus, responsive/native 200%'], writes: false,
    run: async t => {
      const { f, before, notes } = await requestDraft(t);
      const revert = t.page.locator('#request-dialog').getByRole('button', { name: 'Revert changes', exact: true });
      for (const mode of ['desktop', 'mobile', 'zoom']) {
        await t.page.setViewportSize(mode === 'mobile' ? { width: 390, height: 844 } : { width: 1280, height: 900 });
        if (mode === 'zoom') await nativeZoom(t.context, t.page, 2);
        await revert.focus();
        await t.page.keyboard.press('Enter');
        const geometry = await confirmationKeyboard(t.page, 'Revert request changes?', 'Revert changes', 'Keep editing');
        assert.equal(await t.page.locator('#request-dialog[open]').count(), 1, 'Confirmation stacks above details');
        await checkpoint(t.page, t.directory, t.id + '-' + mode);
        if (mode === 'zoom') await zoomEvidence(t.context, t.page, t.directory, t.id + '-' + mode, geometry);
        await t.page.keyboard.press('Escape');
        await confirmation(t.page).waitFor({ state: 'hidden' });
        assert.equal(await revert.evaluate(n => n === document.activeElement), true, 'Focus returns to opener');
        assert.equal(await notes.inputValue(), 'Synthetic acceptance unsaved draft');
        await unchanged(t.context, t.origin, f, before);
      }
      // Revert is an intentional local discard, not a server mutation.
      await revert.click(); await confirm(t.page, 'Revert changes');
      await t.page.locator('.request-save-state').filter({ hasText: 'All changes saved' }).waitFor();
      assert.equal(await notes.inputValue(), before.notes);
      assert.equal(t.mutations.length, 0);
    } },
  { id: 'purchase-reminder-on', requirements: ['#407: no BIB, reminder on, Cancel, one approval and authoritative Outstanding purchase'], writes: true,
    run: t => purchase(t, 'purchase-reminder-on', 'outstanding_purchase', true) },
  { id: 'purchase-reminder-off', requirements: ['#407: no BIB, reminder off and default preference'], writes: true,
    run: t => purchase(t, 'purchase-reminder-off', 'outstanding_purchase', false) },
  { id: 'purchase-verified-autohold', requirements: ['#407: verified BIB, automatic hold enabled, Pending hold'], writes: true,
    run: t => purchase(t, 'purchase-hold', 'pending_hold', false) },
  { id: 'purchase-verified-no-hold', requirements: ['#407/#515: verified BIB, automatic hold disabled, linked additional-copy task and closed source'], writes: true,
    run: t => purchase(t, 'purchase-no-hold', 'closed', false) },
  { id: 'purchase-double-submit', requirements: ['#407: rapid duplicate clicks, one HTTP mutation and committed transition'], writes: true,
    run: t => purchase(t, 'purchase-duplicate', 'outstanding_purchase', false, true) },
  { id: 'reject-template', requirements: ['#401: Reject and close is final approval, template, Cancel, outbox and local delivery'], writes: true,
    run: async t => {
      const f = await fresh(t, 'reject');
      const evidence = (await t.verify()).evidence;
      must(evidence.rejectionTemplates?.length === 1, 'Acceptance rejection template is unavailable.');
      await openFixture(t.page, t.origin, f);
      const before = await detail(t.context, t.origin, f);
      let review = await choose(t.page, 'Reject');
      await review.getByLabel('Rejection template', { exact: true }).selectOption(evidence.rejectionTemplates[0]);
      await review.getByRole('button', { name: 'Cancel', exact: true }).click();
      await unchanged(t.context, t.origin, f, before);
      assert.equal(t.mutations.length, 0);
      review = await choose(t.page, 'Reject');
      await review.getByLabel('Rejection template', { exact: true }).selectOption(evidence.rejectionTemplates[0]);
      await reviewCheckpoint(t, review);
      const outcome = await submit(t.page, review.getByRole('button', { name: 'Reject and close', exact: true }), f, 200);
      assert.equal(outcome.committed, true);
      assert.equal(outcome.notificationStatus, 'queued');
      const current = await waitStatus(t, f, 'closed');
      assert.equal(current.closeReason, 'rejected');
      assert.equal(await confirmation(t.page).count(), 0);
      assert.equal(t.mutations.length, 1);
      const rows = (await t.verify()).evidence.outbox.filter(o => o.key.startsWith('rejection:' + f.id + ':'));
      assert.equal(rows.length, 1);
      assert.ok(['pending', 'sending', 'sent'].includes(rows[0].status));
      assert.ok(rows[0].deliveryMode === null || rows[0].deliveryMode === 'file');
      assert.match(current.activity.map(e => e.message).join(' '), /Acceptance rejection/);
      await t.page.locator('#request-dialog-status').filter({ hasText: /^Closed · Rejected$/ }).waitFor();
      await outcomeCheckpoint(t);
    } },
  { id: 'dirty-editor-navigation', requirements: ['#401: detail close, status/view switch, Cancel retains draft/route, discard intended draft', '#407: dirty editor blocks purchase'], writes: false,
    run: async t => {
      const { f, before, notes } = await requestDraft(t);
      const route = t.page.url();
      await discard(t, () => t.page.locator('#close-request').click(), false);
      assert.equal(t.page.url(), route);
      assert.equal(await notes.inputValue(), 'Synthetic acceptance unsaved draft');
      const purchase = await actionButton(t.page, 'Purchase');
      if (await purchase.isEnabled()) await purchase.click();
      assert.equal(await t.page.locator('.action-choice').count(), 0, 'Dirty editor cannot purchase');
      await discard(t, () => t.page.locator('#status-tabs [data-status=closed]').evaluate(n => n.click()), false);
      assert.equal(t.page.url(), route);
      assert.equal(await notes.inputValue(), 'Synthetic acceptance unsaved draft');
      await discard(t, () => t.page.locator('[data-view=profile]').evaluate(n => n.click()), false);
      assert.equal(await notes.inputValue(), 'Synthetic acceptance unsaved draft');
      await discard(t, () => t.page.locator('#close-request').click(), true);
      await t.page.locator('#request-dialog[open]').waitFor({ state: 'hidden' });
      await openFixture(t.page, t.origin, f);
      assert.equal(await notes.inputValue(), before.notes);
      await unchanged(t.context, t.origin, f, before);
      assert.equal(t.mutations.length, 0);
    } },
  { id: 'stale-draft-consent', requirements: ['#401: event-free late draft edit revokes pending consent'], writes: false,
    run: async t => {
      const { f, before, notes } = await requestDraft(t, 'stale-consent');
      await t.page.locator('#close-request').click();
      await confirmation(t.page).waitFor();
      const old = await confirmation(t.page).getByRole('button', { name: 'Discard changes', exact: true }).elementHandle();
      await notes.evaluate(n => { n.value = 'Late synthetic draft while confirmation is pending'; });
      await old.evaluate(n => n.click());
      await confirmation(t.page).waitFor({ state: 'hidden' });
      assert.equal(await t.page.locator('#request-dialog[open]').count(), 1);
      assert.equal(await notes.inputValue(), 'Late synthetic draft while confirmation is pending');
      await t.page.locator('#close-request').click();
      await confirmation(t.page).waitFor();
      await old.evaluate(n => n.click()); // Detached prior control must not accept the replacement.
      assert.equal(await confirmation(t.page).count(), 1);
      await confirm(t.page, 'Keep editing');
      await unchanged(t.context, t.origin, f, before);
      assert.equal(t.mutations.length, 0);
    } },
  { id: 'revert-preserves-unrelated-draft', requirements: ['#401: approving editor Revert discards only its draft and retains an unrelated inline draft'], writes: false,
    run: async t => {
      const f = await fresh(t, 'draft');
      await openFixture(t.page, t.origin, f);
      const before = await detail(t.context, t.origin, f);
      const review = await choose(t.page, 'Purchase');
      const reminder = review.getByRole('checkbox', { name: 'Send purchase reminder', exact: true });
      const selected = !await reminder.isChecked();
      await reminder.setChecked(selected);
      const notes = t.page.locator('#request-dialog').getByLabel('Notes', { exact: true });
      await notes.fill('Synthetic editor draft beside a dirty inline review');
      await t.page.locator('#request-dialog').getByRole('button', { name: 'Revert changes', exact: true }).click();
      await confirmation(t.page).waitFor(); await confirm(t.page, 'Revert changes');
      assert.equal(await notes.inputValue(), before.notes);
      assert.equal(await review.isVisible(), true);
      assert.equal(await reminder.isChecked(), selected);
      await discard(t, () => t.page.locator('#close-request').click(), false);
      assert.equal(await reminder.isChecked(), selected, 'The unrelated draft still owns its departure guard');
      await review.getByRole('button', { name: 'Cancel', exact: true }).click();
      await unchanged(t.context, t.origin, f, before);
      assert.equal(t.mutations.length, 0);
    } },
  { id: 'profile-navigation-and-history', requirements: ['#401: dirty Profile, view switch, Back/Forward, route restoration'], writes: false,
    run: async t => {
      await t.page.goto(t.origin + '/staff/?scope=2');
      await t.page.locator('[data-view=profile]').click();
      const form = t.page.locator('#profile-form');
      await form.waitFor({ state: 'visible' });
      const preference = t.page.locator('#purchase-default');
      const initial = await preference.isChecked();
      await preference.setChecked(!initial);
      const route = t.page.url();
      await discard(t, () => t.page.locator('[data-view=settings]').click(), false);
      assert.equal(t.page.url(), route);
      assert.equal(await preference.isChecked(), !initial);
      await profileCheckpoint(t, form, preference, t.id + '-draft');
      await t.page.evaluate(() => history.back());
      await confirmation(t.page).waitFor(); await confirm(t.page, 'Keep editing');
      await t.page.waitForURL(route);
      assert.equal(await preference.isChecked(), !initial);
      await t.page.evaluate(() => history.back());
      await confirmation(t.page).waitFor(); await confirm(t.page, 'Discard changes');
      await form.waitFor({ state: 'hidden' });
      await t.page.evaluate(() => history.forward());
      await form.waitFor({ state: 'visible' });
      await t.page.waitForURL(route);
      assert.equal(await preference.isChecked(), initial);
      assert.equal(t.mutations.length, 0);
      await profileCheckpoint(t, form, preference, t.id);
    } },
  { id: 'competing-navigation-consent', requirements: ['#401: newer navigation invalidates prior approval and preserves the current Profile draft'], writes: false,
    run: async t => {
      await t.page.goto(t.origin + '/staff/?stage=profile&scope=2');
      const preference = t.page.locator('#purchase-default');
      await t.page.locator('#profile-form').waitFor({ state: 'visible' });
      const initial = await preference.isChecked();
      await preference.setChecked(!initial);
      await t.page.locator('[data-view=settings]').click();
      await confirmation(t.page).waitFor();
      const old = await confirmation(t.page).getByRole('button', { name: 'Discard changes', exact: true }).elementHandle();
      // Synchronous intent dispatch represents an already-queued input beneath the top layer.
      await t.page.locator('[data-view=queue]').evaluate(n => n.click());
      await old.evaluate(n => n.click());
      await confirmation(t.page).waitFor();
      assert.equal(await preference.isChecked(), !initial, 'New intent does not inherit old consent');
      assert.equal(await t.page.locator('#profile-form').isVisible(), true);
      await confirm(t.page, 'Keep editing');
      assert.equal(t.mutations.length, 0);
    } },
  { id: 'settings-discard', requirements: ['#401: dirty Settings reload/discard, Cancel, no server mutation'], writes: false,
    run: async t => {
      await t.page.goto(t.origin + '/staff/?stage=settings&settingsScope=2#settings-patron');
      await t.page.locator('#settings-version').waitFor({ state: 'attached' });
      await t.page.waitForFunction(() => document.querySelector('#settings-version').value && !document.querySelector('#settings-form').inert);
      await t.page.locator('#settings-nav-patron').click();
      const input = t.page.locator('#patron-success-title'), original = await input.inputValue();
      await input.fill('Synthetic acceptance settings draft');
      await t.page.locator('#settings-discard').click();
      await confirmation(t.page).waitFor();
      await checkpoint(t.page, t.directory, t.id + '-discard-review');
      await confirm(t.page, 'Cancel');
      assert.equal(await input.inputValue(), 'Synthetic acceptance settings draft');
      await t.page.locator('#settings-discard').click();
      await confirmation(t.page).waitFor();
      await confirm(t.page, 'Discard changes');
      await t.page.waitForFunction(value => document.querySelector('#patron-success-title').value === value, original);
      const before = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=2');
      assert.equal(before.orgId, '2', 'Authoritative Settings read uses Review Library scope');
      await input.fill('Synthetic draft before inherited reset review');
      await t.page.locator('#settings-reset-trigger').click();
      await t.page.locator('#settings-reset').click();
      await confirmationKeyboard(t.page, 'Reset all inherited overrides for Review Library?', 'Reset all inherited overrides');
      assert.match(await confirmation(t.page).innerText(), /Discard unsaved settings changes and reset/);
      assert.match(await confirmation(t.page).innerText(), /Library-owned custom fields, formats, rejection templates, auto-claim rules and their history are preserved/);
      await checkpoint(t.page, t.directory, t.id + '-reset-review');
      await confirm(t.page, 'Cancel');
      assert.equal(await input.inputValue(), 'Synthetic draft before inherited reset review');
      const after = await json(t.context, t.origin, '/api/asap/staff/settings?orgId=2');
      assert.equal(after.orgId, '2');
      assert.equal(after.version, before.version, 'Reset Cancel preserves authoritative settings');
      assert.equal(t.mutations.length, 0);
      // Center the field above the sticky save bar; Playwright considers a
      // control behind that bar to be inside the viewport already.
      await input.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'nearest' }));
      await checkpoint(t.page, t.directory, t.id, { visible: [input.locator('..')] });
    } },
  { id: 'settings-reset-approved', requirements: ['#401: approved dirty Settings reset, system inheritance, authoritative reload and custom rejection-template preservation'], writes: true,
    run: async t => {
      await t.page.goto(t.origin + '/staff/?stage=settings&settingsScope=2#settings-patron');
      await t.page.waitForFunction(() => document.querySelector('#settings-version')?.value && !document.querySelector('#settings-form').inert);
      await t.page.locator('#settings-nav-patron').click();
      const settingsPath = '/api/asap/staff/settings?orgId=2';
      const before = await json(t.context, t.origin, settingsPath);
      assert.equal(before.orgId, '2');
      assert.equal(before.stored.libraryOverride.patron.successTitle, 'Acceptance suggestion received', 'Seeded library PatronSettings override exists');
      assert.equal(before.effective.successTitle, before.stored.libraryOverride.patron.successTitle);
      const systemTitle = before.stored.configuredSystem.patron.successTitle;
      assert.ok(systemTitle && systemTitle !== before.effective.successTitle, 'Reset must change the effective value');
      assert.ok(before.stored.libraryOverride.email, 'Seeded EmailSettings is also an inherited scalar override');
      const owned = before.stored.libraryOverride.templates.filter(item => item.sourceTemplateId === null);
      assert.ok(owned.some(item => item.templateKey === 'rejection:acceptance-pr410-rejection' && item.isCustom && item.organizationId === '2'),
        'Known library-owned rejection template exists before reset');
      assert.equal(await t.page.locator('#settings-version').inputValue(), before.version);
      const input = t.page.locator('#patron-success-title');
      await input.fill('Synthetic unsaved draft discarded by approved reset');
      await t.page.evaluate(() => {
        window.acceptanceResetConfirmations = 0;
        new MutationObserver(records => {
          for (const record of records) {
            if (record.target.id === 'confirmation-dialog' && record.oldValue === null) window.acceptanceResetConfirmations++;
          }
        }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'], attributeOldValue: true });
      });
      await t.page.locator('#settings-reset-trigger').click();
      await t.page.locator('#settings-reset').click();
      await confirmationKeyboard(t.page, 'Reset all inherited overrides for Review Library?', 'Reset all inherited overrides');
      assert.equal(await confirmation(t.page).count(), 1);
      const warning = await confirmation(t.page).innerText();
      assert.match(warning, /Discard unsaved settings changes and reset this library's inherited overrides to the current system values/);
      assert.match(warning, /Library-owned custom fields, formats, rejection templates, auto-claim rules and their history are preserved/);
      await checkpoint(t.page, t.directory, t.id + '-review');
      const isReset = r => new URL(r.url()).pathname === '/api/asap/staff/settings/reset' && r.request().method() === 'POST';
      const isReload = r => new URL(r.url()).pathname === '/api/asap/staff/settings' &&
        new URL(r.url()).search === '?orgId=2' && r.request().method() === 'GET';
      let confirmed = false;
      const reloads = [];
      t.page.on('response', response => { if (isReset(response)) confirmed = response.status() === 200; });
      t.page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/asap/staff/settings' && request.method() === 'GET') {
          reloads.push({ query: new URL(request.url()).search, afterResetResponse: confirmed });
        }
      });
      const resetResponse = t.page.waitForResponse(isReset);
      const reloadResponse = t.page.waitForResponse(isReload);
      await confirm(t.page, 'Reset all inherited overrides');
      const response = await resetResponse;
      assert.equal(response.status(), 200);
      const accepted = await response.json();
      assert.equal(accepted.code, 'reset');
      assert.equal(accepted.data.orgId, '2');
      assert.notEqual(accepted.data.version, before.version, 'Reset changes the aggregate SQL-backed Settings version');
      const reloadedResponse = await reloadResponse;
      assert.equal(reloadedResponse.status(), 200);
      const reloaded = await reloadedResponse.json();
      await t.page.waitForFunction(version => document.querySelector('#settings-version').value === version &&
        !document.querySelector('#settings-form').inert, accepted.data.version);
      await t.page.locator('#settings-message.success').filter({ hasText: /^Inherited overrides reset\.$/ }).waitFor();
      const after = await json(t.context, t.origin, settingsPath);
      assert.deepEqual(reloaded, after, 'UI reload receives the current authoritative Settings document');
      assert.deepEqual(reloads, [{ query: '?orgId=2', afterResetResponse: true }], 'One scoped reload follows server confirmation');
      assert.equal(after.version, accepted.data.version);
      assert.equal(after.stored.libraryOverride.patron, null, 'PatronSettings override row was removed');
      assert.equal(after.stored.libraryOverride.email, null, 'EmailSettings scalar override row was removed');
      assert.equal(after.hasOverrides, true, 'Settings still reports the preserved library-owned template');
      assert.deepEqual(after.stored.configuredSystem, before.stored.configuredSystem, 'System values were not changed');
      assert.equal(after.effective.successTitle, systemTitle, 'Effective SuccessTitle now inherits the system value');
      assert.equal(await input.inputValue(), systemTitle, 'Unsaved draft was discarded and editor repopulated');
      assert.equal(await input.isDisabled(), false, 'Inherited values remain directly editable without creating an override');
      assert.equal(await t.page.locator('[data-setting-key="successTitle"] .settings-inheritance-status').innerText(),
        'Using system value', 'The accepted reset restores inherited ownership');
      assert.equal(await t.page.locator('#settings-discard').isVisible(), false, 'No dirty draft remains');
      assert.deepEqual(after.stored.libraryOverride.templates.filter(item => item.sourceTemplateId === null), owned,
        'Owned template identities, content and SQL rowversions are unchanged');
      const success = t.page.locator('#settings-message.success');
      await success.scrollIntoViewIfNeeded();
      await checkpoint(t.page, t.directory, t.id + '-complete', { visible: [success, t.page.locator('#settings-title')] });
      await input.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'nearest' }));
      await checkpoint(t.page, t.directory, t.id + '-complete-setting', { visible: [input.locator('..')] });
      assert.equal(await confirmation(t.page).count(), 0);
      assert.equal(await t.page.evaluate(() => window.acceptanceResetConfirmations), 1, 'Exactly one confirmation opened');
      assert.deepEqual(t.mutations, [{ path: '/api/asap/staff/settings/reset', method: 'POST', organizationId: 2, version: before.version }],
        'Exactly one authorized reset and no other mutation');
      // Export only the chosen synthetic state and template fingerprints, never
      // the full Settings document (which includes saved configuration).
      const state = data => ({ orgId: data.orgId, version: data.version, hasOverrides: data.hasOverrides,
        patronSuccessTitleOverride: data.stored.libraryOverride.patron?.successTitle ?? null,
        effectiveSuccessTitle: data.effective.successTitle, emailOverridePresent: data.stored.libraryOverride.email !== null,
        ownedTemplates: data.stored.libraryOverride.templates.filter(item => item.sourceTemplateId === null).map(item => ({
          id: item.id, templateKey: item.templateKey, organizationId: item.organizationId, version: item.version,
          contentSha256: createHash('sha256').update(JSON.stringify(item)).digest('hex') })) });
      await fs.writeFile(path.join(t.directory, t.id + '-state.json'), JSON.stringify({ before: state(before),
        reset: accepted, reloads, after: state(after), mutations: t.mutations }, null, 2));
    } },
  { id: 'profile-uncertain-recovery', requirements: ['#401: Profile uncertain-save review, accurate warning, safe Cancel (injected pre-dispatch network failure)'], writes: false,
    run: async t => {
      await t.page.goto(t.origin + '/staff/?stage=profile&scope=2');
      await t.page.locator('#profile-form').waitFor({ state: 'visible' });
      const preference = t.page.locator('#purchase-default'), original = await preference.isChecked();
      await preference.setChecked(!original);
      const handler = route => route.request().method() === 'POST' ? route.abort('failed') : route.fallback();
      await t.page.route('**/api/asap/staff/profile', handler);
      try {
        await t.page.getByRole('button', { name: 'Save profile', exact: true }).click();
        await t.page.locator('#profile-refresh').waitFor({ state: 'visible' });
        await t.page.locator('#profile-refresh').click();
        await confirmation(t.page).waitFor();
        assert.match(await confirmation(t.page).innerText(), /earlier save may have completed/);
        await confirm(t.page, 'Keep draft');
        assert.equal(await preference.isChecked(), !original);
        await t.page.locator('#profile-refresh').click();
        await confirmation(t.page).waitFor(); await confirm(t.page, 'Reload Profile');
        await t.page.locator('#profile-refresh').waitFor({ state: 'hidden' });
        assert.equal(await preference.isChecked(), original);
        assert.equal(t.mutations.length, 0, 'Injected failure never dispatched to server');
      } finally { await t.page.unroute('**/api/asap/staff/profile', handler); }
    } },
  { id: 'beforeunload', requirements: ['#401: genuine browser-managed unload safeguard'], writes: false,
    run: async t => {
      const { f, before, notes } = await requestDraft(t);
      await notes.click(); // A real user gesture is required for Chromium unload protection.
      t.guards.expectUnload = true;
      await t.page.reload({ timeout: 10000 }).catch(() => {});
      t.guards.expectUnload = false;
      assert.equal(t.guards.unloadCount, 1, 'Actual beforeunload prompt appeared and was dismissed');
      assert.equal(await notes.inputValue(), 'Synthetic acceptance unsaved draft');
      await unchanged(t.context, t.origin, f, before);
    } },
  { id: 'close-reopen-and-claim', requirements: ['#401: Close silently, Cancel, Reopen, one approval, claim authority'], writes: true,
    run: async t => {
      const f = await fresh(t, 'close-reopen');
      await openFixture(t.page, t.origin, f);
      const before = await detail(t.context, t.origin, f);
      const opener = await actionButton(t.page, 'Close silently');
      await opener.press('Enter');
      const review = await inlineConfirmation(t.page, 'Close silently');
      assert.match(await review.locator('p').innerText(), /without a rejection email/);
      const cancel = review.getByRole('button', { name: 'Cancel', exact: true });
      await t.page.keyboard.press('Tab');
      assert.equal(await cancel.evaluate(node => node === document.activeElement), true);
      await t.page.keyboard.press('Space');
      await review.waitFor({ state: 'hidden' });
      assert.equal(await opener.evaluate(node => node === document.activeElement), true);
      await unchanged(t.context, t.origin, f, before);
      await opener.press('Enter');
      await inlineConfirmation(t.page, 'Close silently');
      assert.equal(t.mutations.length, 0);
      const closed = await submit(t.page, reviewSubmit(review), f, 200);
      assert.equal(closed.committed, true); assert.equal(closed.finalStatus, 'closed');
      await waitStatus(t, f, 'closed');
      await (await actionButton(t.page, 'Reopen')).click();
      const reopen = await inlineConfirmation(t.page, 'Reopen request');
      assert.match(await reopen.locator('p').innerText(), /assign a manual claim to you/);
      assert.equal(t.mutations.length, 1);
      const result = await submit(t.page, reviewSubmit(reopen), f, 200);
      assert.equal(result.committed, true); assert.equal(result.finalStatus, 'suggestion');
      const reopened = await waitStatus(t, f, 'suggestion');
      const session = await json(t.context, t.origin, '/api/asap/staff/session');
      assert.equal(reopened.claimedByStaffUserId, session.staff.id);
      assert.equal(reopened.claimType, 'manual');
      assert.deepEqual(t.mutations.map(m => m.action), ['silentClose', 'reopen']);
    } },
  { id: 'stale-purchase-failure', requirements: ['#407: real SQL rowversion conflict, no false success or extra commit'], writes: true,
    run: async t => {
      const f = await fresh(t, 'stale-action');
      await openFixture(t.page, t.origin, f);
      const before = await detail(t.context, t.origin, f);
      const review = await choose(t.page, 'Purchase');
      // Competing write through the shipped session/antiforgery helper, against real SQL.
      await t.page.evaluate(async ({ path, version }) => {
        const { authorizedJson } = await import('/staff/js/http.js');
        await authorizedJson(path, { method: 'POST', body: { action: 'edit', version, notes: 'Synthetic competing edit' } });
      }, { path: titlePath(f), version: before.version });
      const winner = await detail(t.context, t.origin, f);
      const outcome = await submit(t.page, reviewSubmit(review), f, 409);
      assert.equal(outcome.code, 'stale_version');
      await t.page.locator('#app-status').filter({ hasText: /changed|stale|reload|review/i }).waitFor();
      await unchanged(t.context, t.origin, f, winner);
      assert.equal(t.mutations.filter(m => m.action === 'purchase').length, 1);
      assert.doesNotMatch(await t.page.locator('#app-status').innerText(), /Workflow action completed/);
    } },
  { id: 'unverified-bib-blocked', requirements: ['#407: authoritative BIB gate, invalid action never reports success'], writes: false,
    run: async t => {
      const f = await fresh(t, 'unverified', { verified: false, bibid: 941010 });
      await openFixture(t.page, t.origin, f);
      const before = await detail(t.context, t.origin, f);
      const button = await actionButton(t.page, 'Purchase');
      assert.equal(before.bibid, 941010);
      assert.equal(before.bibidStaffVerified, false);
      assert.equal(await button.count(), 1, 'Purchase action exists for the unverified fixture');
      assert.equal(await button.isEnabled(), true, 'Policy permits opening Purchase review');
      const review = await choose(t.page, 'Purchase');
      await review.getByRole('heading', { name: 'Purchase suggestion', exact: true }).waitFor();
      await t.page.evaluate(() => {
        window.acceptanceUnverifiedSuccess = false;
        const status = document.querySelector('#app-status');
        new MutationObserver(records => {
          const texts = records.flatMap(record => [record.oldValue, ...[...record.addedNodes].map(node => node.textContent)]);
          if ([status.textContent, ...texts].some(text => text?.startsWith('Workflow action completed.'))) window.acceptanceUnverifiedSuccess = true;
        }).observe(status, { childList: true, subtree: true, characterData: true, characterDataOldValue: true });
      });
      await review.getByRole('button', { name: 'Confirm purchase', exact: true }).click();
      await t.page.locator('#app-status').filter({ hasText:
        'Search Polaris, select the matching BIB, and save it before moving to Pending hold.' }).waitFor();
      assert.equal(await review.isVisible(), true, 'Blocked submission leaves the review open');
      assert.equal(await confirmation(t.page).count(), 0);
      await unchanged(t.context, t.origin, f, before);
      assert.deepEqual((await t.verify()).evidence.titles.find(item => item.id === f.id), f,
        'Unverified BIB, status, rowversion and event count remain unchanged in SQL');
      assert.equal(t.mutations.length, 0, 'The authoritative-BIB client gate prevents HTTP submission');
      assert.doesNotMatch(await t.page.locator('#app-status').innerText(), /Workflow action completed/);
      await reviewCheckpoint(t, review, t.id);
      assert.equal(await t.page.evaluate(() => window.acceptanceUnverifiedSuccess), false, 'No purchase success was announced');
    } },
  { id: 'additional-copy-close-reopen', requirements: ['#401: additional-copy confirmation, safe Cancel and authoritative results'], writes: true,
    run: async t => {
      const f = await fresh(t, 'copy');
      await openFixture(t.page, t.origin, f);
      const before = await detail(t.context, t.origin, f);
      await (await actionButton(t.page, 'Close task')).click();
      await confirmation(t.page).waitFor(); await confirm(t.page, 'Cancel');
      await unchanged(t.context, t.origin, f, before);
      for (const [label, operation, status] of [['Close task', 'close', 'closed'], ['Reopen task', 'reopen', 'open']]) {
        await (await actionButton(t.page, label)).click();
        await confirmation(t.page).waitFor();
        const response = t.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + f.id + '/' + operation) &&
          r.request().method() === 'POST');
        await confirm(t.page, label);
        assert.equal((await response).status(), 200);
        await t.page.locator('#request-dialog .status-badge').filter({ hasText: status === 'closed' ? 'Closed' : 'Open' }).waitFor();
        assert.equal((await detail(t.context, t.origin, f)).status, status);
      }
      assert.equal(t.mutations.length, 2);
    } }
];

const human = [
  ['human-screen-reader', '#398; #401; #407: real NVDA/VoiceOver dialog naming, live announcements, focus and workflow comprehension'],
  ['human-visual', '#398; #401: desktop/mobile/native zoom, long text, forced colors, visual consistency and clipping'],
];
const uncovered = [
  ['settings-admin-and-reset', '#401: activation, logo changes, saved Polaris diagnostic and roster refresh',
    'Live suite covers Settings discard, dirty-reset review/Cancel and approved inherited reset with custom rejection-template preservation. Broader owned configuration/history remains covered by existing real-SQL tests; activation, logos, diagnostics and roster refresh still need dedicated acceptance or reviewer execution.'],
  ['editor-combined-save', '#401: combined automatic-hold/automatic-claim Save consequences',
    'Existing request-action/controller tests cover the combined warning; no live auto-claim-rule fixture is installed by this suite.'],
  ['hold-delete-email-retirement', '#401: hold/recovery, clear another claim, permanent delete, email-test retirement',
    'Provider-outcome and retirement variants remain covered by existing deterministic tests; not exercised in this live suite.'],
  ['navigation-scope-signout-new-suggestion', '#401: library scope, sign-out and new-suggestion draft departures',
    'The focused live matrix exercises request/Profile/Settings, statuses, views, history and competing intents; remaining combinations are retained deterministic coverage and reviewer checks.'],
  ['unauthorized-session-race', '#407: server authorization and session change during purchase',
    'No live reviewer role/identity is altered. Existing real-SQL authorization and frontend session-race tests retain this contract.']
];
module.exports = { id: 'pr410', requires: ['wslc-review-0.4.0', 'sql-server-2022', 'authorized-super-admin', 'review-library-2',
  'deterministic-providers', 'chromium-native-zoom'], mutations: true, scenarios, human, uncovered };
