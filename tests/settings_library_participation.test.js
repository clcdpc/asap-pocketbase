const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture } = require('./helpers/staff-controller.cjs');

const actor = { id: '20', tenantId: 'participation', authenticationEmail: 'admin@example.org',
  role: 'super_admin', organizationId: 1 };
const response = (status, body) => ({ ok: status < 400, status, statusText: 'Test response', json: async () => body });
const copy = value => JSON.parse(JSON.stringify(value));
const organization = (id, name, code, parent, active = false, abbreviation = null) => ({
  id, name, abbreviation, organizationCodeId: code, parentOrganizationId: parent,
  isActive: active, version: `org-${id}-v1`
});
const catalog = () => [
  organization(1, 'System', 1, null, true),
  organization(4, 'Columbus', 2, 1, true, 'COL'),
  organization(3, 'Bexley', 2, 1, false, 'BEX'),
  organization(2, 'Alexandria', 2, 1, true, 'ALEX'),
  organization(20, 'Zebra site', 3, 2, false, 'ZEB'),
  organization(21, 'Central organization', 3, 2, false, 'CENT'),
  organization(22, 'Indirect site', 3, 21, false, 'IND'),
  organization(23, 'Bexley site', 3, 3, false, 'SITE'),
  organization(24, 'Columbus site', 3, 4),
  organization(25, 'Alexandria in name only', 3, 3),
  organization(30, 'Missing parent', 3, 999),
  organization(31, 'Cycle A', 3, 32),
  organization(32, 'Cycle B', 3, 31),
  organization(33, 'Cycle descendant', 3, 31),
  organization(34, 'Self parent', 3, 34)
];
const flush = () => new Promise(resolve => setImmediate(resolve));
const bexleySwitch = get => get('[data-organization-id="3"] [role="switch"]');
const isOn = control => control.getAttribute('aria-checked') === 'true';
async function until(predicate) {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) await flush();
  assert.ok(predicate(), 'Expected participation state');
}

async function participationFixture(journey, { staff = actor, organizations = catalog(), librarySettings = {} } = {}) {
  await fixture(async ui => {
    const { createSettingsController } = await ui.load('settings');
    ui.get('#workspace').hidden = false;
    ui.get('#settings-view').hidden = false;
    const model = { catalog: copy(organizations), version: 1, loginNote: 'Saved note', mutate: null, sync: null };
    const requests = [], writes = [], catalogs = [], commits = [], refreshed = [], panels = [];
    global.fetch = async (path, init = {}) => {
      requests.push({ path, init });
      if (path.endsWith('/session')) return response(200, { authenticated: true, staff, antiforgeryToken: 'test' });
      if (path.endsWith('/organizations')) return response(200, { code: 'ok', data: copy(model.catalog) });
      if (path.includes('/patron-codes?')) return response(200, { data: [] });
      if (path.includes('/settings?')) {
        if (model.failSettings) return response(503, { message: 'Current settings are unavailable.' });
        const scope = new URL(path, 'https://localhost').searchParams.get('orgId');
        const empty = { exists: false, values: [] };
        const configured = { workflow: {}, patron: { loginNote: model.loginNote }, email: {},
          publicationOptions: empty, commonCreators: empty, allowedPatronCodeIds: empty,
          providers: [], formats: [], templates: [], branding: { hasLogo: false } };
        const libraries = model.catalog.filter(row => row.id > 1 && row.organizationCodeId === 2);
        return response(200, { orgId: scope, version: `settings-${model.version}`,
          organization: scope === 'system' ? null : { id: Number(scope), name: 'Scoped library',
            active: librarySettings.active ?? libraries.find(row => row.id === Number(scope))?.isActive },
          publicPatron: librarySettings.publicPatron, publicPatronUnavailableReason: librarySettings.unavailableReason,
          stored: { configuredSystem: configured, libraryOverride: scope === 'system' ? null : { ...configured, patron: {} },
            systemSettings: { patronEmbedAllowedOrigins: [], enabledLibraryOrgIds: libraries.filter(row => row.isActive).map(row => row.id),
              libraryOrgIds: libraries.map(row => row.id) },
            polaris: {}, origins: [], formats: [], providers: [], formatRules: [], customFields: [],
            templates: [], autoClaimRules: [] },
          effective: { formats: [], customFields: [], externalSearchProviders: [], allowedPatronCodeIds: [],
            publicationOptions: [], commonCreators: [] }, ui_text: {}, emails: {}, workflow: {}, autoClaimStaff: [] });
      }
      const body = JSON.parse(init.body);
      writes.push({ path, body });
      if (path === '/api/asap/staff/settings') {
        model.loginNote = body.patron.loginNote;
        return response(200, { code: 'saved', data: { orgId: body.orgId, version: `settings-${++model.version}` } });
      }
      if (path.endsWith('/organizations/sync')) return model.sync
        ? model.sync() : response(200, { code: 'synced', data: { received: model.catalog.length, changed: 0 } });
      const action = path.match(/\/organizations\/(\d+)\/(activate|deactivate)$/);
      if (action) {
        if (model.mutate) return model.mutate(action, body);
        const row = model.catalog.find(row => row.id === Number(action[1]));
        assert.equal(body.version, row.version, 'Each action sends its accepted organization rowversion.');
        row.isActive = action[2] === 'activate';
        row.version += '-next';
        return response(200, { code: row.isActive ? 'activated' : 'deactivated',
          data: { organizationId: row.id, revokedPatronSessions: 0, version: row.version } });
      }
      throw new Error(`Unexpected participation path: ${path}`);
    };
    const controller = createSettingsController({ root: ui.get('#settings-view'), tab: ui.get('#settings-view-tab'),
      announce: () => {}, onPanelChange: panel => panels.push(panel),
      prepareDeparture: async () => model.departure === false ? null : {
        revalidate: async () => true, commit: () => true
      },
      onCommitted: (...args) => commits.push(args), onOrganizationCatalogCommitted: (...args) => catalogs.push(args),
      onRefreshed: (...args) => refreshed.push(args) });
    try {
      controller.bind(); controller.setStaff(staff); await controller.activate();
      await journey({ ...ui, controller, model, requests, writes, catalogs, commits, refreshed, panels });
    } finally { controller.dispose(); }
  });
}

