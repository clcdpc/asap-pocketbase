const assert = require('node:assert/strict');
const { fixture } = require('./helpers/staff-controller.cjs');
const staff = { id: '20', tenantId: 'diagnostic-tenant', authenticationEmail: 'admin@example.org',
  role: 'super_admin', organizationId: 1, version: 'v1' };
const response = (status, body) => ({ ok: status < 400, status, statusText: 'Test response', json: async () => body });
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let count = 0; count < 60 && !predicate(); count++) await flush();
  assert.ok(predicate(), 'Expected diagnostic controller state');
}

async function diagnosticFixture(journey) {
  await fixture(async ui => {
    const { createSettingsController } = await ui.load('settings');
    let diagnostic = async () => response(200, { code: 'polaris_connected',
      data: { connected: true, organizationCount: 2, errorCode: null } });
    let settingsReads = 0, diagnosticCalls = 0;
    const receipts = [], commits = [], notices = [], requests = [];
    global.fetch = async (path, init = {}) => {
      requests.push({ path, init });
      if (path.endsWith('/session')) return response(200, { authenticated: true, accessAllowed: true, staff, antiforgeryToken: 'test' });
      if (path === '/api/asap/staff/polaris/test') { diagnosticCalls++; return diagnostic(init); }
      if (path.includes('/settings?')) {
        settingsReads++;
        const empty = { exists: false, values: [] };
        return response(200, { orgId: 'system', version: 'settings-v1',
          stored: { configuredSystem: { workflow: {}, patron: { loginNote: 'Saved' }, email: {},
              publicationOptions: empty, commonCreators: empty, allowedPatronCodeIds: empty,
              providers: [], formats: [], templates: [] },
            origins: [], providers: [], formats: [], formatRules: [], templates: [], customFields: [], autoClaimRules: [],
            systemSettings: { patronEmbedAllowedOrigins: [], enabledLibraryOrgIds: [2], libraryOrgIds: [2] }, polaris: {} },
          effective: { formats: [], externalSearchProviders: [], customFields: [] },
          ui_text: { loginNote: 'Saved' }, emails: {}, workflow: {}, autoClaimStaff: [] });
      }
      if (path.endsWith('/organizations')) return response(200, { code: 'ok', data: [
        { id: 1, name: 'System', abbreviation: null, organizationCodeId: 1, parentOrganizationId: null, isActive: true, version: 'org-1' },
        { id: 2, name: 'Library', abbreviation: 'LIB', organizationCodeId: 2, parentOrganizationId: 1, isActive: true, version: 'org-2' }
      ] });
      if (path.includes('/patron-codes')) return response(200, { data: [] });
      throw new Error(`Unexpected diagnostic fixture path: ${path}`);
    };
    const controller = createSettingsController({ root: ui.get('#settings-view'), tab: ui.get('#settings-view-tab'),
      announce: message => notices.push(message), onCommitted: (...args) => commits.push(args), onUnconfirmed: (...args) => receipts.push(args) });
    try {
      controller.bind(); controller.setStaff(staff); await controller.activate('polaris');
      await journey({ ...ui, controller, receipts, commits, notices, requests,
        setDiagnostic: fn => { diagnostic = fn; }, calls: () => diagnosticCalls, reads: () => settingsReads });
    } finally { controller.dispose(); }
  });
}