test('Polaris shows one state-oriented participation control per eligible library', () =>
  participationFixture(async ({ get, dom, controller }) => {
    const document = dom.window.document;
    assert.equal(get('#settings-staff #settings-organizations-list'), null);
    assert.equal(get('#enabled-libraries-checkbox-container'), null);
    assert.equal(get('#settings-organizations-list').closest('[data-settings-panel-content]').id, 'settings-polaris');
    assert.match(get('#settings-organization-catalog').textContent, /Participation changes save immediately and apply to ASAP only/);
    assert.equal(get('#settings-participation-count').textContent, '2 of 3 libraries active');
    assert.equal(get('#settings-save-scope').textContent, 'System level');
    const ids = [...document.querySelectorAll('[data-organization-id]')].map(row => Number(row.dataset.organizationId));
    assert.deepEqual(ids, [2, 3, 4]);
    assert.equal(get('#settings-reference-organizations'), null);
    assert.equal(get('#settings-organization-catalog .status-badge'), null);
    const switches = [...get('#settings-organizations-list').querySelectorAll('[role="switch"]')];
    assert.deepEqual(switches.map(isOn), [true, false, true]);
    assert.deepEqual(switches.map(control => control.textContent), ['Active', 'Inactive', 'Active']);
    assert.deepEqual(switches.map(control => control.getAttribute('aria-label')),
      ['ASAP participation for Alexandria (ALEX)', 'ASAP participation for Bexley (BEX)', 'ASAP participation for Columbus (COL)']);
    assert.equal(controller.isDirty(), false);
  }));

test('summary navigation preserves unrelated drafts and later settings saves cannot replace participation', () =>
  participationFixture(async ({ get, dom, controller, writes, catalogs, panels }) => {
    assert.equal(get('#organizations-status-message').textContent, '2 of 3 synchronized libraries active in ASAP; 1 inactive.');
    const note = get('#patron-login-note');
    note.value = 'Unrelated draft'; note.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const before = get('#settings-version').value;
    get('#manage-library-participation').click();
    assert.equal(get('#settings-polaris').hidden, false);
    assert.equal(dom.window.document.activeElement, get('#settings-organization-catalog-heading'));
    assert.deepEqual(panels, ['polaris']);
    assert.equal(get('#settings-scope').value, 'system');
    assert.equal(note.value, 'Unrelated draft');
    assert.equal(get('#settings-version').value, before);
    assert.equal(controller.isDirty(), true);
    assert.equal(writes.length, 0, 'Navigation does not save or discard any draft.');
    assert.equal(Boolean(get('#confirmation-dialog')?.open), false);
    controller.discardDraft();
    bexleySwitch(get).click();
    await until(() => catalogs.length === 1 && !controller.hasPendingMutation());
    assert.match(get('#organizations-status-message').textContent, /^3 of 3/);
    assert.equal(get('#settings-participation-count').textContent, '3 of 3 libraries active');
    assert.deepEqual([...get('#settings-organizations-list').children].map(row => row.dataset.organizationId), ['2', '3', '4']);
    note.value = 'Saved unrelated edit'; note.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    get('#settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await until(() => writes.length === 2 && !controller.hasPendingMutation());
    assert.equal(Object.hasOwn(writes[1].body.systemSettings, 'enabledLibraryOrgIds'), false);
    assert.equal(catalogs.length, 1, 'An unrelated settings save does not announce a participation mutation.');
    assert.equal(isOn(bexleySwitch(get)), true);
    assert.equal(controller.isDirty(), false);
  }));

test('canonical actions retain confirmation, rowversion conflicts, explicit retry and immediate activation/deactivation', () =>
  participationFixture(async ({ get, dom, controller, writes, model, catalogs }) => {
    controller.activatePanel('polaris');
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, () => false);
    const canceledAction = bexleySwitch(get);
    canceledAction.focus(); canceledAction.click(); await flush(); await flush();
    assert.equal(writes.length, 0);
    assert.equal(isOn(canceledAction), false);
    assert.equal(controller.isDirty(), false);
    assert.equal(dom.window.document.activeElement, canceledAction);
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, () => true);
    model.mutate = () => {
      model.catalog.find(row => row.id === 3).version = 'external-org-3';
      return response(409, { code: 'stale_version', message: 'Participation changed elsewhere. Review current values.' });
    };
    bexleySwitch(get).click();
    await until(() => writes.length === 1 && !controller.hasPendingMutation());
    assert.deepEqual(writes[0].body, { version: 'org-3-v1' });
    assert.equal(catalogs.length, 0);
    assert.match(get('#settings-message').textContent, /changed elsewhere/);
    assert.equal(isOn(bexleySwitch(get)), false);
    model.mutate = null;
    bexleySwitch(get).click();
    await until(() => catalogs.length === 1 && !controller.hasPendingMutation());
    assert.deepEqual(writes[1].body, { version: 'external-org-3' });
    assert.equal(isOn(bexleySwitch(get)), true);
    bexleySwitch(get).click();
    await until(() => catalogs.length === 2 && !controller.hasPendingMutation());
    assert.deepEqual(writes[2].body, { version: 'external-org-3-next' });
    assert.equal(isOn(bexleySwitch(get)), false);
    assert.equal(controller.isDirty(), false);
  }));

test('failed sync keeps saved participation and successful sync refreshes library rows only', () =>
  participationFixture(async ({ get, controller, model, catalogs, refreshed }) => {
    controller.activatePanel('polaris');
    const before = get('#settings-organizations-list').textContent;
    model.sync = () => response(502, { message: 'Deterministic provider unavailable.' });
    get('#btn-sync-organizations').click();
    await until(() => controller.hasUnconfirmedOutcome() && !controller.hasPendingMutation());
    assert.equal(get('#settings-organizations-list').textContent, before);
    assert.equal(catalogs.length, 0);
    get('#settings-refresh').click();
    await until(() => !controller.hasUnconfirmedOutcome());
    assert.equal(refreshed.at(-1)[1].catalogChanged, true);
    model.sync = () => {
      model.catalog.find(row => row.id === 21).parentOrganizationId = 4;
      model.catalog.find(row => row.id === 4).isActive = false;
      return response(200, { code: 'synced', data: { received: model.catalog.length, changed: 2 } });
    };
    get('#btn-sync-organizations').click();
    await until(() => catalogs.length === 1 && !controller.hasPendingMutation());
    assert.equal(get('[data-organization-id="22"]'), null);
    assert.equal(isOn(get('[data-organization-id="4"] [role="switch"]')), false);
    assert.match(get('#organizations-status-message').textContent, /^1 of 3/);
    assert.match(get('#organizations-sync-result').textContent, /^Synchronized 15 organizations\.$/);
  }));