(async () => {
  for (const outcome of ['connected', 'unavailable', 'transport']) {
    await diagnosticFixture(async ({ get, controller, setDiagnostic, receipts, commits, calls, reads, requests }) => {
      setDiagnostic(async init => {
        assert.equal(init.method, 'POST');
        if (outcome === 'transport') throw new TypeError('Network offline');
        return outcome === 'unavailable' ? response(502, { code: 'polaris_unavailable', data: { connected: false } })
          : response(200, { code: 'polaris_connected',
            data: { connected: true, organizationCount: 2, errorCode: null } });
      });
      get('#btn-test-polaris').click();
      await until(() => calls() === 1 && !get('#btn-test-polaris').disabled);
      assert.match(get('#polaris-test-result').textContent, outcome === 'connected' ? /Connected.*2 organizations/
        : outcome === 'unavailable' ? /Polaris is unavailable/ : /test could not be completed/);
      assert.equal(controller.hasPendingMutation(), false); assert.equal(controller.hasUnconfirmedOutcome(), false);
      assert.equal(controller.inspectDeparture().blocked, false); assert.equal(controller.inspectDeparture().dirty, false);
      assert.equal(get('#settings-save-title').textContent, 'No unsaved changes');
      assert.equal(commits.length, 0); assert.equal(receipts.length, 0);
      assert.equal(reads(), 1, 'the diagnostic did not trigger a mutation refresh');
      assert.equal(controller.isReady(), true, 'the diagnostic did not set awaitingReload');
      assert.equal(controller.suspend(), true, 'diagnostic failure does not guard departure');
      const priorRequests = requests.length;
      await controller.activate('polaris');
      assert.equal(reads(), 2, 'one authoritative Settings read for the new visit');
      const reentry = requests.slice(priorRequests);
      assert.ok(reentry.every(request => request.init.method === 'GET'), 'returning only reads current state');
      assert.deepEqual(reentry.map(request => request.path).filter(path => !path.endsWith('/session')).sort(), [
        '/api/asap/staff/organizations', '/api/asap/staff/polaris/patron-codes?orgId=system',
        '/api/asap/staff/polaris/promotion-toms?orgId=system', '/api/asap/staff/settings?orgId=system'
      ]);
      assert.equal(controller.isReady(), true);
      assert.equal(calls(), 1, 'returning does not repeat the diagnostic');
    });
  }
  const malformedAcknowledgements = [
    ['missing discriminator', { data: { connected: true, organizationCount: 2, errorCode: null } }],
    ['wrong discriminator', { code: 'saved', data: { connected: true, organizationCount: 2, errorCode: null } }],
    ['wrong connected kind', { code: 'polaris_connected', data: { connected: 'true', organizationCount: 2, errorCode: null } }],
    ['contradictory disconnected result', { code: 'polaris_connected', data: { connected: false, organizationCount: 2, errorCode: null } }],
    ['invalid organization count', { code: 'polaris_connected', data: { connected: true, organizationCount: -1, errorCode: null } }]
  ];
  for (const [label, acknowledgement] of malformedAcknowledgements) {
    await diagnosticFixture(async ({ get, controller, setDiagnostic, receipts, commits, calls, reads, notices }) => {
      setDiagnostic(async init => {
        assert.equal(init.method, 'POST');
        return response(200, acknowledgement);
      });
      get('#btn-test-polaris').click();
      await until(() => calls() === 1 && !get('#btn-test-polaris').disabled);
      assert.doesNotMatch(get('#polaris-test-result').textContent, /^Connected;\s+\d+ organizations available\.$/,
        `${label} cannot be reported as a confirmed connection`);
      assert.equal(notices.some(message => /Polaris connection succeeded/i.test(message)), false,
        `${label} cannot announce a confirmed connection`);
      assert.equal(controller.hasPendingMutation(), false);
      assert.equal(controller.hasUnconfirmedOutcome(), false);
      assert.equal(controller.inspectDeparture().blocked, false);
      assert.equal(commits.length, 0);
      assert.equal(receipts.length, 0);
      assert.equal(reads(), 1, `${label}: a read-only diagnostic does not require a mutation reload`);
      assert.equal(controller.suspend(), true);
    });
  }
  await diagnosticFixture(async ({ get, dom, controller, setDiagnostic, calls, reads }) => {
    const note = get('#patron-login-note'); note.value = 'Unsaved';
    note.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    require('./helpers/confirmation.cjs').answerConfirmations(window, () => false);
    get('#btn-test-polaris').click(); await flush();
    assert.equal(calls(), 0); assert.equal(reads(), 1); assert.equal(note.value, 'Unsaved');
    require('./helpers/confirmation.cjs').answerConfirmations(window, () => true);
    let complete, signal;
    setDiagnostic(init => { signal = init.signal; return new Promise(resolve => { complete = resolve; }); });
    get('#btn-test-polaris').click();
    await until(() => complete);
    assert.ok(signal, 'diagnostic has a cancellable read signal');
    assert.equal(reads(), 2); assert.equal(note.value, 'Saved', 'consent reloads saved configuration before testing');
    get('#btn-test-polaris').click(); await flush(); assert.equal(calls(), 1, 'test is single flight');
    controller.suspend(); assert.equal(signal.aborted, true);
    await controller.activate('polaris');
    get('#polaris-test-result').textContent = 'Replacement presentation';
    complete(response(200, { code: 'polaris_connected',
      data: { connected: true, organizationCount: 99, errorCode: null } })); await flush(); await flush();
    assert.equal(get('#polaris-test-result').textContent, 'Replacement presentation', 'retired diagnostic cannot repaint after re-entry');
    assert.equal(controller.hasUnconfirmedOutcome(), false);
  });
  console.log('Polaris diagnostic success/failure, no mutation receipts, consent, single flight and cancellation passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