test('participation restores its updated action focus after success/conflict and respects newer focus', () =>
  participationFixture(async ({ get, dom, controller, writes, model, catalogs }) => {
    controller.activatePanel('polaris');
    const activate = bexleySwitch(get);
    activate.focus(); activate.click();
    await until(() => catalogs.length === 1 && !controller.hasPendingMutation());
    assert.equal(activate.isConnected, false);
    assert.equal(dom.window.document.activeElement, bexleySwitch(get));
    model.mutate = () => {
      model.catalog.find(row => row.id === 3).version = 'external-focus-version';
      return response(409, { code: 'stale_version', message: 'Participation changed elsewhere.' });
    };
    bexleySwitch(get).click();
    await until(() => writes.length === 2 && !controller.hasPendingMutation());
    assert.equal(dom.window.document.activeElement, bexleySwitch(get),
      'Conflict review focuses the replacement action without replaying the change.');
    let complete;
    model.mutate = () => new Promise(resolve => { complete = resolve; });
    bexleySwitch(get).click(); await until(() => complete);
    assert.equal(isOn(bexleySwitch(get)), true, 'The switch keeps the saved state while the request is pending.');
    get('#settings-refresh').focus();
    const row = model.catalog.find(row => row.id === 3);
    row.isActive = false; row.version = 'focus-deactivated';
    complete(response(200, { code: 'deactivated', data: { organizationId: 3, revokedPatronSessions: 0, version: row.version } }));
    await until(() => catalogs.length === 2 && !controller.hasPendingMutation());
    assert.equal(dom.window.document.activeElement, get('#settings-refresh'), 'A newer focus choice keeps ownership.');
  }));

test('participation focus falls back to Refresh for failed review and to the catalog for a removed action', () =>
  participationFixture(async ({ get, dom, controller, model, catalogs }) => {
    controller.activatePanel('polaris');
    model.mutate = () => {
      const row = model.catalog.find(row => row.id === 3);
      row.isActive = true; row.version = 'focus-activated'; model.failSettings = true;
      return response(200, { code: 'activated', data: { organizationId: 3, revokedPatronSessions: 0, version: row.version } });
    };
    const action = bexleySwitch(get);
    action.focus(); action.click();
    await until(() => catalogs.length === 1 && !controller.hasPendingMutation());
    assert.equal(get('#settings-form').inert, true);
    assert.equal(dom.window.document.activeElement, get('#settings-refresh'));
    assert.equal(isOn(bexleySwitch(get)), true, 'A confirmed write is displayed even when the follow-up read fails.');
    model.failSettings = false; get('#settings-refresh').click();
    await until(() => get('#settings-form').inert === false);
    model.mutate = () => {
      model.catalog = model.catalog.filter(row => row.id !== 3);
      return response(200, { code: 'deactivated', data: { organizationId: 3, revokedPatronSessions: 0, version: 'removed-after-commit' } });
    };
    const deactivate = bexleySwitch(get);
    deactivate.focus(); deactivate.click();
    await until(() => catalogs.length === 2 && !controller.hasPendingMutation());
    assert.equal(get('[data-organization-id="3"]'), null);
    assert.equal(dom.window.document.activeElement, get('#settings-organization-catalog'));
  }));

test('library participation uses accepted scope, preserves drafts on cancelled and failed switches, and omits System keys', () =>
  participationFixture(async ({ get, dom, controller, model, writes, requests }) => {
    const target = await controller.prepareScope('3');
    assert.equal(get('#settings-save-scope').textContent, 'System level');
    target.accept();
    controller.activatePanel('start');
    const scope = get('#settings-save-scope');
    assert.equal(scope.textContent, 'Scoped library');
    const shortcut = get('#manage-library-participation');
    assert.equal(shortcut.textContent, 'Open System participation settings');
    const note = get('#patron-login-note');
    note.value = 'Library-only draft'; note.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const before = requests.length;
    model.departure = false;
    shortcut.focus(); shortcut.click(); await flush();
    assert.equal(get('#settings-scope').value, '3');
    assert.equal(get('#settings-start').hidden, false);
    assert.equal(requests.length, before);
    assert.equal(dom.window.document.activeElement, shortcut);
    model.departure = true; model.failSettings = true;
    shortcut.click();
    await until(() => get('#settings-message').textContent.includes('Current settings are unavailable'));
    assert.equal(get('#settings-start').hidden, false);
    assert.equal(dom.window.document.activeElement, shortcut);
    assert.equal(scope.textContent, 'Scoped library');
    assert.equal(note.value, 'Library-only draft');
    model.failSettings = false;
    controller.activatePanel('polaris');
    assert.equal(get('#settings-organization-catalog').hidden, true);
    assert.match(get('#polaris-library-participation').textContent, /inactive in ASAP/);
    assert.equal(get('#settings-organizations-list').querySelectorAll('[role="switch"]').length, 3);
    for (const action of get('#settings-organizations-list').querySelectorAll('[role="switch"]')) {
      assert.equal(action.matches(':disabled'), true); action.click();
    }
    assert.equal(writes.length, 0);
    controller.activatePanel('patron');
    assert.equal(note.disabled, false);
    get('#settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await until(() => writes.length === 1 && !controller.hasPendingMutation());
    assert.equal(Object.hasOwn(writes[0].body, 'systemSettings'), false);
    assert.equal(Object.hasOwn(writes[0].body, 'polaris'), false);
    controller.activatePanel('start');
    shortcut.click();
    await until(() => scope.textContent === 'System level');
    assert.equal(dom.window.document.activeElement, get('#settings-organization-catalog-heading'));
  }));

test('late participation receipts cannot render over a replacement actor catalog', () =>
  participationFixture(async ({ get, dom, controller, model }) => {
    controller.activatePanel('polaris');
    let complete;
    model.mutate = () => new Promise(resolve => { complete = resolve; });
    bexleySwitch(get).focus(); bexleySwitch(get).click(); await until(() => complete);
    controller.setStaff({ ...actor, id: '21', authenticationEmail: 'replacement@example.org' });
    model.catalog = [organization(1, 'Replacement system', 1, null, true), organization(2, 'Replacement library', 2, 1, true)];
    await controller.activate('polaris');
    const summary = get('#organizations-status-message').textContent;
    const currentFocus = dom.window.document.activeElement;
    complete(response(200, { code: 'activated', data: { organizationId: 3, revokedPatronSessions: 0, version: 'late' } }));
    await flush(); await flush();
    assert.equal(get('#organizations-status-message').textContent, summary);
    assert.match(get('#settings-organizations-list').textContent, /Replacement library/);
    assert.doesNotMatch(get('#settings-organizations-list').textContent, /Bexley/);
    assert.equal(dom.window.document.activeElement, currentFocus, 'A stale receipt cannot take replacement-actor focus.');
  }));

test('empty participation and library-only access explain their current state', async () => {
  await participationFixture(async ({ get }) => {
    assert.match(get('#settings-organizations-list').textContent, /No eligible library organizations/);
    assert.match(get('#organizations-status-message').textContent, /No eligible libraries are synchronized/);
  }, { organizations: [organization(1, 'System', 1, null, true)] });
  await participationFixture(async ({ get }) => {
    assert.match(get('#organizations-status-message').textContent, /This library is active in ASAP/);
    assert.equal(get('#manage-library-participation').hidden, true);
    assert.equal(get('#settings-polaris [data-settings-system-shortcut]').hidden, true);
    assert.equal(get('#settings-organizations-list').querySelector('[role="switch"]'), null);
  }, { staff: { ...actor, role: 'admin', organizationId: 2 }, organizations: [organization(2, 'Only library', 2, 1, true)] });
});

test('both overview summaries use the accepted library Settings snapshot', async () => {
  const staff = { ...actor, role: 'admin', organizationId: 2 };
  for (const { catalogActive, active, publicPatron, unavailableReason, portal } of [
    { catalogActive: true, active: false, publicPatron: { url: 'https://fixture.example.org/patron/?libraryOrgId=2' },
      unavailableReason: 'This library is inactive; activate it before sharing its patron URL.' },
    { catalogActive: false, active: true, publicPatron: { url: 'https://fixture.example.org/patron/?libraryOrgId=2' },
      portal: 'Public URL and embed markup are available for this library.' },
    { catalogActive: true, active: true, unavailableReason: 'Set a valid system Staff URL ending in /staff/ to generate public patron links.' },
    { catalogActive: true, active: true, publicPatron: { url: 'javascript:void(0)' }, unavailableReason: 'The saved portal address is unavailable.' }
  ]) {
    await participationFixture(async ({ get, controller, writes }) => {
      assert.equal(controller.isReady(), true);
      assert.equal(get('#organizations-status-message').textContent,
        `This library is ${active ? 'active' : 'inactive'} in ASAP. Participation is managed at System level.`);
      assert.equal(get('#settings-overview-portal').textContent, portal || unavailableReason);
      const open = get('#open-patron-portal');
      assert.equal(open.hidden, !portal);
      assert.equal(open.getAttribute('href'), portal ? publicPatron.url : null);
      if (portal) {
        assert.equal(open.target, '_blank');
        assert.equal(open.rel, 'noopener');
      }
      assert.equal(writes.length, 0);
    }, {
      staff, organizations: [organization(2, 'Only library', 2, 1, catalogActive)],
      librarySettings: { active, publicPatron, unavailableReason }
    });
  }
});
